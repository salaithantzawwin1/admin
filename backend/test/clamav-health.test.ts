/**
 * Read-only ClamAV health: VERSION parsing, definition-age thresholds, query and cache.
 *
 * Run:  cd backend && node -r ts-node/register/transpile-only test/clamav-health.test.ts
 */
const assert = require('assert');
const net = require('net');
const {
  parseClamavVersion,
  clamavAgeStatus,
  ClamavHealthService,
} = require('../src/settings/clamav-health.service');

// Pin the clock: the fake clamd builds its VERSION date from Date.now() and
// the service reads Date.now() just before probing. On a live clock a probe
// that crosses a second boundary makes the 72h-old stamp younger than 72h, so
// ageSeconds lands on 71:59:59 and the stale assertion flakes.
const clock = require('./fake-clock');
clock.useFixedClock('2026-12-10T11:00:00+06:30');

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

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function versionLine(date: Date, definitionVersion = '28216') {
  const p = (n: number) => String(n).padStart(2, '0');
  const stamp = `${DAYS[date.getUTCDay()]} ${MONTHS[date.getUTCMonth()]} ${p(date.getUTCDate())} ${p(date.getUTCHours())}:${p(date.getUTCMinutes())}:${p(date.getUTCSeconds())} ${date.getUTCFullYear()}`;
  return `ClamAV 1.5.5/${definitionVersion}/${stamp}`;
}

async function startFakeVersionClamd(reply: () => string) {
  let connections = 0;
  const server = net.createServer((socket) => {
    connections++;
    socket.once('data', () => socket.end(`${reply()}\0`));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  return {
    port: address.port,
    connections: () => connections,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

(async () => {
  console.log('clamav health');

  await test('parses the VERSION reply and validates dates', () => {
    const parsed = parseClamavVersion('ClamAV 1.5.5/28216/Sat Dec 19 06:27:06 2026\0');
    assert.deepStrictEqual(parsed, {
      version: '1.5.5',
      definitionVersion: '28216',
      definitionDate: '2026-12-19T06:27:06.000Z',
      definitionTimestamp: Date.UTC(2026, 11, 19, 6, 27, 6),
    });
    assert.strictEqual(parseClamavVersion('not a version'), null);
    assert.strictEqual(parseClamavVersion('ClamAV 1.5.5/1/Sat Feb 31 00:00:00 2026'), null);
  });

  await test('classifies definition age: ok up to 24h, warning up to 48h, then stale', () => {
    assert.strictEqual(clamavAgeStatus(0), 'ok');
    assert.strictEqual(clamavAgeStatus(24 * 3600), 'ok');
    assert.strictEqual(clamavAgeStatus(24 * 3600 + 1), 'warning');
    assert.strictEqual(clamavAgeStatus(48 * 3600), 'warning');
    assert.strictEqual(clamavAgeStatus(48 * 3600 + 1), 'stale');
  });

  await test('reports fresh definitions and caches the clamd probe', async () => {
    const fake = await startFakeVersionClamd(() => versionLine(new Date(Date.now() - 2 * 3600 * 1000)));
    try {
      await withEnv(
        { CLAMAV_ENABLED: 'true', CLAMAV_HOST: '127.0.0.1', CLAMAV_PORT: String(fake.port) },
        async () => {
          const svc = new ClamavHealthService();
          const first = await svc.getHealth();
          assert.strictEqual(first.status, 'ok');
          assert.strictEqual(first.enabled, true);
          assert.strictEqual(first.version, '1.5.5');
          assert.strictEqual(first.definitionVersion, '28216');
          assert.ok(first.definitionDate);
          assert.ok(first.ageSeconds >= 2 * 3600 && first.ageSeconds < 2 * 3600 + 300);
          const second = await svc.getHealth();
          assert.strictEqual(second.definitionVersion, '28216');
          assert.strictEqual(second.checkedAt, first.checkedAt, 'cached result keeps the real probe time');
          assert.strictEqual(fake.connections(), 1, 'second call uses the 5-minute cache');
        },
      );
    } finally {
      await fake.close();
    }
  });

  await test('reports stale definitions', async () => {
    const fake = await startFakeVersionClamd(() => versionLine(new Date(Date.now() - 72 * 3600 * 1000)));
    try {
      await withEnv(
        { CLAMAV_ENABLED: 'true', CLAMAV_HOST: '127.0.0.1', CLAMAV_PORT: String(fake.port) },
        async () => {
          const health = await new ClamavHealthService().getHealth();
          assert.strictEqual(health.status, 'stale');
          assert.ok(health.ageSeconds >= 72 * 3600);
        },
      );
    } finally {
      await fake.close();
    }
  });

  await test('reports disabled and unreachable states cleanly', async () => {
    await withEnv({ CLAMAV_ENABLED: 'false' }, async () => {
      const disabled = await new ClamavHealthService().getHealth();
      assert.strictEqual(disabled.status, 'disabled');
      assert.strictEqual(disabled.enabled, false);
      assert.strictEqual(disabled.version, null);
    });
    await withEnv(
      { CLAMAV_ENABLED: 'true', CLAMAV_HOST: '127.0.0.1', CLAMAV_PORT: '1' },
      async () => {
        const down = await new ClamavHealthService().getHealth();
        assert.strictEqual(down.status, 'unavailable');
        assert.strictEqual(down.enabled, true);
        assert.ok(down.message);
      },
    );
  });

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) process.exit(1);
})();
