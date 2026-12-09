import { useCallback, useEffect, useMemo, useState } from 'react';
import { api, fetchAll, hasPermission } from '../api';
import { Badge, Button, Empty, Input, PageHeader, RowMenu, SearchPicker, Table } from '../components/ui';
import { Modal } from '../components/Modal';
import { toast } from '../components/Toast';

interface Branch {
  id: string;
  code: string;
  name: string;
  address?: string;
  phone?: string;
  headEmployeeId?: string | null;
  headEmployee?: { id: string; fullName: string } | null;
  /** backup heads in priority order (the primary head is headEmployee) */
  headList?: { id: string; priority: number; employee: { id: string; fullName: string } }[];
  /** client-side working copy of the ordered head list */
  headEmployeeIds?: string[];
  isActive: boolean;
}

interface DepartmentRow {
  id: string;
  code: string;
  name: string;
  isActive: boolean;
  branch: Branch | null;
  /** parent department — Finance for ChanYin / Mining */
  parent?: { id: string; code: string; name: string } | null;
  headEmployee?: { id: string; fullName: string } | null;
  /** backup heads in priority order (the primary head is headEmployee) */
  headList?: { id: string; priority: number; employee: { id: string; fullName: string } }[];
  _count?: { employees: number; children: number };
}

interface EmployeeOption {
  id: string;
  employeeNo: string;
  fullName: string;
}

/** The department edit dialog's working copy — name/branch/head are saved together. */
interface DeptEdit {
  id: string;
  code: string;
  name: string;
  branchId: string;
  parentId: string;
  /** ordered heads: first = primary, the rest are backups */
  headEmployeeIds: string[];
}

/** Ordered head ids: the primary head first, then the backups. */
function headIdsOf(row: {
  headEmployee?: { id: string } | null;
  headList?: { priority: number; employee: { id: string } }[];
}): string[] {
  const backups = [...(row.headList ?? [])].sort((a, b) => a.priority - b.priority).map((h) => h.employee.id);
  return [...new Set([row.headEmployee?.id, ...backups].filter((id): id is string => Boolean(id)))];
}

/** The first head approves; the others are backups and can also approve. */
function HeadListEditor({ id, items, value, onChange }: {
  id: string;
  items: EmployeeOption[];
  value: string[];
  onChange: (ids: string[]) => void;
}) {
  const setAt = (index: number, employeeId: string) => onChange(value.map((v, i) => (i === index ? employeeId : v)));
  const move = (index: number, step: number) => {
    const next = [...value];
    const target = index + step;
    if (target < 0 || target >= next.length) return;
    [next[index], next[target]] = [next[target], next[index]];
    onChange(next);
  };
  return (
    <div className="space-y-2">
      {value.map((employeeId, index) => (
        <div key={index} className="flex items-start gap-2">
          <span className="mt-2.5 w-4 text-xs font-medium text-gray-400">{index + 1}</span>
          <div className="min-w-0 flex-1">
            <SearchPicker
              id={`${id}-${index}`}
              items={items}
              value={employeeId}
              onChange={(next) => setAt(index, next)}
              keyOf={(emp) => emp.id}
              label={(emp) => emp.fullName}
              sublabel={(emp) => emp.employeeNo}
              placeholder={index === 0 ? 'Primary head — type a name…' : 'Backup head — type a name…'}
              notFound="No employee matches."
            />
          </div>
          <button
            type="button"
            aria-label={`Move head ${index + 1} up`}
            disabled={index === 0}
            onClick={() => move(index, -1)}
            className="mt-1 rounded-md border border-gray-200 px-2 py-1 text-xs text-gray-500 disabled:opacity-30 hover:bg-gray-50"
          >↑</button>
          <button
            type="button"
            aria-label={`Move head ${index + 1} down`}
            disabled={index === value.length - 1}
            onClick={() => move(index, 1)}
            className="mt-1 rounded-md border border-gray-200 px-2 py-1 text-xs text-gray-500 disabled:opacity-30 hover:bg-gray-50"
          >↓</button>
          <button
            type="button"
            aria-label={`Remove head ${index + 1}`}
            onClick={() => onChange(value.filter((_, i) => i !== index))}
            className="mt-1 rounded-md border border-gray-200 px-2 py-1 text-xs text-gray-500 hover:bg-gray-50"
          >✕</button>
        </div>
      ))}
      {value.length < 3 && (
        <Button variant="ghost" onClick={() => onChange([...value, ''])}>+ Add backup head</Button>
      )}
      <p className="text-xs text-gray-400">
        The first head approves. The others are backups and can also approve. Up to three heads.
      </p>
    </div>
  );
}

