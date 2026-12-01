-- P7 of docs/FERRY_TRIP_PLAN.md (§4, last bullet) — the 12 h ferry *return*
-- nudge needs its own "already told" marker, exactly like driverNudgeAt: one
-- message per trip, written only after the send actually left. Additive and
-- nullable, so the migration is safe on a live database.

-- AlterTable
ALTER TABLE "ferry_trips" ADD COLUMN "returnNudgeAt" TIMESTAMP(3);
