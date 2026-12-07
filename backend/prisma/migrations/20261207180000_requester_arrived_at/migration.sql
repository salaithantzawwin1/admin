-- ✅ When the requester ACTUALLY turned up.
--
-- Until now the only requester-side fact on a trip was the ⏰ 15/30 ask
-- (requesterDelayUntil / requesterDelayMinutes) — a promise, never an
-- observation — so a closed trip could only say "promised by 16:23", not
-- whether the 15 minutes was right. The driver is the one person who sees the
-- requester arrive, so their trip card carries a "✅ Requester ရောက်ပြီ" button;
-- it is offered only while a delay is on the row (no ask → nothing to judge)
-- and stamps this column.
--
-- Nullable + additive: existing rows (and every trip with no delay) keep null,
-- and the panel reads null as "no arrival recorded".
ALTER TABLE "car_assignments" ADD COLUMN "requesterArrivedAt" TIMESTAMP(3);

-- the bell entry for the stamp (PostgreSQL 16: ADD VALUE is fine in a migration
-- transaction as long as no row uses it here)
ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'CAR_REQUESTER_ARRIVED';
