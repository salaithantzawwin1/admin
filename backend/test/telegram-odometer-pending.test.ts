/**
 * Persisted odometer capture (P8) + the number-first path (P7).
 *
 * Real incident, 2026-11-10: the driver tapped "Back at office", sent two
 * dashboard photos, and typed 341363 eighty minutes later. The photos lived only
 * in the bot's in-memory map (lost on deploy) and the number typed without a photo
 * was thrown away, so the trip kept a missing return reading.
 *
 * Run:  cd backend && node -r ts-node/register/transpile-only test/telegram-odometer-pending.test.ts
 */
process.env.UPLOAD_PATH = require('os').tmpdir() + '/ams-odo-pending-' + process.pid;
process.env.CLAMAV_ENABLED = 'false';

const assert = require('assert');
const fs = require('fs');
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

const { TelegramService } = require('../src/telegram/telegram.service');
const { bindTelegramApi, callbackUpdate, dispatchUpdate, flush, messageUpdate, photoUpdate: buildPhotoUpdate, withTelegramConfig } = require('./telegram-harness');

const CHAT = '4242';
const ASSIGN = 'as-77';
const PENDING_DIR = path.join(process.env.UPLOAD_PATH, 'odometer', 'pending');

function build(seed: Record<string, unknown> = {}) {
  const row: any = {
    id: ASSIGN,
    assignedAt: new Date(Date.now() - 3600_000),
    pendingOdoStage: null,
    pendingOdoPhoto: null,
    pendingOdoFileId: null,
    pendingOdoKm: null,
    pendingOdoAt: null,
    startOdoKm: null,
    endOdoKm: null,
    driverNotedAt: new Date(Date.now() - 3600_000),
    driverArrivedAt: null,
    driver: { name: 'U Kyaw', telegramChatId: CHAT },
    vehicle: { brandModel: 'Toyota Hiace', vehicleNo: 'YC-1234' },
    carRequest: { pickupLocation: 'Office', destination: 'Site' },
    request: { docNumber: 'CAR-202612-0001', requesterId: 'u-1', requester: { telegramChatId: null } },
    ...seed,
  };
  const updates: any[] = [];
  const captures: any[] = [];
  const calls: any[] = [];
  const marks: [string | null | undefined, string][] = [];
  const prisma: any = {
    systemSetting: { findMany: async () => [], findUnique: async () => null },
    driver: { findFirst: async () => ({ id: 'drv-1' }) },
    telegramInboundMessage: { findFirst: async () => null },
    carAssignment: {
      findUnique: async () => row,
      findFirst: async () => (row.pendingOdoStage ? row : null),
      findMany: async () => [],
      update: async (args: any) => {
        updates.push(args);
        Object.assign(row, args.data);
        return row;
      },
    },
  };
  withTelegramConfig(prisma);
  const svc: any = new TelegramService(prisma, {} as any, { usersWithPermissions: async () => [] } as any, {} as any);
  svc.inbound = {
    capture: async () => ({ id: 'row-1', announcementId: null }),
    markHandled: async (id: string, by: string) => {
      marks.push([id, by]);
    },
  };
  bindTelegramApi(svc, calls);
  svc.odoRef = {
    capture: async (assignmentId: string, data: any, actor: any) => {
      captures.push({ assignmentId, ...data, actor });
    },
  };
  return {
    svc, row, updates, captures, calls, marks,
    replies: () => calls.filter((c) => c.method === 'sendMessage').map((c) => String(c.payload?.text ?? '')),
    restore: () => {},
  };
}

const photoUpdate = buildPhotoUpdate(CHAT, 'file-9', undefined, { message_id: 71 });

async function armViaTap(h: any, stage: 'READY' | 'BACK') {
  await dispatchUpdate(h.svc, callbackUpdate(CHAT, `vehconfirm:yes:${ASSIGN}:${stage}`, 'cb-arm'));
  await flush();
  h.calls.length = 0;
}

