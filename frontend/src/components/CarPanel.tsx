import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { ApiError, api, getToken, getUser, hasPermission, hasRole } from '../api';
import { ConfirmDialog } from './ConfirmDialog';
import { Disclosure } from './Disclosure';
import { CloseTripModal } from './CloseTripModal';
import { ClearPendingReadyButton, OdometerBox } from './OdometerBox';
import { Badge, Button, Card, Empty, Input, SearchPicker, Select } from './ui';
import { toast } from './Toast';
import { useLiveReload } from '../hooks/useLiveReload';
import { ZoomableImage } from './ZoomableImage';
import { useLatestRequest } from '../util/latestRequest';
import { fmtDate, fmtDateTime, fmtTime } from '../util/yangonTime';

interface SeatLoad {
  capacity: number;
  requestPassengers: number;
  groupPassengers: number;
  totalPassengers: number;
  overBy: number;
  warning: string | null;
}

interface ReassignImpact {
  sharedWith: { requestId: string; docNumber: string | null }[];
  affectedTrips: {
    requestId: string;
    docNumber: string | null;
    driverName: string | null;
    vehicleNo: string | null;
    startDate: string;
    endDate: string;
    affects: string[];
  }[];
  driverConflict?: { docNumber: string | null; startDate: string; endDate: string } | null;
  seatCapacity?: SeatLoad | null;
}

interface CarRequest {
  id: string;
  destination: string;
  purpose?: string;
  /** the base request document — Purpose/Details shown on the details card */
  request?: { title?: string; description?: string } | null;
  startDate: string;
  endDate: string;
  timeSlot: string;
  pickupLocation?: string;
  specialRequest?: string | null;
  passengers: number;
  /** false = self-drive: a car only, no company driver (older requests omit it) */
  driverRequired?: boolean;
  status: string;
  vehicleTypeRequired?: string;
  managerAckAt?: string | null;
  managerAckBy?: { fullName: string } | null;
  /** server verdict: this viewer may record the FYI ack (org-tree manager or cars.manager-ack) */
  canManagerAck?: boolean;
  /** server verdict: an accidental Override Back can still be undone (open, no endOdo) */
  canUndoBackAtOffice?: boolean;
  /** server verdict: the latest reassign can still be undone (reason shown when blocked) */
  canUndoChange?: {
    allowed: boolean;
    reason?: string;
    oldVehicleNo?: string | null;
    oldDriverName?: string | null;
    newVehicleNo?: string | null;
    newDriverName?: string | null;
    changeType?: 'REASSIGN' | 'DRIVER_TAKEOVER' | 'DRIVER_HANDOVER' | 'VEHICLE_DRIVER_CHANGE';
  };
  /** driver-reported requester no-show history; active = open for Web UI actions */
  requesterNoShow?: { flaggedAt: string; waitExtendedAt?: string | null; active: boolean } | null;
  vehicle?: { id: string; vehicleNo: string; brandModel: string } | null;
  driver?: { id: string; name: string } | null;
  sharedTripId?: string | null;
  /** Administration's own edits (Back at Office / Ready overrides, kilo entries):
   *  who did it and when — the desk's changes stay visible on the trip itself */
  tripLog?: {
    action: string;
    by: string;
    at: string;
    km: number | null;
    /** the number this stage held before a correction, so the change is visible */
    previousKm: number | null;
    stage: 'READY' | 'BACK' | null;
    /** a later reading replaced this one — shown dimmed and marked "corrected" */
    superseded?: boolean;
    /** a rejected driver reading: why it was refused (the ⚠️ he saw in Telegram) */
    reason?: string;
    /** that rejection's audit row id + kept photo name (served via REJECTED_<auditId>) */
    auditId?: string | null;
    photoName?: string | null;
    /** the rejected reading recorded successfully later — the driver re-sent after the fix */
    resolved?: boolean;
    /** the delay the desk recorded: promised return + the plan it beat */
    eta?: string | null;
    plannedEnd?: string | null;
    /** the fields an Administration edit changed, old → new */
    changes?: { field: string; from: string; to: string }[];
  }[];
  sharedRiders?: { requestId: string; docNumber: string; requester: string }[];
  /** the car the shared group rode, when this member's own vehicle link was cleared
   *  (the group's driver taps count for this member too — same car, same driver) */
  sharedRide?: {
    docNumber: string;
    vehicleNo: string | null;
    brandModel: string | null;
    driverName: string | null;
    notedAt?: string | null;
    arrivedAt?: string | null;
    departedAt?: string | null;
    backAtOfficeAt?: string | null;
  } | null;
  assignment?: {
    id: string;
    assignedAt: string;
    /** optional Trip Instructions Administration entered for the driver */
    tripInstruction?: string | null;
    /** set = the assignment was handed back (release / janitor auto-release) */
    releasedAt?: string | null;
    driverNotedAt?: string | null;
    driverArrivedAt?: string | null;
    /** Phase 3A: driver tapped Depart — the car actually left */
    departedAt?: string | null;
    driverBackAtOfficeAt?: string | null;
    /** Phase 5: breakdown reported — waiting for a replacement car */
    issueReportedAt?: string | null;
    issueReason?: string | null;
    issueLocation?: string | null;
    /** requester asked the driver to wait N minutes — kept on the row after the
     *  trip closes, so the panel can still show what was waited */
    requesterDelayUntil?: string | null;
    requesterDelayMinutes?: number | null;
    /** first tap that started the wait — a stacked repeat tap must not move it */
    requesterDelayAskedAt?: string | null;
    /** the driver's "✅ Requester ရောက်ပြီ" stamp — the only record of the
     *  requester actually turning up (offered only while a wait was asked for) */
    requesterArrivedAt?: string | null;
    estimatedReturnAt?: string | null;
    /** car kilo at the "Ready" tap (departure) — with its dashboard photo */
    startOdoKm?: number | null;
    startOdoAt?: string | null;
    startOdoPhoto?: string | null;
    /** car kilo at "Back at office" (return) — usage = endOdoKm - startOdoKm */
    endOdoKm?: number | null;
    endOdoAt?: string | null;
    endOdoPhoto?: string | null;
    /** driver's sent-but-not-saved dashboard photo (rejected number) — OdometerBox shows it */
    pendingOdoStage?: string | null;
    pendingOdoPhoto?: string | null;
    pendingOdoKm?: number | null;
    /** set on a released booking: who was sent, even after the links were cleared */
    vehicle?: { vehicleNo?: string; brandModel?: string | null } | null;
    driver?: { name?: string } | null;
    trip?: { id: string; status: string; startMileage?: number; endMileage?: number } | null;
    /** the current/new leg — old RETURNING legs have a different id */
    activeLegId?: string | null;
  } | null;
  /** §23 Phase B — leg history (old returning vehicle/driver block) */
  legs?: CarTripLeg[];
  /** W7 — server-computed overdue-return verdict (same rule as Fleet) */
  overdueReturn?: boolean;
  /** W7 — server-computed effective return end (planned end, ETA, requester delay, shared group) */
  effectiveReturnAt?: string | null;
}

interface CarTripLeg {
  id: string;
  status: string;
  driverNotedAt?: string | null;
  driverArrivedAt?: string | null;
  departedAt?: string | null;
  driverBackAtOfficeAt?: string | null;
  startOdoKm?: number | null;
  endOdoKm?: number | null;
  endOdoPhoto?: string | null;
  vehicle?: { vehicleNo?: string; brandModel?: string | null } | null;
  driver?: { name?: string } | null;
}

interface Vehicle {
  id: string;
  vehicleNo: string;
  brandModel: string;
  status: string;
  /** used by the assign-time type / capacity warning */
  vehicleType?: string;
  capacity?: number;
  /** departure recorded, no return yet — the server holds the car IN_USE */
  overdueReturn?: boolean;
  /** W7 — server-computed effective return end (planned end, ETA, requester delay, shared group) */
  effectiveReturnAt?: string | null;
}
interface Driver {
  id: string;
  name: string;
  status: string;
  absences?: { startsAt: string; endsAt: string; reason?: string | null }[];
}
/** §21 live-share picker: an IN_PROGRESS trip whose car+driver this request can join. */
interface ShareCandidate {
  requestId: string;
  docNumber: string;
  destination: string;
  vehicleId: string;
  vehicleNo?: string | null;
  driverId: string;
  driverName?: string | null;
  stage: 'ASSIGNED' | 'NOTED' | 'READY' | 'DEPARTED';
  warning?: string | null;
}
const LIVE_STAGE_LABEL: Record<ShareCandidate['stage'], string> = {
  ASSIGNED: 'assigned',
  NOTED: 'noted',
  READY: 'ready',
  DEPARTED: 'on the road',
};

/** Driver ids on an overlapping IN_PROGRESS trip (server truth, not just status label).
 *  Rules of Hooks: call this ONCE, unconditionally, from the component top level —
 *  pass enabled=false to skip the fetch instead of conditionally mounting the hook. */
function useBusyDrivers(tripStart: Date, tripEnd: Date, enabled: boolean): string[] {
  const [busy, setBusy] = useState<string[]>([]);
  const busyLatest = useLatestRequest();
  useEffect(() => {
    if (!enabled || !(tripStart instanceof Date) || Number.isNaN(tripStart.getTime())) return;
    const still = busyLatest.begin();
    api<string[]>(`/fleet/drivers/busy?start=${tripStart.toISOString()}&end=${tripEnd.toISOString()}`)
      .then((rows) => { if (still()) setBusy(rows); })
      .catch(() => { if (still()) setBusy([]); });
    return () => { busyLatest.cancel(); };
  }, [enabled, tripStart.toISOString(), tripEnd.toISOString(), busyLatest]);
  return busy;
}
interface Expense {
  id: string;
  type: string;
  amount: string;
  /** FUEL only — the receipt's litres (price per litre is amount ÷ litres) */
  litres?: string | null;
  description?: string;
  expenseDate: string;
}

/**
 * Expenses body for RequestDetail's Expenses tab — the list + total + add
 * form drawn inside the tab card. RequestDetail owns the fetch and the
 * submit; this component only draws what it is handed.
 */
export function ExpenseList({
  expenses,
  expenseForm,
  setExpenseForm,
  canAdd,
  onAdd,
  hasTrip,
}: {
  expenses: Expense[];
  expenseForm: { type: string; amount: string; litres: string; description: string };
  setExpenseForm: (f: { type: string; amount: string; litres: string; description: string }) => void;
  canAdd: boolean;
  onAdd: () => void;
  /** expenses hang off the trip record — without one the form always fails */
  hasTrip: boolean;
}) {
  if (!hasTrip) {
    return <p className="text-sm text-gray-400">Expenses appear here once the trip has started.</p>;
  }
  return (
    <>
      {expenses.length > 0 && (
        <div className="mb-3 flex items-baseline gap-2 text-sm">
          <span className="text-gray-400">Total</span>
          <span className="font-semibold text-gray-800">{expenses.reduce((s, x) => s + Number(x.amount || 0), 0).toLocaleString()} MMK</span>
          <span className="text-gray-400">· {expenses.length} entr{expenses.length === 1 ? 'y' : 'ies'}</span>
        </div>
      )}
      {expenses.length === 0 && <div className="text-xs text-gray-400 mb-2">No expenses recorded.</div>}
      <p className="text-xs text-gray-400 mb-2">
        Fuel for this trip is best recorded on Spend Entry or the Fleet Fuel shortcut — record each fill in one place only.
      </p>
      {expenses.length > 0 && (
        <ul className="mb-3 space-y-1 text-sm">
          {expenses.map((x) => (
            <li key={x.id} className="flex justify-between">
              <span>
                {x.type}{x.description ? ` — ${x.description}` : ''}
                {x.litres && Number(x.litres) > 0 && (
                  <span className="text-gray-400">
                    {' '}· {Number(x.litres).toLocaleString()} L · {(Number(x.amount) / Number(x.litres)).toLocaleString(undefined, { maximumFractionDigits: 0 })} MMK/L
                  </span>
                )}
              </span>
              <span className="font-medium">{Number(x.amount) || 0} MMK</span>
            </li>
          ))}
        </ul>
      )}
      {canAdd && (
        <div className="flex flex-wrap gap-2 items-center">
          <Select className="!w-32" value={expenseForm.type} onChange={(e) => setExpenseForm({ ...expenseForm, type: e.target.value })}>
            <option value="FUEL">Fuel</option>
            <option value="TOLL">Toll</option>
            <option value="PARKING">Parking</option>
            <option value="REPAIR">Repair</option>
            <option value="OTHER">Other</option>
          </Select>
          <Input className="!w-36" type="number" min={0} placeholder="Amount" value={expenseForm.amount} onChange={(e) => setExpenseForm({ ...expenseForm, amount: e.target.value })} />
          {expenseForm.type === 'FUEL' && (
            <Input
              className="!w-28"
              type="number"
              min={0}
              step="0.01"
              placeholder="Litres"
              title="Litres on the receipt — the price per litre is worked out from the amount"
              value={expenseForm.litres}
              onChange={(e) => setExpenseForm({ ...expenseForm, litres: e.target.value })}
            />
          )}
          <Input className="!w-52" placeholder="Description (optional)" value={expenseForm.description} onChange={(e) => setExpenseForm({ ...expenseForm, description: e.target.value })} />
          <Button
            variant="ghost"
            disabled={!expenseForm.amount}
            onClick={onAdd}
          >
            Add Expense
          </Button>
        </div>
      )}
    </>
  );
}

/** One boxed fact of the request: tiny label, value under it. */
function DetailField({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="rounded-lg border border-gray-100 bg-gray-50/50 px-2.5 py-1.5">
      <div className="text-gray-400 text-[11px] uppercase tracking-wide">{label}</div>
      <div className="mt-0.5 break-words">{children}</div>
    </div>
  );
}

/** Closed-trip requester-wait verdict (pure, so the gate tests can pin it):
 *  - arrived stamped -> 'arrived'
 *  - back only -> 'back-no-arrival' (driver closed without the arrival tap)
 *  - neither -> 'none' */
export function requesterDelayClosedKind(
  arrivedAt?: string | null,
  backAtOfficeAt?: string | null,
): 'arrived' | 'back-no-arrival' | 'none' {
  const ok = (v?: string | null) => !!v && !Number.isNaN(new Date(v).getTime());
  if (ok(arrivedAt)) return 'arrived';
  if (ok(backAtOfficeAt)) return 'back-no-arrival';
  return 'none';
}

/** Requester wait recorded on the trip — amber while it runs, red once its time
 *  passed, muted once the ride closed (what was asked, what was promised, and
 *  the driver's ✅ arrival stamp where there is one). Render-only: the requester
 *  sets the ask on Telegram and the driver stamps the arrival there; the row
 *  survives the trip (Stage 1 keeps the columns). */
function RequesterDelayLine({
  until,
  minutes,
  askedAt: askedAtRaw,
  releasedAt,
  arrivedAt,
  backAtOfficeAt,
}: {
  until?: string | null;
  minutes?: number | null;
  askedAt?: string | null;
  releasedAt?: string | null;
  arrivedAt?: string | null;
  backAtOfficeAt?: string | null;
}) {
  if (!until) return null;
  const untilAt = new Date(until);
  if (Number.isNaN(untilAt.getTime())) return null;
  // Stacked wait: a repeat tap stacks on the pending until, so
  // until − last-tapped minutes lands INSIDE the wait, later than the real
  // first ask. The backend stamps the first tap (requesterDelayAskedAt) and
  // keeps it across a stack; the subtraction is only the fallback for rows
  // asked before that column existed.
  const askedDate = askedAtRaw ? new Date(askedAtRaw) : null;
  const hasAsked = !!(askedDate && !Number.isNaN(askedDate.getTime()));
  const askedAt = hasAsked ? askedDate! : new Date(untilAt.getTime() - (minutes ?? 0) * 60_000);
  // total wait promised from the first ask — for a stacked wait this is more
  // than the last tapped option (minutes)
  const totalMinutes = hasAsked ? Math.max(0, Math.round((untilAt.getTime() - askedDate!.getTime()) / 60_000)) : (minutes ?? 0);
  const askedMinutes = totalMinutes > 0 ? totalMinutes : minutes;
  if (releasedAt) {
    // Closed trip: measure to the physical return — the requester's ✅ arrival
    // when the driver recorded one, otherwise the driver's Back at office
    // stamp. releasedAt is only the close-out (the janitor stamps 18:00), so it
    // must never be used as "when the ride came back".
    const arrivedDate = arrivedAt ? new Date(arrivedAt) : null;
    const backDate = backAtOfficeAt ? new Date(backAtOfficeAt) : null;
    const arrived = arrivedDate && !Number.isNaN(arrivedDate.getTime()) ? arrivedDate : null;
    const back = backDate && !Number.isNaN(backDate.getTime()) ? backDate : null;
    const reached = arrived ?? back;
    if (reached) {
      const diffMin = Math.round((reached.getTime() - untilAt.getTime()) / 60_000);
      const verdict = diffMin > 0 ? `${diffMin} min late` : diffMin < 0 ? `${-diffMin} min early` : 'on time';
      if (requesterDelayClosedKind(arrivedAt, backAtOfficeAt) === 'back-no-arrival') {
        return (
          <div className="text-gray-400">
            ✓ Asked {askedMinutes ?? '—'} min · promised by {fmtTime(untilAt)} · Requester က နောက်ကျမယ် ပြောခဲ့တယ်၊ Driver က ရောက်ပြီ ဆိုတာ မနှိပ်ခဲ့ဘူး · back at office{' '}
            {fmtTime(back)} ({verdict})
          </div>
        );
      }
      return (
        <div className="text-gray-400">
          ✓ Asked {askedMinutes ?? '—'} min · promised by {fmtTime(untilAt)} · {arrived ? 'arrived' : 'back at office'}{' '}
          {fmtTime(reached)} ({verdict})
        </div>
      );
    }
    return (
      <div className="text-gray-400">
        ✓ Asked {askedMinutes ?? '—'} min · promised by {fmtTime(untilAt)} · no arrival or back-at-office stamp recorded
      </div>
    );
  }
  if (untilAt.getTime() > Date.now()) {
    return (
      <div className="text-amber-700">
        ⏰ Requester asked to wait {askedMinutes ?? '—'} min · asked {fmtTime(askedAt)} · until {fmtTime(untilAt)}
      </div>
    );
  }
  return (
    <div className="text-red-600">
      🔴 {fmtTime(untilAt)} ကျော်ပြီ — မ‌ရောက်သေး
    </div>
  );
}

