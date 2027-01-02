import { useCallback, useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { api, getToken } from '../api';
import { Badge, Button, Card, Empty, Input, NumberField, SearchPicker, Select, Table, Textarea } from './ui';
import { Modal } from './Modal';
import { ConfirmDialog } from './ConfirmDialog';
import { NavGlyph } from './NavIcons';
import { toast } from './Toast';
import { fmtDate, fmtDateTime, fmtTime } from '../util/yangonTime';
import { useLatestRequest } from '../util/latestRequest';
import { ZoomableImage } from './ZoomableImage';

/**
 * Ferry trips (docs/FERRY_TRIP_PLAN.md §12 P6) — the full record of what the bot
 * captured. Telegram only carries the two D1 admin cards; every open, close and
 * correction is here, so this table never depends on the chat history.
 */
interface FerryTrip {
  id: string;
  status: 'OPEN' | 'CLOSED' | 'CANCELLED';
  startedAt: string;
  startOdoKm: number | null;
  startOdoPhoto: string | null;
  endedAt: string | null;
  endOdoKm: number | null;
  endOdoPhoto: string | null;
  distanceKm: number | null;
  note: string | null;
  correctedAt: string | null;
  correctionNote: string | null;
  /** §13: set when the daily cutoff cancelled this trip — end reading still missing */
  autoReleasedAt?: string | null;
  /** a driver reading the guards refused — shown like the car panel's pending kilo */
  rejectedOdoStage: string | null;
  rejectedOdoKm: number | null;
  rejectedOdoReason: string | null;
  rejectedOdoPhoto?: string | null;
  rejectedOdoAt: string | null;
  rejectedOdoResolvedAt: string | null;
  /** who refused the kept reading and when — from its FERRY_*_REJECTED audit row */
  rejectedBy?: string | null;
  /** every refused reading of this trip, newest first (kilo-wrong and same-photo alike) */
  rejectedHistory?: Array<{
    auditId: string;
    stage: string | null;
    km: number | null;
    reason: string | null;
    photoName: string | null;
    at: string;
    by: string | null;
    resolved: boolean;
    belowLastReturn?: boolean;
    lastReturnKm?: number | null;
    lastReturnDate?: string | null;
    lastReturnSource?: string | null;
    lastReturnRefId?: string | null;
  }>;
  rejectedByAt?: string | null;
  driver?: { id: string; name: string } | null;
  vehicle?: { id: string; vehicleNo: string; brandModel?: string | null } | null;
}

const STATUS_COLOR = { OPEN: 'yellow', CLOSED: 'green', CANCELLED: 'gray' } as const;

/** Rows per request — the page size the API defaults to. */
const LIST_PAGE_SIZE = 100;

/** D5: the API corrects or cancels only a trip younger than this. */
const CORRECTION_DAYS = 30;

/** The same window the drawer applies, so a button that is certain to fail is
 *  never offered (the API refuses anything older, not just over 30 days). */
function isCorrectable(trip: { startedAt: string }) {
  return Date.now() - new Date(trip.startedAt).getTime() <= CORRECTION_DAYS * 86_400_000;
}

/** A backfill row: Administration created it by hand (FERRY_TRIP_MANUAL), so the
 *  correctionNote starts with the Manual prefix the service stamps. The column
 *  that shows corrections is where the requester asked to see it. */
function isManual(trip: { correctionNote: string | null }) {
  // keep in step with MANUAL_MARK in backend ferry.service.ts
  return (trip.correctionNote ?? '').startsWith('Manual entry:');
}

/** §13: a previous-day OPEN trip the daily cutoff cancelled — its end reading is missing. */
function isAutoReleased(trip: { status: string; autoReleasedAt?: string | null }) {
  return trip.status === 'CANCELLED' && !!trip.autoReleasedAt;
}

/** Closed trips belong to the day they closed; open trips to the day they started. */
function listStamp(trip: { startedAt: string; endedAt: string | null }) {
  return trip.endedAt ?? trip.startedAt;
}

/** "3 h 12 min" — how long an OPEN trip has been waiting for its return leg. */
function waitingFor(iso: string) {
  const mins = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60000));
  if (mins < 60) return `${mins} min`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return mins % 60 ? `${hrs} h ${mins % 60} min` : `${hrs} h`;
  return `${Math.floor(hrs / 24)} d ${hrs % 24} h`;
}

/** One refused-reading photo from the trip history (REJECTED_<auditId> route). */
function useHistoryPhoto(tripId: string | null, auditId: string | null, name: string | null) {
  const [url, setUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let created: string | null = null;
    let cancelled = false;
    setUrl(null);
    setFailed(false);
    if (tripId && name) {
      void (async () => {
        try {
          const res = await fetch(`/api/cars/ferry/${tripId}/photo/REJECTED_${auditId}`, {
            headers: { Authorization: `Bearer ${getToken() ?? ''}` },
          });
          if (!res.ok) {
            if (!cancelled) setFailed(true);
            return;
          }
          created = URL.createObjectURL(await res.blob());
          if (!cancelled) setUrl(created);
        } catch {
          if (!cancelled) setFailed(true);
        }
      })();
    }
    return () => {
      cancelled = true;
      if (created) URL.revokeObjectURL(created);
    };
  }, [tripId, auditId, name]);
  return { url, failed };
}

function RejectedHistoryPhoto({ tripId, auditId, name }: { tripId: string | null; auditId: string | null; name: string | null }) {
  const { url, failed } = useHistoryPhoto(tripId, auditId, name);
  const [zoom, setZoom] = useState(false);
  if (!name) return null;
  return (
    <div className="mt-2 max-w-[220px]">
      {url ? (
        <button type="button" onClick={() => setZoom(true)} className="block w-full text-left">
          <img
            src={url}
            alt="Rejected driver photo"
            className="rounded-lg border border-rose-200 max-h-40 w-full object-contain bg-gray-50"
          />
          <span className="text-[10px] text-blue-600">click to enlarge</span>
        </button>
      ) : (
        <div className="h-28 rounded-lg border border-dashed border-rose-200 bg-gray-50 flex items-center justify-center text-[11px] text-gray-400">
          {failed ? 'photo unavailable' : 'loading…'}
        </div>
      )}
      {zoom && url && (
        <div className="fixed inset-0 z-[70] flex items-center justify-center bg-slate-950/85 p-3 backdrop-blur-sm sm:p-6" onClick={() => setZoom(false)}>
          <div className="flex max-h-[92vh] w-full max-w-4xl flex-col overflow-hidden rounded-2xl bg-slate-900 shadow-2xl ring-1 ring-white/10" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center justify-between gap-3 border-b border-white/10 px-4 py-2.5 text-xs font-medium text-white/90">
              <span>Rejected driver photo</span>
              <button type="button" onClick={() => setZoom(false)} aria-label="Close preview" className="grid h-8 w-8 place-items-center rounded-full text-lg leading-none text-white/80 hover:bg-white/10 hover:text-white">×</button>
            </div>
            <ZoomableImage src={url} alt="Rejected driver photo" resetKey={url} className="h-[76vh] w-full" />
          </div>
        </div>
      )}
    </div>
  );
}

