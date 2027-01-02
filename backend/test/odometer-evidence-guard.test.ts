/**
 * Odometer evidence must be a real dashboard photo.
 *
 * A 96×96 test gradient (786 bytes) was once accepted as a ferry departure
 * photo, sat on an OPEN trip and would have become odometer evidence. The
 * capture engine refuses anything that is obviously not a phone picture before
 * the file is written. The rule is a 200 px short edge plus an 80,000-pixel
 * total area, so wide 962×271 dashboard crops are accepted.
 *
 * Run:  cd backend && node -r ts-node/register/transpile-only test/odometer-evidence-guard.test.ts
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

const { imageSize } = require('../src/util/image-sniff');
const { OdometerCaptureService } = require('../src/cars/odometer-capture.service');

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** A header-only PNG of the given size (the guard reads the header, not pixels). */
function png(width: number, height: number, padTo = 0): Buffer {
  const ihdr = Buffer.alloc(25);
  ihdr.writeUInt32BE(13, 0);
  ihdr.write('IHDR', 4, 'ascii');
  ihdr.writeUInt32BE(width, 8);
  ihdr.writeUInt32BE(height, 12);
  ihdr[16] = 8; // bit depth
  ihdr[17] = 2; // colour type: RGB
  const iend = Buffer.alloc(12);
  iend.writeUInt32BE(0, 0);
  iend.write('IEND', 4, 'ascii');
  const head = Buffer.concat([PNG_SIG, ihdr, iend]);
  return padTo > head.length ? Buffer.concat([head, Buffer.alloc(padTo - head.length)]) : head;
}

/** A minimal JPEG: SOI, APP0, then SOF0 with the frame size. */
function jpeg(width: number, height: number): Buffer {
  const app0 = Buffer.from([0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00]);
  const sof = Buffer.alloc(21);
  sof[0] = 0xff;
  sof[1] = 0xc0;
  sof.writeUInt16BE(17, 2);
  sof[4] = 8;
  sof.writeUInt16BE(height, 5);
  sof.writeUInt16BE(width, 7);
  sof[9] = 3;
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app0, sof]);
}

/** A WebP VP8X header with the 24-bit canvas size. */
function webpVp8x(width: number, height: number): Buffer {
  const b = Buffer.alloc(30);
  b.write('RIFF', 0, 'ascii');
  b.writeUInt32LE(22, 4);
  b.write('WEBP', 8, 'ascii');
  b.write('VP8X', 12, 'ascii');
  b.writeUInt32LE(10, 16);
  const w = width - 1;
  const h = height - 1;
  b[24] = w & 0xff;
  b[25] = (w >> 8) & 0xff;
  b[26] = (w >> 16) & 0xff;
  b[27] = h & 0xff;
  b[28] = (h >> 8) & 0xff;
  b[29] = (h >> 16) & 0xff;
  return b;
}

async function main() {
  // ------------------------------------------------------------ header parsing
  await test('reads JPEG frame dimensions from the SOF marker', () => {
    assert.deepStrictEqual(imageSize(jpeg(1280, 720)), { width: 1280, height: 720 });
  });

  await test('reads PNG dimensions from IHDR', () => {
    assert.deepStrictEqual(imageSize(png(800, 600)), { width: 800, height: 600 });
  });

  await test('reads WebP VP8X canvas dimensions', () => {
    assert.deepStrictEqual(imageSize(webpVp8x(1920, 1080)), { width: 1920, height: 1080 });
  });

  await test('returns null for bytes that are not a readable image header', () => {
    assert.strictEqual(imageSize(Buffer.from('not an image at all, just text')), null);
  });

  // ------------------------------------------------------------ the guard itself
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'odo-guard-'));
  process.env.UPLOAD_PATH = root;
  const svc = new OdometerCaptureService();
  // a refused photo must not even create the folder
  const written = () => {
    const dir = path.join(root, 'ferry');
    return fs.existsSync(dir) ? fs.readdirSync(dir) : [];
  };

  await test('refuses the 786-byte test image and writes nothing', async () => {
    const tiny = png(96, 96, 786);
    await assert.rejects(
      () => svc.storePhoto('ferry', { buffer: tiny }, null),
      /too small to be an odometer photo/,
    );
    assert.deepStrictEqual(written(), [], 'a refused photo leaves no file behind');
  });

  await test('refuses a large file whose image is only a thumbnail', async () => {
    const thumbnail = png(96, 96, 20 * 1024);
    await assert.rejects(
      () => svc.storePhoto('ferry', { buffer: thumbnail }, null),
      /too small \(this one is 96×96 px\) — it must be at least 200 px on the short edge and 80,000 total pixels/,
    );
    assert.deepStrictEqual(written(), []);
  });

  await test('refuses a photo with a short edge below 200 px', async () => {
    const narrow = png(199, 500, 40 * 1024);
    await assert.rejects(
      () => svc.storePhoto('ferry', { buffer: narrow }, null),
      /too small \(this one is 199×500 px\)/,
    );
    assert.deepStrictEqual(written(), []);
  });

  await test('refuses a photo with fewer than 80,000 total pixels', async () => {
    const small = png(250, 300, 40 * 1024);
    await assert.rejects(
      () => svc.storePhoto('ferry', { buffer: small }, null),
      /too small \(this one is 250×300 px\)/,
    );
    assert.deepStrictEqual(written(), []);
  });

  await test('accepts wide dashboard crops (962×271 and 408×248)', async () => {
    for (const [width, height] of [[962, 271], [408, 248]] as const) {
      const crop = png(width, height, 40 * 1024);
      const { stored } = await svc.storePhoto('ferry', { buffer: crop }, null);
      assert.ok(stored && /\.png$/.test(stored), `${width}×${height} stored`);
    }
  });

  await test('accepts the exact 200 px short-edge boundary (200×400)', async () => {
    const boundary = png(200, 400, 40 * 1024);
    const { stored } = await svc.storePhoto('ferry', { buffer: boundary }, null);
    assert.ok(stored && /\.png$/.test(stored), '200×400 is 80,000 pixels');
  });

  await test('accepts a real-sized dashboard photo and stores it', async () => {
    const photo = png(800, 600, 40 * 1024);
    const { stored } = await svc.storePhoto('ferry', { buffer: photo }, null);
    assert.ok(stored && /^[0-9a-f-]{36}\.png$/.test(stored), 'a generated name on the row');
    const saved = fs.readFileSync(path.join(root, 'ferry', stored));
    assert.ok(saved.subarray(0, 8).equals(PNG_SIG), 'the stored file is the image');
    assert.strictEqual(saved.length, photo.length);
  });

  await test('a JPEG dashboard photo passes too', async () => {
    const photo = Buffer.concat([jpeg(1920, 1080), Buffer.alloc(30 * 1024)]);
    const { stored } = await svc.storePhoto('ferry', { buffer: photo }, null);
    assert.ok(stored && stored.endsWith('.jpg'));
  });

  fs.rmSync(root, { recursive: true, force: true });

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) {
    failures.forEach((f) => console.error(` - ${f}`));
    process.exit(1);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
