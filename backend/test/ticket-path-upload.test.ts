/**
 * E(24-25) — ticket store limit, ticket-path check, upload byte checks:
 *  - isTicketPath accepts only the exact media endpoints the browser loads
 *    as <img>/<a> (attachment download/docs/raw, message photo, inventory
 *    item image), each with a uuid id, and nothing else;
 *  - the mint handler refuses any other path (the DTO regex alone accepts
 *    any plain /api/ path, so this second check is what stops a header-less
 *    ticket for an arbitrary data route);
 *  - upload accepts a picture whose header parses (PNG/JPEG/WebP with size,
 *    GIF by signature) and refuses a fake/truncated picture header before
 *    anything is written to disk.
 *
 * Run:  cd backend && node -r ts-node/register/transpile-only test/ticket-path-upload.test.ts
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

const UPLOAD_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'ams-ticket-upload-'));
process.env.UPLOAD_PATH = UPLOAD_ROOT;

const { isTicketPath } = require('../src/auth/media-ticket.service');
const { AuthController } = require('../src/auth/auth.controller');
const { AttachmentsService } = require('../src/attachments/attachments.service');

const UUID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const req = { user: { id: 'u-1' } };
const asDto = (p: string) => ({ path: p });

// ---- picture fixtures -----------------------------------------------------
function png(w = 800, h = 600): Buffer {
  const b = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8);
  b.write('IHDR', 12, 'ascii');
  b.writeUInt32BE(w, 16);
  b.writeUInt32BE(h, 20);
  b[24] = 8; // bit depth
  b[25] = 2; // colour type
  return b;
}

function jpeg(w = 1280, h = 720): Buffer {
  // APP0 segment, then SOF0 — the shape a real camera file has. imageSize
  // walks segments from SOI, so a bare SOI+SOF buffer reads as null.
  const app0 = Buffer.alloc(18);
  app0[0] = 0xff; app0[1] = 0xe0;
  app0.writeUInt16BE(16, 2);
  app0.write('JFIF\0', 4, 'ascii');
  const sof = Buffer.alloc(19);
  sof[0] = 0xff; sof[1] = 0xc0;
  sof.writeUInt16BE(17, 2);
  sof[4] = 8;
  sof.writeUInt16BE(h, 5);
  sof.writeUInt16BE(w, 7);
  sof[9] = 3;
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app0, sof, Buffer.from([0xff, 0xd9])]);
}

const GIF = Buffer.concat([Buffer.from('GIF89a', 'ascii'), Buffer.from([1, 0, 1, 0, 0, 0, 0])]);

function makeSvc() {
  const calls: any = { created: null };
  const prisma = {
    requestDocument: { findUnique: async () => null },
    announcement: { findUnique: async () => null },
    manualSection: { findUnique: async () => null },
    invoice: { findUnique: async () => null },
    quotationRequest: { findUnique: async () => null },
    quotation: { findUnique: async () => null },
    attachment: {
      create: async ({ data }: any) => { calls.created = data; return { id: 'att-1', ...data }; },
      count: async () => 0,
    },
  };
  const audit = { log: async () => {} };
  const permissions = { userHas: async () => true };
  return { svc: new AttachmentsService(prisma as any, audit as any, permissions as any), calls };
}

const imgFile = (buffer: Buffer, mimetype: string, name = 'photo.img') =>
  ({ mimetype, size: buffer.length, buffer, originalname: name }) as any;

(async () => {
  await test('isTicketPath accepts the media endpoints the browser loads', async () => {
    for (const ok of [
      `/api/attachments/${UUID}/download`,
      `/api/attachments/${UUID}/docs`,
      `/api/attachments/${UUID}/raw`,
      `/api/messages/${UUID}/photo`,
      `/api/inventory/items/${UUID}/image`,
    ]) {
      assert.strictEqual(isTicketPath(ok), true, `should accept ${ok}`);
    }
  });

  await test('isTicketPath refuses everything else', async () => {
    for (const bad of [
      '/api/reports/summary.csv',
      '/api/users',
      `/api/attachments/${UUID}`,
      `/api/attachments/${UUID}/download/extra`,
      `/api/attachments/not-a-uuid/download`,
      `/api/messages/${UUID}/photo?ticket=x`,
      `/api/inventory/items/${UUID}/image/extra`,
      '/api/attachments/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa/download', // 35 chars
      '',
      null,
      undefined,
      42,
    ]) {
      assert.strictEqual(isTicketPath(bad), false, `should refuse ${JSON.stringify(bad)}`);
    }
  });

  await test('the mint handler refuses a data route even when the DTO regex passes', async () => {
    const ctl = new AuthController({} as any, {} as any, {} as any);
    assert.throws(
      () => ctl.mediaTicket(asDto('/api/reports/summary.csv'), req),
      /only for file and photo paths/,
    );
    assert.throws(
      () => ctl.mediaTicket(asDto(`/api/attachments/${UUID}`), req),
      /only for file and photo paths/,
    );
  });

  await test('the mint handler issues a ticket for an attachment download path', async () => {
    const ctl = new AuthController({} as any, {} as any, {} as any);
    const res: any = ctl.mediaTicket(asDto(`/api/attachments/${UUID}/download`), req);
    assert.ok(res.url.startsWith(`/api/attachments/${UUID}/download?ticket=`), res.url);
    assert.ok(res.expiresAt, 'expiresAt present');
  });

  await test('upload accepts a PNG whose header parses', async () => {
    const { svc, calls } = makeSvc();
    const att: any = await svc.upload(imgFile(png(), 'image/png', 'p.png'), undefined, 'u-1', 'admin1');
    assert.strictEqual(att.mimeType, 'image/png');
    assert.ok(fs.existsSync(path.join(UPLOAD_ROOT, calls.created.storedName)), 'stored on disk');
    fs.unlinkSync(path.join(UPLOAD_ROOT, calls.created.storedName));
  });

  await test('upload accepts a JPEG whose header parses', async () => {
    const { svc, calls } = makeSvc();
    const att: any = await svc.upload(imgFile(jpeg(), 'image/jpeg', 'p.jpg'), undefined, 'u-1', 'admin1');
    assert.strictEqual(att.mimeType, 'image/jpeg');
    fs.unlinkSync(path.join(UPLOAD_ROOT, calls.created.storedName));
  });

  await test('upload accepts a GIF (signature only; the header size read is null for GIF)', async () => {
    const { svc, calls } = makeSvc();
    const att: any = await svc.upload(imgFile(GIF, 'image/gif', 'p.gif'), undefined, 'u-1', 'admin1');
    assert.strictEqual(att.mimeType, 'image/gif');
    fs.unlinkSync(path.join(UPLOAD_ROOT, calls.created.storedName));
  });

  await test('upload refuses a truncated PNG header and writes nothing', async () => {
    const { svc, calls } = makeSvc();
    const truncated = png().subarray(0, 20); // signature + IHDR start, no full size fields
    await assert.rejects(
      () => svc.upload(imgFile(Buffer.from(truncated), 'image/png', 'p.png'), undefined, 'u-1', 'admin1'),
      /header could not be read/,
    );
    assert.strictEqual(calls.created, null, 'nothing stored');
  });

  await test('upload refuses a PNG with a bad IHDR and writes nothing', async () => {
    const { svc, calls } = makeSvc();
    const bad = Buffer.from(png());
    bad.write('XXXX', 12, 'ascii');
    await assert.rejects(
      () => svc.upload(imgFile(bad, 'image/png', 'p.png'), undefined, 'u-1', 'admin1'),
      /header could not be read/,
    );
    assert.strictEqual(calls.created, null, 'nothing stored');
  });

  await test('upload still refuses HTML claimed as PNG', async () => {
    const { svc, calls } = makeSvc();
    await assert.rejects(
      () => svc.upload(imgFile(Buffer.from('<html><script>alert(1)</script>'), 'image/png', 'p.png'), undefined, 'u-1', 'admin1'),
      /does not match/,
    );
    assert.strictEqual(calls.created, null, 'nothing stored');
  });

  fs.rmSync(UPLOAD_ROOT, { recursive: true, force: true });
  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) process.exit(1);
})();
