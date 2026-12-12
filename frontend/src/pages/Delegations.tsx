import { useCallback, useEffect, useState } from 'react';
import { api, fetchAll, getUser } from '../api';
import { fmtDateTime } from '../util/yangonTime';
import { Badge, Button, Card, Empty, Input, PageHeader, SearchPicker } from '../components/ui';
import { NavGlyph } from '../components/NavIcons';
import { useLatestRequest } from '../util/latestRequest';

interface Delegation {
  id: string;
  startAt: string;
  endAt: string;
  status: string;
  reason?: string;
  toUser?: { username: string; fullName: string };
  fromUser?: { username: string; fullName: string };
}

interface UserRow {
  id: string;
  username: string;
  fullName: string;
}

export default function Delegations() {
  const [given, setGiven] = useState<Delegation[]>([]);
  const [received, setReceived] = useState<Delegation[]>([]);
  const [users, setUsers] = useState<UserRow[]>([]);
  const [form, setForm] = useState({ toUserId: '', startAt: '', endAt: '', reason: '' });
  const [error, setError] = useState('');
  const me = getUser();

  const loadLatest = useLatestRequest();
  const load = useCallback(() => {
    const still = loadLatest.begin();
    api<{ given: Delegation[]; received: Delegation[] }>('/delegations')
      .then((r) => {
        if (!still()) return;
        setGiven(r.given);
        setReceived(r.received);
      })
      .catch((e) => { if (still()) setError(e.message); });
  }, [loadLatest]);

  useEffect(() => {
    load();
    // every account — one page of 100 left the rest unpickable
    fetchAll<UserRow>('/users')
      .then(setUsers)
      .catch(() => {});
  }, [load]);

  const create = async (override = false) => {
    setError('');
    try {
      await api('/delegations', { method: 'POST', body: { ...form, overrideOverlap: override || undefined } });
      setForm({ toUserId: '', startAt: '', endAt: '', reason: '' });
      setForceSubmit(false);
      load();
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Failed';
      setError(msg);
      // overlap rejection → offer "Save anyway" instead of a dead end
      if (msg === 'You already have a delegation covering this period') setForceSubmit(true);
    }
  };

  const end = async (id: string) => {
    try {
      await api(`/delegations/${id}/end`, { method: 'PATCH' });
      load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed');
    }
  };

  const fmt = (s: string) => fmtDateTime(s); // Yangon wall clock — see util/yangonTime
  const activeBadge = (d: Delegation) => {
    const now = new Date();
    const isActive = d.status === 'ACTIVE' && new Date(d.startAt) <= now && new Date(d.endAt) >= now;
    const isFuture = d.status === 'ACTIVE' && new Date(d.startAt) > now;
    return <Badge color={isActive ? 'green' : isFuture ? 'blue' : 'gray'}>{isActive ? 'ACTIVE NOW' : isFuture ? 'SCHEDULED' : d.status}</Badge>;
  };

  // inline field-level errors — server messages attach to the field they name,
  // the end-before-start case is mirrored client-side for instant feedback
  const [forceSubmit, setForceSubmit] = useState(false);
  // editing anything re-arms the guard — the warning only returns on the next server rejection
  useEffect(() => setForceSubmit(false), [form]);
  const startBeforeEnd = !!(form.startAt && form.endAt && form.startAt >= form.endAt);
  const userFieldError =
    (error === 'Cannot delegate to yourself' || error === 'Delegate user not found or inactive') ? error : undefined;
  const startFieldError = error === 'Invalid dates' ? error : undefined;
  const endFieldError =
    (startBeforeEnd && 'End must be after the start') ||
    (error === 'startAt must be before endAt' && 'End must be after the start') ||
    (error === 'You already have a delegation covering this period' ? error : undefined) ||
    undefined;

  return (
    <div className="max-w-4xl">
      <PageHeader title="Approval Delegations" subtitle="Delegate your approvals when on leave" />

      {error && !userFieldError && !startFieldError && !endFieldError && <div className="mb-4 text-sm text-red-600 bg-red-50 rounded-lg px-3 py-2">{error}</div>}

      <Card className="p-5 mb-5 space-y-3">
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div>
            <label htmlFor="delegations-delegate-to" className="block text-xs text-gray-500 mb-1">Delegate to</label>
            <SearchPicker
              id="delegations-delegate-to"
              items={users.filter((u) => u.username !== me?.username)}
              value={form.toUserId}
              onChange={(id) => setForm({ ...form, toUserId: id })}
              keyOf={(u) => u.id}
              label={(u) => `${u.fullName} (${u.username})`}
              placeholder="Type a name or username…"
              notFound="No user matches."
              error={userFieldError}
            />
          </div>
          <div>
            <label htmlFor="delegations-reason" className="block text-xs text-gray-500 mb-1">Reason</label>
            <Input id="delegations-reason" placeholder="e.g. Annual leave" value={form.reason} onChange={(e) => setForm({ ...form, reason: e.target.value })} />
          </div>
          <div>
            <label htmlFor="delegations-from" className="block text-xs text-gray-500 mb-1">From</label>
            <Input id="delegations-from" type="datetime-local" error={startFieldError} value={form.startAt} onChange={(e) => setForm({ ...form, startAt: e.target.value })} />
          </div>
          <div>
            <label htmlFor="delegations-to" className="block text-xs text-gray-500 mb-1">To</label>
            <Input id="delegations-to" type="datetime-local" error={endFieldError} value={form.endAt} onChange={(e) => setForm({ ...form, endAt: e.target.value })} />
          </div>
        </div>
        {forceSubmit && (
          <div className="text-sm text-orange-700 bg-orange-50 border border-orange-200 rounded-lg px-3 py-2">
            <div className="font-medium"><NavGlyph name="alert" className="mr-1 inline-block h-4 w-4 align-[-2px]" /> Your delegations already cover this period.</div>
            <div className="mt-1 text-xs">Saving adds an overlapping delegation — the later-created one wins approvals during the overlap.</div>
            <button className="mt-2 text-xs underline" onClick={() => create(true)}>Save anyway</button>
          </div>
        )}
        <Button onClick={() => create(false)} disabled={!form.toUserId || !form.startAt || !form.endAt}>Create Delegation</Button>
      </Card>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
        <Card className="p-5">
          <h2 className="font-semibold text-gray-800 mb-3 text-sm uppercase">Given by me</h2>
          {given.length === 0 && <Empty label="None" />}
          <ul className="space-y-3">
            {given.map((d) => (
              <li key={d.id} className="text-sm border-b border-gray-100 pb-3 last:border-0">
                <div className="flex justify-between items-start">
                  <div>
                    <div className="font-medium">→ {d.toUser?.fullName}</div>
                    <div className="text-xs text-gray-500">{fmt(d.startAt)} → {fmt(d.endAt)}</div>
                    {d.reason && <div className="text-xs text-gray-400 mt-0.5">{d.reason}</div>}
                  </div>
                  <div className="flex flex-col items-end gap-1">
                    {activeBadge(d)}
                    {d.status === 'ACTIVE' && (
                      <button className="text-xs text-red-600 hover:underline" onClick={() => end(d.id)}>End</button>
                    )}
                  </div>
                </div>
              </li>
            ))}
          </ul>
        </Card>

        <Card className="p-5">
          <h2 className="font-semibold text-gray-800 mb-3 text-sm uppercase">Received by me</h2>
          {received.length === 0 && <Empty label="None" />}
          <ul className="space-y-3">
            {received.map((d) => (
              <li key={d.id} className="text-sm border-b border-gray-100 pb-3 last:border-0">
                <div className="flex justify-between items-start">
                  <div>
                    <div className="font-medium">← {d.fromUser?.fullName}</div>
                    <div className="text-xs text-gray-500">{fmt(d.startAt)} → {fmt(d.endAt)}</div>
                    {d.reason && <div className="text-xs text-gray-400 mt-0.5">{d.reason}</div>}
                  </div>
                  {activeBadge(d)}
                </div>
              </li>
            ))}
          </ul>
        </Card>
      </div>
    </div>
  );
}
