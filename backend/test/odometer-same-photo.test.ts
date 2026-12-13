/**
 * The same dashboard photo must not be accepted for both readings of one trip.
 *
 * CAR-202612-0007 and CAR-202612-0012 stored one picture as start AND end
 * (identical md5) — a 0 km trip that hid the real distance. The capture engine
 * now fingerprints the stripped bytes and refuses an upload that matches the
 * other leg's file, before anything is written.
 *
 * Run:  cd backend && node -r ts-node/register/transpile-only test/odometer-same-photo.test.ts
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
      failures.push(`${name}: ${e instanceof Error ? e.message : String(e)}`);
      console.error(`  ✗ ${name}\n    ${e instanceof Error ? e.message : e}`);
    });
}

const { OdometerCaptureService, photoFingerprint, fileFingerprint, samePhoto } = require('../src/cars/odometer-capture.service');

/**
 * A minimal JPEG (SOF0: height at +5, width at +7) padded to phone-photo size.
 * jpegSize walks marker segments, so APP0 must carry a consistent length.
 */
function jpeg(width = 1280, height = 720, pad = 12 * 1024): Buffer {
  const sof = Buffer.alloc(21);
  sof[0] = 0xff;
  sof[1] = 0xc0;
  sof.writeUInt16BE(17, 2); // segment length (incl. the 2 length bytes)
  sof[4] = 8; // sample precision
  sof.writeUInt16BE(height, 5);
  sof.writeUInt16BE(width, 7);
  sof[9] = 3;
  const app0Body = Buffer.from('JFIF\0', 'latin1');
  const app0 = Buffer.alloc(4 + app0Body.length);
  app0[0] = 0xff;
  app0[1] = 0xe0;
  app0.writeUInt16BE(2 + app0Body.length, 2);
  app0Body.copy(app0, 4);
  const head = Buffer.concat([Buffer.from([0xff, 0xd8]), app0, sof]);
  return pad > head.length ? Buffer.concat([head, Buffer.alloc(pad - head.length, 7)]) : head;
}

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'odo-same-'));
  process.env.UPLOAD_PATH = root;
  const svc = new OdometerCaptureService();
  const files = () => fs.readdirSync(path.join(root, 'odometer')).sort();

  const startBuf = jpeg();
  const endBufSame = Buffer.from(startBuf); // the CAR-0007 mistake: same bytes again
  const endBufDiff = jpeg(1280, 800, 13 * 1024); // a different return photo

  let startName: string;
  await test('stores the departure photo', async () => {
    const r = await svc.storePhoto('assignment', { buffer: startBuf }, null);
    startName = r.stored;
    assert.ok(startName && startName.endsWith('.jpg'));
    assert.deepStrictEqual(files(), [startName]);
  });

  await test('refuses the identical photo as the return reading, writes nothing', async () => {
    const before = files();
    await assert.rejects(
      () => svc.storePhoto('assignment', { buffer: endBufSame }, null, undefined, startName),
      /same photo as the other reading/,
    );
    assert.deepStrictEqual(files(), before, 'no orphan file left behind');
  });

  await test('accepts a different return photo', async () => {
    const r = await svc.storePhoto('assignment', { buffer: endBufDiff }, null, undefined, startName);
    assert.ok(r.stored && r.stored !== startName);
    assert.strictEqual(files().length, 2);
  });

  await test('re-saving the same stage with its own photo is not the other leg', async () => {
    // correction: same buffer again for THIS stage, otherPhoto = the return file
    const endName = files().find((f) => f !== startName);
    const r = await svc.storePhoto('assignment', { buffer: startBuf }, startName, undefined, endName);
    assert.ok(r.stored && r.stored !== startName, 'a fresh copy is stored for this stage');
  });

  await test('no photo sent (number-only correction) still reuses the stored file', async () => {
    const r = await svc.storePhoto('assignment', undefined, startName, undefined, files().find((f) => f !== startName));
    assert.strictEqual(r.stored, startName);
  });

  await test('fingerprints: identical bytes match, different bytes do not', () => {
    const a = photoFingerprint(startBuf, 'image/jpeg');
    assert.ok(samePhoto(a, a));
    assert.ok(!samePhoto(a, photoFingerprint(endBufDiff, 'image/jpeg')));
    assert.ok(!samePhoto(a, null));
    const onDisk = fileFingerprint(path.join(root, 'odometer', startName));
    assert.ok(onDisk, 'stored file reads back');
  });

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) process.exit(1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
