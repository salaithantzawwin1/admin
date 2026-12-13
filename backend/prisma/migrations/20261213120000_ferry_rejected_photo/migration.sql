-- A refused ferry reading keeps its photo too (the car panel's pending photo
-- pattern): the stripped picture the driver sent, panel-shown for 7 days.
ALTER TABLE "ferry_trips"
  ADD COLUMN "rejectedOdoPhoto" TEXT;