/** Photos sit behind the bearer token, so they are fetched as a blob like the car ones. */
function useFerryPhoto(tripId: string, stage: 'START' | 'END' | 'REJECTED', name: string | null) {
  const [url, setUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let created: string | null = null;
    let cancelled = false;
    setUrl(null);
    setFailed(false);
    if (name) {
      void (async () => {
        try {
          const res = await fetch(`/api/cars/ferry/${tripId}/photo/${stage}`, {
            headers: { Authorization: `Bearer ${getToken() ?? ''}` },
          });
          if (!res.ok) {
            if (!cancelled) setFailed(true);
            return;
          }
          created = URL.createObjectURL(await res.blob());
          if (!cancelled) setUrl(created);
        } catch {
          /* a missing photo never breaks the drawer — but it must not read as
             "loading" forever either, so the placeholder says so */
          if (!cancelled) setFailed(true);
        }
      })();
    }
    return () => {
      cancelled = true;
      if (created) URL.revokeObjectURL(created);
    };
  }, [tripId, stage, name]);
  return { url, failed };
}

function LegPhoto({ trip, stage }: { trip: FerryTrip; stage: 'START' | 'END' | 'REJECTED' }) {
  const name = stage === 'REJECTED' ? (trip.rejectedOdoPhoto ?? null) : stage === 'START' ? trip.startOdoPhoto : trip.endOdoPhoto;
  const stamp = stage === 'REJECTED' ? trip.rejectedOdoAt : stage === 'START' ? trip.startedAt : trip.endedAt;
  const { url, failed } = useFerryPhoto(trip.id, stage, name);
  const [zoom, setZoom] = useState(false);
  const label = stage === 'REJECTED' ? 'Rejected driver photo' : stage === 'START' ? 'Start dashboard' : 'Return dashboard';
  return (
    <div>
      <div className="text-[11px] text-gray-500 mb-1">
        {label} · {stamp ? fmtDateTime(stamp) : '—'}
      </div>
      {url ? (
        <button type="button" onClick={() => setZoom(true)} className="block w-full text-left">
          <img
            src={url}
            alt={`${label} odometer photo`}
            className="rounded-lg border border-gray-200 max-h-40 w-full object-contain bg-gray-50"
          />
          <span className="text-[10px] text-blue-600">click to enlarge</span>
        </button>
      ) : (
        <div className="h-28 rounded-lg border border-dashed border-gray-200 bg-gray-50 flex items-center justify-center text-[11px] text-gray-400">
          {!name ? 'no photo' : failed ? 'photo unavailable' : 'loading…'}
        </div>
      )}
      {zoom && url && (
        <div className="fixed inset-0 z-[70] flex items-center justify-center bg-slate-950/85 p-3 backdrop-blur-sm sm:p-6" onClick={() => setZoom(false)}>
          <div className="flex max-h-[92vh] w-full max-w-4xl flex-col overflow-hidden rounded-2xl bg-slate-900 shadow-2xl ring-1 ring-white/10" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center justify-between gap-3 border-b border-white/10 px-4 py-2.5 text-xs font-medium text-white/90">
              <span>{label} · {stamp ? fmtDateTime(stamp) : '—'}</span>
              <button type="button" onClick={() => setZoom(false)} aria-label="Close preview" className="grid h-8 w-8 place-items-center rounded-full text-lg leading-none text-white/80 hover:bg-white/10 hover:text-white">×</button>
            </div>
            <ZoomableImage src={url} alt={`${label} odometer photo`} resetKey={url} className="h-[76vh] w-full" />
          </div>
        </div>
      )}
    </div>
  );
}

