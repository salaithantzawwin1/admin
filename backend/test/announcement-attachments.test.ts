/**
 * Announcement files follow the announcement itself (Commit B):
 *  - download() denies a file with no owner set (default-deny; production
 *    held 0 such rows when the rule was added);
 *  - a User Manual screenshot stays downloadable by any signed-in user,
 *    matching the manual read rule (no permission beyond the session);
 *  - an announcement file needs the announcement read rule: a manager
 *    (announcements.manage) reads any notice, a reader
 *    (announcements.read) only a published, in-window notice targeted
 *    at them — the same rule as AnnouncementsService.visibleToMeWhere;
 *  - listByAnnouncement applies the same rule.
 *
 * Run:  cd backend && node -r ts-node/register/transpile-only test/announcement-attachments.test.ts
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

let passed = 0;
const failures: string[] = [];
function test(name: string, fn: () => void | Promise<void>) {
  return Promise.resolve()
    .then(fn)
    .then(() => {
      passed++;
      console.log(`  \u2713 ${name}`);
    })
    .catch((e: unknown) => {
      failures.push(`${name}: ${e instanceof Error ? e.message : String(e)}`);
      console.error(`  \u2717 ${name}\n    ${e instanceof Error ? e.message : e}`);
    });
}

const UPLOAD_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'ams-ann-attach-'));
process.env.UPLOAD_PATH = UPLOAD_ROOT;

const { AttachmentsService } = require('../src/attachments/attachments.service');

const USER = 'u-reader';
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

function publishedAnnouncement(overrides: any = {}) {
  return {
    id: 'ann-1',
    status: 'PUBLISHED',
    publishAt: new Date(Date.now() - 60_000),
    endAt: null,
    targets: [{ targetType: 'ALL', targetId: null }],
    ...overrides,
  };
}

function makeSvc(opts: {
  can?: string[];
  announcement?: any;
  roles?: string[];
  employee?: { departmentId: string | null; branchId: string | null } | null;
  attachment?: any;
} = {}) {
  const calls: any = { listedWith: null };
  const allowed = new Set(opts.can ?? []);
  const announcement = opts.announcement === undefined ? publishedAnnouncement() : opts.announcement;
  const attachment = opts.attachment ?? {
    id: 'att-1',
    requestId: null,
    announcementId: 'ann-1',
    invoiceId: null,
    manualSectionId: null,
    rfqId: null,
    quotationId: null,
    filename: 'photo.png',
    storedName: 'stored.png',
    mimeType: 'image/png',
    uploadedById: 'u-uploader',
    vehicleDocuments: [],
  };
  fs.writeFileSync(path.join(UPLOAD_ROOT, 'stored.png'), PNG);

  const prisma = {
    announcement: {
      findUnique: async ({ where }: any) =>
        announcement && where.id === announcement.id ? { ...announcement } : null,
    },
    userRole: {
      findMany: async () => (opts.roles ?? []).map((name) => ({ role: { name } })),
    },
    employee: {
      findFirst: async () => opts.employee ?? null,
    },
    attachment: {
      findUnique: async ({ where }: any) => (where.id === attachment.id ? { ...attachment } : null),
      findMany: async (args: any) => {
        calls.listedWith = args;
        return [{ id: 'att-1' }];
      },
    },
    requestDocument: { findUnique: async () => null },
    invoice: { findUnique: async () => null },
    quotationRequest: { findUnique: async () => null },
    quotation: { findUnique: async () => null },
  };
  const audit = { log: async () => {} };
  const permissions = { userHas: async (_userId: string, code: string) => allowed.has(code) };
  const svc = new AttachmentsService(prisma as any, audit as any, permissions as any);
  return { svc, calls };
}

const OWNERLESS = {
  id: 'att-1',
  requestId: null,
  announcementId: null,
  invoiceId: null,
  manualSectionId: null,
  rfqId: null,
  quotationId: null,
  filename: 'orphan.png',
  storedName: 'stored.png',
  mimeType: 'image/png',
  uploadedById: 'u-uploader',
  vehicleDocuments: [],
};

(async () => {
  await test('download() denies a file with no owner set', async () => {
    const { svc } = makeSvc({ attachment: OWNERLESS, can: ['announcements.manage', 'announcements.read'] });
    await assert.rejects(() => svc.download('att-1', USER), /No access to this attachment/);
  });

  await test('a manual screenshot stays downloadable with no extra permission', async () => {
    const { svc } = makeSvc({ attachment: { ...OWNERLESS, manualSectionId: 'sec-1' } });
    const res: any = await svc.download('att-1', USER);
    assert.strictEqual(res.attachment.id, 'att-1');
  });

  await test('a manager downloads a file from a draft notice', async () => {
    const { svc } = makeSvc({
      can: ['announcements.manage'],
      announcement: publishedAnnouncement({ status: 'DRAFT', targets: [] }),
    });
    const res: any = await svc.download('att-1', USER);
    assert.strictEqual(res.attachment.announcementId, 'ann-1');
  });

  await test('a reader downloads a file from a published ALL notice', async () => {
    const { svc } = makeSvc({ can: ['announcements.read'] });
    const res: any = await svc.download('att-1', USER);
    assert.strictEqual(res.attachment.id, 'att-1');
  });

  await test('a reader is refused a notice not targeted at them', async () => {
    const { svc } = makeSvc({
      can: ['announcements.read'],
      announcement: publishedAnnouncement({ targets: [{ targetType: 'EMPLOYEE', targetId: 'u-other' }] }),
    });
    await assert.rejects(() => svc.download('att-1', USER), /No access to this attachment/);
  });

  await test('a reader downloads a notice targeted at them by EMPLOYEE', async () => {
    const { svc } = makeSvc({
      can: ['announcements.read'],
      announcement: publishedAnnouncement({ targets: [{ targetType: 'EMPLOYEE', targetId: USER }] }),
    });
    const res: any = await svc.download('att-1', USER);
    assert.strictEqual(res.attachment.id, 'att-1');
  });

  await test('a reader downloads a notice targeted at their ROLE', async () => {
    const { svc } = makeSvc({
      can: ['announcements.read'],
      roles: ['EMPLOYEE'],
      announcement: publishedAnnouncement({ targets: [{ targetType: 'ROLE', targetId: 'EMPLOYEE' }] }),
    });
    const res: any = await svc.download('att-1', USER);
    assert.strictEqual(res.attachment.id, 'att-1');
  });

  await test('a reader downloads a notice targeted at their DEPARTMENT', async () => {
    const { svc } = makeSvc({
      can: ['announcements.read'],
      employee: { departmentId: 'dept-9', branchId: null },
      announcement: publishedAnnouncement({ targets: [{ targetType: 'DEPARTMENT', targetId: 'dept-9' }] }),
    });
    const res: any = await svc.download('att-1', USER);
    assert.strictEqual(res.attachment.id, 'att-1');
  });

  await test('a reader is refused a draft notice', async () => {
    const { svc } = makeSvc({
      can: ['announcements.read'],
      announcement: publishedAnnouncement({ status: 'DRAFT' }),
    });
    await assert.rejects(() => svc.download('att-1', USER), /No access to this attachment/);
  });

  await test('a reader is refused an expired notice', async () => {
    const { svc } = makeSvc({
      can: ['announcements.read'],
      announcement: publishedAnnouncement({ endAt: new Date(Date.now() - 60_000) }),
    });
    await assert.rejects(() => svc.download('att-1', USER), /No access to this attachment/);
  });

  await test('a user with neither announcements permission is refused', async () => {
    const { svc } = makeSvc({ can: [] });
    await assert.rejects(() => svc.download('att-1', USER), /No access to this attachment/);
  });

  await test('listByAnnouncement allows a manager', async () => {
    const { svc, calls } = makeSvc({ can: ['announcements.manage'] });
    const rows: any = await svc.listByAnnouncement('ann-1', USER);
    assert.strictEqual(rows.length, 1);
    assert.strictEqual(calls.listedWith.where.announcementId, 'ann-1');
  });

  await test('listByAnnouncement allows a targeted reader', async () => {
    const { svc } = makeSvc({ can: ['announcements.read'] });
    const rows: any = await svc.listByAnnouncement('ann-1', USER);
    assert.strictEqual(rows.length, 1);
  });

  await test('listByAnnouncement refuses a reader the notice is not targeted at', async () => {
    const { svc, calls } = makeSvc({
      can: ['announcements.read'],
      announcement: publishedAnnouncement({ targets: [{ targetType: 'BRANCH', targetId: 'br-2' }] }),
      employee: { departmentId: null, branchId: 'br-1' },
    });
    await assert.rejects(() => svc.listByAnnouncement('ann-1', USER), /No access to this announcement/);
    assert.strictEqual(calls.listedWith, null);
  });

  await test('listByAnnouncement refuses a user with no announcements permission', async () => {
    const { svc } = makeSvc({ can: [] });
    await assert.rejects(() => svc.listByAnnouncement('ann-1', USER), /No access to this announcement/);
  });

  await test('listByAnnouncement still reports an unknown announcement', async () => {
    const { svc } = makeSvc({ can: ['announcements.manage'], announcement: null });
    await assert.rejects(() => svc.listByAnnouncement('ann-1', USER), /Announcement not found/);
  });

  fs.rmSync(UPLOAD_ROOT, { recursive: true, force: true });
  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) process.exit(1);
})();
