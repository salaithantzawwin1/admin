import { useCallback, useEffect, useMemo, useState } from 'react';
import { api, fetchAll, hasPermission } from '../api';
import { Badge, Button, Card, Empty, Input, PageHeader, RowMenu, SearchPicker, Select, Table, statusColor } from '../components/ui';
import { Modal } from '../components/Modal';
import { PasswordStrength, passwordHint } from '../components/PasswordStrength';
import { toast } from '../components/Toast';
import { NavGlyph } from '../components/NavIcons';
import { RoleChips, roleLabel } from '../components/Roles';
import { fmtDate, fmtTime } from '../util/yangonTime';
import { useLatestRequest } from '../util/latestRequest';

interface DepartmentLite {
  id: string;
  name: string;
  isActive: boolean;
}

interface EmployeeRow {
  id: string;
  employeeNo: string;
  fullName: string;
  email?: string;
  phone?: string;
  position?: string;
  status: string;
  hiredAt?: string;
  department?: DepartmentLite | null;
  branch?: { id: string; name: string } | null;
  user?: { username: string; roles?: string[]; mustChangePassword?: boolean } | null;
  roles?: string[];
}

interface BranchLite {
  id: string;
  name: string;
  isActive: boolean;
}

interface IssuedItem {
  id: string;
  at: string;
  itemCode: string;
  itemName: string;
  quantity: number;
  unit: string;
  reference: string | null;
  requestTitle: string | null;
  issuedBy: string;
}

const ROLES = ['SYSTEM_ADMIN', 'ADMINISTRATION', 'DEPARTMENT_HEAD', 'BRANCH_HEAD', 'PURCHASING', 'FINANCE', 'MANAGEMENT', 'MAINTENANCE_COORDINATOR', 'EMPLOYEE'];

/** One page of the directory — a view size, not a ceiling on the head-count. */
const PAGE_SIZE = 25;

const EMPTY: {
  employeeNo: string; fullName: string; position: string; phone: string;
  email: string; hiredAt: string; departmentId: string; branchId: string;
  createLogin: boolean; username: string; password: string; roles: string[]; authSource: 'LOCAL' | 'AD';
  mustChangePassword: boolean;
} = {
  // blank = the server assigns the next EMP-#### (the dialog pre-fills it)
  employeeNo: '', fullName: '', position: '', phone: '', email: '', hiredAt: '', departmentId: '', branchId: '',
  createLogin: false, username: '', password: '', roles: ['EMPLOYEE'], authSource: 'LOCAL',
  mustChangePassword: true,
};

