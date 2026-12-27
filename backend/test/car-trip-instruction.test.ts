/**
 * Trip Instructions: optional text Administration enters when assigning a car
 * (and can edit later in Car Request Details) — stored on CarAssignment and
 * shown on the driver's Telegram assignment card.
 *
 * Mock Prisma + stubbed Telegram/Audit/Notifications, REAL
 * CarsService.adminEditCarRequest and TelegramService.assignmentBody.
 */
const assert = require('assert');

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
      console.error(`  ✗ ${name}\n    ${e instanceof Error ? e.stack : e}`);
    });
}

process.env.UPLOAD_PATH = require('os').tmpdir() + '/ams-trip-instruction-' + process.pid;

const { CarsService } = require('../src/cars/cars.service');
const { buildAssignmentBody } = require('../src/telegram/telegram.service');

const ASSIGN_ID = 'a-trip';
const REQ_CHAT = '9191';

type Row = Record<string, any>;

function buildCars(assignmentOver: Row = {}, opts: { status?: string; assignment?: Row | null } = {}) {
  const assignment = opts.assignment === undefined
    ? {
        id: ASSIGN_ID,
        tripInstruction: null as string | null,
        releasedAt: null,
        driverBackAtOfficeAt: null,
        ...assignmentOver,
      }
    : opts.assignment;
  const updates: Row[] = [];
  const audits: Row[] = [];
  const notes: Row[] = [];
  const repaints: Row[] = [];
  const notices: Row[] = [];
  const tx = {
    carRequest: { update: async () => ({}) },
    requestDocument: { update: async () => ({}) },
    carAssignment: {
      update: async (args: Row) => {
        updates.push(args);
        if (assignment) Object.assign(assignment, args.data ?? {});
        return assignment;
      },
    },
  };
  const prisma: any = {
    requestDocument: {
      findUnique: async () => ({
        id: 'r-1',
        docType: 'CAR_REQUEST',
        docNumber: 'CAR-202612-0001',
        status: opts.status ?? 'IN_PROGRESS',
        requesterId: 'u-rq',
        carRequest: {
          destination: 'Head Office',
          purpose: 'Meeting',
          passengers: 2,
          driverRequired: true,
          assignment,
        },
      }),
    },
    $transaction: async (fn: (t: Row) => Promise<unknown>) => fn(tx),
  };
  const notifications = { notify: async (n: Row) => { notes.push(n); } };
  const audit = { log: async (e: Row) => { audits.push(e); } };
  const telegram = {
    sendAssignment: async (id: string, editInPlace?: boolean) => { repaints.push({ id, editInPlace }); },
    sendTripChangeNotice: async (id: string, changes: Row[]) => { notices.push({ id, changes }); },
  };
  const events = { publish: () => undefined };
  const svc: any = new CarsService(prisma, {} as any, {} as any, notifications as any, audit as any, telegram as any, {} as any, events as any);
  return { svc, updates, audits, notes, repaints, notices, assignment };
}

