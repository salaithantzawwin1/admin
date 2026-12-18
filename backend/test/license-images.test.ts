/**
 * License pictures accept PDFs alongside JPEG / PNG / WebP:
 *  - a real PDF (%PDF- bytes) is stored as .pdf, audited and served from disk;
 *  - a .txt file is refused — no database row and no file on disk;
 *  - a fake PDF (PDF name + MIME, non-PDF bytes) is refused — no row, no file;
 *  - removing a picture deletes the database row and the file on disk.
 *
 * Run:  cd backend && node -r ts-node/register/transpile-only test/license-images.test.ts
 */
const assert = require('assert');
const crypto = require('crypto');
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
      failures.push(`${name}: ${e instanceof Error ? e.message : String(e)}`);
      console.error(`  ✗ ${name}\n    ${e instanceof Error ? e.message : e}`);
    });
}

const UPLOAD_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'ams-license-images-'));
process.env.UPLOAD_PATH = UPLOAD_ROOT;

const { LicensesService, LICENSE_IMAGE_MAX } = require('../src/licenses/licenses.service');

const LIC_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ACTOR = { userId: 'u-admin', username: 'admin1' };
const PDF = Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n');

function file(buffer: Buffer, originalname: string, mimetype: string) {
  return { fieldname: 'file', originalname, encoding: '7bit', mimetype, size: buffer.length, buffer } as any;
}

function diskFiles(): string[] {
  const dir = path.join(UPLOAD_ROOT, 'license-images');
  return fs.existsSync(dir) ? fs.readdirSync(dir) : [];
}

function makeSvc() {
  const calls: any = { rows: [] as any[], created: [] as any[], deleted: [] as any[], audits: [] as any[] };
  const prisma = {
    importExportLicense: {
      findUnique: async ({ where }: any) => (where.id === LIC_ID ? { id: LIC_ID, name: 'Test License' } : null),
    },
    licenseImage: {
      count: async () => calls.rows.length,
      create: async ({ data }: any) => {
        const row = { id: crypto.randomUUID(), createdAt: new Date(), ...data };
        calls.rows.push(row);
        calls.created.push(data);
        return { id: row.id, mimeType: row.mimeType, size: row.size, createdAt: row.createdAt };
      },
      findMany: async () => calls.rows.map((r: any) => ({ id: r.id, mimeType: r.mimeType, size: r.size, createdAt: r.createdAt })),
      findFirst: async ({ where }: any) => {
        const row = calls.rows.find((r: any) => r.id === where.id && r.licenseId === where.licenseId);
        return row ? { ...row, license: { name: 'Test License' } } : null;
      },
      delete: async ({ where }: any) => {
        calls.deleted.push(where.id);
        calls.rows = calls.rows.filter((r: any) => r.id !== where.id);
        return {};
      },
    },
  };
  const audit = { log: async (row: any) => { calls.audits.push(row); } };
  const permissions = { userHas: async () => true };
  const svc = new LicensesService(prisma as any, audit as any, permissions as any);
  return { svc, calls };
}

