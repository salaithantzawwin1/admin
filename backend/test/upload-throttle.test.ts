/**
 * Per-user upload rate limit and daily byte quota (Phase 3).
 *
 * Run:  cd backend && node -r ts-node/register/transpile-only test/upload-throttle.test.ts
 */
const assert = require('assert');
const { HttpException } = require('@nestjs/common');
const {
  UploadThrottleService,
  UploadThrottleGuard,
  isMultipartUpload,
} = require('../src/auth/upload-throttle.service');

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
  const restore = () => {
    for (const key of Object.keys(vars)) {
      if (before[key] === undefined) delete process.env[key];
      else process.env[key] = before[key];
    }
  };
  return Promise.resolve().then(fn).finally(restore);
}

function ctx(req: any, res: any = { setHeader: (_k: string, _v: string) => undefined }) {
  return { switchToHttp: () => ({ getRequest: () => req, getResponse: () => res }) };
}

(async () => {
  console.log('upload throttle');

  await test('hourly request limit rejects the next upload and gives a retry time', () =>
    withEnv({ UPLOAD_RATE_LIMIT_PER_HOUR: '2', UPLOAD_QUOTA_MB_PER_DAY: '100' }, () => {
      const svc = new UploadThrottleService();
      assert.strictEqual(svc.consume('user-a', 100).allowed, true);
      assert.strictEqual(svc.consume('user-a', 100).allowed, true);
      const denied = svc.consume('user-a', 100);
      assert.strictEqual(denied.allowed, false);
      assert.strictEqual(denied.scope, 'count');
      assert.strictEqual(denied.limit, 2);
      assert.ok(denied.retryAfterSec && denied.retryAfterSec > 0);
      assert.strictEqual(svc.consume('user-b', 100).allowed, true, 'another user is not affected');
    }));

  await test('daily byte quota rejects when the next body would cross the limit', () =>
    withEnv({ UPLOAD_RATE_LIMIT_PER_HOUR: '0', UPLOAD_QUOTA_MB_PER_DAY: '1' }, () => {
      const svc = new UploadThrottleService();
      const MB = 1024 * 1024;
      assert.strictEqual(svc.consume('user-a', 600 * 1024).allowed, true);
      const denied = svc.consume('user-a', 600 * 1024);
      assert.strictEqual(denied.allowed, false);
      assert.strictEqual(denied.scope, 'bytes');
      assert.strictEqual(denied.limit, MB);
      assert.ok(denied.retryAfterSec && denied.retryAfterSec > 0);
      assert.strictEqual(svc.consume('user-a', 300 * 1024).allowed, true, 'a smaller body still fits');
      assert.strictEqual(svc.consume('user-a', 200 * 1024).allowed, false, 'remaining quota is enforced');
    }));

  await test('both limits at 0 disable throttling', () =>
    withEnv({ UPLOAD_RATE_LIMIT_PER_HOUR: '0', UPLOAD_QUOTA_MB_PER_DAY: '0' }, () => {
      const svc = new UploadThrottleService();
      for (let i = 0; i < 100; i++) assert.strictEqual(svc.consume('user-a', 99 * 1024 * 1024).allowed, true);
    }));

  await test('multipart detection covers upload methods and ignores JSON/GET', () => {
    assert.strictEqual(isMultipartUpload({ method: 'POST', headers: { 'content-type': 'multipart/form-data; boundary=x' } }), true);
    assert.strictEqual(isMultipartUpload({ method: 'PATCH', headers: { 'content-type': 'multipart/form-data; boundary=x' } }), true);
    assert.strictEqual(isMultipartUpload({ method: 'POST', headers: { 'content-type': 'application/json' } }), false);
    assert.strictEqual(isMultipartUpload({ method: 'GET', headers: { 'content-type': 'multipart/form-data' } }), false);
  });

  await test('guard sets Retry-After, audits the rejection and returns 429', () =>
    withEnv({ UPLOAD_RATE_LIMIT_PER_HOUR: '1', UPLOAD_QUOTA_MB_PER_DAY: '100' }, async () => {
      const svc = new UploadThrottleService();
      const audited: any[] = [];
      const guard = new UploadThrottleGuard(svc, { log: async (e: any) => audited.push(e) });
      const req = {
        method: 'POST',
        path: '/api/attachments/upload',
        user: { id: 'user-a', username: 'aungaung' },
        headers: { 'content-type': 'multipart/form-data; boundary=x', 'content-length': '1000' },
      };
      assert.strictEqual(await guard.canActivate(ctx(req) as any), true);
      let status = 0;
      const headers: Record<string, string> = {};
      await assert.rejects(
        () => guard.canActivate(ctx(req, { setHeader: (k: string, v: string) => { headers[k] = v; } }) as any),
        (e: any) => {
          status = e instanceof HttpException ? e.getStatus() : 0;
          return status === 429;
        },
      );
      assert.strictEqual(status, 429);
      assert.ok(Number(headers['Retry-After']) > 0, 'Retry-After header is set');
      assert.strictEqual(audited.length, 1);
      assert.strictEqual(audited[0].action, 'UPLOAD_RATE_LIMITED');
      assert.strictEqual(audited[0].module, 'SECURITY');
      assert.strictEqual(audited[0].severity, 'WARNING');
    }));

  await test('guard ignores non-upload requests', async () => {
    const guard = new UploadThrottleGuard(new UploadThrottleService(), { log: async () => undefined });
    const req = {
      method: 'POST',
      user: { id: 'user-a', username: 'aungaung' },
      headers: { 'content-type': 'application/json' },
    };
    assert.strictEqual(await guard.canActivate(ctx(req) as any), true);
  });

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) process.exit(1);
})();