/** One acknowledgement stamp: filled (who · when), or "not recorded" while a record button sits beside it. */
function AckLine({
  label,
  at,
  by,
  action,
}: {
  label: string;
  at?: string | null;
  by?: string | null;
  action?: { label: string; onClick: () => void } | null;
}) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      {at ? (
        <span className="text-green-700">
          ✅ {label} — {by ? `${by} · ` : ''}{fmtDateTime(at)}
        </span>
      ) : (
        <span className="text-gray-500">⏳ {label} — not recorded</span>
      )}
      {action && (
        <Button variant="ghost" onClick={action.onClick}>
          {action.label}
        </Button>
      )}
    </div>
  );
}

/** One readable line per Administration edit on this trip: icon + what changed.
 *  A corrected kilo carries a "corrected" chip (the row that was replaced is
 *  dimmed and struck through), so the wrong number never reads as current. */
function tripLogEntry(e: {
  action: string;
  km: number | null;
  previousKm?: number | null;
  stage: 'READY' | 'BACK' | null;
  superseded?: boolean;
  reason?: string;
  resolved?: boolean;
  eta?: string | null;
  plannedEnd?: string | null;
  changes?: { field: string; from: string; to: string }[];
}): {
  icon: string;
  text: string;
  superseded?: boolean;
  rejected?: boolean;
  badge?: 'corrected' | 'late' | 'rejected' | 'resolved';
  note?: string;
} {
  const fmtKm = (n: number) => `${n.toLocaleString()} km`;
  const km = e.km != null ? ` ${fmtKm(e.km)}` : '';
  if (e.action === 'CAR_ODOMETER_RECORDED') {
    const label = e.stage === 'BACK' ? 'Return kilo' : 'Departure kilo';
    const icon = e.stage === 'BACK' ? '🏁' : '🛣️';
    if (e.superseded) {
      return { icon, text: `${label}${km} recorded`, superseded: true, badge: 'corrected', note: 'replaced by a later reading' };
    }
    const fixed = e.previousKm != null && e.km != null && e.previousKm !== e.km;
    return {
      icon,
      text: `${label}${km} recorded`,
      badge: fixed ? 'corrected' : undefined,
      note: fixed && e.previousKm != null ? `corrected from ${fmtKm(e.previousKm)}` : undefined,
    };
  }
  if (e.action === 'CAR_ODOMETER_REJECTED') {
    const label = e.stage === 'BACK' ? 'Return kilo' : 'Departure kilo';
    return {
      icon: '⚠️',
      text: `Driver's ${label.toLowerCase()}${km} was rejected — not recorded`,
      rejected: true,
      badge: e.resolved ? 'resolved' : 'rejected',
      note: e.reason || undefined,
    };
  }
  if (e.action === 'DRIVER_RETURNED_OVERRIDE') return { icon: '🏁', text: 'Back at Office recorded (driver did not tap)' };
  if (e.action === 'CAR_BACK_AT_OFFICE_UNDONE') return { icon: '↩️', text: 'Back at Office undone — trip reopened' };
  if (e.action === 'CAR_REASSIGN_UNDONE') return { icon: '↩️', text: 'Driver/vehicle change undone — previous assignment restored', note: e.reason || undefined };
  if (e.action === 'DRIVER_ARRIVED_OVERRIDE') return { icon: '🚗', text: 'Ready recorded (driver did not tap)' };
  if (e.action === 'DRIVER_NOTED') return { icon: '📝', text: '“Driver Noted” recorded' };
  if (e.action === 'CAR_ETA_SET') {
    const when = e.eta ? fmtTime(e.eta) : '—';
    const late = !!(e.eta && e.plannedEnd && new Date(e.eta) > new Date(e.plannedEnd));
    return {
      icon: '⏰',
      text: `ETA set to ${when}${e.plannedEnd ? ` · planned ${fmtTime(e.plannedEnd)}` : ''}`,
      badge: late ? 'late' : undefined,
    };
  }
  if (e.action === 'CAR_TRIP_CHANGE_ACKNOWLEDGED') {
    return { icon: '✅', text: 'Driver acknowledged trip details changes' };
  }
  if (e.action === 'CAR_SHARED_LIVE_TRIP_ACKNOWLEDGED') {
    return { icon: '✅', text: 'Driver acknowledged the shared-trip notice' };
  }
  if (e.action === 'CAR_REQUEST_ADMIN_EDITED' && e.changes && e.changes.length > 0) {
    return {
      icon: '✏️',
      text: e.changes.map((c) => `${c.field}: ${c.from} → ${c.to}`).join(' · '),
    };
  }
  if (e.action === 'CAR_REQUEST_ADMIN_EDITED') return { icon: '✏️', text: 'Request details edited' };
  if (e.action === 'VEHICLE_DRIVER_CHANGE') {
    return { icon: '🔄', text: 'Vehicle and driver changed after departure', note: e.reason || undefined };
  }
  if (e.action === 'OLD_LEG_RETURNED') {
    return {
      icon: '↩️',
      text: `Old vehicle returned to office${e.km != null ? ` · ${fmtKm(e.km)}` : ''}`,
      note: e.reason || undefined,
    };
  }
  return { icon: '•', text: e.action };
}

/** 'driver-telegram' is the bot's actor name, not a person — show the trip's
 *  driver (via Telegram) instead, so the panel never makes the desk guess who
 *  refused a reading. The backend already renames rejected rows; this covers a
 *  raw value from an older payload. */
function byLabel(by: string, driverName?: string | null, requesterName?: string | null): string {
  if (by === 'requester-telegram') {
    const name = requesterName?.trim();
    return name ? `${name} (Telegram)` : 'the requester (Telegram)';
  }
  if (by !== 'driver-telegram') return by;
  const name = driverName?.trim();
  return name ? `${name} (Telegram)` : 'the driver (Telegram)';
}

