import { useCallback, useEffect, useMemo, useState } from 'react';
import { api } from '../api';
import { Badge, Button, Card } from './ui';
import { useLatestRequest } from '../util/latestRequest';

interface CalBooking {
  requestId: string;
  docNumber?: string;
  requester?: string;
  title: string;
  attendees: number;
  attendeeNames?: string | null;
  participants?: Array<{ name: string; rsvp?: string | null }>;
  rsvpCounts?: { join: number; busy: number; pending: number };
  status: string;
  startTime: string;
  endTime: string;
}
interface CalRoom {
  id: string;
  name: string;
  location?: string;
  capacity: number;
  facilities?: string;
  status: string;
  bookings: CalBooking[];
}
interface MonthData {
  monthStart: string;
  monthEnd: string;
  rooms: CalRoom[];
}
export interface Holiday {
  date: string; // YYYY-MM-DD
  name: string;
}
export interface PrefillSlot {
  dateKey: string; // YYYY-MM-DD (Yangon)
  roomId: string;
  roomName?: string;
  startLocal: string; // datetime-local value
  endLocal: string;
}

const ROOM_STATUS: Record<string, 'green' | 'blue' | 'orange' | 'yellow' | 'red'> = {
  AVAILABLE: 'green',
  BOOKED: 'orange',
  IN_USE: 'blue',
  UNDER_MAINTENANCE: 'yellow',
  OUT_OF_SERVICE: 'red',
};

// chip color by booking status — contrasts the live bookings against the room status
const BOOKING_CHIP: Record<string, string> = {
  PENDING_APPROVAL: 'bg-amber-100 text-amber-800 border-amber-200 hover:bg-amber-200',
  APPROVED: 'bg-green-100 text-green-800 border-green-200 hover:bg-green-200',
  IN_PROGRESS: 'bg-blue-100 text-blue-800 border-blue-200 hover:bg-blue-200',
  COMPLETED: 'bg-gray-100 text-gray-600 border-gray-200 hover:bg-gray-200',
};
const BOOKING_DOT: Record<string, string> = {
  PENDING_APPROVAL: 'bg-amber-400',
  APPROVED: 'bg-green-500',
  IN_PROGRESS: 'bg-blue-500',
  COMPLETED: 'bg-gray-400',
};

const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const DAY_MS = 86_400_000;

// The office runs on Asia/Yangon (UTC+6:30, no DST) — Plan v3.0 §2 locale.
const TZ = 'Asia/Yangon';
function yangonParts(date: Date): { y: number; m: number; d: number; hh: number; mm: number } {
  const f = new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
  });
  const p: Record<string, string> = {};
  for (const part of f.formatToParts(date)) p[part.type] = part.value;
  return { y: Number(p.year), m: Number(p.month), d: Number(p.day), hh: Number(p.hour) % 24, mm: Number(p.minute) };
}
function yangonDayKey(date: Date): string {
  const { y, m, d } = yangonParts(date);
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}
/** datetime-local value (Yangon wall clock) of an instant */
function yangonLocalInput(date: Date): string {
  const { y, m, d, hh, mm } = yangonParts(date);
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}T${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
}
function timeLabel(iso: string): string {
  const { hh, mm } = yangonParts(new Date(iso));
  return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
}
/** UTC instant of a Yangon wall-clock time (offset +06:30, no DST) */
function yangonToUtc(dateKey: string, hh: number, mm = 0): Date {
  return new Date(`${dateKey}T${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:00+06:30`);
}

/** Attendee names shown on the calendar: free-text names + invited AMS participants with their RSVP. */
function attendeeLabels(b: CalBooking): string[] {
  const names: string[] = [];
  for (const part of String(b.attendeeNames ?? '').split(/[;,\n]+/).map((s) => s.trim()).filter(Boolean)) {
    if (!names.includes(part)) names.push(part);
  }
  for (const p of b.participants ?? []) {
    if (!p?.name) continue;
    const rsvp = p.rsvp === 'JOIN' ? 'Join' : p.rsvp === 'BUSY' ? 'Busy' : '';
    const label = rsvp ? `${p.name} (${rsvp})` : p.name;
    if (!names.some((n) => n === p.name || n.startsWith(`${p.name} (`))) names.push(label);
  }
  return names;
}

