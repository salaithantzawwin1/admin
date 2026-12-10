/**
 * Shift the wall clock, so a whole suite can run at another hour of the day.
 *
 * Not for pinning time inside a test — that is `test/fake-clock.js`. This file is
 * the preload behind `npm run test:hours` (test/run-hours.js): the clock keeps
 * flowing (a suite that waits, times out or measures elapsed time still behaves
 * normally), it is only moved. A rule like "hold the card outside 07:00–19:00
 * Yangon" is then exercised at 03:00 without waiting for 03:00.
 *
 * CLOCK_SHIFT_HOURS = hours to add to the real clock (fractions are fine).
 * Absent → a plain Date, so a normal run is never affected.
 */
const RealDate = Date;
const shiftMs = Number(process.env.CLOCK_SHIFT_HOURS || 0) * 3600 * 1000;

class ShiftedDate extends RealDate {
  constructor(...args) {
    if (args.length === 0) super(RealDate.now() + shiftMs);
    else super(...args);
  }

  static now() {
    return RealDate.now() + shiftMs;
  }
}

// Present (even "0") means: install the class, so the run is never half shifted.
if (process.env.CLOCK_SHIFT_HOURS !== undefined) global.Date = ShiftedDate;
