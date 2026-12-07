/**
 * Backfill requesterDelay* on car assignments that the old code wiped.
 *
 * Until the fix, cancelling / completing a trip nulled
 * `carAssignment.requesterDelayUntil` and `requesterDelayMinutes`, so a trip
 * where the requester reported "I'm 15 minutes late" lost that fact the moment
 * it closed — and the Car Panel no longer says the wait ever happened.
 *
 * The report itself was audited, so it can be put back:
 *   action = CAR_REQUESTER_DELAY_REPORTED, recordId = <request document id>,
 *   newValue = { minutes, until, source, docNumber, persisted }
 * `until` is the exact instant that was stored, so nothing is re-derived.
 *
 * Modes:
 *   APPLY=1   write the rows (default: dry-run, prints what it would do)
 *
 * Replay-safety: only assignments whose column is still NULL are touched, and
 * each write adds its own CAR_REQUESTER_DELAY_BACKFILLED audit row naming the
 * audit row it came from, so a second run finds nothing to do.
 *
 * Run with scripts/server/backfill-requester-delay.sh (copies it into the
 * backend container, which has the Prisma client and DATABASE_URL).
 */
const { PrismaService } = require('/app/dist/prisma/prisma.module.js');

(async () => {
  const APPLY = process.env.APPLY === '1';
  const p = new PrismaService();
  console.log(`backfill requester delay — ${APPLY ? 'APPLY' : 'DRY-RUN (APPLY=1 writes)'}`);

  // every report, newest last, so the last row per request wins
  const rows = await p.auditLog.findMany({
    where: { action: 'CAR_REQUESTER_DELAY_REPORTED' },
    orderBy: { createdAt: 'asc' },
    select: { id: true, recordId: true, newValue: true, createdAt: true, username: true },
  });
  if (!rows.length) {
    console.log('Nothing to backfill — no CAR_REQUESTER_DELAY_REPORTED audit rows.');
    await p.$disconnect();
    return;
  }

  const latest = new Map();
  for (const r of rows) if (r.recordId) latest.set(r.recordId, r);
  console.log(`${rows.length} report(s) across ${latest.size} request(s); newest report per request wins.`);

  const plan = [];
  for (const [requestId, audit] of latest) {
    const nv = audit.newValue || {};
    const minutes = Number(nv.minutes);
    if (!Number.isFinite(minutes) || minutes <= 0) {
      console.log(`SKIP ${nv.docNumber || requestId}: audit has no usable minutes (${JSON.stringify(nv)})`);
      continue;
    }
    const assignment = await p.carAssignment.findUnique({
      where: { requestId },
      select: {
        id: true,
        requesterDelayUntil: true,
        requesterDelayMinutes: true,
        releasedAt: true,
        request: { select: { docNumber: true, status: true } },
      },
    });
    if (!assignment) {
      console.log(`SKIP ${nv.docNumber || requestId}: no car assignment row for this request`);
      continue;
    }
    if (assignment.requesterDelayUntil && assignment.requesterDelayMinutes) {
      console.log(`SKIP ${assignment.request.docNumber}: already set (${assignment.requesterDelayMinutes} min) — nothing to restore`);
      continue;
    }
    // exact value from the audit; only fall back to report-time + minutes if an
    // older row predates the `until` field
    const until = nv.until ? new Date(nv.until) : new Date(audit.createdAt.getTime() + minutes * 60000);
    if (Number.isNaN(until.getTime())) {
      console.log(`SKIP ${assignment.request.docNumber}: unparsable until "${nv.until}"`);
      continue;
    }
    plan.push({ requestId, assignment, minutes, until, audit, derived: !nv.until });
  }

  if (!plan.length) {
    console.log('Nothing to backfill — every reported delay is already on its assignment.');
    await p.$disconnect();
    return;
  }

  console.log('');
  for (const item of plan) {
    const { assignment, minutes, until, derived } = item;
    console.log(
      `${APPLY ? 'SET ' : 'WOULD SET'} ${assignment.request.docNumber} (${assignment.request.status}): ` +
        `${minutes} min · until ${until.toISOString()}${derived ? ' [derived from report time]' : ''}` +
        `${assignment.releasedAt ? ` · released ${assignment.releasedAt.toISOString()}` : ''}`,
    );
  }
  console.log('');

  if (!APPLY) {
    console.log(`Dry run — ${plan.length} assignment(s) would be restored. Re-run with APPLY=1 to write.`);
    await p.$disconnect();
    return;
  }

  let written = 0;
  for (const item of plan) {
    const { requestId, assignment, minutes, until, audit } = item;
    await p.$transaction([
      p.carAssignment.update({
        where: { id: assignment.id },
        data: { requesterDelayUntil: until, requesterDelayMinutes: minutes },
      }),
      p.auditLog.create({
        data: {
          username: 'system-backfill',
          action: 'CAR_REQUESTER_DELAY_BACKFILLED',
          module: 'CARS',
          recordId: requestId,
          oldValue: { requesterDelayUntil: null, requesterDelayMinutes: null },
          newValue: {
            minutes,
            until: until.toISOString(),
            source: 'backfill',
            fromAuditId: audit.id,
            fromAuditAt: audit.createdAt.toISOString(),
            docNumber: assignment.request.docNumber,
            persisted: 'carAssignment.requesterDelayUntil',
          },
        },
      }),
    ]);
    written += 1;
  }

  const after = await p.carAssignment.count({
    where: { id: { in: plan.map((i) => i.assignment.id) }, requesterDelayUntil: { not: null } },
  });
  console.log(`Wrote ${written} assignment(s); ${after}/${plan.length} now carry a delay.`);
  await p.$disconnect();
})().catch((e) => {
  console.error('ERROR', e && e.message ? e.message : e);
  process.exit(1);
});