/** Join / Busy / Pending RSVP count label shown on the calendar. */
function rsvpCountLabel(b: CalBooking): string {
  const c = b.rsvpCounts;
  if (!c) return '';
  const total = (c.join ?? 0) + (c.busy ?? 0) + (c.pending ?? 0);
  if (total === 0) return '';
  return `✅ ${c.join ?? 0} Join · ❌ ${c.busy ?? 0} Busy · ⏳ ${c.pending ?? 0} Pending`;
}

/** bookings overlapping the given Yangon day (multi-day meetings appear on each day) */
function bookingsOn(room: CalRoom, dayKeyStr: string): CalBooking[] {
  const dayStart = yangonToUtc(dayKeyStr, 0).getTime();
  const dayEnd = dayStart + DAY_MS;
  return room.bookings
    .filter((b) => new Date(b.startTime).getTime() < dayEnd && new Date(b.endTime).getTime() > dayStart)
    .sort((a, b) => new Date(a.startTime).getTime() - new Date(b.startTime).getTime());
}

/**
 * Monthly availability calendar (Plan §7): one month, Monday-first week grid,
 * Asia/Yangon working days. Weekends and public holidays are tinted and named.
 * Clicking a day shows the room-by-room details below; a "Request a room" button
 * there opens the request form pre-filled for that day.
 */