async function main() {
  console.log('telegram odometer pending capture');

  await test('a photo is written to disk and recorded on the assignment', async () => {
    const h = build();
    try {
      await armViaTap(h, 'BACK');
      await dispatchUpdate(h.svc, photoUpdate);
      const files = fs.existsSync(PENDING_DIR) ? fs.readdirSync(PENDING_DIR) : [];
      assert.ok(files.some((f: string) => f === h.row.pendingOdoPhoto), 'the file is on disk, not only in memory');
      assert.match(String(h.row.pendingOdoPhoto), /\.jpg$/);
      assert.strictEqual(h.row.pendingOdoFileId, 'file-9', 'the Telegram file id is kept for the audit trail');
      assert.strictEqual(h.row.pendingOdoStage, 'BACK');
      assert.deepStrictEqual(h.marks, [['row-1', 'ODOMETER']]);
      assert.ok(h.replies().some((t) => /ဂဏန်း/.test(t)), 'the driver is asked for the number');
    } finally {
      h.restore();
    }
  });

  await test('a number sent as the photo caption is recorded with the photo, no re-ask', async () => {
    const h = build();
    try {
      await armViaTap(h, 'BACK');
      const caption = { ...photoUpdate, message: { ...photoUpdate.message, caption: '341,363' } };
      await dispatchUpdate(h.svc, caption);
      assert.strictEqual(h.captures.length, 1, 'caption + photo is one complete reading');
      assert.strictEqual(h.captures[0].km, 341363);
      assert.strictEqual(h.captures[0].stage, 'BACK');
      assert.ok(h.captures[0].photo?.buffer?.length, 'the same photo is the evidence');
      assert.strictEqual(h.row.pendingOdoStage, null, 'the capture is done');
      assert.ok(h.replies().some((t) => /341,363 km မှတ်တမ်းတင်ပြီး/.test(t)));
      assert.ok(!h.replies().some((t) => /ဂဏန်း/.test(t)), 'the driver is not asked again');
    } finally {
      h.restore();
    }
  });

  await test('photo alone, then the number as its own message, still records (no caption needed)', async () => {
    const h = build();
    try {
      await armViaTap(h, 'READY');
      await dispatchUpdate(h.svc, photoUpdate);
      assert.strictEqual(h.captures.length, 0, 'the photo alone records nothing yet');
      assert.ok(h.replies().some((t) => /ဂဏန်း/.test(t)), 'the number is asked for');

      await dispatchUpdate(h.svc, messageUpdate(CHAT, '341,363', { message_id: 72 }));
      assert.strictEqual(h.captures.length, 1, 'the follow-up text completes the capture');
      assert.strictEqual(h.captures[0].km, 341363);
      assert.strictEqual(h.captures[0].stage, 'READY');
      assert.ok(h.captures[0].photo?.buffer?.length, 'the earlier photo is used, not re-requested');
      assert.strictEqual(h.row.pendingOdoStage, null, 'the capture is done');
    } finally {
      h.restore();
    }
  });

  await test('a caption that is not a bare number still asks (a note must not become a reading)', async () => {
    const h = build();
    try {
      await armViaTap(h, 'BACK');
      const caption = { ...photoUpdate, message: { ...photoUpdate.message, caption: '341363 km ပါ' } };
      await dispatchUpdate(h.svc, caption);
      assert.strictEqual(h.captures.length, 0);
      assert.strictEqual(h.row.pendingOdoKm, null);
      assert.ok(h.replies().some((t) => /ဂဏန်း/.test(t)), 'the driver is asked for a clean number');
    } finally {
      h.restore();
    }
  });

  await test('a number typed before the photo is kept and confirmed, never auto-recorded', async () => {
    const h = build();
    try {
      await armViaTap(h, 'BACK');
      await dispatchUpdate(h.svc, messageUpdate(CHAT, '341363', { message_id: 72 }));
      assert.strictEqual(h.row.pendingOdoKm, 341363, 'the number is stored, not discarded');
      assert.strictEqual(h.captures.length, 0, 'nothing is recorded without the photo');
      assert.ok(h.replies().some((t) => /မှတ်ထားပါတယ်/.test(t)));

      // the photo arrives afterwards → a confirmation card, still no capture
      await dispatchUpdate(h.svc, photoUpdate);
      const card = h.calls.find((c) => c.payload?.reply_markup);
      assert.ok(card, 'a confirm card is sent');
      const buttons = card.payload.reply_markup.inline_keyboard.flat().map((b: any) => b.callback_data);
      assert.strictEqual(buttons.length, 2);
      assert.ok(buttons[0].startsWith(`odo:ok:${ASSIGN}:`), 'confirm button carries the attempt token');
      assert.ok(buttons[1].startsWith(`odo:fix:${ASSIGN}:`), 'fix button carries the attempt token');
      assert.ok(buttons.every((d: string) => Buffer.byteLength(d, 'ascii') <= 64), 'callback_data fits 64 bytes');
      assert.strictEqual(h.captures.length, 0, 'the pairing is the driver\'s call');

      // tapping ✓ records it and clears the pending row
      await dispatchUpdate(h.svc, callbackUpdate(CHAT, buttons[0], 'cb-1', 71));
      assert.strictEqual(h.captures.length, 1);
      assert.strictEqual(h.captures[0].km, 341363);
      assert.strictEqual(h.captures[0].stage, 'BACK');
      assert.ok(h.captures[0].photo?.buffer?.length, 'the kept photo is the evidence');
      assert.strictEqual(h.row.pendingOdoStage, null, 'the capture is done');
      assert.strictEqual(h.row.pendingOdoPhoto, null);
    } finally {
      h.restore();
    }
  });

  await test('after a restart the persisted capture resumes and the number completes it', async () => {
    const h = build();
    try {
      // simulate what a deploy leaves behind: file on disk + row still waiting
      fs.mkdirSync(PENDING_DIR, { recursive: true });
      const name = 'restart-photo.jpg';
      fs.writeFileSync(path.join(PENDING_DIR, name), Buffer.from('jpeg-bytes'));
      h.row.pendingOdoStage = 'BACK';
      h.row.pendingOdoPhoto = name;
      h.row.pendingOdoAt = new Date(Date.now() - 60_000);

      await dispatchUpdate(h.svc, messageUpdate(CHAT, '341363', { message_id: 72 })); // fresh process: the map is empty
      assert.strictEqual(h.captures.length, 1, 'the number is recorded against the kept photo');
      assert.strictEqual(h.captures[0].km, 341363);
      assert.strictEqual(h.row.pendingOdoStage, null, 'and the pending row is cleared');
      assert.ok(!fs.existsSync(path.join(PENDING_DIR, name)), 'the pending file is cleaned up');
    } finally {
      h.restore();
    }
  });

  await test('a capture older than a day is not resumed', async () => {
    const h = build({
      pendingOdoStage: 'BACK',
      pendingOdoAt: new Date(Date.now() - 25 * 3600_000),
    });
    try {
      await dispatchUpdate(h.svc, messageUpdate(CHAT, '341363', { message_id: 72 }));
      assert.strictEqual(h.captures.length, 0, 'a stale capture never swallows a message');
    } finally {
      h.restore();
    }
  });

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
