/**
 * Phase 4 upload security: archive (ZIP/DOCX/XLSX) checks and ClamAV INSTREAM.
 *
 * Run:  cd backend && node -r ts-node/register/transpile-only test/upload-security.test.ts
 */
const assert = require('assert');
const net = require('net');
const { ServiceUnavailableException, UnprocessableEntityException } = require('@nestjs/common');
const { assertSafeArchive, assertSafeUpload, instreamScan } = require('../src/util/upload-security');

let passed = 0;
const failures: string[] = [];
function test(name: string, fn: () => void | Promise<void>) {
  return Promise.resolve()
    .then(fn)
    .then(() => {
      passed++;
      console.log(`  ✓ ${name}`);
    })
    .catch((e: any) => {
      failures.push(`${name}: ${e instanceof Error ? e.message : String(e)}`);
      console.error(`  ✗ ${name}\n    ${e instanceof Error ? e.message : e}`);
    });
}

function withEnv(vars: Record<string, string | undefined>, fn: () => void | Promise<void>) {
  const before: Record<string, string | undefined> = {};
  for (const key of Object.keys(vars)) {
    before[key] = process.env[key];
    if (vars[key] === undefined) delete process.env[key];
    else process.env[key] = vars[key];
  }
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      for (const key of Object.keys(vars)) {
        if (before[key] === undefined) delete process.env[key];
        else process.env[key] = before[key];
      }
    });
}

/** Build a minimal stored ZIP (valid central directory) for archive tests. */
function makeZip(entries: { name: string; data?: Buffer; uncompressed?: number }[]) {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const data = entry.data ?? Buffer.alloc(0);
    const compressed = data.length;
    const uncompressed = entry.uncompressed ?? data.length;
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(0x800, 6);
    lh.writeUInt32LE(compressed, 18);
    lh.writeUInt32LE(uncompressed, 22);
    lh.writeUInt16LE(name.length, 26);
    const local = Buffer.concat([lh, name, data]);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0x800, 8);
    cd.writeUInt32LE(compressed, 20);
    cd.writeUInt32LE(uncompressed, 24);
    cd.writeUInt16LE(name.length, 28);
    cd.writeUInt32LE(offset, 42);
    centrals.push(Buffer.concat([cd, name]));
    locals.push(local);
    offset += local.length;
  }
  const centralBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralBuf, eocd]);
}