export function FerryTripsPanel({
  drivers,
  vehicles,
}: {
  drivers: { id: string; name: string }[];
  vehicles: { id: string; vehicleNo: string }[];
}) {
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [driverId, setDriverId] = useState('');
  const [vehicleId, setVehicleId] = useState('');
  const [status, setStatus] = useState('');
  const [rows, setRows] = useState<FerryTrip[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState('');
  const [openId, setOpenId] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);
  const [dialog, setDialog] = useState<'car' | 'km' | 'cancel' | 'end' | 'photo' | 'manual' | 'complete' | 'override' | null>(null);
  const [searchParams] = useSearchParams();
  const [autoOnly, setAutoOnly] = useState(() => searchParams.get('autoReleased') === '1');
  const [cStartKm, setCStartKm] = useState('');
  const [cEndKm, setCEndKm] = useState('');
  const [cEndedAt, setCEndedAt] = useState('');
  const [cStartFile, setCStartFile] = useState<File | null>(null);
  const [cEndFile, setCEndFile] = useState<File | null>(null);
  const [cNote, setCNote] = useState('');
  const [cBusy, setCBusy] = useState(false);
  const [cError, setCError] = useState('');
  const [mDriver, setMDriver] = useState('');
  const [mVehicle, setMVehicle] = useState('');
  const [mOut, setMOut] = useState('');
  const [mBack, setMBack] = useState('');
  const [mStartKm, setMStartKm] = useState('');
  const [mEndKm, setMEndKm] = useState('');
  const [mStartFile, setMStartFile] = useState<File | null>(null);
  const [mEndFile, setMEndFile] = useState<File | null>(null);
  const [mNote, setMNote] = useState('');
  const [mBusy, setMBusy] = useState(false);
  const [mError, setMError] = useState('');
  const [photoStage, setPhotoStage] = useState<'START' | 'END'>('END');
  const [photoFile, setPhotoFile] = useState<File | null>(null);
  const [photoNote, setPhotoNote] = useState('');
  const [photoBusy, setPhotoBusy] = useState(false);
  const [photoError, setPhotoError] = useState('');
  const [newCar, setNewCar] = useState('');
  const [kmDraft, setKmDraft] = useState<{ start: number | null; end: number | null }>({ start: null, end: null });

  const query = useCallback(() => {
    const q = new URLSearchParams();
    if (from) q.set('from', from);
    if (to) q.set('to', to);
    if (driverId) q.set('driverId', driverId);
    if (vehicleId) q.set('vehicleId', vehicleId);
    if (autoOnly) q.set('autoReleased', '1');
    else if (status) q.set('status', status);
    return q.toString();
  }, [from, to, driverId, vehicleId, status, autoOnly]);

  /**
   * The table pages: the list used to stop dead at 500 rows, so everything past
   * it was missing from the record without a word. `total` is what the footer
   * reports and the button loads the next page; the CSV keeps the whole range.
   */
  const loadLatest = useLatestRequest();
  const loadPage = useCallback((p: number, append: boolean) => {
    if (append) setLoadingMore(true);
    else setLoading(true);
    const still = loadLatest.begin();
    const q = new URLSearchParams(query());
    q.set('page', String(p));
    q.set('pageSize', String(LIST_PAGE_SIZE));
    api<{ items: FerryTrip[]; total: number; page: number; pageSize: number }>(`/cars/ferry?${q.toString()}`)
      .then((res) => {
        if (!still()) return;
        setRows((prev) => (append ? [...prev, ...res.items] : res.items));
        setTotal(res.total);
        setPage(res.page);
        setError('');
      })
      .catch((e) => { if (still()) setError(e instanceof Error ? e.message : 'Could not load the ferry trips'); })
      .finally(() => {
        setLoading(false);
        setLoadingMore(false);
      });
  }, [query, loadLatest]);

  // Deep link from the Dashboard card: /fleet?tab=ferry&autoReleased=1 opens
  // the panel on the auto-released filter.
  useEffect(() => {
    if (searchParams.get('autoReleased') === '1') { setAutoOnly(true); setStatus(''); }
    const openTrip = searchParams.get('openTrip');
    if (openTrip) setOpenId(openTrip);
  }, [searchParams]);

  useEffect(() => {
    loadPage(1, false);
  }, [loadPage]);

  const opened = rows.find((r) => r.id === openId) ?? null;

  // The list rows are light (no rejectedHistory); opening a drawer fetches
  // the one trip so the refusal history — kilo-wrong and same-photo alike,
  // each with its reason and kept photo — shows in full. Merged into rows,
  // so corrections that answer with a saved row keep the same shape.
  useEffect(() => {
    if (!openId) return;
    let cancelled = false;
    api<FerryTrip>(`/cars/ferry/${openId}`)
      .then((one) => {
        if (cancelled || one.id !== openId) return;
        setRows((rs) => rs.map((r) => (r.id === one.id ? { ...r, ...one } : r)));
      })
      .catch(() => undefined); // the list row still shows what it had
    return () => {
      cancelled = true;
    };
  }, [openId]);
  const correctable = !!opened && isCorrectable(opened);

  /**
   * A ferry day usually has two runs (morning pick-up, evening drop-off) and the
   * two can have a different driver and car, so "run 1/2" is the only thing that
   * tells the pair apart at a glance. Only shown when the day has more than one.
   */
  const runLabel = (() => {
    const byDay = new Map<string, string[]>();
    const ordered = [...rows].sort((a, b) => +new Date(listStamp(a)) - +new Date(listStamp(b)));
    for (const t of ordered) {
      const day = fmtDate(listStamp(t));
      byDay.set(day, [...(byDay.get(day) ?? []), t.id]);
    }
    const out = new Map<string, string>();
    for (const ids of byDay.values()) {
      if (ids.length < 2) continue;
      ids.forEach((id, i) => out.set(id, `run ${i + 1}/${ids.length}`));
    }
    return out;
  })();

  const exportCsv = async () => {
    setExporting(true);
    setError('');
    try {
      const res = await fetch(`/api/cars/ferry/export.csv?${query()}`, {
        headers: { Authorization: `Bearer ${getToken() ?? ''}` },
      });
      if (!res.ok) throw new Error(`Export failed (${res.status})`);
      const blob = await res.blob();
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `ferry-trips-${from || 'all'}_${to || 'all'}.csv`;
      a.click();
      URL.revokeObjectURL(a.href);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Export failed');
    } finally {
      setExporting(false);
    }
  };

  /**
   * A correction answers with the saved row, so the table and the open drawer
   * update in place — reloading page 1 would drop every older page the operator
   * had already loaded.
   */
  const replaceTrip = (trip: FerryTrip) =>
    setRows((rs) => rs.map((r) => (r.id === trip.id ? { ...r, ...trip } : r)));

  const saveCar = async (note: string) => {
    if (!opened || !newCar) return;
    const saved = await api<FerryTrip>(`/cars/ferry/${opened.id}`, { method: 'PATCH', body: { vehicleId: newCar, note } });
    toast('Car corrected — the change is recorded in the audit trail');
    setDialog(null);
    replaceTrip(saved);
  };

  const saveKm = async (note: string) => {
    if (!opened) return;
    const body: { note: string; startOdoKm?: number; endOdoKm?: number } = { note };
    if (kmDraft.start != null) body.startOdoKm = kmDraft.start;
    if (kmDraft.end != null) body.endOdoKm = kmDraft.end;
    const saved = await api<FerryTrip>(`/cars/ferry/${opened.id}`, { method: 'PATCH', body });
    toast('Kilometres corrected — both cars’ mileage is re-derived');
    setDialog(null);
    replaceTrip(saved);
  };

  const cancelTrip = async (note: string) => {
    if (!opened) return;
    const saved = await api<FerryTrip>(`/cars/ferry/${opened.id}/cancel`, { method: 'POST', body: { note } });
    toast('Trip cancelled — the note is in the audit trail');
    setDialog(null);
    replaceTrip(saved);
  };

  /**
   * Follow-up photo for a leg — mainly the return leg of a number-only close:
   * the trip is already closed, so this only adds evidence (note required,
   * audited). Multipart PATCH, the same shape as the car odometer upload.
   */
  const savePhoto = async () => {
    if (!opened || !photoFile || photoNote.trim().length < 2) return;
    setPhotoBusy(true);
    setPhotoError('');
    try {
      const fd = new FormData();
      fd.append('note', photoNote.trim());
      fd.append('endOdoPhoto', photoStage);
      fd.append('file', photoFile);
      const res = await fetch(`/api/cars/ferry/${opened.id}`, {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${getToken() ?? ''}` },
        body: fd,
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        const msg = Array.isArray(body?.message) ? body.message.join(', ') : body?.message;
        throw new Error(msg || `Could not save the photo (${res.status})`);
      }
      const saved = (await res.json()) as FerryTrip;
      toast('Photo added — the change is recorded in the audit trail');
      setDialog(null);
      setPhotoFile(null);
      setPhotoNote('');
      replaceTrip(saved);
    } catch (e) {
      setPhotoError(e instanceof Error ? e.message : 'Could not save the photo');
    } finally {
      setPhotoBusy(false);
    }
  };

  /** RC-9: accept the refused departure reading when the earlier return is wrong. */
  const saveOverrideStart = async (note: string) => {
    if (!opened) return;
    const saved = await api<FerryTrip>(`/cars/ferry/${opened.id}/override-start`, { method: 'POST', body: { note } });
    toast('Departure reading accepted — override recorded in the audit trail');
    setDialog(null);
    replaceTrip(saved);
  };

  const endTrip = async (note: string) => {
    if (!opened) return;
    const saved = await api<FerryTrip>(`/cars/ferry/${opened.id}/end`, { method: 'POST', body: { note } });
    toast('Trip ended by Administration — the note is in the audit trail');
    setDialog(null);
    replaceTrip(saved);
  };

  /**
   * §13: complete the missing end reading of an auto-released trip. Multipart
   * POST /cars/ferry/:id/complete — the backend validates the readings/photo
   * bounds, closes the row as CLOSED, re-derives mileage and audits the change.
   */
  const saveComplete = async () => {
    if (!opened || !cValid) return;
    setCBusy(true);
    setCError('');
    try {
      const fd = new FormData();
      fd.append('note', cNote.trim());
      if (cNeedStart && cStartKmNum != null) fd.append('startOdoKm', String(Math.trunc(cStartKmNum)));
      fd.append('endOdoKm', String(Math.trunc(cEndKmNum as number)));
      if (cEndedAt) {
        const when = new Date(cEndedAt);
        if (Number.isNaN(when.getTime())) throw new Error('Return time must be a date and time');
        fd.append('endedAt', when.toISOString());
      }
      if (cStartFile) fd.append('startFile', cStartFile);
      if (cEndFile) fd.append('endFile', cEndFile);
      const res = await fetch(`/api/cars/ferry/${opened.id}/complete`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${getToken() ?? ''}` },
        body: fd,
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        const msg = Array.isArray(body?.message) ? body.message.join(', ') : body?.message;
        throw new Error(msg || `Could not complete the trip (${res.status})`);
      }
      const saved = (await res.json()) as FerryTrip;
      toast('Trip completed — return reading saved and recorded in the audit trail');
      setDialog(null);
      replaceTrip(saved);
    } catch (e) {
      setCError(e instanceof Error ? e.message : 'Could not complete the trip');
    } finally {
      setCBusy(false);
    }
  };

  const openComplete = () => {
    if (!opened) return;
    setCStartKm(opened.startOdoKm != null ? String(opened.startOdoKm) : '');
    setCEndKm('');
    setCEndedAt('');
    setCStartFile(null);
    setCEndFile(null);
    setCNote('');
    setCError('');
    setCBusy(false);
    setDialog('complete');
  };

  const resetManual = () => {
    setMDriver(''); setMVehicle(''); setMOut(''); setMBack('');
    setMStartKm(''); setMEndKm(''); setMStartFile(null); setMEndFile(null);
    setMNote(''); setMError(''); setMBusy(false);
  };

  /** Open the Manual dialog with a clean slate (a stale error or half-typed
   *  row from a previous visit must never greet the next entry). */
  const openManual = () => {
    resetManual();
    setDialog('manual');
  };

  const mStartKmNum = mStartKm.trim() === '' ? null : Number(mStartKm);
  const mEndKmNum = mEndKm.trim() === '' ? null : Number(mEndKm);
  const mKmOrderError =
    mStartKmNum != null && mEndKmNum != null && mEndKmNum < mStartKmNum
      ? 'Return km cannot be less than start km.'
      : '';
  const mClosed = mBack !== '' || mEndKmNum != null;
  const mTimeOrderError =
    mOut !== '' && mBack !== '' && new Date(mBack) < new Date(mOut)
      ? 'The back time cannot be before the out time.'
      : '';
  const mValid =
    mDriver !== '' && mVehicle !== '' && mOut !== '' &&
    mStartKmNum != null && Number.isFinite(mStartKmNum) && mStartKmNum >= 0 &&
    mNote.trim().length >= 2 && !mKmOrderError && !mTimeOrderError;

  /** §13 complete-missing-end dialog: start km only needed when the trip had none. */
  const cStartKmNum = cStartKm.trim() === '' ? null : Number(cStartKm);
  const cEndKmNum = cEndKm.trim() === '' ? null : Number(cEndKm);
  const cNeedStart = !!opened && opened.startOdoKm == null;
  const cValid =
    !!opened &&
    cEndKmNum != null && Number.isFinite(cEndKmNum) && cEndKmNum >= 0 &&
    (!cNeedStart || (cStartKmNum != null && Number.isFinite(cStartKmNum) && cStartKmNum >= 0)) &&
    cNote.trim().length >= 2;

  /**
   * Manual entry (backfill): a run the driver never started in the bot.
   * Multipart POST /cars/ferry/manual — kilo text, both times and the note
   * are required; the two photos are optional (a backfill may have only the
   * return picture, or none). On success the new trip joins the list on top.
   */
  const saveManual = async () => {
    if (!mDriver || !mVehicle || !mOut || mStartKm.trim() === '' || mNote.trim().length < 2) return;
    if (mKmOrderError) { setMError(mKmOrderError); return; }
    if (mTimeOrderError) { setMError(mTimeOrderError); return; }
    setMBusy(true);
    setMError('');
    try {
      const fd = new FormData();
      fd.append('driverId', mDriver);
      fd.append('vehicleId', mVehicle);
      fd.append('startedAt', new Date(mOut).toISOString());
      if (mBack) fd.append('endedAt', new Date(mBack).toISOString());
      fd.append('startOdoKm', String(mStartKmNum));
      if (mEndKmNum != null) fd.append('endOdoKm', String(mEndKmNum));
      fd.append('note', mNote.trim());
      if (mStartFile) fd.append('startFile', mStartFile);
      if (mEndFile) fd.append('endFile', mEndFile);
      const res = await fetch('/api/cars/ferry/manual', {
        method: 'POST',
        headers: { Authorization: `Bearer ${getToken() ?? ''}` },
        body: fd,
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        const msg = Array.isArray(body?.message) ? body.message.join(', ') : body?.message;
        throw new Error(msg || `Could not save the manual entry (${res.status})`);
      }
      const saved = (await res.json()) as FerryTrip;
      toast('Manual ferry entry added — the change is recorded in the audit trail');
      setDialog(null);
      resetManual();
      setRows((rs) => [saved, ...rs.filter((r) => r.id !== saved.id)]);
      setTotal((n) => n + 1);
    } catch (e) {
      setMError(e instanceof Error ? e.message : 'Could not save the manual entry');
    } finally {
      setMBusy(false);
    }
  };

  return (
    <div>
      <Card className="p-4 mb-3">
        <div className="flex flex-wrap items-end gap-2">
          <label className="text-xs text-gray-500">
            From
            <Input type="date" className="!w-40 mt-1" value={from} onChange={(e) => setFrom(e.target.value)} />
          </label>
          <label className="text-xs text-gray-500">
            To
            <Input type="date" className="!w-40 mt-1" value={to} onChange={(e) => setTo(e.target.value)} />
          </label>
          <div className="text-xs text-gray-500">
            <label htmlFor="ferry-driver-filter">Driver</label>
            {/* no filter = every driver; the placeholder says so while the box is empty */}
            <div className="w-48 mt-1">
              <SearchPicker
                id="ferry-driver-filter"
                items={drivers}
                value={driverId}
                onChange={setDriverId}
                keyOf={(d) => d.id}
                label={(d) => d.name}
                placeholder="All drivers — type to search"
                notFound="No driver matches."
              />
            </div>
          </div>
          <label className="text-xs text-gray-500">
            Car
            <Select className="!w-40 mt-1" value={vehicleId} onChange={(e) => setVehicleId(e.target.value)}>
              <option value="">All cars</option>
              {vehicles.map((v) => <option key={v.id} value={v.id}>{v.vehicleNo}</option>)}
            </Select>
          </label>
          <label className="text-xs text-gray-500">
            Status
            <Select className="!w-36 mt-1" value={autoOnly ? '' : status} onChange={(e) => { setAutoOnly(false); setStatus(e.target.value); }}>
              <option value="">Any status</option>
              <option value="OPEN">Open</option>
              <option value="CLOSED">Closed</option>
              <option value="CANCELLED">Cancelled</option>
            </Select>
          </label>
          <button
            type="button"
            onClick={() => { setAutoOnly((v) => !v); setStatus(''); }}
            aria-pressed={autoOnly}
            title="Trips cancelled by the daily cutoff with the end odometer/photo missing"
            className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-2 text-xs font-medium transition-colors ${autoOnly ? 'border-orange-300 bg-orange-50 text-orange-800' : 'border-gray-300 bg-white text-gray-600 hover:bg-gray-50'}`}
          >
            ⏱ Auto-released — missing end
          </button>
          <div className="flex gap-2 ml-auto">
            <Button onClick={openManual}>
              + Manual trip
            </Button>
            <Button
              variant="ghost"
              onClick={() => { setFrom(''); setTo(''); setDriverId(''); setVehicleId(''); setStatus(''); setAutoOnly(false); }}
            >
              Reset
            </Button>
            <Button
              variant="ghost"
              onClick={exportCsv}
              disabled={exporting}
              className="inline-flex items-center gap-1.5"
            >
              {exporting ? (
                'Exporting…'
              ) : (
                <>
                  <NavGlyph name="download" className="w-3.5 h-3.5 shrink-0" />
                  <span>CSV</span>
                </>
              )}
            </Button>
          </div>
        </div>
      </Card>

      {error && <div className="mb-3 text-sm text-red-600 bg-red-50 rounded-lg px-3 py-2">{error}</div>}

      <Table head={['Date', 'Driver', 'Car', 'Start km', 'End km', 'Distance', 'Status', 'Corrected / Manual']}>
        {rows.length === 0 && (
          <tr>
            <td colSpan={8}>
              <Empty label={loading ? 'Loading ferry trips…' : 'No ferry trips for these filters.'} />
            </td>
          </tr>
        )}
        {rows.map((t) => (
          <tr key={t.id} className="hover:bg-gray-50 cursor-pointer" onClick={() => setOpenId(t.id)}>
            <td className="px-4 py-2.5 whitespace-nowrap">
              {fmtDate(listStamp(t))}
              <div className="text-[10px] text-gray-400">
                {fmtTime(listStamp(t))}
                {runLabel.get(t.id) && <span className="ml-1 text-gray-500">· {runLabel.get(t.id)}</span>}
              </div>
            </td>
            <td className="px-4 py-2.5">{t.driver?.name ?? '—'}</td>
            <td className="px-4 py-2.5">
              <div className="font-medium">{t.vehicle?.vehicleNo ?? '—'}</div>
              {t.vehicle?.brandModel && <div className="text-[10px] text-gray-400">{t.vehicle.brandModel}</div>}
            </td>
            <td className="px-4 py-2.5 text-right tabular-nums">
              {t.startOdoKm != null ? (
                t.startOdoKm.toLocaleString()
              ) : t.startOdoPhoto ? (
                // the photo arrived but the number never did — saying "—" here
                // hid the only evidence the trip has (see the drawer)
                <span className="text-xs text-amber-700" title="Dashboard photo on file — the departure number is still missing">
                  📷 photo · number missing
                </span>
              ) : (
                '—'
              )}
            </td>
            <td className="px-4 py-2.5 text-right tabular-nums">
              {t.endOdoKm != null ? t.endOdoKm.toLocaleString() : '—'}
            </td>
            <td className="px-4 py-2.5 text-right tabular-nums">
              {t.distanceKm != null ? `${t.distanceKm} km` : (
                <span className="text-xs text-amber-700">
                  {t.status !== 'OPEN'
                    ? '—'
                    : t.startOdoKm == null
                      ? `start reading incomplete · ${waitingFor(t.startedAt)}`
                      : `waiting for the return reading · ${waitingFor(t.startedAt)}`}
                </span>
              )}
            </td>
            <td className="px-4 py-2.5 text-center">
              <Badge color={STATUS_COLOR[t.status]}>{t.status}</Badge>
            </td>
            <td className="px-4 py-2.5 text-center">
              {/* a cancellation also stamps correctedAt/correctionNote — the
                  row already says CANCELLED, so it must not read as a correction */}
              {isAutoReleased(t) ? (
                <Badge color="orange" title={`Auto-released ${fmtDateTime(t.autoReleasedAt as string)} — end odometer/photo missing`}>
                  ⏱ Auto-released — missing end
                </Badge>
              ) : isManual(t) && t.status !== 'CANCELLED' ? (
                <Badge color="teal" title={`${fmtDateTime(t.correctedAt)} — ${t.correctionNote ?? ''}`.trim()}>
                  ✏️ manual
                </Badge>
              ) : t.correctedAt && t.status !== 'CANCELLED' && (
                <Badge color="orange" title={`${fmtDateTime(t.correctedAt)} — ${t.correctionNote ?? ''}`.trim()}>
                  ⚠️ corrected
                </Badge>
              )}
            </td>
          </tr>
        ))}
      </Table>

      {rows.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-2 mt-2 text-xs text-gray-500">
          <span>
            Showing {rows.length.toLocaleString()} of {total.toLocaleString()} trip{total === 1 ? '' : 's'}
          </span>
          {rows.length < total && (
            <Button variant="ghost" disabled={loadingMore} onClick={() => loadPage(page + 1, true)}>
              {loadingMore ? 'Loading…' : 'Load older trips'}
            </Button>
          )}
        </div>
      )}

      {/* the confirmation sits above the drawer: hiding the drawer while it is
          open keeps one Escape from closing both, and the drawer comes back */}
      {opened && !dialog && (
        <Modal
          title={`Ferry trip · ${opened.vehicle?.vehicleNo ?? 'car'} · ${opened.driver?.name ?? 'driver'}`}
          onClose={() => { setOpenId(null); setDialog(null); }}
          wide
        >
          <div className="space-y-4">
            <div className="flex flex-wrap items-center gap-2 text-sm text-gray-600">
              <Badge color={STATUS_COLOR[opened.status]}>{opened.status}</Badge>
              {isAutoReleased(opened) && (
                <Badge color="orange">⏱ Auto-released — missing end</Badge>
              )}
              <span>{fmtDateTime(opened.startedAt)}</span>
              {opened.endedAt && <span>→ {fmtDateTime(opened.endedAt)}</span>}
              <span className="tabular-nums">
                {(opened.startOdoKm ?? '—').toLocaleString()} → {(opened.endOdoKm ?? '—').toLocaleString()} km
                {opened.distanceKm != null && ` (${opened.distanceKm} km)`}
              </span>
              {opened.status === 'OPEN' && opened.startOdoKm == null && (
                <span className="text-xs text-amber-700">
                  start reading incomplete{opened.startOdoPhoto ? ' — dashboard photo on file, number missing' : ' — photo + number missing'}
                  {' · '}
                  {waitingFor(opened.startedAt)}
                </span>
              )}
              {opened.status === 'OPEN' && opened.startOdoKm != null && (
                <span className="text-xs text-amber-700">waiting for the return reading · {waitingFor(opened.startedAt)}</span>
              )}
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <LegPhoto trip={opened} stage="START" />
              <LegPhoto trip={opened} stage="END" />
            </div>

            {((opened.rejectedHistory?.length ?? 0) > 0 || opened.rejectedOdoKm != null || opened.rejectedOdoPhoto) && (
              <div className="space-y-2">
                {(opened.rejectedHistory?.length ? opened.rejectedHistory : [
                  {
                    auditId: '',
                    stage: opened.rejectedOdoStage,
                    km: opened.rejectedOdoKm,
                    reason: opened.rejectedOdoReason,
                    photoName: opened.rejectedOdoPhoto ?? null,
                    at: opened.rejectedOdoAt ?? opened.startedAt,
                    by: opened.rejectedBy ?? null,
                    resolved: !!opened.rejectedOdoResolvedAt,
                  },
                ]).map((h, i) => {
                  const trip = opened;
                  const hist = trip.rejectedHistory?.length ? trip.rejectedHistory : null;
                  const entryResolved = hist ? h.resolved : !!trip.rejectedOdoResolvedAt;
                  const stageLabel = h.stage === 'START' ? 'departure' : 'return';
                  const reasonText = h.reason ?? '';
                  const samePhoto = /same photo as the other reading/i.test(reasonText);
                  const oldRefused = /old refused photo/i.test(reasonText);
                  const photoWhy = samePhoto ? 'same photo as the other reading' : oldRefused ? 'old refused photo' : null;
                  const kmText = h.km != null ? `${h.km.toLocaleString()} km` : null;
                  const rejectionDetail = photoWhy
                    ? kmText && h.stage === 'END'
                      ? `kilo ${kmText} ${entryResolved ? 'was recorded on the number (no return photo on file)' : 'not recorded'}`
                      : kmText
                        ? `kilo ${kmText} ${entryResolved ? 'was recorded later with a new photo' : 'not recorded'}`
                        : entryResolved
                          ? 'a new photo was recorded later'
                          : 'not recorded'
                    : kmText
                      ? `kilo ${kmText} ${entryResolved ? 'recorded later' : 'not recorded'}`
                      : entryResolved
                        ? 'a valid reading was recorded later'
                        : 'not recorded';
                  return (
              <div
                key={h.auditId || `${h.at}-${h.stage ?? ''}-${h.km ?? ''}-${i}`}
                className={`rounded-lg border px-3 py-2 text-sm ${
                  entryResolved
                    ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                    : 'border-rose-200 bg-rose-50 text-rose-800'
                }`}
              >
                <div className="flex flex-wrap items-center gap-2">
                  <NavGlyph name="alert" className="h-4 w-4 shrink-0" />
                  <span className="font-medium">
                    {photoWhy
                      ? <>Driver's {stageLabel} photo was rejected ({photoWhy}) — {rejectionDetail}</>
                      : <>Driver's {stageLabel} {(kmText && 'kilo') || 'photo'} was rejected — {rejectionDetail}</>}
                  </span>
                  <Badge color={entryResolved ? 'green' : 'red'}>
                    {entryResolved ? 'resolved' : 'rejected'}
                  </Badge>
                </div>
                {h.reason && <div className="mt-1 text-xs">{h.reason}</div>}
                {hist && h.photoName && h.auditId ? (
                  <RejectedHistoryPhoto tripId={trip.id} auditId={h.auditId} name={h.photoName} />
                ) : trip.rejectedOdoPhoto && !hist ? (
                  <div className="mt-2 max-w-[220px]">
                    <LegPhoto trip={trip} stage="REJECTED" />
                  </div>
                ) : null}
                <div className="mt-1 text-xs opacity-80">
                  {h.by
                    ? `Rejected by ${h.by === 'driver-telegram' ? (trip.driver?.name?.trim() ? `${trip.driver.name.trim()} (Telegram)` : 'the driver (Telegram)') : h.by} · ${fmtDateTime(h.at)}`
                    : fmtDateTime(h.at)}
                  {entryResolved && !hist && trip.rejectedOdoResolvedAt && ` · recorded later ${fmtDateTime(trip.rejectedOdoResolvedAt)}`}
                </div>
                {h.belowLastReturn && h.lastReturnKm != null && (
                  <div className="mt-1 text-xs">
                    Last return: <b>{h.lastReturnKm.toLocaleString()} km</b>
                    {h.lastReturnDate ? ` on ${h.lastReturnDate}` : ''}
                    {h.lastReturnSource === 'ferry' && h.lastReturnRefId ? (
                      <>
                        {' · '}
                        <a className="underline" href={`/fleet?tab=ferry&openTrip=${h.lastReturnRefId}`}>Open earlier ferry trip</a>
                      </>
                    ) : h.lastReturnSource === 'assignment' && h.lastReturnRefId ? (
                      <span> · earlier car trip (correct it from Car Requests)</span>
                    ) : null}
                  </div>
                )}
                {!entryResolved && h.stage === 'START' && h.belowLastReturn && trip.status === 'OPEN' && (
                  <div className="mt-2">
                    <Button variant="ghost" onClick={() => setDialog('override')}>
                      Approve this reading (override)
                    </Button>
                  </div>
                )}
              </div>
                  );
                })}
              </div>
            )}
            {isManual(opened) && (
              <div className="text-xs text-teal-800 bg-teal-50 border border-teal-200 rounded-lg px-3 py-2">
                ✏️ Manual entry {fmtDateTime(opened.correctedAt)}
                {' — '}
                {opened.correctionNote}
              </div>
            )}
            {opened.correctedAt && !isManual(opened) && (
              <div className="text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">
                {isAutoReleased(opened) ? '⏱ Auto-released' : opened.status === 'CANCELLED' ? '✖️ Cancelled' : '⚠️ Corrected'} {fmtDateTime(opened.correctedAt)}
                {' — '}
                {opened.correctionNote}
                {isAutoReleased(opened) && ' — end odometer and return photo are missing. Use Complete missing end to save the return reading; the car and driver are already released.'}
              </div>
            )}
            {opened.note && <div className="text-sm text-gray-600">Note: {opened.note}</div>}

            {!correctable && (
              <div className="text-xs text-gray-500">
                {isAutoReleased(opened)
                  ? `Older than ${CORRECTION_DAYS} days — this auto-released trip can no longer be completed (D5).`
                  : `Older than ${CORRECTION_DAYS} days — this trip can no longer be corrected or cancelled (D5).`}
              </div>
            )}

            <div className="flex flex-wrap justify-end gap-2 pt-1">
              {/* a cancelled trip cannot be corrected (the API refuses it), and
                  neither can a trip past D5's 30 days — offer neither button */}
              {opened.status !== 'CANCELLED' && correctable && (
                <>
                  <Button
                    variant="ghost"
                    onClick={() => { setNewCar(opened.vehicle?.id ?? ''); setDialog('car'); }}
                  >
                    Edit car
                  </Button>
                  <Button
                    variant="ghost"
                    onClick={() => { setKmDraft({ start: opened.startOdoKm, end: opened.endOdoKm }); setDialog('km'); }}
                  >
                    Edit km
                  </Button>
                  <Button
                    variant="ghost"
                    title={opened.status === 'CLOSED' && opened.endOdoKm != null && !opened.endOdoPhoto ? 'Trip closed on the typed number — add the return photo found later' : 'Replace/start photo from a follow-up dashboard picture'}
                    onClick={() => {
                      setPhotoStage(opened.status === 'CLOSED' && opened.endOdoKm != null && !opened.endOdoPhoto ? 'END' : opened.startOdoPhoto ? 'END' : 'START');
                      setPhotoFile(null);
                      setPhotoNote('');
                      setPhotoError('');
                      setDialog('photo');
                    }}
                  >
                    Add photo
                  </Button>
                </>
              )}
              {opened.status === 'OPEN' && (
                <Button variant="ghost" onClick={() => setDialog('end')}>End trip</Button>
              )}
              {isAutoReleased(opened) && correctable && (
                <Button onClick={openComplete}>Complete missing end</Button>
              )}
              {opened.status !== 'CANCELLED' && correctable && (
                <Button variant="danger" onClick={() => setDialog('cancel')}>Cancel trip</Button>
              )}
            </div>
          </div>
        </Modal>
      )}

      {dialog === 'car' && opened && (
        <ConfirmDialog
          title="Edit the car of this trip"
          description="The trip moves to the chosen car and both cars’ mileage is re-derived. This correction is recorded (audit log) and the driver is told."
          confirmLabel="Save correction"
          confirmDisabled={!newCar || newCar === (opened.vehicle?.id ?? '')}
          withNote
          noteRequired
          notePlaceholder="Why the car is wrong (required — goes into the audit trail)"
          onConfirm={saveCar}
          onClose={() => setDialog(null)}
        >
          <Select value={newCar} onChange={(e) => setNewCar(e.target.value)}>
            <option value="">— choose a car —</option>
            {vehicles.map((v) => <option key={v.id} value={v.id}>{v.vehicleNo}</option>)}
          </Select>
        </ConfirmDialog>
      )}

      {dialog === 'km' && opened && (
        <ConfirmDialog
          title="Edit the kilometres of this trip"
          description="A reading may only move forward within its trip; the car’s odometer is re-derived from the remaining readings. This correction is recorded (audit log) and the driver is told."
          confirmLabel="Save correction"
          confirmDisabled={kmDraft.start === opened.startOdoKm && kmDraft.end === opened.endOdoKm}
          withNote
          noteRequired
          notePlaceholder="Why the kilometre is wrong (required — goes into the audit trail)"
          onConfirm={saveKm}
          onClose={() => setDialog(null)}
        >
          <div className="grid grid-cols-2 gap-3">
            <label className="text-xs text-gray-500">
              Start km
              <NumberField
                integer
                min={0}
                className="mt-1"
                value={kmDraft.start}
                onChange={(n) => setKmDraft((k) => ({ ...k, start: n }))}
              />
            </label>
            <label className="text-xs text-gray-500">
              Return km
              <NumberField
                integer
                min={0}
                className="mt-1"
                value={kmDraft.end}
                onChange={(n) => setKmDraft((k) => ({ ...k, end: n }))}
                disabled={opened.status === 'OPEN' && opened.endOdoKm == null}
                title={opened.status === 'OPEN' && opened.endOdoKm == null ? 'The return leg has not arrived yet' : undefined}
              />
            </label>
          </div>
          {opened.status === 'OPEN' && opened.endOdoKm == null && (
            <p className="text-[11px] text-gray-400">The return leg has not arrived yet — only the start km can be corrected.</p>
          )}
          {opened.status === 'CLOSED' && opened.endOdoKm == null && (
            <p className="text-[11px] text-gray-400">This trip was closed without a return reading — enter the return km here.</p>
          )}
        </ConfirmDialog>
      )}

      {dialog === 'override' && opened && (
        <ConfirmDialog
          title="Approve the refused departure reading?"
          description={`Accept ${opened.rejectedOdoKm != null ? opened.rejectedOdoKm.toLocaleString() + ' km' : 'the refused reading'} even though it is below the last recorded return. A note is required; the override is audited and the driver is told. Use this when the earlier return was the mistake and the driver's reading is right.`}
          confirmLabel="Approve reading"
          withNote
          noteRequired
          notePlaceholder="Why this reading is accepted (required — goes into the audit trail)"
          onConfirm={saveOverrideStart}
          onClose={() => setDialog(null)}
        />
      )}

      {dialog === 'photo' && opened && (
        <Modal title="Add a follow-up odometer photo" onClose={() => setDialog(null)}>
          <div className="space-y-3">
            <p className="text-sm text-gray-600">
              {photoStage === 'END'
                ? 'This photo becomes the return dashboard photo. Use it when the trip closed on the typed number and the correct picture arrived later.'
                : 'This photo becomes the departure dashboard photo.'}
            </p>
            <label className="text-xs text-gray-500 block">
              Leg
              <Select className="mt-1 w-full" value={photoStage} onChange={(e) => setPhotoStage(e.target.value as 'START' | 'END')}>
                <option value="END">Return (End)</option>
                <option value="START">Departure (Start)</option>
              </Select>
            </label>
            <label className="text-xs text-gray-500 block">
              Dashboard photo
              <input
                type="file"
                accept="image/*"
                className="mt-1 block w-full text-sm"
                onChange={(e) => setPhotoFile(e.target.files?.[0] ?? null)}
              />
            </label>
            <label className="text-xs text-gray-500 block">
              Why this photo is being added (required — goes into the audit trail)
              <Input className="mt-1" value={photoNote} onChange={(e) => setPhotoNote(e.target.value)} placeholder="Driver re-sent the return dashboard" />
            </label>
            {photoError && <p className="text-sm text-red-600">{photoError}</p>}
            <div className="flex justify-end gap-2 pt-1">
              <Button variant="ghost" onClick={() => setDialog(null)} disabled={photoBusy}>Cancel</Button>
              <Button onClick={savePhoto} disabled={photoBusy || !photoFile || photoNote.trim().length < 2}>
                {photoBusy ? 'Saving…' : 'Save photo'}
              </Button>
            </div>
          </div>
        </Modal>
      )}

      {dialog === 'manual' && (
        <Modal
          title="Manual ferry entry (backfill)"
          onClose={() => setDialog(null)}
          wide
          error={mError || null}
          footer={
            <div className="flex items-center justify-between gap-3">
              <span className="text-xs text-gray-500">
                {mClosed
                  ? 'This entry will be saved as a closed trip.'
                  : 'No back time and no return km — this entry will be saved as a trip still out (OPEN).'}
              </span>
              <div className="flex gap-2 shrink-0">
                <Button variant="ghost" onClick={() => setDialog(null)} disabled={mBusy}>Cancel</Button>
                <Button onClick={saveManual} disabled={mBusy || !mValid}>
                  {mBusy ? 'Saving…' : 'Save manual entry'}
                </Button>
              </div>
            </div>
          }
        >
          <div className="space-y-5">
            <p className="text-sm text-gray-600">
              Record a ferry run that never happened in the bot — for example the driver used /ferry on another
              car. The entry is marked <b>Manual</b> in the table and in the audit trail, with your note.
            </p>

            <section>
              <h3 className="text-xs font-semibold uppercase tracking-wide text-gray-400">Driver and car</h3>
              <div className="grid sm:grid-cols-2 gap-3 mt-2">
                <label className="text-xs text-gray-500 block">
                  Driver *
                  <SearchPicker
                    items={drivers}
                    value={mDriver}
                    onChange={setMDriver}
                    keyOf={(d) => d.id}
                    label={(d) => d.name}
                    placeholder="Pick the driver"
                    notFound="No driver matches."
                  />
                </label>
                <label className="text-xs text-gray-500 block">
                  Car *
                  <Select className="mt-1 w-full" value={mVehicle} onChange={(e) => setMVehicle(e.target.value)}>
                    <option value="">Pick the car</option>
                    {vehicles.map((v) => <option key={v.id} value={v.id}>{v.vehicleNo}</option>)}
                  </Select>
                </label>
              </div>
            </section>

            <section>
              <h3 className="text-xs font-semibold uppercase tracking-wide text-gray-400">Date and kilometres</h3>
              <div className="grid sm:grid-cols-2 gap-3 mt-2">
                <label className="text-xs text-gray-500 block">
                  Date and time out *
                  <Input type="datetime-local" className="mt-1 w-full" value={mOut} onChange={(e) => setMOut(e.target.value)} />
                </label>
                <label className="text-xs text-gray-500 block">
                  Date and time back
                  <Input type="datetime-local" className="mt-1 w-full" value={mBack} onChange={(e) => setMBack(e.target.value)} />
                </label>
                <label className="text-xs text-gray-500 block">
                  Start km (text) *
                  <Input type="number" min="0" inputMode="numeric" className="mt-1 w-full" value={mStartKm} onChange={(e) => setMStartKm(e.target.value)} placeholder="e.g. 180242" />
                </label>
                <label className="text-xs text-gray-500 block">
                  End km (text)
                  <Input type="number" min="0" inputMode="numeric" className="mt-1 w-full" value={mEndKm} onChange={(e) => setMEndKm(e.target.value)} placeholder="Leave blank if still out" describe="Typed numbers are the evidence. Leave blank while the car is still out." />
                </label>
              </div>
              {mKmOrderError && <p className="mt-2 text-sm text-red-600">{mKmOrderError}</p>}
              {mTimeOrderError && <p className="mt-2 text-sm text-red-600">{mTimeOrderError}</p>}
              {mStartKmNum != null && mEndKmNum != null && !mKmOrderError && (
                <p className="mt-2 text-xs text-gray-500">Distance: {(mEndKmNum - mStartKmNum).toLocaleString()} km</p>
              )}
            </section>

            <section>
              <h3 className="text-xs font-semibold uppercase tracking-wide text-gray-400">Dashboard photos <span className="normal-case font-normal">(optional)</span></h3>
              <div className="grid sm:grid-cols-2 gap-3 mt-2">
                <label className="block rounded-lg border border-dashed border-gray-300 bg-gray-50 px-3 py-3 text-xs text-gray-500 hover:border-gray-400 cursor-pointer">
                  <span className="font-medium text-gray-700">Start dashboard photo</span>
                  <input type="file" accept="image/*" className="mt-2 block w-full text-sm" onChange={(e) => setMStartFile(e.target.files?.[0] ?? null)} />
                  <span className="mt-1 block truncate">
                    {mStartFile ? mStartFile.name : 'No photo chosen — optional'}
                  </span>
                </label>
                <label className="block rounded-lg border border-dashed border-gray-300 bg-gray-50 px-3 py-3 text-xs text-gray-500 hover:border-gray-400 cursor-pointer">
                  <span className="font-medium text-gray-700">Return dashboard photo</span>
                  <input type="file" accept="image/*" className="mt-2 block w-full text-sm" onChange={(e) => setMEndFile(e.target.files?.[0] ?? null)} />
                  <span className="mt-1 block truncate">
                    {mEndFile ? mEndFile.name : 'No photo chosen — optional'}
                  </span>
                </label>
              </div>
              {mStartFile && mEndFile && mStartFile.name === mEndFile.name && mStartFile.size === mEndFile.size && (
                <p className="mt-2 text-xs text-amber-700">
                  Both photos have the same name and size. If it is the same picture twice, the save will be refused.
                </p>
              )}
            </section>

            <section>
              <h3 className="text-xs font-semibold uppercase tracking-wide text-gray-400">Reason</h3>
              <div className="mt-2">
                <Textarea
                  rows={3}
                  value={mNote}
                  onChange={(e) => setMNote(e.target.value)}
                  placeholder="Why this entry is being added by hand (required — goes into the audit trail). e.g. Driver used /ferry on another car this morning; this run was never started."
                />
              </div>
            </section>
          </div>
        </Modal>
      )}

      {dialog === 'end' && opened && (
        <ConfirmDialog
          title="End this ferry trip"
          description="Closes an open trip the driver never finished. No odometer reading is invented: the start and return kilometres stay exactly as captured (the distance stays blank without a return leg). The note is required, recorded in the audit trail, and the driver is told in Telegram."
          confirmLabel="End the trip"
          withNote
          noteRequired
          notePlaceholder="Why Administration is ending it (required — goes into the audit trail)"
          onConfirm={endTrip}
          onClose={() => setDialog(null)}
        />
      )}

      {dialog === 'complete' && opened && (
        <Modal
          title="Complete missing end"
          onClose={() => setDialog(null)}
          wide
          error={cError || null}
          footer={
            <div className="flex items-center justify-between gap-3">
              <span className="text-xs text-gray-500">
                Saving closes this trip as CLOSED and re-derives the car's mileage. The car and driver are not changed.
              </span>
              <div className="flex gap-2 shrink-0">
                <Button variant="ghost" onClick={() => setDialog(null)} disabled={cBusy}>Cancel</Button>
                <Button onClick={saveComplete} disabled={cBusy || !cValid}>
                  {cBusy ? 'Saving…' : 'Complete the trip'}
                </Button>
              </div>
            </div>
          }
        >
          <div className="space-y-4">
            <p className="text-sm text-gray-600">
              ⏱ This trip was auto-released by the daily cutoff without an end reading.
              {' '}Fill in the missing return odometer and time. The auto-release note and both photos are kept.
            </p>
            <div className="grid sm:grid-cols-2 gap-3">
              <label className="text-xs text-gray-500 block">
                Start km {opened.startOdoKm == null ? '*' : ''}
                {opened.startOdoKm != null ? (
                  <Input className="mt-1 w-full" value={opened.startOdoKm.toLocaleString()} readOnly disabled />
                ) : (
                  <Input
                    type="number"
                    min="0"
                    inputMode="numeric"
                    className="mt-1 w-full"
                    value={cStartKm}
                    onChange={(e) => setCStartKm(e.target.value)}
                    placeholder="e.g. 180242"
                  />
                )}
              </label>
              <label className="text-xs text-gray-500 block">
                Return km *
                <Input
                  type="number"
                  min="0"
                  inputMode="numeric"
                  className="mt-1 w-full"
                  value={cEndKm}
                  onChange={(e) => setCEndKm(e.target.value)}
                  placeholder="e.g. 180310"
                />
              </label>
            </div>
            <label className="text-xs text-gray-500 block">
              Return date/time
              <Input
                type="datetime-local"
                className="mt-1 w-full sm:w-72"
                value={cEndedAt}
                onChange={(e) => setCEndedAt(e.target.value)}
              />
              <span className="mt-1 block text-[11px] text-gray-400">Leave empty to save the current time. The time is converted to UTC before saving.</span>
            </label>
            <div className="grid sm:grid-cols-2 gap-3">
              <div className="rounded-lg border border-dashed border-gray-300 bg-gray-50 px-3 py-3 text-xs text-gray-500">
                <div className="font-medium text-gray-700">Start dashboard photo</div>
                {opened.startOdoPhoto ? (
                  <p className="mt-1">A start photo is already on file — it is kept.</p>
                ) : (
                  <label className="mt-2 block cursor-pointer">
                    <input type="file" accept="image/*" className="block w-full text-sm" onChange={(e) => setCStartFile(e.target.files?.[0] ?? null)} />
                    <span className="mt-1 block truncate">{cStartFile ? cStartFile.name : 'Optional — no start photo'}</span>
                  </label>
                )}
              </div>
              <div className="rounded-lg border border-dashed border-gray-300 bg-gray-50 px-3 py-3 text-xs text-gray-500">
                <div className="font-medium text-gray-700">Return dashboard photo</div>
                {opened.endOdoPhoto ? (
                  <p className="mt-1">A return photo is already on file — it is kept.</p>
                ) : (
                  <label className="mt-2 block cursor-pointer">
                    <input type="file" accept="image/*" className="block w-full text-sm" onChange={(e) => setCEndFile(e.target.files?.[0] ?? null)} />
                    <span className="mt-1 block truncate">{cEndFile ? cEndFile.name : 'Optional — no return photo'}</span>
                  </label>
                )}
              </div>
            </div>
            {cStartFile && cEndFile && cStartFile.name === cEndFile.name && cStartFile.size === cEndFile.size && (
              <p className="text-xs text-amber-700">Both photos have the same name and size. If it is the same picture twice, the save will be refused.</p>
            )}
            <label className="text-xs text-gray-500 block">
              Note *
              <Textarea
                className="mt-1"
                rows={3}
                value={cNote}
                onChange={(e) => setCNote(e.target.value)}
                placeholder="Where the reading came from (required — goes into the audit trail and the driver message)"
              />
            </label>
          </div>
        </Modal>
      )}

      {dialog === 'cancel' && opened && (
        <ConfirmDialog
          title="Cancel this ferry trip"
          description="A mis-started or duplicated trip is cancelled, never deleted: the row stays, the car and driver are freed, and the reason is recorded — the driver is told in Telegram."
          confirmLabel="Cancel the trip"
          variant="danger"
          withNote
          noteRequired
          notePlaceholder="Why the trip is cancelled (required — goes into the audit trail)"
          onConfirm={cancelTrip}
          onClose={() => setDialog(null)}
        />
      )}
    </div>
  );
}
