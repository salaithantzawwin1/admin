-- Requester-reported short delay (Telegram ⏰ 15/30 on the "car is ready" card):
-- when the requester says they will reach the pickup point. Information only —
-- the planned window is Administration's call — but the driver is waiting, so
-- effectiveEnd() (cars.service.ts) stretches the booking's hold with it.
-- Nullable + additive: existing rows and every current window check are unchanged.
ALTER TABLE "car_assignments" ADD COLUMN "requesterDelayUntil" TIMESTAMP(3);
ALTER TABLE "car_assignments" ADD COLUMN "requesterDelayMinutes" INTEGER;
