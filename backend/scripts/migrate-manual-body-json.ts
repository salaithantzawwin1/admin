import { Prisma, PrismaClient } from '@prisma/client';
import { generateJSON, generateHTML } from '@tiptap/html/server';
import { createExtensions } from '../src/manual/tiptap-extensions';
import { validateBodyJson } from '../src/manual/tiptap-validation';
import * as fs from 'fs';
import * as path from 'path';

const prisma = new PrismaClient();
const DRY_RUN = !process.argv.includes('--apply');
const REPORT_DIR_ARG = process.argv.find((a) => a.startsWith('--report-dir='));
const REPORT_DIR = REPORT_DIR_ARG ? REPORT_DIR_ARG.slice('--report-dir='.length) : null;

const ALLOWED_TAGS = new Set([
  'p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'b', 'strong', 'i', 'em', 'u', 's', 'strike', 'del',
  'h2', 'h3', 'br', 'p', 'div', 'span', 'ul', 'ol', 'li', 'a', 'figure', 'figcaption',
  'table', 'thead', 'tbody', 'colgroup', 'col', 'tr', 'th', 'td', 'img', 'code', 'pre', 'blockquote', 'hr',
]);

function textOf(html: string): string {
  return (html || '')
    .replace(/<\s*(script|style)[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

function countNestedTables(html: string): number {
  let depth = 0;
  let nested = 0;
  const re = /<\s*(\/?)\s*(table)\b[^>]*>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html || ''))) {
    if (m[1] === '/') depth = Math.max(0, depth - 1);
    else { if (depth > 0) nested++; depth++; }
  }
  return nested;
}

function countUnsupportedElements(html: string): number {
  let count = 0;
  const re = /<\s*([a-zA-Z][a-zA-Z0-9]*)\b[^>]*>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html || ''))) {
    if (!ALLOWED_TAGS.has(m[1].toLowerCase())) count++;
  }
  return count;
}

