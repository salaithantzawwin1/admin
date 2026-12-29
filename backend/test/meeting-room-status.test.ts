/**
 * Meeting room status lifecycle — BOOKED before start, IN_USE at start,
 * AVAILABLE after end. Pinned clock + in-memory room/booking store; the REAL
 * MeetingRoomsService.syncRoomStatuses() runs the same queries as the cron.
 *
 * Run:  cd backend && node -r ts-node/register/transpile-only test/meeting-room-status.test.ts
 */
const assert = require('assert');
const clock = require('./fake-clock');
clock.useFixedClock('2026-12-29T10:00:00+06:30');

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

const { MeetingRoomsService } = require('../src/meeting-rooms/meeting-rooms.service');

const at = (hhmm: string) => new Date(`2026-12-29T${hhmm}:00+06:30`);

function makeService(initial: { status: string; bookings: Array<{ id: string; requestId: string; start: string; end: string }> }) {
  const rooms: Record<string, { id: string; status: string }> = {
    'room-a': { id: 'room-a', status: initial.status },
  };
  const bookings = initial.bookings.map((b) => ({
    id: b.id,
    requestId: b.requestId,
    roomId: 'room-a',
    status: 'IN_PROGRESS',
    startTime: at(b.start),
    endTime: at(b.end),
  }));

  const matches = (where: any, b: any) => {
    if (typeof where.roomId === 'string' && b.roomId !== where.roomId) return false;
    if (where.roomId && typeof where.roomId === 'object' && 'not' in where.roomId && where.roomId.not === null && b.roomId === null) return false;
    if (where.requestId?.not && b.requestId === where.requestId.not) return false;
    if (where.status?.in && !where.status.in.includes(b.status)) return false;
    if (where.startTime?.lte && !(b.startTime <= where.startTime.lte)) return false;
    if (where.startTime?.gt && !(b.startTime > where.startTime.gt)) return false;
    if (where.endTime?.gt && !(b.endTime > where.endTime.gt)) return false;
    return true;
  };

  const prisma: any = {
    meetingRoomRequest: {
      findMany: async (a: any) => {
        const rows = bookings.filter((b) => matches(a?.where ?? {}, b));
        if (a?.distinct?.includes('roomId')) {
          return [...new Set(rows.map((b) => b.roomId))].map((roomId) => ({ roomId }));
        }
        return rows;
      },
      count: async (a: any) => bookings.filter((b) => matches(a?.where ?? {}, b)).length,
    },
    meetingRoom: {
      findUnique: async (a: any) => rooms[a?.where?.id] ?? null,
      update: async (a: any) => {
        rooms[a.where.id].status = a.data.status;
        return rooms[a.where.id];
      },
    },
    $transaction: async (arg: any) => (typeof arg === 'function' ? arg(prisma) : Promise.all(arg)),
  };

  const svc = new MeetingRoomsService(
    prisma,
    {} as any,
    { notify: async () => undefined } as any,
    { log: async () => undefined } as any,
    { forUser: async () => [], userHas: async () => false, usersWithPermissions: async () => [] } as any,
    { sendRaw: async () => undefined } as any,
  );
  return { svc, rooms, bookings };
}

async function main() {
  console.log('\n-- meeting room status lifecycle --');

  await test('10:00 stale IN_USE future booking (12:00-13:00) → BOOKED', async () => {
    const { svc, rooms } = makeService({ status: 'IN_USE', bookings: [{ id: 'b1', requestId: 'req-1', start: '12:00', end: '13:00' }] });
    assert.strictEqual(await svc.syncRoomStatuses(), 1);
    assert.strictEqual(rooms['room-a'].status, 'BOOKED');
  });

  await test('11:59:59 still BOOKED', async () => {
    const { svc, rooms } = makeService({ status: 'BOOKED', bookings: [{ id: 'b1', requestId: 'req-1', start: '12:00', end: '13:00' }] });
    clock.setClock('2026-12-29T11:59:59+06:30');
    assert.strictEqual(await svc.syncRoomStatuses(), 0);
    assert.strictEqual(rooms['room-a'].status, 'BOOKED');
  });

  await test('12:00:00 exactly → IN_USE', async () => {
    const { svc, rooms } = makeService({ status: 'BOOKED', bookings: [{ id: 'b1', requestId: 'req-1', start: '12:00', end: '13:00' }] });
    clock.setClock('2026-12-29T12:00:00+06:30');
    assert.strictEqual(await svc.syncRoomStatuses(), 1);
    assert.strictEqual(rooms['room-a'].status, 'IN_USE');
  });

  await test('12:59:59 stays IN_USE', async () => {
    const { svc, rooms } = makeService({ status: 'IN_USE', bookings: [{ id: 'b1', requestId: 'req-1', start: '12:00', end: '13:00' }] });
    clock.setClock('2026-12-29T12:59:59+06:30');
    assert.strictEqual(await svc.syncRoomStatuses(), 0);
    assert.strictEqual(rooms['room-a'].status, 'IN_USE');
  });

  await test('13:00:01 after end → AVAILABLE', async () => {
    const { svc, rooms } = makeService({ status: 'IN_USE', bookings: [{ id: 'b1', requestId: 'req-1', start: '12:00', end: '13:00' }] });
    clock.setClock('2026-12-29T13:00:01+06:30');
    assert.strictEqual(await svc.syncRoomStatuses(), 1);
    assert.strictEqual(rooms['room-a'].status, 'AVAILABLE');
  });

  await test('gap after first booking with a later booking → BOOKED', async () => {
    const { svc, rooms } = makeService({
      status: 'IN_USE',
      bookings: [
        { id: 'b1', requestId: 'req-1', start: '12:00', end: '13:00' },
        { id: 'b2', requestId: 'req-2', start: '14:00', end: '15:00' },
      ],
    });
    clock.setClock('2026-12-29T13:00:01+06:30');
    assert.strictEqual(await svc.syncRoomStatuses(), 1);
    assert.strictEqual(rooms['room-a'].status, 'BOOKED');
  });

  await test('back-to-back bookings stay IN_USE at the boundary', async () => {
    const { svc, rooms } = makeService({
      status: 'IN_USE',
      bookings: [
        { id: 'b1', requestId: 'req-1', start: '12:00', end: '13:00' },
        { id: 'b2', requestId: 'req-2', start: '13:00', end: '14:00' },
      ],
    });
    clock.setClock('2026-12-29T13:00:00+06:30');
    assert.strictEqual(await svc.syncRoomStatuses(), 0);
    assert.strictEqual(rooms['room-a'].status, 'IN_USE');
  });

  await test('manual UNDER_MAINTENANCE is never overwritten', async () => {
    const { svc, rooms } = makeService({ status: 'UNDER_MAINTENANCE', bookings: [{ id: 'b1', requestId: 'req-1', start: '12:00', end: '13:00' }] });
    clock.setClock('2026-12-29T12:30:00+06:30');
    assert.strictEqual(await svc.syncRoomStatuses(), 0);
    assert.strictEqual(rooms['room-a'].status, 'UNDER_MAINTENANCE');
  });

  console.log(`\n  ${passed} passed, ${failures.length} failed`);
  if (failures.length > 0) {
    for (const f of failures) console.error(`  FAIL ${f}`);
    process.exit(1);
  }
}

main();
