import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.module';

/** Where the resolved head sits relative to the department (P1-4). */
export type HeadSource = 'DEPARTMENT' | 'PARENT' | 'BRANCH' | 'NONE';

/** Only the department fields the head walk needs. */
interface Dept {
  id: string;
  parentId: string | null;
  branchId: string | null;
}

/**
 * Who may sign as the head of a department.
 *
 * Departments form a tree (Finance → ChanYin, Mining). A request is signed by
 * a head of its own department. If that department has no usable head, the
 * nearest parent department with a head signs, and a branch head is the last
 * fallback. A chosen head does not need the DEPARTMENT_HEAD role.
 *
 * A department or branch can name up to three heads in priority order. The
 * first head with an active account is the primary approver; the others are
 * backups and may also sign. The old single `headEmployeeId` stays the
 * primary head, so existing data keeps working.
 */
@Injectable()
export class DepartmentHeadsService {
  constructor(private prisma: PrismaService) {}

  /** Active users who may sign for this department, in priority order. */
  async headUserIds(departmentId: string): Promise<string[]> {
    const snapshot = await this.load();
    return this.resolve(snapshot, departmentId);
  }

  /**
   * Same resolution as headUserIds(), plus WHERE the head came from (P1-4).
   * submit() records a fallback reason when the head is not from the request's
   * own department, and refuses when nobody can sign at all.
   */
  async headSource(departmentId: string): Promise<{ userIds: string[]; source: HeadSource }> {
    const snapshot = await this.load();
    return this.resolveWithSource(snapshot, departmentId);
  }

  /**
   * P2-5 (ND-2): active heads of the branch this department sits in, primary
   * first, then the BranchHead backups. A chosen branch head does not need the
   * BRANCH_HEAD role, exactly like a chosen department head.
   */
  async branchHeadUserIds(departmentId: string): Promise<string[]> {
    const snapshot = await this.load();
    return this.branchHeads(snapshot, departmentId);
  }

  /** Departments inside a branch this user heads — the branch-step inbox scope. */
  async branchHeadDepartmentIds(userId: string): Promise<string[]> {
    const snapshot = await this.load();
    return [...snapshot.departments.keys()].filter((id) => this.branchHeads(snapshot, id).includes(userId));
  }

  private branchHeads(snapshot: Snapshot, departmentId: string): string[] {
    const dept = snapshot.departments.get(departmentId);
    return dept?.branchId ? (snapshot.branchHeads.get(dept.branchId) ?? []) : [];
  }

  /**
   * P3-1 (ND-1): who may sign the parallel IT review gate — the heads of the
   * IT department (named "IT…" — the org's technical department), resolved
   * exactly like a department head (own → parent → branch fallback) but scoped
   * to IT, plus active IT_HEAD role holders based in that department. A chosen
   * IT head does not need the IT_HEAD role.
   */
  async itHeadUserIds(): Promise<string[]> {
    const snapshot = await this.load();
    const itDept = this.itDepartment(snapshot);
    return itDept ? this.resolve(snapshot, itDept) : [];
  }

  /** Departments whose heads this user is (IT scope helper for the queue). */
  async itHeadDepartmentIds(): Promise<string[]> {
    const snapshot = await this.load();
    const itDept = this.itDepartment(snapshot);
    return itDept ? [itDept] : [];
  }

  private itDepartment(snapshot: Snapshot): string | null {
    // Snapshot keeps ids only; the name check runs against the live row set
    // loaded below via departmentsByName.
    return snapshot.itDepartmentId ?? null;
  }

  /** Departments this user is a resolved head of — the exact inbox scope. */
  async headDepartmentIds(userId: string): Promise<string[]> {
    const snapshot = await this.load();
    return [...snapshot.departments.keys()].filter((id) => this.resolve(snapshot, id).includes(userId));
  }

