-- Persist the requester-card send stamps on the assignment row.
--
-- The ⏰ 15/30 "car is ready" card and the return-ETA card were guarded only
-- by in-memory Maps. A backend restart therefore (a) RESENT the ready card on
-- the next Ready tap when the requester already had one, and (b) could not
-- reliably suppress the ETA card either. Stamping the row survives restarts;
-- assign()/reassign() clear both stamps so a new cycle may send again.
-- Nullable + additive; existing open rows may re-send one card after deploy
-- and then stamp.
ALTER TABLE "car_assignments" ADD COLUMN "requesterReadyAt" TIMESTAMP(3);
ALTER TABLE "car_assignments" ADD COLUMN "requesterEtaCardSentAt" TIMESTAMP(3);
