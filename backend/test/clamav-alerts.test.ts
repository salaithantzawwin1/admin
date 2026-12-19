/**
 * ClamAV health alerts: stale (>48h) definitions or unavailable scanner send
 * one in-app/Telegram/email notification to active ADMINISTRATION and
 * SYSTEM_ADMIN users, throttled by a per-recipient dedupe key.
 *
 * Run:  cd backend && node -r ts-node/register/transpile-only test/clamav-alerts.test.ts
 */
const assert = require('assert');
const {
  clamavAlertCopy,
  clamavAlertKey,
  clamavAlertBucket,
  CLAMAV_ALERT_LINK,
  CLAMAV_ALERT_REPEAT_MS,
  ClamavAlertsService,
} = require('../src/settings/clamav-alerts.service');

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

const NOW = new Date('2026-12-19T12:00:00.000Z');
const staleHealth = {
  enabled: true,
  status: 'stale',
  version: '1.5.5',
  definitionVersion: '28216',
  definitionDate: '2026-12-16T12:00:00.000Z',
  ageSeconds: 72 * 3600,
  checkedAt: NOW.toISOString(),
};
const unavailableHealth = {
  enabled: true,
  status: 'unavailable',
  version: null,
  definitionVersion: null,
  definitionDate: null,
  ageSeconds: null,
  checkedAt: NOW.toISOString(),
  message: 'Virus scanner did not answer in time',
};

function makeFakes(options: { rows?: { userId: string }[]; failFor?: string } = {}) {
  let query: any = null;
  const roles = options.rows ?? [{ userId: 'sys-1' }, { userId: 'admin-1' }, { userId: 'sys-1' }];
  const calls: any[] = [];
  const attempts: any[] = [];
  const seen = new Set<string>();
  const stored: any[] = [];
  let clock = NOW.getTime();
  const prisma = {
    userRole: {
      findMany: async (q: any) => {
        query = q;
        return roles;
      },
    },
    notification: {
      findMany: async (q: any) => {
        const userIds: string[] = q.where.userId.in;
        const prefix: string = q.where.dedupeKey.startsWith;
        const since: Date = q.where.createdAt.gte;
        return stored.filter(
          (r) =>
            userIds.includes(r.userId) &&
            r.type === q.where.type &&
            r.dedupeKey.startsWith(prefix) &&
            r.createdAt >= since,
        );
      },
    },
  };
  const notifications = {
    notify: async (data: any) => {
      attempts.push(data);
      if (options.failFor === data.userId) throw new Error('notification write failed');
      if (seen.has(data.dedupeKey)) {
        const err: any = new Error('Unique constraint failed');
        err.code = 'P2002';
        throw err;
      }
      seen.add(data.dedupeKey);
      calls.push(data);
      stored.push({
        userId: data.userId,
        type: data.type,
        dedupeKey: data.dedupeKey,
        createdAt: new Date(clock),
      });
      return { id: `n-${calls.length}` };
    },
  };
  const health = {
    getHealth: async () => staleHealth,
  };
  const svc = new ClamavAlertsService(prisma as never, notifications as never, health as never);
  return { svc, calls, attempts, seen, query: () => query, setClock: (ms: number) => { clock = ms; } };
}

