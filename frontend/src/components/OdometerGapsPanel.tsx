import { useCallback, useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { api } from '../api';
import { useLatestRequest } from '../util/latestRequest';
import { fmtDateTime } from '../util/yangonTime';
import { Modal } from './Modal';
import { toast } from './Toast';
import { Button, Card, Empty, Input, Select } from './ui';

type Source = 'FERRY_START' | 'FERRY_END' | 'CAR_START' | 'CAR_END';

interface GapItem {
  key: string;
  vehicleId: string;
  vehicleNo: string;
  fromAt: string;
  fromKm: number;
  fromSource: Source;
  fromLabel: string;
  toAt: string;
  toKm: number;
  toSource: Source;
  toLabel: string;
  gapKm: number;
  kind: 'GAP' | 'REVERSED';
  status: 'OPEN' | 'EXPLAINED';
  reason: string | null;
  explainedBy: string | null;
  explainedAt: string | null;
}

/** One car request of this car near the gap window (the reason picker). */
interface TripPick {
  requestId: string;
  docNumber: string;
  status: string;
  destination: string;
  startDate: string | null;
  endDate: string | null;
}

interface GapResponse {
  items: GapItem[];
  range: { from: string; to: string };
  countingFrom: string | null;
  /** go-live is later than the end of the chosen window */
  countingStartsAfterWindow?: boolean;
  summary: { open: number; explained: number; openKm: number; reversed: number };
}

const SOURCE_LABEL: Record<Source, string> = {
  FERRY_START: 'Ferry start',
  FERRY_END: 'Ferry return',
  CAR_START: 'Car start',
  CAR_END: 'Car back',
};

const km = (n: number) => n.toLocaleString();

/** The car request a note names (the picker writes "CAR-202612-0042 — …"). */
const docOf = (reason?: string | null) => reason?.match(/CAR-\d{6}-\d{4}/)?.[0] ?? null;

/** YYYY-MM-DD in Yangon (UTC+06:30), `back` days before today. */
function yangonDay(back = 0): string {
  return new Date(Date.now() + 6.5 * 3_600_000 - back * 86_400_000).toISOString().slice(0, 10);
}

/**
 * Fleet → Odometer gaps. One row = two consecutive readings of the same car and
 * the distance between them that no ferry trip / car assignment accounts for.
 * Administration writes the reason here; the readings themselves are never
 * edited from this page. Each load is limited to a date window.
 */
export function OdometerGapsPanel({ canExplain }: { canExplain: boolean }) {
  const [data, setData] = useState<GapResponse | null>(null);
  // A date picker can start a second load before the first answers — only the
  // newest response may write, or an old range shows under the new dates.
  const latest = useLatestRequest();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [q, setQ] = useState('');
  const [status, setStatus] = useState<'ALL' | 'OPEN' | 'EXPLAINED'>('ALL');
  // 90 days by default — the page must not pull every reading the fleet ever made.
  const [fromDay, setFromDay] = useState(() => yangonDay(89));
  const [toDay, setToDay] = useState(() => yangonDay(0));
  const [target, setTarget] = useState<GapItem | null>(null);
  const [reason, setReason] = useState('');
  const [saving, setSaving] = useState(false);
  // trips of this car around the gap — picking one puts its doc number in the note
  const [trips, setTrips] = useState<TripPick[]>([]);
  const [tripPick, setTripPick] = useState('');
  const navigate = useNavigate();

  // A from > to range is a typing mistake, not a request: the page says so and
  // waits for the dates to agree.
  const invalid = !!fromDay && !!toDay && fromDay > toDay;
  const load = useCallback(() => {
    if (invalid) {
      setLoading(false);
      return;
    }
    const still = latest.begin();
    setLoading(true);
    setError('');
    api<GapResponse>(`/cars/odometer-gaps?from=${fromDay}&to=${toDay}`)
      .then((res) => {
        if (!still()) return;
        setData(res);
        setError('');
      })
      .catch((e: unknown) => {
        if (!still()) return;
        setError(e instanceof Error ? e.message : 'Could not load the odometer gaps');
      })
      .finally(() => {
        if (still()) setLoading(false);
      });
  }, [fromDay, toDay, invalid, latest]);

  useEffect(() => {
    load();
  }, [load]);

  // The server ignores anything before the counting start; show the day it
  // really uses instead of a date the page silently drops.
  const countingFrom = data?.countingFrom ?? null;
  useEffect(() => {
    if (countingFrom && fromDay < countingFrom && countingFrom <= toDay) setFromDay(countingFrom);
  }, [countingFrom, fromDay, toDay]);

  const items = useMemo(() => {
    const all = data?.items ?? [];
    const needle = q.trim().toLowerCase();
    return all.filter((i) => {
      if (status !== 'ALL' && i.status !== status) return false;
      if (!needle) return true;
      return (
        i.vehicleNo.toLowerCase().includes(needle) ||
        (i.reason ?? '').toLowerCase().includes(needle) ||
        i.fromLabel.toLowerCase().includes(needle) ||
        i.toLabel.toLowerCase().includes(needle)
      );
    });
  }, [data, q, status]);

  const DOC_RE = /^CAR-\d{6}-\d{4}\s*—\s*/;

  const openModal = (item: GapItem) => {
    setTarget(item);
    setReason(item.reason ?? '');
    setTripPick('');
    setTrips([]);
    api<TripPick[]>(`/cars/odometer-gaps/requests?vehicleId=${item.vehicleId}&from=${item.fromAt}&to=${item.toAt}`)
      .then(setTrips)
      .catch(() => setTrips([]));
  };

  /**
   * Put the picked trip's doc number at the front of the note. A note that
   * already carries it keeps ONE doc number: the leading one is replaced and
   * any other copy of the same number is dropped before the new prefix.
   */
  const pickTrip = (docNumber: string) => {
    setTripPick(docNumber);
    setReason((r) => {
      let text = r.replace(DOC_RE, '');
      if (!docNumber) return text.trim();
      if (text.includes(docNumber)) {
        // drop the copies, then the separators they leave behind
        text = text
          .split(docNumber)
          .join(' ')
          .replace(/(^|\s)[—–-](\s|$)/g, ' ')
          .replace(/\s{2,}/g, ' ')
          .trim();
      }
      return text ? `${docNumber} — ${text}` : `${docNumber} —`;
    });
  };

  /** Open the trip a note names (the badge under the car number). */
  const openTrip = async (docNumber: string) => {
    try {
      const res = await api<{ requestId: string | null }>(`/cars/odometer-gaps/trip?docNumber=${encodeURIComponent(docNumber)}`);
      if (!res.requestId) {
        toast(`${docNumber} is no longer in the system`, 'error');
        return;
      }
      navigate(`/requests/${res.requestId}`);
    } catch (e) {
      toast(e instanceof Error ? e.message : 'Could not open that car request', 'error');
    }
  };

  const save = async () => {
    if (!target) return;
    const text = reason.trim();
    if (text.length < 2) {
      toast('Write a short reason first', 'error');
      return;
    }
    setSaving(true);
    try {
      await api('/cars/odometer-gaps/note', {
        method: 'POST',
        body: {
          vehicleId: target.vehicleId,
          fromAt: target.fromAt,
          fromKm: target.fromKm,
          toAt: target.toAt,
          toKm: target.toKm,
          reason: text,
        },
      });
      toast('Reason saved');
      setTarget(null);
      load();
    } catch (e) {
      toast(e instanceof Error ? e.message : 'Could not save the reason', 'error');
    } finally {
      setSaving(false);
    }
  };

  // Badges count the rows on screen, so "Open" never disagrees with the filter.
  const openItems = items.filter((i) => i.status === 'OPEN');
  const summary = {
    open: openItems.length,
    explained: items.length - openItems.length,
    openKm: openItems.reduce((sum, i) => sum + Math.max(0, i.gapKm), 0),
    reversed: items.filter((i) => i.kind === 'REVERSED').length,
  };
  const rangeInvalid = !!fromDay && !!toDay && fromDay > toDay;
  const notStartedYet = !!data?.countingStartsAfterWindow;

  return (
    <div>
      <div className="flex flex-wrap items-center gap-2 mb-3">
        <div className="flex flex-wrap gap-1.5 text-xs">
          <span className="inline-flex items-center gap-1 rounded-full border border-amber-200 bg-amber-50 px-2.5 py-1 text-amber-800">
            Open <b>{summary?.open ?? 0}</b>
          </span>
          <span className="inline-flex items-center gap-1 rounded-full border border-gray-200 bg-white px-2.5 py-1 text-gray-600">
            Explained <b>{summary?.explained ?? 0}</b>
          </span>
          <span className="inline-flex items-center gap-1 rounded-full border border-gray-200 bg-white px-2.5 py-1 text-gray-600">
            Open distance <b>{km(summary?.openKm ?? 0)} km</b>
          </span>
          {data?.countingFrom && (
            <span className="inline-flex items-center gap-1 rounded-full border border-blue-200 bg-blue-50 px-2.5 py-1 text-blue-800">
              Counting from <b>{data.countingFrom}</b>
            </span>
          )}
          {!!summary?.reversed && (
            <span className="inline-flex items-center gap-1 rounded-full border border-red-200 bg-red-50 px-2.5 py-1 text-red-700">
              Backwards <b>{summary.reversed}</b>
            </span>
          )}
        </div>
        <div className="ms-auto flex flex-wrap items-center gap-2">
          <label className="flex items-center gap-1 text-xs text-gray-500">
            From
            <input
              type="date"
              value={fromDay}
              min={countingFrom && countingFrom <= toDay ? countingFrom : undefined}
              max={toDay || undefined}
              onChange={(e) => setFromDay(e.target.value)}
              className="rounded-lg border border-gray-300 px-2 py-1.5 text-xs"
            />
          </label>
          <label className="flex items-center gap-1 text-xs text-gray-500">
            To
            <input
              type="date"
              value={toDay}
              min={fromDay || undefined}
              onChange={(e) => setToDay(e.target.value)}
              className="rounded-lg border border-gray-300 px-2 py-1.5 text-xs"
            />
          </label>
          <Input
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="Car no. or reason"
            aria-label="Search odometer gaps"
            className="w-44"
          />
          <Select value={status} onChange={(e) => setStatus(e.target.value as 'ALL' | 'OPEN' | 'EXPLAINED')} aria-label="Gap status">
            <option value="ALL">All</option>
            <option value="OPEN">Open</option>
            <option value="EXPLAINED">Explained</option>
          </Select>
          <Button variant="ghost" onClick={load} disabled={loading || rangeInvalid}>
            {loading ? 'Loading…' : 'Refresh'}
          </Button>
        </div>
      </div>

      {notStartedYet && (
        <div className="mb-3 text-sm text-blue-800 bg-blue-50 border border-blue-200 rounded-lg px-3 py-2">
          Counting starts on <b>{data?.countingFrom}</b>. There are no gaps to show yet.
        </div>
      )}
      {rangeInvalid && <div className="mb-3 text-sm text-red-600 bg-red-50 rounded-lg px-3 py-2">The start date is after the end date.</div>}
      {error && <div className="mb-3 text-sm text-red-600 bg-red-50 rounded-lg px-3 py-2">{error}</div>}

      <Card>
        {items.length === 0 && !loading ? (
          <Empty
            label={
              notStartedYet
                ? `No odometer gaps yet — counting starts on ${data?.countingFrom}.`
                : `No odometer gaps in this range (${data?.range.from ?? fromDay} → ${data?.range.to ?? toDay}).`
            }
          />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[900px] text-sm">
              <thead>
                <tr className="text-left text-gray-500 border-b border-gray-200">
                  <th className="px-4 py-2.5 font-medium">Vehicle</th>
                  <th className="px-4 py-2.5 font-medium">Previous reading</th>
                  <th className="px-4 py-2.5 font-medium">Next reading</th>
                  <th className="px-4 py-2.5 font-medium text-right">Difference</th>
                  <th className="px-4 py-2.5 font-medium min-w-[230px]">Status</th>
                  <th className="px-4 py-2.5 font-medium" />
                </tr>
              </thead>
              <tbody>
                {items.map((i) => (
                  <tr key={i.key} className="border-b border-gray-100 last:border-0 align-top">
                    <td className="px-4 py-2.5 font-medium text-gray-800">
                      {i.vehicleNo || '—'}
                      {docOf(i.reason) && (
                        <div className="mt-1">
                          <button
                            type="button"
                            onClick={() => openTrip(docOf(i.reason)!)}
                            className="inline-flex items-center gap-1 whitespace-nowrap rounded-full border border-blue-200 bg-blue-50 px-2 py-0.5 text-[11.5px] font-medium text-blue-700 hover:border-blue-400 hover:bg-blue-100"
                            title="Open this car request"
                          >
                            🚗 {docOf(i.reason)}
                          </button>
                        </div>
                      )}
                    </td>
                    <td className="px-4 py-2.5 text-gray-600">
                      <div className="font-medium text-gray-800">{km(i.fromKm)} km</div>
                      <div className="text-[11.5px] text-gray-500">
                        {fmtDateTime(i.fromAt)} · {SOURCE_LABEL[i.fromSource]}
                      </div>
                      <div className="text-[11.5px] text-gray-400">{i.fromLabel}</div>
                    </td>
                    <td className="px-4 py-2.5 text-gray-600">
                      <div className="font-medium text-gray-800">{km(i.toKm)} km</div>
                      <div className="text-[11.5px] text-gray-500">
                        {fmtDateTime(i.toAt)} · {SOURCE_LABEL[i.toSource]}
                      </div>
                      <div className="text-[11.5px] text-gray-400">{i.toLabel}</div>
                    </td>
                    <td className="px-4 py-2.5 text-right">
                      {i.kind === 'REVERSED' ? (
                        <span className="inline-flex items-center rounded-full border border-red-200 bg-red-50 px-2 py-0.5 text-xs font-semibold text-red-700">
                          {km(i.gapKm)} km
                        </span>
                      ) : (
                        <span className="inline-flex items-center rounded-full border border-amber-200 bg-amber-50 px-2 py-0.5 text-xs font-semibold text-amber-800">
                          +{km(i.gapKm)} km
                        </span>
                      )}
                    </td>
                    <td className="px-4 py-2.5">
                      {i.status === 'EXPLAINED' ? (
                        <div>
                          <span className="inline-flex items-center rounded-full border border-green-200 bg-green-50 px-2 py-0.5 text-[11.5px] font-medium text-green-700">
                            Explained
                          </span>
                          <div className="mt-1 max-w-[260px] text-[11.5px] text-gray-600">{i.reason}</div>
                          <div className="text-[11px] text-gray-400">
                            {i.explainedBy ?? ''}
                            {i.explainedAt ? ` · ${fmtDateTime(i.explainedAt)}` : ''}
                          </div>
                        </div>
                      ) : (
                        <span className="inline-flex items-center rounded-full border border-amber-200 bg-amber-50 px-2 py-0.5 text-[11.5px] font-medium text-amber-800">
                          Open
                        </span>
                      )}
                    </td>
                    <td className="px-4 py-2.5 text-right">
                      {canExplain && (
                        <button
                          type="button"
                          onClick={() => openModal(i)}
                          className="text-xs font-semibold text-blue-600 hover:underline"
                        >
                          {i.status === 'EXPLAINED' ? 'Edit reason' : 'Add reason'}
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <p className="mt-2 text-[11.5px] text-gray-400">
        A gap is the distance between two readings of the same car that no ferry trip or car request accounts for — an
        unlogged run or weekend use. Distance covered while two trips ran at the same time is not counted as a gap. A
        reason here explains the gap; it does not change any trip&apos;s distance.
      </p>

      {target && (
        <Modal title={`Odometer gap — ${target.vehicleNo}`} onClose={() => (saving ? undefined : setTarget(null))}>
          <div className="space-y-3 text-sm">
            <div className="rounded-lg bg-gray-50 border border-gray-200 px-3 py-2 text-[12.5px] text-gray-600">
              {km(target.fromKm)} km → {km(target.toKm)} km ·{' '}
              <b className={target.kind === 'REVERSED' ? 'text-red-700' : 'text-amber-800'}>
                {target.kind === 'REVERSED' ? '' : '+'}
                {km(target.gapKm)} km
              </b>
              <div className="text-[11.5px] text-gray-500">
                {fmtDateTime(target.fromAt)} → {fmtDateTime(target.toAt)}
              </div>
            </div>
            <div>
              <label htmlFor="gap-trip" className="block text-xs text-gray-500 mb-1">
                Car request (optional)
              </label>
              <Select id="gap-trip" value={tripPick} onChange={(e) => pickTrip(e.target.value)}>
                <option value="">— No car request —</option>
                {trips.map((t) => (
                  <option key={t.requestId} value={t.docNumber}>
                    {t.docNumber} · {t.destination} · {t.startDate ? fmtDateTime(t.startDate) : '—'}
                  </option>
                ))}
              </Select>
              <div className="text-[11px] text-gray-400 mt-1">
                {trips.length === 0
                  ? 'No car request of this vehicle overlaps this gap.'
                  : 'Picking one puts its doc number at the start of the reason.'}
              </div>
            </div>
            <div>
              <label htmlFor="gap-reason" className="block text-xs text-gray-500 mb-1">
                Reason *
              </label>
              <textarea
                id="gap-reason"
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                rows={3}
                maxLength={300}
                placeholder="e.g. Weekend use by the duty officer — no car request"
                className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm focus:border-blue-400 focus:outline-none"
              />
              <div className="text-[11px] text-gray-400 mt-1">{reason.trim().length}/300</div>
            </div>
            <div className="flex justify-end gap-2 pt-1">
              <Button variant="ghost" disabled={saving} onClick={() => setTarget(null)}>
                Cancel
              </Button>
              <Button onClick={save} disabled={saving}>
                {saving ? 'Saving…' : 'Save reason'}
              </Button>
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
}
