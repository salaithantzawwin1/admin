/**
 * Messages composer answerable-row rule (COMMAND-only fallback pin).
 *
 * The composer auto-picks the newest answerable inbound row as the reply
 * parent. Answerable mirrors the server guard in messages.service.ts:
 * announcement-linked, or GENERAL, or ANNOUNCEMENT_REPLY — inbound only.
 * COMMAND (/start) and trip-flow rows (ODOMETER, CAR_FORM, ETA, …) fail
 * that guard, so the composer must never auto-pick them. When a partner
 * chat has no answerable row on screen (e.g. Moh Moh Myint Lwin on prod:
 * only a /start COMMAND row), text must fall back to a new direct message
 * via POST /messages/send — the same fallback file sends already had.
 * File sends pin the same shape in sendComposerFile: no answerable row
 * falls back to POST /messages/send-file with the linked recipient, so
 * the file path cannot lose its direct-send fallback quietly either.
 *
 * This suite pins:
 *   1. the pure rule, stated independently here (answerable / lastInbound /
 *      directTarget decisions over sample rows);
 *   2. the exact wiring in Messages.tsx source.
 *
 * Run: cd backend && node -r ts-node/register/transpile-only test/messages-composer-answerable.test.ts
 * Env: FE_SRC overrides the frontend src root (the night gate mounts it at /fe/src).
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

let passed = 0;
const failures: string[] = [];
function test(name: string, fn: () => void | Promise<void>) {
  return Promise.resolve()
    .then(fn)
    .then(() => { passed++; console.log(`  ✓ ${name}`); })
    .catch((e: unknown) => {
      failures.push(`${name}: ${e instanceof Error ? e.stack : e}`);
      console.error(`  ✗ ${name}\n    ${e instanceof Error ? e.stack : e}`);
    });
}

function messagesSrc(): string {
  const roots = [
    process.env.FE_SRC,
    path.join(__dirname, '../../frontend/src'),
    '/fe/src',
    '/app/src',
  ].filter(Boolean) as string[];
  for (const root of roots) {
    try { return fs.readFileSync(path.join(root, 'pages/Messages.tsx'), 'utf8'); } catch { /* next */ }
  }
  throw new Error('Messages.tsx not found in any candidate path: ' + roots.join(', '));
}

// Same rule as isAnswerable in Messages.tsx, stated independently here so
// the suite fails if the component's copy drifts from the intended decision.
interface Row {
  direction?: 'IN' | 'OUT';
  announcementId: string | null;
  handledBy: string;
}

function answerable(m: Row): boolean {
  return m.direction !== 'OUT' &&
    (m.announcementId !== null || m.handledBy === 'GENERAL' || m.handledBy === 'ANNOUNCEMENT_REPLY');
}

function lastAnswerable(rows: Row[]): Row | null {
  for (let i = rows.length - 1; i >= 0; i--) if (answerable(rows[i])) return rows[i];
  return null;
}

const generalIn = (text: string): Row => ({ direction: 'IN', announcementId: null, handledBy: 'GENERAL' });
// text is carried only to name the row in failures; the rule never reads it.
void generalIn;

