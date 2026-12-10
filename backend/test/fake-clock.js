/**
 * A clock a suite can set — so a rule about office hours (07:00–19:00 Yangon)
 * or a "today" prefill gives the same answer at 03:00 as at 15:00.
 *
 * Why a subclass: the services call `new Date()`, `Date.now()` and
 * `Date.UTC(...)` in the same file, and Intl formatters take the result. A
 * subclass keeps `new Date(value)`, `instanceof Date`, `toJSON` and Intl
 * formatting working, while the no-argument constructor and `now()` read the
 * instant pinned here.
 *
 * Usage:
 *   const clock = require('./fake-clock');
 *   clock.useFixedClock('2026-12-10T11:00:00+06:30'); // 11:00 Yangon
 *   ...
 *   clock.setClock(clock.yangonDayAt(3));             // 03:00 the same day
 */
const RealDate = Date;

/** The instant every bare `new Date()` and `Date.now()` answers with. */
let pinned = RealDate.now();

class FakeDate extends RealDate {
  constructor(...args) {
    if (args.length === 0) super(pinned);
    else super(...args);
  }

  static now() {
    return pinned;
  }
}

/** Pin the clock; throws on an unparseable instant rather than drifting. */
function pin(iso) {
  const ms = typeof iso === 'number' ? iso : new RealDate(iso).getTime();
  if (!Number.isFinite(ms)) throw new Error('fake-clock: bad instant ' + iso);
  pinned = ms;
  return ms;
}

/** Replace the global Date and pin it to `iso`. Call once per suite. */
function useFixedClock(iso) {
  const ms = pin(iso);
  global.Date = FakeDate;
  return ms;
}

/** Move the pinned clock (both halves of an in-hours / out-of-hours test). */
function setClock(iso) {
  return pin(iso);
}

/** The instant pinned now, as a plain Date. */
function clockNow() {
  return new RealDate(pinned);
}

/** HH:MM Yangon on the PINNED day, as the UTC instant it really is. */
function yangonDayAt(hh, mm = 0) {
  const y = new RealDate(pinned + 6.5 * 3600 * 1000);
  return RealDate.UTC(y.getUTCFullYear(), y.getUTCMonth(), y.getUTCDate(), hh, mm) - 6.5 * 3600 * 1000;
}

module.exports = { useFixedClock, setClock, clockNow, yangonDayAt, RealDate };
