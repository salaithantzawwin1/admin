import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, getUser, hasPermission, hasRole } from '../api';
import { Badge, Card } from '../components/ui';
import { ServerStatusCard } from '../components/ServerStatusCard';
import { NavGlyph } from '../components/NavIcons';
import { fmtDate } from '../util/yangonTime';
import { useLatestRequest } from '../util/latestRequest';

interface AnnouncementItem {
  id: string; code: string; title: string; priority: string;
  requiresAck: boolean; read?: boolean; acked?: string | null;
}

interface LicenseAlert {
  id: string;
  name: string;
  registrationNo: string | null;
  dueDate: string;
  daysLeft: number;
}

interface MovementRow {
  itemId: string; code: string; name: string; unit: string;
  balance: number; low: boolean; issuedQty: number; issues: number;
}

const PRIORITY_BADGE: Record<string, string> = {
  IMPORTANT: 'bg-blue-100 text-blue-700',
  URGENT: 'bg-orange-100 text-orange-700',
  EMERGENCY: 'bg-red-100 text-red-700',
};

export default function Dashboard() {
  const user = getUser();
  const [inboxCount, setInboxCount] = useState<number | null>(null);
  const [carQueueCount, setCarQueueCount] = useState<number | null>(null);
  const [carOdoIssueCount, setCarOdoIssueCount] = useState<number | null>(null);
  const [carOdoOlderCount, setCarOdoOlderCount] = useState<number | null>(null);
  const [ferryOdoIssueCount, setFerryOdoIssueCount] = useState<number | null>(null);
  const [ferryOdoOlderCount, setFerryOdoOlderCount] = useState<number | null>(null);
  const [ferryAutoReleasedCount, setFerryAutoReleasedCount] = useState<number | null>(null);
  const [roomQueueCount, setRoomQueueCount] = useState<number | null>(null);
  const [docAlertCount, setDocAlertCount] = useState<number | null>(null);
  const [announcements, setAnnouncements] = useState<AnnouncementItem[]>([]);
  const [movements, setMovements] = useState<MovementRow[] | null>(null);
  const [licenseAlerts, setLicenseAlerts] = useState<LicenseAlert[] | null>(null);

  const loadLatest = useLatestRequest();
  const load = useCallback(() => {
    const still = loadLatest.begin();
    if (hasPermission('approvals.act')) {
      api<{ total: number }>('/requests/inbox?pageSize=1')
        .then((r) => { if (still()) setInboxCount(r.total); })
        .catch(() => { if (still()) setInboxCount(null); });
    }
    if (hasPermission('cars.assign')) {
      // count only the SERVE-ABLE queue — past-window rows (window ended, still
      // awaiting the +24h auto-expiry) live in their own group on the Car page
      // and must not inflate this tile
      api<{ carRequest?: { endDate?: string } | null }[]>('/cars/requests/approved-unassigned')
        .then((r) =>
          { if (still()) setCarQueueCount(
            r.filter((q) => !q.carRequest?.endDate || new Date(q.carRequest.endDate).getTime() >= Date.now()).length,
          ); }
        )
        .catch(() => { if (still()) setCarQueueCount(null); });
    }
    if (hasPermission('cars.assign')) {
      api<{ count: number; olderCount: number }>('/cars/odometer-issues/car')
        .then((r) => { if (still()) { setCarOdoIssueCount(r.count); setCarOdoOlderCount(r.olderCount ?? 0); } })
        .catch(() => { if (still()) { setCarOdoIssueCount(null); setCarOdoOlderCount(null); } });
    }
    if (hasPermission('ferry.manage')) {
      api<{ count: number; olderCount: number }>('/cars/odometer-issues/ferry')
        .then((r) => { if (still()) { setFerryOdoIssueCount(r.count); setFerryOdoOlderCount(r.olderCount ?? 0); } })
        .catch(() => { if (still()) { setFerryOdoIssueCount(null); setFerryOdoOlderCount(null); } });
      // §13: previous-day trips the daily cutoff auto-released with the end
      // reading still missing — the Admin completes them from Ferry trips.
      api<{ total: number }>('/cars/ferry?autoReleased=1&pageSize=1')
        .then((r) => { if (still()) setFerryAutoReleasedCount(r.total ?? 0); })
        .catch(() => { if (still()) setFerryAutoReleasedCount(null); });
    }
    if (hasPermission('meeting-rooms.assign')) {
      api<unknown[]>('/meeting-rooms/requests/approved-unassigned')
        .then((r) => { if (still()) setRoomQueueCount(r.length); })
        .catch(() => { if (still()) setRoomQueueCount(null); });
    }
    if (hasPermission('announcements.read')) {
      api<{ items: AnnouncementItem[] }>('/announcements/mine?page=1&pageSize=5')
        .then((r) => { if (still()) setAnnouncements((r.items ?? []).slice(0, 5)); })
        .catch(() => { if (still()) setAnnouncements([]); });
    }
    if (hasPermission('inventory.read')) {
      api<{ top: MovementRow[] }>('/inventory/movement-summary?days=30')
        .then((r) => { if (still()) setMovements(r.top); })
        .catch(() => { if (still()) setMovements(null); });
    }
    // import/export licences due in the next 60 days (the reminder window)
    if (hasPermission('licenses.read')) {
      api<LicenseAlert[]>('/licenses/upcoming?days=60')
        .then((r) => { if (still()) setLicenseAlerts(r); })
        .catch(() => { if (still()) setLicenseAlerts(null); });
    }
    // VMS spec §13.1 — document-expiry alerts (reg / insurance / driver licences)
    if (hasPermission('fleet.read')) {
      api<{ status: string }[]>('/fleet/expiry-alerts')
        .then((r) => { if (still()) setDocAlertCount(r.length); })
        .catch(() => { if (still()) setDocAlertCount(null); });
    }
  }, [loadLatest]);

  useEffect(load, [load]);

  // auto-refresh: queue counts stay current without manual reload
  useEffect(() => {
    const t = setInterval(load, 15000);
    return () => clearInterval(t);
  }, [load]);

  const isApprover = hasPermission('approvals.act');
  const canAssign = hasPermission('cars.assign');
  const canAssignRooms = hasPermission('meeting-rooms.assign');
  const canSeeFleet = hasPermission('fleet.read');
  const canSeeFerry = hasPermission('ferry.manage');
  const canSeeLicenses = hasPermission('licenses.read');
  // server usage card is for the System Admin only
  const isSysAdmin = hasRole(user, 'SYSTEM_ADMIN');

  return (
    <div>
      <h1 className="text-xl font-bold text-gray-800 mb-1">
        Welcome, {user?.fullName ?? 'User'}
      </h1>
      <p className="text-sm text-gray-500 mb-6">Choose an action from the menu on the left.</p>

      {/* Role queues — only for people who act on requests */}
      {(isApprover || canAssign || canAssignRooms || canSeeFleet || canSeeFerry) && (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4 mb-8">
          {isApprover && (
            <Link to="/approvals" className="block">
              <Card className="p-5 hover:border-blue-300 transition-colors h-full">
                <div className="text-sm text-gray-500">Pending Approvals</div>
                <div className="text-2xl font-bold text-gray-800 mt-1">{inboxCount ?? '—'}</div>
                <div className="text-xs text-gray-400 mt-2">Requests waiting for your action →</div>
              </Card>
            </Link>
          )}
          {canAssign && (
            <Link to="/car-requests" className="block">
              <Card className="p-5 hover:border-blue-300 transition-colors h-full">
                <div className="text-sm text-gray-500">Cars to Assign</div>
                <div className="text-2xl font-bold text-gray-800 mt-1">{carQueueCount ?? '—'}</div>
                <div className="text-xs text-gray-400 mt-2">Approved — waiting for vehicle →</div>
              </Card>
            </Link>
          )}
          {canAssign && (
            <Card className={`p-5 transition-colors h-full ${carOdoIssueCount ? 'border-red-300 bg-red-50/40' : 'hover:border-blue-300'}`}>
              <Link to="/car-requests?tab=requests&odometerIssue=1" className="block">
                <div className="flex items-start justify-between gap-2">
                  <div className="text-sm text-gray-500 flex items-center gap-1.5">
                    <NavGlyph name="gauge" className="w-4 h-4 shrink-0" />
                    <span>Car Trips — Odometer Issues</span>
                  </div>
                  {!!carOdoIssueCount && <Badge color="red">Needs attention</Badge>}
                </div>
                <div className={`text-2xl font-bold mt-1 ${carOdoIssueCount ? 'text-red-700' : 'text-gray-800'}`}>{carOdoIssueCount ?? '—'}</div>
                <div className="text-xs text-gray-400 mt-2">Last 30 days — missing or rejected odometer readings →</div>
              </Link>
              {!!carOdoOlderCount && (
                <Link to="/car-requests?tab=requests&odometerIssue=older" className="mt-2 inline-flex items-center gap-1 text-xs font-medium text-amber-700 hover:underline">
                  Older issues: {carOdoOlderCount} →
                </Link>
              )}
            </Card>
          )}
          {canSeeFerry && (
            <Card className={`p-5 transition-colors h-full ${ferryOdoIssueCount ? 'border-red-300 bg-red-50/40 hover:border-red-400' : 'hover:border-blue-300'}`}>
              <Link to="/fleet?tab=ferry" className="block">
                <div className="flex items-start justify-between gap-2">
                  <div className="text-sm text-gray-500 flex items-center gap-1.5">
                    <NavGlyph name="ship" className="w-4 h-4 shrink-0" />
                    <span>Ferry Trips — Odometer Issues</span>
                  </div>
                  {!!ferryOdoIssueCount && <Badge color="red">Needs attention</Badge>}
                </div>
                <div className={`text-2xl font-bold mt-1 ${ferryOdoIssueCount ? 'text-red-700' : 'text-gray-800'}`}>{ferryOdoIssueCount ?? '—'}</div>
                <div className="text-xs text-gray-400 mt-2">Last 30 days — missing or rejected odometer readings →</div>
                {!!ferryOdoOlderCount && (
                  <div className="text-xs text-amber-700 mt-1">Older issues: {ferryOdoOlderCount}</div>
                )}
              </Link>
              <Link
                to="/fleet?tab=ferry&autoReleased=1"
                className={`mt-2 inline-flex items-center gap-1 text-xs font-medium hover:underline ${ferryAutoReleasedCount ? 'text-orange-700' : 'text-gray-400'}`}
              >
                ⏱ Auto-released — missing end: {ferryAutoReleasedCount ?? '—'} →
              </Link>
            </Card>
          )}
          {canSeeFleet && (
            <Link to="/fleet" className="block">
              <Card className="p-5 hover:border-blue-300 transition-colors h-full">
                <div className="text-sm text-gray-500 flex items-center gap-1.5">
                  <NavGlyph name="clipboard" className="w-4 h-4 shrink-0" />
                  <span>Documents Expiring (30d)</span>
                </div>
                <div className="text-2xl font-bold text-gray-800 mt-1">{docAlertCount ?? '—'}</div>
                <div className="text-xs text-gray-400 mt-2">Reg / insurance / licences not valid →</div>
              </Card>
            </Link>
          )}
          {canSeeLicenses && (
            <Link to="/licenses" className="block">
              <Card className="p-5 hover:border-blue-300 transition-colors h-full">
                <div className="text-sm text-gray-500 flex items-center gap-1.5">
                  <NavGlyph name="idCard" className="w-4 h-4 shrink-0" />
                  <span>Licenses renewing (60d)</span>
                </div>
                <div className="text-2xl font-bold text-gray-800 mt-1">{licenseAlerts?.length ?? '—'}</div>
                <div className="text-xs text-gray-400 mt-2">Import/export licenses due soon →</div>
              </Card>
            </Link>
          )}
          {hasPermission('meeting-rooms.assign') && (
            <Link to="/meeting-rooms" className="block">
              <Card className="p-5 hover:border-blue-300 transition-colors h-full">
                <div className="text-sm text-gray-500">Rooms to Assign</div>
                <div className="text-2xl font-bold text-gray-800 mt-1">{roomQueueCount ?? '—'}</div>
                <div className="text-xs text-gray-400 mt-2">Approved — waiting for room →</div>
              </Card>
            </Link>
          )}
        </div>
      )}

      {/* System Admin only: live Ubuntu server usage — one grid cell so it has
          the same width as the queue cards (full width below 640px) */}
      {isSysAdmin && (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4 mb-8">
          <ServerStatusCard />
        </div>
      )}

      {/* Quick links to the two everyday actions */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
        <Link to="/car-requests" className="block">
          <Card className="p-5 hover:border-blue-300 transition-colors h-full">
            <div className="font-semibold text-gray-800 flex items-center gap-1.5">
              <NavGlyph name="car" className="w-4 h-4 shrink-0" />
              <span>Car Requests</span>
            </div>
            <div className="text-xs text-gray-400 mt-1">Request a company vehicle and follow its status</div>
          </Card>
        </Link>
        <Link to="/meeting-rooms" className="block">
          <Card className="p-5 hover:border-blue-300 transition-colors h-full">
            <div className="font-semibold text-gray-800">Meeting Rooms</div>
            <div className="text-xs text-gray-400 mt-1">Request a meeting room and follow its status</div>
          </Card>
        </Link>
        {hasPermission('requests.read.own') && (
          <Link to="/requests" className="block">
            <Card className="p-5 hover:border-blue-300 transition-colors h-full">
              <div className="font-semibold text-gray-800 flex items-center gap-1.5">
                <NavGlyph name="fileText" className="w-4 h-4 shrink-0" />
                <span>My Requests</span>
              </div>
              <div className="text-xs text-gray-400 mt-1">All requests you have created, with statuses</div>
            </Card>
          </Link>
        )}
      </div>

      {/* Import/export licenses due soon — the renewal list the reminder sweep feeds */}
      {canSeeLicenses && licenseAlerts !== null && licenseAlerts.length > 0 && (
        <div className="mt-8">
          <div className="mb-3 flex items-center justify-between">
            <h2 className="text-sm font-semibold uppercase tracking-wide text-gray-600 flex items-center gap-1.5">
              <NavGlyph name="idCard" className="w-4 h-4 shrink-0" />
              <span>Licenses renewing soon</span>
            </h2>
            <Link to="/licenses" className="text-xs text-blue-600 hover:underline">Open register →</Link>
          </div>
          <Card className="p-4">
            <ul className="divide-y divide-gray-100">
              {licenseAlerts.slice(0, 5).map((a) => (
                <li key={a.id} className="flex items-center gap-3 py-2 text-sm">
                  <span className="min-w-0 flex-1 truncate">
                    <span className="font-medium text-gray-800">{a.name}</span>
                    {a.registrationNo && <span className="ml-2 text-xs text-gray-400">{a.registrationNo}</span>}
                  </span>
                  <span className="shrink-0 text-xs text-gray-500">{fmtDate(a.dueDate)}</span>
                  <Badge color={a.daysLeft < 0 ? 'red' : a.daysLeft <= 30 ? 'orange' : 'yellow'}>
                    {a.daysLeft < 0 ? `expired ${-a.daysLeft}d ago` : `${a.daysLeft} d`}
                  </Badge>
                </li>
              ))}
            </ul>
            {licenseAlerts.length > 5 && (
              <p className="pt-3 text-xs text-gray-400">+{licenseAlerts.length - 5} more in the register</p>
            )}
          </Card>
        </div>
      )}

      {/* Inventory stock movement — top-5 most-issued items in the last 30 days */}
      {hasPermission('inventory.read') && movements !== null && movements.length > 0 && (
        <div className="mt-8">
          <div className="flex items-center justify-between mb-3">
            <h2 className="text-sm font-semibold text-gray-600 uppercase tracking-wide flex items-center gap-1.5">
              <NavGlyph name="box" className="w-4 h-4 shrink-0" />
              <span>Most issued supplies — last 30 days</span>
            </h2>
            {hasPermission('inventory.manage') && (
              <Link to="/inventory" className="text-xs text-blue-600 hover:underline">Open Inventory →</Link>
            )}
          </div>
          <Card className="p-4">
            <ul className="divide-y divide-gray-100">
              {movements.map((m, idx) => (
                <li key={m.itemId} className="flex items-center gap-3 py-2 text-sm">
                  <span className="w-5 text-center text-xs font-semibold text-gray-300">{idx + 1}</span>
                  <span className="truncate flex-1">
                    <span className="font-medium text-gray-800">{m.name}</span>
                    <span className="text-xs text-gray-400 ml-2">{m.code} · balance {m.balance} {m.unit}</span>
                  </span>
                  {m.low && <Badge color="yellow">LOW</Badge>}
                  <span className="flex-shrink-0 text-right">
                    <span className="font-semibold text-blue-700">−{m.issuedQty} {m.unit}</span>
                    <span className="text-xs text-gray-400 ml-1">({m.issues} issue{m.issues === 1 ? '' : 's'})</span>
                  </span>
                </li>
              ))}
            </ul>
          </Card>
        </div>
      )}

      {/* Announcements (Plan §18) — visible to anyone with announcements.read */}
      {hasPermission('announcements.read') && announcements.length > 0 && (
        <div className="mt-8">
          <div className="flex items-center justify-between mb-3">
            <h2 className="text-sm font-semibold text-gray-600 uppercase tracking-wide flex items-center gap-1.5">
              <NavGlyph name="megaphone" className="w-4 h-4 shrink-0" />
              <span>Announcements</span>
            </h2>
            <Link to="/announcements" className="text-xs text-blue-600 hover:underline">View all →</Link>
          </div>
          <div className="space-y-2">
            {announcements.map((a) => (
              <Link key={a.id} to="/announcements" className="block">
                <Card className={`px-4 py-3 hover:border-blue-300 transition-colors ${!a.read ? 'border-l-4 border-l-blue-500' : ''}`}>
                  <div className="flex items-center gap-2">
                    {a.priority !== 'NORMAL' && (
                      <span className={`text-xs font-medium px-2 py-0.5 rounded shrink-0 ${PRIORITY_BADGE[a.priority] ?? ''}`}>{a.priority}</span>
                    )}
                    <span className={`text-sm truncate ${a.read ? 'text-gray-500' : 'font-semibold text-gray-800'}`}>{a.title}</span>
                    {a.requiresAck && !a.acked && <span className="text-xs text-orange-500 shrink-0">ack needed</span>}
                    {!a.read && <span className="w-2 h-2 rounded-full bg-blue-500 shrink-0" />}
                  </div>
                </Card>
              </Link>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