export function MeetingMonthCalendar({ onBookSlot }: { onBookSlot?: (slot: PrefillSlot) => void }) {
  const now = new Date();
  const nowParts = yangonParts(now);
  const [year, setYear] = useState(nowParts.y);
  const [month, setMonth] = useState(nowParts.m - 1); // 0-11
  const [data, setData] = useState<MonthData | null>(null);
  const [holidays, setHolidays] = useState<Holiday[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [error, setError] = useState('');
  // focus on one room ('' = all rooms)
  const [roomFilter, setRoomFilter] = useState('');
  const visibleRooms = useMemo(
    () => (data && roomFilter ? data.rooms.filter((r) => r.id === roomFilter) : data?.rooms) ?? [],
    [data, roomFilter],
  );

  const loadLatest = useLatestRequest();
  const load = useCallback(() => {
    const start = new Date(Date.UTC(year, month, 1));
    const end = new Date(Date.UTC(year, month + 1, 1));
    const still = loadLatest.begin();
    api<MonthData>(`/meeting-rooms/availability/month?start=${encodeURIComponent(start.toISOString())}&end=${encodeURIComponent(end.toISOString())}`)
      .then((d) => {
        if (!still()) return;
        setData(d);
        setError('');
      })
      .catch((e) => { if (still()) setError(e instanceof Error ? e.message : 'Failed to load calendar'); });
    api<Holiday[]>(`/settings/holidays/${year}`).then((rows) => { if (still()) setHolidays(rows); }).catch(() => { if (still()) setHolidays([]); });
  }, [year, month, loadLatest]);
  useEffect(load, [load]);

  const holidayMap = useMemo(() => Object.fromEntries(holidays.map((h) => [h.date, h.name])), [holidays]);

  const days = useMemo(() => {
    const first = new Date(Date.UTC(year, month, 1));
    const lead = (first.getUTCDay() + 6) % 7; // Monday-first grid
    const cells: { key: string; day: number; inMonth: boolean }[] = [];
    for (let i = 0; i < lead; i++) cells.push({ key: `lead-${i}`, day: 0, inMonth: false });
    const daysInMonth = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
    for (let d = 1; d <= daysInMonth; d++) cells.push({ key: `${year}-${String(month + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`, day: d, inMonth: true });
    while (cells.length % 7 !== 0) cells.push({ key: `tail-${cells.length}`, day: 0, inMonth: false });
    return cells;
  }, [year, month]);

  const monthName = new Date(Date.UTC(year, month, 1)).toLocaleString(undefined, { month: 'long', year: 'numeric', timeZone: 'UTC' });
  const todayKey = yangonDayKey(now);
  const isCurrentMonth = year === nowParts.y && month === nowParts.m - 1;
  const monthBookingCount = useMemo(
    () => visibleRooms.reduce((n, r) => n + r.bookings.length, 0),
    [visibleRooms],
  );

  const prevMonth = () => (month === 0 ? (setYear(year - 1), setMonth(11)) : setMonth(month - 1));
  const nextMonth = () => (month === 11 ? (setYear(year + 1), setMonth(0)) : setMonth(month + 1));
  const thisMonth = () => {
    setYear(nowParts.y);
    setMonth(nowParts.m - 1);
  };

  /** weekend or public holiday — tinted in the grid */
  const nonWorkingDay = (key: string): 'weekend' | 'holiday' | null => {
    const dow = new Date(`${key}T00:00:00Z`).getUTCDay();
    if (dow === 0 || dow === 6) return holidayMap[key] ? 'holiday' : 'weekend';
    if (holidayMap[key]) return 'holiday';
    return null;
  };

  const clickDay = (key: string) => setSelected((cur) => (cur === key ? null : key));

  /** Open the request form for the selected day on the best free room. */
  const requestSelectedDay = () => {
    if (!selected || !onBookSlot || !data) return;
    const pool = visibleRooms.length > 0 ? visibleRooms : data.rooms;
    const freeOnDay = (r: CalRoom) => bookingsOn(r, selected).length === 0;
    const room =
      pool.find((r) => (r.status === 'AVAILABLE' || r.status === 'BOOKED' || r.status === 'IN_USE') && freeOnDay(r)) ??
      pool.find((r) => r.status === 'AVAILABLE' || r.status === 'BOOKED' || r.status === 'IN_USE') ??
      pool[0];
    if (!room) return;
    onBookSlot({
      dateKey: selected,
      roomId: room.id,
      roomName: room.name,
      startLocal: yangonLocalInput(yangonToUtc(selected, 9)),
      endLocal: yangonLocalInput(yangonToUtc(selected, 10)),
    });
  };

  const selectedDayBookings = useMemo(() => {
    if (!data || !selected) return [];
    return visibleRooms.map((r) => ({ room: r, items: bookingsOn(r, selected) }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data, selected, visibleRooms]);
  const selectedDayHoliday = selected ? holidayMap[selected] : undefined;
  const selectedDayFreeRooms = selectedDayBookings.filter((x) => x.items.length === 0).map((x) => x.room.name);

  return (
    <Card className="mb-5 overflow-hidden">
      {/* Header: title + month navigation */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-gray-100 px-5 py-4">
        <div>
          <h2 className="text-sm font-semibold uppercase tracking-wide text-gray-800">Room availability calendar</h2>
          <p className="mt-0.5 text-xs text-gray-400">
            {monthBookingCount} booking{monthBookingCount === 1 ? '' : 's'} this month · times in Myanmar (Yangon)
          </p>
        </div>
        <div className="flex items-center gap-1.5">
          <Button variant="ghost" onClick={prevMonth} aria-label="Previous month">←</Button>
          <span className="min-w-[9rem] text-center text-sm font-semibold text-gray-800">{monthName}</span>
          <Button variant="ghost" onClick={nextMonth} aria-label="Next month">→</Button>
          <Button variant="ghost" onClick={thisMonth} disabled={isCurrentMonth}>Today</Button>
        </div>
      </div>

      {/* Toolbar: room filter + compact legend */}
      <div className="flex flex-wrap items-center justify-between gap-3 px-5 py-3">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-[11px] text-gray-500">
          <span className="inline-flex items-center gap-1.5"><span className="h-2.5 w-2.5 rounded-sm bg-amber-300" /> Pending</span>
          <span className="inline-flex items-center gap-1.5"><span className="h-2.5 w-2.5 rounded-sm bg-green-400" /> Approved</span>
          <span className="inline-flex items-center gap-1.5"><span className="h-2.5 w-2.5 rounded-sm bg-blue-400" /> In use</span>
          <span className="inline-flex items-center gap-1.5"><span className="h-2.5 w-2.5 rounded-sm border border-orange-200 bg-orange-100" /> Weekend</span>
          <span className="inline-flex items-center gap-1.5"><span className="h-2.5 w-2.5 rounded-sm border border-red-200 bg-red-100" /> Public holiday</span>
        </div>
        <label className="flex items-center gap-2 text-xs text-gray-500">
          Room
          <select
            className="rounded-lg border border-gray-300 bg-white px-2 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-gold/60"
            value={roomFilter}
            onChange={(e) => setRoomFilter(e.target.value)}
          >
            <option value="">All rooms</option>
            {(data?.rooms ?? []).map((r) => (
              <option key={r.id} value={r.id}>{r.name}</option>
            ))}
          </select>
        </label>
      </div>

      {error && <div className="mx-5 mb-3 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-600">{error}</div>}

      {/* Room roster */}
      {data && data.rooms.length > 0 && (
        <div className="flex flex-wrap gap-2 px-5 pb-3">
          {visibleRooms.map((r) => (
            <div key={r.id} className="flex items-center gap-2 rounded-lg border border-gray-200 bg-gray-50/60 px-2.5 py-1.5">
              <span className="text-xs font-medium text-gray-800">{r.name}</span>
              <Badge color={ROOM_STATUS[r.status] ?? 'gray'}>{r.status.replace('_', ' ')}</Badge>
              <span className="text-[11px] text-gray-400">
                seats {r.capacity}{r.location ? ` · ${r.location}` : ''}
              </span>
            </div>
          ))}
        </div>
      )}

      {!data ? (
        <div className="px-5 pb-5">
          <div className="grid grid-cols-7 gap-1 animate-pulse">
            {Array.from({ length: 35 }).map((_, i) => (
              <div key={i} className="h-20 rounded-lg bg-gray-100" />
            ))}
          </div>
          <div className="mt-3 text-center text-xs text-gray-400">Loading calendar…</div>
        </div>
      ) : data.rooms.length === 0 ? (
        <div className="px-5 pb-6 text-center text-sm text-gray-400">No meeting rooms configured yet</div>
      ) : (
        <div className="px-5 pb-4">
          <div className="overflow-x-auto">
            <table className="w-full min-w-[760px] border-separate border-spacing-1">
              <thead>
                <tr>
                  {WEEKDAYS.map((w, i) => (
                    <th
                      key={w}
                      className={`px-1 pb-1 text-left text-[11px] font-semibold uppercase tracking-wide ${
                        i >= 5 ? 'text-orange-400' : 'text-gray-400'
                      }`}
                    >
                      {w}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {Array.from({ length: Math.ceil(days.length / 7) }, (_, week) => (
                  <tr key={week}>
                    {days.slice(week * 7, week * 7 + 7).map((c) => {
                      if (!c.inMonth) return <td key={c.key} className="h-24 rounded-lg bg-gray-50/50" />;
                      const nwd = nonWorkingDay(c.key);
                      const isToday = c.key === todayKey;
                      const isSelected = selected === c.key;
                      const dayBookings = visibleRooms.flatMap((r) =>
                        bookingsOn(r, c.key).map((b) => ({ room: r, b })),
                      );
                      const shown = dayBookings.slice(0, 2);
                      const extra = dayBookings.length - shown.length;
                      const cellBg = isToday
                        ? 'bg-yellow-50'
                        : nwd === 'holiday'
                          ? 'bg-red-50'
                          : nwd === 'weekend'
                            ? 'bg-orange-50/70'
                            : 'bg-white';
                      return (
                        <td
                          key={c.key}
                          role="button"
                          tabIndex={0}
                          aria-label={`${c.key}${dayBookings.length ? `, ${dayBookings.length} booking${dayBookings.length === 1 ? '' : 's'}` : ', free'}`}
                          title={nwd === 'holiday' ? `Public holiday — ${holidayMap[c.key]}` : nwd === 'weekend' ? 'Weekend' : undefined}
                          onClick={() => clickDay(c.key)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' || e.key === ' ') {
                              e.preventDefault();
                              clickDay(c.key);
                            }
                          }}
                          className={`h-24 min-w-[104px] cursor-pointer rounded-lg border p-1.5 align-top text-left transition-shadow focus:outline-none focus:ring-2 focus:ring-yellow-500/60 ${
                            isSelected ? 'border-blue-400 ring-2 ring-blue-300' : isToday ? 'border-yellow-400' : 'border-gray-200'
                          } ${cellBg} hover:shadow-sm`}
                        >
                          <div className="flex items-center justify-between gap-1">
                            <span
                              className={`text-[11px] font-semibold ${
                                isToday ? 'flex h-5 w-5 items-center justify-center rounded-full bg-yellow-500 text-white' : nwd === 'holiday' ? 'text-red-500' : nwd === 'weekend' ? 'text-orange-500' : 'text-gray-500'
                              }`}
                            >
                              {c.day}
                            </span>
                            {isToday && <span className="text-[9px] font-semibold uppercase tracking-wide text-yellow-700">Today</span>}
                          </div>
                          {nwd === 'holiday' && (
                            <div className="truncate text-[9px] leading-tight text-red-500" title={holidayMap[c.key]}>
                              {holidayMap[c.key]}
                            </div>
                          )}
                          <div className="mt-1 space-y-0.5">
                            {shown.map(({ room, b }) => (
                              <div
                                key={room.id + b.requestId}
                                className={`truncate rounded border px-1 py-0.5 text-[10px] leading-tight ${BOOKING_CHIP[b.status] ?? 'border-gray-200 bg-gray-100 text-gray-600'}`}
                                title={`${room.name} — ${b.docNumber ?? b.title} · ${timeLabel(b.startTime)}→${timeLabel(b.endTime)}${attendeeLabels(b).length ? ` · 👥 ${attendeeLabels(b).join(', ')}` : ''}${rsvpCountLabel(b) ? ` · ${rsvpCountLabel(b)}` : ''}`}
                              >
                                <span className="font-medium">{timeLabel(b.startTime)}</span> {room.name}
                                {roomFilter ? '' : ' · '}{roomFilter ? '' : (b.docNumber ?? b.title)}
                              </div>
                            ))}
                            {extra > 0 && (
                              <div className="pl-1 text-[10px] font-medium text-gray-400">+{extra} more</div>
                            )}
                          </div>
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="mt-3 text-[11px] text-gray-400">
            Click a day to see which rooms are booked and which are free. Rooms are assigned by the Administration Department.
          </p>
        </div>
      )}

      {/* Selected-day details panel */}
      {selected && data && (
        <div className="border-t border-gray-100 bg-gray-50/40 px-5 py-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <div className="text-xs font-semibold uppercase tracking-wide text-gray-500">Selected day</div>
              <div className="text-sm font-semibold text-gray-800">
                {new Date(`${selected}T00:00:00Z`).toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' })}
              </div>
            </div>
            {onBookSlot && (
              <Button onClick={requestSelectedDay}>
                + Request a room for this day
              </Button>
            )}
          </div>

          {selectedDayHoliday && (
            <div className="mt-2 inline-block rounded bg-red-50 px-2 py-1 text-xs text-red-600">
              Public holiday — {selectedDayHoliday}. Avoid scheduling meetings on this day.
            </div>
          )}

          <div className="mt-3 space-y-2">
            {selectedDayBookings.every((x) => x.items.length === 0) ? (
              <div className="rounded-lg border border-green-200 bg-green-50 px-3 py-2 text-sm text-green-800">
                All rooms are free on this day
                {selectedDayFreeRooms.length > 0 ? ` (${selectedDayFreeRooms.join(', ')})` : ''}. ✅
              </div>
            ) : (
              selectedDayBookings.map(({ room, items }) => (
                <div key={room.id} className="flex flex-wrap items-center gap-2 rounded-lg border border-gray-200 bg-white px-3 py-2">
                  <Badge color={ROOM_STATUS[room.status] ?? 'gray'}>{room.name}</Badge>
                  {items.length === 0 ? (
                    <span className="text-xs text-green-700">Free</span>
                  ) : (
                    items.map((b) => {
                      const names = attendeeLabels(b);
                      const rsvpCount = rsvpCountLabel(b);
                      return (
                        <div key={b.requestId} className="flex min-w-0 max-w-full flex-col gap-1">
                          <a
                            href={`/requests/${b.requestId}`}
                            className={`inline-flex w-fit max-w-full items-center gap-1.5 rounded border px-2 py-0.5 text-xs ${BOOKING_CHIP[b.status] ?? 'border-gray-200 bg-gray-100 text-gray-600'}`}
                            title={`${b.title}${b.requester ? ` · ${b.requester}` : ''}`}
                          >
                            <span className={`h-1.5 w-1.5 rounded-full ${BOOKING_DOT[b.status] ?? 'bg-gray-400'}`} />
                            <span className="font-medium">{b.docNumber ?? '—'}</span>
                            <span>{timeLabel(b.startTime)} → {timeLabel(b.endTime)}</span>
                            <span className="max-w-[16rem] truncate text-gray-500">{b.title}</span>
                          </a>
                          {names.length > 0 && (
                            <div className="max-w-[24rem] truncate pl-3 text-[11px] text-gray-500" title={names.join(', ')}>
                              👥 {names.join(', ')}
                            </div>
                          )}
                          {rsvpCount && (
                            <div className="pl-3 text-[11px] font-medium text-gray-600">{rsvpCount}</div>
                          )}
                        </div>
                      );
                    })
                  )}
                </div>
              ))
            )}
          </div>
          {onBookSlot && selectedDayFreeRooms.length > 0 && (
            <p className="mt-2 text-[11px] text-gray-400">
              The form opens with 09:00–10:00 on the first free room — you can change the time and room in the request.
            </p>
          )}
        </div>
      )}
    </Card>
  );
}