function htmlCounts(html: string) {
  const s = html || '';
  return {
    fonts: (s.match(/font-family\s*:/gi) || []).length + (s.match(/<\s*font\b/gi) || []).length,
    colors: (s.match(/(?:^|[;{\s"'])color\s*:/gi) || []).length + (s.match(/<\s*font\b[^>]*\bcolor\s*=/gi) || []).length,
    styleAttrs: (s.match(/\bstyle\s*=/gi) || []).length,
    nestedTables: countNestedTables(s),
    unsupportedElements: countUnsupportedElements(s),
  };
}

async function main() {
  const rows = await prisma.manualSection.findMany({
    where: { bodyJson: { equals: Prisma.DbNull } },
    select: { id: true, slug: true, bodyHtml: true },
  });
  console.log(`Found ${rows.length} sections with bodyJson IS NULL (DB null)`);

  let converted = 0;
  let failed = 0;
  const failures: { slug: string; error: string }[] = [];
  const totals = { fonts: 0, colors: 0, styleAttrs: 0, nestedTables: 0, unsupportedElements: 0, textLossFlagged: 0 };
  const reportRows: any[] = [];

  for (const row of rows) {
    const beforeHtml = row.bodyHtml || '';
    const counts = htmlCounts(beforeHtml);
    const textBefore = textOf(beforeHtml);
    try {
      const json = generateJSON(beforeHtml, createExtensions());
      await validateBodyJson(json, row.id, prisma);
      const html = generateHTML(json, createExtensions());
      const textAfter = textOf(html);
      const textLossFlagged = textBefore !== textAfter;

      totals.fonts += counts.fonts;
      totals.colors += counts.colors;
      totals.styleAttrs += counts.styleAttrs;
      totals.nestedTables += counts.nestedTables;
      totals.unsupportedElements += counts.unsupportedElements;
      if (textLossFlagged) totals.textLossFlagged++;

      if (!DRY_RUN) {
        const res = await prisma.manualSection.updateMany({
          where: { id: row.id, bodyJson: { equals: Prisma.DbNull }, bodyHtml: row.bodyHtml },
          data: { bodyJson: json as any },
        });
        if (res.count === 0) {
          console.log(`  SKIP (race/changed): ${row.slug}`);
          reportRows.push({ slug: row.slug, status: 'SKIP_RACE', ...counts, textLossFlagged, charsBefore: textBefore.length, charsAfter: textAfter.length });
          continue;
        }
      }
      converted++;
      console.log(`  OK: ${row.slug} -> ${html.length} chars HTML${textLossFlagged ? ' (text diff flagged)' : ''}`);
      reportRows.push({ slug: row.slug, status: 'OK', ...counts, textLossFlagged, charsBefore: textBefore.length, charsAfter: textAfter.length });
    } catch (e: any) {
      failed++;
      const error = e?.message || String(e);
      failures.push({ slug: row.slug, error });
      console.log(`  FAIL: ${row.slug}: ${error}`);
      reportRows.push({ slug: row.slug, status: 'FAIL', error, ...counts, charsBefore: textBefore.length, charsAfter: null });
    }
  }

  const report = {
    mode: DRY_RUN ? 'dry-run' : 'apply',
    generatedAt: new Date().toISOString(),
    total: rows.length,
    converted,
    failed,
    totals,
    failures,
    rows: reportRows,
  };

  const md = [
    '# Manual HTML -> JSON migration report',
    '',
    `- Mode: ${report.mode}`,
    `- Generated: ${report.generatedAt}`,
    `- Total: ${report.total}, converted: ${report.converted}, failed: ${report.failed}`,
    `- Fonts: ${totals.fonts}, colours: ${totals.colors}, style attrs: ${totals.styleAttrs}`,
    `- Nested tables: ${totals.nestedTables}, unsupported elements: ${totals.unsupportedElements}`,
    `- Rows with text diff flagged: ${totals.textLossFlagged}`,
    '',
    '| slug | status | fonts | colours | style | nested tables | unsupported | text diff |',
    '|---|---|---|---|---|---|---|---|',
    ...reportRows.map((r) => `| ${r.slug} | ${r.status} | ${r.fonts ?? 0} | ${r.colors ?? 0} | ${r.styleAttrs ?? 0} | ${r.nestedTables ?? 0} | ${r.unsupportedElements ?? 0} | ${r.textLossFlagged ? 'yes' : 'no'} |`),
    '',
    failures.length ? '## Failures\n\n' + failures.map((f) => `- ${f.slug}: ${f.error}`).join('\n') : 'No failures.',
    '',
  ].join('\n');

  console.log(`\nSummary: total=${rows.length} converted=${converted} failed=${failed}`);
  console.log(`Fonts=${totals.fonts} colours=${totals.colors} styleAttrs=${totals.styleAttrs} nestedTables=${totals.nestedTables} unsupported=${totals.unsupportedElements} textDiff=${totals.textLossFlagged}`);
  if (failures.length) {
    console.log('\nFailures:');
    for (const f of failures) console.log(`  ${f.slug}: ${f.error}`);
  }
  if (REPORT_DIR) {
    fs.mkdirSync(REPORT_DIR, { recursive: true });
    fs.writeFileSync(path.join(REPORT_DIR, 'manual-migration-report.json'), JSON.stringify(report, null, 2));
    fs.writeFileSync(path.join(REPORT_DIR, 'manual-migration-report.md'), md);
    console.log(`\nReports written to ${REPORT_DIR}/manual-migration-report.{json,md}`);
  } else {
    console.log('\n--- Markdown report ---\n' + md);
    console.log('--- JSON report ---\n' + JSON.stringify(report, null, 2));
  }
  if (DRY_RUN) console.log('\nDRY RUN — no writes performed. Re-run with --apply to write.');
}

main()
  .catch((e) => { console.error(e); process.exit(1); })
  .finally(() => prisma.$disconnect());
