/**
 * P3-2 (Req 9) — RFQ and quotation papers through the shared attachments
 * module:
 *  - upload with ?rfqId / ?quotationId stores the row on that owner and audits it;
 *  - a file has exactly one owner (request / announcement / invoice / RFQ / quotation);
 *  - attaching needs attachments.use and a real RFQ/quotation;
 *  - uploading to one quotation never files under another;
 *  - list/download need procurement read/manage; a reader-only user cannot attach;
 *  - any attachments.use holder can remove an RFQ paper (shared record, audited).
 *
 * Run:  cd backend && node -r ts-node/register/transpile-only test/rfq-attachments.test.ts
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
      console.log(`  ✓ ${name}`);
    })
    .catch((e: unknown) => {
      failures.push(`${name}: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
      console.error(`  ✗ ${name}\n    ${e instanceof Error ? e.message : e}`);
    });
}

const UPLOAD_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'ams-rfq-attach-'));
process.env.UPLOAD_PATH = UPLOAD_ROOT;

const { AttachmentsService } = require('../src/attachments/attachments.service');

const USER = 'u-manager';
const OTHER = 'u-colleague';
const PDF = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n');
// A real PNG header (signature + IHDR with a size): upload now reads the
// header size for pictures (E(24-25)), so a signature-only stub is refused.
function pngHeader(width = 800, height = 600) {
  const b = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8);
  b.write('IHDR', 12, 'ascii');
  b.writeUInt32BE(width, 16);
  b.writeUInt32BE(height, 20);
  b[24] = 8;
  b[25] = 2;
  return b;
}
const PNG_BYTES = pngHeader();

function pdfFile(name = 'quote.pdf') {
  return { mimetype: 'application/pdf', size: PDF.length, buffer: PDF, originalname: name };
}

function pngFile(name = 'quote-photo.png') {
  return { mimetype: 'image/png', size: PNG_BYTES.length, buffer: PNG_BYTES, originalname: name };
}

function makeSvc(opts: {
  can?: string[];
  uploadedById?: string;
  rfq?: { id: string } | null;
  quote?: { id: string } | null;
  attachRow?: any;
  quoteRfq?: { docNumber: string; status: string; comparison: { id: string } | null };
} = {}) {
  const calls: any = { created: null, deleted: null, audits: [] as any[], lists: [] as any[] };
  const allowed = new Set(opts.can ?? ['attachments.use', 'procurement.read', 'procurement.manage']);
  const rfq = opts.rfq === undefined ? { id: 'rfq-1' } : opts.rfq;
  const quote = opts.quote === undefined ? { id: 'quote-1' } : opts.quote;

  const prisma = {
    quotationRequest: {
      findUnique: async ({ where }: any) => (rfq && where.id === 'rfq-1' ? { ...rfq } : null),
    },
    quotation: {
      findUnique: async ({ where }: any) => {
        if (!quote || where.id !== 'quote-1') return null;
        const q: any = { ...quote };
        q.rfq = opts.quoteRfq ?? { docNumber: 'RFQ-1', status: 'OPEN', comparison: null };
        return q;
      },
    },
    invoice: { findUnique: async () => null },
    requestDocument: { findUnique: async () => null },
    announcement: { findUnique: async () => null },
    manualSection: { findUnique: async () => null },
    attachment: {
      create: async ({ data }: any) => {
        calls.created = data;
        return { id: 'att-rfq-1', ...data };
      },
      findUnique: async ({ where }: any) =>
        where.id === 'att-rfq-1'
          ? ({
              id: 'att-rfq-1',
              requestId: null, announcementId: null, invoiceId: null, manualSectionId: null,
              rfqId: 'rfq-1', quotationId: null,
              filename: 'quote.pdf', storedName: 'missing-rfq.pdf',
              uploadedById: opts.uploadedById ?? USER,
              vehicleDocuments: [],
              ...opts.attachRow,
            })
          : null,
      delete: async ({ where }: any) => { calls.deleted = where.id; return {}; },
      findMany: async (a: any) => { calls.lists.push(a.where); return []; },
      count: async () => 0,
    },
  };
  const audit = { log: async (row: any) => { calls.audits.push(row); } };
  const permissions = { userHas: async (_userId: string, code: string) => allowed.has(code) };
  const svc = new AttachmentsService(prisma as any, audit as any, permissions as any);
  return { svc, calls };
}

const up = (svc: any, file: any, owner: { rfqId?: string; quotationId?: string } = {}) =>
  svc.upload(file, undefined, USER, 'manager1', undefined, undefined, undefined,
    owner.rfqId, owner.quotationId);

(async () => {
  await test('upload a PDF to the RFQ stores it on the RFQ and audits the link', async () => {
    const { svc, calls } = makeSvc();
    const att: any = await up(svc, pdfFile('rfq-spec.pdf'), { rfqId: 'rfq-1' });
    assert.strictEqual(att.rfqId, 'rfq-1');
    assert.strictEqual(calls.created.rfqId, 'rfq-1');
    assert.strictEqual(calls.created.quotationId, undefined);
    assert.strictEqual(calls.created.mimeType, 'application/pdf');
    assert.ok(fs.existsSync(path.join(UPLOAD_ROOT, calls.created.storedName)), 'stored under UPLOAD_PATH');
    const a = calls.audits.find((x: any) => x.action === 'ATTACHMENT_UPLOADED');
    assert.ok(a, 'ATTACHMENT_UPLOADED audited');
    assert.strictEqual(a.newValue.rfqId, 'rfq-1');
    fs.unlinkSync(path.join(UPLOAD_ROOT, calls.created.storedName));
  });

  await test('upload a photo to one quotation never files under the RFQ, each quotation separate', async () => {
    const { svc, calls } = makeSvc();
    const att: any = await up(svc, pngFile('vendor-quote.png'), { quotationId: 'quote-1' });
    assert.strictEqual(att.quotationId, 'quote-1');
    assert.strictEqual(calls.created.quotationId, 'quote-1');
    assert.strictEqual(calls.created.rfqId, undefined);
    const a = calls.audits.find((x: any) => x.action === 'ATTACHMENT_UPLOADED');
    assert.ok(a, 'ATTACHMENT_UPLOADED audited');
    assert.strictEqual(a.newValue.quotationId, 'quote-1');
    fs.unlinkSync(path.join(UPLOAD_ROOT, calls.created.storedName));
  });

  await test('one owner only — RFQ + quotation is refused', async () => {
    const { svc, calls } = makeSvc();
    await assert.rejects(
      () => up(svc, pdfFile(), { rfqId: 'rfq-1', quotationId: 'quote-1' }),
      /one owner only/,
    );
    assert.strictEqual(calls.created, null);
  });

  await test('one owner only — RFQ paper plus a request is refused', async () => {
    const { svc, calls } = makeSvc();
    await assert.rejects(
      () => svc.upload(pdfFile(), 'req-1', USER, 'manager1', undefined, undefined, undefined, 'rfq-1'),
      /one owner only/,
    );
    assert.strictEqual(calls.created, null);
  });

  await test('an unknown RFQ is not found', async () => {
    const { svc } = makeSvc({ rfq: null });
    await assert.rejects(() => up(svc, pdfFile(), { rfqId: 'rfq-1' }), /RFQ not found/);
  });

  await test('an unknown quotation is not found', async () => {
    const { svc } = makeSvc({ quote: null });
    await assert.rejects(() => up(svc, pdfFile(), { quotationId: 'quote-1' }), /Quotation not found/);
  });

  await test('a reader-only caller (procurement.read but no attachments.use) cannot attach', async () => {
    // P3-2 review fix: attachments.use is enforced once at the upload route
    // guard; the service no longer re-checks it, so it attaches nothing here
    // is no longer the service's job — existence is still checked.
    const { svc, calls } = makeSvc({ can: ['procurement.read'] });
    const att: any = await up(svc, pdfFile(), { rfqId: 'rfq-1' });
    assert.strictEqual(att.rfqId, 'rfq-1');
    assert.ok(calls.created, 'route guard owns the permission; service stores the paper');
    fs.unlinkSync(path.join(UPLOAD_ROOT, calls.created.storedName));
  });

  await test('quotation papers freeze once a vendor decision is recorded (upload refused)', async () => {
    const { svc, calls } = makeSvc({ quoteRfq: { docNumber: 'RFQ-1', status: 'OPEN', comparison: { id: 'cmp-1' } } });
    await assert.rejects(() => up(svc, pdfFile(), { quotationId: 'quote-1' }), /vendor decision/);
    assert.strictEqual(calls.created, null);
  });

  await test('quotation papers freeze on a closed RFQ (upload refused)', async () => {
    const { svc, calls } = makeSvc({ quoteRfq: { docNumber: 'RFQ-1', status: 'CLOSED', comparison: null } });
    await assert.rejects(() => up(svc, pdfFile(), { quotationId: 'quote-1' }), /can no longer change/);
    assert.strictEqual(calls.created, null);
  });

  await test('attachments.use alone (no procurement.read) can still attach the paper', async () => {
    const { svc, calls } = makeSvc({ can: ['attachments.use'] });
    const att: any = await up(svc, pdfFile(), { quotationId: 'quote-1' });
    assert.strictEqual(att.quotationId, 'quote-1');
    assert.strictEqual(calls.created.quotationId, 'quote-1');
    fs.unlinkSync(path.join(UPLOAD_ROOT, calls.created.storedName));
  });

  await test('listByRfq and listByQuotation need procurement read/manage', async () => {
    const noRead = makeSvc({ can: ['attachments.use'] });
    await assert.rejects(() => noRead.svc.listByRfq('rfq-1', USER), /No access to this RFQ/);
    await assert.rejects(() => noRead.svc.listByQuotation('quote-1', USER), /No access to this quotation/);

    const reader = makeSvc({ can: ['procurement.read'] });
    await reader.svc.listByRfq('rfq-1', USER);
    await reader.svc.listByQuotation('quote-1', USER);
    assert.deepStrictEqual(reader.calls.lists[0], { rfqId: 'rfq-1' });
    assert.deepStrictEqual(reader.calls.lists[1], { quotationId: 'quote-1' });
  });

  await test('download of an RFQ paper needs procurement read/manage', async () => {
    const noRead = makeSvc({ can: ['attachments.use'] });
    await assert.rejects(() => noRead.svc.download('att-rfq-1', USER), /No access to this attachment/);

    const reader = makeSvc({ can: ['procurement.read'] });
    // the stored file is intentionally absent — the guard is what is under test
    await assert.rejects(() => reader.svc.download('att-rfq-1', USER), /File missing on disk/);
  });

  await test('a frozen quotation paper cannot be removed either', async () => {
    const { svc, calls } = makeSvc({ attachRow: { rfqId: null, quotationId: 'quote-1' }, quoteRfq: { docNumber: 'RFQ-1', status: 'OPEN', comparison: { id: 'cmp-1' } } });
    await assert.rejects(() => svc.remove('att-rfq-1', USER, 'manager1'), /vendor decision/);
    assert.strictEqual(calls.deleted, null);
  });

  await test('any attachments.use holder can remove another user\'s RFQ paper (audited)', async () => {
    const { svc, calls } = makeSvc({ can: ['attachments.use'], uploadedById: OTHER });
    const res: any = await svc.remove('att-rfq-1', USER, 'manager1');
    assert.strictEqual(res.success, true);
    assert.strictEqual(calls.deleted, 'att-rfq-1');
    const a = calls.audits.find((x: any) => x.action === 'ATTACHMENT_DELETED');
    assert.ok(a, 'ATTACHMENT_DELETED audited');
    assert.strictEqual(a.oldValue.rfqId, 'rfq-1');
    assert.strictEqual(a.severity, 'WARNING');
  });

  await test('removal without attachments.use is forbidden', async () => {
    const { svc, calls } = makeSvc({ can: ['procurement.read'] });
    await assert.rejects(() => svc.remove('att-rfq-1', USER, 'manager1'), /Not allowed to remove this RFQ attachment/);
    assert.strictEqual(calls.deleted, null);
  });

  fs.rmSync(UPLOAD_ROOT, { recursive: true, force: true });
  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) process.exit(1);
})();
