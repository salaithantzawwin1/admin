import { Fragment, useCallback, useEffect, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { NavGlyph } from '../components/NavIcons';
import { api, getToken, hasPermission } from '../api';
import { Badge, Button, Card, Empty, Input, PageHeader, Select } from '../components/ui';
import { Modal } from '../components/Modal';
import { CarRequestForm } from '../components/CarRequestForm';
import { DriverAckStages } from '../components/CarPanel';
import { toast } from '../components/Toast';
import { fmtDate, fmtDateTime, fmtShort, fmtTime } from '../util/yangonTime';
import { useLatestRequest } from '../util/latestRequest';

interface FleetVehicle {
  id: string;
  vehicleNo: string;
  brandModel: string;
  status: string;
  /** departure recorded, no return yet — the server holds the car (Step 3) */
  overdueReturn?: boolean;
  bookings: {
    docNumber?: string;
    startDate: string;
    endDate: string;
    estimatedReturnAt?: string | null;
    /** requester-reported wait (⏰ 15/30 on the "car is ready" card) */
    requesterDelayUntil?: string | null;
    likelyFreeFrom?: string | null;
    /** assigned driver, when Administration has already picked one */
    driverName?: string | null;
  }[];
}

// Prisma VehicleStatus enum values + the derived BOOKED state (future-only
// bookings — orange, matching the booked-window chips below the card)
const VEHICLE_STATUS: Record<string, 'green' | 'blue' | 'yellow' | 'red' | 'gray' | 'orange'> = {
  AVAILABLE: 'green',
  BOOKED: 'orange',
  IN_USE: 'blue',
  UNDER_MAINTENANCE: 'yellow',
  OUT_OF_SERVICE: 'red',
};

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
  carRequest?: {
    startDate?: string;
    endDate?: string;
    /** cleared on release too — null means "no car picked for this request" */
    vehicleId?: string | null;
    /** assigned driver — shown under the status pill in the list */
    driver?: { name?: string } | null;
    /** shared-trip group — every member shows the ONE ride's driver taps */
    sharedTripId?: string | null;
    /** shared ride's effective planned end = latest endDate in the group */
    sharedEndDate?: string;
    /** the OTHER trips on this shared ride - rendered as the shared trip badge */
    sharedWith?: string[];
    sharedRide?: {
      docNumber?: string;
      notedAt?: string | null;
      arrivedAt?: string | null;
      departedAt?: string | null;
      backAtOfficeAt?: string | null;
    } | null;
    assignment?: {
      id: string;
      assignedAt: string;
      /** set when the janitor/Administration released the booking — a car WAS picked */
      releasedAt?: string | null;
      driverNotedAt?: string | null;
      driverArrivedAt?: string | null;
      departedAt?: string | null;
      driverBackAtOfficeAt?: string | null;
      estimatedReturnAt?: string | null;
      /** who the booking was for — kept so a released row still names them */
      vehicle?: { vehicleNo?: string } | null;
      driver?: { name?: string } | null;
    } | null;
  } | null;
}

/** One released/active booking row, as the request list and the queue see it. */
export type RowAssignment = NonNullable<NonNullable<RequestRow['carRequest']>['assignment']>;

interface QueueRow {
  id: string;
  docNumber: string;
  status: string;
  requester: { fullName: string };
  department?: { name: string } | null;
  carRequest?: {
    destination: string;
    startDate: string;
    endDate: string;
    vehicleTypeRequired?: string | null;
    passengers: number;
    /** present when a car+driver were dispatched and the booking was released */
    assignment?: RowAssignment | null;
  } | null;
}

/** Pending optional manager acks — rows the backend returns for MY department(s). */
interface ManagerAckRow {
  id: string;
  docNumber: string;
  title: string;
  status: string;
  requester: { fullName: string };
  department?: { name: string } | null;
  carRequest?: { destination: string; startDate: string; endDate: string } | null;
}

/** the live ETA chip - red when the driver's ETA passes the planned end. */
function EtaChip({ eta, plannedEnd }: { eta: string; plannedEnd?: string }) {
  const late = plannedEnd ? new Date(eta) > new Date(plannedEnd) : false;
  return (
    <span
      className={`inline-flex items-center gap-1 mt-1 px-2 py-0.5 rounded-full text-xs font-medium border ${late ? 'bg-red-50 border-red-200 text-red-700' : 'bg-blue-50 border-blue-200 text-blue-700'}`}
      title={`Driver reported the car back at ${fmtDateTime(eta)}`}
    >
      <NavGlyph name="clock" className="w-3.5 h-3.5" /> ETA {fmtTime(eta)}{late ? ' · late' : ''}
    </span>
  );
}



/** Shared head of the approved-unassigned queue tables. */
function QueueTableHead() {
  return (
    <thead>
      <tr className="border-b border-gray-200 text-left text-xs text-gray-500 uppercase tracking-wide">
        <th className="px-3 py-2 font-medium">Doc No.</th>
        <th className="px-3 py-2 font-medium">Requester</th>
        <th className="px-3 py-2 font-medium">Destination</th>
        <th className="px-3 py-2 font-medium">Schedule</th>
        <th className="px-3 py-2 font-medium">Type / Pax</th>
      </tr>
    </thead>
  );
}

/**
 * One row of the approved-unassigned queue.
 * `past` — the trip window already ended without a car: tinted red and tagged,
 * because it can no longer be served (it auto-closes 24h after the window).
 * A still-open window whose START time has passed gets a softer amber note —
 * the trip can still happen late, so it stays in the live group.
 */
function QueueRowView({ q, past }: { q: QueueRow; past: boolean }) {
  const startPassed = !past && !!q.carRequest && new Date(q.carRequest.startDate) < new Date();
  return (
    <tr className={`hover:bg-gray-50 ${past ? 'bg-red-50/40' : ''}`}>
      <td className="whitespace-nowrap px-3 py-2 font-medium">
        <Link to={`/car-requests/${q.id}`} className="text-blue-600 hover:underline">{q.docNumber}</Link>
        {past && (
          <span className="block text-[11px] font-medium text-red-600 mt-0.5"><NavGlyph name="x" className="w-3.5 h-3.5 inline align-[-2px]" /> window passed</span>
        )}
      </td>
      <td className="px-3 py-2">
        {q.requester?.fullName ?? '—'}
        <div className="text-xs text-gray-400">{q.department?.name ?? '—'}</div>
      </td>
      <td className="px-3 py-2">{q.carRequest?.destination ?? '—'}</td>
      <td className="px-3 py-2 text-gray-500 whitespace-nowrap">
        {q.carRequest && `${fmtDateTime(q.carRequest.startDate)} → ${fmtDateTime(q.carRequest.endDate)}`}
        {q.carRequest?.assignment ? (
          <ReleasedTripNote a={q.carRequest.assignment} />
        ) : (
          startPassed && (
            <div className="text-xs text-amber-600 mt-0.5"><NavGlyph name="alert" className="w-3.5 h-3.5 inline align-[-2px]" /> start time passed — still no vehicle</div>
          )
        )}
      </td>
      <td className="px-3 py-2 text-gray-500">
        {q.carRequest?.vehicleTypeRequired ?? 'Any'} · {q.carRequest?.passengers ?? 1} pax
      </td>
    </tr>
  );
}

/**
 * What happened to an assigned booking that is no longer live: who was
 * dispatched, and which driver confirmations never arrived. Administration DID
 * assign a car, so the row must say that — it used to read "vehicle not
 * assigned", the same words used for a request nobody ever picked a car for
 * (CAR-202611-0005).
 */
function ReleasedTripNote({ a }: { a: RowAssignment }) {
  const stages: Array<[string, string | null | undefined]> = [
    ['Noted', a.driverNotedAt],
    ['Ready', a.driverArrivedAt],
    ['Back', a.driverBackAtOfficeAt],
  ];
  const missing = stages.filter(([, at]) => !at).map(([name]) => name);
  return (
    <div
      className="mt-1"
      title={
        missing.length
          ? `Assigned to ${a.vehicle?.vehicleNo ?? 'a car'} / ${a.driver?.name ?? 'a driver'}, then released — the driver never tapped ${missing.join(', ')}`
          : 'Assigned and driven — the request closes on the driver’s return'
      }
    >
      <div className="text-xs text-slate-600 font-medium">
        <NavGlyph name="car" className="w-3.5 h-3.5 inline align-[-2px]" /> {a.vehicle?.vehicleNo ?? 'vehicle'} · <NavGlyph name="user" className="w-3.5 h-3.5 inline align-[-2px]" /> {a.driver?.name ?? 'no driver'}
      </div>
      <div className="text-[11px] font-medium">
        {stages.map(([name, at]) => (
          <span key={name} className={at ? 'text-teal-600' : 'text-red-600'}>
            {name} {at ? '✓' : '✗'}{' '}
          </span>
        ))}
        <span className="text-slate-400">· released</span>
      </div>
    </div>
  );
}

type CarTab = 'availability' | 'requests' | 'handover' | 'usage';
/** Rows per page in the Requests tab — the list used to fetch the newest 100 and
 *  render them all, so the page grew without limit as requests accumulated. */
const CAR_PAGE_SIZE = 10;

/** Shift-handover summary — Administration sees what the next shift inherits. */
interface Handover {
  onRoad: {
    requestId: string; docNumber: string; vehicle: string; driver?: string | null;
    destination: string; plannedEnd: string; estimatedReturnAt?: string | null;
    requesterDelayUntil?: string | null; requesterDelayMinutes?: number | null;
    tripStarted: boolean; overdue: boolean;
  }[];
  delayedCount: number;
  today: {
    requestId: string; docNumber: string; status: string; startDate: string; endDate: string;
    destination: string; vehicle: string; driver?: string | null;
    notedAt?: string | null; readyAt?: string | null; backAt?: string | null; estimatedReturnAt?: string | null;
    requesterDelayUntil?: string | null; requesterDelayMinutes?: number | null;
  }[];
  blocked: { vehicle: string; brandModel: string; startsAt: string; endsAt: string; reason: string }[];
  generatedAt: string;
}

type OdoFilter = 'recent' | 'older' | null;
type RequestSort = 'newest' | 'startDate_asc' | 'startDate_desc';

type IssueStatus = 'OPEN' | 'IN_PROGRESS' | 'RESOLVED' | 'DISMISSED';

interface OdometerIssueMeta {
  requestId: string;
  issueReason: string;
  reasonLabel: string;
  status: IssueStatus;
  ownerId: string | null;
  ownerName: string | null;
  reason: string | null;
  updatedByUsername: string | null;
  updatedAt: string | null;
}

interface OwnerOption {
  id: string;
  fullName: string;
  username: string;
}

const ISSUE_STATUS_OPTIONS: { value: IssueStatus; label: string }[] = [
  { value: 'OPEN', label: 'Open' },
  { value: 'IN_PROGRESS', label: 'In progress' },
  { value: 'RESOLVED', label: 'Resolved' },
  { value: 'DISMISSED', label: 'Dismissed' },
];