export default function Employees() {
  const [rows, setRows] = useState<EmployeeRow[]>([]);
  const [depts, setDepts] = useState<DepartmentLite[]>([]);
  const [branches, setBranches] = useState<BranchLite[]>([]);
  const [showForm, setShowForm] = useState(false); // "New employee" dialog
  const [formError, setFormError] = useState(''); // create-dialog error (modalError is shared by edit/delete dialogs)
  const [form, setForm] = useState({ ...EMPTY });
  const [edit, setEdit] = useState<EmployeeRow | null>(null);
  const [editRoles, setEditRoles] = useState<string[]>([]);
  // Link-User CRUD: 'none' (no account) | 'link' (attach an existing user) | 'create' (new account)
  const [linkMode, setLinkMode] = useState<'none' | 'link' | 'create'>('none');
  const [linkUserId, setLinkUserId] = useState('');
  const [allUsers, setAllUsers] = useState<{ id: string; username: string; fullName: string }[]>([]);
  const [newLogin, setNewLogin] = useState({ username: '', password: '', roles: ['EMPLOYEE'] as string[], authSource: 'LOCAL' as 'LOCAL' | 'AD' });
  const [confirmDelete, setConfirmDelete] = useState<EmployeeRow | null>(null);
  // Issued-items history (what the store issued to this employee)
  const [issuedFor, setIssuedFor] = useState<EmployeeRow | null>(null);
  const [issuedRows, setIssuedRows] = useState<IssuedItem[] | null>(null);
  // employees.manage (or org.manage) gates CRUD — read-only users see the directory only
  const canManage = hasPermission('employees.manage') || hasPermission('org.manage');
  const [confirmText, setConfirmText] = useState('');
  const [error, setError] = useState('');
  const [modalError, setModalError] = useState(''); // submit errors show inside the dialog, not on the page
  // Directory filters run ON THE SERVER: the API returns one page (25 rows), so a
  // filter has to narrow the WHOLE directory — filtering just the loaded page
  // made every record past the page size unreachable.
  const [q, setQ] = useState('');
  const [debouncedQ, setDebouncedQ] = useState('');
  const [deptFilter, setDeptFilter] = useState('');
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
  useEffect(() => { setPage(1); }, [debouncedQ, deptFilter, statusFilter]);

  // pickers load once — a page change must not refetch them
  const loadMaster = useCallback(() => {
    // every department, active or not: its employees are still in the directory
    api<DepartmentLite[]>('/org/departments')
      .then((r) => setDepts(r))
      .catch(() => undefined);
    api<BranchLite[]>('/org/branches')
      .then((r) => setBranches(r.filter((b) => b.isActive)))
      .catch(() => undefined);
  }, []);

  const loadLatest = useLatestRequest();
  const detailLatest = useLatestRequest();
  const rolesLatest = useLatestRequest();
  const issuedLatest = useLatestRequest();
  const load = useCallback(() => {
    setLoading(true);
    const still = loadLatest.begin();
    const params = new URLSearchParams({ page: String(page), pageSize: String(PAGE_SIZE) });
    if (debouncedQ) params.set('q', debouncedQ);
    if (deptFilter) params.set('departmentId', deptFilter);
    if (statusFilter) params.set('status', statusFilter);
    api<{ items: EmployeeRow[]; total: number }>(`/org/employees?${params}`)
      .then((r) => { if (!still()) return; setRows(r.items); setTotal(r.total); })
      .catch((e) => { if (still()) setError(e.message); })
      .finally(() => setLoading(false));
  }, [page, debouncedQ, deptFilter, statusFilter, loadLatest]);

  useEffect(load, [load]);
  useEffect(loadMaster, [loadMaster]);

  // a page past the end (delete/filter race) snaps back to the last real one
  const pageCount = Math.max(1, Math.ceil(total / PAGE_SIZE));
  useEffect(() => { if (page > pageCount) setPage(pageCount); }, [page, pageCount]);

  const deptOptions = useMemo(
    () => depts
      .map((d) => [d.id, d.name] as [string, string])
      .sort((a, b) => a[1].localeCompare(b[1])),
    [depts],
  );

  const filtersOn = !!(q.trim() || deptFilter || statusFilter);

  /**
   * Accounts with no employee yet — candidates for "Link existing user".
   * Every page of them: the picker used to stop at the first 100 accounts, so
   * later ones could never be linked from here.
   */
  const loadLinkableUsers = async () => {
    try {
      setAllUsers(await fetchAll<{ id: string; username: string; fullName: string }>('/users', { unlinked: '1' }));
    } catch {
      setAllUsers([]);
    }
  };

  const create = async () => {
    setFormError('');
    try {
      const created = await api<{ employeeNo: string }>('/org/employees', {
        method: 'POST',
        body: {
          // blank lets the server assign the next number (EMP-0016 after EMP-0015)
          employeeNo: form.employeeNo.trim() || undefined,
          fullName: form.fullName,
          position: form.position || undefined,
          phone: form.phone || undefined,
          email: form.email || undefined,
          departmentId: form.departmentId || undefined,
          branchId: form.branchId || undefined,
          ...(form.createLogin
            ? {
                username: form.username.trim(),
                password: form.password || undefined,
                roles: form.roles,
                authSource: form.authSource,
                mustChangePassword: form.mustChangePassword,
              }
            : {}),
        },
      });
      setShowForm(false);
      setForm({ ...EMPTY });
      toast(`Employee ${created.employeeNo} created`);
      load();
    } catch (e) {
      setFormError(e instanceof Error ? e.message : 'Failed');
    }
  };

  const unlinkUser = async () => {
    if (!edit?.user) return;
    setModalError('');
    try {
      await api(`/org/employees/${edit.id}/login`, { method: 'DELETE' });
      toast(`Unlinked — ${edit.user.username} remains on the Users page`);
      setEdit({ ...edit, user: null, roles: [] });
      setEditRoles([]);
      setLinkMode('none');
      load();
    } catch (e) {
      setModalError(e instanceof Error ? e.message : 'Failed');
    }
  };

  const saveEdit = async () => {
    if (!edit) return;
    setModalError('');
    try {
      await api(`/org/employees/${edit.id}`, {
        method: 'PATCH',
        body: {
          fullName: edit.fullName,
          position: edit.position || undefined,
          phone: edit.phone || undefined,
          email: edit.email || undefined,
          departmentId: edit.department?.id,
          // the linked account's "Change password at next login" toggle
          ...(edit.user ? { mustChangePassword: !!edit.user.mustChangePassword } : {}),
        },
      });
      if (edit.user) {
        await api(`/org/employees/${edit.id}/roles`, { method: 'PATCH', body: { roles: editRoles } });
      } else if (linkMode === 'link' && linkUserId) {
        // attach an EXISTING user account to this employee
        await api(`/org/employees/${edit.id}/login`, {
          method: 'POST',
          body: { userId: linkUserId },
        });
      } else if (linkMode === 'create' && newLogin.username && (newLogin.password || newLogin.authSource === 'AD')) {
        await api(`/org/employees/${edit.id}/login`, {
          method: 'POST',
          body: { username: newLogin.username, password: newLogin.password || undefined, roles: newLogin.roles, authSource: newLogin.authSource },
        });
      }
      setEdit(null);
      setLinkMode('none');
      setLinkUserId('');
      setNewLogin({ username: '', password: '', roles: ['EMPLOYEE'], authSource: 'LOCAL' });
      toast('Employee updated');
      load();
    } catch (e) {
      setModalError(e instanceof Error ? e.message : 'Failed');
    }
  };

  const toggle = async (e0: EmployeeRow) => {
    const next = e0.status === 'ACTIVE' ? 'INACTIVE' : 'ACTIVE';
    setError('');
    try {
      await api(`/org/employees/${e0.id}`, { method: 'PATCH', body: { status: next } });
      load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed');
    }
  };

  const doDelete = async () => {
    if (!confirmDelete) return;
    setModalError('');
    try {
      await api(`/org/employees/${confirmDelete.id}`, { method: 'DELETE' });
      setConfirmDelete(null);
      setConfirmText('');
      toast('Employee deleted');
      load();
    } catch (e) {
      setModalError(e instanceof Error ? e.message : 'Delete failed — the employee likely has history in the system.');
    }
  };

  // duplicate-username errors from the server attach to the username field;
  // anything else stays on the dialog banner
  const usernameError = formError === 'Username already exists' ? formError : undefined;
  const editUsernameError = modalError === 'Username already exists' ? modalError : undefined;

  // The footer says WHY Create/Save is grey instead of leaving the admin to
  // guess: the same checks that gate the button, password rule included.
  const createIssue = (() => {
    if (form.employeeNo.trim() && form.employeeNo.trim().length < 4) return 'Employee No needs at least 4 characters (or leave it blank to auto-assign)';
    if (form.fullName.length < 2) return 'Full name is required';
    if (!form.createLogin) return null;
    if (form.username.length < 3) return 'Username needs at least 3 characters';
    if (form.roles.length === 0) return 'Pick at least one role';
    if (form.authSource === 'LOCAL') return passwordHint(form.password);
    return null;
  })();
  const editIssue = (() => {
    if (!edit) return null;
    if (edit.fullName.length < 2) return 'Full name is required';
    if (linkMode === 'link') return linkUserId ? null : 'Choose the user account to link';
    if (linkMode !== 'create') return null;
    if (newLogin.username.length < 3) return 'Username needs at least 3 characters';
    if (newLogin.roles.length === 0) return 'Pick at least one role';
    if (newLogin.authSource === 'LOCAL') return passwordHint(newLogin.password);
    return null;
  })();

  /** Open the dialog already showing the number it would get — nothing to type. */
  const openCreate = () => {
    setForm({ ...EMPTY });
    setFormError('');
    setShowForm(true);
    const stillNo = detailLatest.begin();
    api<{ employeeNo: string }>('/org/employees/next-number')
      .then((r) => { if (stillNo()) setForm((f) => (f.employeeNo ? f : { ...f, employeeNo: r.employeeNo })); })
      .catch(() => undefined);
  };

  return (
    <div>
      <PageHeader
        title="Employees"
        subtitle="Employee master data — departments route requests to the right approvers"
        actions={
          canManage ? <Button onClick={openCreate}>+ New Employee</Button> : undefined
        }
      />

      {error && <div className="mb-4 text-sm text-red-600 bg-red-50 rounded-lg px-3 py-2">{error}</div>}

      {/* New employee — dialog (errors show inside) */}
      {showForm && (
        <Modal
          title="New employee"
          error={formError && !usernameError ? formError : null}
          wide
          onClose={() => { setShowForm(false); setFormError(''); }}
          footer={
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
              {createIssue && <div className="text-xs text-amber-700 sm:mr-auto" role="status">{createIssue}</div>}
              <div className="flex justify-end gap-2">
                <Button variant="ghost" onClick={() => setShowForm(false)}>Cancel</Button>
                <Button onClick={create} disabled={!!createIssue} title={createIssue ?? undefined}>
                  Create Employee
                </Button>
              </div>
            </div>
          }
        >
          <div className="space-y-3">
            <div className="text-xs text-gray-500">Employee master data — the department decides where their requests route for approval. A login account is optional and can be added later via Edit.</div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label htmlFor="employees-employee-no" className="block text-xs text-gray-500 mb-1">
                  Employee No <span className="text-gray-400">(auto)</span>
                </label>
                <Input
                  id="employees-employee-no"
                  placeholder="Auto"
                  value={form.employeeNo}
                  onChange={(e) => setForm({ ...form, employeeNo: e.target.value.toUpperCase() })}
                  title="Assigned automatically — type a number only to override it"
                />
                <div className="mt-1 text-[11px] text-gray-400">Next free number — assigned on save if left blank.</div>
              </div>
              <div>
                <label htmlFor="employees-full-name" className="block text-xs text-gray-500 mb-1">Full name *</label>
                <Input id="employees-full-name" placeholder="e.g. U Aung Kyaw" value={form.fullName} onChange={(e) => setForm({ ...form, fullName: e.target.value })} />
              </div>
              <div>
                <label htmlFor="employees-position" className="block text-xs text-gray-500 mb-1">Position</label>
                <Input id="employees-position" placeholder="e.g. Staff Officer" value={form.position} onChange={(e) => setForm({ ...form, position: e.target.value })} />
              </div>
              <div>
                <label htmlFor="employees-department" className="block text-xs text-gray-500 mb-1">Department</label>
                <Select id="employees-department" value={form.departmentId} onChange={(e) => setForm({ ...form, departmentId: e.target.value })}>
                  <option value="">— Department —</option>
                  {depts.filter((d) => d.isActive).map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
                </Select>
              </div>
              <div>
                <label htmlFor="employees-branch" className="block text-xs text-gray-500 mb-1">Branch</label>
                <Select id="employees-branch" value={form.branchId} onChange={(e) => setForm({ ...form, branchId: e.target.value })}>
                  <option value="">— Branch —</option>
                  {branches.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
                </Select>
              </div>
              <div>
                <label htmlFor="employees-phone" className="block text-xs text-gray-500 mb-1">Phone</label>
                <Input id="employees-phone" placeholder="09-xxx" value={form.phone} onChange={(e) => setForm({ ...form, phone: e.target.value })} />
              </div>
              <div className="sm:col-span-2">
                <label htmlFor="employees-email" className="block text-xs text-gray-500 mb-1">Email</label>
                <Input id="employees-email" type="email" placeholder="name@company.com" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} />
              </div>
            </div>

            {/* Login account (optional, same step) */}
            <div className="border-t border-gray-100 pt-3">
              <label className="flex cursor-pointer items-start justify-between gap-3 rounded-lg border border-gray-200 px-3 py-2.5 transition-colors hover:bg-gray-50">
                <span>
                  <span className="block text-sm font-medium text-gray-800">Create login account</span>
                  <span className="block text-xs text-gray-500">Optional — gives this person a sign-in to AMS. You can also add one later with Edit.</span>
                </span>
                <input
                  type="checkbox"
                  checked={form.createLogin}
                  onChange={(e) => setForm({ ...form, createLogin: e.target.checked })}
                  className="mt-1 h-4 w-4 shrink-0 accent-yellow-600"
                />
              </label>
              {form.createLogin && (
                <div className="mt-3 space-y-3 rounded-lg border border-gray-200 bg-gray-50/60 p-3">
                  <div>
                    <div className="mb-1.5 text-xs text-gray-500">Sign-in type</div>
                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                      {(['LOCAL', 'AD'] as const).map((src) => {
                        const on = form.authSource === src;
                        return (
                          <button
                            key={src}
                            type="button"
                            aria-pressed={on}
                            onClick={() => setForm({ ...form, authSource: src })}
                            className={`rounded-lg border px-3 py-2 text-left transition-colors ${
                              on ? 'border-gold bg-white' : 'border-gray-200 bg-white hover:border-gray-300'
                            }`}
                          >
                            <span className="flex items-center gap-2 text-sm font-medium text-gray-800">
                              <span
                                aria-hidden="true"
                                className={`inline-block h-3.5 w-3.5 shrink-0 rounded-full ${on ? 'border-[5px] border-yellow-600' : 'border border-gray-300'}`}
                              />
                              {src === 'LOCAL' ? 'Local account' : 'Windows AD account'}
                            </span>
                            <span className="mt-0.5 block pl-[22px] text-xs text-gray-500">
                              {src === 'LOCAL' ? 'Password is stored in AMS' : 'Password is checked by the Windows directory'}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label htmlFor="employees-username-form-authsource-ad-same" className="block text-xs text-gray-500 mb-1">Username {form.authSource === 'AD' ? '(same as Windows login)' : '*'}</label>
                      <Input id="employees-username-form-authsource-ad-same" placeholder="e.g. aung.kyaw" invalid={!!formError} error={usernameError} value={form.username} onChange={(e) => setForm({ ...form, username: e.target.value })} />
                    </div>
                    {form.authSource === 'LOCAL' ? (
                      <div>
                        <label htmlFor="employees-password-new" className="block text-xs text-gray-500 mb-1">Password *</label>
                        <Input
                          id="employees-password-new"
                          type="password"
                          placeholder="Min 10 characters"
                          invalid={!!formError && !usernameError}
                          value={form.password}
                          onChange={(e) => setForm({ ...form, password: e.target.value })}
                        />
                        <PasswordStrength value={form.password} />
                      </div>
                    ) : (
                      <div className="flex items-end">
                        <div className="w-full rounded-lg border border-dashed border-gray-300 bg-white px-3 py-2 text-xs text-gray-500">
                          No password here — the person signs in with their Windows password.
                        </div>
                      </div>
                    )}
                  </div>
                  <div>
                    <div className="mb-1 flex items-baseline justify-between gap-2">
                      <span className="text-xs text-gray-500">Roles *</span>
                      <span className="text-[11px] text-gray-400">
                        {form.roles.length === 0 ? 'Pick at least one' : `${form.roles.length} picked`}
                      </span>
                    </div>
                    <div className="flex flex-wrap gap-2">
                      {ROLES.map((r) => {
                        const on = form.roles.includes(r);
                        return (
                          <button
                            key={r}
                            type="button"
                            aria-pressed={on}
                            className={`px-3 py-1.5 text-xs font-medium rounded-full border transition-colors ${
                              on ? 'bg-yellow-600 border-yellow-600 text-white' : 'bg-white border-gray-200 text-gray-600 hover:border-yellow-400'
                            }`}
                            onClick={() =>
                              setForm({ ...form, roles: on ? form.roles.filter((x) => x !== r) : [...form.roles, r] })
                            }
                          >
                            {on && <span aria-hidden="true" className="mr-1">✓</span>}
                            {roleLabel(r)}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                  {form.authSource === 'LOCAL' && (
                    <label className="flex items-start gap-2 text-sm text-gray-700">
                      <input
                        type="checkbox"
                        checked={form.mustChangePassword}
                        onChange={(e) => setForm({ ...form, mustChangePassword: e.target.checked })}
                        className="w-4 h-4 mt-0.5 accent-yellow-600"
                      />
                      <span>
                        Change password at next login
                        <span className="block text-xs text-gray-500">The account must set its own password before it can use AMS.</span>
                      </span>
                    </label>
                  )}
                  {form.authSource === 'AD' && (
                    <div className="text-xs text-gray-500">Name, department, branch and position above are stored now — the account works as soon as the person signs in with their Windows credentials.</div>
                  )}
                </div>
              )}
            </div>

          </div>
        </Modal>
      )}

      {/* filters — search covers number, name, role, contact, login and department */}
      <Card className="p-4 mb-4">
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <Input
            placeholder="Search no / name / position / phone / username…"
            aria-label="Search employees"
            value={q}
            onChange={(e) => setQ(e.target.value)}
          />
          <Select value={deptFilter} aria-label="Filter employees by department" onChange={(e) => setDeptFilter(e.target.value)}>
            <option value="">All departments</option>
            {deptOptions.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
          </Select>
          <Select value={statusFilter} aria-label="Filter employees by status" onChange={(e) => setStatusFilter(e.target.value)}>
            <option value="">All statuses</option>
            <option value="ACTIVE">ACTIVE</option>
            <option value="INACTIVE">INACTIVE</option>
          </Select>
        </div>
        {filtersOn && (
          <div className="mt-2 flex flex-wrap items-center gap-3 text-xs text-gray-500">
            <span>{total} employee{total === 1 ? '' : 's'} match</span>
            <button
              type="button"
              className="text-yellow-700 hover:underline"
              onClick={() => { setQ(''); setDeptFilter(''); setStatusFilter(''); }}
            >
              Clear filters
            </button>
          </div>
        )}
      </Card>

      <Table
        head={['No', 'Name', 'Department', 'Position', 'Linked User', 'Roles', 'Status', 'Actions']}
        minWidth={900}
      >
        {loading && rows.length === 0 && <tr><td colSpan={8}><Empty label="Loading…" /></td></tr>}
        {!loading && rows.length === 0 && (
          <tr><td colSpan={8}><Empty label={filtersOn ? 'No employees match the filters' : 'No employees yet'} /></td></tr>
        )}
        {rows.map((e0) => (
          <tr key={e0.id} className={`bg-white hover:bg-gray-50 align-middle [&>td]:h-16 ${e0.status !== 'ACTIVE' ? 'opacity-60' : ''}`}>
            <td className="px-4 py-3 font-mono text-xs text-gray-600 whitespace-nowrap">{e0.employeeNo}</td>
            <td className="px-4 py-3 font-medium text-gray-800 min-w-[160px]">
              <div className="line-clamp-2" title={e0.fullName}>{e0.fullName}</div>
            </td>
            <td className="px-4 py-3"><div className="line-clamp-2" title={e0.department?.name}>{e0.department?.name ?? '—'}</div></td>
            <td className="px-4 py-3"><div className="line-clamp-2" title={e0.position}>{e0.position || '—'}</div></td>
            <td className="px-4 py-3 text-gray-500 whitespace-nowrap">
              {e0.user ? (
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="font-mono text-xs whitespace-nowrap">{e0.user.username}</span>
                  {e0.user.mustChangePassword && (
                    <Badge color="yellow" title="The owner must set a new password at the next sign-in">
                      <NavGlyph name="key" className="mr-1 inline-block h-3.5 w-3.5 align-[-2px]" />Must change
                    </Badge>
                  )}
                </div>
              ) : '—'}
            </td>
            <td className="px-4 py-3 whitespace-nowrap">
              <RoleChips roles={e0.roles ?? []} />
            </td>
            <td className="px-4 py-3 text-center"><Badge color={statusColor(e0.status)}>{e0.status}</Badge></td>
            <td className="px-4 py-3 text-center sticky right-0 bg-inherit border-l border-gray-100">
              {canManage && (
                <RowMenu
                  label={`Actions for ${e0.fullName}`}
                  items={[
                    {
                      label: 'Edit employee',
                      onClick: () => {
                        setEdit({ ...e0 });
                        setEditRoles(e0.roles ?? []);
                        setLinkMode('none');
                        setLinkUserId('');
                        setNewLogin({ username: '', password: '', roles: ['EMPLOYEE'], authSource: 'LOCAL' });
                        if (e0.user) {
                          const stillRoles = rolesLatest.begin();
                          api<{ roles: string[]; mustChangePassword?: boolean }>(`/org/employees/${e0.id}/roles`)
                            .then((r) => {
                              if (!stillRoles()) return;
                              setEditRoles(r.roles);
                              const flag = !!r.mustChangePassword;
                              setEdit((prev) => (prev?.user ? { ...prev, user: { ...prev.user, mustChangePassword: flag } } : prev));
                            })
                            .catch(() => undefined);
                        } else {
                          loadLinkableUsers();
                        }
                      },
                    },
                    { label: e0.status === 'ACTIVE' ? 'Deactivate employee' : 'Activate employee', onClick: () => toggle(e0) },
                    {
                      label: 'Issued supplies',
                      title: 'Supplies issued to this employee',
                      onClick: () => {
                        setIssuedFor(e0);
                        setIssuedRows(null);
                        const stillIssued = issuedLatest.begin();
                        api<IssuedItem[]>(`/inventory/employees/${e0.id}/issued-items`)
                          .then((rows) => { if (stillIssued()) setIssuedRows(rows); })
                          .catch(() => { if (stillIssued()) setIssuedRows([]); });
                      },
                    },
                    { label: 'Delete employee', danger: true, onClick: () => { setConfirmDelete(e0); setConfirmText(''); } },
                  ]}
                />
              )}
            </td>
          </tr>
        ))}
      </Table>

      {(total > 0 || filtersOn) && (
        <div className="flex flex-wrap items-center justify-between gap-2 mt-3">
          <span className="text-xs text-gray-400">
            Page {page} of {pageCount} — {total} employee{total === 1 ? '' : 's'}
          </span>
          <div className="flex gap-2">
            <Button variant="ghost" disabled={page <= 1} onClick={() => setPage(page - 1)}>‹ Prev</Button>
            <Button variant="ghost" disabled={page >= pageCount} onClick={() => setPage(page + 1)}>Next ›</Button>
          </div>
        </div>
      )}

      {/* Edit modal */}
      {edit && (
        <Modal
          title={`Edit employee — ${edit.employeeNo}`}
          error={modalError && !editUsernameError ? modalError : null}
          wide
          onClose={() => { setEdit(null); setModalError(''); }}
          footer={
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
              {editIssue && <div className="text-xs text-amber-700 sm:mr-auto" role="status">{editIssue}</div>}
              <div className="flex justify-end gap-2">
                <Button variant="ghost" onClick={() => setEdit(null)}>Cancel</Button>
                <Button onClick={saveEdit} disabled={!!editIssue} title={editIssue ?? undefined}>
                  Save Changes
                </Button>
              </div>
            </div>
          }
        >
          <div className="space-y-3">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label htmlFor="employees-employee-no-immutable" className="block text-xs text-gray-500 mb-1">Employee No (immutable)</label>
                <Input id="employees-employee-no-immutable" value={edit.employeeNo} disabled />
              </div>
              <div>
                <label htmlFor="employees-full-name-2" className="block text-xs text-gray-500 mb-1">Full name</label>
                <Input id="employees-full-name-2" value={edit.fullName} onChange={(e) => setEdit({ ...edit, fullName: e.target.value })} />
              </div>
              <div>
                <label htmlFor="employees-position-2" className="block text-xs text-gray-500 mb-1">Position</label>
                <Input id="employees-position-2" value={edit.position ?? ''} onChange={(e) => setEdit({ ...edit, position: e.target.value })} />
              </div>
              <div>
                <label htmlFor="employees-phone-2" className="block text-xs text-gray-500 mb-1">Phone</label>
                <Input id="employees-phone-2" value={edit.phone ?? ''} onChange={(e) => setEdit({ ...edit, phone: e.target.value })} />
              </div>
              <div>
                <label htmlFor="employees-email-2" className="block text-xs text-gray-500 mb-1">Email</label>
                <Input id="employees-email-2" type="email" value={edit.email ?? ''} onChange={(e) => setEdit({ ...edit, email: e.target.value })} />
              </div>
              <div>
                <label htmlFor="employees-department-2" className="block text-xs text-gray-500 mb-1">Department</label>
                <Select
                  id="employees-department-2"
                  value={edit.department?.id ?? ''}
                  onChange={(e) => setEdit({ ...edit, department: depts.find((d) => d.id === e.target.value) ?? null })}
                >
                  <option value="">— None —</option>
                  {depts.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
                </Select>
              </div>
            </div>
            {edit.user ? (
              <div className="border border-gray-200 rounded-lg p-3">
                <div className="flex items-center justify-between gap-2 mb-2">
                  <div className="text-sm text-gray-700">
                    Linked user: <span className="font-mono font-medium">{edit.user.username}</span>
                  </div>
                  <button
                    type="button"
                    className="text-xs px-2 py-1 rounded border border-orange-300 text-orange-700 hover:bg-orange-50"
                    title="Remove the link — the account itself stays on the Users page (history is kept)"
                    onClick={unlinkUser}
                  >
                    Unlink user
                  </button>
                </div>
                <div className="block text-xs text-gray-500 mb-1">Roles</div>
                {/* toggle chips — a Ctrl+click multi-select hid the chosen roles and was hard to use */}
                <div className="flex flex-wrap gap-2">
                  {ROLES.map((r) => {
                    const on = editRoles.includes(r);
                    return (
                      <button
                        key={r}
                        type="button"
                        aria-pressed={on}
                        title={r}
                        className={`px-3 py-1.5 text-xs font-medium rounded-full border transition-colors ${
                          on ? 'bg-yellow-600 border-yellow-600 text-white' : 'bg-white border-gray-200 text-gray-600 hover:border-yellow-400'
                        }`}
                        onClick={() => setEditRoles(on ? editRoles.filter((x) => x !== r) : [...editRoles, r])}
                      >
                        {roleLabel(r)}
                      </button>
                    );
                  })}
                </div>
                <label className="flex items-start gap-2 text-sm text-gray-700 mt-3">
                  <input
                    type="checkbox"
                    checked={!!edit.user.mustChangePassword}
                    onChange={(e) => setEdit({ ...edit, user: { ...edit.user!, mustChangePassword: e.target.checked } })}
                    className="w-4 h-4 mt-0.5 accent-yellow-600"
                  />
                  <span>
                    Change password at next login
                    <span className="block text-xs text-gray-500">Takes effect at their next sign-in; the current password stays valid until then.</span>
                  </span>
                </label>
              </div>
            ) : (
              <div className="border border-dashed border-gray-300 rounded-lg p-3">
                <div className="text-xs text-gray-500 mb-2">This employee has no login account.</div>
                <div className="flex flex-wrap gap-2 mb-3">
                  <button
                    type="button"
                    className={`text-xs px-3 py-1.5 rounded-lg border ${linkMode === 'link' ? 'border-gold bg-yellow-50 text-yellow-800' : 'border-gray-300 text-gray-600 hover:bg-gray-50'}`}
                    onClick={() => { setLinkMode('link'); loadLinkableUsers(); }}
                  >
                    Link an existing user
                  </button>
                  <button
                    type="button"
                    className={`text-xs px-3 py-1.5 rounded-lg border ${linkMode === 'create' ? 'border-gold bg-yellow-50 text-yellow-800' : 'border-gray-300 text-gray-600 hover:bg-gray-50'}`}
                    onClick={() => setLinkMode('create')}
                  >
                    Create a new account
                  </button>
                </div>
                {linkMode === 'link' && (
                  <div>
                    <label htmlFor="employees-user-account-to-link" className="block text-xs text-gray-500 mb-1">User account to link</label>
                    <SearchPicker
                      id="employees-user-account-to-link"
                      items={allUsers}
                      value={linkUserId}
                      onChange={setLinkUserId}
                      keyOf={(u) => u.id}
                      label={(u) => u.fullName}
                      sublabel={(u) => u.username}
                      placeholder="Type a username or name…"
                      notFound="No account matches."
                      error={!!modalError && linkMode === 'link' ? modalError : undefined}
                    />
                    <div className="text-xs text-gray-400 mt-1">Accounts already linked to another employee are not shown here; linking keeps the account's existing roles.</div>
                  </div>
                )}
                {linkMode === 'create' && (
                  <div className="space-y-3">
                    <div className="flex flex-wrap items-center gap-4">
                      <label className="flex items-center gap-1.5 text-sm text-gray-700">
                        <input type="radio" checked={newLogin.authSource === 'LOCAL'} onChange={() => setNewLogin({ ...newLogin, authSource: 'LOCAL' })} className="accent-yellow-600" />
                        Local account
                      </label>
                      <label className="flex items-center gap-1.5 text-sm text-gray-700">
                        <input type="radio" checked={newLogin.authSource === 'AD'} onChange={() => setNewLogin({ ...newLogin, authSource: 'AD' })} className="accent-yellow-600" />
                        Windows AD account
                      </label>
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <div>
                        <label htmlFor="employees-new-username" className="block text-xs text-gray-500 mb-1">
                          Username {newLogin.authSource === 'AD' ? '(same as Windows login)' : '*'}
                        </label>
                        <Input
                          id="employees-new-username"
                          placeholder="e.g. aung.kyaw"
                          invalid={!!modalError && linkMode === 'create'}
                          error={editUsernameError}
                          value={newLogin.username}
                          onChange={(e) => setNewLogin({ ...newLogin, username: e.target.value })}
                        />
                      </div>
                      <div>
                        {newLogin.authSource === 'LOCAL' ? (
                          <>
                            <label htmlFor="employees-new-password" className="block text-xs text-gray-500 mb-1">Password (min 10, letter + number) *</label>
                            <Input
                              id="employees-new-password"
                              type="password"
                              placeholder="Min 10 characters"
                              invalid={!!modalError && linkMode === 'create' && !editUsernameError}
                              value={newLogin.password}
                              onChange={(e) => setNewLogin({ ...newLogin, password: e.target.value })}
                            />
                            <PasswordStrength value={newLogin.password} />
                          </>
                        ) : (
                          <div className="text-xs text-gray-500 h-10 flex items-center">No password here — AD verifies the Windows password at sign-in.</div>
                        )}
                      </div>
                    </div>
                    <div>
                      <div className="block text-xs text-gray-500 mb-1">Roles</div>
                      <div className="flex flex-wrap gap-2">
                        {ROLES.map((r) => {
                          const on = newLogin.roles.includes(r);
                          return (
                            <button
                              key={r}
                              type="button"
                              aria-pressed={on}
                              title={r}
                              className={`px-3 py-1.5 text-xs font-medium rounded-full border transition-colors ${
                                on ? 'bg-yellow-600 border-yellow-600 text-white' : 'bg-white border-gray-200 text-gray-600 hover:border-yellow-400'
                              }`}
                              onClick={() => setNewLogin({ ...newLogin, roles: on ? newLogin.roles.filter((x) => x !== r) : [...newLogin.roles, r] })}
                            >
                              {roleLabel(r)}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        </Modal>
      )}

      {/* Issued-items history modal */}
      {issuedFor && (
        <Modal title={`Issued supplies — ${issuedFor.fullName} (${issuedFor.employeeNo})`} onClose={() => setIssuedFor(null)}>
          {issuedRows === null ? (
            <p className="text-sm text-gray-400 py-4">Loading…</p>
          ) : issuedRows.length === 0 ? (
            <p className="text-sm text-gray-400 py-4">No supplies have been issued to this employee yet.</p>
          ) : (
            <div className="max-h-[60vh] overflow-y-auto border border-gray-100 rounded-lg">
              <table className="w-full text-xs">
                <thead>
                  <tr className="text-left text-gray-400 uppercase bg-gray-50 sticky top-0">
                    <th className="py-2 px-2 font-medium">When</th>
                    <th className="py-2 px-2 font-medium">Item</th>
                    <th className="py-2 px-2 text-right font-medium">Qty</th>
                    <th className="py-2 px-2 font-medium">Ref / What</th>
                    <th className="py-2 px-2 font-medium">Issued by</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100">
                  {issuedRows.map((t) => (
                    <tr key={t.id}>
                      <td className="py-2 px-2 whitespace-nowrap text-gray-500">
                        {fmtDate(t.at)}<br />
                        <span className="text-[10px] text-gray-400">{fmtTime(t.at)}</span>
                      </td>
                      <td className="py-2 px-2">
                        <div className="font-medium text-gray-700">{t.itemName}</div>
                        <div className="text-[10px] text-gray-400">{t.itemCode}</div>
                      </td>
                      <td className="py-2 px-2 text-right font-medium text-blue-700 whitespace-nowrap">{t.quantity} {t.unit}</td>
                      <td className="py-2 px-2 text-gray-500 max-w-[200px]">
                        {t.reference && <div className="font-mono text-[11px] text-gray-600">{t.reference}</div>}
                        {t.requestTitle && <div className="truncate" title={t.requestTitle}>{t.requestTitle}</div>}
                        {!t.reference && !t.requestTitle && '—'}
                      </td>
                      <td className="py-2 px-2 text-gray-500">{t.issuedBy}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Modal>
      )}

      {/* Delete confirm modal */}
      {confirmDelete && (
        <Modal title={`Delete employee — ${confirmDelete.fullName}`} error={modalError} onClose={() => { setConfirmDelete(null); setModalError(''); }}>
          <div className="space-y-3 text-sm">
            <p className="text-gray-600">
              Deleting removes the employee master record. If the employee heads a department or has linked
              request history, deletion will fail (409 Conflict) — deactivate instead to keep the audit trail.
            </p>
            <Input placeholder={`Type "${confirmDelete.fullName}" to confirm`} value={confirmText} onChange={(e) => setConfirmText(e.target.value)} />
            <div className="flex justify-end gap-2">
              <Button variant="ghost" onClick={() => setConfirmDelete(null)}>Cancel</Button>
              <Button variant="danger" disabled={confirmText !== confirmDelete.fullName} onClick={doDelete}>Delete Permanently</Button>
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
}
