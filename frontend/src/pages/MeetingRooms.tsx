import { useCallback, useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { api, hasPermission } from '../api';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { Modal } from '../components/Modal';
import { toast } from '../components/Toast';
import { MeetingMonthCalendar, Holiday, PrefillSlot } from '../components/MeetingMonthCalendar';
import { Badge, Button, Card, Empty, Input, NumberField, PageHeader, Select, Textarea } from '../components/ui';
import { fmtDate, fmtDateTime, fmtShort } from '../util/yangonTime';
import { EmployeePicker } from '../components/EmployeePicker';
import { NavGlyph } from '../components/NavIcons';
import { useLatestRequest } from '../util/latestRequest';

interface RoomInfo {
  id: string;
  name: string;
  location?: string;
  capacity: number;
  facilities?: string;
  status: string;
  bookings: { docNumber?: string; startTime: string; endTime: string }[];
}

interface RequestRow {
  id: string;
  docNumber: string;
  title: string;
  status: string;
  currentLevel: number;
  totalLevels: number;
  createdAt: string;
  requester?: { fullName?: string } | null;
  department?: { name?: string } | null;
}

interface QueueRow {
  id: string;
  docNumber: string;
  requester: { fullName: string };
  department?: { name: string } | null;
  meetingRequest?: { title: string; attendees: number; startTime: string; endTime: string } | null;
}

interface Clash {
  docNumber?: string;
  title: string;
  room?: { name: string } | null;
  startTime: string;
  endTime: string;
}

interface RoomSuggestion {
  id: string;
  name: string;
  location?: string | null;
  capacity: number;
  label: string;
}

interface ConflictsResponse {
  conflicts: Clash[];
  suggestions: RoomSuggestion[];
  noneAvailable: boolean;
  tooSmallCount: number;
}

interface SetupRoom {
  id: string;
  name: string;
  location?: string;
  capacity: number;
  facilities?: string;
  status: string;
}

interface FacilityRow {
  id: string;
  name: string;
  active: boolean;
  roomCount?: number; // rooms using this facility (backend computes)
}

const STATUS_COLORS: Record<string, 'gray' | 'green' | 'red' | 'blue' | 'yellow' | 'teal'> = {
  DRAFT: 'gray',
  PENDING_APPROVAL: 'yellow',
  APPROVED: 'green',
  REJECTED: 'red',
  IN_PROGRESS: 'blue',
  COMPLETED: 'teal',
  CLOSED: 'gray',
  CANCELLED: 'gray',
};

type Tab = 'requests' | 'calendar' | 'setup' | 'facilities';

// local datetime-local value from a Date (no TZ shift)
function toLocalInput(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export default function MeetingRooms() {
  // active tab lives in the URL (?tab=requests) so refresh / back / shared links keep it;
  // Calendar is the first page — no ?tab= means the calendar.
  const [searchParams, setSearchParams] = useSearchParams();
  const tabParam = searchParams.get('tab') as Tab | null;
  const tab: Tab = tabParam === 'requests' || tabParam === 'setup' || tabParam === 'facilities' ? tabParam : 'calendar';
  const setTab = (t: Tab) => setSearchParams(t === 'calendar' ? {} : { tab: t }, { replace: false });
  const [rows, setRows] = useState<RequestRow[]>([]);
  const [queue, setQueue] = useState<QueueRow[]>([]);
  const [rooms, setRooms] = useState<RoomInfo[]>([]);
  const [showForm, setShowForm] = useState(false); // "New meeting request" dialog
  const [formTab, setFormTab] = useState<'details' | 'participants'>('details'); // dialog tabs
  const [formError, setFormError] = useState(''); // request-dialog error (modalError = room/facility dialogs)
  const [error, setError] = useState('');
  const [modalError, setModalError] = useState(''); // submit errors show inside the dialog, not on the page
  const [busy, setBusy] = useState(false);
  // ⏰ backdated-submit warning: open this when the chosen booking window already ended
  const [confirmPast, setConfirmPast] = useState<{ start: string; end: string } | null>(null);
  const canAssign = hasPermission('meeting-rooms.assign');

  const [form, setForm] = useState({
    title: '', description: '', attendees: 1, startTime: '', endTime: '',
    meetingType: 'INTERNAL', externalCompanies: '', attendeeNames: '',
    itAssist: false, reservedDriver: false, services: '',
  });
  const [clashes, setClashes] = useState<Clash[] | null>(null);
  const [users, setUsers] = useState<{ id: string; fullName: string; username: string }[]>([]);
  const [participantIds, setParticipantIds] = useState<string[]>([]);
  const [roomHints, setRoomHints] = useState<ConflictsResponse | null>(null);

  // room setup CRUD state (Administration)
  const [setup, setSetup] = useState<SetupRoom[]>([]);
  const [showRoomForm, setShowRoomForm] = useState(false);
  const [roomForm, setRoomForm] = useState({ name: '', location: '', capacity: 8, facilities: '' as string | string[], status: 'AVAILABLE' });
  const [editingRoom, setEditingRoom] = useState<SetupRoom | null>(null);
  const [deletingRoom, setDeletingRoom] = useState<SetupRoom | null>(null);
  // facility master data (Plan §7) — checkbox picker source
  const [facilities, setFacilities] = useState<FacilityRow[]>([]);
  const [newFacility, setNewFacility] = useState('');
  const [deletingFacility, setDeletingFacility] = useState<FacilityRow | null>(null);

  // public holidays for the selected start-date year (weekend/holiday warning)
  const [holidays, setHolidays] = useState<Holiday[]>([]);
  const [slotHint, setSlotHint] = useState('');

  const loadLatest = useLatestRequest();
  const holidaysLatest = useLatestRequest();
  const conflictsLatest = useLatestRequest();
  const loadSetup = useCallback(() => {
    api<SetupRoom[]>('/meeting-rooms/setup').then(setSetup).catch(() => {});
    api<FacilityRow[]>('/meeting-rooms/facilities').then(setFacilities).catch(() => {});
  }, []);

  // when the form opens, prefill Start with the current date (next full hour) —
  // the requester only picks the time (mirrors the car request form)
  useEffect(() => {
    if (showForm && !form.startTime) {
      const now = new Date();
      const start = new Date(now.getTime() + 60 * 60 * 1000);
      start.setMinutes(0, 0, 0);
      setForm((f) => ({ ...f, startTime: toLocalInput(start), endTime: toLocalInput(new Date(start.getTime() + 60 * 60 * 1000)) }));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showForm]);

  // holidays for the year of the chosen start date
  const formYear = form.startTime ? Number(form.startTime.slice(0, 4)) : new Date().getFullYear();
  useEffect(() => {
    if (!Number.isInteger(formYear)) return;
    const stillHol = holidaysLatest.begin();
    api<Holiday[]>(`/settings/holidays/${formYear}`).then((rows) => { if (stillHol()) setHolidays(rows); }).catch(() => { if (stillHol()) setHolidays([]); });
  }, [formYear, holidaysLatest]);

  const load = useCallback(() => {
    const still = loadLatest.begin();
    api<{ items: RequestRow[] }>(
      canAssign
        ? '/requests?pageSize=100&docType=MEETING_ROOM_REQUEST'
        : '/requests?scope=mine&pageSize=100&docType=MEETING_ROOM_REQUEST',
    )
      .then((r) => { if (still()) setRows(r.items); })
      .catch((e) => { if (still()) setError(e.message); });
    api<RoomInfo[]>('/meeting-rooms/rooms-overview').then((r) => { if (still()) setRooms(r); }).catch(() => { if (still()) setRooms([]); });
    if (canAssign) {
      api<QueueRow[]>('/meeting-rooms/requests/approved-unassigned')
        .then((r) => { if (still()) setQueue(r); })
        .catch(() => { if (still()) setQueue([]); });
    }
  }, [canAssign, loadLatest]);

  useEffect(load, [load]);
  useEffect(loadSetup, [loadSetup]);
  useEffect(() => { api<{ id: string; fullName: string; username: string }[]>('/users/directory').then(setUsers).catch(() => {}); }, []);

  // auto-refresh so new requests / approvals / assignments appear without manual reload
  useEffect(() => {
    const t = setInterval(load, 15000);
    return () => clearInterval(t);
  }, [load]);

  // clash preview + fitting-room suggestions once both times are picked
  useEffect(() => {
    if (!form.startTime || !form.endTime) return;
    const t = setTimeout(() => {
      const stillConf = conflictsLatest.begin();
      api<ConflictsResponse>(
        `/meeting-rooms/availability/conflicts?startTime=${encodeURIComponent(new Date(form.startTime).toISOString())}&endTime=${encodeURIComponent(new Date(form.endTime).toISOString())}&attendees=${form.attendees || 1}`,
      )
        .then((r) => {
          if (!stillConf()) return;
          setClashes(r.conflicts);
          setRoomHints(r);
        })
        .catch(() => {
          if (!stillConf()) return;
          setClashes(null);
          setRoomHints(null);
        });
    }, 300);
    return () => clearTimeout(t);
  }, [form.startTime, form.endTime, form.attendees]);

  const valid = form.title.trim().length >= 3 && form.startTime && form.endTime && new Date(form.endTime) > new Date(form.startTime);

  // calendar click-to-book: prefill date/time for the suggested room
  const openSlot = (slot: PrefillSlot) => {
    setTab('requests');
    setShowForm(true);
    setSlotHint(`${slot.roomName} · ${slot.dateKey}`);
    setForm((f) => ({ ...f, startTime: slot.startLocal, endTime: slot.endLocal }));
  };

  // ⏰ Warn before submitting a booking whose window is already over — the same
  // "already ended" dialog as car requests. Past bookings are deliberate
  // backdating (allowed, like past start dates), so this confirms, never blocks.
  const submit = async () => {
    if (new Date(form.endTime).getTime() < Date.now()) {
      setConfirmPast({ start: form.startTime, end: form.endTime });
      return;
    }
    await doSubmit();
  };

  const doSubmit = async () => {
    setBusy(true);
    setError('');
    setFormError('');
    try {
      const created = await api<{ id?: string; request?: { id: string } }>('/meeting-rooms/requests', {
        method: 'POST',
        body: {
          title: form.title.trim(),
          description: form.description.trim() || undefined,
          attendees: Number(form.attendees) || 1,
          startTime: new Date(form.startTime).toISOString(),
          endTime: new Date(form.endTime).toISOString(),
          meetingType: form.meetingType,
          externalCompanies: form.meetingType === 'EXTERNAL' && form.externalCompanies.trim() ? form.externalCompanies.trim() : undefined,
          attendeeNames: form.attendeeNames.trim() || undefined,
          itAssist: form.itAssist,
          reservedDriver: form.reservedDriver,
          services: form.services.trim() || undefined,
          participantIds: participantIds.length > 0 ? participantIds : undefined,
        },
      });
      const id = created.id ?? created.request?.id;
      if (id) await api(`/requests/${id}/submit`, { method: 'POST' });
      setForm({
        title: '', description: '', attendees: 1, startTime: '', endTime: '',
        meetingType: 'INTERNAL', externalCompanies: '', attendeeNames: '',
        itAssist: false, reservedDriver: false, services: '',
      });
      setParticipantIds([]);
      setClashes(null);
      setRoomHints(null);
      setFormTab('details');
      setShowForm(false);
      setSlotHint('');
      toast('Meeting request submitted');
      load();
    } catch (e) {
      setFormError(e instanceof Error ? e.message : 'Failed');
    } finally {
      setBusy(false);
    }
  };

  // ---------- weekend / public holiday warning for the chosen start date ----------
  const startKey = form.startTime ? form.startTime.slice(0, 10) : '';
  const startHoliday = startKey ? holidays.find((h) => h.date === startKey) : undefined;
  const startDow = startKey ? new Date(`${startKey}T00:00:00`).getDay() : -1;
  const startWeekend = startDow === 0 || startDow === 6;

  // ---------- room setup CRUD handlers ----------
  // facilities: string[] (checkboxes) ⇄ CSV string for storage/API
  const facCsv = (f: string | string[]): string =>
    Array.isArray(f) ? f.join(', ') : f;
  const toggleFacility = (name: string) => {
    const current = Array.isArray(roomForm.facilities)
      ? roomForm.facilities
      : roomForm.facilities.split(',').map((x) => x.trim()).filter(Boolean);
    const next = current.includes(name) ? current.filter((f) => f !== name) : [...current, name];
    setRoomForm({ ...roomForm, facilities: next });
  };
  const selectedFacilities = (): string[] =>
    Array.isArray(roomForm.facilities)
      ? roomForm.facilities
      : roomForm.facilities.split(',').map((x) => x.trim()).filter(Boolean);

  const createRoom = async () => {
    setModalError('');
    try {
      await api('/meeting-rooms/setup', {
        method: 'POST',
        body: { name: roomForm.name.trim(), location: roomForm.location.trim() || undefined, capacity: Number(roomForm.capacity) || 8, facilities: facCsv(roomForm.facilities) || undefined },
      });
      setRoomForm({ name: '', location: '', capacity: 8, facilities: [], status: 'AVAILABLE' });
      setShowRoomForm(false);
      toast('Room added');
      loadSetup();
      load();
    } catch (e) {
      setModalError(e instanceof Error ? e.message : 'Failed');
    }
  };

  const saveRoom = async () => {
    if (!editingRoom) return;
    setModalError('');
    try {
      await api(`/meeting-rooms/setup/${editingRoom.id}`, {
        method: 'PATCH',
        body: {
          name: roomForm.name.trim(),
          location: roomForm.location.trim() || undefined,
          capacity: Number(roomForm.capacity) || 8,
          facilities: facCsv(roomForm.facilities) || undefined,
          status: roomForm.status,
        },
      });
      // close the modal fully — clearing editingRoom alone would flip the open
      // dialog back into "Add room" mode (the reported Edit→Save bug)
      setEditingRoom(null);
      setShowRoomForm(false);
      setRoomForm({ name: '', location: '', capacity: 8, facilities: [], status: 'AVAILABLE' });
      toast('Room updated');
      loadSetup();
      load();
    } catch (e) {
      setModalError(e instanceof Error ? e.message : 'Failed');
    }
  };

  // ---------- facility setup CRUD handlers ----------
  const createFacility = async () => {
    if (!newFacility.trim()) return;
    setError('');
    try {
      await api('/meeting-rooms/facilities', { method: 'POST', body: { name: newFacility.trim() } });
      setNewFacility('');
      toast('Facility added');
      loadSetup();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to add facility');
    }
  };

  const toggleFacilityRow = async (f: FacilityRow) => {
    setError('');
    try {
      await api(`/meeting-rooms/facilities/${f.id}`, { method: 'PATCH', body: { active: !f.active } });
      loadSetup();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to update facility');
    }
  };

  /** Actual delete — only reached through the ConfirmDialog (informed by roomCount). */
  const doDeleteFacility = async (f: FacilityRow): Promise<boolean> => {
    setError('');
    try {
      await api(`/meeting-rooms/facilities/${f.id}`, { method: 'DELETE' });
      toast(`Facility ${f.name} deleted`);
      loadSetup();
      return true;
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to delete facility — deactivate it instead if rooms use it');
      return false;
    }
  };

  const doDeleteRoom = async (room: SetupRoom): Promise<boolean> => {
    setError('');
    try {
      await api(`/meeting-rooms/setup/${room.id}`, { method: 'DELETE' });
      toast(`Room ${room.name} deleted`);
      loadSetup();
      load();
      return true;
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to delete');
      return false;
    }
  };

  const TABS: { key: Tab; label: string }[] = [
    { key: 'calendar', label: 'Calendar' },
    { key: 'requests', label: 'Requests' },
    ...(canAssign ? [{ key: 'setup' as Tab, label: 'Room setup' }, { key: 'facilities' as Tab, label: 'Facilities' }] : []),
  ];

  return (
    <div>
      <PageHeader
        title="Meeting Rooms"
        subtitle="Request a meeting room — Administration assigns the room (Plan §7)"
        actions={
          <Button
            onClick={() => {
              if (showForm) {
                setShowForm(false);
              } else {
                setFormError('');
                setFormTab('details');
                setShowForm(true);
                setTab('requests');
              }
            }}
          >
            {showForm ? 'Close' : '+ New Meeting Request'}
          </Button>
        }
      />

      {/* Tabs */}
      <div className="flex gap-1 border-b border-gray-200 mb-4">
        {TABS.map((t) => (
          <button
            key={t.key}
            className={`px-4 py-2 text-sm font-medium rounded-t-lg -mb-px border-b-2 transition-colors ${
              tab === t.key
                ? 'border-yellow-600 text-yellow-800 bg-yellow-50/60'
                : 'border-transparent text-gray-500 hover:text-gray-700 hover:bg-gray-50'
            }`}
            onClick={() => setTab(t.key)}
          >
            {t.label}
          </button>
        ))}
      </div>

      {error && <div className="mb-4 text-sm text-red-600 bg-red-50 rounded-lg px-3 py-2">{error}</div>}

      {/* ---------- Tab: Requests ---------- */}
      {tab === 'requests' && (
        <>
          {showForm && (
            <Modal
              title="New meeting request"
              error={formError}
              wide
              onClose={() => { setShowForm(false); setFormError(''); setFormTab('details'); }}
            >
              {/* Dialog tabs: Request details vs Participate members (AMS employees) */}
              <div className="flex gap-1 border-b border-gray-200 mb-4 -mt-1">
                {([
                  { key: 'details' as const, label: 'Request details' },
                  { key: 'participants' as const, label: `Participate members (AMS employees)${participantIds.length > 0 ? ` · ${participantIds.length}` : ''}` },
                ]).map((t) => (
                  <button
                    key={t.key}
                    type="button"
                    onClick={() => setFormTab(t.key)}
                    className={`px-3 py-2 text-sm font-medium rounded-t-lg -mb-px border-b-2 transition-colors ${
                      formTab === t.key
                        ? 'border-yellow-600 text-yellow-800 bg-yellow-50/60'
                        : 'border-transparent text-gray-500 hover:text-gray-700 hover:bg-gray-50'
                    }`}
                  >
                    {t.label}
                  </button>
                ))}
              </div>

              {formTab === 'details' && (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                {/* (v) Meeting subject */}
                <div className="sm:col-span-2">
                  <Input placeholder="Meeting subject * (e.g. Weekly progress review)" value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} />
                </div>
                {/* (i) Meeting Date + (iii) Start time combined; (iv) End time (estimated) */}
                <div>
                  <label htmlFor="meeting-rooms-meeting-date-start-time" className="text-xs text-gray-500 block mb-1">Meeting date & start time *</label>
                  <Input id="meeting-rooms-meeting-date-start-time" type="datetime-local" value={form.startTime} onChange={(e) => setForm({ ...form, startTime: e.target.value })} />
                </div>
                <div>
                  <label htmlFor="meeting-rooms-end-time-estimated-optional-defa" className="text-xs text-gray-500 block mb-1">End time (estimated) — optional, default +1 hour</label>
                  <Input id="meeting-rooms-end-time-estimated-optional-defa" type="datetime-local" value={form.endTime} onChange={(e) => setForm({ ...form, endTime: e.target.value })} />
                </div>
                {/* (vi) Meeting type */}
                <div>
                  <label htmlFor="meeting-rooms-meeting-type" className="text-xs text-gray-500 block mb-1">Meeting type</label>
                  <Select id="meeting-rooms-meeting-type" value={form.meetingType} onChange={(e) => setForm({ ...form, meetingType: e.target.value })}>
                    <option value="INTERNAL">Internal</option>
                    <option value="EXTERNAL">External</option>
                  </Select>
                </div>
                {/* (vii) Participants companies / Person if external */}
                {form.meetingType === 'EXTERNAL' && (
                  <div>
                    <label htmlFor="meeting-rooms-external-companies" className="text-xs text-gray-500 block mb-1">External company / person * (required for external)</label>
                    <Input id="meeting-rooms-external-companies" value={form.externalCompanies} onChange={(e) => setForm({ ...form, externalCompanies: e.target.value })} />
                  </div>
                )}
                {/* (viii) Number of attendees */}
                <div>
                  <label htmlFor="meeting-rooms-attendees" className="text-xs text-gray-500 block mb-1">Number of attendees *</label>
                  {/* empty stays empty while typing (a cleared box used to snap back to 1),
                      then normalises to 1 on blur so the room-size hint is never NaN */}
                  <NumberField id="meeting-rooms-attendees" min={1} integer value={form.attendees} onChange={(attendees) => setForm({ ...form, attendees })} />
                </div>
                {/* (ix) Name of attendees (optional) */}
                <Input placeholder="Attendee names (optional)" value={form.attendeeNames} onChange={(e) => setForm({ ...form, attendeeNames: e.target.value })} />
                {/* (x) IT assist */}
                <label className="flex items-center gap-2 text-sm text-gray-700">
                  <input type="checkbox" className="rounded" checked={form.itAssist} onChange={(e) => setForm({ ...form, itAssist: e.target.checked })} />
                  IT assist needed for presentation
                </label>
                {/* (xi) Reserved driver */}
                <label className="flex items-center gap-2 text-sm text-gray-700">
                  <input type="checkbox" className="rounded" checked={form.reservedDriver} onChange={(e) => setForm({ ...form, reservedDriver: e.target.checked })} />
                  Reserved driver needed
                </label>
                {/* (xii) Services */}
                <div className="sm:col-span-2">
                  <Input placeholder="Services (Coffee, Tea, and so on)" value={form.services} onChange={(e) => setForm({ ...form, services: e.target.value })} />
                </div>
                <div className="sm:col-span-2">
                  <Textarea rows={2} placeholder="Agenda / notes (optional)" value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} />
                </div>
              </div>
              )}

              {formTab === 'participants' && (
                <div>
                  <p className="text-xs text-gray-500 mb-2">
                    Choose the AMS employees to invite. They get an in-app notification when the request is submitted.
                  </p>
                  <EmployeePicker users={users} value={participantIds} onChange={setParticipantIds} />
                </div>
              )}

              {slotHint && (
                <div className="mt-3 text-xs text-blue-700 bg-blue-50 border border-blue-200 rounded-lg px-3 py-2">
                  Suggested slot from calendar: <b>{slotHint}</b> — the final room is assigned by the Administration Department.
                </div>
              )}

              {(startHoliday || (startWeekend && !!startKey)) && (
                <div className={`mt-3 text-xs rounded-lg px-3 py-2 border ${
                  startHoliday ? 'text-red-700 bg-red-50 border-red-200' : 'text-orange-700 bg-orange-50 border-orange-200'
                }`}>
                  {startHoliday
                    ? `${startKey} is a public holiday — ${startHoliday.name}. You can still submit, but consider a working day.`
                    : 'The selected date falls on a weekend. You can still submit — Administration will check availability.'}
                </div>
              )}

              {clashes && clashes.length > 0 && (
                <div className="mt-3 text-xs text-orange-700 bg-orange-50 border border-orange-200 rounded-lg px-3 py-2">
                  Heads-up: overlapping room bookings in this window —
                  {clashes.map((c, i) => (
                    <div key={i} className="mt-1">
                      {c.room?.name ?? 'Room TBD'} ({c.docNumber ?? '—'}): {fmtDateTime(c.startTime)} → {fmtDateTime(c.endTime)}
                    </div>
                  ))}
                  <div className="mt-1 text-orange-600">You can still submit — Administration will check room availability when assigning.</div>
                </div>
              )}

              {/* suggested rooms — right size + free in this window (best fit first) */}
              {roomHints && roomHints.suggestions.length > 0 && (
                <div className="mt-3 text-xs text-green-800 bg-green-50 border border-green-200 rounded-lg px-3 py-2">
                  <div className="font-medium mb-1">Suggested rooms for {form.attendees} attendee{form.attendees === 1 ? '' : 's'} — free in this window:</div>
                  <div className="flex flex-wrap gap-1.5">
                    {roomHints.suggestions.map((s) => (
                      <span key={s.id} className="border border-green-300 rounded-full px-2 py-0.5 bg-white">
                        <NavGlyph name="building" className="mr-1 inline-block h-4 w-4 align-[-2px]" /> {s.name} · seats {s.capacity}{s.location ? ` · ${s.location}` : ''}
                      </span>
                    ))}
                  </div>
                  <div className="mt-1 text-green-700">Administration makes the final assignment after approval.</div>
                </div>
              )}
              {roomHints?.noneAvailable && (
                <div className="mt-3 text-xs text-orange-700 bg-orange-50 border border-orange-200 rounded-lg px-3 py-2">
                  No room is free (or large enough) in this window — you can still submit; Administration may shift the time or find an alternative.
                </div>
              )}

              <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-gray-100 pt-3">
                {formTab === 'details' ? (
                  <Button variant="ghost" onClick={() => setFormTab('participants')}>
                    Next: Participate members{participantIds.length > 0 ? ` (${participantIds.length})` : ''} →
                  </Button>
                ) : (
                  <Button variant="ghost" onClick={() => setFormTab('details')}>← Back to details</Button>
                )}
                <Button onClick={submit} disabled={!valid || busy}>{busy ? 'Submitting…' : 'Submit Request'}</Button>
              </div>
            </Modal>
          )}

          <Card>
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-gray-200 text-left text-xs text-gray-500 uppercase tracking-wide">
                  <th className="px-4 py-3 font-medium">Doc No.</th>
                  {canAssign && <th className="px-4 py-3 font-medium">Requester</th>}
                  <th className="px-4 py-3 font-medium">Title</th>
                  <th className="px-4 py-3 font-medium text-center">Status</th>
                  <th className="px-4 py-3 font-medium">Level</th>
                  <th className="px-4 py-3 font-medium">Created</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {rows.length === 0 && <tr><td colSpan={canAssign ? 6 : 5}><Empty label="No meeting requests yet" /></td></tr>}
                {rows.map((r) => (
                  <tr key={r.id} className="hover:bg-gray-50">
                    <td className="px-4 py-3 font-medium">
                      <Link to={`/requests/${r.id}`} className="text-blue-600 hover:underline">{r.docNumber}</Link>
                    </td>
                    {canAssign && (
                      <td className="px-4 py-3">
                        {r.requester?.fullName ?? '—'}
                        <div className="text-xs text-gray-400">{r.department?.name ?? '—'}</div>
                      </td>
                    )}
                    <td className="px-4 py-3">{r.title}</td>
                    <td className="px-4 py-3 text-center">
                      <Badge color={STATUS_COLORS[r.status] ?? 'gray'}>{r.status}</Badge>
                    </td>
                    <td className="px-4 py-3 text-gray-500">{r.totalLevels ? `${r.currentLevel}/${r.totalLevels}` : '—'}</td>
                    <td className="px-4 py-3 text-gray-500">{fmtDate(r.createdAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Card>

          {canAssign && (
            <Card className="mt-5 p-5">
              <h2 className="font-semibold text-gray-800 mb-1 text-sm uppercase tracking-wide">
                Approved — waiting for room assignment ({queue.length})
              </h2>
              {queue.length === 0 ? (
                <Empty label="No approved requests waiting — all caught up" />
              ) : (
                <table className="w-full text-sm">
                  <thead>
                    <tr className="border-b border-gray-200 text-left text-xs text-gray-500 uppercase tracking-wide">
                      <th className="px-3 py-2 font-medium">Doc No.</th>
                      <th className="px-3 py-2 font-medium">Requester</th>
                      <th className="px-3 py-2 font-medium">Meeting</th>
                      <th className="px-3 py-2 font-medium">Schedule</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-100">
                    {queue.map((q) => (
                      <tr key={q.id} className="hover:bg-gray-50">
                        <td className="px-3 py-2 font-medium">
                          <Link to={`/requests/${q.id}`} className="text-blue-600 hover:underline">{q.docNumber}</Link>
                        </td>
                        <td className="px-3 py-2">
                          {q.requester?.fullName ?? '—'}
                          <div className="text-xs text-gray-400">{q.department?.name ?? '—'}</div>
                        </td>
                        <td className="px-3 py-2">{q.meetingRequest?.title ?? '—'} · {q.meetingRequest?.attendees ?? 1} pax</td>
                        <td className="px-3 py-2 text-gray-500 whitespace-nowrap">
                          {q.meetingRequest && `${fmtDateTime(q.meetingRequest.startTime)} → ${fmtDateTime(q.meetingRequest.endTime)}`}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </Card>
          )}
        </>
      )}

      {/* ---------- Tab: Calendar ---------- */}
      {tab === 'calendar' && (
        <>
          <MeetingMonthCalendar onBookSlot={openSlot} />

          {/* Rooms availability — informational only; Administration decides assignments */}
          <Card className="mb-5 p-5">
            <h2 className="font-semibold text-gray-800 mb-1 text-sm uppercase tracking-wide">Rooms availability (next 7 days)</h2>
            <p className="text-xs text-gray-400 mb-3">
              Information only — rooms are assigned by the Administration Department. A "booked" window may still free up, so submit your request anyway if you need one.
            </p>
            {rooms.length === 0 ? (
              <Empty label="No meeting rooms configured yet" />
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3">
                {rooms.map((r) => (
                  <div key={r.id} className="border border-gray-200 rounded-lg p-3">
                    <div className="flex items-center justify-between gap-2">
                      <div className="font-medium text-gray-800 text-sm">{r.name}</div>
                      <Badge color={ROOM_STATUS_BADGES[r.status] ?? 'gray'}>{r.status}</Badge>
                    </div>
                    <div className="text-xs text-gray-500 mt-0.5">
                      {r.location ? `${r.location} · ` : ''}seats {r.capacity}
                      {r.facilities ? ` · ${r.facilities}` : ''}
                    </div>
                    {r.bookings.length === 0 ? (
                      <div className="text-xs text-green-700 mt-2">No bookings in the next 7 days</div>
                    ) : (
                      <div className="mt-2 space-y-1">
                        <div className="text-xs text-gray-400 uppercase tracking-wide">Booked</div>
                        {r.bookings.map((b, i) => (
                          <div key={i} className="text-xs text-orange-700 bg-orange-50 rounded px-2 py-1">
                            {b.docNumber ?? '—'}: {fmtShort(b.startTime)}
                            {' → '}
                            {fmtShort(b.endTime)}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </Card>
        </>
      )}

      {/* ---------- Tab: Facilities (Administration only) ---------- */}
      {tab === 'facilities' && canAssign && (
        <Card className="mb-6 p-5">
          <div className="mb-3">
            <h2 className="font-semibold text-gray-800 text-sm uppercase tracking-wide">Facilities</h2>
            <p className="text-xs text-gray-500 mt-0.5">
              Master data for the room Facilities checkboxes (Plan §7). Hide a facility to remove it from the room
              form picker; delete only works when no room uses it.
            </p>
          </div>
          <div className="flex gap-2 mb-4 max-w-md">
            <div className="flex-1">
              <Input
                placeholder="New facility e.g. Whiteboard"
                value={newFacility}
                maxLength={40}
                onChange={(e) => setNewFacility(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') createFacility(); }}
              />
            </div>
            <Button onClick={createFacility} disabled={!newFacility.trim()}>Add facility</Button>
          </div>
          {error && <div className="mb-3 text-sm text-red-600 bg-red-50 rounded-lg px-3 py-2">{error}</div>}
          {facilities.length === 0 ? (
            <Empty label="No facilities yet — add the ones your rooms offer" />
          ) : (
            <>
              {/* Active — offered in the room form picker */}
              <div className="text-xs font-medium text-gray-400 uppercase tracking-wide mb-2">
                Active ({facilities.filter((f) => f.active).length})
              </div>
              <div className="flex flex-wrap gap-2 mb-5">
                {facilities.filter((f) => f.active).map((f) => <FacilityChip key={f.id} f={f} onToggle={toggleFacilityRow} onDelete={setDeletingFacility} />)}
                {facilities.filter((f) => f.active).length === 0 && <span className="text-xs text-gray-400">None active — rooms see no facility checkboxes</span>}
              </div>
              {/* Hidden — kept for room history, not offered */}
              {facilities.some((f) => !f.active) && (
                <>
                  <div className="text-xs font-medium text-gray-400 uppercase tracking-wide mb-2">Hidden ({facilities.filter((f) => !f.active).length})</div>
                  <div className="flex flex-wrap gap-2">
                    {facilities.filter((f) => !f.active).map((f) => <FacilityChip key={f.id} f={f} onToggle={toggleFacilityRow} onDelete={setDeletingFacility} />)}
                  </div>
                </>
              )}
            </>
          )}
        </Card>
      )}

      {deletingFacility && (
        <ConfirmDialog
          title={`Delete facility "${deletingFacility.name}"?`}
          description={
            (deletingFacility.roomCount ?? 0) > 0
              ? `${deletingFacility.roomCount} room(s) use this facility — deletion will be refused. Hide it instead.`
              : 'No room uses this facility. This cannot be undone.'
          }
          confirmLabel="Delete"
          variant="danger"
          onConfirm={async () => {
            const ok = await doDeleteFacility(deletingFacility);
            if (ok) setDeletingFacility(null);
          }}
          onClose={() => setDeletingFacility(null)}
        />
      )}

      {/* ---------- Tab: Room setup (Administration only) ---------- */}
      {tab === 'setup' && canAssign && (
        <>
          <Card className="mb-5 p-5">
            <div className="flex items-center justify-between mb-3">
              <h2 className="font-semibold text-gray-800 text-sm uppercase tracking-wide">Room setup</h2>
              <Button
                variant="ghost"
                onClick={() => {
                  setShowRoomForm(!showRoomForm);
                  setEditingRoom(null);
                  setRoomForm({ name: '', location: '', capacity: 8, facilities: [], status: 'AVAILABLE' });
                }}
              >
                {showRoomForm ? 'Close' : '+ Add Room'}
              </Button>
            </div>

            {showRoomForm && (
              <Modal
                title={editingRoom ? `Edit room — ${editingRoom.name}` : 'Add room'}
                error={modalError}
                onClose={() => { setShowRoomForm(false); setEditingRoom(null); setModalError(''); }}
              >
                <div className="space-y-3">
                  <div>
                    <label htmlFor="meeting-rooms-room-name" className="block text-xs text-gray-500 mb-1">Room name *</label>
                    <Input id="meeting-rooms-room-name" placeholder="Room name *" value={roomForm.name} onChange={(e) => setRoomForm({ ...roomForm, name: e.target.value })} />
                  </div>
                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label htmlFor="meeting-rooms-location" className="block text-xs text-gray-500 mb-1">Location</label>
                      <Input id="meeting-rooms-location" placeholder="e.g. 2nd floor" value={roomForm.location} onChange={(e) => setRoomForm({ ...roomForm, location: e.target.value })} />
                    </div>
                    <div>
                      <label htmlFor="meeting-rooms-capacity" className="block text-xs text-gray-500 mb-1">Capacity</label>
                      <NumberField id="meeting-rooms-capacity" min={1} integer placeholder="Capacity" value={roomForm.capacity} onChange={(capacity) => setRoomForm({ ...roomForm, capacity })} />
                    </div>
                  </div>
                  <div>
                    <label className="block text-xs text-gray-500 mb-1">Facilities</label>
                    <div className="flex flex-wrap gap-3 mb-2">
                      {facilities.filter((f) => f.active).map((f) => (
                        <label key={f.id} className="flex items-center gap-1.5 text-sm text-gray-700">
                          <input type="checkbox" className="accent-yellow-600" checked={selectedFacilities().includes(f.name)} onChange={() => toggleFacility(f.name)} />
                          {f.name}
                        </label>
                      ))}
                    </div>
                    {selectedFacilities().some((x) => !facilities.some((f) => f.name === x)) && (
                      <Input
                        value={selectedFacilities().filter((x) => !facilities.some((f) => f.name === x)).join(', ')}
                        readOnly
                        title="Legacy free-text values kept on this room — manage them in the Facilities tab"
                      />
                    )}
                  </div>
                  <div className="flex justify-end gap-2 pt-2">
                    <Button variant="ghost" onClick={() => { setShowRoomForm(false); setEditingRoom(null); }}>Cancel</Button>
                    {editingRoom ? (
                      <Button onClick={saveRoom} disabled={!roomForm.name.trim()}>Save</Button>
                    ) : (
                      <Button onClick={createRoom} disabled={!roomForm.name.trim()}>Add Room</Button>
                    )}
                  </div>
                </div>
              </Modal>
            )}

            {setup.length === 0 ? (
              <Empty label="No rooms configured yet" />
            ) : (
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-gray-200 text-left text-xs text-gray-500 uppercase tracking-wide">
                    <th className="px-3 py-2 font-medium">Name</th>
                    <th className="px-3 py-2 font-medium">Location</th>
                    <th className="px-3 py-2 font-medium">Capacity</th>
                    <th className="px-3 py-2 font-medium">Facilities</th>
                    <th className="px-3 py-2 font-medium text-center">Status</th>
                    <th className="px-3 py-2 font-medium text-center">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100">
                  {setup.map((room) => (
                    <tr key={room.id} className="hover:bg-gray-50">
                      <td className="px-3 py-2 font-medium">{room.name}</td>
                      <td className="px-3 py-2">{room.location ?? '—'}</td>
                      <td className="px-3 py-2">{room.capacity}</td>
                      <td className="px-3 py-2">
                        <div className="flex flex-wrap gap-1 max-w-xs">
                          {(room.facilities ?? '').split(',').map((x) => x.trim()).filter(Boolean).map((name) => {
                            const known = facilities.find((f) => f.name === name);
                            return known && !known.active
                              ? <span key={name} className="text-xs border border-gray-200 rounded-full px-2 py-0.5 text-gray-400 line-through" title="Facility hidden from the picker">{name}</span>
                              : <span key={name} className="text-xs border border-gray-200 rounded-full px-2 py-0.5 text-gray-600">{name}</span>;
                          })}
                          {(room.facilities ?? '').trim() === '' && <span className="text-gray-400">—</span>}
                        </div>
                      </td>
                      <td className="px-3 py-2 text-center"><Badge color={ROOM_STATUS_BADGES[room.status] ?? 'gray'}>{room.status}</Badge></td>
                      <td className="px-3 py-2 text-center whitespace-nowrap">
                        <button
                          className="text-blue-600 hover:underline mr-3"
                          onClick={() => {
                            setShowRoomForm(true); // open BEFORE editing so the modal mounts in edit mode
                            setEditingRoom(room);
                            setRoomForm({ name: room.name, location: room.location ?? '', capacity: room.capacity, facilities: room.facilities ?? '', status: room.status });
                            setModalError('');
                            window.scrollTo({ top: 0, behavior: 'smooth' });
                          }}
                        >
                          Edit
                        </button>
                        <button className="text-red-600 hover:underline" onClick={() => setDeletingRoom(room)}>Delete</button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </Card>

          {deletingRoom && (
            <ConfirmDialog
              title={`Delete room ${deletingRoom.name}?`}
              description="Rooms with active bookings cannot be deleted. This cannot be undone."
              confirmLabel="Delete"
              variant="danger"
              onConfirm={async () => {
                const ok = await doDeleteRoom(deletingRoom);
                if (ok) setDeletingRoom(null);
              }}
              onClose={() => setDeletingRoom(null)}
            />
          )}
        </>
      )}
      {/* ⏰ backdated-submit confirmation (submit()'s guard opens this for past windows) */}
      {confirmPast && (
        <ConfirmDialog
          title="Booking window already ended"
          description={
            <>
              This slot ({fmtDateTime(confirmPast.start)} → {fmtDateTime(confirmPast.end)}) is already in
              the past — submitting records a retroactive booking for a meeting that already happened,
              not a future reservation. Submit anyway?
            </>
          }
          confirmLabel="Submit anyway"
          onConfirm={async () => {
            await doSubmit();
            setConfirmPast(null);
          }}
          onClose={() => setConfirmPast(null)}
        />
      )}
    </div>
  );
}

const ROOM_STATUS_BADGES: Record<string, 'green' | 'blue' | 'orange' | 'yellow' | 'red'> = {
  AVAILABLE: 'green',
  BOOKED: 'orange',
  IN_USE: 'blue',
  UNDER_MAINTENANCE: 'yellow',
  OUT_OF_SERVICE: 'red',
};

/** One facility chip in the Facilities tab — name, usage count, Hide/Show + Delete. */
function FacilityChip({
  f,
  onToggle,
  onDelete,
}: {
  f: FacilityRow;
  onToggle: (f: FacilityRow) => void;
  onDelete: (f: FacilityRow) => void;
}) {
  return (
    <div className={`flex items-center gap-2 border rounded-full px-3 py-1.5 text-sm ${f.active ? 'border-gray-200 bg-white' : 'border-gray-200 bg-gray-50'}`}>
      <span className={f.active ? 'text-gray-800' : 'text-gray-400 line-through'}>{f.name}</span>
      <span
        className="text-xs text-gray-400"
        title={f.roomCount ? `${f.roomCount} room(s) use this facility` : 'Not used by any room yet'}
      >
        · {f.roomCount ?? 0} room{(f.roomCount ?? 0) === 1 ? '' : 's'}
      </span>
      <button className="text-blue-600 hover:underline text-xs" onClick={() => onToggle(f)}>{f.active ? 'Hide' : 'Show'}</button>
      <button className="text-red-600 hover:underline text-xs" onClick={() => onDelete(f)}>Delete</button>
    </div>
  );
}