/** Primary head plus a count of backups, for the table cell. */
function HeadCell({ row }: {
  row: { headEmployee?: { fullName: string } | null; headList?: { priority: number; employee: { fullName: string } }[] };
}) {
  const names = [
    row.headEmployee?.fullName,
    ...[...(row.headList ?? [])].sort((a, b) => a.priority - b.priority).map((h) => h.employee.fullName),
  ].filter((name): name is string => Boolean(name));
  if (names.length === 0) return <>—</>;
  return (
    <span title={names.join(' → ')}>
      {names[0]}
      {names.length > 1 && <span className="text-xs text-gray-400"> +{names.length - 1}</span>}
    </span>
  );
}

type Mode =
  | { kind: 'editBranch'; row: Branch }
  | { kind: 'delBranch'; row: Branch; reason: string }
  | { kind: 'delDept'; row: DepartmentRow; reason: string };

export default function Departments() {
  const [branches, setBranches] = useState<Branch[]>([]);
  // departments.manage (or org.manage) gates the CRUD actions — read-only users see lists only
  const canManage = hasPermission('departments.manage') || hasPermission('org.manage');
  const [depts, setDepts] = useState<DepartmentRow[]>([]);
  const [showBranchForm, setShowBranchForm] = useState(false);
  const [mode, setMode] = useState<Mode | null>(null);
  const [error, setError] = useState('');
  const [modalError, setModalError] = useState(''); // submit errors show inside the dialog, not on the page
  const [bForm, setBForm] = useState({ code: '', name: '', address: '', phone: '', headEmployeeIds: [] as string[] });
  const [showDeptForm, setShowDeptForm] = useState(false);
  const [dForm, setDForm] = useState({ code: '', name: '', branchId: '', parentId: '', headEmployeeIds: [] as string[] });
  // Department edit (rename / branch / head assignment)
  const [deptEdit, setDeptEdit] = useState<DeptEdit | null>(null);
  const [employees, setEmployees] = useState<EmployeeOption[]>([]);

  const load = useCallback(() => {
    api<Branch[]>('/org/branches')
      .then(setBranches)
      .catch((e) => setError(e.message));
    api<DepartmentRow[]>('/org/departments')
      .then(setDepts)
      .catch((e) => setError(e.message));
    // head picker: the whole directory, page by page (a capped page left later
    // employees unbindable as head)
    if (canManage) {
      fetchAll<EmployeeOption>('/org/employees')
        .then(setEmployees)
        .catch(() => setEmployees([]));
    }
  }, [canManage]);

  useEffect(load, [load]);

  /** Departments grouped under their parent and flattened in display order
   *  (a loop in old data must not repeat rows, so each id is visited once). */
  const deptTree = useMemo(() => {
    const ids = new Set(depts.map((d) => d.id));
    const byParent = new Map<string, DepartmentRow[]>();
    for (const d of depts) {
      const key = d.parent && ids.has(d.parent.id) ? d.parent.id : '';
      byParent.set(key, [...(byParent.get(key) ?? []), d]);
    }
    const out: { row: DepartmentRow; depth: number; hasChildren: boolean }[] = [];
    const seen = new Set<string>();
    const walk = (key: string, depth: number) => {
      for (const d of byParent.get(key) ?? []) {
        if (seen.has(d.id)) continue;
        seen.add(d.id);
        const children = byParent.get(d.id) ?? [];
        out.push({ row: d, depth, hasChildren: children.length > 0 });
        walk(d.id, depth + 1);
      }
    };
    walk('', 0);
    // anything left (a parent that is missing from the list) still shows
    for (const d of depts) if (!seen.has(d.id)) out.push({ row: d, depth: 0, hasChildren: false });
    return out;
  }, [depts]);

  /** Every department below this one — cannot be picked as its own parent. */
  const descendantIds = useCallback((rootId: string) => {
    const out = new Set<string>();
    const walk = (id: string) => {
      if (out.has(id)) return;
      out.add(id);
      for (const d of depts) if (d.parent?.id === id) walk(d.id);
    };
    walk(rootId);
    return out;
  }, [depts]);

  /** Options for a parent picker, indented by depth. */
  const parentOptions = (excludeId?: string) => {
    const blocked = excludeId ? descendantIds(excludeId) : new Set<string>();
    return deptTree
      .filter(({ row }) => !blocked.has(row.id))
      .map(({ row, depth }) => ({ id: row.id, label: `${'\u00a0\u00a0'.repeat(depth)}${depth > 0 ? '\u21b3 ' : ''}${row.name}` }));
  };

  const createBranch = async () => {
    setModalError('');
    try {
      await api('/org/branches', { method: 'POST', body: { ...bForm, headEmployeeIds: bForm.headEmployeeIds.filter(Boolean) } });
      setShowBranchForm(false);
      setBForm({ code: '', name: '', address: '', phone: '', headEmployeeIds: [] });
      toast('Branch created');
      load();
    } catch (e) {
      setModalError(e instanceof Error ? e.message : 'Failed');
    }
  };

  const createDept = async () => {
    setModalError('');
    try {
      await api('/org/departments', {
        method: 'POST',
        body: {
          code: dForm.code,
          name: dForm.name,
          branchId: dForm.branchId || undefined,
          parentId: dForm.parentId || undefined,
          headEmployeeIds: dForm.headEmployeeIds.filter(Boolean),
        },
      });
      setShowDeptForm(false);
      setDForm({ code: '', name: '', branchId: '', parentId: '', headEmployeeIds: [] });
      toast('Department created');
      load();
    } catch (e) {
      setModalError(e instanceof Error ? e.message : 'Failed');
    }
  };

  const saveDept = async () => {
    if (!deptEdit) return;
    setModalError('');
    try {
      await api(`/org/departments/${deptEdit.id}`, {
        method: 'PATCH',
        body: {
          name: deptEdit.name.trim(),
          // null clears the link — an unset branch/parent/head is a real state, not "leave as is"
          branchId: deptEdit.branchId || null,
          parentId: deptEdit.parentId || null,
          headEmployeeIds: deptEdit.headEmployeeIds.filter(Boolean),
        },
      });
      setDeptEdit(null);
      toast('Department updated');
      load();
    } catch (e) {
      setModalError(e instanceof Error ? e.message : 'Failed');
    }
  };

  const saveBranch = async () => {
    if (mode?.kind !== 'editBranch') return;
    setModalError('');
    try {
      await api(`/org/branches/${mode.row.id}`, {
        method: 'PATCH',
        body: {
          name: mode.row.name,
          address: mode.row.address || undefined,
          phone: mode.row.phone || undefined,
          headEmployeeIds: (mode.row.headEmployeeIds ?? []).filter(Boolean),
        },
      });
      setMode(null);
      toast('Branch updated');
      load();
    } catch (e) {
      setModalError(e instanceof Error ? e.message : 'Failed');
    }
  };

  const toggleBranch = async (b: Branch) => {
    setError('');
    try {
      await api(`/org/branches/${b.id}`, { method: 'PATCH', body: { isActive: !b.isActive } });
      load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed');
    }
  };

  const toggleDept = async (d: DepartmentRow) => {
    setError('');
    try {
      await api(`/org/departments/${d.id}`, { method: 'PATCH', body: { isActive: !d.isActive } });
      load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed');
    }
  };

  const doDelete = async () => {
    if (mode?.kind !== 'delBranch' && mode?.kind !== 'delDept') return;
    setModalError('');
    const { kind, row } = mode;
    try {
      await api(`/org/${kind === 'delBranch' ? 'branches' : 'departments'}/${row.id}`, { method: 'DELETE' });
      setMode(null);
      toast(kind === 'delBranch' ? 'Branch deleted' : 'Department deleted');
      load();
    } catch (e) {
      setModalError(e instanceof Error ? e.message : 'Delete failed — it likely has linked departments or employees.');
    }
  };

  const delName = mode && (mode.kind === 'delBranch' || mode.kind === 'delDept') ? mode.row.name : '';
  const delConfirm = mode && (mode.kind === 'delBranch' || mode.kind === 'delDept') ? mode.reason : '';

  return (
    <div>
      <PageHeader
        title="Branches & Departments"
        subtitle="Branches group departments — departments group employees and route requests"
        actions={
          canManage ? (
            <>
              <Button onClick={() => { setDForm({ code: '', name: '', branchId: '', parentId: '', headEmployeeIds: [] }); setModalError(''); setShowDeptForm(true); }}>+ Department</Button>
              <Button onClick={() => { setBForm({ code: '', name: '', address: '', phone: '', headEmployeeIds: [] }); setModalError(''); setShowBranchForm(true); }}>+ Branch</Button>
            </>
          ) : undefined
        }
      />

      {error && <div className="mb-4 text-sm text-red-600 bg-red-50 rounded-lg px-3 py-2">{error}</div>}

      {/* New branch — dialog (errors show inside) */}
      {showBranchForm && (
        <Modal title="New branch" error={modalError} onClose={() => { setShowBranchForm(false); setModalError(''); }}>
          <div className="space-y-3">
            <div className="text-xs text-gray-500">Branches group departments — e.g. head office vs. branches.</div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label htmlFor="departments-code" className="block text-xs text-gray-500 mb-1">Code *</label>
                <Input id="departments-code" placeholder="e.g. HQ" value={bForm.code} onChange={(e) => setBForm({ ...bForm, code: e.target.value.toUpperCase() })} />
              </div>
              <div>
                <label htmlFor="departments-branch-name" className="block text-xs text-gray-500 mb-1">Branch name *</label>
                <Input id="departments-branch-name" placeholder="e.g. Head Office" value={bForm.name} onChange={(e) => setBForm({ ...bForm, name: e.target.value })} />
              </div>
              <div>
                <label htmlFor="departments-address" className="block text-xs text-gray-500 mb-1">Address</label>
                <Input id="departments-address" placeholder="Optional" value={bForm.address} onChange={(e) => setBForm({ ...bForm, address: e.target.value })} />
              </div>
              <div>
                <label htmlFor="departments-phone" className="block text-xs text-gray-500 mb-1">Phone</label>
                <Input id="departments-phone" placeholder="Optional" value={bForm.phone} onChange={(e) => setBForm({ ...bForm, phone: e.target.value })} />
              </div>
            </div>
            <div>
              <label className="block text-xs text-gray-500 mb-1">Branch heads / managers</label>
              <HeadListEditor
                id="departments-branch-head"
                items={employees}
                value={bForm.headEmployeeIds}
                onChange={(ids) => setBForm({ ...bForm, headEmployeeIds: ids })}
              />
              <p className="text-xs text-gray-400 mt-1.5">
                A branch head signs for a department only when neither that department nor its parent has a head.
              </p>
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <Button variant="ghost" onClick={() => setShowBranchForm(false)}>Cancel</Button>
              <Button onClick={createBranch} disabled={bForm.code.length < 2 || bForm.name.length < 2}>Create Branch</Button>
            </div>
          </div>
        </Modal>
      )}

      {/* New department — dialog (errors show inside) */}
      {showDeptForm && (
        <Modal title="New department" error={modalError} onClose={() => { setShowDeptForm(false); setModalError(''); }}>
          <div className="space-y-3">
            <div className="text-xs text-gray-500">Departments group employees and route their requests to the right approvers.</div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label htmlFor="departments-code-2" className="block text-xs text-gray-500 mb-1">Code *</label>
                <Input id="departments-code-2" placeholder="e.g. IT" value={dForm.code} onChange={(e) => setDForm({ ...dForm, code: e.target.value.toUpperCase() })} />
              </div>
              <div>
                <label htmlFor="departments-department-name" className="block text-xs text-gray-500 mb-1">Department name *</label>
                <Input id="departments-department-name" placeholder="e.g. IT Department" value={dForm.name} onChange={(e) => setDForm({ ...dForm, name: e.target.value })} />
              </div>
              <div>
                <label htmlFor="departments-new-branch" className="block text-xs text-gray-500 mb-1">Branch</label>
                <select
                  id="departments-new-branch"
                  className="border border-gray-300 rounded-lg px-3 py-2 text-sm bg-white focus:outline-none focus:ring-2 focus:ring-gold/60 focus:border-gold w-full"
                  value={dForm.branchId}
                  onChange={(e) => setDForm({ ...dForm, branchId: e.target.value })}
                >
                  <option value="">— Branch (optional) —</option>
                  {branches.filter((b) => b.isActive).map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
                </select>
              </div>
              <div>
                <label htmlFor="departments-new-parent" className="block text-xs text-gray-500 mb-1">Parent department</label>
                <select
                  id="departments-new-parent"
                  className="border border-gray-300 rounded-lg px-3 py-2 text-sm bg-white focus:outline-none focus:ring-2 focus:ring-gold/60 focus:border-gold w-full"
                  value={dForm.parentId}
                  onChange={(e) => setDForm({ ...dForm, parentId: e.target.value })}
                >
                  <option value="">— Top level —</option>
                  {parentOptions().map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}
                </select>
              </div>
              <div className="sm:col-span-2">
                <label className="block text-xs text-gray-500 mb-1">Department heads / managers</label>
                <HeadListEditor
                  id="departments-new-head"
                  items={employees}
                  value={dForm.headEmployeeIds}
                  onChange={(ids) => setDForm({ ...dForm, headEmployeeIds: ids })}
                />
              </div>
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <Button variant="ghost" onClick={() => setShowDeptForm(false)}>Cancel</Button>
              <Button onClick={createDept} disabled={dForm.code.length < 2 || dForm.name.length < 2}>Create Department</Button>
            </div>
          </div>
        </Modal>
      )}

      <Table head={['Department', 'Code', 'Branch', 'Head', 'Employees', 'Status', 'Actions']}>
        {depts.length === 0 && <tr><td colSpan={7}><Empty /></td></tr>}
        {deptTree.map(({ row: d, depth, hasChildren }) => (
          <tr key={d.id} className={`hover:bg-gray-50 ${!d.isActive ? 'opacity-60' : ''}`}>
            <td className="px-4 py-3 font-medium text-gray-800">
              <span className="inline-flex items-center gap-1.5" style={{ paddingLeft: depth * 18 }}>
                {depth > 0 && <span className="text-gray-300">↳</span>}
                <span className={hasChildren ? 'font-semibold' : undefined}>{d.name}</span>
              </span>
              {d.parent && <div className="text-xs text-gray-400">under {d.parent.name}</div>}
            </td>
            <td className="px-4 py-3 text-gray-500">{d.code}</td>
            <td className="px-4 py-3">{d.branch?.name ?? '—'}</td>
            <td className="px-4 py-3"><HeadCell row={d} /></td>
            <td className="px-4 py-3">{d._count?.employees ?? 0}</td>
            <td className="px-4 py-3 text-center"><Badge color={d.isActive ? 'green' : 'red'}>{d.isActive ? 'ACTIVE' : 'INACTIVE'}</Badge></td>
            <td className="px-4 py-3 text-center">
              {canManage && (
                <RowMenu
                  label={`Actions for ${d.name}`}
                  items={[
                    {
                      label: 'Edit department',
                      onClick: () => {
                        setModalError('');
                        setDeptEdit({
                          id: d.id,
                          code: d.code,
                          name: d.name,
                          branchId: d.branch?.id ?? '',
                          parentId: d.parent?.id ?? '',
                          headEmployeeIds: headIdsOf(d),
                        });
                      },
                    },
                    { label: d.isActive ? 'Deactivate department' : 'Activate department', onClick: () => toggleDept(d) },
                    { label: 'Delete department', danger: true, onClick: () => setMode({ kind: 'delDept', row: { ...d }, reason: '' }) },
                  ]}
                />
              )}
            </td>
          </tr>
        ))}
      </Table>

      <h3 className="font-semibold text-gray-800 mt-8 mb-2">Branches</h3>
      <Table head={['Code', 'Branch', 'Address', 'Phone', 'Head', 'Status', 'Actions']}>
        {branches.length === 0 && <tr><td colSpan={7}><Empty /></td></tr>}
        {branches.map((b) => (
          <tr key={b.id} className={`hover:bg-gray-50 ${!b.isActive ? 'opacity-60' : ''}`}>
            <td className="px-4 py-3 font-mono text-xs text-gray-600">{b.code}</td>
            <td className="px-4 py-3 font-medium text-gray-800">{b.name}</td>
            <td className="px-4 py-3 text-gray-500">{b.address || '—'}</td>
            <td className="px-4 py-3 text-gray-500">{b.phone || '—'}</td>
            <td className="px-4 py-3"><HeadCell row={b} /></td>
            <td className="px-4 py-3 text-center"><Badge color={b.isActive ? 'green' : 'red'}>{b.isActive ? 'ACTIVE' : 'INACTIVE'}</Badge></td>
            <td className="px-4 py-3 text-center">
              {canManage && (
                <RowMenu
                  label={`Actions for ${b.name}`}
                  items={[
                    { label: 'Edit branch', onClick: () => setMode({ kind: 'editBranch', row: { ...b, headEmployeeIds: headIdsOf(b) } }) },
                    { label: b.isActive ? 'Deactivate branch' : 'Activate branch', onClick: () => toggleBranch(b) },
                    { label: 'Delete branch', danger: true, onClick: () => setMode({ kind: 'delBranch', row: { ...b }, reason: '' }) },
                  ]}
                />
              )}
            </td>
          </tr>
        ))}
      </Table>

      {/* Edit department — rename, move branch, bind a head employee */}
      {deptEdit && (
        <Modal title={`Edit department — ${deptEdit.code}`} error={modalError} onClose={() => { setDeptEdit(null); setModalError(''); }}>
          <div className="space-y-3">
            <div>
              <label htmlFor="departments-dept-code" className="block text-xs text-gray-500 mb-1">Code (immutable)</label>
              <Input id="departments-dept-code" value={deptEdit.code} disabled />
            </div>
            <div>
              <label htmlFor="departments-dept-name-2" className="block text-xs text-gray-500 mb-1">Department name *</label>
              <Input id="departments-dept-name-2" value={deptEdit.name} onChange={(e) => setDeptEdit({ ...deptEdit, name: e.target.value })} />
            </div>
            <div>
              <label htmlFor="departments-dept-branch" className="block text-xs text-gray-500 mb-1">Branch</label>
              <select
                id="departments-dept-branch"
                className="border border-gray-300 rounded-lg px-3 py-2 text-sm bg-white focus:outline-none focus:ring-2 focus:ring-gold/60 focus:border-gold w-full"
                value={deptEdit.branchId}
                onChange={(e) => setDeptEdit({ ...deptEdit, branchId: e.target.value })}
              >
                <option value="">— No branch —</option>
                {branches.filter((b) => b.isActive || b.id === deptEdit.branchId).map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
              </select>
            </div>
            <div>
              <label htmlFor="departments-dept-parent" className="block text-xs text-gray-500 mb-1">Parent department</label>
              <select
                id="departments-dept-parent"
                className="border border-gray-300 rounded-lg px-3 py-2 text-sm bg-white focus:outline-none focus:ring-2 focus:ring-gold/60 focus:border-gold w-full"
                value={deptEdit.parentId}
                onChange={(e) => setDeptEdit({ ...deptEdit, parentId: e.target.value })}
              >
                <option value="">— Top level —</option>
                {parentOptions(deptEdit.id).map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}
              </select>
              <p className="text-xs text-gray-400 mt-1.5">
                A sub-department can use its parent's head when it has no head of its own.
              </p>
            </div>
            <div>
              <label className="block text-xs text-gray-500 mb-1">Department heads / managers</label>
              <HeadListEditor
                id="departments-dept-head-search"
                items={employees}
                value={deptEdit.headEmployeeIds}
                onChange={(ids) => setDeptEdit({ ...deptEdit, headEmployeeIds: ids })}
              />
              <p className="text-xs text-gray-400 mt-1.5">
                The first head is the approving manager — they see this department's requests in their approval inbox. The others are backups.
              </p>
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <Button variant="ghost" onClick={() => setDeptEdit(null)}>Cancel</Button>
              <Button onClick={saveDept} disabled={deptEdit.name.trim().length < 2}>Save Changes</Button>
            </div>
          </div>
        </Modal>
      )}

      {/* Edit branch modal */}
      {mode?.kind === 'editBranch' && (
        <Modal title={`Edit branch — ${mode.row.code}`} error={modalError} onClose={() => { setMode(null); setModalError(''); }}>
          <div className="space-y-3">
            <div>
              <label htmlFor="departments-code-immutable" className="block text-xs text-gray-500 mb-1">Code (immutable)</label>
              <Input id="departments-code-immutable" value={mode.row.code} disabled />
            </div>
            <div>
              <label htmlFor="departments-name" className="block text-xs text-gray-500 mb-1">Name</label>
              <Input id="departments-name" value={mode.row.name} onChange={(e) => setMode({ ...mode, row: { ...mode.row, name: e.target.value } })} />
            </div>
            <div>
              <label htmlFor="departments-address-2" className="block text-xs text-gray-500 mb-1">Address</label>
              <Input id="departments-address-2" value={mode.row.address ?? ''} onChange={(e) => setMode({ ...mode, row: { ...mode.row, address: e.target.value } })} />
            </div>
            <div>
              <label htmlFor="departments-phone-2" className="block text-xs text-gray-500 mb-1">Phone</label>
              <Input id="departments-phone-2" value={mode.row.phone ?? ''} onChange={(e) => setMode({ ...mode, row: { ...mode.row, phone: e.target.value } })} />
            </div>
            <div>
              <label className="block text-xs text-gray-500 mb-1">Branch heads / managers</label>
              <HeadListEditor
                id="departments-edit-branch-head"
                items={employees}
                value={mode.row.headEmployeeIds ?? []}
                onChange={(ids) => setMode({ ...mode, row: { ...mode.row, headEmployeeIds: ids } })}
              />
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <Button variant="ghost" onClick={() => setMode(null)}>Cancel</Button>
              <Button onClick={saveBranch} disabled={mode.row.name.length < 2}>Save</Button>
            </div>
          </div>
        </Modal>
      )}

      {/* Delete confirm modal */}
      {mode && (mode.kind === 'delBranch' || mode.kind === 'delDept') && (
        <Modal title={`Delete ${mode.kind === 'delBranch' ? 'branch' : 'department'} — ${mode.row.name}`} error={modalError} onClose={() => { setMode(null); setModalError(''); }}>
          <div className="space-y-3 text-sm">
            <p className="text-gray-600">
              {mode.kind === 'delBranch'
                ? 'A branch that still has departments or employees cannot be deleted — you will get a 409 Conflict. Deactivate it instead to keep history intact.'
                : 'A department that still has employees or requests cannot be deleted — you will get a 409 Conflict. Deactivate it instead to keep history intact.'}
            </p>
            <Input placeholder={`Type "${mode.row.name}" to confirm`} value={mode.reason} onChange={(e) => setMode({ ...mode, reason: e.target.value })} />
            <div className="flex justify-end gap-2">
              <Button variant="ghost" onClick={() => setMode(null)}>Cancel</Button>
              <Button variant="danger" disabled={delConfirm !== delName} onClick={doDelete}>Delete Permanently</Button>
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
}
