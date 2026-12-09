import { useCallback, useEffect, useState } from 'react';
import { api, fetchAll, hasPermission } from '../api';
import { Badge, Button, Empty, Input, PageHeader, Table } from '../components/ui';
import { Modal } from '../components/Modal';
import { toast } from '../components/Toast';

interface Branch {
  id: string;
  code: string;
  name: string;
  address?: string;
  phone?: string;
  isActive: boolean;
}

interface DepartmentRow {
  id: string;
  code: string;
  name: string;
  isActive: boolean;
  branch: Branch | null;
  headEmployee?: { id: string; fullName: string } | null;
  _count?: { employees: number };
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
  headEmployeeId: string;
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
  const [bForm, setBForm] = useState({ code: '', name: '', address: '', phone: '' });
  const [showDeptForm, setShowDeptForm] = useState(false);
  const [dForm, setDForm] = useState({ code: '', name: '', branchId: '' });
  // Department edit (rename / branch / head assignment)
  const [deptEdit, setDeptEdit] = useState<DeptEdit | null>(null);
  const [employees, setEmployees] = useState<EmployeeOption[]>([]);
  // head picker: type-ahead filter over the directory (a plain select of 300+ names is unusable)
  const [headQuery, setHeadQuery] = useState('');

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

  const createBranch = async () => {
    setModalError('');
    try {
      await api('/org/branches', { method: 'POST', body: bForm });
      setShowBranchForm(false);
      setBForm({ code: '', name: '', address: '', phone: '' });
      toast('Branch created');
      load();
    } catch (e) {
      setModalError(e instanceof Error ? e.message : 'Failed');
    }
  };

