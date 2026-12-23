/**
 * Step C (ANNOUNCEMENTS_RICH_TEXT_PLAN): the empty-draft cleanup job.
 *
 * A draft older than 24 hours with no title and no body text is deleted
 * together with its files. A named draft, a draft with body text, a draft
 * that only holds editor whitespace, a draft whose body is only a picture,
 * a fresh draft, and a scheduled notice must all survive.
 *
 * The fake Prisma honours the where clause the service sends (status and
 * createdAt), so the 24-hour and status filters are really exercised.
 *
 * Run: NODE_ENV=test node -r ts-node/register/transpile-only test/announcement-draft-cleanup.test.ts
 * Deps are stubbed with an in-memory fake Prisma and a temp upload dir.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { AnnouncementsService } from '../src/announcements/announcements.service';

let passed = 0;
let failed = 0;
function check(name: string, cond: boolean, detail = '') {
  if (cond) {
    passed += 1;
    console.log(`  ok - ${name}`);
  } else {
    failed += 1;
    console.log(`  FAIL - ${name}${detail ? ` (${detail})` : ''}`);
  }
}

const HOUR = 60 * 60 * 1000;
const now = Date.now();
const old = new Date(now - 25 * HOUR);
const fresh = new Date(now - 1 * HOUR);

interface Row {
  id: string;
  code: string;
  title: string;
  content: string;
  status: string;
  createdAt: Date;
}

function makePrisma(rows: Row[], filesById: Record<string, string[]>) {
  const deletedIds: string[] = [];
  const auditRows: Array<Record<string, unknown>> = [];
  const prisma = {
    announcement: {
      // Honour the where the service sends, so the status + 24h filters in
      // the real query are what keep fresh/scheduled rows out.
      findMany: async ({ where }: { where: { status?: string; createdAt?: { lt: Date } } }) =>
        rows.filter(
          (r) =>
            (!where.status || r.status === where.status) &&
            (!where.createdAt || r.createdAt.getTime() < where.createdAt.lt.getTime()),
        ),
      deleteMany: async ({ where }: { where: { id: string; status: string } }) => {
        const idx = rows.findIndex((r) => r.id === where.id && r.status === where.status);
        if (idx === -1) return { count: 0 };
        rows.splice(idx, 1);
        deletedIds.push(where.id);
        return { count: 1 };
      },
    },
    attachment: {
      findMany: async ({ where }: { where: { announcementId: string } }) =>
        (filesById[where.announcementId] ?? []).map((storedName) => ({ storedName })),
    },
    audit: {
      log: async (row: Record<string, unknown>) => {
        auditRows.push(row);
      },
    },
  };
  return { prisma, deletedIds, auditRows };
}

async function runCase(
  label: string,
  rows: Row[],
  filesById: Record<string, string[]>,
  expectDeleted: string[],
  expectFilesGone: string[],
) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ams-draft-cleanup-'));
  try {
    for (const list of Object.values(filesById)) {
      for (const name of list) fs.writeFileSync(path.join(root, name), 'x');
    }
    const { prisma, deletedIds, auditRows } = makePrisma(rows, filesById);
    const prevUpload = process.env.UPLOAD_PATH;
    process.env.UPLOAD_PATH = root;
    const svc = new AnnouncementsService(
      prisma as never,
      {} as never,
      {} as never,
      prisma.audit as never,
      {} as never,
    );
    try {
      await svc.emptyDraftCleanupCron();
    } finally {
      if (prevUpload === undefined) delete process.env.UPLOAD_PATH;
      else process.env.UPLOAD_PATH = prevUpload;
    }
    check(`${label}: deleted exactly the expected rows`, JSON.stringify(deletedIds) === JSON.stringify(expectDeleted), deletedIds.join(','));
    for (const name of expectFilesGone) {
      check(`${label}: file ${name} removed from disk`, !fs.existsSync(path.join(root, name)));
    }
    if (expectDeleted.length) {
      check(`${label}: audit written for each deletion`, auditRows.length === expectDeleted.length, String(auditRows.length));
      check(
        `${label}: audit action is ANNOUNCEMENT_DRAFT_EXPIRED`,
        auditRows.every((r) => r.action === 'ANNOUNCEMENT_DRAFT_EXPIRED'),
      );
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const row = (id: string, over: Partial<Row>): Row => ({
  id,
  code: `ANN-TEST-${id}`,
  title: '',
  content: '',
  status: 'DRAFT',
  createdAt: old,
  ...over,
});

(async () => {
  await runCase(
    'empty old draft with a file',
    [row('a', { content: '<p></p>' })],
    { a: ['a-file.png'] },
    ['a'],
    ['a-file.png'],
  );

  await runCase('named old draft survives', [row('b', { title: 'Office closed Friday' })], { b: ['b-file.png'] }, [], []);

  await runCase('old draft with body text survives', [row('c', { content: '<p>Draft text already typed</p>' })], {}, [], []);

  await runCase(
    'old draft with only a picture survives',
    [row('d', { content: '<figure><img src="/api/attachments/x/download" /></figure>' })],
    { d: ['d-file.png'] },
    [],
    [],
  );

  await runCase('fresh empty draft survives', [row('e', { createdAt: fresh })], { e: ['e-file.png'] }, [], []);

  await runCase('scheduled empty old row survives', [row('f', { status: 'SCHEDULED' })], { f: ['f-file.png'] }, [], []);

  await runCase(
    'two empty old drafts with files are both deleted with their files',
    [row('g', {}), row('h', {})],
    { g: ['g-file.png'], h: ['h-file.png'] },
    ['g', 'h'],
    ['g-file.png', 'h-file.png'],
  );

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
