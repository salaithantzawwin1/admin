/**
 * Odometer gap detection — the pure part, so the night gate can pin the rule
 * without a database.
 *
 * A car has ONE odometer counter, but two surfaces write readings to it: ferry
 * trips (start / return) and car assignments (Ready / Back at office). Every
 * reading is a point on that counter. Between two consecutive readings the
 * distance is accounted for when a trip of that car covers the whole interval
 * — its own start -> end, or an overlapping trip that was still open on both
 * points (two trips on one car can run at the same time; the readings then
 * interleave and the difference between them is not a gap).
 *
 * Any other forward movement is usage nobody logged — an unassigned run, a
 * weekend trip — and must be shown to Administration, not silently absorbed.
 * A backwards reading is not usage at all: it is a data problem (wrong number,
 * swapped car) and is returned as REVERSED so the page can flag it separately.
 */

export type OdoSource = 'FERRY_START' | 'FERRY_END' | 'CAR_START' | 'CAR_END';
export type OdoTripKind = 'FERRY' | 'CAR';

export interface OdoReading {
  vehicleId: string;
  vehicleNo: string;
  at: Date;
  km: number;
  source: OdoSource;
  tripKind: OdoTripKind;
  /** ferry trip id / car assignment id */
  tripId: string;
  /** short human context: driver name (ferry) or request doc number (car) */
  label: string;
}

export interface OdoGap {
  vehicleId: string;
  vehicleNo: string;
  fromAt: string;
  fromKm: number;
  fromSource: OdoSource;
  fromLabel: string;
  toAt: string;
  toKm: number;
  toSource: OdoSource;
  toLabel: string;
  /** signed: > 0 unlogged distance, < 0 counter went backwards */
  gapKm: number;
  kind: 'GAP' | 'REVERSED';
  /** stable identity used to attach an explanation */
  key: string;
}

/** A start sorts before an end when both readings share a timestamp. */
const rank = (s: OdoSource) => (s.endsWith('START') ? 0 : 1);

/** Asia/Yangon is UTC+06:30 (no daylight saving). */
export const YANGON_OFFSET_MS = 6.5 * 3_600_000;

/** 00:00 of a YYYY-MM-DD in Yangon, in ms; null when the string is not a real day. */
export function yangonDayStart(dateStr: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return null;
  const [y, m, d] = dateStr.split('-').map(Number);
  // Date.parse rolls 2026-02-31 over to March — a range the user typed must
  // mean the day they typed, so reject anything that is not a real calendar day.
  const probe = new Date(Date.UTC(y, m - 1, d));
  if (probe.getUTCFullYear() !== y || probe.getUTCMonth() !== m - 1 || probe.getUTCDate() !== d) return null;
  const ms = Date.parse(`${dateStr}T00:00:00+06:30`);
  return Number.isNaN(ms) ? null : ms;
}

/** YYYY-MM-DD (Yangon) for a millisecond timestamp. */
export function yangonDateString(ms: number): string {
  return new Date(ms + YANGON_OFFSET_MS).toISOString().slice(0, 10);
}

/**
 * Drop pairs that begin before the day the fleet started counting for real.
 * A test drive in November must not become a gap against a December reading.
 */
export function gapsStartingFrom(gaps: OdoGap[], fromMs: number): OdoGap[] {
  return gaps.filter((g) => Date.parse(g.fromAt) >= fromMs);
}

export function gapKey(vehicleId: string, fromAt: string, toAt: string): string {
  return `${vehicleId}|${fromAt}|${toAt}`;
}

interface TripWindow {
  vehicleId: string;
  /** ms — the trip's first reading */
  start: number;
  /** ms — the trip's last reading; only set when the trip has BOTH ends */
  end: number;
}

/**
 * The time span each trip covers. A trip with only one reading (start without
 * return, or a return without start) covers nothing: it cannot prove that the
 * distance between two other readings belongs to it.
 */
export function tripWindows(readings: OdoReading[]): TripWindow[] {
  const map = new Map<string, { vehicleId: string; first: number; last: number; hasStart: boolean; hasEnd: boolean }>();
  for (const r of readings) {
    const id = `${r.tripKind}:${r.tripId}`;
    const t = r.at.getTime();
    const w = map.get(id);
    if (!w) {
      map.set(id, {
        vehicleId: r.vehicleId,
        first: t,
        last: t,
        hasStart: r.source.endsWith('START'),
        hasEnd: r.source.endsWith('END'),
      });
    } else {
      if (t < w.first) w.first = t;
      if (t > w.last) w.last = t;
      if (r.source.endsWith('START')) w.hasStart = true;
      if (r.source.endsWith('END')) w.hasEnd = true;
    }
  }
  const out: TripWindow[] = [];
  for (const w of map.values()) {
    // a window whose end is before its start (bad timestamps) covers nothing
    if (w.hasStart && w.hasEnd && w.last >= w.first) out.push({ vehicleId: w.vehicleId, start: w.first, end: w.last });
  }
  return out;
}

export function computeOdoGaps(readings: OdoReading[]): OdoGap[] {
  // A reading with a broken time or number can never pair honestly — drop it
  // rather than sort it somewhere and invent a gap (or hide a real one).
  const usable = readings.filter(
    (r) => r.at instanceof Date && !Number.isNaN(r.at.getTime()) && Number.isFinite(r.km) && !!r.vehicleId,
  );
  const byVehicle = new Map<string, OdoReading[]>();
  for (const r of usable) {
    const list = byVehicle.get(r.vehicleId);
    if (list) list.push(r);
    else byVehicle.set(r.vehicleId, [r]);
  }
  const windows = tripWindows(usable);
  const windowsByVehicle = new Map<string, TripWindow[]>();
  for (const w of windows) {
    const list = windowsByVehicle.get(w.vehicleId);
    if (list) list.push(w);
    else windowsByVehicle.set(w.vehicleId, [w]);
  }

  const out: OdoGap[] = [];
  for (const [vehicleId, list] of byVehicle) {
    // Deterministic at one timestamp: start before end, then by km and trip,
    // so the same readings in any input order pair the same way.
    list.sort(
      (a, b) =>
        a.at.getTime() - b.at.getTime() || rank(a.source) - rank(b.source) || a.km - b.km || a.tripId.localeCompare(b.tripId),
    );
    const vehicleWindows = windowsByVehicle.get(vehicleId) ?? [];
    for (let i = 0; i + 1 < list.length; i++) {
      const a = list[i];
      const b = list[i + 1];
      const aMs = a.at.getTime();
      const bMs = b.at.getTime();
      // A trip that was running across BOTH readings owns the distance between
      // them (its own start -> end, or an overlapping trip still open on both
      // points). Only what no trip covers can be a gap.
      if (vehicleWindows.some((w) => w.start <= aMs && w.end >= bMs)) continue;
      const gapKm = b.km - a.km;
      if (gapKm === 0) continue;
      const fromAt = a.at.toISOString();
      const toAt = b.at.toISOString();
      out.push({
        vehicleId: a.vehicleId,
        vehicleNo: a.vehicleNo,
        fromAt,
        fromKm: a.km,
        fromSource: a.source,
        fromLabel: a.label,
        toAt,
        toKm: b.km,
        toSource: b.source,
        toLabel: b.label,
        gapKm,
        kind: gapKm > 0 ? 'GAP' : 'REVERSED',
        key: gapKey(a.vehicleId, fromAt, toAt),
      });
    }
  }
  // Newest first — the desk works from today backwards.
  out.sort((x, y) => y.toAt.localeCompare(x.toAt) || x.vehicleNo.localeCompare(y.vehicleNo));
  return out;
}
