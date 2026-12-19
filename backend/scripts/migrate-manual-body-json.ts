import { Prisma, PrismaClient } from '@prisma/client';
import { generateJSON, generateHTML } from '@tiptap/html/server';
import { createExtensions } from '../src/manual/tiptap-extensions';
import { validateBodyJson } from '../src/manual/tiptap-validation';

const prisma = new PrismaClient();
const DRY_RUN = !process.argv.includes('--apply');

async function main() {
  const rows = await prisma.manualSection.findMany({
    where: { bodyJson: { equals: Prisma.DbNull } },
    select: { id: true, slug: true, bodyHtml: true },
  });
  console.log(`Found ${rows.length} sections with bodyJson IS NULL (DB null)`);

  let converted = 0;
  let failed = 0;
  const failures: { slug: string; error: string }[] = [];

  for (const row of rows) {
    try {
      const json = generateJSON(row.bodyHtml || '', createExtensions());
      await validateBodyJson(json, row.id, prisma);
      const html = generateHTML(json, createExtensions());

      if (!DRY_RUN) {
        const res = await prisma.manualSection.updateMany({
          where: { id: row.id, bodyJson: { equals: Prisma.DbNull }, bodyHtml: row.bodyHtml },
          data: { bodyJson: json as any },
        });
        if (res.count === 0) {
          console.log(`  SKIP (race/changed): ${row.slug}`);
          continue;
        }
      }
      converted++;
      console.log(`  OK: ${row.slug} -> ${html.length} chars HTML`);
    } catch (e: any) {
      failed++;
      failures.push({ slug: row.slug, error: e?.message || String(e) });
      console.log(`  FAIL: ${row.slug}: ${e?.message || e}`);
    }
  }

  console.log(`\nSummary: total=${rows.length} converted=${converted} failed=${failed}`);
  if (failures.length) {
    console.log('\nFailures:');
    for (const f of failures) console.log(`  ${f.slug}: ${f.error}`);
  }
  if (DRY_RUN) console.log('\nDRY RUN — no writes performed. Re-run with --apply to write.');
}

main()
  .catch((e) => { console.error(e); process.exit(1); })
  .finally(() => prisma.$disconnect());