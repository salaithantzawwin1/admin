import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { api } from '../api';
import { fmtDateTime } from '../util/yangonTime';
import { Button, Input, Select, Textarea } from './ui';

type Clash = { request?: { docNumber: string }; startDate: string; endDate?: string | null; openEnded?: boolean };

const EMPTY = {
  destination: '', purpose: '', startDate: '', endDate: '',
  // kept as TEXT while typing: a controlled number snapped straight back to 1 the
  // moment the box was cleared, which made the field uneditable on a phone
  passengers: '1', timeSlot: 'FULL_DAY', pickupLocation: '', description: '', specialRequest: '',
  // self-drive: false = a car only, no company driver. Default keeps the driver.
  driverRequired: true,
};

/** Passengers clamp — 1..60, shared by the stepper buttons, blur and submit. */
const paxOf = (v: string | number) => Math.min(60, Math.max(1, Math.floor(Number(v) || 1)));

/** Local datetime-local string (YYYY-MM-DDTHH:mm) for a Date. */
function toLocal(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** Built-in half-day End clocks — replaced on mount by the Company Time Table
 *  (Settings) so the form and the Telegram flow share one source of truth. */
const SLOT_END_FALLBACK: Record<string, string> = { HALF_DAY_AM: '12:00', HALF_DAY_PM: '17:00' };

/** Same calendar day as a datetime-local string, at the given HH:mm. */
function atTime(dateLocal: string, hhmm: string): string {
  return `${dateLocal.slice(0, 10)}T${hhmm}`;
}

/** "17:30" → "5:30 PM" — the advisory text shows the Time Table clock. */
function fmtClock12(hhmm: string): string {
  const [h, m] = hhmm.split(':').map(Number);
  if (!Number.isFinite(h)) return hhmm;
  return `${h % 12 || 12}:${String(m).padStart(2, '0')} ${h >= 12 ? 'PM' : 'AM'}`;
}

/**
 * Quick car-request form shared by the Car Requests page.
 * - Start defaults to now (employee picks the time only)
 * - End is optional (defaults to 5:00 PM same day server-side)
 * - Custom hours requires an explicit End
 * - Warns about clashing bookings for the same window before submitting
 *
 * Embeddable: pass `onCreated` to render inside a modal (no own navigation),
 * otherwise it navigates to the created request as before.
 */
export function CarRequestForm({ onCreated }: { onCreated?: (id: string) => void } = {}) {
  const [form, setForm] = useState(() => ({ ...EMPTY, startDate: toLocal(new Date()) }));
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [clashes, setClashes] = useState<Clash[]>([]);
  // Administration-blocked vehicle windows (service/inspection) overlapping the requested time
  const [blocked, setBlocked] = useState<{ vehicleNo: string; reason: string; startDate: string; endDate: string }[]>([]);
  // hand-back buffer (minutes) — "likely free from ~end+buffer" on the clash hint
  const [bufferMin, setBufferMin] = useState<number | null>(null);
  const [forceSubmit, setForceSubmit] = useState(false);
  // blur-tracking so "required" hints only appear once the user has been in the field
  const [touched, setTouched] = useState<{ destination?: boolean; startDate?: boolean; endDate?: boolean }>({});
  const touch = (k: 'destination' | 'startDate' | 'endDate') => setTouched((t) => ({ ...t, [k]: true }));
  // End is currently auto-filled from the half-day slot (follows Start changes
  // until the requester edits End manually)
  const [endPinned, setEndPinned] = useState(false);
  // half-day End clocks from Settings → Company Time Table (AM→morningEnd,
  // PM→eveningEnd); the built-in 12:00/17:00 stands until the fetch lands
  const [slotEnds, setSlotEnds] = useState<Record<string, string>>(SLOT_END_FALLBACK);
  // monotonic token for the clash-lookup effect (see effect below)
  const clashRun = useRef(0);
  const navigate = useNavigate();

  // Custom hours needs an explicit end; other slots may omit it (server defaults to 17:00 same day)
  const needsEnd = form.timeSlot === 'CUSTOM_HOURS';
  const valid = form.destination && form.startDate && (!needsEnd || form.endDate);

  // Slot picker: half-day slots own the End — the clock comes from the Company
  // Time Table (e.g. AM ends at morningEnd, PM at eveningEnd).
  // If the slot window already ended for the chosen Start (AM picked after noon),
  // nothing is prefilled (an auto-End would sit before the Start) — the advisory
  // hint below guides the requester instead, and submission stays possible.
  const changeSlot = (slot: string) => {
    const endClock = slotEnds[slot];
    if (endClock && form.startDate) {
      const end = atTime(form.startDate, endClock);
      if (end > form.startDate) {
        setEndPinned(true);
        setForm({ ...form, timeSlot: slot, endDate: end });
        return;
      }
      setEndPinned(false);
      setForm({ ...form, timeSlot: slot, endDate: '' });
      return;
    }
    setEndPinned(false);
    setForm({ ...form, timeSlot: slot });
  };

  // Company Time Table drives the half-day auto-End (Settings → Time Table is
  // the single source; if the fetch fails the built-in fallback clocks stand).
  useEffect(() => {
    api<{ morningEnd?: string; eveningEnd?: string }>('/settings/timetable')
      .then((t) =>
        setSlotEnds({
          HALF_DAY_AM: t.morningEnd || SLOT_END_FALLBACK.HALF_DAY_AM,
          HALF_DAY_PM: t.eveningEnd || SLOT_END_FALLBACK.HALF_DAY_PM,
        }),
      )
      .catch(() => {
        /* keep the built-in 12:00/17:00 fallback clocks */
      });
  }, []);

  // Custom hours: prefill End with the Start date (+1h) so the requester only
  // adjusts the hour — the date is already the same day.
  useEffect(() => {
    if (form.timeSlot === 'CUSTOM_HOURS' && form.startDate && !form.endDate) {
      const d = new Date(form.startDate);
      d.setHours(d.getHours() + 1);
      setForm((f) => ({ ...f, endDate: toLocal(d) }));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [form.timeSlot, form.startDate]);

  // Half-day End follows the Start while the slot owns it (moving the date to
  // tomorrow moves the auto-End too); cleared when the slot window can't hold it.
  // slotEnds is a dep so a timetable that lands after the pick re-derives it.
  useEffect(() => {
    if (!endPinned) return;
    const endClock = slotEnds[form.timeSlot];
    if (!endClock) return;
    setForm((f) => {
      if (!f.startDate) return f;
      const end = atTime(f.startDate, endClock);
      return end > f.startDate ? { ...f, endDate: end } : { ...f, endDate: '' };
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [form.startDate, form.timeSlot, endPinned, slotEnds]);

  // warn about same-vehicle double bookings when the window is fully known.
  // A run-token guards against the classic race: an older slow response landing
  // AFTER a newer one would overwrite the fresher clash list.
  useEffect(() => {
    if (!valid) return;
    const end = form.endDate || `${form.startDate.slice(0, 10)}T17:00`;
    const run = ++clashRun.current;
    api<{ conflicts: Clash[]; blockedWindows?: { vehicleNo: string; reason: string; startDate: string; endDate: string }[]; bufferMinutes?: number }>(
      `/cars/availability/conflicts?startDate=${encodeURIComponent(new Date(form.startDate).toISOString())}&endDate=${encodeURIComponent(new Date(end).toISOString())}`,
    )
      .then((r) => {
        if (clashRun.current !== run) return; // a newer keystroke already superseded us
        setClashes(r.conflicts ?? []);
        setBlocked(r.blockedWindows ?? []);
        setBufferMin(typeof r.bufferMinutes === 'number' ? r.bufferMinutes : null);
        setForceSubmit(false);
      })
      .catch(() => {
        if (clashRun.current !== run) return;
        setClashes([]);
        setBlocked([]);
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [form.startDate, form.endDate, form.timeSlot, valid]);

  // A car request is created and then submitted in two calls. If the submit call
  // failed (network / scanner timeout), pressing Submit again used to POST the
  // whole thing a second time — a duplicate request for the same trip, which
  // Administration then had to cancel. Remember the created id and retry only
  // the submit, pushing any edits made in between onto that same draft.
  const createdRef = useRef('');

  const payload = () => ({
    destination: form.destination,
    purpose: form.purpose,
    description: form.description,
    pickupLocation: form.pickupLocation,
    specialRequest: form.specialRequest || undefined,
    startDate: new Date(form.startDate).toISOString(),
    endDate: new Date(form.endDate || `${form.startDate.slice(0, 10)}T17:00`).toISOString(),
    passengers: paxOf(form.passengers),
    timeSlot: form.timeSlot,
    driverRequired: form.driverRequired,
  });

  /** Submit an already-created draft; a lost response is not an error. */
  const submitCreated = async (id: string) => {
    try {
      await api(`/requests/${id}/submit`, { method: 'POST' });
    } catch (e) {
      // the submit may have landed while its response was lost — only a request
      // still sitting in DRAFT needs the retry, anything else is already in
      const current = await api<{ status?: string }>(`/requests/${id}`).catch(() => null);
      if (!current || current.status === 'DRAFT') throw e;
    }
  };

  const doSubmit = async () => {
    setError('');
    setBusy(true);
    try {
      let id = createdRef.current;
      if (id) {
        // same draft, freshly edited values (only allowed while it is DRAFT)
        await api(`/cars/requests/${id}`, { method: 'PATCH', body: payload() }).catch(() => undefined);
      } else {
        const created = await api<{ id?: string; request?: { id: string } }>('/cars/requests', { method: 'POST', body: payload() });
        id = created.id ?? created.request?.id ?? '';
        if (!id) throw new Error('Unexpected response');
        createdRef.current = id;
      }
      await submitCreated(id);
      createdRef.current = '';
      setForm({ ...EMPTY, startDate: toLocal(new Date()) });
      setBusy(false);
      if (onCreated) onCreated(id); // modal usage: let the caller close + toast
      else navigate(`/requests/${id}`);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed');
      setBusy(false);
    }
  };

  // No backdated trips: the effective window (End, or the server-side 17:00
  // same-day default) must still be ahead. The pickers carry min=now and the
  // field error below keeps Submit disabled — the server refuses it too.
  const endLocal = form.endDate || `${form.startDate.slice(0, 10)}T17:00`;
  const pastWindow = !!form.startDate && new Date(endLocal).getTime() <= Date.now();
  const submit = async () => {
    if (pastWindow) return;
    await doSubmit();
  };

  const hasClash = clashes.length > 0 && !forceSubmit;

  // inline field-level errors — the red border comes with an explanation
  const destError = touched.destination && !form.destination.trim() ? 'Destination is required' : undefined;
  const startError = touched.startDate && !form.startDate ? 'Start date is required' : undefined;
  const endBeforeStart = !!(form.endDate && form.startDate && form.endDate < form.startDate);
  const endError =
    (pastWindow && 'This window has already ended — backdated trips are not allowed') ||
    (endBeforeStart && "End can't be before the start") ||
    (touched.endDate && needsEnd && !form.endDate ? 'End is required for custom hours' : undefined) ||
    undefined;
  const clashMsg = hasClash ? 'This window overlaps an existing booking — see the warning below' : undefined;

  // Advisory (non-blocking): the chosen half-day window is already over TODAY —
  // e.g. Half Day (AM) picked after noon. Past dates (deliberate backdating) and
  // future dates never trigger it.
  const slotEndClock = slotEnds[form.timeSlot];
  const slotEndStr = form.startDate && slotEndClock ? atTime(form.startDate, slotEndClock) : '';
  const isToday = !!form.startDate && form.startDate.slice(0, 10) === toLocal(new Date()).slice(0, 10);
  const slotPassed = !!(slotEndStr && isToday && slotEndStr <= toLocal(new Date()));

  return (
    <div className="space-y-3">
      {error && <div className="text-sm text-red-600 bg-red-50 rounded-lg px-3 py-2">{error}</div>}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <Input placeholder="Destination *" error={destError} onBlur={() => touch('destination')} value={form.destination} onChange={(e) => setForm({ ...form, destination: e.target.value })} />
        <Input placeholder="Pickup location (optional)" value={form.pickupLocation} onChange={(e) => setForm({ ...form, pickupLocation: e.target.value })} />
        <div>
          <label htmlFor="car-request-form-start-defaults-to-today-pick-the" className="block text-xs text-gray-500 mb-1">Start * (defaults to today, pick the time)</label>
          <Input id="car-request-form-start-defaults-to-today-pick-the" type="datetime-local" min={toLocal(new Date())} error={startError ?? (pastWindow ? 'This window has already ended — backdated trips are not allowed' : undefined) ?? clashMsg} onBlur={() => touch('startDate')} value={form.startDate} onChange={(e) => setForm({ ...form, startDate: e.target.value })} />
        </div>
        <div>
          <label htmlFor="car-request-form-end" className="block text-xs text-gray-500 mb-1">
            End {needsEnd ? '* (pick the hour)' : endPinned ? '(auto from Half Day)' : '(optional estimate)'}
          </label>
          <Input
            id="car-request-form-end"
            type="datetime-local"
            error={(endBeforeStart && "End can't be before the start") || (touched.endDate && needsEnd && !form.endDate ? 'End is required for custom hours' : undefined) || clashMsg}
            describe="Estimate only — the driver's Back at Office frees the car early; empty = 5:00 PM assumed"
            onBlur={() => touch('endDate')}
            value={form.endDate}
            onChange={(e) => {
              setEndPinned(false); // manual edit — the slot no longer owns End
              setForm({ ...form, endDate: e.target.value });
            }}
            min={toLocal(new Date())}
            title="Estimate only — if the trip finishes early, the driver's Back at Office frees the car immediately; if you omit this, 5:00 PM is assumed"
          />
        </div>
        <div>
          <label htmlFor="car-request-form-time-slot" className="block text-xs text-gray-500 mb-1">Time slot</label>
          <Select id="car-request-form-time-slot" value={form.timeSlot} onChange={(e) => changeSlot(e.target.value)}>
            <option value="FULL_DAY">Full day</option>
            <option value="HALF_DAY_AM">Half day (AM)</option>
            <option value="HALF_DAY_PM">Half day (PM)</option>
            <option value="CUSTOM_HOURS">Custom hours</option>
          </Select>
        </div>
        <div>
          <label htmlFor="car-request-form-passengers" className="block text-xs text-gray-500 mb-1">Passengers</label>
          {/* tap-friendly stepper: a plain number box was hard to edit on a phone
              (clearing it snapped straight back to 1) and on desktop the existing
              “1” had to be selected before typing — the buttons carry the ±1 change */}
          <div className="flex items-center gap-2">
            <button
              type="button"
              aria-label="Fewer passengers"
              title="One passenger less"
              disabled={paxOf(form.passengers) <= 1}
              onClick={() => setForm((f) => ({ ...f, passengers: String(paxOf(f.passengers) - 1) }))}
              className="h-11 w-11 shrink-0 rounded-lg border border-gray-300 bg-white text-xl leading-none text-gray-600 hover:bg-gray-50 active:bg-gray-100 disabled:opacity-40"
            >
              −
            </button>
            <Input
              id="car-request-form-passengers"
              type="text"
              inputMode="numeric"
              pattern="[0-9]*"
              autoComplete="off"
              value={form.passengers}
              onChange={(e) => setForm({ ...form, passengers: e.target.value.replace(/[^0-9]/g, '').slice(0, 3) })}
              onBlur={() => setForm((f) => ({ ...f, passengers: String(paxOf(f.passengers)) }))}
              className="!w-16 !h-11 !text-center !text-base"
              aria-label="Passengers, 1 to 60"
            />
            <button
              type="button"
              aria-label="More passengers"
              title="One passenger more"
              disabled={paxOf(form.passengers) >= 60}
              onClick={() => setForm((f) => ({ ...f, passengers: String(paxOf(f.passengers) + 1) }))}
              className="h-11 w-11 shrink-0 rounded-lg border border-gray-300 bg-white text-xl leading-none text-gray-600 hover:bg-gray-50 active:bg-gray-100 disabled:opacity-40"
            >
              +
            </button>
            <span className="text-xs text-gray-400">1–60</span>
          </div>
        </div>
        <div className="sm:col-span-2">
          <label className="block text-xs text-gray-500 mb-1">Do you need a driver?</label>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              aria-pressed={form.driverRequired}
              onClick={() => setForm({ ...form, driverRequired: true })}
              className={`h-11 rounded-lg border px-4 text-sm ${form.driverRequired ? 'border-gold bg-gold/10 font-medium text-gray-900' : 'border-gray-300 bg-white text-gray-600'}`}
            >
              Yes — with a company driver
            </button>
            <button
              type="button"
              aria-pressed={!form.driverRequired}
              onClick={() => setForm({ ...form, driverRequired: false })}
              className={`h-11 rounded-lg border px-4 text-sm ${!form.driverRequired ? 'border-gold bg-gold/10 font-medium text-gray-900' : 'border-gray-300 bg-white text-gray-600'}`}
            >
              No — vehicle only (I drive myself)
            </button>
          </div>
          <p className="mt-1 text-xs text-gray-400">
            {form.driverRequired
              ? 'A driver will get the trip card on Telegram.'
              : 'No driver is assigned. Administration records the departure and return odometer readings.'}
          </p>
        </div>
        <Input placeholder="Purpose (optional)" value={form.purpose} onChange={(e) => setForm({ ...form, purpose: e.target.value })} />
        <Input
          placeholder="Special request (optional)"
          describe="e.g. wait and call me · carrying goods — plan a load-capable car"
          value={form.specialRequest}
          onChange={(e) => setForm({ ...form, specialRequest: e.target.value })}
        />
      </div>
      <Textarea
        rows={2}
        placeholder="Details (optional)"
        value={form.description}
        onChange={(e) => setForm({ ...form, description: e.target.value })}
      />

      {slotPassed && (
        <div className="text-sm text-amber-700 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">
          🌅 The {form.timeSlot === 'HALF_DAY_AM' ? 'AM' : 'PM'} half of{' '}
          {new Date(form.startDate).toLocaleDateString()} already ended
          {' '}({fmtClock12(slotEndClock)}). You can still submit
          {' '}(e.g. for the record), but consider <strong>Half Day ({form.timeSlot === 'HALF_DAY_AM' ? 'PM' : 'AM'})</strong>
          {' '}or <strong>Custom hours</strong> instead.
        </div>
      )}

      {blocked.length > 0 && (
        <div className="text-sm text-gray-700 bg-gray-50 border border-gray-200 rounded-lg px-3 py-2">
          <div className="font-medium">🛠 A vehicle is blocked for service / inspection during this window:</div>
          <ul className="mt-1 list-disc list-inside text-xs">
            {blocked.map((b, i) => (
              <li key={`${b.vehicleNo}-${i}`}>
                {b.vehicleNo}: {b.reason} — {fmtDateTime(b.startDate)} → {fmtDateTime(b.endDate)}
              </li>
            ))}
          </ul>
        </div>
      )}

      {hasClash && (
        <div className="text-sm text-orange-700 bg-orange-50 border border-orange-200 rounded-lg px-3 py-2">
          <div className="font-medium">⚠ Another request already covers this time window:</div>
          <ul className="mt-1 list-disc list-inside text-xs">
            {clashes.map((c, i) => (
              <li key={c.request?.docNumber ?? `idx-${i}`}>
                {c.request?.docNumber ?? '—'}: {fmtDateTime(c.startDate)} → {c.openEnded ? 'returning to office (no return time yet)' : fmtDateTime(c.endDate)}
              </li>
            ))}
          </ul>
          <div className="mt-1 text-xs">
            You can still submit — Administration will check vehicle availability when assigning.
            {bufferMin != null && bufferMin > 0
              ? ` Keep in mind a car usually becomes free ~${bufferMin} min after its window ends.`
              : ''}
          </div>
          <button className="mt-2 text-xs underline" onClick={() => setForceSubmit(true)}>
            Submit anyway
          </button>
        </div>
      )}

      <Button onClick={submit} disabled={!valid || busy || pastWindow}>
        {busy ? 'Submitting…' : 'Submit Car Request'}
      </Button>
    </div>
  );
}
