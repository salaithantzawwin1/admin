import { useCallback, useEffect, useState } from 'react';
import { api, getUser } from '../api';
import { Badge, Button, Card, Empty, Input, PageHeader, Select, Table, statusColor } from '../components/ui';
import { fmtDateTime } from '../util/yangonTime';
import { Modal } from '../components/Modal';
import { PasswordStrength } from '../components/PasswordStrength';
// PasswordStrength also used in the create-user dialog
import { toast } from '../components/Toast';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { NavGlyph } from '../components/NavIcons';

interface UserRow {
  id: string;
  username: string;
  fullName: string;
  email?: string;
  status: string;
  lastLoginAt?: string;
  roles: string[];
  telegram?: { linked: boolean; username: string | null };
  /** login lockout (Too Many Attempts) — seconds remaining, null/undefined = not locked */
  lockedSeconds?: number | null;
  /** the owner must set a new password before using the app */
  mustChangePassword?: boolean;
}

const ALL_ROLES = [
  'SYSTEM_ADMIN', 'ADMINISTRATION', 'DEPARTMENT_HEAD', 'PURCHASING',
  'FINANCE', 'MANAGEMENT', 'MAINTENANCE_COORDINATOR', 'EMPLOYEE',
];

/** Blank "New user" form — one object, so the dialog and its reset cannot drift. */
const NEW_USER = {
  username: '',
  fullName: '',
  email: '',
  password: '',
  roles: ['EMPLOYEE'] as string[],
  mustChangePassword: true,
};

/** Friendly badge labels — raw codes (DEPARTMENT_HEAD) read like error dumps in a table. */
const ROLE_LABELS: Record<string, string> = {
  SYSTEM_ADMIN: 'System Admin',
  ADMINISTRATION: 'Administration',
  DEPARTMENT_HEAD: 'Dept Head',
  PURCHASING: 'Purchasing',
  FINANCE: 'Finance',
  MANAGEMENT: 'Management',
  MAINTENANCE_COORDINATOR: 'Maintenance',
  EMPLOYEE: 'Employee',
};
const roleLabel = (r: string) => ROLE_LABELS[r] ?? r;

/** Stable badge order (power first, Employee last) so every row reads the same way.
 *  The API returns roles in unpredictable insertion order — EMPLOYEE occasionally
 *  landed before DEPARTMENT_HEAD on one row but not the next. */
const ROLE_ORDER = ['SYSTEM_ADMIN', 'ADMINISTRATION', 'DEPARTMENT_HEAD', 'MANAGEMENT', 'FINANCE', 'PURCHASING', 'MAINTENANCE_COORDINATOR', 'EMPLOYEE'];
const sortedRoles = (roles: string[]) =>
  [...roles].sort((a, b) => (ROLE_ORDER.indexOf(a) + 1 || 99) - (ROLE_ORDER.indexOf(b) + 1 || 99) || a.localeCompare(b));

/** One hue per meaning: yellow = superuser, blue = admin office, green = leadership,
 *  gray = regular roles. (red stays reserved for Disable/Delete/status badges.) */
/** One page of accounts — the server slices the WHOLE table, so this is a view
 *  size, not a ceiling on how many accounts exist. */
const PAGE_SIZE = 25;

const ROLE_COLORS: Record<string, 'gray' | 'green' | 'red' | 'blue' | 'yellow'> = {
  SYSTEM_ADMIN: 'yellow',
  ADMINISTRATION: 'blue',
  DEPARTMENT_HEAD: 'green',
};

