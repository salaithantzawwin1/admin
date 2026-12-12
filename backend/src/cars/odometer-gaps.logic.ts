/**
 * Odometer gap detection — the pure part, so the night gate can pin the rule
 * without a database.
 *
 * A car has ONE odometer counter, but two surfaces write readings to it: ferry
 * trips (start / return) and car assignments (Ready / Back at office). Every
 * reading is a point on that counter. Between two consecutive readings only the
 * trip that owns BOTH points accounts for the distance (its own start -> its own
 * end). Any other forward movement is usage nobody logged — an unassigned run, a
 * weekend trip — and must be shown to Administration, not silently absorbed.
 *
 * A backwards reading is not usage at all: it is a data problem (wrong number,
 * swapped car). It is returned as REVERSED so the page can flag it separately.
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

export function gapKey(vehicleId: string, fromAt: string, toAt: string): string {
  return `${vehicleId}|${fromAt}|${toAt}`;
}

export function computeOdoGaps(readings: OdoReading[]): OdoGap[] {
  const byVehicle = new Map<string, OdoReading[]>();
  for (const r of readings) {
    const list = byVehicle.get(r.vehicleId);
    if (list) list.push(r);
    else byVehicle.set(r.vehicleId, [r]);
  }

  const out: OdoGap[] = [];
  for (const list of byVehicle.values()) {
    list.sort((a, b) => a.at.getTime() - b.at.getTime() || rank(a.source) - rank(b.source));
    for (let i = 0; i + 1 < list.length; i++) {
      const a = list[i];
      const b = list[i + 1];
      // The same trip's own start -> end is the distance that trip used; the
      // trip counters already report it.
      if (a.tripKind === b.tripKind && a.tripId === b.tripId && a.source.endsWith('START') && b.source.endsWith('END')) {
        continue;
      }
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