const ISSUE_STATUS_STYLE: Record<IssueStatus, string> = {
  OPEN: 'bg-red-50 text-red-700 border border-red-200',
  IN_PROGRESS: 'bg-blue-50 text-blue-700 border border-blue-200',
  RESOLVED: 'bg-green-100 text-green-700',
  DISMISSED: 'bg-gray-100 text-gray-600',
};

export default function CarRequests() {
  // active tab lives in the URL (?tab=requests) so refresh / back / shared links keep it
  const [searchParams, setSearchParams] = useSearchParams();
  const tabParam = searchParams.get('tab') as CarTab | null;
  const tab: CarTab =
    tabParam === 'requests' || tabParam === 'handover' || tabParam === 'usage' ? tabParam : 'availability';
  const setTab = (t: CarTab) => setSearchParams(t === 'availability' ? {} : { tab: t }, { replace: false });
  const odometerIssueFromUrl: OdoFilter =
    searchParams.get('odometerIssue') === 'older' ? 'older'
    : (searchParams.get('odometerIssue') === '1' || searchParams.get('odometerIssue') === 'true') ? 'recent'
    : null;
  const [rows, setRows] = useState<RequestRow[]>([]);
  const [page, setPage] = useState(1);
  const [total, setTotal] = useState(0);
  // Requests-tab search/filter: free text (requester, driver, destination, doc
  // no) plus an exact department and driver — the desk thinks in people and
  // cars, not document numbers.
  const [qInput, setQInput] = useState('');
  const [filters, setFilters] = useState<{
    q: string; departmentId: string; driverId: string; odometerIssue: OdoFilter;
    upcoming: boolean; sort: RequestSort;
  }>({ q: '', departmentId: '', driverId: '', odometerIssue: odometerIssueFromUrl, upcoming: false, sort: 'newest' });
  const [odoIssueCounts, setOdoIssueCounts] = useState<{ recent: number; older: number } | null>(null);
  const [deptOptions, setDeptOptions] = useState<{ id: string; name: string }[]>([]);
  const [driverOptions, setDriverOptions] = useState<{ id: string; name: string }[]>([]);
  const [issueMeta, setIssueMeta] = useState<Record<string, OdometerIssueMeta>>({});
  const [showClosedIssues, setShowClosedIssues] = useState(false);
  const [ownerOptions, setOwnerOptions] = useState<OwnerOption[]>([]);
  const [issueEdit, setIssueEdit] = useState<{
    row: RequestRow;
    meta: OdometerIssueMeta;
    status: IssueStatus;
    ownerId: string;
    reason: string;
  } | null>(null);
  const [issueSaving, setIssueSaving] = useState(false);
  const [issueError, setIssueError] = useState('');
  const [queue, setQueue] = useState<QueueRow[]>([]);
  const [queueQInput, setQueueQInput] = useState('');
  const [queueFilters, setQueueFilters] = useState<{ q: string; upcoming: boolean; sort: RequestSort }>({ q: '', upcoming: false, sort: 'startDate_asc' });
  const [acks, setAcks] = useState<ManagerAckRow[]>([]);
  const [fleet, setFleet] = useState<FleetVehicle[]>([]);
  const [handover, setHandover] = useState<Handover | null>(null);
  const [showForm, setShowForm] = useState(false); // "New car request" dialog
  const [error, setError] = useState('');
  const [ackingId, setAckingId] = useState('');
  const navigate = useNavigate();
  const canAssign = hasPermission('cars.assign');
  // Each filter reads another module's data, and the backend guards it there:
  // /fleet/drivers needs fleet.read, /org/departments needs departments.read.
  // A cars.assign holder without them used to get an EMPTY dropdown (the 403
  // was swallowed by .catch) — show only the filters whose data they can read.
  const canFilterByDriver = hasPermission('fleet.read');
  const canFilterByDept = hasPermission('departments.read');
  // The Administration queue and the handover summary are guarded by fleet.read
  // (they carry requester names, destinations and fleet status). cars.assign
  // alone used to call both and swallow the 403s, showing an empty queue.
  const canSeeFleet = hasPermission('fleet.read');
  const canSeeQueue = canAssign && canSeeFleet;

  const loadLatest = useLatestRequest(); // only the newest search/filter/page request may write the lists

  const load = useCallback(() => {
    const still = loadLatest.begin();
    // cars.assign holders (Administration) see every car request; requesters see their own only
    const fq = new URLSearchParams();
    if (filters.q) fq.set('q', filters.q);
    if (filters.departmentId) fq.set('departmentId', filters.departmentId);
    if (filters.driverId) fq.set('driverId', filters.driverId);
    if (filters.odometerIssue === 'recent') fq.set('odometerIssue', '1');
    else if (filters.odometerIssue === 'older') fq.set('odometerIssue', 'older');
    if (filters.odometerIssue && canAssign && showClosedIssues) fq.set('issueClosed', '1');
    if (filters.upcoming) fq.set('upcoming', '1');
    if (filters.sort !== 'newest') fq.set('sort', filters.sort);
    const filterQs = fq.toString();
    api<{ items: RequestRow[]; total: number }>(
      `/requests?page=${page}&pageSize=${CAR_PAGE_SIZE}&docType=CAR_REQUEST${canAssign ? '' : '&scope=mine'}${filterQs ? `&${filterQs}` : ''}`,
    )
      .then((r) => {
        if (!still()) return;
        setRows(r.items);
        setTotal(r.total ?? r.items.length);
        // the last row of a page can disappear (cancel / complete elsewhere) — step back
        if (r.items.length === 0 && page > 1) setPage((p) => Math.max(1, p - 1));
        // Issue workflow metadata (reason, status, owner, latest note) for the visible issue rows.
        if (filters.odometerIssue && canAssign && r.items.length > 0) {
          const ids = r.items.map((x) => x.id).join(',');
          api<{ items: OdometerIssueMeta[] }>(`/cars/odometer-issues/car/meta?requestIds=${encodeURIComponent(ids)}`)
            .then((m) => {
              if (!still()) return;
              setIssueMeta(Object.fromEntries(m.items.map((it) => [it.requestId, it])));
            })
            .catch(() => { if (still()) setIssueMeta({}); });
        } else {
          setIssueMeta({});
        }
      })
      .catch((e) => { if (still()) setError(e.message); });
    api<FleetVehicle[]>('/cars/fleet-overview').then((v) => { if (still()) setFleet(v); }).catch(() => { if (still()) setFleet([]); });
    // optional manager ack — the backend returns rows only for the requester's
    // department manager, so an empty list renders nothing for everyone else
    api<ManagerAckRow[]>('/cars/manager-acks/pending').then((v) => { if (still()) setAcks(v); }).catch(() => { if (still()) setAcks([]); });
    if (canAssign) {
      api<{ count: number; olderCount?: number }>('/cars/odometer-issues/car')
        .then((r) => { if (still()) setOdoIssueCounts({ recent: r.count, older: r.olderCount ?? 0 }); })
        .catch(() => { if (still()) setOdoIssueCounts(null); });
    }
    if (canAssign && canSeeFleet) {
      const qq = new URLSearchParams();
      if (queueFilters.q) qq.set('q', queueFilters.q);
      if (queueFilters.upcoming) qq.set('upcoming', '1');
      if (queueFilters.sort !== 'newest') qq.set('sort', queueFilters.sort);
      const queueQs = qq.toString();
      api<QueueRow[]>(`/cars/requests/approved-unassigned${queueQs ? `?${queueQs}` : ''}`)
        .then((v) => { if (still()) setQueue(v); })
        .catch(() => { if (still()) setQueue([]); });
      // shift-handover summary (next Administration shift picks up from here)
      api<Handover>('/cars/handover').then((v) => { if (still()) setHandover(v); }).catch(() => { if (still()) setHandover(null); });
    }
  }, [page, canAssign, canSeeFleet, filters.q, filters.departmentId, filters.driverId, filters.odometerIssue, filters.upcoming, filters.sort, showClosedIssues, queueFilters.q, queueFilters.upcoming, queueFilters.sort]);

  useEffect(load, [load]);

  // Dashboard card deep link (?tab=requests&odometerIssue=1): keep the toggle
  // in sync with the URL on mount, tab changes and browser back/forward.
  useEffect(() => {
    setFilters((f) => (f.odometerIssue === odometerIssueFromUrl ? f : { ...f, odometerIssue: odometerIssueFromUrl }));
    setPage(1);
  }, [odometerIssueFromUrl]);

  // Search box: debounce typing, so one keystroke is not one request
  useEffect(() => {
    const t = setTimeout(() => {
      setFilters((f) => (f.q === qInput.trim() ? f : { ...f, q: qInput.trim() }));
      setPage(1);
    }, 350);
    return () => clearTimeout(t);
  }, [qInput]);

  // Approved queue search: debounce too, so typing does not storm the API
  useEffect(() => {
    const t = setTimeout(() => {
      setQueueFilters((f) => (f.q === queueQInput.trim() ? f : { ...f, q: queueQInput.trim() }));
    }, 350);
    return () => clearTimeout(t);
  }, [queueQInput]);

  // Filter options — Administration filters across every request, so only the
  // people who can see them load the lists (a requester keeps the search box).
  useEffect(() => {
    if (!canAssign) return;
    if (canFilterByDept) {
      api<{ id: string; name: string }[]>('/org/departments').then(setDeptOptions).catch(() => setDeptOptions([]));
    }
    if (canFilterByDriver) {
      api<{ id: string; name: string }[]>('/fleet/drivers').then(setDriverOptions).catch(() => setDriverOptions([]));
    }
  }, [canAssign, canFilterByDept, canFilterByDriver]);

  // The issue owner picker is only needed when the odometer issue view is open.
  useEffect(() => {
    if (!canAssign || !filters.odometerIssue || ownerOptions.length > 0) return;
    api<OwnerOption[]>('/users/directory').then(setOwnerOptions).catch(() => setOwnerOptions([]));
  }, [canAssign, filters.odometerIssue, ownerOptions.length]);

  const openIssueEdit = (row: RequestRow, meta: OdometerIssueMeta) => {
    setIssueError('');
    setIssueEdit({
      row,
      meta,
      status: meta.status,
      ownerId: meta.ownerId ?? '',
      reason: meta.reason ?? '',
    });
  };

  const saveIssue = async () => {
    if (!issueEdit) return;
    const reason = issueEdit.reason.trim();
    if ((issueEdit.status === 'RESOLVED' || issueEdit.status === 'DISMISSED') && reason.length < 2) {
      setIssueError('Add a reason of 2–500 characters to resolve or dismiss this issue.');
      return;
    }
    setIssueSaving(true);
    setIssueError('');
    try {
      const updated = await api<OdometerIssueMeta>(`/cars/odometer-issues/car/${issueEdit.row.id}`, {
        method: 'PATCH',
        body: { status: issueEdit.status, ownerId: issueEdit.ownerId || null, reason },
      });
      setIssueMeta((prev) => ({ ...prev, [issueEdit.row.id]: updated }));
      setIssueEdit(null);
      toast('Odometer issue updated');
      load();
    } catch (e: any) {
      setIssueError(e?.message || 'Could not update the odometer issue');
    } finally {
      setIssueSaving(false);
    }
  };

  // Split the Administration queue: trips that can still be served, versus trips
  // whose window already ended with no car ever assigned. The stale ones stay in
  // the API response until the +24h auto-expiry closes them, but they must not
  // masquerade as serve-able work in the live list — they get their own group.
  const now = Date.now();
  const liveQueue = queue.filter((q) => !q.carRequest || new Date(q.carRequest.endDate).getTime() >= now);
  const pastQueue = queue.filter((q) => q.carRequest && new Date(q.carRequest.endDate).getTime() < now);
  const pageCount = Math.max(1, Math.ceil(total / CAR_PAGE_SIZE));

  const toggleOdometerIssue = (bucket: 'recent' | 'older') => {
    const next: OdoFilter = filters.odometerIssue === bucket ? null : bucket;
    if (next === null) setShowClosedIssues(false);
    setFilters((f) => ({ ...f, odometerIssue: next }));
    setPage(1);
    const nextParams = new URLSearchParams(searchParams);
    nextParams.set('tab', 'requests');
    if (next === 'recent') nextParams.set('odometerIssue', '1');
    else if (next === 'older') nextParams.set('odometerIssue', 'older');
    else nextParams.delete('odometerIssue');
    setSearchParams(nextParams, { replace: false });
  };
  const clearRequestFilters = () => {
    setQInput('');
    setShowClosedIssues(false);
    setFilters({ q: '', departmentId: '', driverId: '', odometerIssue: null, upcoming: false, sort: 'newest' });
    setPage(1);
    if (searchParams.get('odometerIssue')) {
      const nextParams = new URLSearchParams(searchParams);
      nextParams.delete('odometerIssue');
      setSearchParams(nextParams, { replace: false });
    }
  };

  // auto-refresh: new requests/approvals/assignments appear without manual reload
  useEffect(() => {
    const t = setInterval(load, 15000);
    return () => clearInterval(t);
  }, [load]);

  return (
    <div>
      <PageHeader
        title="Car Requests"
        subtitle="Request a company vehicle (Plan §6)"
        actions={<button onClick={() => setShowForm(true)} className="px-3 py-1.5 text-sm rounded-lg bg-blue-600 text-white hover:bg-blue-700">+ New Car Request</button>}
      />

      {error && <div className="mb-4 text-sm text-red-600 bg-red-50 rounded-lg px-3 py-2">{error}</div>}

      {/* ===== Optional manager acknowledgement (Department Head, never blocks) =====
          This list IS the entry point: without it a pure department head could not
          reach the ack at all — the request detail page only opens for the owner or
          a workflow approver, and nothing else surfaced these rows. */}
      {acks.length > 0 && (
        <Card className="mb-5 p-5">
          <h2 className="font-semibold text-gray-800 mb-1 text-sm uppercase tracking-wide">
            <NavGlyph name="thumbUp" className="w-4 h-4 inline align-[-2px]" /> Awaiting your acknowledgement ({acks.length})
          </h2>
          <p className="text-xs text-gray-400 mb-3">
            Car requests from your department(s) — optional, never delays the trip.
          </p>
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-gray-200 text-left text-xs text-gray-500 uppercase tracking-wide">
                <th className="px-3 py-2 font-medium">Doc No.</th>
                <th className="px-3 py-2 font-medium">Requester</th>
                <th className="px-3 py-2 font-medium">Destination</th>
                <th className="px-3 py-2 font-medium">Schedule</th>
                <th className="px-3 py-2 font-medium" />
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {acks.map((a) => (
                <tr key={a.id} className="hover:bg-gray-50">
                  <td className="whitespace-nowrap px-3 py-2 font-medium">
                    <Link to={`/car-requests/${a.id}`} className="text-blue-600 hover:underline">{a.docNumber}</Link>
                  </td>
                  <td className="px-3 py-2">
                    {a.requester?.fullName ?? '—'}
                    <div className="text-xs text-gray-400">{a.department?.name ?? '—'}</div>
                  </td>
                  <td className="px-3 py-2">{a.carRequest?.destination ?? '—'}</td>
                  <td className="px-3 py-2 text-gray-500 whitespace-nowrap">
                    {a.carRequest && `${fmtDateTime(a.carRequest.startDate)} → ${fmtDateTime(a.carRequest.endDate)}`}
                  </td>
                  <td className="px-3 py-2 text-right">
                    <button
                      className="px-2.5 py-1 text-xs rounded-lg border border-green-200 text-green-700 hover:bg-green-50 disabled:opacity-50"
                      disabled={ackingId === a.id}
                      onClick={async () => {
                        setAckingId(a.id);
                        try {
                          await api(`/cars/requests/${a.id}/manager-ack`, { method: 'POST' });
                          toast('Acknowledged — thank you');
                          load();
                        } catch (e) {
                          setError(e instanceof Error ? e.message : 'Failed to acknowledge');
                        } finally {
                          setAckingId('');
                        }
                      }}
                    >
                      {ackingId === a.id ? 'Saving…' : (<><NavGlyph name="thumbUp" className="w-3.5 h-3.5 inline align-[-2px]" /> Acknowledge</>)}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      )}

      {/* Tabs (URL-driven, same pattern as Inventory/Meeting Rooms) */}
      {/* phone: 2x2 grid so all four tabs stay visible; one row from sm up */}
      <div className="mb-5 grid grid-cols-2 gap-1 border-b border-gray-200 sm:flex">
        <button
          className={`px-3 py-2 text-center text-sm font-medium rounded-t-lg -mb-px border-b-2 transition-colors sm:px-4 sm:text-left ${
            tab === 'availability'
              ? 'border-yellow-600 text-yellow-800 bg-yellow-50/60'
              : 'border-transparent text-gray-500 hover:text-gray-700 hover:bg-gray-50'
          }`}
          onClick={() => setTab('availability')}
        >
          Fleet Availability
        </button>
        <button
          className={`px-3 py-2 text-center text-sm font-medium rounded-t-lg -mb-px border-b-2 transition-colors sm:px-4 sm:text-left ${
            tab === 'requests'
              ? 'border-yellow-600 text-yellow-800 bg-yellow-50/60'
              : 'border-transparent text-gray-500 hover:text-gray-700 hover:bg-gray-50'
          }`}
          onClick={() => setTab('requests')}
        >
          Requests ({total || rows.length})
        </button>
        {canSeeQueue && (
        <button
          className={`px-3 py-2 text-center text-sm font-medium rounded-t-lg -mb-px border-b-2 transition-colors sm:px-4 sm:text-left ${
            tab === 'handover'
              ? 'border-yellow-600 text-yellow-800 bg-yellow-50/60'
              : 'border-transparent text-gray-500 hover:text-gray-700 hover:bg-gray-50'
          }`}
          onClick={() => setTab('handover')}
        >
          <NavGlyph name="refresh" className="w-3.5 h-3.5 inline align-[-2px]" /> Handover{handover && handover.delayedCount > 0 ? ` (${handover.delayedCount} delayed)` : ''}
        </button>
        )}
        {canAssign && (
        <button
          className={`px-3 py-2 text-center text-sm font-medium rounded-t-lg -mb-px border-b-2 transition-colors sm:px-4 sm:text-left ${
            tab === 'usage'
              ? 'border-yellow-600 text-yellow-800 bg-yellow-50/60'
              : 'border-transparent text-gray-500 hover:text-gray-700 hover:bg-gray-50'
          }`}
          onClick={() => setTab('usage')}
        >
          <NavGlyph name="gauge" className="w-3.5 h-3.5 inline align-[-2px]" /> Usage
        </button>
        )}
      </div>

      {/* New car request — dialog (clash warnings + errors show inside) */}
      {showForm && (
        <Modal title="New car request" wide onClose={() => setShowForm(false)}>
          <CarRequestForm
            onCreated={(id) => {
              setShowForm(false);
              toast('Car request submitted');
              load();
              navigate(`/car-requests/${id}`);
            }}
          />
        </Modal>
      )}

      {/* Older/recent odometer issue workflow: status, owner and reason with audit */}
      {issueEdit && (
        <Modal
          title={`Odometer issue — ${issueEdit.row.docNumber}`}
          onClose={() => { if (!issueSaving) setIssueEdit(null); }}
          error={issueError}
        >
          <div className="space-y-3">
            <div className="rounded-lg bg-gray-50 border border-gray-200 p-3 text-sm">
              <div className="text-xs uppercase tracking-wide text-gray-500">Why this trip is flagged</div>
              <div className="font-medium text-gray-800 mt-0.5">{issueEdit.meta.reasonLabel}</div>
              <div className="text-xs text-gray-500 mt-1">
                {issueEdit.row.title} · {issueEdit.row.requester?.fullName ?? '—'}
              </div>
            </div>
            <div>
              <label className="block text-xs font-medium text-gray-600 mb-1" htmlFor="odo-issue-status">Status</label>
              <Select
                id="odo-issue-status"
                value={issueEdit.status}
                onChange={(e) => setIssueEdit((s) => (s ? { ...s, status: e.target.value as IssueStatus } : s))}
                aria-label="Odometer issue status"
              >
                {ISSUE_STATUS_OPTIONS.map((o) => (
                  <option key={o.value} value={o.value}>{o.label}</option>
                ))}
              </Select>
            </div>
            <div>
              <label className="block text-xs font-medium text-gray-600 mb-1" htmlFor="odo-issue-owner">Owner</label>
              <Select
                id="odo-issue-owner"
                value={issueEdit.ownerId}
                onChange={(e) => setIssueEdit((s) => (s ? { ...s, ownerId: e.target.value } : s))}
                aria-label="Odometer issue owner"
              >
                <option value="">Unassigned</option>
                {ownerOptions.map((u) => (
                  <option key={u.id} value={u.id}>{u.fullName} ({u.username})</option>
                ))}
              </Select>
            </div>
            <div>
              <label className="block text-xs font-medium text-gray-600 mb-1" htmlFor="odo-issue-reason">
                Reason / note <span className="text-gray-400">(required to resolve or dismiss)</span>
              </label>
              <textarea
                id="odo-issue-reason"
                rows={3}
                value={issueEdit.reason}
                onChange={(e) => setIssueEdit((s) => (s ? { ...s, reason: e.target.value } : s))}
                placeholder="Why is this issue open or closed?"
                className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
              />
              <p className="text-xs text-gray-400 mt-1">2–500 characters. Every update is written to the audit trail.</p>
            </div>
            {issueEdit.meta.updatedByUsername && (
              <p className="text-xs text-gray-500">
                Last updated by {issueEdit.meta.updatedByUsername}
                {issueEdit.meta.updatedAt ? ` on ${fmtDateTime(issueEdit.meta.updatedAt)}` : ''}.
              </p>
            )}
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                disabled={issueSaving}
                onClick={() => setIssueEdit(null)}
                className="px-3 py-1.5 text-sm rounded-lg border border-gray-300 text-gray-700 hover:bg-gray-50 disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={issueSaving || ((issueEdit.status === 'RESOLVED' || issueEdit.status === 'DISMISSED') && issueEdit.reason.trim().length < 2)}
                onClick={saveIssue}
                className="px-3 py-1.5 text-sm rounded-lg bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-50"
              >
                {issueSaving ? 'Saving…' : 'Save issue'}
              </button>
            </div>
          </div>
        </Modal>
      )}

      {/* ============ Tab: Fleet Availability ============ */}
      {tab === 'availability' && (
      <>
      {/* Fleet availability — informational only; Administration decides assignments */}
      <Card className="mb-5 p-5">
        <h2 className="font-semibold text-gray-800 mb-1 text-sm uppercase tracking-wide">Fleet availability (next 7 days)</h2>
        <p className="text-xs text-gray-400 mb-3">
          Information only — vehicles are assigned by the Administration Department. A "booked" window may still
          free up (or the fleet may get another car), so submit your request anyway if you need one.
        </p>
        {fleet.length === 0 ? (
          <Empty label="No vehicles in the fleet yet" />
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3">
            {fleet.map((v) => (
              <div key={v.id} className="border border-gray-200 rounded-lg p-3">
                <div className="flex items-center justify-between gap-2">
                  <div className="font-medium text-gray-800 text-sm">{v.vehicleNo}</div>
                  <div className="flex items-center gap-1.5">
                    {v.overdueReturn && (
                      <span
                        className="text-[10px] font-semibold text-red-700 bg-red-50 border border-red-200 rounded-full px-1.5 py-0.5 whitespace-nowrap"
                        title="Departure recorded, no return yet"
                      >
                        <NavGlyph name="alert" className="w-3.5 h-3.5 inline align-[-2px]" /> overdue return
                      </span>
                    )}
                    <Badge color={VEHICLE_STATUS[v.status] ?? 'gray'}>{v.status}</Badge>
                  </div>
                </div>
                <div className="text-xs text-gray-500 mt-0.5">{v.brandModel}</div>
                {v.bookings.length === 0 ? (
                  <div className="text-xs text-green-700 mt-2">No bookings in the next 7 days</div>
                ) : (
                  <div className="mt-2 space-y-1">
                    <div className="text-xs text-gray-400 uppercase tracking-wide">Booked</div>
                    {v.bookings.map((b) => {
                      const blocked = (b.docNumber ?? '').startsWith('🛠');
                      return (
                        <div key={`${v.id}-${b.docNumber}-${b.startDate}`} className={`text-xs rounded px-2 py-1 ${blocked ? 'text-gray-600 bg-gray-100' : 'text-orange-700 bg-orange-50'}`}>
                          {b.docNumber ?? '—'}: {fmtShort(b.startDate)}
                          {' → '}
                          {fmtShort(b.endDate)}
                          {!blocked && b.driverName && (
                            <span className="text-sky-700 font-medium"> · <NavGlyph name="user" className="w-3.5 h-3.5 inline align-[-2px]" /> {b.driverName}</span>
                          )}
                          {b.estimatedReturnAt && new Date(b.estimatedReturnAt) > new Date(b.endDate) && (
                            <span className="text-red-600 font-medium"> · <NavGlyph name="clock" className="w-3.5 h-3.5 inline align-[-2px]" /> ETA {fmtShort(b.estimatedReturnAt)}</span>
                          )}
                          {!blocked && b.requesterDelayUntil && new Date(b.requesterDelayUntil) > new Date() && (
                            // the requester said they are 15/30 min late — the car is
                            // waiting at the pickup point, so it is not free to re-book
                            <span className="text-amber-700 font-medium"> · <NavGlyph name="clock" className="w-3.5 h-3.5 inline align-[-2px]" /> requester late ~{fmtShort(b.requesterDelayUntil)}</span>
                          )}
                          {!blocked && b.likelyFreeFrom && (
                            // teal = forecast (when we expect the car back), kept distinct
                            // from the orange window text and the red ETA clock above it
                            <span className="text-teal-700 font-medium"> · likely free ~{fmtShort(b.likelyFreeFrom)}</span>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </Card>

      {canAssign && !canSeeFleet && (
        <Card className="mb-5 p-5 text-xs text-amber-600">
          The assignment queue and the handover summary need the <b>fleet.read</b> permission — they list
          requester names, destinations and fleet status. Ask an administrator to grant it for this role.
        </Card>
      )}

      {canSeeQueue && (
        <Card className="mb-5 p-5">
          <h2 className="font-semibold text-gray-800 mb-1 text-sm uppercase tracking-wide">
            Approved — waiting for vehicle assignment ({liveQueue.length})
          </h2>
          <p className="text-xs text-gray-400 mb-3">
            Approved requests that still need a car. Open one and assign a vehicle + driver in the Car panel.
            {pastQueue.length > 0 && ' Trips whose window has already passed are listed separately below.'}
          </p>
          <div className="flex flex-col sm:flex-row gap-2 mb-3">
            <div className="flex-1">
              <Input
                value={queueQInput}
                onChange={(e) => setQueueQInput(e.target.value)}
                placeholder="Search queue: doc no, requester, destination…"
                aria-label="Search approved queue"
              />
            </div>
            <label className="inline-flex items-center gap-1.5 h-10 px-2 text-xs text-gray-600 whitespace-nowrap" title="Only future trips whose start time has not passed">
              <input
                type="checkbox"
                checked={queueFilters.upcoming}
                onChange={(e) => setQueueFilters((f) => ({ ...f, upcoming: e.target.checked }))}
              />
              Upcoming only
            </label>
            <div className="sm:w-56">
              <Select
                value={queueFilters.sort}
                onChange={(e) => setQueueFilters((f) => ({ ...f, sort: e.target.value as RequestSort }))}
                aria-label="Sort approved queue by requested start date"
              >
                <option value="startDate_asc">Requested start ↑ (soonest)</option>
                <option value="startDate_desc">Requested start ↓ (latest)</option>
                <option value="newest">Recently updated</option>
              </Select>
            </div>
          </div>
          {queue.length === 0 ? (
            <Empty label={queueFilters.q || queueFilters.upcoming ? 'No approved requests match this filter' : 'No approved requests waiting — all caught up'} />
          ) : (
            <>
              {liveQueue.length === 0 ? (
                <Empty label="Nothing serve-able waiting — only past-window requests below" />
              ) : (
                <table className="w-full text-sm">
                  <QueueTableHead />
                  <tbody className="divide-y divide-gray-100">
                    {liveQueue.map((q) => (
                      <QueueRowView key={q.id} q={q} past={false} />
                    ))}
                  </tbody>
                </table>
              )}

              {pastQueue.length > 0 && (
                <div className="mt-6 pt-4 border-t border-red-200">
                  <h3 className="font-semibold text-red-600 mb-1 text-sm uppercase tracking-wide">
                    <NavGlyph name="x" className="w-3.5 h-3.5 inline align-[-2px]" /> Window passed — never assigned, or released ({pastQueue.length})
                  </h3>
                  <p className="text-xs text-gray-400 mb-3">
                    The trip time is over and these can no longer be served. They are kept out of the live list
                    above; open one to cancel it, or leave it — it closes itself 2 hours after the window
                    ended (never assigned, or released without the driver's confirmation), and the requester is told.
                  </p>
                  <table className="w-full text-sm">
                    <QueueTableHead />
                    <tbody className="divide-y divide-gray-100">
                      {pastQueue.map((q) => (
                        <QueueRowView key={q.id} q={q} past />
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </>
          )}
        </Card>
      )}

      </>
      )}

      {/* ============ Tab: Requests (the list) ============ */}
      {tab === 'requests' && (
      <Card>
        {canAssign && (
          <div className="flex flex-col sm:flex-row gap-2 px-4 py-3 border-b border-gray-100">
            <div className="flex-1">
              <Input
                value={qInput}
                onChange={(e) => setQInput(e.target.value)}
                placeholder="Search requester, driver, destination, doc no…"
                aria-label="Search car requests"
              />
            </div>
            {canFilterByDept && (
            <div className="sm:w-52">
              <Select
                value={filters.departmentId}
                onChange={(e) => {
                  setFilters((f) => ({ ...f, departmentId: e.target.value }));
                  setPage(1);
                }}
                aria-label="Filter by department"
              >
                <option value="">All departments</option>
                {deptOptions.map((d) => (
                  <option key={d.id} value={d.id}>{d.name}</option>
                ))}
              </Select>
            </div>
            )}
            {canFilterByDriver && (
            <div className="sm:w-52">
              <Select
                value={filters.driverId}
                onChange={(e) => {
                  setFilters((f) => ({ ...f, driverId: e.target.value }));
                  setPage(1);
                }}
                aria-label="Filter by driver"
              >
                <option value="">All drivers</option>
                {driverOptions.map((d) => (
                  <option key={d.id} value={d.id}>{d.name}</option>
                ))}
              </Select>
            </div>
            )}
            <button
              type="button"
              onClick={() => toggleOdometerIssue('recent')}
              aria-pressed={filters.odometerIssue === 'recent'}
              title="Car trips with missing or rejected odometer readings in the last 30 days"
              className={`inline-flex items-center justify-center gap-1.5 h-10 px-3 rounded-lg border text-sm font-medium whitespace-nowrap transition-colors ${filters.odometerIssue === 'recent' ? 'border-red-300 bg-red-50 text-red-700 hover:bg-red-100' : 'border-gray-300 text-gray-700 hover:bg-gray-50'}`}
            >
              <NavGlyph name="gauge" className="w-4 h-4 shrink-0" />
              <span>Odometer issues{odoIssueCounts ? ` (${odoIssueCounts.recent})` : ''}</span>
            </button>
            <button
              type="button"
              onClick={() => toggleOdometerIssue('older')}
              aria-pressed={filters.odometerIssue === 'older'}
              title="Car trips with missing or rejected odometer readings older than 30 days"
              className={`inline-flex items-center justify-center gap-1.5 h-10 px-3 rounded-lg border text-sm font-medium whitespace-nowrap transition-colors ${filters.odometerIssue === 'older' ? 'border-amber-300 bg-amber-50 text-amber-700 hover:bg-amber-100' : 'border-gray-300 text-gray-700 hover:bg-gray-50'}`}
            >
              <span>Older issues{odoIssueCounts ? ` (${odoIssueCounts.older})` : ''}</span>
            </button>
            {filters.odometerIssue && canAssign && (
              <label className="inline-flex items-center gap-1.5 h-10 px-2 text-xs text-gray-600 whitespace-nowrap" title="Include resolved and dismissed issues">
                <input
                  type="checkbox"
                  checked={showClosedIssues}
                  onChange={(e) => { setShowClosedIssues(e.target.checked); setPage(1); }}
                />
                Show resolved/dismissed
              </label>
            )}
            <label className="inline-flex items-center gap-1.5 h-10 px-2 text-xs text-gray-600 whitespace-nowrap" title="Future car requests whose requested start time has not passed">
              <input
                type="checkbox"
                checked={filters.upcoming}
                onChange={(e) => { setFilters((f) => ({ ...f, upcoming: e.target.checked })); setPage(1); }}
              />
              Upcoming only
            </label>
            <div className="sm:w-52">
              <Select
                value={filters.sort}
                onChange={(e) => { setFilters((f) => ({ ...f, sort: e.target.value as RequestSort })); setPage(1); }}
                aria-label="Sort car requests by requested start date"
              >
                <option value="newest">Newest created</option>
                <option value="startDate_asc">Requested start ↑</option>
                <option value="startDate_desc">Requested start ↓</option>
              </Select>
            </div>
            {(filters.q || filters.departmentId || filters.driverId || filters.odometerIssue || filters.upcoming || filters.sort !== 'newest') && (
              <button
                type="button"
                onClick={clearRequestFilters}
                className="px-3 h-10 rounded-lg border border-gray-300 text-gray-700 hover:bg-gray-50 text-sm"
              >
                Clear
              </button>
            )}
          </div>
        )}
        {filters.odometerIssue && canAssign && (
          <div className="px-4 py-2 bg-amber-50/60 border-b border-amber-100 text-xs text-amber-800">
            {filters.odometerIssue === 'older' ? 'Older car-trip odometer issues' : 'Recent car-trip odometer issues'} — set an owner, status and reason. Resolved and dismissed issues are removed from the Dashboard counts and the open list.
          </div>
        )}
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b border-gray-200 text-left text-xs text-gray-500 uppercase tracking-wide">
              <th className="px-4 py-3 font-medium">Doc No.</th>
              {canAssign && <th className="px-4 py-3 font-medium">Requester</th>}
              <th className="px-4 py-3 font-medium">Title</th>
              <th className="px-4 py-3 font-medium">Request Date</th>
              {filters.odometerIssue && canAssign && <th className="px-4 py-3 font-medium">Odometer issue</th>}
              <th className="px-4 py-3 font-medium text-center">Status</th>
              <th className="px-4 py-3 font-medium">Level</th>
              <th className="px-4 py-3 font-medium">Created</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-100">
            {rows.length === 0 && (
              <tr>
                <td colSpan={(canAssign ? 7 : 6) + (filters.odometerIssue && canAssign ? 1 : 0)}>
                  <Empty label={filters.odometerIssue === 'recent' ? `No car requests with odometer issues in the last 30 days${odoIssueCounts?.older ? ` — see Older issues (${odoIssueCounts.older})` : ''}` : filters.odometerIssue === 'older' ? 'No car requests with older odometer issues' : filters.q || filters.departmentId || filters.driverId || filters.upcoming ? 'No requests match this filter' : 'No car requests yet'} />
                </td>
              </tr>
            )}
            {rows.map((r) => (
              <tr key={r.id} className="hover:bg-gray-50">
                <td className="whitespace-nowrap px-4 py-3 font-medium">
                  <Link to={`/car-requests/${r.id}`} className="text-blue-600 hover:underline">{r.docNumber}</Link>
                </td>
                {canAssign && (
                  <td className="px-4 py-3">
                    {r.requester?.fullName ?? '—'}
                    <div className="text-xs text-gray-400">{r.department?.name ?? '—'}</div>
                  </td>
                )}
                <td className="px-4 py-3">
                  {r.title}
                  {r.carRequest?.sharedWith && r.carRequest.sharedWith.length > 0 && (
                    <div className="mt-1">
                      <span
                        className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-medium bg-purple-50 border border-purple-200 text-purple-700"
                        title={`One car and driver also serves ${r.carRequest.sharedWith.join(', ')}`}
                      >
                        <NavGlyph name="link" className="w-3.5 h-3.5 inline align-[-2px]" /> Shared trip · {r.carRequest.sharedWith.join(', ')}
                      </span>
                    </div>
                  )}
                </td>
                <td className="px-4 py-3 text-gray-500 whitespace-nowrap text-xs">
                  {r.carRequest?.startDate
                    ? `${fmtDateTime(r.carRequest.startDate)} → ${fmtDateTime(r.carRequest.endDate)}`
                    : '—'}
                </td>
                {filters.odometerIssue && canAssign && (
                  <td className="px-4 py-3 max-w-xs">
                    {issueMeta[r.id] ? (
                      <div className="space-y-1">
                        <div className="text-xs text-gray-700">{issueMeta[r.id].reasonLabel}</div>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className={`inline-flex px-2 py-0.5 rounded-full text-xs font-medium ${ISSUE_STATUS_STYLE[issueMeta[r.id].status] ?? ISSUE_STATUS_STYLE.OPEN}`}>
                            {ISSUE_STATUS_OPTIONS.find((o) => o.value === issueMeta[r.id].status)?.label ?? issueMeta[r.id].status}
                          </span>
                          <span className="text-xs text-gray-500">
                            {issueMeta[r.id].ownerName ? `Owner: ${issueMeta[r.id].ownerName}` : 'Unassigned'}
                          </span>
                        </div>
                        {issueMeta[r.id].reason && (
                          <div className="text-xs text-gray-500 break-words">“{issueMeta[r.id].reason}”</div>
                        )}
                        <button
                          type="button"
                          onClick={() => openIssueEdit(r, issueMeta[r.id])}
                          className="text-xs text-blue-600 hover:underline"
                        >
                          Update issue
                        </button>
                      </div>
                    ) : (
                      <span className="text-xs text-gray-400">Loading…</span>
                    )}
                  </td>
                )}
                <td className="px-4 py-3 text-center">
                  <span className={`inline-flex px-2 py-0.5 rounded-full text-xs font-medium ${
                    r.status === 'APPROVED' ? 'bg-green-100 text-green-700'
                    : r.status === 'REJECTED' ? 'bg-red-100 text-red-700'
                    : r.status === 'PENDING_APPROVAL' ? 'bg-yellow-100 text-yellow-700'
                    : r.status === 'IN_PROGRESS' ? 'bg-blue-100 text-blue-700'
                    : r.status === 'COMPLETED' ? 'bg-teal-100 text-teal-700'
                    : 'bg-gray-100 text-gray-600'
                  }`}>{r.status}</span>
                  {/* who has the car - same sky treatment as the fleet card */}
                  {r.carRequest?.driver?.name && (
                    <div className="text-xs text-sky-700 font-medium mt-1" title="Assigned driver">
                      <NavGlyph name="user" className="w-3.5 h-3.5 inline align-[-2px]" /> {r.carRequest.driver.name}
                    </div>
                  )}
                  {/* APPROVED but nobody picked a car — the status cell must say so,
                      otherwise a green APPROVED pill reads like a finished job */}
                  {/* APPROVED without a live car link means one of two very different
                      things: nobody assigned yet, or a car WAS assigned and the booking
                      was released again (window ended before the driver confirmed).
                      The second one used to read "vehicle not assigned" too, so a
                      dispatch that did happen looked like one that never did
                      (CAR-202611-0005). The released assignment row keeps the trail. */}
                  {r.status === 'APPROVED' && r.carRequest && !r.carRequest.vehicleId && (
                    r.carRequest.assignment ? (
                      <ReleasedTripNote a={r.carRequest.assignment} />
                    ) : (
                      <div className="text-xs text-amber-600 font-medium mt-1" title="No vehicle assigned yet">
                        <NavGlyph name="car" className="w-3.5 h-3.5 inline align-[-2px]" /> vehicle not assigned
                      </div>
                    )
                  )}
                  {r.status === 'IN_PROGRESS' && (r.carRequest?.assignment || r.carRequest?.sharedRide) && (
                    <DriverAckStages a={r.carRequest?.assignment} sharedRide={r.carRequest?.sharedRide} />
                  )}
                  {r.status === 'IN_PROGRESS' && r.carRequest?.assignment?.estimatedReturnAt && (
                    <EtaChip eta={r.carRequest.assignment.estimatedReturnAt} plannedEnd={r.carRequest?.sharedEndDate ?? r.carRequest?.endDate} />
                  )}
                </td>
                <td className="px-4 py-3 text-gray-500">{r.totalLevels ? `${r.currentLevel}/${r.totalLevels}` : '—'}</td>                      <td className="px-4 py-3 text-gray-500">{fmtDate(r.createdAt)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <div className="flex flex-col sm:flex-row items-center justify-between gap-2 px-4 py-3 border-t border-gray-100 text-sm">
          <span className="text-gray-500">
            {total === 0
              ? 'No requests'
              : `Showing ${(page - 1) * CAR_PAGE_SIZE + 1}–${(page - 1) * CAR_PAGE_SIZE + rows.length} of ${total}`}
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setPage((p) => Math.max(1, p - 1))}
              disabled={page <= 1}
              className="px-3 py-1.5 rounded-lg border border-gray-300 text-gray-700 hover:bg-gray-50 disabled:opacity-40 disabled:cursor-not-allowed"
            >
              ← Prev
            </button>
            <span className="text-gray-500">Page {page} of {pageCount}</span>
            <button
              type="button"
              onClick={() => setPage((p) => Math.min(pageCount, p + 1))}
              disabled={page >= pageCount}
              className="px-3 py-1.5 rounded-lg border border-gray-300 text-gray-700 hover:bg-gray-50 disabled:opacity-40 disabled:cursor-not-allowed"
            >
              Next →
            </button>
          </div>
        </div>
      </Card>
      )}

      {/* ============ Tab: Vehicle usage (kilometres per month) ============ */}
      {tab === 'usage' &&
        (canAssign ? <VehicleUsageTab /> : <Card className="p-5 text-sm text-gray-500">Vehicle usage is visible to Administration.</Card>)}

      {/* ============ Tab: Shift Handover (Administration) ============ */}
      {tab === 'handover' && canAssign && !canSeeFleet && (
        <Card className="p-5 text-xs text-amber-600">
          The handover summary needs the <b>fleet.read</b> permission — it reports trips on the road, today's
          remaining trips and blocked vehicles.
        </Card>
      )}

      {tab === 'handover' && canSeeQueue && (
      <>
      <p className="text-xs text-gray-400 mb-3">
        What the next shift inherits — trips on the road (delays flagged), today's remaining trips and blocked
        vehicles. A Telegram copy is sent to Administration at 17:00 daily.
      </p>
      {!handover ? (
        <Empty label="Handover summary unavailable" />
      ) : (
      <>
      <Card className="mb-5 p-5">
        <h2 className="font-semibold text-gray-800 mb-1 text-sm uppercase tracking-wide flex items-center gap-1.5">
          <NavGlyph name="car" className="w-3.5 h-3.5 inline align-[-2px]" />
          <span>On the road right now ({handover.onRoad.length})</span>
        </h2>
        {handover.delayedCount > 0 && (
          <p className="text-xs text-red-700 bg-red-50 border border-red-200 rounded px-2 py-1 mb-2 inline-block">
            <NavGlyph name="clock" className="inline h-3.5 w-3.5 align-[-2px]" /> {handover.delayedCount} delayed — driver reported a later return
          </p>
        )}
        {handover.onRoad.length === 0 ? (
          <Empty label="Nothing on the road — the pool is quiet." />
        ) : (
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-gray-200 text-left text-xs text-gray-500 uppercase tracking-wide">
                <th className="px-3 py-2 font-medium">Doc No.</th>
                <th className="px-3 py-2 font-medium">Vehicle</th>
                <th className="px-3 py-2 font-medium">Driver</th>
                <th className="px-3 py-2 font-medium">Planned end</th>
                <th className="px-3 py-2 font-medium">ETA</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {handover.onRoad.map((t) => {
                const late = !!(t.estimatedReturnAt && new Date(t.estimatedReturnAt) > new Date(t.plannedEnd));
                return (
                <tr key={t.requestId} className="hover:bg-gray-50">
                  <td className="px-3 py-2 font-medium">
                    <Link to={`/car-requests/${t.requestId}`} className="text-blue-600 hover:underline">{t.docNumber}</Link>
                  </td>
                  <td className="px-3 py-2">{t.vehicle}</td>
                  <td className="px-3 py-2">
                    {t.driver ? (
                      <span className="text-sky-700 font-medium"><NavGlyph name="user" className="w-3.5 h-3.5 inline align-[-2px]" /> {t.driver}</span>
                    ) : (
                      <span className="text-gray-400">—</span>
                    )}
                  </td>
                  <td className={`px-3 py-2 ${t.overdue ? 'text-red-600' : 'text-gray-500'}`}>{fmtDateTime(t.plannedEnd)}</td>
                  <td className="px-3 py-2">
                    {t.estimatedReturnAt ? (
                      <EtaChip eta={t.estimatedReturnAt} plannedEnd={t.plannedEnd} />
                    ) : t.requesterDelayUntil ? (
                      <span className="text-amber-700 text-xs font-medium">
                        <NavGlyph name="clock" className="w-3.5 h-3.5 inline align-[-2px]" /> requester late ~{fmtShort(t.requesterDelayUntil)}
                      </span>
                    ) : (
                      <span className="text-gray-400 text-xs">—</span>
                    )}
                    {t.estimatedReturnAt && t.requesterDelayUntil && new Date(t.requesterDelayUntil) > new Date() && (
                      <span className="text-amber-700 text-xs font-medium block">
                        <NavGlyph name="clock" className="w-3.5 h-3.5 inline align-[-2px]" /> requester late ~{fmtShort(t.requesterDelayUntil)}
                      </span>
                    )}
                  </td>
                </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </Card>

      <Card className="mb-5 p-5">
        <h2 className="font-semibold text-gray-800 mb-2 text-sm uppercase tracking-wide flex items-center gap-1.5">
          <NavGlyph name="calendar" className="w-3.5 h-3.5 inline align-[-2px]" />
          <span>Still to come today ({handover.today.length})</span>
        </h2>
        {handover.today.length === 0 ? (
          <Empty label="No more trips today — the plan is clear." />
        ) : (
          <div className="space-y-1">
            {handover.today.map((t) => (
              <div key={t.requestId} className="flex flex-wrap items-center gap-2 text-xs">
                <span className="text-gray-500 w-32 whitespace-nowrap">{fmtDateTime(t.startDate)}</span>
                <Link to={`/car-requests/${t.requestId}`} className="text-blue-600 hover:underline font-medium">{t.docNumber}</Link>
                <Badge color={t.status === 'IN_PROGRESS' ? 'blue' : 'orange'}>{t.status}</Badge>
                <span className="text-gray-500">{t.vehicle} · {t.destination}</span>
                {t.driver && (
                  <span className="text-sky-700 font-medium" title="Assigned driver"><NavGlyph name="user" className="w-3.5 h-3.5 inline align-[-2px]" /> {t.driver}</span>
                )}
                {t.estimatedReturnAt && <EtaChip eta={t.estimatedReturnAt} plannedEnd={t.endDate} />}
                {t.requesterDelayUntil && new Date(t.requesterDelayUntil) > new Date() && (
                  <span className="text-amber-700 text-xs font-medium" title="Requester reported they will be late — the car is waiting">
                    <NavGlyph name="clock" className="w-3.5 h-3.5 inline align-[-2px]" /> requester late ~{fmtShort(t.requesterDelayUntil)}
                  </span>
                )}
              </div>
            ))}
          </div>
        )}
      </Card>

      <Card className="mb-5 p-5">
        <h2 className="font-semibold text-gray-800 mb-2 text-sm uppercase tracking-wide flex items-center gap-1.5">
          <NavGlyph name="wrench" className="w-3.5 h-3.5 inline align-[-2px]" />
          <span>Blocked vehicles ({handover.blocked.length})</span>
        </h2>
        {handover.blocked.length === 0 ? (
          <Empty label="No vehicles blocked — the whole pool is usable." />
        ) : (
          <div className="space-y-1">
            {handover.blocked.map((u) => (
              <div key={`${u.vehicle}-${u.endsAt}`} className="flex flex-wrap items-center gap-2 text-xs text-gray-600 bg-gray-50 border border-gray-200 rounded px-2 py-1">
                <span className="font-medium">{u.vehicle}</span>
                <span>{u.brandModel}</span>
                <Badge color="yellow">{u.reason}</Badge>
                <span className="text-gray-500">until {fmtDateTime(u.endsAt)}</span>
              </div>
            ))}
          </div>
        )}
        <p className="mt-3 text-xs text-gray-400">Generated {fmtDateTime(handover.generatedAt)} — not a decision tool; assignment decisions stay with Administration.</p>
      </Card>
      </>
      )}
      </>
      )}
    </div>
  );
}

/**
 * Monthly distance per vehicle, built from the odometer readings taken at the
 * driver's Ready (departure) and Back-at-office (return) taps. One trip = return
 * − departure; a vehicle's month = the sum of its completed trips. Trips that
 * opened but have no return reading are listed as pending, so a gap is visible
 * instead of silently shrinking the total.
 */
interface UsageTrip {
  assignmentId: string;
  /** the request document behind the row — its trip details page */
  requestId: string;
  docNumber: string;
  destination: string | null;
  startDate: string | null;
  driverName: string | null;
  startOdoKm: number | null;
  endOdoKm: number | null;
  startOdoAt: string | null;
  endOdoAt: string | null;
  usageKm: number | null;
  hasPhoto: boolean;
  complete: boolean;
  /** one car, several bookings — the distance is counted on one of them */
  shared: boolean;
  sharedDuplicate: boolean;
}
/** One closed ferry run of the month — already counted in totalKm (P7). */
interface UsageFerryTrip {
  id: string;
  vehicleNo: string;
  driverName: string | null;
  startOdoKm: number;
  endOdoKm: number;
  endedAt: string | null;
  usageKm: number;
}
interface UsageVehicle {
  vehicleId: string;
  vehicleNo: string;
  brandModel: string | null;
  totalKm: number;
  tripCount: number;
  /** trips of this car in the month that still miss a reading */
  pendingCount: number;
  /** P7: the ferry part of totalKm (already included — never a second total) */
  ferryKm: number;
  ferryTripCount: number;
  trips: UsageTrip[];
  ferryTrips: UsageFerryTrip[];
  /** fuel bought for this vehicle in the month, and what a kilometre cost */
  fuelCost: number;
  fuelLitres: number;
  fuelPricePerLitre: number | null;
  fuelCostPerKm: number | null;
  /** distance driven since the last recorded service, and whether it is due */
  sinceServiceKm: number | null;
  serviceDue: boolean;
}
interface TrendPoint {
  month: string;
  totalKm: number;
  fuelCost: number;
  fuelPerKm: number | null;
}
interface TrendVehicle {
  vehicleId: string;
  vehicleNo: string;
  brandModel: string | null;
  series: TrendPoint[];
  totalKm: number;
  fuelCost: number;
  fuelPerKm: number | null;
  /** running well above the fleet's MMK/km */
  flagged: boolean;
}
interface TrendReport {
  months: string[];
  fleetFuelPerKm: number | null;
  vehicles: TrendVehicle[];
}

/** Six-month distance trend as a tiny inline SVG — no chart library needed. */
function Sparkline({ values, months }: { values: number[]; months: string[] }) {
  const w = 76;
  const h = 20;
  const max = Math.max(...values, 1);
  const step = values.length > 1 ? w / (values.length - 1) : w;
  const points = values
    .map((v, i) => `${(i * step).toFixed(1)},${(h - 2 - (v / max) * (h - 4)).toFixed(1)}`)
    .join(' ');
  return (
    <svg width={w} height={h} viewBox={`0 0 ${w} ${h}`} className="text-yellow-600" role="img"
      aria-label={`Monthly distance: ${months.map((m, i) => `${m} ${values[i]} km`).join(', ')}`}>
      <title>{months.map((m, i) => `${m}: ${values[i].toLocaleString()} km`).join('\n')}</title>
      <line x1="0" y1={h - 2} x2={w} y2={h - 2} stroke="currentColor" strokeOpacity="0.2" strokeWidth="1" />
      <polyline points={points} fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
    </svg>
  );
}

interface UsageReport {
  month: string;
  grandTotalKm: number;
  grandTotalFuel: number;
  grandTotalFuelLitres: number;
  tripCount: number;
  pendingCount: number;
  vehicles: UsageVehicle[];
}

function thisMonth(): string {
  // the office books in Asia/Yangon
  const y = new Date(Date.now() + 6.5 * 3600 * 1000);
  return `${y.getUTCFullYear()}-${String(y.getUTCMonth() + 1).padStart(2, '0')}`;
}

function VehicleUsagePanel() {
  const [month, setMonth] = useState(thisMonth);
  const [report, setReport] = useState<UsageReport | null>(null);
  const [error, setError] = useState('');
  const [open, setOpen] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);
  const [trend, setTrend] = useState<TrendReport | null>(null);
  const [digestConfirm, setDigestConfirm] = useState(false);
  const [sendingDigest, setSendingDigest] = useState(false);
  const [digestNote, setDigestNote] = useState('');

  useEffect(() => {
    let cancelled = false;
    setError('');
    api<UsageReport>(`/cars/usage?month=${encodeURIComponent(month)}`)
      .then((r) => !cancelled && setReport(r))
      .catch((e) => !cancelled && setError(e instanceof Error ? e.message : 'Could not load usage'));
    api<TrendReport>(`/cars/usage/trend?month=${encodeURIComponent(month)}&months=6`)
      .then((r) => !cancelled && setTrend(r))
      .catch(() => !cancelled && setTrend(null));
    return () => {
      cancelled = true;
    };
  }, [month]);

  const km = (n: number | null | undefined) => (n == null ? '—' : `${n.toLocaleString()} km`);

  /** Spreadsheet copy of exactly what is on screen (same month, same numbers). */
  const sendDigest = async () => {
    setSendingDigest(true);
    setDigestNote('');
    try {
      const r = await api<{ sent: number; totalKm: number; flagged: number }>('/cars/usage/weekly-digest', { method: 'POST' });
      setDigestNote(
        r.sent > 0
          ? `Sent to ${r.sent} admin${r.sent === 1 ? '' : 's'} — ${r.totalKm.toLocaleString()} km, ${r.flagged} flagged.`
          : 'Nothing was driven in the last seven days — no message sent.',
      );
    } catch (e) {
      setDigestNote(e instanceof Error ? e.message : 'Could not send the summary');
    } finally {
      setSendingDigest(false);
      setDigestConfirm(false);
    }
  };

  const downloadCsv = async () => {
    setExporting(true);
    setError('');
    try {
      const res = await fetch(`/api/cars/usage.csv?month=${encodeURIComponent(month)}`, {
        headers: { Authorization: `Bearer ${getToken() ?? ''}` },
      });
      if (!res.ok) throw new Error(`Export failed (${res.status})`);
      const blob = await res.blob();
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `vehicle-usage-${month}.csv`;
      a.click();
      URL.revokeObjectURL(a.href);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Export failed');
    } finally {
      setExporting(false);
    }
  };

  return (
    <Card className="p-5">
      <div className="flex flex-wrap items-end justify-between gap-3 mb-4">
        <div>
          <h2 className="font-semibold text-gray-800 text-sm uppercase tracking-wide flex items-center gap-1.5">
            <NavGlyph name="gauge" className="w-3.5 h-3.5 inline align-[-2px]" />
            <span>Vehicle usage</span>
          </h2>
          <p className="text-xs text-gray-400 mt-1">
            Distance per trip from the odometer at Ready and Back at office — summed per vehicle for the month.
          </p>
        </div>
        <div className="flex items-end gap-2">
          <div className="w-44">
            <label htmlFor="usage-month" className="block text-xs text-gray-500 mb-1">Month</label>
            <Input id="usage-month" type="month" value={month} onChange={(e) => setMonth(e.target.value || thisMonth())} />
          </div>
          <Button variant="ghost" onClick={() => void downloadCsv()} disabled={exporting}>
            {exporting ? 'Preparing…' : (<>
              <NavGlyph name="download" className="w-3.5 h-3.5 inline align-[-2px]" />
              <span>CSV</span>
            </>)}
          </Button>
          <Button
            variant="ghost"
            disabled={sendingDigest}
            title="Send last week's distance and fuel per vehicle to Administration's Telegram (the Monday 08:00 message)"
            onClick={() => (digestConfirm ? void sendDigest() : setDigestConfirm(true))}
          >
            {sendingDigest ? (
              'Sending…'
            ) : digestConfirm ? (
              <>
                <NavGlyph name="checkCircle" className="w-3.5 h-3.5 inline align-[-2px]" />
                <span>Confirm send</span>
              </>
            ) : (
              <>
                <NavGlyph name="send" className="w-3.5 h-3.5 inline align-[-2px]" />
                <span>Weekly summary</span>
              </>
            )}
          </Button>
          {digestConfirm && !sendingDigest && (
            <button className="text-xs text-gray-500 hover:underline pb-2" onClick={() => setDigestConfirm(false)}>cancel</button>
          )}
        </div>
      </div>
      {digestNote && <div className="mb-3 text-xs text-gray-600 bg-gray-50 border border-gray-200 rounded-lg px-3 py-2">{digestNote}</div>}

      {error && <div className="mb-3 text-sm text-red-600 bg-red-50 rounded-lg px-3 py-2">{error}</div>}
      {!report ? (
        <Empty label="Loading usage…" />
      ) : report.vehicles.length === 0 ? (
        <Empty label="No odometer readings for this month yet" />
      ) : (
        <>
          <div className="flex flex-wrap gap-3 mb-4 text-sm">
            <span className="px-3 py-1 rounded-full bg-yellow-50 border border-yellow-200 text-yellow-800 font-medium">
              {report.grandTotalKm.toLocaleString()} km total · {report.tripCount} trip{report.tripCount === 1 ? '' : 's'}
            </span>
            {report.grandTotalFuel > 0 && (
              <span className="px-3 py-1 rounded-full bg-sky-50 border border-sky-200 text-sky-800">
                <NavGlyph name="fuel" className="w-3.5 h-3.5 inline align-[-2px]" /> {report.grandTotalFuel.toLocaleString()} MMK fuel
                {report.grandTotalFuelLitres > 0 ? ` · ${report.grandTotalFuelLitres.toLocaleString()} L` : ''}
                {report.grandTotalKm > 0 ? ` · ${(report.grandTotalFuel / report.grandTotalKm).toLocaleString(undefined, { maximumFractionDigits: 2 })} MMK/km` : ''}
              </span>
            )}
            {report.pendingCount > 0 && (
              <span
                className="px-3 py-1 rounded-full bg-amber-50 border border-amber-200 text-amber-800"
                title="A departure or return reading is missing — the month's distance is short by these trips"
              >
                <NavGlyph name="clock" className="w-3.5 h-3.5 inline align-[-2px]" /> {report.pendingCount} trip{report.pendingCount === 1 ? '' : 's'} missing a reading
              </span>
            )}
          </div>

          {/* Distance at a glance — plain bars, no chart library, same numbers
              as the table below. */}
          <div className="mb-5">
            <h3 className="text-xs font-semibold text-gray-500 uppercase tracking-wide mb-2">Distance by vehicle</h3>
            <div className="space-y-1.5">
              {report.vehicles.map((v) => {
                const max = Math.max(...report.vehicles.map((x) => x.totalKm), 1);
                return (
                  <div key={v.vehicleId} className="flex items-center gap-2 text-xs">
                    <span className="w-28 shrink-0 truncate text-gray-600" title={v.vehicleNo}><NavGlyph name="car" className="w-3.5 h-3.5 inline align-[-2px]" /> {v.vehicleNo}</span>
                    <div className="h-4 flex-1 overflow-hidden rounded-full bg-gray-100">
                      <div
                        className="h-full rounded-full bg-yellow-500/80"
                        style={{ width: `${Math.max(2, Math.round((v.totalKm / max) * 100))}%` }}
                        title={`${v.totalKm.toLocaleString()} km`}
                      />
                    </div>
                    <span className="w-24 shrink-0 text-right font-medium text-gray-700">{v.totalKm.toLocaleString()} km</span>
                  </div>
                );
              })}
            </div>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-gray-200 text-left text-xs text-gray-500 uppercase tracking-wide">
                  <th className="px-3 py-2 font-medium">Vehicle</th>
                  <th className="px-3 py-2 font-medium">Trips</th>
                  <th className="px-3 py-2 font-medium">Distance</th>
                  <th className="px-3 py-2 font-medium">Fuel</th>
                  <th className="px-3 py-2 font-medium">6-month trend</th>
                  <th className="px-3 py-2 font-medium" />
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {report.vehicles.map((v) => {
                  const isOpen = open === v.vehicleId;
                  return (
                    <Fragment key={v.vehicleId}>
                      <tr className="hover:bg-gray-50 cursor-pointer" onClick={() => setOpen(isOpen ? null : v.vehicleId)}>
                        <td className="px-3 py-2">
                          <span className="font-medium text-gray-800"><NavGlyph name="car" className="w-3.5 h-3.5 inline align-[-2px]" /> {v.vehicleNo}</span>
                          {v.brandModel && <span className="text-xs text-gray-500"> {v.brandModel}</span>}
                          {v.serviceDue && (
                            <div
                              className="mt-0.5 inline-flex items-center gap-1 rounded-full border border-amber-200 bg-amber-50 px-1.5 text-[10px] font-medium text-amber-800"
                              title={`${(v.sinceServiceKm ?? 0).toLocaleString()} km since the last service — due`}
                            >
                              <NavGlyph name="wrench" className="w-3.5 h-3.5 inline align-[-2px]" /> service due
                            </div>
                          )}
                        </td>
                        <td className="px-3 py-2 text-gray-600">
                          {v.tripCount}
                          {v.ferryTripCount > 0 && (
                            <span className="ml-1 text-[10px] text-gray-400" title={`includes ${v.ferryTripCount} closed ferry trip(s)`}>
                              ({v.ferryTripCount} ferry)
                            </span>
                          )}
                          {v.pendingCount > 0 && (
                            <span
                              className="ml-1 rounded-full border border-amber-200 bg-amber-50 px-1.5 text-[10px] font-medium text-amber-800"
                              title={`${v.pendingCount} trip(s) of this vehicle still miss a reading — the month's distance is short by them`}
                            >
                              +{v.pendingCount} pending
                            </span>
                          )}
                        </td>
                        <td className="px-3 py-2 font-medium text-gray-800">
                          {km(v.totalKm)}
                          {v.ferryKm > 0 && (
                            <span className="ml-1 text-[10px] font-normal text-gray-400" title={`includes ${v.ferryTripCount} ferry trip(s)`}>
                              (+{km(v.ferryKm)} ferry)
                            </span>
                          )}
                        </td>
                        <td className="px-3 py-2 text-gray-600">
                          {v.fuelCost > 0 ? (
                            <>
                              {v.fuelCost.toLocaleString()} MMK
                              {v.fuelLitres > 0 && (
                                <div className="text-[11px] text-gray-400">
                                  {v.fuelLitres.toLocaleString()} L
                                  {v.fuelPricePerLitre != null ? ` · ${v.fuelPricePerLitre.toLocaleString()} MMK/L` : ''}
                                </div>
                              )}
                              {v.fuelCostPerKm != null && (
                                <div className="text-[11px] text-gray-400">{v.fuelCostPerKm.toLocaleString()} MMK/km</div>
                              )}
                            </>
                          ) : (
                            <span className="text-gray-400">—</span>
                          )}
                          {trend?.vehicles.find((t) => t.vehicleId === v.vehicleId)?.flagged && (
                            <div
                              className="mt-0.5 inline-flex items-center gap-1 rounded-full border border-red-200 bg-red-50 px-1.5 text-[10px] font-medium text-red-700"
                              title={`Above the fleet average${trend?.fleetFuelPerKm ? ` (${trend.fleetFuelPerKm.toLocaleString()} MMK/km)` : ''} — check fuel receipts or the odometer`}
                            >
                              <NavGlyph name="alert" className="w-3.5 h-3.5 inline align-[-2px]" /> high
                            </div>
                          )}
                        </td>
                        <td className="px-3 py-2">
                          {(() => {
                            const tv = trend?.vehicles.find((t) => t.vehicleId === v.vehicleId);
                            if (!tv || trend?.months.length === 0) return <span className="text-xs text-gray-300">—</span>;
                            return (
                              <Sparkline values={tv.series.map((s) => s.totalKm)} months={trend!.months} />
                            );
                          })()}
                        </td>
                        <td className="px-3 py-2 text-right text-xs text-blue-600">{isOpen ? '▾ hide trips' : '▸ trips'}</td>
                      </tr>
                      {isOpen && (
                        <tr key={`${v.vehicleId}-detail`}>
                          <td colSpan={6} className="px-3 pb-3 bg-gray-50/60">
                            <table className="w-full text-xs">
                              <thead>
                                <tr className="text-left text-gray-400 uppercase tracking-wide">
                                  <th className="px-2 py-1 font-medium">Doc No.</th>
                                  <th className="px-2 py-1 font-medium">Destination</th>
                                  <th className="px-2 py-1 font-medium">Driver</th>
                                  <th className="px-2 py-1 font-medium">Ready → Back</th>
                                  <th className="px-2 py-1 font-medium text-right">Distance</th>
                                </tr>
                              </thead>
                              <tbody className="divide-y divide-gray-100">
                                {[
                                  ...v.trips.map((t) => ({ kind: 'trip' as const, t })),
                                  ...v.ferryTrips.map((f) => ({ kind: 'ferry' as const, f })),
                                ]
                                  .sort((a, b) => {
                                    const aAt = a.kind === 'trip' ? (a.t.endOdoAt || a.t.startOdoAt) : a.f.endedAt;
                                    const bAt = b.kind === 'trip' ? (b.t.endOdoAt || b.t.startOdoAt) : b.f.endedAt;
                                    return new Date(aAt || 0).getTime() - new Date(bAt || 0).getTime();
                                  })
                                  .map((item) =>
                                    item.kind === 'trip' ? (
                                      <tr key={item.t.assignmentId}>
                                        <td className="px-2 py-1">
                                          <Link to={`/car-requests/${item.t.requestId}`} className="font-medium text-blue-600 hover:underline" title="Open this trip's details">
                                            {item.t.docNumber}
                                          </Link>
                                          {item.t.hasPhoto && <span title="Odometer photo on file"> <NavGlyph name="camera" className="w-3.5 h-3.5 inline align-[-2px]" /></span>}
                                        </td>
                                        <td className="px-2 py-1 text-gray-600">{item.t.destination ?? '—'}</td>
                                        <td className="px-2 py-1 text-gray-600">{item.t.driverName ?? '—'}</td>
                                        <td className="px-2 py-1 text-gray-600">
                                          {km(item.t.startOdoKm)} → {km(item.t.endOdoKm)}
                                          {item.t.endOdoAt && <span className="text-gray-400"> · {fmtShort(item.t.endOdoAt)}</span>}
                                        </td>
                                        <td className="px-2 py-1 text-right font-medium text-gray-800">
                                          {!item.t.complete ? (
                                            <span className="text-amber-700"><NavGlyph name="clock" className="w-3.5 h-3.5 inline align-[-2px]" /> pending</span>
                                          ) : item.t.usageKm != null ? (
                                            km(item.t.usageKm)
                                          ) : (
                                            <span className="text-sky-700" title="Shared ride — the distance is counted on the partner booking">
                                              <NavGlyph name="link" className="w-3.5 h-3.5 inline align-[-2px]" /> shared
                                            </span>
                                          )}
                                        </td>
                                      </tr>
                                    ) : (
                                      <tr key={item.f.id} className="bg-sky-50/40">
                                        <td className="px-2 py-1">
                                          <span className="font-medium text-sky-700" title="Ferry trip — not a car request">FERRY</span>
                                        </td>
                                        <td className="px-2 py-1 text-gray-600">ferry</td>
                                        <td className="px-2 py-1 text-gray-600">{item.f.driverName ?? '—'}</td>
                                        <td className="px-2 py-1 text-gray-600">
                                          {km(item.f.startOdoKm)} → {km(item.f.endOdoKm)}
                                          {item.f.endedAt && <span className="text-gray-400"> · {fmtShort(item.f.endedAt)}</span>}
                                        </td>
                                        <td className="px-2 py-1 text-right font-medium text-gray-800">{km(item.f.usageKm)}</td>
                                      </tr>
                                    )
                                  )}
                              </tbody>
                            </table>
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
          <p className="text-[11px] text-gray-400 mt-3">
            The trend line covers the six months ending {report.month}; the alert marks a vehicle spending more than 30% above the
            fleet's MMK per kilometre.{' '}
            A trip counts once both readings exist. Closed ferry runs count in the month they started; open ferry runs wait
            for the return reading. Missing readings are entered in the request's Car panel (Odometer),
            or by the driver right after the Telegram tap.
          </p>
        </>
      )}
    </Card>
  );
}

interface RequesterUsageRow {
  requesterId: string;
  name: string;
  username: string;
  department: string | null;
  requested: number;
  approved: number;
  completed: number;
  vehicles: number;
  trips: number;
  km: number;
}
interface RequesterUsageReport {
  page: number;
  limit: number;
  total: number;
  totalPages: number;
  totals: { requested: number; approved: number; completed: number; trips: number; km: number };
  requesters: RequesterUsageRow[];
}

const REQUESTER_PAGE_SIZE = 20;

/** All-time usage per requester, one page at a time. */
function RequesterUsagePanel() {
  const [page, setPage] = useState(1);
  const [report, setReport] = useState<RequesterUsageReport | null>(null);
  const [error, setError] = useState('');
  const [exporting, setExporting] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setError('');
    api<RequesterUsageReport>(`/cars/usage/requesters?page=${page}&limit=${REQUESTER_PAGE_SIZE}`)
      .then((r) => !cancelled && setReport(r))
      .catch((e) => !cancelled && setError(e instanceof Error ? e.message : 'Could not load requester usage'));
    return () => {
      cancelled = true;
    };
  }, [page]);

  const downloadCsv = async () => {
    setExporting(true);
    setError('');
    try {
      const res = await fetch('/api/cars/usage/requesters.csv', {
        headers: { Authorization: `Bearer ${getToken() ?? ''}` },
      });
      if (!res.ok) throw new Error(`Export failed (${res.status})`);
      const blob = await res.blob();
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'requester-usage.csv';
      a.click();
      URL.revokeObjectURL(a.href);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Export failed');
    } finally {
      setExporting(false);
    }
  };

  return (
    <Card className="p-5">
      <div className="flex flex-wrap items-end justify-between gap-3 mb-4">
        <div>
          <h2 className="font-semibold text-gray-800 text-sm uppercase tracking-wide flex items-center gap-1.5">
            <NavGlyph name="gauge" className="w-3.5 h-3.5 inline align-[-2px]" />
            <span>Usage by requester</span>
          </h2>
          <p className="text-xs text-gray-400 mt-1">
            All car requests, all time — one row per requester, sorted by distance.
          </p>
        </div>
        <Button variant="ghost" onClick={() => void downloadCsv()} disabled={exporting}>
          {exporting ? 'Preparing…' : (<>
            <NavGlyph name="download" className="w-3.5 h-3.5 inline align-[-2px]" />
            <span>CSV</span>
          </>)}
        </Button>
      </div>

      {error && <div className="mb-3 text-sm text-red-600 bg-red-50 rounded-lg px-3 py-2">{error}</div>}
      {!report ? (
        <Empty label="Loading requester usage…" />
      ) : report.requesters.length === 0 ? (
        <Empty label="No car requests yet" />
      ) : (
        <>
          <div className="flex flex-wrap gap-3 mb-4 text-sm">
            <span className="px-3 py-1 rounded-full bg-yellow-50 border border-yellow-200 text-yellow-800 font-medium">
              {report.totals.km.toLocaleString()} km total · {report.totals.requested} request{report.totals.requested === 1 ? '' : 's'}
            </span>
            <span className="px-3 py-1 rounded-full bg-gray-50 border border-gray-200 text-gray-700">
              {report.total} requester{report.total === 1 ? '' : 's'}
            </span>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-gray-200 text-left text-xs text-gray-500 uppercase tracking-wide">
                  <th className="px-3 py-2 font-medium">Requester</th>
                  <th className="px-3 py-2 font-medium text-right">Requested</th>
                  <th className="px-3 py-2 font-medium text-right">Approved</th>
                  <th className="px-3 py-2 font-medium text-right">Completed</th>
                  <th className="px-3 py-2 font-medium text-right">Vehicles</th>
                  <th className="px-3 py-2 font-medium text-right">Trips</th>
                  <th className="px-3 py-2 font-medium text-right">Distance</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {report.requesters.map((r) => (
                  <tr key={r.requesterId} className="hover:bg-gray-50">
                    <td className="px-3 py-2">
                      <span className="font-medium text-gray-800">{r.name}</span>
                      <span className="text-xs text-gray-400">
                        {r.department ? ` · ${r.department}` : ''}{r.username ? ` · ${r.username}` : ''}
                      </span>
                    </td>
                    <td className="px-3 py-2 text-right text-gray-700">{r.requested}</td>
                    <td className="px-3 py-2 text-right text-gray-700">{r.approved}</td>
                    <td className="px-3 py-2 text-right text-gray-700">{r.completed}</td>
                    <td className="px-3 py-2 text-right text-gray-700">{r.vehicles}</td>
                    <td className="px-3 py-2 text-right text-gray-700">{r.trips}</td>
                    <td className="px-3 py-2 text-right font-medium text-gray-800">
                      {r.km > 0 ? `${r.km.toLocaleString()} km` : '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="flex items-center justify-between mt-3 text-xs text-gray-500">
            <span>
              Page {report.page} of {report.totalPages} · {report.total} requester{report.total === 1 ? '' : 's'}
            </span>
            <div className="flex gap-2">
              <Button variant="ghost" disabled={report.page <= 1} onClick={() => setPage((p) => Math.max(1, p - 1))}>
                Previous
              </Button>
              <Button variant="ghost" disabled={report.page >= report.totalPages} onClick={() => setPage((p) => p + 1)}>
                Next
              </Button>
            </div>
          </div>
          <p className="text-[11px] text-gray-400 mt-3">
            Requested = all car requests made. Approved = approved, in progress, completed or closed. Completed = completed or closed.{' '}
            Vehicles = different cars used, Trips = completed trips with both odometer readings, Distance = their kilometres.{' '}
            A shared ride counts once, on its first booking. Ferry runs have no requester and are not listed here.
          </p>
        </>
      )}
    </Card>
  );
}

/** Usage tab: distance per vehicle (monthly) and usage per requester (all time). */
function VehicleUsageTab() {
  const [view, setView] = useState<'vehicle' | 'requester'>('vehicle');
  const tab = (key: 'vehicle' | 'requester', label: string) => (
    <button
      key={key}
      type="button"
      onClick={() => setView(key)}
      className={`px-3 py-1.5 text-xs font-medium rounded-t border-b-2 ${
        view === key ? 'border-yellow-500 text-gray-800' : 'border-transparent text-gray-400 hover:text-gray-600'
      }`}
    >
      {label}
    </button>
  );
  return (
    <div>
      <div className="flex gap-1 border-b border-gray-200 mb-4">
        {tab('vehicle', 'By vehicle')}
        {tab('requester', 'By requester')}
      </div>
      {view === 'vehicle' ? <VehicleUsagePanel /> : <RequesterUsagePanel />}
    </div>
  );
}
