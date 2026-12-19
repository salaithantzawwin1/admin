/**
 * Orphan manual screenshot cleanup (dry-run by default).
 *
 * Deletes only attachments that:
 *  - belong to a ManualSection (manualSectionId is set),
 *  - are older than the retention window (default 30 days), and
 *  - are NOT referenced by any current ManualSection body (bodyJson/bodyHtml)
 *    and NOT referenced by any ManualVersion body (bodyJson/bodyHtml).
 *
 * Including bodyHtml in the reference scan keeps pre-migration legacy pages
 * and legacy version snapshots from losing their images.
 *
 * Run (inside backend container):
 *   node -r ts-node/register/transpile-only scripts/cleanup-orphan-manual-attachments.ts
 *   node -r ts-node/register/transpile-only scripts/cleanup-orphan-manual-attachments.ts --apply
 */
import * as fs from 'fs';
import * as path from 'path';
import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();
const APPLY = process.argv.includes('--apply');
const RETENTION_DAYS = Number(process.env.MANUAL_ORPHAN_DAYS || 30);
const UPLOAD_ROOT = process.env.UPLOAD_PATH || '/app/uploads';
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

function collectUuids(value: unknown, out: Set<string>): void {
  if (typeof value === 'string') {
    UUID_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = UUID_RE.exec(value))) out.add(m[0].toLowerCase());
    return;
  }
  if (Array.isArray(value)) {
    for (const v of value) collectUuids(v, out);
    return;
  }
  if (value && typeof value === 'object') {
    for (const v of Object.values(value as Record<string, unknown>)) collectUuids(v, out);
  }
}

async function main() {
  const cutoff = new Date(Date.now() - RETENTION_DAYS * 24 * 60 * 60 * 1000);
  const referenced = new Set<string>();

  const sections = await prisma.manualSection.findMany({ select: { bodyJson: true, bodyHtml: true } });
  for (const s of sections) {
    collectUuids(s.bodyJson, referenced);
    collectUuids(s.bodyHtml, referenced);
  }
  const versions = await prisma.manualVersion.findMany({ select: { bodyJson: true, bodyHtml: true } });
  for (const v of versions) {
    collectUuids(v.bodyJson, referenced);
    collectUuids(v.bodyHtml, referenced);
  }

  const candidates = await prisma.attachment.findMany({
    where: { manualSectionId: { not: null }, createdAt: { lt: cutoff } },
    select: { id: true, storedName: true, filename: true, manualSectionId: true, size: true, createdAt: true },
  });
  const orphans = candidates.filter((a) => !referenced.has(a.id.toLowerCase()));

  const report = {
    mode: APPLY ? 'apply' : 'dry-run',
    retentionDays: RETENTION_DAYS,
    cutoff: cutoff.toISOString(),
    scanned: candidates.length,
    referencedInBodies: referenced.size,
    orphanCount: orphans.length,
    orphanBytes: orphans.reduce((sum, a) => sum + (a.size || 0), 0),
    orphans: orphans.map((a) => ({
      id: a.id,
      storedName: a.storedName,
      filename: a.filename,
      manualSectionId: a.manualSectionId,
      size: a.size,
      createdAt: a.createdAt.toISOString(),
    })),
  };
  console.log(JSON.stringify(report, null, 2));

  if (!APPLY || orphans.length === 0) {
    if (!APPLY) console.log('\nDRY RUN — no rows or files deleted. Re-run with --apply to delete.');
    return;
  }

  const ids = orphans.map((a) => a.id);
  const res = await prisma.attachment.deleteMany({ where: { id: { in: ids } } });
  let filesDeleted = 0;
  for (const a of orphans) {
    const filePath = path.join(UPLOAD_ROOT, a.storedName);
    try {
      if (fs.existsSync(filePath)) { fs.unlinkSync(filePath); filesDeleted++; }
    } catch (e: any) {
      console.error(`Could not delete file ${filePath}: ${e?.message || e}`);
    }
  }
  console.log(`\nDeleted ${res.count} attachment row(s) and ${filesDeleted} file(s).`);
}

main()
  .catch((e) => { console.error('FAIL:', e?.message || e); process.exit(1); })
  .finally(() => prisma.$disconnect());