  const createDept = async () => {
    setModalError('');
    try {
      await api('/org/departments', { method: 'POST', body: dForm });
      setShowDeptForm(false);
      setDForm({ code: '', name: '', branchId: '' });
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
          // null clears the link — an unset branch/head is a real state, not "leave as is"
          branchId: deptEdit.branchId || null,
          headEmployeeId: deptEdit.headEmployeeId || null,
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
        body: { name: mode.row.name, address: mode.row.address || undefined, phone: mode.row.phone || undefined },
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
              <Button onClick={() => { setDForm({ code: '', name: '', branchId: '' }); setModalError(''); setShowDeptForm(true); }}>+ Department</Button>
              <Button onClick={() => { setBForm({ code: '', name: '', address: '', phone: '' }); setModalError(''); setShowBranchForm(true); }}>+ Branch</Button>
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
              <div className="sm:col-span-2">
                <label className="block text-xs text-gray-500 mb-1">Branch</label>
                <select
                  className="border border-gray-300 rounded-lg px-3 py-2 text-sm bg-white focus:outline-none focus:ring-2 focus:ring-gold/60 focus:border-gold w-full"
                  value={dForm.branchId}
                  onChange={(e) => setDForm({ ...dForm, branchId: e.target.value })}
                >
                  <option value="">— Branch (optional) —</option>
                  {branches.filter((b) => b.isActive).map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
                </select>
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
        {depts.map((d) => (
          <tr key={d.id} className={`hover:bg-gray-50 ${!d.isActive ? 'opacity-60' : ''}`}>
            <td className="px-4 py-3 font-medium text-gray-800">{d.name}</td>
            <td className="px-4 py-3 text-gray-500">{d.code}</td>
            <td className="px-4 py-3">{d.branch?.name ?? '—'}</td>
            <td className="px-4 py-3">{d.headEmployee?.fullName ?? '—'}</td>
            <td className="px-4 py-3">{d._count?.employees ?? 0}</td>
            <td className="px-4 py-3 text-center"><Badge color={d.isActive ? 'green' : 'red'}>{d.isActive ? 'ACTIVE' : 'INACTIVE'}</Badge></td>
            <td className="px-4 py-3 text-center">
              {canManage && (
                <div className="flex flex-wrap justify-center gap-1.5">
                  <button
                    className="text-xs px-2 py-1 rounded border border-gray-300 hover:bg-gray-50"
                    onClick={() => {
                      setModalError('');
                      setHeadQuery('');
                      setDeptEdit({
                        id: d.id,
                        code: d.code,
                        name: d.name,
                        branchId: d.branch?.id ?? '',
                        headEmployeeId: d.headEmployee?.id ?? '',
                      });
                    }}
                  >
                    Edit
                  </button>
                  <button className="text-xs px-2 py-1 rounded border border-yellow-300 text-yellow-700 hover:bg-yellow-50" onClick={() => toggleDept(d)}>
                    {d.isActive ? 'Deactivate' : 'Activate'}
                  </button>
                  <button className="text-xs px-2 py-1 rounded border border-red-300 text-red-600 hover:bg-red-50" onClick={() => setMode({ kind: 'delDept', row: { ...d }, reason: '' })}>Delete</button>
                </div>
              )}
            </td>
          </tr>
        ))}
      </Table>

      <h3 className="font-semibold text-gray-800 mt-8 mb-2">Branches</h3>
      <Table head={['Code', 'Branch', 'Address', 'Phone', 'Status', 'Actions']}>
        {branches.length === 0 && <tr><td colSpan={6}><Empty /></td></tr>}
        {branches.map((b) => (
          <tr key={b.id} className={`hover:bg-gray-50 ${!b.isActive ? 'opacity-60' : ''}`}>
            <td className="px-4 py-3 font-mono text-xs text-gray-600">{b.code}</td>
            <td className="px-4 py-3 font-medium text-gray-800">{b.name}</td>
            <td className="px-4 py-3 text-gray-500">{b.address || '—'}</td>
            <td className="px-4 py-3 text-gray-500">{b.phone || '—'}</td>
            <td className="px-4 py-3 text-center"><Badge color={b.isActive ? 'green' : 'red'}>{b.isActive ? 'ACTIVE' : 'INACTIVE'}</Badge></td>
            <td className="px-4 py-3 text-center">
              {canManage && (
                <div className="flex flex-wrap justify-center gap-1.5">
                  <button className="text-xs px-2 py-1 rounded border border-gray-300 hover:bg-gray-50" onClick={() => setMode({ kind: 'editBranch', row: { ...b } })}>Edit</button>
                  <button className="text-xs px-2 py-1 rounded border border-yellow-300 text-yellow-700 hover:bg-yellow-50" onClick={() => toggleBranch(b)}>
                    {b.isActive ? 'Deactivate' : 'Activate'}
                  </button>
                  <button className="text-xs px-2 py-1 rounded border border-red-300 text-red-600 hover:bg-red-50" onClick={() => setMode({ kind: 'delBranch', row: { ...b }, reason: '' })}>Delete</button>
                </div>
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
              <label htmlFor="departments-dept-head-search" className="block text-xs text-gray-500 mb-1">Department head</label>
              {/* current head — shown as a chip so the field stays short */}
              <div className="flex items-center gap-2 rounded-lg border border-gray-200 bg-gray-50 px-3 py-2 mb-2">
                <span className="text-sm text-gray-800 truncate">
                  {(() => {
                    const head = employees.find((emp) => emp.id === deptEdit.headEmployeeId);
                    if (!deptEdit.headEmployeeId) return <span className="text-gray-400">No head assigned</span>;
                    return head ? `${head.employeeNo} — ${head.fullName}` : 'Current head (not in the directory list)';
                  })()}
                </span>
                {deptEdit.headEmployeeId && (
                  <button
                    type="button"
                    className="ml-auto shrink-0 text-xs px-2 py-1 rounded border border-gray-300 bg-white hover:bg-gray-50"
                    onClick={() => { setDeptEdit({ ...deptEdit, headEmployeeId: '' }); setHeadQuery(''); }}
                  >
                    Clear
                  </button>
                )}
              </div>
              <Input
                id="departments-dept-head-search"
                placeholder="Type a name or employee no to search…"
                value={headQuery}
                onChange={(e) => setHeadQuery(e.target.value)}
              />
              {headQuery.trim() !== '' && (() => {
                const s = headQuery.trim().toLowerCase();
                const matches = employees
                  .filter((emp) => emp.fullName.toLowerCase().includes(s) || emp.employeeNo.toLowerCase().includes(s))
                  .slice(0, 20);
                return (
                  <div className="mt-1 max-h-44 overflow-y-auto border border-gray-200 rounded-lg divide-y divide-gray-100">
                    {matches.length === 0 && <div className="px-3 py-2 text-xs text-gray-400">No employee matches.</div>}
                    {matches.map((emp) => (
                      <button
                        key={emp.id}
                        type="button"
                        className={`w-full text-left px-3 py-2 text-sm hover:bg-yellow-50 ${emp.id === deptEdit.headEmployeeId ? 'bg-yellow-50 font-medium' : ''}`}
                        onClick={() => { setDeptEdit({ ...deptEdit, headEmployeeId: emp.id }); setHeadQuery(''); }}
                      >
                        <span className="font-mono text-xs text-gray-500 mr-2">{emp.employeeNo}</span>{emp.fullName}
                      </button>
                    ))}
                    {matches.length === 20 && (
                      <div className="px-3 py-2 text-xs text-gray-400">More matches — type more letters.</div>
                    )}
                  </div>
                );
              })()}
              <p className="text-xs text-gray-400 mt-1.5">
                The head is the department's approving manager — they see this department's requests in their approval inbox.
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
