#!/usr/bin/env node
/**
 * P2-1 backfill — link standalone fuel/repair CarExpense rows to their
 * petty-cash row from the PC code in description.
 *
 * Default: dry-run (no writes). Pass --apply to write the links.
 * Safe rules:
 *  - only tripId IS NULL, type FUEL/REPAIR, pettyCashId IS NULL
 *  - exactly one PC code in description (same regex as fleet.service.ts)
 *  - PC row exists, type EXPENSE, same amount and same calendar day (UTC)
 *  - PC row is not already linked to another car expense
 *  - if two rows resolve to the same PC row, both are conflicts and skipped
 */
const { PrismaClient } = require('@prisma/client');

const PC_RE = /(?:^|\s)(PC-[0-9A-Za-z]+(?:-[0-9A-Za-z]+)*)/g;

function extractCodes(description) {
  const found = [];
  PC_RE.lastIndex = 0;
  let m;
  while ((m = PC_RE.exec(description || '')) !== null) {
    if (!found.includes(m[1])) found.push(m[1]);
  }
  return found;
}

const day = (v) => new Date(v).toISOString().slice(0, 10);
const money = (v) => Number(v).toFixed(2);

function countBy(items, key) {
  const out = {};
  for (const it of items) {
    const k = key(it);
    if (k) out[k] = (out[k] || 0) + 1;
  }
  return out;
}

async function main() {
  const apply = process.argv.includes('--apply');
  const prisma = new PrismaClient();
  try {
    const pending = await prisma.$queryRawUnsafe(`
      SELECT id, type::text AS type, description, amount::text AS amount, "expenseDate"
      FROM car_expenses
      WHERE "tripId" IS NULL AND type IN ('FUEL', 'REPAIR') AND "pettyCashId" IS NULL
      ORDER BY "createdAt" ASC, id ASC
    `);
    const alreadyRows = await prisma.$queryRawUnsafe(`
      SELECT count(*)::int AS n
      FROM car_expenses
      WHERE "tripId" IS NULL AND type IN ('FUEL', 'REPAIR') AND "pettyCashId" IS NOT NULL
    `);

    const results = [];
    for (const row of pending) {
      const base = {
        id: row.id,
        type: row.type,
        amount: money(row.amount),
        expenseDate: day(row.expenseDate),
        description: row.description,
      };
      const codes = extractCodes(row.description);
      if (codes.length === 0) {
        results.push({ ...base, status: 'skipped', reason: 'no_pc_code' });
        continue;
      }
      if (codes.length > 1) {
        results.push({ ...base, status: 'conflict', reason: 'multiple_pc_codes', codes });
        continue;
      }
      const code = codes[0];
      const pcs = await prisma.$queryRawUnsafe(
        `SELECT id, code, type, amount::text AS amount, date
           FROM petty_cash_transactions WHERE code = $1`,
        code,
      );
      if (!pcs.length) {
        results.push({ ...base, status: 'skipped', reason: 'pc_row_not_found', code });
        continue;
      }
      const pc = pcs[0];
      if (pc.type !== 'EXPENSE') {
        results.push({ ...base, status: 'conflict', reason: 'pc_not_expense', code, pcRowId: pc.id });
        continue;
      }
      if (money(pc.amount) !== money(row.amount)) {
        results.push({
          ...base, status: 'conflict', reason: 'amount_mismatch', code,
          pcRowId: pc.id, pcAmount: money(pc.amount),
        });
        continue;
      }
      if (day(pc.date) !== day(row.expenseDate)) {
        results.push({
          ...base, status: 'conflict', reason: 'date_mismatch', code,
          pcRowId: pc.id, pcDate: day(pc.date),
        });
        continue;
      }
      const used = await prisma.$queryRawUnsafe(
        `SELECT id FROM car_expenses
          WHERE "pettyCashId" = $1::uuid AND id <> $2::uuid LIMIT 1`,
        pc.id, row.id,
      );
      if (used.length) {
        results.push({
          ...base, status: 'conflict', reason: 'pc_already_linked', code,
          pcRowId: pc.id, linkedTo: used[0].id,
        });
        continue;
      }
      results.push({
        ...base, status: 'candidate', code, pcRowId: pc.id, pcRowCode: pc.code,
      });
    }

    // Two pending rows resolving to the same PC row: skip both (ambiguous).
    const byPc = new Map();
    for (const r of results) {
      if (r.status !== 'candidate') continue;
      if (!byPc.has(r.pcRowId)) byPc.set(r.pcRowId, []);
      byPc.get(r.pcRowId).push(r);
    }
    for (const group of byPc.values()) {
      if (group.length > 1) {
        for (const r of group) {
          r.status = 'conflict';
          r.reason = 'duplicate_target_pc';
          r.ambiguousWith = group.filter((x) => x.id !== r.id).map((x) => x.id);
        }
      }
    }

    const candidates = results.filter((r) => r.status === 'candidate');
    let updated = 0;
    if (apply && candidates.length) {
      await prisma.$transaction(async (tx) => {
        for (const c of candidates) {
          const n = await tx.$executeRawUnsafe(
            `UPDATE car_expenses SET "pettyCashId" = $1::uuid
              WHERE id = $2::uuid AND "pettyCashId" IS NULL
                AND "tripId" IS NULL AND type IN ('FUEL', 'REPAIR')`,
            c.pcRowId, c.id,
          );
          if (n !== 1) throw new Error(`expected 1 row updated for ${c.id}, got ${n}`);
          updated++;
        }
      });
    }

    const report = {
      mode: apply ? 'apply' : 'dry-run',
      checkedUnlinked: pending.length,
      alreadyLinked: alreadyRows[0].n,
      wouldLink: candidates.length,
      linked: updated,
      candidateRows: candidates.map((r) => ({
        id: r.id, type: r.type, code: r.code, pcRowId: r.pcRowId,
        amount: r.amount, expenseDate: r.expenseDate,
      })),
      skipped: results.filter((r) => r.status === 'skipped'),
      conflicts: results.filter((r) => r.status === 'conflict'),
      summary: {
        linked: updated,
        candidates: candidates.length,
        skipped: countBy(results.filter((r) => r.status === 'skipped'), (r) => r.reason),
        conflicts: countBy(results.filter((r) => r.status === 'conflict'), (r) => r.reason),
      },
    };
    console.log(JSON.stringify(report, null, 2));
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((e) => {
  console.error('backfill failed:', e && e.stack ? e.stack : e);
  process.exit(1);
});