(async () => {
  console.log('clamav alerts');

  await test('stale and unavailable produce alert copy; ok, warning and disabled do not', () => {
    const stale = clamavAlertCopy(staleHealth as never);
    assert.ok(stale);
    assert.strictEqual(stale!.status, 'stale');
    assert.ok(stale!.title.includes('ClamAV definitions are stale'));
    assert.ok(stale!.title.includes('72 hours old'));
    assert.ok(stale!.body.includes('ClamAV 1.5.5'));
    assert.ok(stale!.body.includes('definitions #28216'));
    assert.ok(stale!.body.includes('older than 48 hours'));

    const unavailable = clamavAlertCopy(unavailableHealth as never);
    assert.ok(unavailable);
    assert.strictEqual(unavailable!.status, 'unavailable');
    assert.ok(unavailable!.title.includes('ClamAV scanner is unavailable'));
    assert.ok(unavailable!.body.includes('Virus scanner did not answer in time'));
    assert.ok(unavailable!.body.includes('File uploads are refused'));

    for (const status of ['ok', 'warning', 'disabled']) {
      assert.strictEqual(
        clamavAlertCopy({ ...staleHealth, status } as never),
        null,
        `${status} must not alert`,
      );
    }
  });

  await test('dedupe key uses a 6-hour bucket and the recipient id', () => {
    assert.strictEqual(CLAMAV_ALERT_REPEAT_MS, 6 * 60 * 60 * 1000);
    const base = NOW.getTime();
    assert.strictEqual(clamavAlertBucket(base), clamavAlertBucket(base + 1000));
    assert.notStrictEqual(clamavAlertBucket(base), clamavAlertBucket(base + CLAMAV_ALERT_REPEAT_MS));
    assert.strictEqual(clamavAlertKey('stale', base, 'u1'), `clamav:stale:${clamavAlertBucket(base)}:u1`);
  });

  await test('stale check notifies active admins and sysadmins once per window', async () => {
    const { svc, calls, query, setClock } = makeFakes();
    setClock(NOW.getTime());
    const first = await svc.runCheck(NOW, staleHealth as never);
    assert.strictEqual(first.status, 'stale');
    assert.strictEqual(first.recipients, 2, 'duplicate role rows for sys-1 are collapsed');
    assert.strictEqual(first.sent, 2);
    assert.deepStrictEqual(calls.map((c) => c.userId).sort(), ['admin-1', 'sys-1']);
    assert.ok(calls.every((c) => c.type === 'CLAMAV_ALERT'));
    assert.ok(calls.every((c) => c.link === CLAMAV_ALERT_LINK));
    assert.ok(calls.every((c) => c.dedupeKey.startsWith('clamav:stale:')));
    assert.deepStrictEqual(query().where.role.name.in, ['ADMINISTRATION', 'SYSTEM_ADMIN']);
    assert.strictEqual(query().where.user.status, 'ACTIVE');

    const repeatAt = new Date(NOW.getTime() + 15 * 60 * 1000);
    setClock(repeatAt.getTime());
    const repeat = await svc.runCheck(repeatAt, staleHealth as never);
    assert.strictEqual(repeat.sent, 0, 'same 6-hour window does not send again');
    assert.strictEqual(calls.length, 2);

    const laterAt = new Date(NOW.getTime() + CLAMAV_ALERT_REPEAT_MS + 1000);
    setClock(laterAt.getTime());
    const later = await svc.runCheck(laterAt, staleHealth as never);
    assert.strictEqual(later.sent, 2, 'after 6 hours it re-alerts while still stale');
    assert.strictEqual(calls.length, 4);
  });

  await test('6-hour cooldown does not reset early at a bucket boundary', async () => {
    const { svc, calls, setClock } = makeFakes();
    const firstAt = new Date('2026-12-19T17:55:00.000Z'); // 5 min before a 6-hour bucket boundary
    setClock(firstAt.getTime());
    const first = await svc.runCheck(firstAt, staleHealth as never);
    assert.strictEqual(first.sent, 2);

    const afterBoundary = new Date('2026-12-19T18:10:00.000Z'); // new bucket, only 15 min later
    assert.notStrictEqual(clamavAlertBucket(firstAt.getTime()), clamavAlertBucket(afterBoundary.getTime()));
    setClock(afterBoundary.getTime());
    const second = await svc.runCheck(afterBoundary, staleHealth as never);
    assert.strictEqual(second.sent, 0, 'bucket change alone must not re-alert before 6 hours');
    assert.strictEqual(calls.length, 2);

    const laterAt = new Date(firstAt.getTime() + CLAMAV_ALERT_REPEAT_MS + 1000);
    setClock(laterAt.getTime());
    const third = await svc.runCheck(laterAt, staleHealth as never);
    assert.strictEqual(third.sent, 2);
  });

  await test('unavailable scanner notifies admins and sysadmins with the probe message', async () => {
    const { svc, calls } = makeFakes({ rows: [{ userId: 'sys-1' }, { userId: 'admin-1' }] });
    const result = await svc.runCheck(NOW, unavailableHealth as never);
    assert.strictEqual(result.status, 'unavailable');
    assert.strictEqual(result.sent, 2);
    assert.ok(calls.every((c) => c.title === 'ClamAV scanner is unavailable'));
    assert.ok(calls.every((c) => c.body.includes('Virus scanner did not answer in time')));
    assert.ok(calls.every((c) => c.dedupeKey.startsWith('clamav:unavailable:')));
  });

  await test('healthy, warning and disabled states send nothing', async () => {
    const { svc, calls } = makeFakes();
    for (const status of ['ok', 'warning', 'disabled']) {
      const result = await svc.runCheck(NOW, { ...staleHealth, status } as never);
      assert.strictEqual(result.sent, 0, `${status} must send nothing`);
    }
    assert.strictEqual(calls.length, 0);
  });

  await test('no active admin/sysadmin recipients means no alert and no crash', async () => {
    const { svc, calls } = makeFakes({ rows: [] });
    const result = await svc.runCheck(NOW, staleHealth as never);
    assert.strictEqual(result.recipients, 0);
    assert.strictEqual(result.sent, 0);
    assert.strictEqual(calls.length, 0);
  });

  await test('a failed write for one recipient does not stop the other recipient', async () => {
    const { svc, calls, attempts } = makeFakes({
      rows: [{ userId: 'sys-1' }, { userId: 'admin-1' }],
      failFor: 'sys-1',
    });
    const result = await svc.runCheck(NOW, staleHealth as never);
    assert.strictEqual(result.sent, 1);
    assert.strictEqual(attempts.length, 2);
    assert.strictEqual(calls.length, 1, 'only the recipient whose write succeeded is counted');
  });

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) process.exit(1);
})();
