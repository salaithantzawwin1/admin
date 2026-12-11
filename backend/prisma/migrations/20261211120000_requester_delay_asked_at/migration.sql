-- Requester wait: stamp WHEN the requester first asked.
--
-- A repeat tap stacks on the pending wait (until = pending until + minutes),
-- so the panel's derived asked time (until - tapped minutes) landed INSIDE
-- the wait and read later than the real first ask. This column stores the
-- first tap of the current wait; a stacked tap keeps it, an expired-then-new
-- tap resets it. Nullable + additive: rows asked before this column keep
-- null and the panel falls back to the subtraction for them.
ALTER TABLE "car_assignments" ADD COLUMN "requesterDelayAskedAt" TIMESTAMP(3);
