/**
 * P3-4 (Req 17 / ND-5) — email outbox behaviour.
 *
 * In-app stays the system of record; email is queued only when enabled.
 * These tests pin the safe defaults: no config → no rows; disabled →
 * no rows; type filter respected; users without an email address get no
 * row; the worker retries with backoff and gives up as FAILED; a sending
 * failure never throws out of drainOnce.
 */
import {
  parseEmailConfig,
  emailAllowedForType,
  DEFAULT_EMAIL_CONFIG,
} from '../src/notifications/email-config.service';
import {
  NotificationDeliveriesService,
  MAX_DELIVERY_ATTEMPTS,
  nextRetryDelayMs,
} from '../src/notifications/notification-deliveries.service';

let passed = 0;
let failed = 0;
function check(name: string, cond: boolean) {
  if (cond) { passed++; console.log(`  ok - ${name}`); }
  else { failed++; console.log(`  FAIL - ${name}`); }
}

console.log('== parseEmailConfig defaults ==');
{
  const d = parseEmailConfig(null);
  check('null value -> defaults, email off', d.enabled === false && d.host === '' && d.port === 587);
  check('default notifyRequesterOnIntermediate is false', d.notifyRequesterOnIntermediate === false);
  check('default types empty (all types when enabled)', d.types.length === 0);
  const bad = parseEmailConfig('{broken json');
  check('broken JSON -> defaults', bad.enabled === false && bad.host === '');
  const on = parseEmailConfig(JSON.stringify({ enabled: true, host: 'smtp.test', port: 2525, types: ['FINAL_APPROVED'] }));
  check('explicit true enables', on.enabled === true && on.host === 'smtp.test' && on.port === 2525);
  check('truthy non-true junk stays off', parseEmailConfig(JSON.stringify({ enabled: 'yes' })).enabled === false);
}

console.log('== emailAllowedForType gate ==');
{
  check('disabled config allows nothing', emailAllowedForType(DEFAULT_EMAIL_CONFIG, 'FINAL_APPROVED') === false);
  const on = { ...DEFAULT_EMAIL_CONFIG, enabled: true, host: 'smtp.test' };
  check('enabled + host + empty types allows any type', emailAllowedForType(on, 'PO_APPROVED') === true);
  const noHost = { ...DEFAULT_EMAIL_CONFIG, enabled: true, host: '' };
  check('enabled without host allows nothing', emailAllowedForType(noHost, 'PO_APPROVED') === false);
  const filtered = { ...on, types: ['FINAL_APPROVED'] };
  check('type filter allows listed type', emailAllowedForType(filtered, 'FINAL_APPROVED') === true);
  check('type filter blocks unlisted type', emailAllowedForType(filtered, 'REMINDER') === false);
}

console.log('== retry backoff ==');
{
  check('attempt 1 -> 1 minute', nextRetryDelayMs(1) === 60_000);
  check('attempt 2 -> 5 minutes', nextRetryDelayMs(2) === 5 * 60_000);
  check('attempt 3 -> 15 minutes', nextRetryDelayMs(3) === 15 * 60_000);
  check('attempt 4 -> 1 hour', nextRetryDelayMs(4) === 60 * 60_000);
  check('attempt 5 -> gives up (null)', nextRetryDelayMs(5) === null);
  check('MAX_DELIVERY_ATTEMPTS is 5', MAX_DELIVERY_ATTEMPTS === 5);
}

// --- fakes ---
function fakePrisma(users: Record<string, { email: string | null }>) {
  const created: any[] = [];
  const rows = new Map<string, any>();
  let seq = 0;
  return {
    created,
    rows,
    user: {
      findUnique: async ({ where }: any) => users[where.id] ?? null,
    },
    notificationDelivery: {
      create: async ({ data, select }: any) => {
        const row = { id: `d${++seq}`, attempts: 0, status: 'PENDING', nextAttemptAt: null, ...data };
        created.push(row);
        rows.set(row.id, row);
        return row;
      },
      findMany: async () => [...rows.values()].filter((r) => r.status === 'PENDING'),
      update: async ({ where, data }: any) => {
        const row = rows.get(where.id);
        Object.assign(row, data);
        return row;
      },
      count: async ({ where }: any) => [...rows.values()].filter((r) => r.status === where.status).length,
    },
  };
}

