import { useCallback, useEffect, useState } from 'react';
import { api, hasPermission } from '../api';
import { ConfirmDialog } from './ConfirmDialog';
import { Disclosure } from './Disclosure';
import { Badge, Button, Card, Input, Select } from './ui';
import { fmtDateTime } from '../util/yangonTime';
import { useLatestRequest } from '../util/latestRequest';

interface MeetingRequest {
  id: string;
  title: string;
  attendees: number;
  startTime: string;
  endTime: string;
  status: string;
  meetingType?: string;
  externalCompanies?: string;
  attendeeNames?: string;
  participants?: { rsvp?: string | null; user: { id: string; fullName: string; username: string } }[];
  itAssist?: boolean;
  reservedDriver?: boolean;
  services?: string;
  room?: { id: string; name: string; location?: string; capacity: number } | null;
}

interface Room {
  id: string;
  name: string;
  location?: string;
  capacity: number;
  status: string;
}

export function MeetingRoomPanel({
  requestId,
  status,
  isOwner,
}: {
  requestId: string;
  status: string;
  isOwner?: boolean;
}) {
  const [mr, setMr] = useState<MeetingRequest | null>(null);
  const [rooms, setRooms] = useState<Room[]>([]);
  const [error, setError] = useState('');
  const [assignRoomId, setAssignRoomId] = useState('');
  const [shiftForm, setShiftForm] = useState({ startTime: '', endTime: '' });
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [confirmComplete, setConfirmComplete] = useState(false);
  const [confirmShift, setConfirmShift] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const canAssign = hasPermission('meeting-rooms.assign');

  const loadLatest = useLatestRequest();
  const load = useCallback(() => {
    const still = loadLatest.begin();
    api<MeetingRequest | null>(`/meeting-rooms/requests/${requestId}`)
      .then((r) => { if (still()) setMr(r); })
      .catch(() => { if (still()) setMr(null); });
    if (hasPermission('meeting-rooms.assign')) {
      api<Room[]>('/meeting-rooms/rooms-overview').then((r) => { if (still()) setRooms(r as unknown as Room[]); }).catch(() => {});
    }
  }, [requestId, loadLatest]);

  useEffect(load, [load]);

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

  if (!mr) return null;

  // Administration plan-change controls on live requests
  const showAdminControls = canAssign && ['APPROVED', 'PENDING_APPROVAL', 'IN_PROGRESS'].includes(status);
  const showAssign = canAssign && status === 'APPROVED' && !mr.room;
  // wrong room assigned? Administration can swap it or free it (request goes
  // back to the APPROVED unassigned queue — backend reverts the doc status)
  const showChangeRoom = canAssign && status === 'IN_PROGRESS' && !!mr.room;
  // One END button only: an owner who is also Administration (e.g. sysadmin
  // as requester) sees "End meeting" outside the disclosure and must NOT see
  // a second "Mark Completed" inside it. The admin button stays for any
  // other Administration user ending someone else's meeting.
  const showComplete = canAssign && status === 'IN_PROGRESS' && !isOwner;
  // The requester ends their OWN live meeting early — visible outside the
  // Administration disclosure, so END is never buried behind admin controls.
  const showEndMine = !!isOwner && status === 'IN_PROGRESS';
  const participants = mr.participants ?? [];
  const rsvpCounts = {
    join: participants.filter((p) => p.rsvp === 'JOIN').length,
    busy: participants.filter((p) => p.rsvp === 'BUSY').length,
    pending: participants.filter((p) => p.rsvp !== 'JOIN' && p.rsvp !== 'BUSY').length,
  };

  return (
    <Card className="p-5 mb-5">
      <h2 className="font-semibold text-gray-800 mb-3 text-sm uppercase tracking-wide">Meeting Request Details</h2>
      {error && <div className="mb-3 text-sm text-red-600 bg-red-50 rounded-lg px-3 py-2">{error}</div>}

      <div className="grid grid-cols-2 sm:grid-cols-4 gap-4 text-sm mb-4">
        {/* same boxed field row as the Car panel: label above value inside a rounded
            box, and Assigned room is its tinted variant */}
        <div className="rounded-lg border border-gray-100 bg-gray-50/50 px-3 py-2">
          <div className="text-gray-400 text-xs uppercase tracking-wide">Meeting</div>
          <div className="mt-1 font-medium text-gray-800">{mr.title}</div>
        </div>
        <div className="rounded-lg border border-gray-100 bg-gray-50/50 px-3 py-2">
          <div className="text-gray-400 text-xs uppercase tracking-wide">Attendees</div>
          <div className="mt-1 text-gray-800">{mr.attendees}</div>
        </div>
        <div className="rounded-lg border border-gray-100 bg-gray-50/50 px-3 py-2">
          <div className="text-gray-400 text-xs uppercase tracking-wide">Start</div>
          <div className="mt-1 text-gray-800">{fmtDateTime(mr.startTime)}</div>
        </div>
        <div className="rounded-lg border border-gray-100 bg-gray-50/50 px-3 py-2">
          <div className="text-gray-400 text-xs uppercase tracking-wide">End</div>
          <div className="mt-1 text-gray-800">{fmtDateTime(mr.endTime)}</div>
        </div>
        {mr.meetingType && (
          <div className="rounded-lg border border-gray-100 bg-gray-50/50 px-3 py-2">
            <div className="text-gray-400 text-xs uppercase tracking-wide">Meeting type</div>
            <div className="mt-1 text-gray-800">{mr.meetingType}</div>
          </div>
        )}
        {mr.meetingType === 'EXTERNAL' && mr.externalCompanies && (
          <div className="rounded-lg border border-gray-100 bg-gray-50/50 px-3 py-2">
            <div className="text-gray-400 text-xs uppercase tracking-wide">External company / person</div>
            <div className="mt-1 text-gray-800">{mr.externalCompanies}</div>
          </div>
        )}
        {mr.attendeeNames && (
          <div className="sm:col-span-2 rounded-lg border border-gray-100 bg-gray-50/50 px-3 py-2">
            <div className="text-gray-400 text-xs uppercase tracking-wide">Attendee names</div>
            <div className="mt-1 text-gray-800">{mr.attendeeNames}</div>
          </div>
        )}
        {participants.length > 0 && (
          <div className="sm:col-span-2 rounded-lg border border-gray-100 bg-gray-50/50 px-3 py-2">
            <div className="text-gray-400 text-xs uppercase tracking-wide">Participate members</div>
            <div className="mt-1.5 flex flex-wrap gap-1.5">
              {participants.map((p) => {
                const badge = p.rsvp === 'JOIN' ? { label: 'Join', color: 'green' as const } : p.rsvp === 'BUSY' ? { label: 'Busy', color: 'red' as const } : { label: 'Pending', color: 'yellow' as const };
                return (
                  <span key={p.user.id} className="inline-flex items-center gap-1.5 rounded-md bg-white border border-gray-200 px-2 py-1 text-sm text-gray-800">
                    {p.user.fullName}
                    <Badge color={badge.color}>{badge.label}</Badge>
                  </span>
                );
              })}
            </div>
            <div className="mt-2 text-xs text-gray-600">
              ✅ {rsvpCounts.join} Join · ❌ {rsvpCounts.busy} Busy · ⏳ {rsvpCounts.pending} Pending
            </div>
          </div>
        )}
        <div className="rounded-lg border border-gray-100 bg-gray-50/50 px-3 py-2">
          <div className="text-gray-400 text-xs uppercase tracking-wide">IT assist</div>
          <div className="mt-1 text-gray-800">{mr.itAssist ? 'Yes' : 'No'}</div>
        </div>
        <div className="rounded-lg border border-gray-100 bg-gray-50/50 px-3 py-2">
          <div className="text-gray-400 text-xs uppercase tracking-wide">Reserved driver</div>
          <div className="mt-1 text-gray-800">{mr.reservedDriver ? 'Yes' : 'No'}</div>
        </div>
        {mr.services && (
          <div className="sm:col-span-2 rounded-lg border border-gray-100 bg-gray-50/50 px-3 py-2">
            <div className="text-gray-400 text-xs uppercase tracking-wide">Services</div>
            <div className="mt-1 text-gray-800">{mr.services}</div>
          </div>
        )}
        <div
          className={`rounded-lg border px-3 py-2 ${
            mr.room ? 'border-blue-100 bg-blue-50/50' : 'border-dashed border-gray-200 bg-gray-50/50'
          }`}
        >
          <div className="text-gray-400 text-xs uppercase tracking-wide">Assigned room</div>
          <div className="mt-1">
            {mr.room ? (
              <>
                <Badge color="blue">{mr.room.name}</Badge>
                {mr.room.location && <div className="text-xs text-gray-500 mt-1">{mr.room.location} · seats {mr.room.capacity}</div>}
              </>
            ) : (
              <span className="text-sm text-gray-400">No room picked yet</span>
            )}
          </div>
        </div>
      </div>

      {showEndMine && (
        <div className="flex flex-wrap gap-2 items-center border-t border-gray-100 pt-4 mt-4">
          <div className="text-xs font-semibold text-gray-500 uppercase">Your meeting</div>
          <Button onClick={() => setConfirmComplete(true)}>🏁 End meeting</Button>
          <span className="text-xs text-gray-400">Ends the meeting now and frees the room for others.</span>
        </div>
      )}

      {showAdminControls && (
        <Disclosure title="Administration — plan change">
          <div className="flex flex-wrap gap-2 items-center">
            <Input type="datetime-local" className="!w-56" value={shiftForm.startTime} onChange={(e) => setShiftForm({ ...shiftForm, startTime: e.target.value })} />
            <Input type="datetime-local" className="!w-56" value={shiftForm.endTime} onChange={(e) => setShiftForm({ ...shiftForm, endTime: e.target.value })} />
            <Button
              variant="ghost"
              disabled={!shiftForm.startTime || !shiftForm.endTime}
              onClick={() => setConfirmShift(true)}
            >
              Shift time
            </Button>
            {showComplete && <Button onClick={() => setConfirmComplete(true)}>Mark Completed</Button>}
            <Button variant="danger" onClick={() => setConfirmCancel(true)}>
              Cancel request
            </Button>
          </div>
        </Disclosure>
      )}

      {confirmShift && (
        <ConfirmDialog
          title="Shift time?"
          description={
            <>Move this meeting to <b>{fmtDateTime(shiftForm.startTime)}</b> → <b>{fmtDateTime(shiftForm.endTime)}</b>. Room availability is checked; the requester will be notified.</>
          }
          confirmLabel="Shift time"
          withNote
          onConfirm={async (note) => {
            const ok = await act(() => api(`/meeting-rooms/requests/${requestId}/admin-shift`, {
              method: 'PATCH',
              body: { startTime: new Date(shiftForm.startTime).toISOString(), endTime: new Date(shiftForm.endTime).toISOString(), comment: note || undefined },
            }));
            if (ok) setConfirmShift(false);
          }}
          onClose={() => setConfirmShift(false)}
        />
      )}

      {confirmComplete && (
        <ConfirmDialog
          title="Mark this meeting as completed?"
          description="The assigned room (if any) will be freed, and the requester will be notified."
          confirmLabel="Mark Completed"
          onConfirm={async () => {
            const ok = await act(() => api(`/meeting-rooms/requests/${requestId}/complete`, { method: 'POST' }));
            if (ok) setConfirmComplete(false);
          }}
          onClose={() => setConfirmComplete(false)}
        />
      )}

      {confirmCancel && (
        <ConfirmDialog
          title="Cancel this meeting request?"
          description="The assigned room (if any) will be freed, and the requester will be notified."
          confirmLabel="Cancel request"
          variant="danger"
          withNote
          onConfirm={async (note) => {
            const ok = await act(() => api(`/meeting-rooms/requests/${requestId}/admin-cancel`, { method: 'POST', body: { comment: note || undefined } }));
            if (ok) setConfirmCancel(false);
          }}
          onClose={() => setConfirmCancel(false)}
        />
      )}

      {showAssign && (
        <div className="border-t border-gray-100 pt-4 mt-4">
          <div className="text-xs font-semibold text-gray-500 uppercase mb-2">Assign room (Administration)</div>
          <div className="flex flex-wrap gap-2 items-center">
            <Select className="!w-64" value={assignRoomId} onChange={(e) => setAssignRoomId(e.target.value)}>
              <option value="">— Room —</option>
              {rooms.filter((r) => r.status === 'AVAILABLE' || r.status === 'BOOKED' || r.status === 'IN_USE').map((r) => (
                <option key={r.id} value={r.id}>{r.name} — seats {r.capacity} ({r.status})</option>
              ))}
            </Select>
            <Button
              disabled={!assignRoomId}
              onClick={() => act(() => api(`/meeting-rooms/requests/${requestId}/assign`, { method: 'POST', body: { roomId: assignRoomId } }))}
            >
              Assign
            </Button>
          </div>
        </div>
      )}

      {showChangeRoom && (
        <div className="border-t border-gray-100 pt-4 mt-4">
          <div className="text-xs font-semibold text-gray-500 uppercase mb-2">Room (Administration)</div>
          <div className="flex flex-wrap gap-2 items-center">
            <Select className="!w-64" value={assignRoomId} onChange={(e) => setAssignRoomId(e.target.value)}>
              <option value="">— New room —</option>
              {rooms.filter((r) => r.status === 'AVAILABLE' || r.status === 'BOOKED' || r.status === 'IN_USE').map((r) => (
                <option key={r.id} value={r.id}>{r.name} — seats {r.capacity} ({r.status})</option>
              ))}
            </Select>
            <Button
              disabled={!assignRoomId || assignRoomId === mr.room?.id}
              onClick={() => act(() => api(`/meeting-rooms/requests/${requestId}/assign`, { method: 'POST', body: { roomId: assignRoomId } }))}
            >
              Change room
            </Button>
            <Button variant="danger" onClick={() => setConfirmRemove(true)}>Remove room</Button>
          </div>
          <p className="text-xs text-gray-400 mt-1.5">Change frees the old room (unless another booking still uses it). Remove frees the room and returns the request to Administration&apos;s unassigned queue. The requester is notified either way.</p>
        </div>
      )}

      {confirmRemove && (
        <ConfirmDialog
          title="Remove the assigned room?"
          description="The room is freed and the request returns to the unassigned APPROVED queue for Administration to re-assign. The requester will be notified."
          confirmLabel="Remove room"
          variant="danger"
          onConfirm={async () => {
            const ok = await act(() => api(`/meeting-rooms/requests/${requestId}/assign`, { method: 'POST', body: {} }));
            if (ok) setConfirmRemove(false);
          }}
          onClose={() => setConfirmRemove(false)}
        />
      )}

      {!mr.room && !canAssign && (
        <div className="mt-2 text-xs text-gray-400">Room assignment appears here after Administration assigns a room (requires APPROVED status).</div>
      )}
    </Card>
  );
}