(async () => {
  await test('COMMAND-only chat has no answerable row (fallback case)', async () => {
    const rows: Row[] = [
      { direction: 'IN', announcementId: null, handledBy: 'COMMAND' },
    ];
    assert.strictEqual(lastAnswerable(rows), null, 'COMMAND row must not be answerable');
  });

  await test('trip-flow and OUT rows are never answerable', async () => {
    for (const handledBy of ['ODOMETER', 'CAR_FORM', 'ETA', 'COMMAND']) {
      assert.strictEqual(answerable({ direction: 'IN', announcementId: null, handledBy }), false, `${handledBy} must fail`);
    }
    assert.strictEqual(
      answerable({ direction: 'OUT', announcementId: null, handledBy: 'GENERAL' }),
      false, 'OUT row must fail even when GENERAL');
  });

  await test('GENERAL, ANNOUNCEMENT_REPLY and announcement-linked rows are answerable', async () => {
    assert.strictEqual(answerable({ direction: 'IN', announcementId: null, handledBy: 'GENERAL' }), true);
    assert.strictEqual(answerable({ direction: 'IN', announcementId: null, handledBy: 'ANNOUNCEMENT_REPLY' }), true);
    assert.strictEqual(answerable({ direction: 'IN', announcementId: 'ann-1', handledBy: 'ODOMETER' }), true,
      'announcement-linked row is answerable whatever handledBy says (server rule)');
  });

  await test('newest answerable wins; COMMAND on top does not shadow it', async () => {
    const olderGeneral: Row = { direction: 'IN', announcementId: null, handledBy: 'GENERAL' };
    const newestCommand: Row = { direction: 'IN', announcementId: null, handledBy: 'COMMAND' };
    assert.strictEqual(lastAnswerable([olderGeneral, newestCommand]), olderGeneral);
  });

  await test('Messages.tsx wires the rule: auto-pick, picked target, fallback, composer gate', async () => {
    const src = messagesSrc();
    // Rule body (pins the exact server-mirroring predicate).
    assert.ok(src.includes("m.direction !== 'OUT'"), 'answerable must exclude OUT rows');
    assert.ok(
      src.includes("m.announcementId !== null || m.handledBy === 'GENERAL' || m.handledBy === 'ANNOUNCEMENT_REPLY'"),
      'answerable predicate must match the server guard');
    // Auto-pick uses the predicate, not raw direction.
    assert.ok(src.includes('if (isAnswerable(items[i])) return items[i];'),
      'lastInbound must auto-pick only answerable rows');
    assert.ok(!src.includes("if (items[i].direction !== 'OUT') return items[i];"),
      'old raw-direction auto-pick must not come back');
    // Manually picked target is re-checked against the predicate.
    assert.ok(src.includes('pickedTo && isAnswerable(pickedTo) ? pickedTo : lastInbound'),
      'picked reply target must be re-checked as answerable');
    // Partner direct fallback target + send path.
    assert.ok(src.includes("const directTarget = !replyTo && composerFor === 'partner' ? partnerRecipient : undefined;"),
      'directTarget must exist for partner chats with no answerable row');
    assert.ok(src.includes("await api('/messages/send',"), 'fallback must POST /messages/send');
    assert.ok(src.includes('{ userId: directTarget!.id, text }'), 'fallback must send userId for a user recipient');
    assert.ok(src.includes('{ driverId: directTarget!.id, text }'), 'fallback must send driverId for a driver recipient');
    assert.ok(src.includes("if (!text || (!replyTo && !directTarget)) return;"),
      'sendReply must allow the directTarget path');
    // Composer renders for directTarget and labels never dereference replyTo bare.
    assert.ok(src.includes('{canAnswer && (!!replyTo || !!directTarget) && ('),
      'composer must render when only directTarget exists');
    assert.ok(src.includes('replyTo?.sender.name ?? directTarget?.name'),
      'labels must fall back to directTarget name');
  });

  await test('Messages.tsx file path keeps its direct-send fallback (sendComposerFile)', async () => {
    const src = messagesSrc();
    // Shared partner recipient (one definition, used by text and file paths).
    assert.ok(src.includes("const partnerRecipient = view.kind === 'partner'"),
      'partnerRecipient must be defined once for both text and file fallbacks');
    assert.ok(src.includes('recipients.find((r) => r.chatId === view.chatId)'),
      'partnerRecipient must resolve the linked person by chatId');
    // Guard: with neither an answerable row nor a linked person, fail loudly.
    assert.ok(src.includes('if (!replyTo && !partnerRecipient) {'),
      'sendComposerFile must guard on replyTo/partnerRecipient');
    assert.ok(src.includes("toast('Open a conversation first, then drop the file', 'error')"),
      'sendComposerFile guard must tell the admin to open a conversation');
    // Branch: answerable row quotes the reply endpoint; no row goes direct.
    assert.ok(src.includes('if (replyTo) await uploadFile(`/messages/${replyTo.id}/file`, file, replyText);'),
      'file send with an answerable row must quote /messages/:id/file');
    assert.ok(src.includes("else await uploadFile('/messages/send-file', file, replyText, partnerRecipient);"),
      'file send with no answerable row must fall back to /messages/send-file with partnerRecipient');
    // uploadFile carries the recipient identity the server needs to open the chat.
    assert.ok(src.includes("if (recipient.kind === 'driver') fd.append('driverId', recipient.id);"),
      'uploadFile must append driverId for a driver recipient');
    assert.ok(src.includes("else fd.append('userId', recipient.id);"),
      'uploadFile must append userId for a user recipient');
  });

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) process.exit(1);
})();