function makeService(prisma: any, sendImpl: (m: any) => Promise<void>) {
  const config: any = { getRaw: async () => ({ ...DEFAULT_EMAIL_CONFIG, enabled: true, host: 'smtp.test', from: 'ams@test' }) };
  const transport: any = { send: sendImpl };
  return new NotificationDeliveriesService(prisma as never, config, transport);
}

async function main() {
  console.log('== enqueueFor ==');
  {
    const prisma = fakePrisma({ u1: { email: 'a@test' }, u2: { email: null } });
    const svc = makeService(prisma, async () => undefined);
    const n = await svc.enqueueFor({ userId: 'u1', type: 'FINAL_APPROVED', title: 'T', body: 'B' });
    check('enabled + address -> 1 row queued', n === 1 && prisma.created.length === 1);
    check('row carries recipient + subject', prisma.created[0].recipient === 'a@test' && prisma.created[0].subject === 'T');
    const n2 = await svc.enqueueFor({ userId: 'u2', type: 'FINAL_APPROVED', title: 'T' });
    check('no email address -> 0 rows', n2 === 0 && prisma.created.length === 1);
    const n3 = await svc.enqueueFor({ userId: 'ghost', type: 'FINAL_APPROVED', title: 'T' });
    check('unknown user -> 0 rows', n3 === 0);
  }
  {
    // disabled config: no row even with an address
    const prisma = fakePrisma({ u1: { email: 'a@test' } });
    const svc = new NotificationDeliveriesService(
      prisma as never,
      { getRaw: async () => ({ ...DEFAULT_EMAIL_CONFIG }) } as never,
      { send: async () => undefined } as never,
    );
    const n = await svc.enqueueFor({ userId: 'u1', type: 'FINAL_APPROVED', title: 'T' });
    check('disabled email -> 0 rows (today\'s behaviour preserved)', n === 0 && prisma.created.length === 0);
  }

  console.log('== drainOnce ==');
  {
    const prisma = fakePrisma({ u1: { email: 'a@test' } });
    let sends = 0;
    const svc = makeService(prisma, async () => { sends++; });
    await svc.enqueueFor({ userId: 'u1', type: 'FINAL_APPROVED', title: 'Hello', body: 'Body' });
    const res = await svc.drainOnce();
    check('successful send -> sent=1, transport called once', res.sent === 1 && sends === 1);
    const row = prisma.created[0];
    check('row marked SENT with sentAt', row.status === 'SENT' && !!row.sentAt && row.attempts === 1);
  }
  {
    const prisma = fakePrisma({ u1: { email: 'a@test' } });
    const svc = makeService(prisma, async () => { throw new Error('SMTP down'); });
    await svc.enqueueFor({ userId: 'u1', type: 'FINAL_APPROVED', title: 'Hello' });
    const res = await svc.drainOnce();
    const row = prisma.created[0];
    check('failed send -> retried, not failed, error kept', res.retried === 1 && res.failed === 0);
    check('row stays PENDING with nextAttemptAt + lastError', row.status === 'PENDING' && !!row.nextAttemptAt && row.lastError === 'SMTP down');
    // simulate attempts reaching the cap
    row.attempts = MAX_DELIVERY_ATTEMPTS - 1;
    row.nextAttemptAt = new Date(Date.now() - 1000);
    const res2 = await svc.drainOnce();
    check('final attempt -> FAILED', res2.failed === 1 && row.status === 'FAILED' && row.attempts === MAX_DELIVERY_ATTEMPTS);
  }

  console.log(`\nnotifications-email: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main().catch((e) => { console.error(e); process.exit(1); });