export default function Users() {
  const me = getUser();
  const [rows, setRows] = useState<UserRow[]>([]);
  const [showForm, setShowForm] = useState(false);
  const [error, setError] = useState('');
  const [modalError, setModalError] = useState(''); // submit errors show inside the dialog, not on the page
  const [form, setForm] = useState({ ...NEW_USER });
  const [unbindFor, setUnbindFor] = useState<UserRow | null>(null); // in-app confirm (replaces window.confirm)
  // Filters run ON THE SERVER: the API returns one page (25 rows), so a filter
  // has to narrow the WHOLE account table — filtering only the loaded page made
  // every account past the page size unreachable.
  const [q, setQ] = useState('');
  const [debouncedQ, setDebouncedQ] = useState('');
  const [roleFilter, setRoleFilter] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [page, setPage] = useState(1);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);

  // one request per pause, not one per keystroke
  useEffect(() => {
    const t = setTimeout(() => setDebouncedQ(q.trim()), 300);
    return () => clearTimeout(t);
  }, [q]);

  // a new filter starts at page 1 — page 3 of the old result set is meaningless
  useEffect(() => { setPage(1); }, [debouncedQ, roleFilter, statusFilter]);

  // edit state
  const [edit, setEdit] = useState<UserRow | null>(null);
  const [editRoles, setEditRoles] = useState<string[]>([]);
  const [resetFor, setResetFor] = useState<UserRow | null>(null);
  const [newPassword, setNewPassword] = useState('');
  const [forceChange, setForceChange] = useState(true); // a reset password is a hand-out too
  const [confirmDelete, setConfirmDelete] = useState<UserRow | null>(null);
  const [confirmText, setConfirmText] = useState('');

  const load = useCallback(() => {
    setLoading(true);
    const params = new URLSearchParams({ page: String(page), pageSize: String(PAGE_SIZE) });
    if (debouncedQ) params.set('q', debouncedQ);
    if (roleFilter) params.set('role', roleFilter);
    if (statusFilter) params.set('status', statusFilter);
    api<{ items: UserRow[]; total: number }>(`/users?${params}`)
      .then((r) => { setRows(r.items); setTotal(r.total); })
      .catch((e) => setError(e.message))
      .finally(() => setLoading(false));
  }, [page, debouncedQ, roleFilter, statusFilter]);

  useEffect(load, [load]);

  // a page past the end (delete/filter race) snaps back to the last real one
  const pageCount = Math.max(1, Math.ceil(total / PAGE_SIZE));
  useEffect(() => { if (page > pageCount) setPage(pageCount); }, [page, pageCount]);

  const filtersOn = !!(q.trim() || roleFilter || statusFilter);

  const createUser = async () => {
    setModalError('');
    try {
      await api('/users', {
        method: 'POST',
        // an untouched email field is '' — the DTO's @IsEmail rejects that, so omit it
        body: { ...form, username: form.username.trim(), email: form.email.trim() || undefined },
      });
      setShowForm(false);
      setForm({ ...NEW_USER });
      toast('User created');
      load();
    } catch (e) {
      setModalError(e instanceof Error ? e.message : 'Failed');
    }
  };

  const openEdit = (u: UserRow) => {
    setEdit(u);
    setEditRoles(u.roles);
    setModalError('');
  };

  const saveEdit = async () => {
    if (!edit) return;
    setModalError('');
    try {
      await api(`/users/${edit.id}`, {
        method: 'PATCH',
        body: {
          fullName: edit.fullName,
          email: edit.email || undefined,
          roles: editRoles,
          mustChangePassword: edit.mustChangePassword,
        },
      });
      setEdit(null);
      toast('User updated');
      load();
    } catch (e) {
      setModalError(e instanceof Error ? e.message : 'Failed');
    }
  };

  const toggleStatus = async (u: UserRow) => {
    const status = u.status === 'ACTIVE' ? 'DISABLED' : 'ACTIVE';
    setError('');
    setModalError('');
    try {
      await api(`/users/${u.id}/status`, { method: 'PATCH', body: { status } });
      load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed');
    }
  };

  const doReset = async () => {
    if (!resetFor) return;
    setModalError('');
    try {
      await api(`/users/${resetFor.id}/password`, { method: 'PATCH', body: { newPassword, mustChangePassword: forceChange } });
      setResetFor(null);
      setNewPassword('');
      setForceChange(true);
      toast(forceChange ? 'Password reset — they must choose a new one at the next sign-in' : 'Password reset');
      load();
    } catch (e) {
      setModalError(e instanceof Error ? e.message : 'Failed');
    }
  };

  const doUnlock = async (u: UserRow) => {
    setModalError('');
    try {
      await api(`/users/${u.id}/unlock`, { method: 'POST' });
      toast(`${u.username} unlocked — they can sign in again immediately.`);
      load();
    } catch (e) {
      setModalError(e instanceof Error ? e.message : 'Unlock failed');
    }
  };

  const doDelete = async () => {
    if (!confirmDelete) return;
    setModalError('');
    try {
      await api(`/users/${confirmDelete.id}`, { method: 'DELETE' });
      setConfirmDelete(null);
      setConfirmText('');
      toast('User deleted');
      load();
    } catch (e) {
      setModalError(e instanceof Error ? e.message : 'Failed to delete — the account likely has history; use Disable instead.');
    }
  };

  const roleToggled = (r: string) =>
    setEditRoles((prev) => (prev.includes(r) ? prev.filter((x) => x !== r) : [...prev, r]));

  return (
    <div>
      <PageHeader
        title="Users"
        subtitle="User accounts and role assignment"
        actions={<Button onClick={() => { setForm({ ...NEW_USER }); setModalError(''); setShowForm(true); }}>+ New User</Button>}
      />

      {error && <div className="mb-4 text-sm text-red-600 bg-red-50 rounded-lg px-3 py-2">{error}</div>}

      {/* New user — dialog (errors show inside) */}
      {showForm && (
        <Modal title="New user account" error={modalError} onClose={() => { setShowForm(false); setModalError(''); }}>
          <div className="space-y-3">
            <div className="text-xs text-gray-500">Signs in with username + password. Roles decide what the user sees — changeable later on this page.</div>
            <div>
              <label htmlFor="users-username" className="block text-xs text-gray-500 mb-1">Username *</label>
              <Input id="users-username" placeholder="e.g. aung.kyaw" value={form.username} onChange={(e) => setForm({ ...form, username: e.target.value })} />
            </div>
            <div>
              <label htmlFor="users-full-name" className="block text-xs text-gray-500 mb-1">Full name *</label>
              <Input id="users-full-name" placeholder="e.g. U Aung Kyaw" value={form.fullName} onChange={(e) => setForm({ ...form, fullName: e.target.value })} />
            </div>
            <div>
              <label htmlFor="users-email-new" className="block text-xs text-gray-500 mb-1">Email <span className="text-gray-400">(optional)</span></label>
              <Input id="users-email-new" type="email" placeholder="name@company.com" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} />
            </div>
            <div>
              <label htmlFor="users-password-min-10" className="block text-xs text-gray-500 mb-1">Password (min 10, letter + number) *</label>
              <Input id="users-password-min-10" type="password" placeholder="Min 10 characters" value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} />
              <PasswordStrength value={form.password} />
            </div>
            <div>
              <label className="block text-xs text-gray-500 mb-1">Roles *</label>
              <div className="flex flex-wrap gap-2">
                {ALL_ROLES.map((r) => {
                  const on = form.roles.includes(r);
                  return (
                    <button
                      key={r}
                      type="button"
                      className={`px-3 py-1.5 text-xs font-medium rounded-full border transition-colors ${
                        on ? 'bg-yellow-600 border-yellow-600 text-white' : 'bg-white border-gray-200 text-gray-600 hover:border-yellow-400'
                      }`}
                      onClick={() =>
                        setForm({
                          ...form,
                          roles: on ? form.roles.filter((x) => x !== r) : [...form.roles, r],
                        })
                      }
                    >
                      {roleLabel(r)}
                    </button>
                  );
                })}
              </div>
            </div>
            <label className="flex items-start gap-2 text-sm text-gray-700 border-t border-gray-100 pt-3">
              <input
                type="checkbox"
                checked={form.mustChangePassword}
                onChange={(e) => setForm({ ...form, mustChangePassword: e.target.checked })}
                className="w-4 h-4 mt-0.5 accent-yellow-600"
              />
              <span>
                Change password at next login
                <span className="block text-xs text-gray-500">The user must set their own password before they can use AMS.</span>
              </span>
            </label>
            <div className="flex justify-end gap-2 pt-2">
              <Button variant="ghost" onClick={() => setShowForm(false)}>Cancel</Button>
              <Button onClick={createUser} disabled={!form.username || !form.fullName || form.password.length < 10 || !/[A-Za-z]/.test(form.password) || !/[0-9]/.test(form.password) || form.roles.length === 0}>
                Create User
              </Button>
            </div>
          </div>
        </Modal>
      )}

      {/* filters — search covers username, name, email and role */}
      <Card className="p-4 mb-4">
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <Input
            placeholder="Search username / name / email…"
            aria-label="Search users"
            value={q}
            onChange={(e) => setQ(e.target.value)}
          />
          <Select value={roleFilter} aria-label="Filter users by role" onChange={(e) => setRoleFilter(e.target.value)}>
            <option value="">All roles</option>
            {ALL_ROLES.map((r) => <option key={r} value={r}>{roleLabel(r)}</option>)}
          </Select>
          <Select value={statusFilter} aria-label="Filter users by status" onChange={(e) => setStatusFilter(e.target.value)}>
            <option value="">All statuses</option>
            <option value="ACTIVE">ACTIVE</option>
            <option value="DISABLED">DISABLED</option>
          </Select>
        </div>
        {filtersOn && (
          <div className="mt-2 flex flex-wrap items-center gap-3 text-xs text-gray-500">
            <span>{total} user{total === 1 ? '' : 's'} match</span>
            <button
              type="button"
              className="text-yellow-700 hover:underline"
              onClick={() => { setQ(''); setRoleFilter(''); setStatusFilter(''); }}
            >
              Clear filters
            </button>
          </div>
        )}
      </Card>

      <Table
        head={['Username', 'Full Name', 'Roles', 'Status', 'Telegram', 'Last Login', 'Actions']}
        minWidth={1040}
      >
        {loading && rows.length === 0 && (
          <tr><td colSpan={7}><Empty label="Loading…" /></td></tr>
        )}
        {!loading && rows.length === 0 && (
          <tr><td colSpan={7}><Empty label={filtersOn ? 'No users match the filters' : 'No users yet'} /></td></tr>
        )}
        {rows.map((u) => (
          <tr key={u.id} className="hover:bg-gray-50 align-middle [&>td]:h-16">
            <td className="px-4 py-3 font-medium text-gray-800 whitespace-nowrap">
              {u.username}
              {u.username === me?.username && <span className="ml-1 text-xs text-gray-400">(you)</span>}
            </td>
            <td className="px-4 py-3 min-w-[160px]">
              {/* two lines at most: a three-line name made its row taller than the rest */}
              <div className="line-clamp-2" title={u.fullName}>{u.fullName}</div>
            </td>
            <td className="px-4 py-3 whitespace-nowrap">
              {/* two chips + "+N" keep the column narrow on small screens; the title lists all roles */}
              <div className="flex flex-nowrap items-center gap-1" title={sortedRoles(u.roles).map(roleLabel).join(', ')}>
                {sortedRoles(u.roles).slice(0, 2).map((r) => (
                  <Badge key={r} color={ROLE_COLORS[r] ?? 'gray'} title={r}>{roleLabel(r)}</Badge>
                ))}
                {u.roles.length > 2 && (
                  <Badge color="gray" title={sortedRoles(u.roles).map(roleLabel).join(', ')}>+{u.roles.length - 2}</Badge>
                )}
              </div>
            </td>
            <td className="px-4 py-3 text-center whitespace-nowrap">
              <div className="flex items-center justify-center gap-1.5">
                <Badge color={statusColor(u.status)}>{u.status}</Badge>
                {u.mustChangePassword && (
                  <Badge color="yellow" title="The owner must set a new password at the next sign-in">
                    <NavGlyph name="key" className="mr-1 inline-block h-3.5 w-3.5 align-[-2px]" />Must change
                  </Badge>
                )}
                {(u.lockedSeconds ?? 0) > 0 && (
                  <Badge color="red" title={`Too many failed logins — locked for ${Math.ceil((u.lockedSeconds ?? 0) / 60)} more minute(s)`}>
                    <NavGlyph name="lock" className="mr-1 inline-block h-3.5 w-3.5 align-[-2px]" />{Math.ceil((u.lockedSeconds ?? 0) / 60)}m
                  </Badge>
                )}
              </div>
            </td>
            <td className="px-4 py-3 whitespace-nowrap">
              {u.telegram?.linked ? (
                <span className="text-green-700" title="User receives AMS notifications in Telegram"><NavGlyph name="check" className="mr-1 inline-block h-4 w-4 align-[-2px]" />{u.telegram.username ? `@${u.telegram.username}` : 'Linked'}</span>
              ) : (
                <span className="text-gray-400">—</span>
              )}
            </td>
            <td className="px-4 py-3 text-gray-500 whitespace-nowrap">{u.lastLoginAt ? fmtDateTime(u.lastLoginAt) : '—'}</td>
            <td className="px-4 py-3 text-center">
              <div className="flex flex-nowrap items-center justify-center gap-1.5 whitespace-nowrap">
                <button className="text-xs px-2 py-1 rounded border border-gray-300 hover:bg-gray-50" onClick={() => openEdit(u)}>Edit</button>
                <button className="text-xs px-2 py-1 rounded border border-gray-300 hover:bg-gray-50" onClick={() => { setResetFor(u); setNewPassword(''); setForceChange(true); setModalError(''); }}>Password</button>
                {(u.lockedSeconds ?? 0) > 0 && (
                  <button
                    className="text-xs px-2 py-1 rounded border border-blue-300 text-blue-700 hover:bg-blue-50"
                    title={`Too many failed logins — unlock so they can sign in again immediately`}
                    onClick={() => doUnlock(u)}
                  >
                    <NavGlyph name="key" className="mr-1 inline-block h-4 w-4 align-[-2px]" />Unlock
                  </button>
                )}
                <button
                  className={`text-xs px-2 py-1 rounded border ${u.status === 'ACTIVE' ? 'border-yellow-300 text-yellow-700 hover:bg-yellow-50' : 'border-green-300 text-green-700 hover:bg-green-50'}`}
                  disabled={u.username === me?.username}
                  onClick={() => toggleStatus(u)}
                >
                  {u.status === 'ACTIVE' ? 'Disable' : 'Enable'}
                </button>
                {u.telegram?.linked && (
                  <button
                    className="text-xs px-2 py-1 rounded border border-orange-300 text-orange-700 hover:bg-orange-50"
                    title="Remove the user's Telegram link — they stop receiving notifications in Telegram"
                    onClick={() => setUnbindFor(u)}
                  >
                    Unbind
                  </button>
                )}
                <button
                  className="text-xs px-2 py-1 rounded border border-red-300 text-red-600 hover:bg-red-50 disabled:opacity-40"
                  disabled={u.username === me?.username}
                  onClick={() => { setConfirmDelete(u); setConfirmText(''); }}
                >
                  Delete
                </button>
              </div>
            </td>
          </tr>
        ))}
      </Table>

      {(total > 0 || filtersOn) && (
        <div className="flex flex-wrap items-center justify-between gap-2 mt-3">
          <span className="text-xs text-gray-400">
            Page {page} of {pageCount} — {total} user{total === 1 ? '' : 's'}
          </span>
          <div className="flex gap-2">
            <Button variant="ghost" disabled={page <= 1} onClick={() => setPage(page - 1)}>‹ Prev</Button>
            <Button variant="ghost" disabled={page >= pageCount} onClick={() => setPage(page + 1)}>Next ›</Button>
          </div>
        </div>
      )}

      {/* Edit modal */}
      {edit && (
        <Modal title={`Edit user — ${edit.username}`} error={modalError} onClose={() => { setEdit(null); setModalError(''); }}>
          <div className="space-y-3">
            <div>
              <label className="block text-xs text-gray-500 mb-1">
                Username <span className="text-gray-400">(login ID — cannot be changed)</span>
              </label>
              <Input value={edit.username} disabled title="Username is the login identity (links AD/LDAP, audit trail and sessions) — it cannot be renamed" />
            </div>
            <div>
              <label htmlFor="users-full-name-2" className="block text-xs text-gray-500 mb-1">Full name</label>
              <Input id="users-full-name-2" value={edit.fullName} onChange={(e) => setEdit({ ...edit, fullName: e.target.value })} />
            </div>
            <div>
              <label htmlFor="users-email" className="block text-xs text-gray-500 mb-1">Email</label>
              <Input id="users-email" type="email" value={edit.email ?? ''} onChange={(e) => setEdit({ ...edit, email: e.target.value })} />
            </div>
            <div>
              <label className="block text-xs text-gray-500 mb-1">Roles</label>
              <div className="flex flex-wrap gap-2">
                {ALL_ROLES.map((r) => (
                  <label key={r} className="inline-flex items-center gap-1.5 text-xs border rounded-full px-3 py-1.5 cursor-pointer" title={r}>
                    <input type="checkbox" checked={editRoles.includes(r)} onChange={() => roleToggled(r)} />
                    {roleLabel(r)}
                  </label>
                ))}
              </div>
            </div>
            <label className="flex items-start gap-2 text-sm text-gray-700 border-t border-gray-100 pt-3">
              <input
                type="checkbox"
                checked={!!edit.mustChangePassword}
                onChange={(e) => setEdit({ ...edit, mustChangePassword: e.target.checked })}
                className="w-4 h-4 mt-0.5 accent-yellow-600"
              />
              <span>
                Change password at next login
                <span className="block text-xs text-gray-500">Takes effect at their next sign-in; the current password stays valid until then.</span>
              </span>
            </label>
            <div className="flex justify-end gap-2 pt-2">
              <Button variant="ghost" onClick={() => setEdit(null)}>Cancel</Button>
              <Button onClick={saveEdit} disabled={!edit.fullName}>Save Changes</Button>
            </div>
          </div>
        </Modal>
      )}

      {/* Reset password modal */}
      {resetFor && (
        <Modal title={`Reset password — ${resetFor.username}`} error={modalError} onClose={() => { setResetFor(null); setModalError(''); }}>
          <div className="space-y-3">
            <div>
              <Input type="password" placeholder="New password (min 10, letter + number)" value={newPassword} onChange={(e) => setNewPassword(e.target.value)} />
              <PasswordStrength value={newPassword} />
            </div>
            <label className="flex items-start gap-2 text-sm text-gray-700">
              <input
                type="checkbox"
                checked={forceChange}
                onChange={(e) => setForceChange(e.target.checked)}
                className="w-4 h-4 mt-0.5 accent-yellow-600"
              />
              <span>
                Change password at next login
                <span className="block text-xs text-gray-500">Recommended — a password you typed is known to you too.</span>
              </span>
            </label>
            <div className="flex justify-end gap-2">
              <Button variant="ghost" onClick={() => setResetFor(null)}>Cancel</Button>
              <Button onClick={doReset} disabled={newPassword.length < 10 || !/[A-Za-z]/.test(newPassword) || !/[0-9]/.test(newPassword)}>Reset Password</Button>
            </div>
          </div>
        </Modal>
      )}

      {/* Delete confirm modal */}
      {confirmDelete && (
        <Modal title={`Delete user — ${confirmDelete.username}`} error={modalError} onClose={() => { setConfirmDelete(null); setModalError(''); }}>
          <div className="space-y-3 text-sm">
            <p className="text-gray-600">
              This permanently removes the account. Users with request/approval history cannot be deleted —
              use <strong>Disable</strong> instead to preserve the audit trail.
            </p>
            <Input placeholder={`Type username "${confirmDelete.username}" to confirm`} value={confirmText} onChange={(e) => setConfirmText(e.target.value)} />
            <div className="flex justify-end gap-2">
              <Button variant="ghost" onClick={() => setConfirmDelete(null)}>Cancel</Button>
              <Button variant="danger" disabled={confirmText !== confirmDelete.username} onClick={doDelete}>
                Delete Permanently
              </Button>
            </div>
          </div>
        </Modal>
      )}

      {unbindFor && (
        <ConfirmDialog
          title={`Unbind Telegram for ${unbindFor.username}?`}
          description="They will stop receiving notifications in Telegram (in-app notifications continue). They can re-link later from Profile."
          confirmLabel="Unbind"
          variant="danger"
          onConfirm={async () => {
            await api(`/users/${unbindFor.id}/telegram`, { method: 'DELETE' });
            setUnbindFor(null);
            toast('Telegram unlinked');
            load();
          }}
          onClose={() => setUnbindFor(null)}
        />
      )}
    </div>
  );
}