  /**
   * One read of the whole tree: every department, the configured heads, the
   * backup heads, the DEPARTMENT_HEAD role holders and the branch heads. A few
   * dozen rows, so a single snapshot per call costs less than walking the tree
   * query by query.
   */
  private async load(): Promise<Snapshot> {
    const [departments, branches] = await Promise.all([
      this.prisma.department.findMany({
        select: {
          id: true,
          name: true,
          parentId: true,
          branchId: true,
          headEmployeeId: true,
          headList: {
            orderBy: [{ priority: 'asc' }, { createdAt: 'asc' }],
            select: { employeeId: true },
          },
        },
      }),
      this.prisma.branch.findMany({
        select: {
          id: true,
          headEmployeeId: true,
          headList: {
            orderBy: [{ priority: 'asc' }, { createdAt: 'asc' }],
            select: { employeeId: true },
          },
        },
      }),
    ]);

    const employeeIds = new Set<string>();
    for (const d of departments) {
      if (d.headEmployeeId) employeeIds.add(d.headEmployeeId);
      for (const h of d.headList) employeeIds.add(h.employeeId);
    }
    for (const b of branches) {
      if (b.headEmployeeId) employeeIds.add(b.headEmployeeId);
      for (const h of b.headList) employeeIds.add(h.employeeId);
    }

    const [heads, roleHolders] = await Promise.all([
      employeeIds.size
        ? this.prisma.employee.findMany({
            where: { id: { in: [...employeeIds] }, userId: { not: null } },
            select: { id: true, userId: true, user: { select: { status: true } } },
          })
        : [],
      this.prisma.userRole.findMany({
        where: { role: { name: { in: ['DEPARTMENT_HEAD', 'IT_HEAD'] } }, user: { status: 'ACTIVE' } },
        select: { userId: true, role: { select: { name: true } }, user: { select: { employee: { select: { departmentId: true } } } } },
      }),
    ]);

    const activeUser = new Map<string, string>();
    for (const head of heads) {
      if (head.userId && head.user?.status === 'ACTIVE') activeUser.set(head.id, head.userId);
    }

    const itDeptRow = departments.find((d) => /^it\b/i.test((d.name ?? '').trim())) ?? null;
    const snapshot: Snapshot = {
      departments: new Map(departments.map((d) => [d.id, { id: d.id, parentId: d.parentId, branchId: d.branchId }])),
      heads: new Map(),
      branchHeads: new Map(),
      roleHeads: new Map(),
      itRoleHeads: new Map(),
      itDepartmentId: itDeptRow?.id ?? null,
    };
    for (const dept of departments) {
      const ids = [
        dept.headEmployeeId ? activeUser.get(dept.headEmployeeId) : undefined,
        ...dept.headList.map((h) => activeUser.get(h.employeeId)),
      ].filter((id): id is string => Boolean(id));
      if (ids.length) snapshot.heads.set(dept.id, [...new Set(ids)]);
    }
    for (const branch of branches) {
      const ids = [
        branch.headEmployeeId ? activeUser.get(branch.headEmployeeId) : undefined,
        ...branch.headList.map((h) => activeUser.get(h.employeeId)),
      ].filter((id): id is string => Boolean(id));
      if (ids.length) snapshot.branchHeads.set(branch.id, [...new Set(ids)]);
    }
    for (const row of roleHolders) {
      const deptId = row.user?.employee?.departmentId;
      if (!deptId) continue;
      // IT_HEAD holders count only as heads of the IT department (P3-1 scope)
      if (row.role?.name === 'IT_HEAD' && deptId !== snapshot.itDepartmentId) continue;
      snapshot.roleHeads.set(deptId, [...(snapshot.roleHeads.get(deptId) ?? []), row.userId]);
      if (row.role?.name === 'IT_HEAD') {
        snapshot.itRoleHeads.set(row.userId, true);
      }
    }
    return snapshot;
  }

  private resolve(snapshot: Snapshot, departmentId: string): string[] {
    return this.resolveWithSource(snapshot, departmentId).userIds;
  }

  private resolveWithSource(snapshot: Snapshot, departmentId: string): { userIds: string[]; source: HeadSource } {
    const first = snapshot.departments.get(departmentId);
    if (!first) return { userIds: [], source: 'NONE' };
    let cursor: Dept | undefined = first;
    for (let guard = 0; cursor && guard < 25; guard++) {
      const ids = [
        ...(snapshot.heads.get(cursor.id) ?? []),
        ...(snapshot.roleHeads.get(cursor.id) ?? []),
      ];
      if (ids.length > 0) {
        return { userIds: [...new Set(ids)], source: cursor.id === first.id ? 'DEPARTMENT' : 'PARENT' };
      }
      cursor = cursor.parentId ? snapshot.departments.get(cursor.parentId) : undefined;
    }
    const branch = first.branchId ? (snapshot.branchHeads.get(first.branchId) ?? []) : [];
    return { userIds: branch, source: branch.length ? 'BRANCH' : 'NONE' };
  }
}

interface Snapshot {
  departments: Map<string, Dept>;
  /** department id → head user ids, primary first, then backups */
  heads: Map<string, string[]>;
  /** branch id → head user ids, primary first, then backups */
  branchHeads: Map<string, string[]>;
  /** department id → active DEPARTMENT_HEAD/IT_HEAD holders based in it */
  roleHeads: Map<string, string[]>;
  /** the IT department id (name starts with "IT"), if the org has one */
  itDepartmentId?: string | null;
  /** user ids holding the IT_HEAD role (scoped to the IT department above) */
  itRoleHeads: Map<string, boolean>;
}