/** One refused-reading photo from the trip log (REJECTED_<auditId> route). */
function useRejectedCarPhoto(assignmentId: string | null, auditId: string | null | undefined, name: string | null | undefined) {
  const [url, setUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let created: string | null = null;
    let cancelled = false;
    setUrl(null);
    setFailed(false);
    if (assignmentId && auditId && name) {
      void (async () => {
        try {
          const res = await fetch(`/api/cars/assignments/${assignmentId}/odometer/REJECTED_${auditId}/photo`, {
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
  }, [assignmentId, auditId, name]);
  return { url, failed };
}

function RejectedCarPhoto({ assignmentId, auditId, name }: { assignmentId: string; auditId: string; name: string }) {
  const { url, failed } = useRejectedCarPhoto(assignmentId, auditId, name);
  const [zoom, setZoom] = useState(false);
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

/** §23 — closed old leg's Back at Office odometer photo, authenticated fetch. */
function LegEndOdoPhoto({ legId }: { legId: string }) {
  const [url, setUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let created: string | null = null;
    let cancelled = false;
    setUrl(null);
    setFailed(false);
    void (async () => {
      try {
        const res = await fetch(`/api/cars/legs/${legId}/odometer/BACK/photo`, {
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
    return () => {
      cancelled = true;
      if (created) URL.revokeObjectURL(created);
    };
  }, [legId]);
  if (failed) return <span className="text-[11px] text-gray-400">End odometer photo unavailable</span>;
  if (!url) return <span className="text-[11px] text-gray-400">Loading end odometer photo…</span>;
  return (
    <a href={url} target="_blank" rel="noreferrer" className="mt-1 inline-block" title="Open end odometer photo">
      <img src={url} alt="End odometer photo" className="max-h-28 rounded-lg border border-amber-200 bg-white object-contain" />
    </a>
  );
}

/** Start / end kilo that were corrected: old → new, by whom, when. Null when the
 *  trip has no corrected reading, so the panel adds no empty line. */
function fixLine(log?: CarRequest['tripLog'], driverName?: string | null): ReactNode {
  const fixes = (log ?? []).filter(
    (e) => e.action === 'CAR_ODOMETER_RECORDED' && e.km != null && e.previousKm != null && e.previousKm !== e.km,
  );
  if (fixes.length === 0) return null;
  const last = (stage: 'READY' | 'BACK') => [...fixes].reverse().find((e) => e.stage === stage);
  const ready = last('READY');
  const back = last('BACK');
  return (
    <div className="mt-1 space-y-0.5 text-[11px] text-amber-800">
      {ready && (
        <div>
          🛣️ Start kilo {(ready.previousKm as number).toLocaleString()} → {(ready.km as number).toLocaleString()} km ·{' '}
          {byLabel(ready.by, driverName)} · {fmtDateTime(ready.at)}
        </div>
      )}
      {back && (
        <div>
          🏁 End kilo {(back.previousKm as number).toLocaleString()} → {(back.km as number).toLocaleString()} km ·{' '}
          {byLabel(back.by, driverName)} · {fmtDateTime(back.at)}
        </div>
      )}
    </div>
  );
}

export function CarPanel({
  requestId,
  status,
  isOwner,
}: {
  requestId: string;
  status: string;
  isOwner: boolean;
}) {
  const [car, setCar] = useState<CarRequest | null>(null);
  const [vehicles, setVehicles] = useState<Vehicle[]>([]);
  const [drivers, setDrivers] = useState<Driver[]>([]);
  const [error, setError] = useState('');
  const [assignForm, setAssignForm] = useState({ vehicleId: '', driverId: '', tripInstruction: '' });
  // Self-drive: the request needs a car but no company driver. The flag lives on
  // the request; Administration flips it here for a request that never carried
  // the choice (admin-edit, audit-logged). A driver assigned anyway wins, so the
  // driver taps stay available.
  const selfDrive = car?.driverRequired === false && !car?.driver;
  const setSelfDrive = (noDriver: boolean) => {
    if (noDriver) setAssignForm((f) => ({ ...f, driverId: '' }));
    void act(() => api(`/cars/requests/${requestId}/admin-edit`, { method: 'PATCH', body: { driverRequired: !noDriver } }));
  };
  /** Toggle on an assigned trip: a driver already on it must come off too. */
  const setSelfDriveAfterAssign = (noDriver: boolean) => {
    if (noDriver && car?.driver) {
      setConfirmSelfDrive(true);
      return;
    }
    setSelfDrive(noDriver);
  };
  // shared-trip opt-in: allow assigning the same car+driver as an overlapping request
  const [share, setShare] = useState(false);
  // live-share picker (§21): explicit join target; selecting it fills vehicle+driver
  const [shareWithRequestId, setShareWithRequestId] = useState('');
  const [shareCandidates, setShareCandidates] = useState<ShareCandidate[]>([]);
  const [seatPreview, setSeatPreview] = useState<SeatLoad | null>(null);
  const [confirmLiveShare, setConfirmLiveShare] = useState(false);
  const [shiftForm, setShiftForm] = useState({ startDate: '', endDate: '' });
  const [tripForm, setTripForm] = useState({ startMileage: '', endMileage: '', remarks: '' });
  // in-app dialogs (replace browser confirm/prompt)
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [confirmShift, setConfirmShift] = useState(false);
  // ⌛ past-window guard: assigning a trip whose window already ended gets an
  // explicit warning (approval/assign of stale windows is allowed but must be deliberate)
  const [confirmAssign, setConfirmAssign] = useState(false);
  // future booking assign guard: assigning a trip that starts later gets an
  // explicit date question before the car/driver are committed
  const [confirmFutureAssign, setConfirmFutureAssign] = useState(false);
  // change vehicle/driver of a live assignment (fleet plan change)
  const [reassignForm, setReassignForm] = useState({ vehicleId: '', driverId: '' });
  const [confirmReassign, setConfirmReassign] = useState(false);
  const [reassignImpact, setReassignImpact] = useState<ReassignImpact | null>(null);
  const [replacementForm, setReplacementForm] = useState({ vehicleId: '', driverId: '' });
  const [confirmReplacement, setConfirmReplacement] = useState(false);
  const [confirmReportIssue, setConfirmReportIssue] = useState(false);
  const [issueForm, setIssueForm] = useState<{ location: string; endOdoKm: string; file: File | null }>({ location: '', endOdoKm: '', file: null });
  const [confirmIncomplete, setConfirmIncomplete] = useState(false);
  const [confirmHandover, setConfirmHandover] = useState(false);
  // §23 Phase D — Administration override of an old RETURNING leg's Back at Office
  const [overrideLegId, setOverrideLegId] = useState<string | null>(null);
  const [overrideKm, setOverrideKm] = useState('');
  const [overrideFile, setOverrideFile] = useState<File | null>(null);
  const openReassignConfirm = async () => {
    setConfirmReassign(true);
    setReassignImpact(null);
    try {
      const qs = new URLSearchParams();
      if (reassignForm.vehicleId) qs.set('vehicleId', reassignForm.vehicleId);
      qs.set('driverId', reassignForm.driverId || '');
      setReassignImpact(await api<ReassignImpact>(`/cars/requests/${requestId}/change-impact?${qs.toString()}`));
    } catch {
      // The server still guards the change; keep the dialog usable if preview fails.
    }
  };
  // self-drive chosen while a driver is still on the trip (removes the driver)
  const [confirmSelfDrive, setConfirmSelfDrive] = useState(false);
  // Administration records the driver's phone confirmation and can hand the car
  // back without cancelling the booking (both endpoints exist in the API)
  const [confirmRelease, setConfirmRelease] = useState(false);
  const [confirmNoted, setConfirmNoted] = useState(false);
  const [confirmDepart, setConfirmDepart] = useState(false);
  // Admin kilo override — Ready / Back at office without the driver's dashboard
  // photo + number (camera failure, phone call). Audit-logged as an override.
  const [confirmKiloOverride, setConfirmKiloOverride] = useState<'arrived' | 'returned' | null>(null);
  const [confirmUndoBack, setConfirmUndoBack] = useState(false);
  const [confirmUndoChange, setConfirmUndoChange] = useState(false);
  const [confirmManagerAck, setConfirmManagerAck] = useState(false);
  // requester no-show resolution (Wait +15 / Requester arrived / End trip)
  const [confirmNoShowEnd, setConfirmNoShowEnd] = useState(false);
  const [noShowBusy, setNoShowBusy] = useState(false);
  // Administration manual close of an overdue ride (departure recorded, return
  // missing) — the only way out of the hold: release/reassign are refused.
  const [closeOpen, setCloseOpen] = useState(false);
  // Administration ⏰ ETA override (driver reported a delay by phone — record it)
  const [etaBusy, setEtaBusy] = useState(false);
  const [etaMinutes, setEtaMinutes] = useState('30');
  // optional manager ack (Department Head FYI — never blocks)
  const [canManagerAck, setCanManagerAck] = useState(false);
  // ⏰ requester's own wait report (web twin of the Telegram rlate button)
  const [delayBusy, setDelayBusy] = useState(false);
  // ⏰ requester's own return-ETA move (web twin of the Telegram reta buttons)
  const [reqEtaBusy, setReqEtaBusy] = useState(false);
  const [reqEtaMinutes, setReqEtaMinutes] = useState('30');
  // Phase 6: Administration extends the requester wait past the 120-min cap (reason required, audited)
  const [adminWaitBusy, setAdminWaitBusy] = useState(false);
  const [adminWaitMinutes, setAdminWaitMinutes] = useState('30');
  const [adminWaitReason, setAdminWaitReason] = useState('');
  // requester corrections (destination / passengers / pickup …) while the request
  // is still awaiting approval — the create flow submits immediately, so this is
  // the only moment a request can actually be corrected
  const [editing, setEditing] = useState(false);
  const [editForm, setEditForm] = useState<{
    destination: string; purpose: string; passengers: string; pickupLocation: string; specialRequest: string;
  } | null>(null);
  // Administration edit of destination / purpose / passengers — allowed after
  // approval and on a COMPLETED trip (the desk fixes what the requester phoned in)
  const [adminEditing, setAdminEditing] = useState(false);
  const [adminForm, setAdminForm] = useState<{ destination: string; purpose: string; passengers: string; tripInstruction: string } | null>(null);
  const sysAdmin = hasRole(getUser(), 'SYSTEM_ADMIN');
  const canAssign = hasPermission('cars.assign');
  const canManageOdometer = getUser()?.canManageOdometer ?? canAssign;
  // SYSTEM_ADMIN may record the department manager's acknowledgement on their
  // behalf (managerAck() allows a superuser); other Administrators may not, so the
  // button only widens for them.
  // fleet.read guards /fleet/vehicles + /fleet/drivers server-side. Without it,
  // every employee opening a request fires two calls that only come back 403 —
  // the selects are rendered for Administration only, so skip the fetch entirely.
  const canSeeFleet = hasPermission('fleet.read');
  // Picking a car or a driver needs BOTH: cars.assign runs the action, and
  // fleet.read supplies the two lists the picker draws (the backend guards
  // /fleet/vehicles and /fleet/drivers with it). A cars.assign holder without
  // fleet.read used to get the Assign form with two EMPTY selects — a form that
  // can never be submitted. Start trip / Release stay on canAssign alone: they
  // need no fleet list.
  const canPickCarOrDriver = canAssign && canSeeFleet;

  const loadLatest = useLatestRequest();
  const ackLatest = useLatestRequest();
  const load = useCallback(() => {
    const still = loadLatest.begin();
    api<CarRequest | null>(`/cars/requests/${requestId}`)
      .then((c) => {
        if (still()) setCar(c);
      })
      .catch(() => { if (still()) setCar(null); });
    if (canSeeFleet) {
      api<Vehicle[]>('/fleet/vehicles').then((v) => { if (still()) setVehicles(v); }).catch(() => {});
      api<Driver[]>('/fleet/drivers').then((d) => { if (still()) setDrivers(d); }).catch(() => {});
    }
  }, [requestId, canSeeFleet, loadLatest]);

  useEffect(load, [load]);

  // live push: driver Telegram taps (Noted/Ready/Back at Office), re-assignments
  // and request-level transitions (approve / shift / cancel) refresh this panel
  // instantly; the 15s polling elsewhere stays as fallback
  useLiveReload(['assignment.updated', 'driver.updated', 'request.updated'], (e) => {
    // only refetch when the signal concerns this request (or fleet-wide driver state)
    if (!e.requestId || e.requestId === requestId) load();
  });

  // manager-ack visibility: ask the backend whether I am an eligible department manager
  useEffect(() => {
    const still = ackLatest.begin();
    api<unknown[]>('/cars/manager-acks/pending')
      .then((rows) => { if (still()) setCanManagerAck(rows.some((r) => (r as { id: string }).id === requestId)); })
      .catch(() => { if (still()) setCanManagerAck(false); });
    return () => { ackLatest.cancel(); };
  }, [requestId, ackLatest]);

  // a re-assign after a conflict alert needs the shared-trip toggle again.
  // Rules of Hooks: must live ABOVE the early returns — a hook after `if (!car)
  // return null` fired "fewer hooks than the previous render" (React #310)
  // the moment the car data loaded/disappeared.
  useEffect(() => {
    setShare(false);
    setShareWithRequestId('');
    setConfirmLiveShare(false);
  }, [status, car?.assignment?.id]);

  // live-share candidates: fetched only while the shared-ride tick is on
  useEffect(() => {
    if (!share || !canAssign || !car || car.status !== 'APPROVED' || selfDrive) {
      setShareCandidates([]);
      return;
    }
    let active = true;
    api<ShareCandidate[]>(`/cars/requests/${requestId}/share-candidates`)
      .then((rows) => {
        if (!active) return;
        setShareCandidates(rows);
        // a trip that closed/was joined elsewhere drops out of the list
        setShareWithRequestId((prev) => (prev && !rows.some((r) => r.requestId === prev) ? '' : prev));
      })
      .catch(() => { if (active) setShareCandidates([]); });
    return () => { active = false; };
  }, [share, requestId, canAssign, car?.status, selfDrive]);

  // read-only seat preview while sharing (warning only): live candidates already
  // carry the server group load; this covers a plain shared ride too
  useEffect(() => {
    if (!share || !canAssign || !car || car.status !== 'APPROVED' || selfDrive || !assignForm.vehicleId) {
      setSeatPreview(null);
      return;
    }
    let active = true;
    const qs = new URLSearchParams();
    qs.set('vehicleId', assignForm.vehicleId);
    if (shareWithRequestId) qs.set('shareWithRequestId', shareWithRequestId);
    api<SeatLoad | null>(`/cars/requests/${requestId}/seat-preview?${qs.toString()}`)
      .then((res) => { if (active) setSeatPreview(res); })
      .catch(() => { if (active) setSeatPreview(null); });
    return () => { active = false; };
  }, [share, canAssign, car?.status, selfDrive, requestId, assignForm.vehicleId, shareWithRequestId]);

  // trip window of the current request (fallbacks keep the hook call stable while loading)
  const tripStart = car ? new Date(car.startDate) : new Date(0);
  const tripEnd = car ? new Date(car.endDate) : new Date(8640000000000000);
  // Rules of Hooks: ONE unconditional call — the assign/reassign blocks below only
  // consume the result. Calling the hook inside those conditional blocks crashed the
  // page (fewer hooks than the previous render) when the form appeared/disappeared.
  // /fleet/drivers/busy is guarded by fleet.read, and its only reader is the
  // Change vehicle / driver picker — which is now behind canPickCarOrDriver.
  // Keying the fetch on cars.assign alone sent a 403 on every panel open.
  const busyDrivers = useBusyDrivers(tripStart, tripEnd, canPickCarOrDriver && !!car);

  const act = async (fn: () => Promise<unknown>): Promise<boolean> => {
    setError('');
    try {
      await fn();
      load();
      return true;
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed');
      return false;
    }
  };

  const dialogError = (e: unknown): Error => {
    const details = e instanceof ApiError ? (e.details as { code?: string; message?: string } | undefined) : undefined;
    const msg = e instanceof Error ? e.message : 'Action failed';
    return new Error(details?.code ? `${details.code}: ${msg}` : msg);
  };

  const reportDelay = async (minutes: number) => {
    setDelayBusy(true);
    const ok = await act(() =>
      api(`/cars/requests/${requestId}/requester-delay`, { method: 'POST', body: { minutes } }),
    );
    if (ok) toast(`Driver & Administration told — waiting ${minutes} more minutes`);
    setDelayBusy(false);
  };
  const extendRequesterWait = async () => {
    const reason = adminWaitReason.trim();
    const minutes = Number(adminWaitMinutes);
    if (!reason) { toast('Reason is required'); return; }
    if (!Number.isFinite(minutes) || minutes <= 0) { toast('Minutes must be greater than 0'); return; }
    setAdminWaitBusy(true);
    const ok = await act(() =>
      api(`/cars/requests/${requestId}/requester-wait/extend`, {
        method: 'POST',
        body: { minutes, reason },
      }),
    );
    if (ok) {
      toast('Requester wait extended — driver & requester notified');
      setAdminWaitReason('');
      load();
    }
    setAdminWaitBusy(false);
  };

  const resolveNoShow = async (action: 'WAIT' | 'END', note?: string): Promise<boolean> => {
    setNoShowBusy(true);
    const ok = await act(() =>
      api(`/cars/requests/${requestId}/no-show`, {
        method: 'POST',
        body: { action, ...(note ? { comment: note } : {}) },
      }),
    );
    if (ok) toast(action === 'WAIT' ? 'Driver told to wait 15 more minutes' : 'Trip ended — vehicle and driver released');
    setNoShowBusy(false);
    return ok;
  };

  const markRequesterArrived = async (): Promise<void> => {
    setNoShowBusy(true);
    const ok = await act(() =>
      api(`/cars/requests/${requestId}/requester-arrived`, { method: 'POST', body: {} }),
    );
    if (ok) toast('Requester arrival recorded');
    setNoShowBusy(false);
  };

  if (!car) return null;

  const assignment = car.assignment;
  const trip = assignment?.trip;
  const driverName = assignment?.driver?.name ?? car.driver?.name ?? car.sharedRide?.driverName;
  // A RELEASED assignment row is history, not a live booking: release() and the
  // auto-release janitor put the request back into the APPROVED unassigned queue
  // with vehicleId cleared while the row keeps releasedAt set. Keying these flags
  // on `assignment` alone hid the Assign form for the whole 24h before the stale
  // request is expired (the queue still lists it — vehicleId is null) and showed
  // Start trip / Change assignment for a car that is already back in the pool.
  const liveAssignment = assignment && !assignment.releasedAt ? assignment : null;
  // §23 Phase D — old leg block: open RETURNING leg, or a completed old leg
  // that is no longer the assignment's active leg (after both legs closed).
  const oldLegs = (car?.legs ?? []).filter((l) =>
    l.status === 'RETURNING' ||
    (l.status === 'COMPLETED' && l.driverBackAtOfficeAt != null && !!assignment?.activeLegId && l.id !== assignment.activeLegId),
  );
  // A RELEASED row still owns the trip's kilo history: the usage report needs the
  // missing return reading and the departure photo is the evidence for it. Hiding
  // the block with the live booking left those trips unfixable and photo-less in
  // the UI (the usage tab showed "⏳ pending" with no way in).
  const odoAssignment = liveAssignment ?? (assignment &&
    (status === 'COMPLETED' || assignment.startOdoKm != null || assignment.startOdoPhoto || assignment.endOdoKm != null || assignment.endOdoPhoto || assignment.pendingOdoPhoto)
    ? assignment
    : null);
  const belowReturnRejection = (() => {
    const rows = (car.tripLog ?? []).filter(
      (e) =>
        e.action === 'CAR_ODOMETER_REJECTED' &&
        e.stage === 'READY' &&
        e.km != null &&
        !e.resolved &&
        typeof e.reason === 'string' &&
        /below the last recorded return/i.test(e.reason),
    );
    const last = rows[rows.length - 1];
    return last && last.km != null ? { km: last.km, reason: last.reason ?? null } : null;
  })();
  const showAssign = canPickCarOrDriver && status === 'APPROVED' && !liveAssignment;
  const liveShareCandidate = shareCandidates.find((c) => c.requestId === shareWithRequestId) ?? null;
  const assignBody = () => ({
    ...assignForm,
    share,
    ...(liveShareCandidate ? { shareWithRequestId: liveShareCandidate.requestId, routeConfirmed: true } : {}),
    driverId: selfDrive ? undefined : assignForm.driverId || undefined,
  });
  // The server warning never blocks; show it after success so a plain shared
  // ride (partner resolved at commit time) still reaches the desk.
  const assignWithWarning = async (): Promise<boolean> => {
    let warnings: string[] = [];
    const ok = await act(async () => {
      const res = await api<{ warnings?: string[] }>(`/cars/requests/${requestId}/assign`, {
        method: 'POST',
        body: assignBody(),
      });
      warnings = res?.warnings ?? [];
    });
    if (ok && warnings.length) toast(`⚠ ${warnings.join(' · ')}`);
    return ok;
  };
  // A COMPLETED (or cancelled) request keeps an unreleased assignment row, so
  // gating on the row alone offered Start trip / Change assignment on a trip that
  // is already closed — the click then failed with "Only IN_PROGRESS assignments
  // can be changed (current: COMPLETED)".
  // The one live state Administration can still act on: start the trip, swap the
  // car/driver, release it, or record the driver's Noted. All of them need a live
  // assignment whose mileage trip has not begun — one flag for all four.
  const canManageAssignment = canAssign && !!liveAssignment && status === 'IN_PROGRESS' && !trip;
  // Ready pending with no departure reading: the only safe way out is Clear pending
  // Ready first; a recorded departure/return reading needs the return-km close.
  const pendingReadyCanClear = canAssign && !!liveAssignment && status === 'IN_PROGRESS' && liveAssignment.pendingOdoStage === 'READY' && liveAssignment.startOdoKm == null;
  // Phase 4 — driver handover: after departure only the same vehicle + a new
  // driver can change (old driver Hand Over, new driver Take Over).
  const waitingHandover = status === 'IN_PROGRESS' && !!liveAssignment && trip?.status === 'WAITING_HANDOVER';
  const canChangeDriverHandover = canAssign && !!liveAssignment && status === 'IN_PROGRESS' && !liveAssignment.driverBackAtOfficeAt && !liveAssignment.issueReportedAt && !waitingHandover;
  // After departure both vehicle and driver can change (old leg RETURNING).
  const canSwapVehicleDriver = canChangeDriverHandover && (!!liveAssignment?.departedAt || (trip?.status === 'STARTED' && liveAssignment?.startOdoKm == null));
  const reassignVehicleChanged = !!reassignForm.vehicleId && reassignForm.vehicleId !== (car?.vehicle?.id ?? '');
  const reassignDriverChanged = !!reassignForm.driverId && reassignForm.driverId !== (car?.driver?.id ?? '');
  const isVehicleDriverSwap = canSwapVehicleDriver && reassignVehicleChanged && reassignDriverChanged;
  const rideOutNeedsReturnKm = !!liveAssignment && status === 'IN_PROGRESS' && !waitingHandover && (liveAssignment.pendingOdoStage === 'BACK' || liveAssignment.startOdoKm != null);
  // Noted is the driver's own tap; Administration records it when the driver
  // phoned instead — only while the stamp is still missing.
  const canRecordNoted = canManageAssignment && !assignment?.driverNotedAt && !selfDrive;
  // Kilo gate: Ready / Back at office only move once the driver's odometer photo
  // AND number are recorded, so the desk's way out is this explicit override.
  // A self-drive ride has no driver to tap: the departure reading in the
  // OdometerBox is the Ready, so these desk overrides stay off.
  const canOverrideReady = canManageAssignment && !assignment?.driverArrivedAt && assignment?.startOdoKm == null && !selfDrive;
  // Driver Depart is the driver's own tap after Ready; Administration records it
  // when the driver phoned instead — only once Ready is stamped and Depart is missing.
  const canRecordDepart = canAssign && !!liveAssignment && status === 'IN_PROGRESS' && !waitingHandover && !selfDrive && !assignment?.departedAt && !assignment?.driverBackAtOfficeAt && !!assignment?.driverArrivedAt;
  // Back override survives a STARTED trip: the car_trips mirror row exists as
  // soon as Ready lands, and keying this on canManageAssignment (!trip) left the
  // desk unable to record a return whose own photo/number never arrived.
  // Back at Office stays available on a self-drive ride: there is no driver to
  // tap it, and the desk's return is what frees the car (Fleet → AVAILABLE) and
  // closes the request. A late return is handled best by ⏰ Set ETA first.
  const canOverrideBack = canAssign && !!liveAssignment && status === 'IN_PROGRESS' && !waitingHandover && !assignment?.driverBackAtOfficeAt && assignment?.endOdoKm == null;
  // Undo only an accidental Override Back the server still allows (open request,
  // no return odometer, latest return audit = override).
  const canUndoBack = canAssign && !!liveAssignment && status === 'IN_PROGRESS' && car?.canUndoBackAtOffice === true;
  const canUndoChange = canAssign && !!liveAssignment && status === 'IN_PROGRESS' && car?.canUndoChange?.allowed === true;
  // The department manager's FYI ack: an eligible head, or a superuser recording
  // it on their behalf (managerAck() allows a SYSTEM_ADMIN).
  const canRecordManagerAck = !car.managerAckAt && (car.canManagerAck === true || canManagerAck || (canAssign && sysAdmin));
  const canComplete = canAssign && trip?.status === 'STARTED';
  // Phase 5 — driver reported a breakdown: wait for replacement or close INCOMPLETE.
  const waitingReplacement = status === 'IN_PROGRESS' && !!liveAssignment && !!liveAssignment.issueReportedAt;
  const canReportIssue = canAssign && status === 'IN_PROGRESS' && !!liveAssignment && !liveAssignment.releasedAt && !!liveAssignment.departedAt && !liveAssignment.issueReportedAt && !waitingHandover;
  // ⏰ owner-only: ask the already-waiting driver to hold longer. The driver must
  // have arrived (a wait before that means nothing) and the ride must be live —
  // the server re-checks ownership and trip state in applyRequesterDelay().
  const canReportDelay = isOwner && status === 'IN_PROGRESS' && !!liveAssignment?.driverArrivedAt;
  // ⏰ owner-only return ETA: like the wait report, but the trip must be STARTED
  // (car on the road) — the server re-checks owner, IN_PROGRESS, STARTED and
  // extend-only in applyRequesterEta(). The current ETA shown is the row's own.
  const canReportReturnEta = isOwner && status === 'IN_PROGRESS' && trip?.status === 'STARTED' && !!liveAssignment && !assignment?.driverBackAtOfficeAt;
  // Phase 6 — Administration can extend the requester wait past the 120-minute cap with a reason.
  const canExtendRequesterWait = canAssign && status === 'IN_PROGRESS' && !!liveAssignment?.driverArrivedAt && !liveAssignment?.driverBackAtOfficeAt;
  const reportReturnEta = async (minutes: number) => {
    setReqEtaBusy(true);
    const ok = await act(() =>
      api(`/cars/requests/${requestId}/requester-eta`, { method: 'POST', body: { minutes } }),
    );
    if (ok) toast('Return ETA saved — driver & Administration notified');
    setReqEtaBusy(false);
  };
  // W7 — the server returns ONE overdue verdict for Fleet and CarPanel. It uses
  // the shared effective end (planned end, driver ETA, requester delay and the
  // shared group's latest end), includes STARTED trips, and applies the
  // configurable stale threshold. CarPanel only renders that verdict.
  const rideEnd = car.effectiveReturnAt ? new Date(car.effectiveReturnAt) : null;
  const overdueReturn = !!car.overdueReturn;
  // the departure reading the modal validates against (assignment or trip row)
  const departureKm = liveAssignment?.startOdoKm ?? trip?.startMileage ?? null;
  // Administration fleet-plan controls: cancel or shift time on live requests
  const showAdminControls = canAssign && ['APPROVED', 'PENDING_APPROVAL', 'IN_PROGRESS'].includes(status);

  // the requester may correct their own request until it is approved — after
  // that the booking belongs to Administration (assign / shift / driver notice)
  const canEdit = isOwner && (status === 'DRAFT' || status === 'PENDING_APPROVAL');

  const openEdit = () => {
    setEditForm({
      destination: car.destination,
      purpose: car.purpose ?? '',
      passengers: String(car.passengers ?? 1),
      pickupLocation: car.pickupLocation ?? '',
      specialRequest: car.specialRequest ?? '',
    });
    setEditing(true);
  };

  const saveEdit = async () => {
    if (!editForm) return;
    const ok = await act(() => api(`/cars/requests/${requestId}`, {
      method: 'PATCH',
      body: {
        destination: editForm.destination.trim(),
        purpose: editForm.purpose.trim() || undefined,
        // clamp instead of trusting the raw box: an empty/partial input must not
        // reach the DTO as 0 (Min(1)) and blow up the save
        passengers: Math.max(1, Math.floor(Number(editForm.passengers) || 1)),
        pickupLocation: editForm.pickupLocation.trim() || undefined,
        specialRequest: editForm.specialRequest.trim() || undefined,
      },
    }));
    if (ok) setEditing(false);
  };

  const openAdminEdit = () => {
    setAdminForm({
      destination: car.destination ?? '',
      purpose: car.purpose ?? '',
      passengers: String(car.passengers ?? 1),
      tripInstruction: assignment?.tripInstruction ?? '',
    });
    setAdminEditing(true);
  };

  const saveAdminEdit = async () => {
    if (!adminForm) return;
    setError('');
    try {
      const res = await api<{ warnings?: string[] }>(`/cars/requests/${requestId}/admin-edit`, {
        method: 'PATCH',
        body: {
          destination: adminForm.destination.trim(),
          purpose: adminForm.purpose.trim(),
          passengers: Math.max(1, Math.floor(Number(adminForm.passengers) || 1)),
          ...(assignment ? { tripInstruction: adminForm.tripInstruction.trim() } : {}),
        },
      });
      setAdminEditing(false);
      load();
      toast(res?.warnings?.length
        ? `Trip details updated — ⚠ ${res.warnings.join(' · ')}`
        : 'Trip details updated — logged in Administration changes');
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed');
    }
  };

  return (
    <Card className="p-4 mb-4">
      <h2 className="font-semibold text-gray-800 mb-3 text-sm uppercase tracking-wide">Car Request Details</h2>
      {error && <div className="mb-3 text-sm text-red-600 bg-red-50 rounded-lg px-3 py-2">{error}</div>}

      <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 text-sm mb-3">
        {/* one boxed field per fact, but only for facts that exist: an optional
            field left empty (special request, purpose, vehicle type "Any") used to
            add a row of dashes and made this card half the page on a phone */}
        <DetailField label="Destination">{car.destination}</DetailField>
        <DetailField label="Start">{fmtDateTime(car.startDate)}</DetailField>
        <DetailField label="End">{fmtDateTime(car.endDate)}</DetailField>
        <DetailField label="Passengers">{car.passengers}</DetailField>
        <DetailField label="Time slot">{car.timeSlot}</DetailField>
        <DetailField label="Pickup">{car.pickupLocation ?? '—'}</DetailField>
        {car.vehicleTypeRequired && car.vehicleTypeRequired !== 'Any' && (
          <DetailField label="Vehicle required">{car.vehicleTypeRequired}</DetailField>
        )}
        {car.purpose?.trim() && <DetailField label="Purpose">{car.purpose.trim()}</DetailField>}
        {car.specialRequest && (
          <div className="col-span-full">
            <Badge color="yellow">⭐ {car.specialRequest}</Badge>
          </div>
        )}
        {assignment?.tripInstruction && (
          <div className="col-span-full rounded-lg border border-blue-100 bg-blue-50/50 px-2.5 py-1.5">
            <div className="text-gray-400 text-[11px] uppercase tracking-wide">Trip instructions · driver</div>
            <div className="mt-0.5 whitespace-pre-wrap break-words">{assignment.tripInstruction}</div>
          </div>
        )}
        {/* the requester's own words — the one place Administration reads WHY the
            car is needed. Skipped when empty: the title is already the page subtitle. */}
        {car.request?.description?.trim() && (
          <div className="col-span-full rounded-lg border border-gray-100 bg-gray-50/50 px-2.5 py-1.5">
            <div className="text-gray-400 text-[11px] uppercase tracking-wide">Details</div>
            <div className="mt-0.5 whitespace-pre-wrap break-words">{car.request.description.trim()}</div>
          </div>
        )}
        {/* Approval and assignment are Administration's steps; Noted / Ready /
            Back at office are the driver's. They fail independently, so they get
            separate lanes — "approved but no car" must not look like "driver
            never tapped Noted". */}
        <TripProgress status={status} car={car} overdueReturn={overdueReturn} />
        {/* Assigned takes the rest of the row: plate, driver, ack timeline and the
            ETA controls all live here — a 1/4-width column used to cram them into an
            unreadable stack. The tinted box reads as "this ride has a car". */}
        <div
          className={`col-span-full rounded-lg border px-3 py-2 ${
            car.vehicle ? 'border-blue-100 bg-blue-50/50' : 'border-dashed border-gray-200 bg-gray-50/50'
          }`}
        >
          <div className="text-gray-400 text-xs uppercase tracking-wide">Assigned</div>
          <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1">
              {car.vehicle ? (
                <>
                  <Badge color="blue">🚗 {car.vehicle.vehicleNo}</Badge>
                  {car.vehicle.brandModel && <span className="text-xs text-gray-500">{car.vehicle.brandModel}</span>}
                </>
              ) : car.sharedRide?.vehicleNo ? (
                // shared ride: this member rode the group's car even though its own
                // vehicle link is gone — "no vehicle was assigned" would be a lie
                <>
                  <Badge color="blue">🚗 {car.sharedRide.vehicleNo}</Badge>
                  {car.sharedRide.brandModel && <span className="text-xs text-gray-500">{car.sharedRide.brandModel}</span>}
                  <span className="text-xs text-gray-500">🤝 shared with {car.sharedRide.docNumber}</span>
                </>
              ) : assignment?.releasedAt && assignment.vehicle ? (
                /* released after a real dispatch: naming the car+driver is the
                   whole point — "No vehicle picked yet" said the opposite */
                <>
                  <Badge color="gray">🚗 {assignment.vehicle.vehicleNo}</Badge>
                  <span className="text-xs text-gray-500">released</span>
                  {assignment.driver?.name && (
                    <span className="text-xs font-medium text-gray-700">👤 {assignment.driver.name}</span>
                  )}
                </>
              ) : (
                <span className="text-sm text-gray-400">No vehicle picked yet</span>
              )}
              {/* the released branch above already names the driver — printing the
                  assignment driver here again produced "👤 Lay Win  👤 Lay Win" */}
              {(car.driver ?? car.sharedRide?.driverName) && (
                <span className="text-xs font-medium text-gray-700">
                  👤 {car.driver?.name ?? car.sharedRide?.driverName}
                </span>
              )}
              {selfDrive && (
                <span
                  className="text-xs font-medium text-indigo-700"
                  title="Self-drive: the requester drives. No driver card on Telegram — Administration records the departure and return readings."
                >
                  🚘 Self-drive — no company driver
                </span>
              )}
              {assignment?.releasedAt && missingTaps(assignment).length > 0 && (
                <div className="w-full text-[11px] font-medium text-red-600">
                  driver never tapped {missingTaps(assignment).join(', ')} — booking released
                  {['REJECTED', 'CANCELLED', 'RETURNED'].includes(status) ? ', request closed unserved' : ''}
                </div>
              )}
            </div>
          {/* ⏰ driver-reported ETA (Telegram ⏰ Delay) — red when it passes the planned end */}
          {assignment?.estimatedReturnAt && (
            <div className="mt-1">
              <span
                className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-medium border ${
                  new Date(assignment.estimatedReturnAt) > new Date(car.endDate)
                    ? 'bg-red-50 border-red-200 text-red-700'
                    : 'bg-blue-50 border-blue-200 text-blue-700'
                }`}
              >
                ⏰ ETA {fmtTime(assignment.estimatedReturnAt)}
                {new Date(assignment.estimatedReturnAt) > new Date(car.endDate) ? ' · late' : ''}
              </span>
            </div>
          )}
          {/* Administration ⏰ ETA control — record a delay the driver reported by phone.
              Layout: label + hint on their own line, then quick-pick chips and the
              quick chips, the Custom minutes box and Save share ONE line on a
              desktop/laptop panel; on tablet and mobile the row wraps instead of
              squashing the input. Every control stays at least 36 px (touch). */}
          {canAssign && liveAssignment && !assignment?.driverBackAtOfficeAt && (
            <div className="mt-2 rounded-md border border-gray-200 bg-white px-3 py-2.5 text-xs text-gray-500">
              <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
                <span className="font-medium text-gray-600">⏰ Set ETA</span>
                <span className="text-gray-400">move the return forward from…</span>
                <span className="text-gray-400">
                  · current {assignment?.estimatedReturnAt ? fmtTime(assignment.estimatedReturnAt) : `planned ${fmtTime(car.endDate)}`}
                </span>
              </div>
              <div className="mt-2 flex flex-wrap items-center gap-1.5 lg:flex-nowrap">
                {[
                  { label: '+30 မိနစ်', m: 30 },
                  { label: '+1 နာရီ', m: 60 },
                  { label: '+3 နာရီ', m: 180 },
                ].map((q) => (
                  <button
                    key={q.m}
                    type="button"
                    title={`Move ETA forward ${q.m} minutes from ${fmtTime(new Date(Math.max(new Date(assignment?.estimatedReturnAt ?? car.endDate).getTime(), Date.now())).toISOString())} (to around ${fmtTime(new Date(Math.max(new Date(assignment?.estimatedReturnAt ?? car.endDate).getTime(), Date.now()) + q.m * 60_000).toISOString())})`}
                    aria-label={`ETA plus ${q.m} minutes`}
                    className="min-h-9 shrink-0 whitespace-nowrap rounded-full border border-gray-300 bg-white px-3.5 py-1.5 text-[13px] font-medium text-gray-700 hover:border-gold hover:text-yellow-800 hover:bg-yellow-50 disabled:opacity-40 transition-colors"
                    disabled={etaBusy}
                  onClick={async () => {
                    setEtaBusy(true); setError('');
                    try {
                      await api(`/cars/requests/${requestId}/eta`, { method: 'POST', body: { minutes: q.m } });
                      toast('ETA moved forward and saved');
                      load();
                    } catch (e) {
                      setError(e instanceof Error ? e.message : 'Failed to set ETA');
                    } finally {
                      setEtaBusy(false);
                    }
                  }}
                >
                  {q.label}
                </button>
              ))}
                <span className="mx-0.5 hidden h-5 w-px shrink-0 bg-gray-200 lg:block" aria-hidden="true" />
                <span className="shrink-0 whitespace-nowrap text-gray-400">Custom</span>
                <span className="flex min-w-0 items-center gap-1.5">
                  <Input
                    type="number"
                    inputMode="numeric"
                    min={1}
                    max={4320}
                    value={etaMinutes}
                    onChange={(e) => setEtaMinutes(e.target.value)}
                    className="!h-9 !w-24 min-w-0 shrink !py-1.5 !text-[13px]"
                    placeholder="30"
                    aria-label="ETA minutes to add to the current ETA"
                  />
                  <span className="shrink-0 whitespace-nowrap text-gray-400">min after current</span>
                </span>
                <Button
                variant="ghost"
                className="!h-9 shrink-0 whitespace-nowrap px-3.5 !text-[13px] font-medium"
                disabled={etaBusy || !Number(etaMinutes)}
                onClick={async () => {
                  setEtaBusy(true); setError('');
                  try {
                    await api(`/cars/requests/${requestId}/eta`, { method: 'POST', body: { minutes: Number(etaMinutes) } });
                    toast('ETA saved — Administration & requester notified');
                    setEtaMinutes('30');
                    load();
                  } catch (e) {
                    setError(e instanceof Error ? e.message : 'Failed to set ETA');
                  } finally {
                    setEtaBusy(false);
                  }
                }}
              >
                Save
              </Button>
              </div>
            </div>
          )}
          {/* 🛣️ car kilo at Ready / Back at office — the trip's distance and the
              evidence photo; Administration records it here when the driver phoned */}
          {odoAssignment && (
            <OdometerBox assignment={odoAssignment} canManage={canManageOdometer} canAssign={canAssign} requestId={requestId} belowReturnRejection={belowReturnRejection} onSaved={() => load()} />
          )}
          {/* a corrected kilo names the old number, the new one, who and when right
              here: "2,351,107 → 235,107" is the whole story */}
          {fixLine(car.tripLog, assignment?.driver?.name ?? car.driver?.name ?? car.sharedRide?.driverName)}
          {car.sharedTripId && car.sharedRiders && car.sharedRiders.length > 0 && (
            <div className="mt-1 text-xs text-purple-700 bg-purple-50 border border-purple-200 rounded px-2 py-1">
              🧑‍🤝‍🧑 Shared trip with {car.sharedRiders.map((r) => `${r.docNumber} (${r.requester})`).join(', ')}
            </div>
          )}
        </div>
      </div>

      {/* Who changed the trip from AMS: Administration's own stamps and kilo
          entries. Outside the details grid so the strip spans the card — inside
          the "Assigned" column it was squeezed to half width on tablets. */}
      {car.tripLog && car.tripLog.length > 0 && (
        <div className="mt-4 overflow-hidden rounded-lg border border-gray-200">
          <div className="flex items-center justify-between gap-2 border-b border-gray-100 bg-gray-50 px-3 py-2">
            <span className="text-xs font-semibold uppercase tracking-wide text-gray-500">✍️ Administration changes</span>
            <span className="rounded-full bg-gray-200 px-2 text-[10px] font-semibold leading-4 text-gray-600">
              {car.tripLog.length}
            </span>
          </div>
          <ul className="divide-y divide-gray-100 px-3 pb-1">
            {car.tripLog.map((e, i) => {
              const entry = tripLogEntry(e);
              return (
                <li
                  key={`${e.action}-${e.at}-${i}`}
                  className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 py-2 text-xs"
                >
                  <span className="w-4 shrink-0 text-center" aria-hidden>
                    {entry.icon}
                  </span>
                  <div className="min-w-0 flex-1 break-words [overflow-wrap:anywhere]">
                    <span className={entry.superseded ? 'text-gray-400 line-through' : entry.rejected ? 'text-red-700' : 'text-gray-700'}>
                      {entry.text}
                    </span>
                    {entry.badge === 'corrected' && (
                      <span className="ml-1.5 inline-block rounded bg-amber-100 px-1.5 align-middle text-[10px] font-semibold uppercase tracking-wide text-amber-800">
                        corrected
                      </span>
                    )}
                    {entry.badge === 'late' && (
                      <span className="ml-1.5 inline-block rounded bg-red-100 px-1.5 align-middle text-[10px] font-semibold uppercase tracking-wide text-red-700">
                        late
                      </span>
                    )}
                    {entry.badge === 'rejected' && (
                      <span className="ml-1.5 inline-block rounded bg-red-100 px-1.5 align-middle text-[10px] font-semibold uppercase tracking-wide text-red-700">
                        rejected
                      </span>
                    )}
                    {entry.badge === 'resolved' && (
                      <span className="ml-1.5 inline-block rounded bg-green-100 px-1.5 align-middle text-[10px] font-semibold uppercase tracking-wide text-green-800">
                        resolved
                      </span>
                    )}
                    {entry.note && (
                      <span className={entry.superseded ? 'block text-[11px] text-gray-400' : 'block text-[11px] text-amber-700'}>
                        {entry.note}
                      </span>
                    )}
                    {e.action === 'CAR_ODOMETER_REJECTED' && e.photoName && e.auditId && assignment?.id && (
                      <RejectedCarPhoto assignmentId={assignment.id} auditId={e.auditId} name={e.photoName} />
                    )}
                  </div>
                  <span
                    className="ml-auto w-full text-right text-[11px] tabular-nums text-gray-500 sm:w-auto sm:whitespace-nowrap"
                    title={fmtDateTime(e.at)}
                  >
                    {byLabel(e.by, assignment?.driver?.name ?? car.driver?.name ?? car.sharedRide?.driverName)} · {fmtDate(e.at)}, {fmtTime(e.at)}
                  </span>
                </li>
              );
            })}
          </ul>
        </div>
      )}

      {/* ⏰ owner-only: the requester alone may report their own lateness — the
          Telegram card is the other entry, and both land in applyRequesterDelay(). */}
      {canReportDelay && (
        <div className="mb-4 rounded-lg border border-amber-200 bg-amber-50/60 px-3 py-2 text-sm">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-amber-900">⏰ Driver is waiting — how much longer do you need?</span>
            <Button variant="ghost" disabled={delayBusy} onClick={() => void reportDelay(15)}>⏰ 15 min</Button>
            <Button variant="ghost" disabled={delayBusy} onClick={() => void reportDelay(30)}>⏰ 30 min</Button>
          </div>
          <p className="mt-1 text-[11px] text-amber-700/80">
            The driver is told to wait and Administration is notified. Only you (the requester) can report this while the
            trip runs; choosing again replaces the previous wait.
          </p>
        </div>
      )}

      {/* Phase 6 — Administration approval path for the 120-minute requester wait cap */}
      {canExtendRequesterWait && (
        <div className="mb-4 rounded-lg border border-red-200 bg-red-50/60 px-3 py-2 text-sm">
          <div className="font-medium text-red-900">⏰ Requester wait — Administration approval</div>
          <p className="mt-1 text-[11px] text-red-700/80">
            Requester taps above the 120-minute total cap are refused. Add more wait time here with a reason;
            every extension is written to the audit trail and notifies the driver and requester.
          </p>
          <div className="mt-2 flex flex-wrap items-center gap-1.5">
            <Input
              type="number"
              inputMode="numeric"
              min={1}
              max={480}
              value={adminWaitMinutes}
              onChange={(e) => setAdminWaitMinutes(e.target.value)}
              className="!h-9 !w-24 !py-1.5 !text-[13px]"
              aria-label="Extra requester wait minutes"
            />
            <span className="text-xs text-gray-500">min</span>
            <Input
              value={adminWaitReason}
              onChange={(e) => setAdminWaitReason(e.target.value)}
              className="!h-9 !w-64 !py-1.5 !text-[13px]"
              placeholder="Reason (required)"
              aria-label="Reason for extending the requester wait"
            />
            <Button
              variant="ghost"
              className="!h-9 shrink-0 whitespace-nowrap px-3.5 !text-[13px] font-medium"
              disabled={adminWaitBusy || !adminWaitReason.trim()}
              onClick={() => void extendRequesterWait()}
            >
              Extend wait
            </Button>
          </div>
        </div>
      )}

      {/* ⏰ owner-only return ETA — the car is on the road; only move the return
          time forward. Web twin of the Telegram reta card; both land in
          applyRequesterEta(). */}
      {canReportReturnEta && (
        <div className="mb-4 rounded-lg border border-blue-200 bg-blue-50/60 px-3 py-2 text-sm">
          <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
            <span className="font-medium text-blue-900">⏰ Return ETA</span>
            <span className="text-gray-500">move the return forward from…</span>
            <span className="text-gray-400">
              · current {assignment?.estimatedReturnAt ? fmtTime(assignment.estimatedReturnAt) : `planned ${fmtTime(car.endDate)}`}
            </span>
          </div>
          <div className="mt-2 flex flex-wrap items-center gap-1.5 lg:flex-nowrap">
            {([
              { label: '+30 မိနစ်', m: 30 },
              { label: '+1 နာရီ', m: 60 },
              { label: '+2 နာရီ', m: 120 },
            ]).map((q) => (
              <button
                key={q.m}
                type="button"
                disabled={reqEtaBusy}
                className="min-h-9 shrink-0 whitespace-nowrap rounded-full border border-gray-300 bg-white px-3.5 py-1.5 text-[13px] font-medium text-gray-700 transition-colors hover:border-gold hover:bg-yellow-50 hover:text-yellow-800 disabled:opacity-40"
                onClick={async () => {
                  setReqEtaBusy(true); setError('');
                  try {
                    await api(`/cars/requests/${requestId}/requester-eta`, { method: 'POST', body: { minutes: q.m } });
                    toast('Return ETA saved — driver & Administration notified');
                    load();
                  } catch (e) {
                    setError(e instanceof Error ? e.message : 'Failed to set ETA');
                  } finally {
                    setReqEtaBusy(false);
                  }
                }}
              >
                {q.label}
              </button>
            ))}
            <span className="mx-0.5 hidden h-5 w-px shrink-0 bg-gray-200 lg:block" aria-hidden="true" />
            <span className="shrink-0 whitespace-nowrap text-gray-400">Custom</span>
            <span className="flex min-w-0 items-center gap-1.5">
              <Input
                type="number"
                inputMode="numeric"
                min={1}
                max={4320}
                value={reqEtaMinutes}
                onChange={(e) => setReqEtaMinutes(e.target.value)}
                className="!h-9 !w-24 min-w-0 shrink !py-1.5 !text-[13px]"
                placeholder="30"
                aria-label="Return ETA minutes to add to the current ETA"
              />
              <span className="shrink-0 whitespace-nowrap text-gray-400">min after current</span>
            </span>
            <Button
              variant="ghost"
              className="!h-9 shrink-0 whitespace-nowrap px-3.5 !text-[13px] font-medium"
              disabled={reqEtaBusy || !Number(reqEtaMinutes)}
              onClick={async () => {
                setReqEtaBusy(true); setError('');
                try {
                  await api(`/cars/requests/${requestId}/requester-eta`, { method: 'POST', body: { minutes: Number(reqEtaMinutes) } });
                  toast('Return ETA saved — driver & Administration notified');
                  setReqEtaMinutes('30');
                  load();
                } catch (e) {
                  setError(e instanceof Error ? e.message : 'Failed to set ETA');
                } finally {
                  setReqEtaBusy(false);
                }
              }}
            >
              Save
            </Button>
          </div>
          <p className="mt-1 text-[11px] text-blue-700/80">
            The driver is told on Telegram and Administration is notified. Only you (the requester) can move this, and
            only later — it never brings the return earlier.
          </p>
        </div>
      )}

      {/* requester corrections — destination / passengers / pickup while the request
          is still awaiting approval. There was no edit path at all: the backend
          PATCH only accepted DRAFT, but the create flow submits immediately, so
          every request a user can open was already PENDING_APPROVAL. */}
      {canEdit && !editing && (
        <div className="mb-4 flex flex-wrap items-center gap-2 text-sm">
          <span className="text-gray-500">Need to change the destination, passenger count or pickup?</span>
          <Button variant="ghost" onClick={openEdit}>✏️ Edit request</Button>
        </div>
      )}

      {editing && editForm && (
        <div className="border-t border-gray-100 pt-4 mt-4 mb-4">
          <div className="text-xs font-semibold text-gray-500 uppercase mb-2">Edit request — still awaiting approval</div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label htmlFor="car-edit-destination" className="block text-xs text-gray-500 mb-1">Destination *</label>
              <Input id="car-edit-destination" value={editForm.destination} onChange={(e) => setEditForm({ ...editForm, destination: e.target.value })} />
            </div>
            <div>
              <label htmlFor="car-edit-passengers" className="block text-xs text-gray-500 mb-1">Passengers</label>
              <Input
                id="car-edit-passengers"
                type="number"
                min={1}
                max={60}
                value={editForm.passengers}
                onChange={(e) => setEditForm({ ...editForm, passengers: e.target.value })}
                onBlur={() => setEditForm((f) => (f ? { ...f, passengers: String(Math.max(1, Math.floor(Number(f.passengers) || 1))) } : f))}
                describe="1–60 — this is what the vehicle picker shows Administration"
              />
            </div>
            <div>
              <label htmlFor="car-edit-purpose" className="block text-xs text-gray-500 mb-1">Purpose</label>
              <Input id="car-edit-purpose" value={editForm.purpose} onChange={(e) => setEditForm({ ...editForm, purpose: e.target.value })} />
            </div>
            <div>
              <label htmlFor="car-edit-pickup" className="block text-xs text-gray-500 mb-1">Pickup location</label>
              <Input id="car-edit-pickup" value={editForm.pickupLocation} onChange={(e) => setEditForm({ ...editForm, pickupLocation: e.target.value })} />
            </div>
            <div className="sm:col-span-2">
              <label htmlFor="car-edit-special" className="block text-xs text-gray-500 mb-1">Special request</label>
              <Input id="car-edit-special" value={editForm.specialRequest} onChange={(e) => setEditForm({ ...editForm, specialRequest: e.target.value })} />
            </div>
          </div>
          <div className="flex justify-end gap-2 mt-4">
            <Button variant="ghost" onClick={() => setEditing(false)}>Cancel</Button>
            <Button disabled={!editForm.destination.trim()} onClick={() => void saveEdit()}>Save</Button>
          </div>
          <p className="text-xs text-gray-400 mt-1.5">
            Times and slots are changed by Administration (Shift time). Once the request is approved it can no longer be edited here.
          </p>
        </div>
      )}

      {/* Administration may fix the trip's own words after it is approved — even
          after it COMPLETED (the requester phoned in a change). The save is written
          to the Administration changes strip with who, when and what. */}
      {/* its own row outside the Administration changes list: the button must not
          sit on the last changed line, and on a phone it takes the full width */}
      {canAssign && ['APPROVED', 'IN_PROGRESS', 'COMPLETED'].includes(status) && !adminEditing && (
        <div className="mt-3 mb-4 flex flex-col gap-2 rounded-lg border border-gray-200 bg-gray-50 px-3 py-2 text-sm sm:flex-row sm:flex-wrap sm:items-center">
          <span className="text-gray-600 sm:flex-1">Wrong destination, purpose, passengers — or trip instructions for the driver?</span>
          <Button variant="ghost" className="w-full shrink-0 sm:w-auto" onClick={openAdminEdit}>
            ✏️ Edit trip details
          </Button>
        </div>
      )}

      {adminEditing && adminForm && (
        <div className="mb-4 mt-3 rounded-lg border border-gray-200 bg-white px-3 py-3">
          <div className="text-xs font-semibold text-gray-500 uppercase mb-2">
            Administration edit — saved with who, when and what
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div>
              <label htmlFor="car-admin-destination" className="block text-xs text-gray-500 mb-1">Destination *</label>
              <Input
                id="car-admin-destination"
                value={adminForm.destination}
                onChange={(e) => setAdminForm({ ...adminForm, destination: e.target.value })}
              />
            </div>
            <div>
              <label htmlFor="car-admin-purpose" className="block text-xs text-gray-500 mb-1">Purpose</label>
              <Input
                id="car-admin-purpose"
                value={adminForm.purpose}
                onChange={(e) => setAdminForm({ ...adminForm, purpose: e.target.value })}
              />
            </div>
            <div>
              <label htmlFor="car-admin-passengers" className="block text-xs text-gray-500 mb-1">Passengers</label>
              <Input
                id="car-admin-passengers"
                type="number"
                min={1}
                max={60}
                value={adminForm.passengers}
                onChange={(e) => setAdminForm({ ...adminForm, passengers: e.target.value })}
                onBlur={() => setAdminForm((f) => (f ? { ...f, passengers: String(Math.max(1, Math.floor(Number(f.passengers) || 1))) } : f))}
                describe="1–60"
              />
            </div>
            {assignment && (
              <div className="sm:col-span-3">
                <label htmlFor="car-admin-instruction" className="block text-xs text-gray-500 mb-1">
                  Trip instructions for driver
                </label>
                <textarea
                  id="car-admin-instruction"
                  rows={2}
                  maxLength={1000}
                  value={adminForm.tripInstruction}
                  onChange={(e) => setAdminForm({ ...adminForm, tripInstruction: e.target.value })}
                  placeholder="Instructions shown on the driver’s Telegram assignment card"
                  className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm focus:border-gold focus:outline-none focus:ring-1 focus:ring-gold/40"
                />
              </div>
            )}
          </div>
          <div className="mt-4 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
            <Button variant="ghost" className="w-full sm:w-auto" onClick={() => setAdminEditing(false)}>
              Cancel
            </Button>
            <Button
              className="w-full sm:w-auto"
              disabled={adminForm.destination.trim().length < 2}
              onClick={() => void saveAdminEdit()}
            >
              Save change
            </Button>
          </div>
          <p className="text-xs text-gray-400 mt-1.5">
            The requester is notified. Only Administration sees this button, and every save stays in the trip's
            Administration changes list.
          </p>
        </div>
      )}

      {/* Two separate stamps that both read "acknowledged": the DRIVER's Noted
          (Telegram ✓ / recorded by Administration when the driver phoned) and the
          DEPARTMENT MANAGER's optional FYI ack — never the same thing, and one can
          be missing while the other is in. Shown together so the desk sees which;
          on a released booking only the manager ack is left, so that alone opens it. */}
      {/* the requester's wait outlives the trip (releasedAt set), so it keeps this
          block — and its ⏰/✓ line — open on a COMPLETED request too */}
      {(liveAssignment || car.managerAckAt || assignment?.requesterDelayUntil || canRecordManagerAck
        || assignment?.driverNotedAt || assignment?.driverArrivedAt || assignment?.driverBackAtOfficeAt || assignment?.departedAt || car.sharedRide?.departedAt || car.requesterNoShow) && (
        <div className="border-t border-gray-100 pt-4 mt-4">
          <div className="text-xs font-semibold text-gray-500 uppercase mb-2">Acknowledgements</div>
          <div className="space-y-1.5 text-sm">
            {/* a self-drive ride has no driver to Note or Ready: these rows show
                only when a stamp exists (history, or a driver assigned anyway) */}
            {(!selfDrive || assignment?.driverNotedAt || car.sharedRide?.notedAt) && (
              <AckLine
                label="Driver Noted"
                at={assignment?.driverNotedAt ?? car.sharedRide?.notedAt}
                by={assignment?.driver?.name ?? car.driver?.name ?? car.sharedRide?.driverName}
                action={canRecordNoted ? { label: '✓ Record Noted', onClick: () => setConfirmNoted(true) } : null}
              />
            )}
            {(!selfDrive || assignment?.driverArrivedAt || car.sharedRide?.arrivedAt) && (
              <AckLine
                label="Driver Ready (kilo)"
                at={assignment?.driverArrivedAt ?? car.sharedRide?.arrivedAt}
                by={assignment?.driver?.name ?? car.driver?.name ?? car.sharedRide?.driverName}
                action={canOverrideReady ? { label: '🚦 Override Ready', onClick: () => setConfirmKiloOverride('arrived') } : null}
              />
            )}
            {!selfDrive && (
              <AckLine
                label="Driver Depart"
                at={assignment?.departedAt ?? car.sharedRide?.departedAt}
                by={assignment?.driver?.name ?? car.driver?.name ?? car.sharedRide?.driverName}
                action={canRecordDepart ? { label: '🚗 Record Depart', onClick: () => setConfirmDepart(true) } : null}
              />
            )}
            {car.requesterNoShow && (
              <div className="flex flex-wrap items-center gap-2 text-amber-700">
                <span>
                  ⚠️ Driver reported requester no-show —{' '}
                  {driverName ? `${driverName} · ` : ''}
                  {fmtDateTime(car.requesterNoShow.flaggedAt)}
                  {car.requesterNoShow.waitExtendedAt ? ` · Wait extended ${fmtTime(car.requesterNoShow.waitExtendedAt)}` : ''}
                </span>
              </div>
            )}
            <RequesterDelayLine
              until={assignment?.requesterDelayUntil}
              minutes={assignment?.requesterDelayMinutes}
              askedAt={assignment?.requesterDelayAskedAt}
              releasedAt={assignment?.releasedAt}
              arrivedAt={assignment?.requesterArrivedAt}
              backAtOfficeAt={assignment?.driverBackAtOfficeAt}
            />
            {car.requesterNoShow?.active && canAssign && liveAssignment && status === 'IN_PROGRESS' && (
              <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800">
                <div className="font-semibold">⚠️ Requester no-show — Administration decision needed</div>
                <div className="mt-0.5 text-xs text-red-700">
                  Administration was notified; the driver is waiting. Decide now.
                </div>
                <div className="mt-2 flex flex-wrap items-center gap-2">
                  {!assignment?.departedAt ? (
                    <>
                      <Button variant="ghost" disabled={noShowBusy} onClick={() => void resolveNoShow('WAIT')}>
                        ⏳ Wait +15 min &amp; tell driver
                      </Button>
                      <Button variant="danger" disabled={noShowBusy} onClick={() => setConfirmNoShowEnd(true)}>
                        ⛔ End trip
                      </Button>
                    </>
                  ) : (
                    <span className="text-xs text-red-700">Car already departed — close the trip with the return km.</span>
                  )}
                  <Button variant="ghost" disabled={noShowBusy} onClick={() => void markRequesterArrived()}>
                    ✅ Requester arrived
                  </Button>
                </div>
              </div>
            )}
            <AckLine
              label={selfDrive ? 'Back at office (kilo)' : 'Driver Back at office (kilo)'}
              at={assignment?.driverBackAtOfficeAt ?? car.sharedRide?.backAtOfficeAt}
              by={assignment?.driver?.name ?? car.driver?.name ?? car.sharedRide?.driverName}
              action={
                canUndoBack
                  ? { label: '↩ Undo Back at Office', onClick: () => setConfirmUndoBack(true) }
                  : canOverrideBack
                    ? { label: selfDrive ? '🏁 Back at Office' : '🏁 Override Back', onClick: () => setConfirmKiloOverride('returned') }
                    : null
              }
            />
            <AckLine
              label="Department manager ack"
              at={car.managerAckAt}
              by={car.managerAckBy?.fullName}
              action={canRecordManagerAck ? { label: '👍 Record ack', onClick: () => setConfirmManagerAck(true) } : null}
            />
          </div>
          <p className="text-[11px] text-gray-400 mt-2">
            Ready and Back at office normally wait for the driver's odometer photo + number on Telegram — the override
            records the stage without them and is written to the audit trail. Noted, Depart and the department manager ack
            are recorded by Administration when the driver or manager confirms by phone.
          </p>
        </div>
      )}

      {showAdminControls && (
        <Disclosure title="Administration — plan change">
          <div className="flex flex-wrap gap-2 items-center">
            <Input type="datetime-local" className="!w-56" value={shiftForm.startDate} onChange={(e) => setShiftForm({ ...shiftForm, startDate: e.target.value })} placeholder="New start" />
            <Input type="datetime-local" className="!w-56" value={shiftForm.endDate} onChange={(e) => setShiftForm({ ...shiftForm, endDate: e.target.value })} placeholder="End (optional — keeps duration)" title="Leave empty to keep the trip duration — only the start moves" />
            <Button
              variant="ghost"
              disabled={!shiftForm.startDate}
              onClick={() => setConfirmShift(true)}
            >
              Shift time
            </Button>
            <Button
              variant="danger"
              onClick={() => setConfirmCancel(true)}
            >
              Cancel request
            </Button>
          </div>
          {/* Quick actions — push the WHOLE window forward by a fixed amount.
              Pre-fills the Shift-time fields; the actual move happens on the
              confirmed Shift (availability is checked server-side there, and
              the requester + driver get the change notices). */}
          <div className="flex flex-wrap gap-1.5 items-center mt-2">
            <span className="text-xs text-gray-400 mr-1">Push trip by:</span>
            {[
              { mins: 30, label: '+30 min' },
              { mins: 60, label: '+1 hour' },
              { mins: 180, label: '+3 hours' },
            ].map((q) => (
              <button
                key={q.mins}
                onClick={() => {
                  const s = new Date(car.startDate);
                  const e = new Date(car.endDate);
                  s.setMinutes(s.getMinutes() + q.mins);
                  e.setMinutes(e.getMinutes() + q.mins);
                  const loc = (d: Date) => {
                    const p = (n: number) => String(n).padStart(2, '0');
                    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
                  };
                  setShiftForm({ startDate: loc(s), endDate: loc(e) });
                }}
                className="px-2 py-1 text-xs rounded-full border border-gray-300 bg-white text-gray-600 hover:bg-gold/10 hover:border-gold transition-colors"
              >
                {q.label}
              </button>
            ))}
            <span className="text-xs text-gray-400 ml-1">→ fills the Shift-time fields above, then press Shift time to confirm</span>
          </div>
        </Disclosure>
      )}

      {confirmShift && (
        <ConfirmDialog
          title="Shift time?"
          description={
            <>
              Move this car request to <b>{fmtDateTime(shiftForm.startDate)}</b>
              {shiftForm.endDate
                ? <> → <b>{fmtDateTime(shiftForm.endDate)}</b></>
                : <> (end keeps the original trip duration)</>}. Vehicle availability is checked; the requester will be notified.
            </>
          }
          confirmLabel="Shift time"
          withNote
          onConfirm={async (note) => {
            const ok = await act(() => api(`/cars/requests/${requestId}/admin-shift`, {
              method: 'PATCH',
              body: {
                startDate: new Date(shiftForm.startDate).toISOString(),
                // End optional — empty means "keep the original duration" (server-side)
                ...(shiftForm.endDate ? { endDate: new Date(shiftForm.endDate).toISOString() } : {}),
                comment: note || undefined,
              },
            }));
            if (ok) setConfirmShift(false);
          }}
          onClose={() => setConfirmShift(false)}
        />
      )}

      {confirmNoShowEnd && (
        <ConfirmDialog
          title="End trip — requester no-show?"
          description="The vehicle and driver will be released, the request will be cancelled, and the driver and requester will be notified."
          confirmLabel="End trip"
          variant="danger"
          withNote
          onConfirm={async (note) => {
            const ok = await resolveNoShow('END', note);
            if (ok) setConfirmNoShowEnd(false);
          }}
          onClose={() => setConfirmNoShowEnd(false)}
        />
      )}

      {confirmCancel && (
        <ConfirmDialog
          title="Cancel this car request?"
          description="The assigned vehicle and driver (if any) will be released, and the requester will be notified."
          confirmLabel="Cancel request"
          variant="danger"
          withNote
          onConfirm={async (note) => {
            const ok = await act(() => api(`/cars/requests/${requestId}/admin-cancel`, { method: 'POST', body: { comment: note || undefined } }));
            if (ok) setConfirmCancel(false);
          }}
          onClose={() => setConfirmCancel(false)}
        />
      )}

      {showAssign && (() => {
        // tripStart/tripEnd/busyDrivers come from the unconditional top-level hook call
        const picked = vehicles.find((v) => v.id === assignForm.vehicleId);
        const pickLiveTrip = (id: string) => {
          setShareWithRequestId(id);
          const c = shareCandidates.find((x) => x.requestId === id);
          setAssignForm((f) => ({ ...f, vehicleId: c?.vehicleId ?? '', driverId: c?.driverId ?? '' }));
        };
        // Warnings mirror the server's assign() rule: a substitute type or more
        // passengers than the car seats is allowed, but must be seen first.
        const typeWarning = picked && car.vehicleTypeRequired && car.vehicleTypeRequired !== 'Any'
          && picked.vehicleType && picked.vehicleType !== car.vehicleTypeRequired
          ? `This is a ${picked.vehicleType}; the request asked for ${car.vehicleTypeRequired}.`
          : '';
        // Shared trip uses the server group-total warning; a plain share may use
        // the read-only preview, otherwise keep the ordinary single-request warning.
        const paxWarning = liveShareCandidate
          ? (liveShareCandidate.warning ?? '')
          : share && seatPreview?.warning
            ? seatPreview.warning
            : picked && picked.capacity != null && (car.passengers ?? 1) > picked.capacity
              ? `${car.passengers} passengers exceed ${picked.vehicleNo}'s ${picked.capacity} seats.`
              : '';
        return (
        <div className="border-t border-gray-100 pt-4 mt-4">
          <div className="text-xs font-semibold text-gray-500 uppercase mb-2">Assign vehicle (Administration)</div>
          {/* phones: each control takes the full row, so a 224px box never sits
              half outside a 390px screen */}
          <div className="grid grid-cols-1 gap-2 sm:flex sm:flex-wrap sm:items-center">
            {liveShareCandidate ? (
              <div className="flex w-full flex-wrap items-center gap-2 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs text-emerald-900 sm:w-auto">
                <span>
                  🤝 Joining <b>{liveShareCandidate.docNumber}</b> · {liveShareCandidate.vehicleNo ?? 'vehicle'} · {liveShareCandidate.driverName ?? 'driver'} · {LIVE_STAGE_LABEL[liveShareCandidate.stage]}
                </span>
                <button type="button" className="text-emerald-700 underline" onClick={() => pickLiveTrip('')}>Change</button>
              </div>
            ) : (
              <>
                <Select className="!w-full sm:!w-56" value={assignForm.vehicleId} onChange={(e) => setAssignForm({ ...assignForm, vehicleId: e.target.value })}>
                  <option value="">— Vehicle —</option>
                  {vehicles.filter((v) => (v.status === 'AVAILABLE' || v.status === 'IN_USE') && !v.overdueReturn).map((v) => (
                    <option key={v.id} value={v.id}>
                      {v.vehicleNo} — {v.brandModel} ({v.status}){v.capacity != null ? ` · ${v.capacity} seats` : ''}
                    </option>
                  ))}
                </Select>
                {!selfDrive && (
                <div className="w-full sm:w-56">
                  <SearchPicker
                    items={drivers}
                    value={assignForm.driverId}
                    onChange={(id) => setAssignForm({ ...assignForm, driverId: id })}
                    keyOf={(d) => d.id}
                    label={(d) => d.name}
                    placeholder="Type a driver name…"
                    notFound="No driver matches."
                    isDisabled={(d) =>
                      !!d.absences?.some((a) => new Date(a.startsAt) < tripEnd && new Date(a.endsAt) > tripStart)
                      || (!share && busyDrivers.includes(d.id))
                    }
                    hint={(d) => (busyDrivers.includes(d.id) ? '· on the way (busy)' : d.absences?.some((a) => new Date(a.startsAt) < tripEnd && new Date(a.endsAt) > tripStart) ? '· on planned absence' : undefined)}
                  />
                </div>
                )}
              </>
            )}
            <Button
              disabled={!liveShareCandidate && !assignForm.vehicleId}
              onClick={() => {
                // future booking → confirm the requested date before assigning
                if (tripStart.getTime() > Date.now()) {
                  setConfirmFutureAssign(true);
                  return;
                }
                if (liveShareCandidate) {
                  setConfirmLiveShare(true);
                  return;
                }
                // ⌛ window already ended → warn first (the ride must have happened,
                // otherwise the request should be cancelled/expired, not assigned)
                if (tripEnd.getTime() < Date.now()) {
                  setConfirmAssign(true);
                  return;
                }
                void assignWithWarning();
              }}
            >
              Assign
            </Button>
          </div>
          <div className="mt-2">
            <label htmlFor="car-assign-instruction" className="block text-xs text-gray-500 mb-1">
              Trip instructions for driver (optional)
            </label>
            <textarea
              id="car-assign-instruction"
              rows={2}
              maxLength={1000}
              value={assignForm.tripInstruction}
              onChange={(e) => setAssignForm({ ...assignForm, tripInstruction: e.target.value })}
              placeholder="e.g. Pick up documents at gate 2, call the requester before arriving"
              className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm focus:border-gold focus:outline-none focus:ring-1 focus:ring-gold/40"
            />
            <p className="mt-1 text-[11px] text-gray-400">
              Shown on the driver’s Telegram assignment card. You can edit it later in Car Request Details.
            </p>
          </div>
          {/* Self-drive choice — the requester may have picked it, or the desk
              sets it here for a request that never carried it (audit-logged). */}
          <label className="flex items-center gap-2 mt-2 text-xs text-gray-500 cursor-pointer">
            <input
              type="checkbox"
              checked={selfDrive}
              onChange={(e) => setSelfDrive(e.target.checked)}
              className="h-3.5 w-3.5 rounded border-gray-300 text-gold focus:ring-gold/50"
            />
            No company driver (self-drive) — the requester drives
          </label>
          {(typeWarning || paxWarning) && (
            <div className="mt-2 space-y-1 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800" role="status">
              {typeWarning && <div>⚠ {typeWarning} Assign only if this substitute is intended.</div>}
              {paxWarning && <div>⚠ {paxWarning}</div>}
            </div>
          )}
          {/* Shared trip (convoy): same car+driver as an overlapping request.
              The overlap error only appears WITHOUT the flag — with it, the
              group is stamped server-side and the driver sees both riders. */}
          <label className="flex items-center gap-2 mt-2 text-xs text-gray-500 cursor-pointer">
            <input
              type="checkbox"
              checked={share}
              onChange={(e) => {
                setShare(e.target.checked);
                if (!e.target.checked) setShareWithRequestId('');
              }}
              className="h-3.5 w-3.5 rounded border-gray-300 text-gold focus:ring-gold/50"
            />
            Same car &amp; driver as another trip (shared ride — pick the vehicle and the driver of the trip you are joining)
          </label>
          {share && !selfDrive && car.status === 'APPROVED' && (
            <div className="mt-2 rounded-lg border border-gray-200 bg-gray-50 px-3 py-2">
              <label htmlFor="car-live-share-trip" className="block text-xs font-medium text-gray-600 mb-1">
                Join a live trip (on the road or ready — optional)
              </label>
              {shareCandidates.length === 0 ? (
                <p className="text-[11px] text-gray-500">
                  No live trip is open to join now. Pick a vehicle and driver for an ordinary shared trip.
                </p>
              ) : (
                <>
                  <Select
                    id="car-live-share-trip"
                    className="!w-full sm:!w-96"
                    value={shareWithRequestId}
                    onChange={(e) => pickLiveTrip(e.target.value)}
                  >
                    <option value="">— Pick a live trip to join —</option>
                    {shareCandidates.map((c) => (
                      <option key={c.requestId} value={c.requestId}>
                        {c.docNumber} — {c.destination} · {c.vehicleNo ?? '—'} · {c.driverName ?? '—'} ({LIVE_STAGE_LABEL[c.stage]})
                      </option>
                    ))}
                  </Select>
                  <p className="mt-1 text-[11px] text-gray-500">
                    Joining uses this trip’s car and driver, inherits its Noted / Ready / Depart stamps and start odometer,
                    and both trips close together with “Back at Office — BOTH trips”.
                  </p>
                </>
              )}
            </div>
          )}
        </div>
        );
      })()}

      {confirmAssign && (
        <ConfirmDialog
          title="Trip window already ended"
          description={
            <>
              The trip window <b>{fmtDateTime(tripStart)} → {fmtDateTime(tripEnd)}</b> is already in the past.
              Assign anyway only if the ride really happened (or will still happen as planned) — otherwise cancel it
              or let the24-hour auto-expire close it.
            </>
          }
          confirmLabel="Assign anyway"
          onConfirm={async () => {
            const ok = await assignWithWarning();
            if (ok) setConfirmAssign(false);
          }}
          onClose={() => setConfirmAssign(false)}
        />
      )}

      {confirmFutureAssign && (
        <ConfirmDialog
          title="Assign vehicle for future trip?"
          description={
            <>
              This trip was requested for{' '}
              <b>{fmtDateTime(car.startDate)} → {fmtDateTime(car.endDate)}</b>.
              {assignForm.vehicleId && (
                <> Vehicle: <b>{vehicles.find((v) => v.id === assignForm.vehicleId)?.vehicleNo ?? 'selected vehicle'}</b>.</>
              )}
              {' '}Do you want to assign it now?
            </>
          }
          confirmLabel="Assign vehicle"
          onConfirm={async () => {
            if (liveShareCandidate) {
              setConfirmFutureAssign(false);
              setConfirmLiveShare(true);
              return;
            }
            const ok = await assignWithWarning();
            if (ok) setConfirmFutureAssign(false);
          }}
          onClose={() => setConfirmFutureAssign(false)}
        />
      )}

      {confirmLiveShare && liveShareCandidate && (
        <ConfirmDialog
          title="Share this live trip?"
          description={
            <>
              Join <b>{liveShareCandidate.docNumber}</b> ({liveShareCandidate.vehicleNo ?? 'vehicle'} · {liveShareCandidate.driverName ?? 'driver'}).
              This request will use the same car and driver, inherit the trip’s Noted / Ready / Depart stamps and start
              odometer, and both trips will close together with “Back at Office — BOTH trips”.
              Confirm this request’s pickup is on the trip’s route.
            </>
          }
          confirmLabel="Share live trip"
          onConfirm={async () => {
            const ok = await assignWithWarning();
            if (ok) {
              setConfirmLiveShare(false);
              setShare(false);
              setShareWithRequestId('');
            }
          }}
          onClose={() => setConfirmLiveShare(false)}
        />
      )}

      {waitingReplacement && liveAssignment && (
        <div className="mb-3 rounded-lg border border-red-200 bg-red-50 px-3 py-3">
          <div className="text-sm font-semibold text-red-700">Waiting replacement</div>
          <p className="text-xs text-red-700 mt-0.5">
            {liveAssignment.issueReason || 'Issue reported'}
            {liveAssignment.issueLocation ? ` — ${liveAssignment.issueLocation}` : ''}
            {liveAssignment.endOdoKm != null ? ` · End odometer: ${liveAssignment.endOdoKm.toLocaleString()} km` : ''}
            {car.vehicle?.vehicleNo ? ` · ${car.vehicle.vehicleNo} goes under maintenance when a replacement is assigned.` : ''}
            {' '}Assign a replacement car or mark the request INCOMPLETE below.
          </p>
          {canAssign && canSeeFleet && (
            <div className="mt-2 flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center">
              <Select
                className="!w-full sm:!w-56"
                value={replacementForm.vehicleId}
                onChange={(e) => setReplacementForm({ ...replacementForm, vehicleId: e.target.value, driverId: replacementForm.driverId || car.driver?.id || '' })}
              >
                <option value="">— Replacement vehicle —</option>
                {vehicles
                  .filter((v) => (v.status === 'AVAILABLE' || v.status === 'IN_USE') && !v.overdueReturn && v.id !== car.vehicle?.id)
                  .map((v) => (
                    <option key={v.id} value={v.id}>{v.vehicleNo} — {v.brandModel}</option>
                  ))}
              </Select>
              <div className="w-full sm:w-56">
                <SearchPicker
                  items={drivers.filter((d) => d.status === 'AVAILABLE' || d.id === car.driver?.id)}
                  value={replacementForm.driverId}
                  onChange={(id) => setReplacementForm({ ...replacementForm, driverId: id })}
                  keyOf={(d) => d.id}
                  label={(d) => d.name}
                  placeholder="Replacement driver…"
                  notFound="No driver matches."
                />
              </div>
              <Button disabled={!replacementForm.vehicleId} onClick={() => setConfirmReplacement(true)}>
                Assign replacement
              </Button>
            </div>
          )}
        </div>
      )}

      {waitingHandover && liveAssignment && (
        <div className="mb-3 rounded-lg border border-amber-200 bg-amber-50 px-3 py-3">
          <div className="text-sm font-semibold text-amber-800">Waiting handover</div>
          <p className="text-xs text-amber-800 mt-0.5">
            {car.driver?.name ? `${car.driver.name} → ` : ''}{liveAssignment.driver?.name ?? 'new driver'}.
            {' '}The previous driver taps <b>Hand Over</b> on Telegram; the new driver taps <b>Take Over</b> and sends the handover odometer + photo.
            {' '}If the previous driver cannot tap Hand Over, Administration can confirm once the handover odometer is recorded.
          </p>
          {canAssign && (
            <div className="mt-2 flex flex-wrap gap-2">
              <Button onClick={() => setConfirmHandover(true)}>Confirm handover (Admin)</Button>
            </div>
          )}
        </div>
      )}

      {oldLegs.length > 0 && (
        <div className="mb-3 space-y-2">
          {oldLegs.map((leg) => (
            <div key={leg.id} className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="text-sm font-semibold text-amber-900">↩ Old leg returning</div>
                <span className="rounded-full border border-amber-300 bg-white px-2 py-0.5 text-[11px] font-medium text-amber-800">
                  {leg.status === 'RETURNING' ? 'Returning to office' : 'Back at office'}
                </span>
              </div>
              <p className="mt-1 text-xs text-amber-900">
                Old vehicle: <b>{leg.vehicle?.vehicleNo ?? '—'}</b>
                {leg.vehicle?.brandModel ? ` (${leg.vehicle.brandModel})` : ''}
                {' · '}Old driver: <b>{leg.driver?.name ?? '—'}</b>
              </p>
              <div className="mt-1 grid grid-cols-1 gap-x-4 gap-y-0.5 text-[11px] text-amber-800 sm:grid-cols-2">
                <span>Noted: {leg.driverNotedAt ? fmtDateTime(leg.driverNotedAt) : '—'}</span>
                <span>Ready: {leg.driverArrivedAt ? fmtDateTime(leg.driverArrivedAt) : '—'}</span>
                <span>Depart: {leg.departedAt ? fmtDateTime(leg.departedAt) : '—'}</span>
                <span>Back at Office: {leg.driverBackAtOfficeAt ? fmtDateTime(leg.driverBackAtOfficeAt) : '—'}</span>
              </div>
              {leg.startOdoKm != null && (
                <div className="mt-1 text-[11px] text-amber-800">Start odometer: {leg.startOdoKm.toLocaleString()} km</div>
              )}
              {(leg.endOdoKm != null || leg.endOdoPhoto) && (
                <div className="mt-2 text-xs text-amber-900">
                  {leg.endOdoKm != null ? <>End odometer: <b>{leg.endOdoKm.toLocaleString()} km</b></> : null}
                  {leg.endOdoPhoto && (
                    <div>
                      <LegEndOdoPhoto legId={leg.id} />
                    </div>
                  )}
                </div>
              )}
              {leg.status === 'RETURNING' && canAssign && (
                <div className="mt-2">
                  <Button
                    variant="ghost"
                    onClick={() => {
                      setOverrideLegId(leg.id);
                      setOverrideKm(leg.startOdoKm != null ? String(leg.startOdoKm) : '');
                      setOverrideFile(null);
                    }}
                  >
                    Override old leg Back at Office
                  </Button>
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      {(canManageAssignment || canChangeDriverHandover || canUndoChange) && canSeeFleet && (() => {
        // tripStart/tripEnd/busyDrivers come from the unconditional top-level hook call
        return (
        <Disclosure title={isVehicleDriverSwap ? 'Change vehicle + driver (after departure)' : canSwapVehicleDriver ? 'Change vehicle / driver (swap or handover)' : 'Change vehicle / driver'}>
          <div className="grid grid-cols-1 gap-2 sm:flex sm:flex-wrap sm:items-center">
            <Select className="!w-full sm:!w-56" value={reassignForm.vehicleId} onChange={(e) => setReassignForm({ ...reassignForm, vehicleId: e.target.value, driverId: e.target.value === reassignForm.driverId ? '' : reassignForm.driverId })}>
              <option value="">— Vehicle —</option>
              {vehicles
                .filter((v) => ((v.status === 'AVAILABLE' || v.status === 'IN_USE') && !v.overdueReturn) || v.id === car.vehicle?.id)
                .map((v) => (
                  <option key={v.id} value={v.id}>{v.vehicleNo} — {v.brandModel}{v.id === car.vehicle?.id ? ' (current)' : ''}</option>
                ))}
            </Select>
            <div className="w-full sm:w-56">
              <SearchPicker
                items={drivers.filter((d) => d.status === 'AVAILABLE' || d.id === car.driver?.id)}
                value={reassignForm.driverId}
                onChange={(id) => setReassignForm({ ...reassignForm, driverId: id })}
                keyOf={(d) => d.id}
                label={(d) => d.name}
                placeholder="Type a driver name…"
                notFound="No driver matches."
                isDisabled={(d) =>
                  (busyDrivers.includes(d.id) && d.id !== car.driver?.id)
                  || (d.id !== car.driver?.id && !!d.absences?.some((a) => new Date(a.startsAt) < tripEnd && new Date(a.endsAt) > tripStart))
                }
                hint={(d) => (d.id === car.driver?.id ? '· current' : busyDrivers.includes(d.id) ? '· on the way (busy)' : undefined)}
              />
            </div>
            <Button
              variant="ghost"
              disabled={!reassignForm.vehicleId || (reassignForm.vehicleId === car.vehicle?.id && (reassignForm.driverId || '') === (car.driver?.id || ''))}
              onClick={() => void openReassignConfirm()}
            >
              Change assignment
            </Button>
          </div>
          {canUndoChange && car?.canUndoChange && (
            <div className="mt-2 rounded-md border border-emerald-200 bg-emerald-50 px-2.5 py-2 text-xs text-emerald-900">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span>
                  Latest change can be undone: restore <b>{car.canUndoChange.oldVehicleNo ?? '—'}</b>
                  {car.canUndoChange.oldDriverName ? <> / <b>{car.canUndoChange.oldDriverName}</b></> : null}
                  {' '}in place of {car.canUndoChange.newVehicleNo ?? '—'}
                  {car.canUndoChange.newDriverName ? ` / ${car.canUndoChange.newDriverName}` : ''}.
                </span>
                <Button variant="ghost" onClick={() => setConfirmUndoChange(true)}>
                  ↩ Undo last driver/vehicle change
                </Button>
              </div>
            </div>
          )}
          {pendingReadyCanClear && (
            <div className="mt-2 rounded-md border border-amber-200 bg-amber-50 px-2.5 py-2 text-xs text-amber-800">
              <b>Clear pending Ready first</b> — the driver tapped Ready and the departure km/photo is not recorded yet.
              Change vehicle / driver stays blocked until you clear it.
              <div className="mt-1">
                <ClearPendingReadyButton requestId={requestId} onCleared={() => load()} />
              </div>
            </div>
          )}
          {!pendingReadyCanClear && rideOutNeedsReturnKm && (
            <p className="text-xs text-amber-700 mt-2">
              {canSwapVehicleDriver
                ? 'Ride is still out — you can change both vehicle and driver: the old car and old driver return to office, and the new car and new driver start fresh. You can also change only the driver with the same vehicle (Hand Over / Take Over). Otherwise close it with the return km.'
                : 'Start odometer is recorded — only a new driver can take over the same vehicle (Take Over). Otherwise close it with the return km instead of changing the car or driver.'}
            </p>
          )}
          <p className="text-xs text-gray-400 mt-1.5">
            The previous driver gets a Telegram notice that the trip is no longer theirs; the new driver gets the route message; the requester is notified.
          </p>
          <label className="flex items-center gap-2 mt-2 text-xs text-gray-500 cursor-pointer">
            <input
              type="checkbox"
              checked={selfDrive}
              onChange={(e) => setSelfDriveAfterAssign(e.target.checked)}
              className="h-3.5 w-3.5 rounded border-gray-300 text-gold focus:ring-gold/50"
            />
            No company driver (self-drive) — the requester drives
            {car.driver?.name ? ` (takes ${car.driver.name} off this trip)` : ''}
          </label>
        </Disclosure>
        );
      })()}

      {canManageAssignment && (
        <div className="border-t border-gray-100 pt-4 mt-4">
          <Button variant="danger" onClick={() => setConfirmRelease(true)}>
            Release assignment
          </Button>
        </div>
      )}

      {canAssign && status === 'IN_PROGRESS' && (
        <div className="border-t border-gray-100 pt-4 mt-4 flex flex-wrap gap-2">
          {canReportIssue && (
            <Button variant="danger" onClick={() => { setIssueForm({ location: '', endOdoKm: '', file: null }); setConfirmReportIssue(true); }}>
              Report issue
            </Button>
          )}
          <Button variant="danger" onClick={() => setConfirmIncomplete(true)}>
            Mark INCOMPLETE (no replacement car)
          </Button>
        </div>
      )}

      {confirmReportIssue && (
        <ConfirmDialog
          title="Report a breakdown / issue?"
          description={
            <>
              Moves this trip to <b>Waiting replacement</b> and stops the current driver's card. Administration can then
              assign a replacement car or mark the request INCOMPLETE. Use this when the driver phoned in a breakdown.
            </>
          }
          confirmLabel="Report issue"
          noteRequired
          notePlaceholder="What happened? (required)"
          onConfirm={async (note) => {
            const endOdoText = issueForm.endOdoKm.trim();
            const locationText = issueForm.location.trim();
            const hasPhoto = !!issueForm.file;
            if (endOdoText && !hasPhoto) throw new Error('Attach the odometer photo for the end odometer.');
            if (!endOdoText && hasPhoto) throw new Error('Enter the car A end odometer with its photo.');
            if (endOdoText) {
              const km = Number(endOdoText);
              if (!Number.isInteger(km) || km < 0) throw new Error('Enter the car A end odometer as whole kilometres.');
            }
            const fd = new FormData();
            fd.append('reason', note.trim());
            if (locationText) fd.append('location', locationText);
            if (endOdoText) fd.append('endOdoKm', endOdoText);
            if (issueForm.file) fd.append('file', issueForm.file);
            const res = await fetch(`/api/cars/requests/${requestId}/report-issue`, {
              method: 'POST',
              headers: { Authorization: `Bearer ${getToken() ?? ''}` },
              body: fd,
            });
            if (!res.ok) {
              const body = await res.json().catch(() => ({}));
              const msg = Array.isArray(body?.message) ? body.message.join(', ') : body?.message;
              throw new Error(msg || `Could not report issue (${res.status})`);
            }
            setConfirmReportIssue(false);
            load();
            toast('Issue reported — waiting for replacement');
          }}
          onClose={() => setConfirmReportIssue(false)}
        >
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <div>
              <label htmlFor="car-issue-location" className="block text-xs text-gray-500 mb-1">Location</label>
              <Input
                id="car-issue-location"
                value={issueForm.location}
                onChange={(e) => setIssueForm({ ...issueForm, location: e.target.value })}
                placeholder="Where did it break down?"
              />
            </div>
            <div>
              <label htmlFor="car-issue-end-odo" className="block text-xs text-gray-500 mb-1">Car A end odometer (km)</label>
              <Input
                id="car-issue-end-odo"
                type="number"
                min={0}
                value={issueForm.endOdoKm}
                onChange={(e) => setIssueForm({ ...issueForm, endOdoKm: e.target.value })}
                placeholder="End odometer"
              />
            </div>
            <div className="sm:col-span-2">
              <label htmlFor="car-issue-photo" className="block text-xs text-gray-500 mb-1">Odometer photo</label>
              <input
                id="car-issue-photo"
                type="file"
                accept="image/jpeg,image/png,image/webp"
                onChange={(e) => setIssueForm({ ...issueForm, file: e.target.files?.[0] ?? null })}
                className="block w-full text-xs text-gray-600 file:mr-2 file:rounded file:border-0 file:bg-gray-100 file:px-2 file:py-1 file:text-xs file:text-gray-700"
              />
              <p className="mt-1 text-[11px] text-gray-400">Location is optional. If you enter the end odometer, the odometer photo is required.</p>
            </div>
          </div>
        </ConfirmDialog>
      )}

      {confirmReplacement && (
        <ConfirmDialog
          title="Assign replacement car?"
          description={
            <>
              <b>{car.vehicle?.vehicleNo ?? 'The old car'}</b> goes <b>UNDER_MAINTENANCE</b>.
              {' '}<b>{vehicles.find((v) => v.id === replacementForm.vehicleId)?.vehicleNo}</b> takes this trip with a fresh
              driver card and odometer cycle. The previous leg stays in the request history.
            </>
          }
          confirmLabel="Assign replacement"
          onConfirm={async () => {
            try {
              await api(`/cars/requests/${requestId}/assign-replacement`, {
                method: 'POST',
                body: {
                  vehicleId: replacementForm.vehicleId,
                  driverId: replacementForm.driverId || undefined,
                  reason: 'Replacement for reported issue',
                },
              });
            } catch (e) {
              throw dialogError(e);
            }
            setConfirmReplacement(false);
            setReplacementForm({ vehicleId: '', driverId: '' });
            load();
            toast('Replacement car assigned');
          }}
          onClose={() => setConfirmReplacement(false)}
        />
      )}

      {confirmRelease && (
        <ConfirmDialog
          title="Release this assignment?"
          description={
            <>
              {car.vehicle ? <><b>{car.vehicle.vehicleNo}</b> and its driver</> : 'The car and driver'} go back to the pool,
              and the request returns to APPROVED so a different car can be assigned. The requester is notified. Use
              “Cancel request” instead if the trip is not needed at all.
            </>
          }
          confirmLabel="Release"
          variant="danger"
          onConfirm={async () => {
            const ok = await act(() => api(`/cars/requests/${requestId}/release`, { method: 'POST' }));
            if (ok) {
              setConfirmRelease(false);
              toast('Assignment released — the car is back in the pool');
            }
          }}
          onClose={() => setConfirmRelease(false)}
        />
      )}

      {confirmNoted && assignment && (
        <ConfirmDialog
          title="Record the driver's Noted?"
          description={
            <>
              Stamps <b>{assignment.driver?.name ?? car.driver?.name ?? 'the driver'}</b> as having acknowledged this
              assignment — the same stamp the driver's Telegram <b>✓ Noted</b> button makes, and the requester is told.
              Record it only when the driver really confirmed.
            </>
          }
          confirmLabel="Record Noted"
          onConfirm={async () => {
            await api('/cars/assignments/simulate-ack', {
              method: 'POST',
              body: { assignmentId: assignment.id, action: 'noted' },
            });
            setConfirmNoted(false);
            toast('Noted recorded — driver acknowledged the assignment');
            load();
          }}
          onClose={() => setConfirmNoted(false)}
        />
      )}

      {confirmDepart && assignment && (
        <ConfirmDialog
          title="Record the driver's Depart?"
          description={
            <>
              Stamps <b>{assignment.driver?.name ?? car.driver?.name ?? 'the driver'}</b> as departed — the same stamp
              the driver's Telegram <b>Depart</b> button makes, and the requester gets the ETA card. Record it only
              when the driver really departed.
            </>
          }
          confirmLabel="Record Depart"
          onConfirm={async () => {
            await api('/cars/assignments/simulate-ack', {
              method: 'POST',
              body: { assignmentId: assignment.id, action: 'depart' },
            });
            setConfirmDepart(false);
            toast('Depart recorded — requester ETA card sent');
            load();
          }}
          onClose={() => setConfirmDepart(false)}
        />
      )}

      {confirmKiloOverride && assignment && (
        <ConfirmDialog
          title={confirmKiloOverride === 'arrived' ? 'Record Ready without the Kilo?' : 'Record Back at office without the Kilo?'}
          description={
            <>
              {confirmKiloOverride === 'arrived'
                ? 'Stamps Ready and tells the requester the car is ready'
                : 'Stamps Back at office, frees the car and closes the request'}
              {' '}
              {selfDrive ? (
                'for this self-drive trip even though the odometer photo'
              ) : (
                <>
                  for <b>{assignment.driver?.name ?? car.driver?.name ?? 'the driver'}</b> even though the odometer photo
                </>
              )}
              and number were never recorded. This is the exception, not the rule — it is recorded in the audit log as an
              override, and the trip keeps its missing reading for the usage report.
            </>
          }
          confirmLabel="Override & record"
          onConfirm={async () => {
            const action = confirmKiloOverride;
            await api('/cars/assignments/simulate-ack', {
              method: 'POST',
              body: { assignmentId: assignment.id, action, override: true },
            });
            setConfirmKiloOverride(null);
            toast('Recorded without the Kilo — logged in the audit trail');
            load();
          }}
          onClose={() => setConfirmKiloOverride(null)}
        />
      )}

      {confirmUndoBack && (
        <ConfirmDialog
          title="Undo Back at Office?"
          description={
            <>
              Clears the <b>Back at Office</b> stamp (driver tap or Administration override) and puts the
              vehicle and driver back on this trip. The request stays open and the return odometer is still required.
              A reason is required; this is logged in the audit trail.
            </>
          }
          confirmLabel="Undo Back at Office"
          noteRequired
          notePlaceholder="Reason (required) — logged in the audit trail"
          onConfirm={async (note) => {
            if (!note || !note.trim()) throw new Error('A reason is required to undo Back at Office');
            try {
              await api(`/cars/requests/${requestId}/undo-back`, {
                method: 'POST',
                body: { reason: note.trim() },
              });
            } catch (e) {
              throw dialogError(e);
            }
            setConfirmUndoBack(false);
            toast('Back at Office undone — request is back on the road');
            load();
          }}
          onClose={() => setConfirmUndoBack(false)}
        />
      )}

      {confirmUndoChange && (
        <ConfirmDialog
          title="Undo last driver/vehicle change?"
          description={
            <>
              Cancels the current new leg/card and restores <b>{car?.canUndoChange?.oldVehicleNo ?? '—'}</b>
              {car?.canUndoChange?.oldDriverName ? <> / <b>{car.canUndoChange.oldDriverName}</b></> : null}
              {' '}in place of <b>{car?.canUndoChange?.newVehicleNo ?? '—'}</b>
              {car?.canUndoChange?.newDriverName ? <> / <b>{car.canUndoChange.newDriverName}</b></> : null}.
              The cancelled leg stays in history and the undo is written to the audit trail. A reason is required.
            </>
          }
          confirmLabel="Undo change"
          noteRequired
          notePlaceholder="Reason (required) — logged in the audit trail"
          onConfirm={async (note) => {
            const reason = note?.trim() ?? '';
            if (!reason) throw new Error('A reason is required to undo the driver/vehicle change');
            try {
              await api(`/cars/requests/${requestId}/undo-change`, {
                method: 'POST',
                body: { reason },
              });
            } catch (e) {
              throw dialogError(e);
            }
            setConfirmUndoChange(false);
            setReassignForm({ vehicleId: '', driverId: '' });
            toast('Driver/vehicle change undone — previous assignment restored');
            load();
          }}
          onClose={() => setConfirmUndoChange(false)}
        />
      )}

      {confirmManagerAck && (
        <ConfirmDialog
          title="Record the department manager's acknowledgement?"
          description={
            <>
              Stamps the <b>Department manager ack</b> for this car request — an FYI only (it never blocks the trip) and
              a different stamp from the driver's Noted. Use it when the manager confirmed by phone.
            </>
          }
          confirmLabel="Record ack"
          onConfirm={async () => {
            await api(`/cars/requests/${requestId}/manager-ack`, { method: 'POST' });
            setConfirmManagerAck(false);
            toast('Department manager ack recorded');
            load();
          }}
          onClose={() => setConfirmManagerAck(false)}
        />
      )}

      {confirmReassign && (
        <ConfirmDialog
          title={isVehicleDriverSwap ? 'Change vehicle + driver?' : 'Change vehicle / driver?'}
          description={
            <>
              {isVehicleDriverSwap ? (
                <>
                  Change after departure: the old car <b>{car.vehicle?.vehicleNo ?? '—'}</b>
                  {car.driver?.name ? <> and old driver <b>{car.driver.name}</b></> : null} return to office on the old leg.
                  The new car <b>{vehicles.find((v) => v.id === reassignForm.vehicleId)?.vehicleNo ?? '—'}</b>
                  {reassignForm.driverId && <> and new driver <b>{drivers.find((d) => d.id === reassignForm.driverId)?.name ?? '—'}</b></>} start fresh (Noted → Ready → Depart → Back at Office).
                  Both old and new legs must close before the request is complete.
                  <div className="mt-2 rounded-md border border-emerald-200 bg-emerald-50 px-2.5 py-2 text-xs text-emerald-800">
                    Old car/driver returns to office; new car/driver starts fresh. The requester is told about the change.
                  </div>
                </>
              ) : (
                <>
                  Switch this trip to <b>{vehicles.find((v) => v.id === reassignForm.vehicleId)?.vehicleNo}</b>
                  {reassignForm.driverId && <> with driver <b>{drivers.find((d) => d.id === reassignForm.driverId)?.name}</b></>}.
                  The current driver{car.driver?.name ? ` (${car.driver.name})` : ''} will be notified on Telegram that the trip is no longer theirs, and the requester will be told about the change.
                </>
              )}
              {reassignImpact && reassignImpact.sharedWith.length > 0 && (
                <div className="mt-2 rounded-md border border-purple-200 bg-purple-50 px-2.5 py-2 text-xs text-purple-800">
                  <b>Shared group split:</b> this trip shares a car/driver with{' '}
                  {reassignImpact.sharedWith.map((r) => r.docNumber ?? r.requestId).join(', ')}. Changing this request splits the group; the other request(s) stay on the original leg.
                </div>
              )}
              {reassignImpact && reassignImpact.affectedTrips.length > 0 && (
                <div className="mt-2 rounded-md border border-amber-200 bg-amber-50 px-2.5 py-2 text-xs text-amber-800">
                  <b>Affected trips:</b> no automatic reassignment — Administration decides:
                  <ul className="mt-1 list-disc pl-4">
                    {reassignImpact.affectedTrips.map((t) => (
                      <li key={t.requestId}>
                        {t.docNumber ?? t.requestId}
                        {t.driverName ? ` · ${t.driverName}` : ''}{t.vehicleNo ? ` · ${t.vehicleNo}` : ''} · {fmtDateTime(t.startDate)} → {fmtDateTime(t.endDate)}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              {reassignImpact?.driverConflict && (
                <div className="mt-2 text-xs text-amber-800">
                  Driver clash: {reassignImpact.driverConflict.docNumber ?? 'another trip'} ({fmtDateTime(reassignImpact.driverConflict.startDate)} → {fmtDateTime(reassignImpact.driverConflict.endDate)}).
                </div>
              )}
              {reassignImpact?.seatCapacity?.warning && (
                <div className="mt-2 rounded-md border border-amber-200 bg-amber-50 px-2.5 py-2 text-xs text-amber-800" role="status">
                  ⚠ {reassignImpact.seatCapacity.warning}. Change only if this vehicle is intended.
                </div>
              )}
            </>
          }
          confirmLabel={isVehicleDriverSwap ? 'Change vehicle + driver' : 'Change assignment'}
          noteRequired
          notePlaceholder={isVehicleDriverSwap ? 'Reason for changing the vehicle and driver (required)' : 'Reason for changing the vehicle or driver (required)'}
          onConfirm={async (note) => {
            try {
              await api(`/cars/requests/${requestId}/reassign`, {
                method: 'POST',
                body: {
                  vehicleId: reassignForm.vehicleId,
                  driverId: reassignForm.driverId || undefined,
                  reason: note.trim(),
                  ...(reassignImpact && reassignImpact.sharedWith.length > 0 ? { confirmSharedSplit: true } : {}),
                },
              });
            } catch (e) {
              throw dialogError(e);
            }
            setConfirmReassign(false);
            setReassignImpact(null);
            setReassignForm({ vehicleId: '', driverId: '' });
            load();
            toast(isVehicleDriverSwap ? 'Vehicle and driver changed' : 'Assignment changed');
          }}
          onClose={() => setConfirmReassign(false)}
        />
      )}

      {overrideLegId && (
        <ConfirmDialog
          title="Override old leg Back at Office?"
          description={
            <>
              Close the old returning leg manually. Enter the old car’s return odometer and a reason. The old car and driver become free only after this is recorded.
            </>
          }
          confirmLabel="Record old leg return"
          noteRequired
          notePlaceholder="Reason for Administration override (required)"
          onConfirm={async (note) => {
            const kmText = overrideKm.trim();
            if (!/^\d+$/.test(kmText)) throw new Error('Enter the old car return odometer as whole kilometres');
            const reason = note.trim();
            if (!reason) throw new Error('A reason is required for the old-leg override');
            const fd = new FormData();
            fd.append('endOdoKm', kmText);
            fd.append('reason', reason);
            if (overrideFile) fd.append('file', overrideFile);
            const res = await fetch(`/api/cars/legs/${overrideLegId}/return`, {
              method: 'POST',
              headers: { Authorization: `Bearer ${getToken() ?? ''}` },
              body: fd,
            });
            if (!res.ok) {
              const body = await res.json().catch(() => ({}));
              const msg = Array.isArray(body?.message) ? body.message.join(', ') : body?.message;
              throw new Error(msg || `Could not record old leg return (${res.status})`);
            }
            setOverrideLegId(null);
            setOverrideFile(null);
            setOverrideKm('');
            load();
            toast('Old leg Back at Office recorded');
          }}
          onClose={() => {
            setOverrideLegId(null);
            setOverrideFile(null);
            setOverrideKm('');
          }}
        >
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <div>
              <label htmlFor="car-old-leg-end-odo" className="block text-xs text-gray-500 mb-1">End odometer (km) *</label>
              <Input
                id="car-old-leg-end-odo"
                type="number"
                min={0}
                value={overrideKm}
                onChange={(e) => setOverrideKm(e.target.value)}
              />
            </div>
            <div>
              <label htmlFor="car-old-leg-photo" className="block text-xs text-gray-500 mb-1">Odometer photo (optional)</label>
              <input
                id="car-old-leg-photo"
                type="file"
                accept="image/*"
                onChange={(e) => setOverrideFile(e.target.files?.[0] ?? null)}
                className="block w-full text-xs text-gray-600 file:mr-2 file:rounded-md file:border-0 file:bg-gray-100 file:px-2 file:py-1 file:text-xs file:text-gray-700"
              />
            </div>
          </div>
        </ConfirmDialog>
      )}

      {confirmIncomplete && (
        <ConfirmDialog
          title="Mark this request INCOMPLETE?"
          description={
            <>
              Use this when no replacement car is available. The request closes as <b>INCOMPLETE</b>, the assigned
              car/driver are released, and the reason is written to the audit trail. Only Administration can close it.
            </>
          }
          confirmLabel="Mark INCOMPLETE"
          variant="danger"
          noteRequired
          notePlaceholder="Reason (required) — why no replacement car is available"
          onConfirm={async (note) => {
            try {
              await api(`/cars/requests/${requestId}/incomplete`, { method: 'POST', body: { reason: note.trim() } });
            } catch (e) {
              throw dialogError(e);
            }
            setConfirmIncomplete(false);
            load();
            toast('Request marked INCOMPLETE');
          }}
          onClose={() => setConfirmIncomplete(false)}
        />
      )}

      {confirmHandover && (
        <ConfirmDialog
          title="Confirm driver handover?"
          description={
            <>
              Confirms the handover for Administration when the previous driver could not tap Hand Over. The trip is handed to{' '}
              <b>{liveAssignment?.driver?.name ?? 'the new driver'}</b> and returns to <b>STARTED</b> from the handover odometer.
            </>
          }
          confirmLabel="Confirm handover"
          noteRequired
          notePlaceholder="Reason (required) — why Administration is confirming the handover"
          onConfirm={async (note) => {
            try {
              await api(`/cars/requests/${requestId}/confirm-handover`, { method: 'POST', body: { reason: note.trim() } });
            } catch (e) {
              throw dialogError(e);
            }
            setConfirmHandover(false);
            load();
            toast('Handover confirmed — trip continues with the new driver');
          }}
          onClose={() => setConfirmHandover(false)}
        />
      )}

      {confirmSelfDrive && (
        <ConfirmDialog
          title="Mark this trip self-drive?"
          description={
            <>
              The request becomes <b>No company driver</b> and <b>{car.driver?.name ?? 'the assigned driver'}</b> comes
              off this trip. The car stays assigned, the driver gets a Telegram notice, and the requester is notified.
              Administration records the departure and return readings.
            </>
          }
          confirmLabel="Self-drive — remove the driver"
          noteRequired
          notePlaceholder="Reason for switching to self-drive (required)"
          onConfirm={async (note) => {
            const ok = await act(() => api(`/cars/requests/${requestId}/reassign`, {
              method: 'POST',
              body: { vehicleId: car.vehicle?.id, driverId: undefined, reason: note.trim() },
            }));
            if (ok) await act(() => api(`/cars/requests/${requestId}/admin-edit`, { method: 'PATCH', body: { driverRequired: false } }));
            setConfirmSelfDrive(false);
          }}
          onClose={() => setConfirmSelfDrive(false)}
        />
      )}

      {closeOpen && (
        <CloseTripModal
          requestId={requestId}
          vehicleNo={car.vehicle?.vehicleNo}
          departureKm={departureKm}
          onClose={() => setCloseOpen(false)}
          onClosed={() => { setCloseOpen(false); load(); }}
        />
      )}

      {canManageAssignment && (
        <div className="border-t border-gray-100 pt-4 mt-4">
          <div className="text-xs font-semibold text-gray-500 uppercase mb-2">Start trip</div>
          <div className="flex gap-2 items-center">
            <Input className="!w-48" type="number" min={0} placeholder="Start odometer (km)" value={tripForm.startMileage} onChange={(e) => setTripForm({ ...tripForm, startMileage: e.target.value })} />
            <Button disabled={!tripForm.startMileage} onClick={() => act(() => api(`/cars/requests/${requestId}/trip/start`, { method: 'POST', body: { startMileage: Number(tripForm.startMileage) } }))}>
              Start Trip
            </Button>
          </div>
        </div>
      )}

      {canComplete && (
        <div className="border-t border-gray-100 pt-4 mt-4">
          <div className="text-xs font-semibold text-gray-500 uppercase mb-2">Complete trip (started at {trip?.startMileage} km)</div>
          <div className="flex flex-wrap gap-2 items-center">
            <Input className="!w-48" type="number" min={0} placeholder="End odometer (km)" value={tripForm.endMileage} onChange={(e) => setTripForm({ ...tripForm, endMileage: e.target.value })} />
            <Input className="!w-64" placeholder="Remarks (optional)" value={tripForm.remarks} onChange={(e) => setTripForm({ ...tripForm, remarks: e.target.value })} />
            <Button
              disabled={!tripForm.endMileage}
              onClick={() => act(() => api(`/cars/requests/${requestId}/trip/complete`, { method: 'POST', body: { endMileage: Number(tripForm.endMileage), remarks: tripForm.remarks || undefined } }))}
            >
              Complete Trip
            </Button>
          </div>
        </div>
      )}

      {/* Overdue return: the car left and no return was recorded, and the return
          window has passed. Release / reassign are refused while it is held, so
          this is the only way back into the pool — and it records the return km
          WITHOUT faking the driver's 🏁 tap (the discipline report must keep
          showing the missing tap). */}
      {canAssign && overdueReturn && (
        <div className="border-t border-red-100 pt-4 mt-4">
          <div className="text-xs font-semibold text-red-600 uppercase mb-1">⚠ Overdue return</div>
          <p className="text-xs text-gray-500 mb-2">
            {car.vehicle?.vehicleNo ?? 'The car'} left
            {liveAssignment?.startOdoAt || liveAssignment?.driverArrivedAt
              ? ` on ${fmtDateTime(liveAssignment.startOdoAt ?? liveAssignment.driverArrivedAt!)}`
              : ''}{' '}
            and no return has been recorded — the return window ended {rideEnd ? fmtDateTime(rideEnd) : 'already'}. The car stays
            out of the fleet pool until this trip is closed.
          </p>
          <Button variant="danger" onClick={() => setCloseOpen(true)}>
            Close trip manually
          </Button>
        </div>
      )}

      {trip && (
        <div className="mt-4 text-sm text-gray-600 border-t border-gray-100 pt-3">
          Trip: <Badge color={trip.status === 'COMPLETED' ? 'green' : 'blue'}>{trip.status}</Badge>
          {trip.startMileage != null && <span className="ml-2">Start: {trip.startMileage.toLocaleString()} km</span>}
          {trip.endMileage != null && <span className="ml-2">End: {trip.endMileage.toLocaleString()} km</span>}
          {trip.startMileage != null && trip.endMileage != null && (
            <span className="ml-2 font-medium">Distance: {(trip.endMileage - trip.startMileage).toLocaleString()} km</span>
          )}
        </div>
      )}

      {/* expenses live in RequestDetail's Expenses tab (ExpenseList above);
          the panel fetches nothing for them — one fetch, one owner */}

      {!liveAssignment && !canAssign && (
        <div className="mt-2 text-xs text-gray-400">Vehicle assignment appears here after Administration assigns a car (requires APPROVED status).</div>
      )}
      {!liveAssignment && canAssign && !canSeeFleet && (
        <div className="mt-2 text-xs text-amber-600">
          Assigning a car needs the <b>fleet.read</b> permission — the vehicle and driver lists come from Fleet.
          Ask an administrator to grant it for this role.
        </div>
      )}
    </Card>
  );
}

/** Driver acknowledgment stages — Noted (admin assign acknowledged) → Arrived
 *  (car ready) → Back at Office (vehicle free). Filled by the driver's Telegram
 *  buttons; Administration and the requester both see them here. */
/**
 * Two-lane lifecycle: Administration (approve → assign the car) and the driver
 * (Noted → Ready → Back at office). Deliberately split — an APPROVED request
 * with no car and an assigned car the driver never acknowledged are different
 * problems for different people, and one joined row hid which side was stuck.
 */
export function TripProgress({
  status,
  car,
  overdueReturn,
}: {
  status: string;
  car: CarRequest;
  /** ONE overdue rule lives in CarPanel — the driver lane only renders the verdict */
  overdueReturn: boolean;
}) {
  const a = car.assignment;
  // a self-drive ride has no driver to Note or Ready; only its return counts
  const selfDrive = car.driverRequired === false && !car.driver;
  // once the booking was released, a tap that never came is history ("– Noted"),
  // not a pending step the driver is still expected to press
  const never: 'off' | 'pending' = a?.releasedAt ? 'off' : 'pending';
  const approved = ['APPROVED', 'IN_PROGRESS', 'COMPLETED'].includes(status);
  const refused = ['REJECTED', 'CANCELLED', 'RETURNED', 'INCOMPLETE'].includes(status);
  // a RELEASED row is history, not a car: the request is back in the assign queue
  // (CAR-202610-0083 showed "✓ Car assigned" next to "No vehicle picked yet")
  const assigned = !!(car.vehicle || car.sharedRide?.vehicleNo || (a && (!a.releasedAt || status === 'COMPLETED')));
  const chip = (state: 'done' | 'pending' | 'off', text: string, at?: string | null) => (
    <span
      key={text}
      className={`px-2 py-0.5 rounded-full border text-xs whitespace-nowrap ${
        state === 'done'
          ? 'bg-green-50 border-green-200 text-green-700'
          : state === 'pending'
            ? 'bg-amber-50 border-amber-200 text-amber-700'
            : 'bg-gray-50 border-gray-200 text-gray-400'
      }`}
      title={at ? `${text} · ${fmtDateTime(at)}` : undefined}
    >
      {state === 'done' ? '✓' : state === 'pending' ? '⏳' : '–'} {text}
      {state === 'done' && at ? ` ${fmtTime(at)}` : ''}
    </span>
  );
  return (
    <div className="col-span-full rounded-lg border border-gray-100 bg-gray-50/50 px-3 py-2 space-y-1.5">
      <div className="text-gray-400 text-xs uppercase tracking-wide">Trip progress</div>
      <div className="flex flex-wrap items-center gap-2">
        <span className="w-28 shrink-0 text-[11px] uppercase tracking-wide text-gray-400">Administration</span>
        {approved
          ? chip('done', 'Approved')
          : refused
            ? chip('off', status === 'REJECTED' ? 'Rejected' : status === 'INCOMPLETE' ? 'Incomplete' : 'Cancelled')
            : chip('pending', 'Awaiting approval')}
        {a?.issueReportedAt && !a?.releasedAt
          ? chip('pending', 'Waiting replacement')
          : null}
        {status === 'IN_PROGRESS' && a?.trip?.status === 'WAITING_HANDOVER'
          ? chip('pending', 'Waiting handover')
          : null}
        {assigned
          ? chip('done', 'Car assigned')
          : a?.releasedAt
            // a car WAS assigned and handed back. Still open → it can be assigned
            // again (amber). Closed/rejected → history only (gray): "re-assign"
            // invited work on a request that can never be served (CAR-202611-0004,
            // auto-closed 2h after its window ended).
            ? refused
              ? chip('off', 'Released')
              : chip('pending', 'Released — re-assign')
            : approved
              ? chip('pending', 'Not assigned yet')
              : chip('off', 'Car assigned')}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <span className="w-28 shrink-0 text-[11px] uppercase tracking-wide text-gray-400">Driver</span>
        {overdueReturn && (
          <span
            className="px-2 py-0.5 rounded-full border border-red-300 bg-red-50 text-red-700 text-xs font-semibold whitespace-nowrap"
            title={`Departure recorded, no return — the return window ended ${fmtDateTime(car.effectiveReturnAt ?? car.endDate)}`}
          >
            ⚠ Overdue return
          </span>
        )}
        {a || car.sharedRide?.notedAt || car.sharedRide?.backAtOfficeAt ? (
          <>
            {/* self-drive: no driver Notes or Readies the ride — only the return counts */}
            {!selfDrive && chip(a?.driverNotedAt || car.sharedRide?.notedAt ? 'done' : never, 'Noted', a?.driverNotedAt ?? car.sharedRide?.notedAt)}
            {!selfDrive && chip(a?.driverArrivedAt || car.sharedRide?.arrivedAt ? 'done' : never, 'Ready', a?.driverArrivedAt ?? car.sharedRide?.arrivedAt)}
            {!selfDrive && chip(a?.departedAt || car.sharedRide?.departedAt ? 'done' : never, 'Depart', a?.departedAt ?? car.sharedRide?.departedAt)}
            {chip(a?.driverBackAtOfficeAt || car.sharedRide?.backAtOfficeAt ? 'done' : never, 'Back at office', a?.driverBackAtOfficeAt ?? car.sharedRide?.backAtOfficeAt)}
          </>
        ) : (
          <span className="text-xs text-gray-400">{selfDrive ? 'Self-drive — no driver needed' : 'No driver assigned yet'}</span>
        )}
      </div>
    </div>
  );
}

/** Confirmations that never arrived on a booking (empty for a fully tapped one). */
function missingTaps(a?: CarRequest['assignment']): string[] {
  if (!a) return [];
  const stages: Array<[string, string | null | undefined]> = [
    ['Noted', a.driverNotedAt],
    ['Ready', a.driverArrivedAt],
    ['Depart', a.departedAt],
    ['Back at office', a.driverBackAtOfficeAt],
  ];
  return stages.filter(([, at]) => !at).map(([name]) => name);
}

/**
 * Driver ack lane (✓ Noted / 🚦 Ready / 🏁 Back at office).
 * `sharedRide` carries the taps of the REST of a shared-trip group: one car, one
 * driver, one set of taps — so a member with no own taps must not read as
 * unacknowledged when the driver already tapped on the partner row.
 */
export function DriverAckStages({
  a,
  sharedRide,
}: {
  a?: NonNullable<CarRequest['assignment']> | null;
  sharedRide?: { docNumber?: string; notedAt?: string | null; arrivedAt?: string | null; departedAt?: string | null; backAtOfficeAt?: string | null } | null;
}) {
  const fmt = (iso?: string | null) => (iso ? fmtTime(iso) : '');
  const ownTaps = !!(a?.driverNotedAt || a?.driverArrivedAt || a?.departedAt || a?.driverBackAtOfficeAt);
  // own taps always win; the group's only stand in when this row has none
  const groupTaps = !!(sharedRide?.notedAt || sharedRide?.arrivedAt || sharedRide?.departedAt || sharedRide?.backAtOfficeAt);
  const fromShared = !ownTaps && groupTaps;
  const via = fromShared && sharedRide?.docNumber ? ` (shared · ${sharedRide.docNumber})` : '';
  const stages = [
    { key: 'noted', label: 'Noted', at: a?.driverNotedAt ?? (fromShared ? sharedRide?.notedAt : null), icon: '✓' },
    { key: 'arrived', label: 'Ready', at: a?.driverArrivedAt ?? (fromShared ? sharedRide?.arrivedAt : null), icon: '🚦' },
    { key: 'departed', label: 'Depart', at: a?.departedAt ?? (fromShared ? sharedRide?.departedAt : null), icon: '🚗' },
    { key: 'returned', label: 'Back at office', at: a?.driverBackAtOfficeAt ?? (fromShared ? sharedRide?.backAtOfficeAt : null), icon: '🏁' },
  ];
  return (
    <div className="mt-2 flex flex-wrap items-center gap-2 text-xs">
      {stages.map((s) => (
        <span
          key={s.key}
          className={`px-2 py-0.5 rounded-full border ${
            s.at
              ? fromShared
                ? 'bg-sky-50 border-sky-200 text-sky-700'
                : 'bg-green-50 border-green-200 text-green-700'
              : 'bg-gray-50 border-gray-200 text-gray-400'
          }`}
          title={
            s.at
              ? `${s.label} at ${fmtDateTime(s.at)}${via}`
              : `Waiting for driver — ${s.label}`
          }
        >
          {s.at ? `${s.icon} ${s.label} ${fmt(s.at)}` : `⏳ ${s.label}`}
        </span>
      ))}
      {fromShared && (
        <span className="px-2 py-0.5 rounded-full border border-sky-200 bg-sky-50 text-sky-700" title="This request shares the ride (and the driver's taps) with the other trip">
          🧑‍🤝‍🧑 shared ride
        </span>
      )}
    </div>
  );
}