(async () => {
  console.log('car-trip-instruction');

  await test('assignmentBody shows the Trip Instructions line (escaped)', () => {
    const a = {
      request: { docNumber: 'CAR-202612-0001', requester: { fullName: 'Daw Hla', employee: { phone: '09-1' } } },
      vehicle: { brandModel: 'Toyota Hiace', vehicleNo: 'YC-1234' },
      carRequest: {
        destination: 'Head Office',
        pickupLocation: 'Chan Yin',
        startDate: new Date('2026-12-07T02:30:00Z'),
        endDate: new Date('2026-12-07T04:30:00Z'),
        timeSlot: 'CUSTOM_HOURS',
        purpose: 'Meeting',
        specialRequest: null,
        sharedTripId: null,
        passengers: 2,
      },
      tripInstruction: 'Gate 2 <pickup> & call requester',
    };
    const body = buildAssignmentBody(a);
    assert(body.includes('🧭 ခရီးစဉ် ညွှန်ကြားချက်: Gate 2 &lt;pickup&gt; &amp; call requester'), 'instruction line present and escaped');
  });

  await test('assignmentBody omits the Trip Instructions line when empty', () => {
    const a = {
      request: { docNumber: 'CAR-202612-0001', requester: { fullName: 'Daw Hla' } },
      vehicle: null,
      carRequest: {
        destination: 'Head Office',
        pickupLocation: null,
        startDate: new Date('2026-12-07T02:30:00Z'),
        endDate: new Date('2026-12-07T04:30:00Z'),
        timeSlot: 'FULL_DAY',
        purpose: null,
        passengers: 1,
      },
      tripInstruction: null,
    };
    const body = buildAssignmentBody(a);
    assert(!body.includes('ခရီးစဉ် ညွှန်ကြားချက်'), 'no instruction line');
  });

  await test('admin edit saves Trip Instructions on the assignment and repaints the driver card', async () => {
    const { svc, updates, audits, repaints, assignment, notes } = buildCars();
    const res = await svc.adminEditCarRequest(
      'r-1',
      { destination: 'Head Office', purpose: 'Meeting', passengers: 2, tripInstruction: '  Take the north gate  ' },
      { userId: 'adm-1', username: 'admin' },
    );
    assert.strictEqual(res.changed, 1, 'one field changed');
    assert.strictEqual(res.changes[0].field, 'Trip instructions');
    assert.strictEqual(updates.length, 1, 'assignment updated once');
    assert.strictEqual(updates[0].where.id, ASSIGN_ID);
    assert.strictEqual(updates[0].data.tripInstruction, 'Take the north gate');
    assert.strictEqual(assignment.tripInstruction, 'Take the north gate', 'row carries the trimmed text');
    assert.strictEqual(audits.length, 1, 'audit logged');
    assert.strictEqual(audits[0].newValue.tripInstruction, 'Take the north gate');
    assert.strictEqual(notes.length, 1, 'one requester notice (no duplicate)');
    assert.strictEqual(notes[0].type, 'CAR_TRIP_CHANGED', 'admin edit uses CAR_TRIP_CHANGED');
    assert.deepStrictEqual(repaints, [{ id: ASSIGN_ID, editInPlace: true }], 'driver card repainted in place');
  });

  await test('destination-only edit repaints a live driver card in place', async () => {
    const { svc, updates, repaints } = buildCars();
    const res = await svc.adminEditCarRequest(
      'r-1',
      { destination: 'New Place' },
      { userId: 'adm-1', username: 'admin' },
    );
    assert.strictEqual(res.changed, 1, 'one field changed');
    assert.deepStrictEqual(repaints, [{ id: ASSIGN_ID, editInPlace: true }], 'driver card repainted in place');
    assert.strictEqual(updates.length, 0, 'assignment stage/odometer fields are not touched');
  });

  await test('admin edit leaves driver stage and odometer fields untouched', async () => {
    const noted = new Date('2026-12-24T00:45:00Z');
    const arrived = new Date('2026-12-24T01:05:00Z');
    const pendingAt = new Date('2026-12-24T01:10:00Z');
    const { svc, updates, assignment } = buildCars({
      driverNotedAt: noted,
      driverArrivedAt: arrived,
      startOdoKm: 30150,
      startOdoPhoto: 'start.jpg',
      pendingOdoStage: 'READY',
      pendingOdoKm: 30150,
      pendingOdoAt: pendingAt,
    });
    await svc.adminEditCarRequest(
      'r-1',
      { destination: 'New Place', purpose: 'New Purpose', passengers: 4, tripInstruction: 'New instruction' },
      { userId: 'adm-1', username: 'admin' },
    );
    assert.strictEqual(updates.length, 1);
    assert.deepStrictEqual(Object.keys(updates[0].data), ['tripInstruction'], 'only the instruction is written to the assignment');
    assert.strictEqual(assignment.driverNotedAt, noted, 'Noted stamp stays');
    assert.strictEqual(assignment.driverArrivedAt, arrived, 'Ready stamp stays');
    assert.strictEqual(assignment.startOdoKm, 30150, 'start odometer stays');
    assert.strictEqual(assignment.startOdoPhoto, 'start.jpg', 'start photo stays');
    assert.strictEqual(assignment.pendingOdoStage, 'READY', 'pending odometer stage stays');
    assert.strictEqual(assignment.pendingOdoKm, 30150, 'pending odometer number stays');
    assert.strictEqual(assignment.pendingOdoAt, pendingAt, 'pending odometer timestamp stays');
  });

  await test('purpose-only edit repaints a live driver card in place', async () => {
    const { svc, repaints } = buildCars();
    const res = await svc.adminEditCarRequest(
      'r-1',
      { purpose: 'Site inspection' },
      { userId: 'adm-1', username: 'admin' },
    );
    assert.strictEqual(res.changed, 1, 'one field changed');
    assert.deepStrictEqual(repaints, [{ id: ASSIGN_ID, editInPlace: true }], 'driver card repainted in place');
  });

  await test('passengers-only edit repaints a live driver card in place', async () => {
    const { svc, repaints } = buildCars();
    const res = await svc.adminEditCarRequest(
      'r-1',
      { passengers: 4 },
      { userId: 'adm-1', username: 'admin' },
    );
    assert.strictEqual(res.changed, 1, 'one field changed');
    assert.deepStrictEqual(repaints, [{ id: ASSIGN_ID, editInPlace: true }], 'driver card repainted in place');
  });

  await test('destination edit on a completed trip does not repaint the driver card', async () => {
    const { svc, repaints } = buildCars({}, { status: 'COMPLETED' });
    const res = await svc.adminEditCarRequest(
      'r-1',
      { destination: 'New Place' },
      { userId: 'adm-1', username: 'admin' },
    );
    assert.strictEqual(res.changed, 1, 'one field changed');
    assert.strictEqual(repaints.length, 0, 'closed trip card is not repainted');
  });

  await test('destination edit after driver returned does not repaint the driver card', async () => {
    const { svc, repaints } = buildCars({ driverBackAtOfficeAt: new Date() });
    const res = await svc.adminEditCarRequest(
      'r-1',
      { destination: 'New Place' },
      { userId: 'adm-1', username: 'admin' },
    );
    assert.strictEqual(res.changed, 1, 'one field changed');
    assert.strictEqual(repaints.length, 0, 'returned trip card is not repainted');
  });

  await test('clearing Trip Instructions stores null', async () => {
    const { svc, updates, assignment } = buildCars({ tripInstruction: 'Old note' });
    const res = await svc.adminEditCarRequest(
      'r-1',
      { destination: 'Head Office', purpose: 'Meeting', passengers: 2, tripInstruction: '   ' },
      { userId: 'adm-1', username: 'admin' },
    );
    assert.strictEqual(res.changed, 1);
    assert.deepStrictEqual(res.changes[0], { field: 'Trip instructions', from: 'Old note', to: '—' });
    assert.strictEqual(updates.length, 1);
    assert.strictEqual(updates[0].data.tripInstruction, null);
    assert.strictEqual(assignment.tripInstruction, null);
  });

  await test('driver change notice carries only the driver-facing changed fields', async () => {
    const { svc, notices } = buildCars();
    const res = await svc.adminEditCarRequest(
      'r-1',
      { destination: 'New Place', purpose: 'Site inspection', passengers: 4, tripInstruction: 'Gate 2' },
      { userId: 'adm-1', username: 'admin' },
    );
    assert.strictEqual(res.changed, 4);
    assert.strictEqual(notices.length, 1, 'one driver change notice sent');
    assert.strictEqual(notices[0].id, ASSIGN_ID);
    assert.deepStrictEqual(notices[0].changes.map((c: Row) => c.field), ['Destination', 'Purpose', 'Passengers', 'Trip instructions']);
    assert.strictEqual(notices[0].changes[0].from, 'Head Office');
    assert.strictEqual(notices[0].changes[0].to, 'New Place');
    assert.strictEqual(notices[0].changes[3].to, 'Gate 2');
  });

  await test('driverRequired-only edit does not send a driver change notice', async () => {
    const { svc, notices } = buildCars();
    const res = await svc.adminEditCarRequest('r-1', { driverRequired: false }, { userId: 'adm-1', username: 'admin' });
    assert.strictEqual(res.changed, 1);
    assert.strictEqual(notices.length, 0);
  });

  await test('a completed trip saves the text but does not repaint or notify the driver', async () => {
    const { svc, updates, repaints, notices } = buildCars({}, { status: 'COMPLETED' });
    const res = await svc.adminEditCarRequest(
      'r-1',
      { destination: 'Head Office', purpose: 'Meeting', passengers: 2, tripInstruction: 'Archive note' },
      { userId: 'adm-1', username: 'admin' },
    );
    assert.strictEqual(res.changed, 1);
    assert.strictEqual(updates.length, 1);
    assert.strictEqual(repaints.length, 0, 'closed trip card is not repainted');
    assert.strictEqual(notices.length, 0, 'closed trip gets no driver change notice');
  });

  await test('released/released-back assignment gets no driver change notice', async () => {
    const released = buildCars({ releasedAt: new Date() });
    await released.svc.adminEditCarRequest('r-1', { destination: 'New Place' }, { userId: 'adm-1', username: 'admin' });
    assert.strictEqual(released.notices.length, 0);
    const back = buildCars({ driverBackAtOfficeAt: new Date() });
    await back.svc.adminEditCarRequest('r-1', { destination: 'New Place' }, { userId: 'adm-1', username: 'admin' });
    assert.strictEqual(back.notices.length, 0);
  });

  await test('Trip Instructions are refused when no assignment exists', async () => {
    const { svc, updates } = buildCars({}, { assignment: null });
    await assert.rejects(
      () => svc.adminEditCarRequest(
        'r-1',
        { destination: 'Head Office', purpose: 'Meeting', passengers: 2, tripInstruction: 'Too early' },
        { userId: 'adm-1', username: 'admin' },
      ),
      /Assign a vehicle and driver first/,
    );
    assert.strictEqual(updates.length, 0);
  });

  await test('Trip Instructions longer than 1000 characters are refused', async () => {
    const { svc, updates } = buildCars();
    await assert.rejects(
      () => svc.adminEditCarRequest(
        'r-1',
        { destination: 'Head Office', purpose: 'Meeting', passengers: 2, tripInstruction: 'x'.repeat(1001) },
        { userId: 'adm-1', username: 'admin' },
      ),
      /too long/,
    );
    assert.strictEqual(updates.length, 0);
  });

  await test('unchanged Trip Instructions write nothing', async () => {
    const { svc, updates, repaints } = buildCars({ tripInstruction: 'Same' });
    const res = await svc.adminEditCarRequest(
      'r-1',
      { destination: 'Head Office', purpose: 'Meeting', passengers: 2, tripInstruction: 'Same' },
      { userId: 'adm-1', username: 'admin' },
    );
    assert.strictEqual(res.changed, 0);
    assert.strictEqual(updates.length, 0);
    assert.strictEqual(repaints.length, 0);
  });

  await test('assign() persists Trip Instructions (DTO + upsert source guard)', () => {
    const fs = require('fs');
    const path = require('path');
    const ctrl = fs.readFileSync(path.join(__dirname, '..', 'src', 'cars', 'cars.controller.ts'), 'utf8');
    const svc = fs.readFileSync(path.join(__dirname, '..', 'src', 'cars', 'cars.service.ts'), 'utf8');
    assert(/class AssignDto[\s\S]*?tripInstruction\?: string/.test(ctrl), 'AssignDto accepts tripInstruction');
    const assignBody = svc.slice(svc.indexOf('async assign('), svc.indexOf('// Odometer (car kilo) at the driver'));
    assert(assignBody.includes('tripInstruction'), 'assign() handles tripInstruction');
    assert(assignBody.includes('create:') && assignBody.includes('tripInstruction,'), 'upsert create writes it');
  });

  const failed = failures.length;
  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed) {
    console.error(failures.join('\n'));
    process.exit(1);
  }
})();