/** A tiny clamd stand-in: reads INSTREAM chunks and replies with one verdict. */
async function startFakeClamd(reply: string) {
  const chunks: Buffer[] = [];
  let resolvePayload: (b: Buffer) => void = () => undefined;
  const payload = new Promise<Buffer>((resolve) => {
    resolvePayload = resolve;
  });
  const server = net.createServer((socket) => {
    let pending = Buffer.alloc(0);
    let started = false;
    let replied = false;
    socket.on('data', (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk]);
      if (!started) {
        const marker = Buffer.from('zINSTREAM\0');
        const idx = pending.indexOf(marker);
        if (idx < 0) return;
        pending = pending.subarray(idx + marker.length);
        started = true;
      }
      while (!replied) {
        if (pending.length < 4) break;
        const len = pending.readUInt32BE(0);
        if (len === 0) {
          resolvePayload(Buffer.concat(chunks));
          replied = true;
          socket.end(reply);
          break;
        }
        if (pending.length < 4 + len) break;
        chunks.push(pending.subarray(4, 4 + len));
        pending = pending.subarray(4 + len);
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  return {
    port: address.port,
    payload,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

(async () => {
  console.log('upload security');
  const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

  await test('a valid OpenXML archive passes; archives with traversal or bombs are refused', () => {
    assert.doesNotThrow(() => assertSafeArchive(makeZip([{ name: 'word/document.xml', data: Buffer.from('<w:document/>') }]), DOCX));
    assert.throws(
      () => assertSafeArchive(makeZip([{ name: '../evil.xml', data: Buffer.from('x') }]), DOCX),
      (e: any) => e instanceof UnprocessableEntityException && e.getStatus() === 422 && /unsafe file path/.test(e.message),
    );
    assert.throws(
      () => assertSafeArchive(makeZip([{ name: '\\evil.xml', data: Buffer.from('x') }]), DOCX),
      (e: any) => e instanceof UnprocessableEntityException && e.getStatus() === 422 && /unsafe file path/.test(e.message),
    );
    assert.throws(
      () => assertSafeArchive(makeZip([{ name: 'big.bin', data: Buffer.from('x'), uncompressed: 60 * 1024 * 1024 }]), DOCX),
      (e: any) => e instanceof UnprocessableEntityException && e.getStatus() === 422 && /expanded size|compression ratio/.test(e.message),
    );
    const many = Array.from({ length: 1001 }, (_, i) => ({ name: `f${i}.xml`, data: Buffer.alloc(0) }));
    assert.throws(
      () => assertSafeArchive(makeZip(many), DOCX),
      (e: any) => e instanceof UnprocessableEntityException && e.getStatus() === 422 && /too many entries/.test(e.message),
    );
  });

  await test('non-OpenXML files skip the archive check; malformed OpenXML is refused', () => {
    assert.doesNotThrow(() => assertSafeArchive(Buffer.from('not a zip'), 'image/png'));
    assert.throws(
      () => assertSafeArchive(Buffer.from('not a zip at all'), DOCX),
      (e: any) => e instanceof UnprocessableEntityException && e.getStatus() === 422 && /not a valid ZIP archive/.test(e.message),
    );
  });

  await test('ClamAV INSTREAM framing and OK verdict', async () => {
    const fake = await startFakeClamd('stream: OK\0');
    try {
      const input = Buffer.concat([Buffer.alloc(70 * 1024, 0x41), Buffer.from('tail')]);
      const result = await instreamScan(input, { host: '127.0.0.1', port: fake.port });
      assert.deepStrictEqual(result, { verdict: 'OK' });
      assert.ok((await fake.payload).equals(input), 'streamed payload matches the file bytes');
    } finally {
      await fake.close();
    }
  });

  await test('ClamAV FOUND verdict returns the signature', async () => {
    const fake = await startFakeClamd('stream: Eicar-Test-Signature FOUND\0');
    try {
      const result = await instreamScan(Buffer.from('X5O!P%@AP'), { host: '127.0.0.1', port: fake.port });
      assert.deepStrictEqual(result, { verdict: 'FOUND', signature: 'Eicar-Test-Signature' });
    } finally {
      await fake.close();
    }
  });

  await test('a virus finding is refused with 422 and audited', async () => {
    const fake = await startFakeClamd('stream: Eicar-Test-Signature FOUND\0');
    try {
      await withEnv(
        { CLAMAV_ENABLED: 'true', CLAMAV_HOST: '127.0.0.1', CLAMAV_PORT: String(fake.port) },
        async () => {
          const audited: any[] = [];
          await assert.rejects(
            () =>
              assertSafeUpload(Buffer.from('X5O!P%@AP'), 'text/plain', {
                audit: { log: async (e: any) => audited.push(e) },
                userId: 'u-1',
                username: 'aungaung',
                module: 'UPLOADS',
                filename: 'eicar.txt',
              }),
            (e: any) => e instanceof UnprocessableEntityException && e.getStatus() === 422,
          );
          assert.strictEqual(audited.length, 1);
          assert.strictEqual(audited[0].action, 'UPLOAD_VIRUS_BLOCKED');
          assert.strictEqual(audited[0].severity, 'WARNING');
          assert.strictEqual(audited[0].newValue.signature, 'Eicar-Test-Signature');
        },
      );
    } finally {
      await fake.close();
    }
  });

  await test('archive refusal and unavailable scanner are audited; disabled scan skips ClamAV', async () => {
    const badAudit: any[] = [];
    await assert.rejects(
      () =>
        assertSafeUpload(makeZip([{ name: '../evil', data: Buffer.from('x') }]), DOCX, {
          audit: { log: async (e: any) => badAudit.push(e) },
          module: 'ATTACHMENTS',
        }),
      (e: any) => e instanceof UnprocessableEntityException && e.getStatus() === 422,
    );
    assert.strictEqual(badAudit[0].action, 'UPLOAD_ARCHIVE_REJECTED');

    await withEnv({ CLAMAV_ENABLED: 'true', CLAMAV_HOST: '127.0.0.1', CLAMAV_PORT: '1', CLAMAV_TIMEOUT_MS: '200' }, async () => {
      const downAudit: any[] = [];
      await assert.rejects(
        () => assertSafeUpload(Buffer.from('hello'), 'text/plain', { audit: { log: async (e: any) => downAudit.push(e) } }),
        (e: any) => e instanceof ServiceUnavailableException && e.getStatus() === 503,
      );
      assert.strictEqual(downAudit[0].action, 'UPLOAD_SCAN_UNAVAILABLE');
    });

    await withEnv({ CLAMAV_ENABLED: 'false' }, async () => {
      await assert.doesNotReject(() => assertSafeUpload(Buffer.from('hello'), 'text/plain'));
    });
  });

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) process.exit(1);
})();