(async () => {
  await test('accepts a real PDF — stored as .pdf on disk, row saved, audited', async () => {
    const { svc, calls } = makeSvc();
    const saved: any = await svc.uploadImage(LIC_ID, file(PDF, 'certificate.pdf', 'application/pdf'), ACTOR);
    assert.strictEqual(saved.mimeType, 'application/pdf');
    assert.strictEqual(saved.size, PDF.length);
    assert.strictEqual(calls.created.length, 1);
    assert.strictEqual(calls.created[0].mimeType, 'application/pdf');
    assert.match(calls.created[0].storedName, /^[0-9a-f-]{36}\.pdf$/);
    const onDisk = path.join(UPLOAD_ROOT, 'license-images', calls.created[0].storedName);
    assert.ok(fs.existsSync(onDisk), 'PDF written under UPLOAD_PATH/license-images');
    assert.deepStrictEqual(fs.readFileSync(onDisk), PDF, 'stored bytes match the uploaded PDF');
    const a = calls.audits.find((x: any) => x.action === 'LICENSE_IMAGE_ADDED');
    assert.ok(a, 'LICENSE_IMAGE_ADDED audited');
    assert.strictEqual(a.newValue.mimeType, 'application/pdf');
    assert.strictEqual(a.newValue.size, PDF.length);
  });

  await test('rejects a .txt file — no row, no file on disk', async () => {
    const { svc, calls } = makeSvc();
    const before = diskFiles().length;
    const txt = Buffer.from('this is a plain text note, not a license scan');
    await assert.rejects(
      () => svc.uploadImage(LIC_ID, file(txt, 'notes.txt', 'text/plain'), ACTOR),
      /Only JPEG, PNG, WebP images or PDF files are allowed/,
    );
    assert.strictEqual(calls.created.length, 0);
    assert.strictEqual(calls.rows.length, 0);
    assert.strictEqual(diskFiles().length, before);
  });

  await test('rejects a fake PDF (PDF name + MIME, non-PDF bytes) — no row, no file on disk', async () => {
    const { svc, calls } = makeSvc();
    const before = diskFiles().length;
    const fake = Buffer.from('<html><body>this is not a PDF</body></html>');
    await assert.rejects(
      () => svc.uploadImage(LIC_ID, file(fake, 'fake.pdf', 'application/pdf'), ACTOR),
      /Only JPEG, PNG, WebP images or PDF files are allowed/,
    );
    assert.strictEqual(calls.created.length, 0);
    assert.strictEqual(calls.rows.length, 0);
    assert.strictEqual(diskFiles().length, before);
  });

  await test('removing a picture deletes the database row and the disk file', async () => {
    const { svc, calls } = makeSvc();
    const saved: any = await svc.uploadImage(LIC_ID, file(PDF, 'certificate.pdf', 'application/pdf'), ACTOR);
    const storedName = calls.rows[0].storedName;
    const onDisk = path.join(UPLOAD_ROOT, 'license-images', storedName);
    assert.ok(fs.existsSync(onDisk), 'file exists before removal');
    const res: any = await svc.removeImage(LIC_ID, saved.id, ACTOR);
    assert.strictEqual(res.ok, true);
    assert.deepStrictEqual(calls.deleted, [saved.id]);
    assert.strictEqual(calls.rows.length, 0);
    assert.strictEqual(fs.existsSync(onDisk), false, 'disk file removed with the row');
    const a = calls.audits.find((x: any) => x.action === 'LICENSE_IMAGE_REMOVED');
    assert.ok(a, 'LICENSE_IMAGE_REMOVED audited');
  });

  await test('refuses an eleventh PDF when ten are stored, and removing one frees a slot', async () => {
    const { svc, calls } = makeSvc();
    for (let i = 0; i < LICENSE_IMAGE_MAX; i++) {
      await svc.uploadImage(LIC_ID, file(PDF, `scan-${i + 1}.pdf`, 'application/pdf'), ACTOR);
    }
    const beforeDisk = diskFiles().length;
    assert.strictEqual(calls.rows.length, LICENSE_IMAGE_MAX);
    await assert.rejects(
      () => svc.uploadImage(LIC_ID, file(PDF, 'scan-11.pdf', 'application/pdf'), ACTOR),
      /Up to 10 files \(pictures or PDFs\) per license — remove one before adding another/,
    );
    assert.strictEqual(calls.rows.length, LICENSE_IMAGE_MAX, 'no extra row when full');
    assert.strictEqual(diskFiles().length, beforeDisk, 'no extra file written when full');
    await svc.removeImage(LIC_ID, calls.rows[0].id, ACTOR);
    const saved: any = await svc.uploadImage(LIC_ID, file(PDF, 'scan-11.pdf', 'application/pdf'), ACTOR);
    assert.strictEqual(saved.mimeType, 'application/pdf');
    assert.strictEqual(calls.rows.length, LICENSE_IMAGE_MAX);
  });

  fs.rmSync(UPLOAD_ROOT, { recursive: true, force: true });
  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) process.exit(1);
})();
