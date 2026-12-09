import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.module';

/** Only the department fields the head walk needs. */
interface Dept {
  id: string;
  parentId: string | null;
  branchId: string | null;
  headEmployeeId: string | null;
}

/**
 * Who may sign as the head of a department.
 *
 * Departments form a tree (Finance → ChanYin, Mining). A request is signed by
 * the head of its own department. If that department has no usable head, the
 * nearest parent department with a head signs, and a branch head is the last
 * fallback. A chosen head does not need the DEPARTMENT_HEAD role.
 *
 * The rule lives here only, so approvals, the approval inbox and car-request
 * acknowledgement can never disagree about who a head is.
 */
@Injectable()
export class DepartmentHeadsService {
  constructor(private prisma: PrismaService) {}

  /** Active users who may sign for this department (nearest head wins). */
  async headUserIds(departmentId: string): Promise<string[]> {
    const snapshot = await this.load();
    return this.resolve(snapshot, departmentId);
  }

  /** Departments this user is the resolved head of — the exact inbox scope. */
  async headDepartmentIds(userId: string): Promise<string[]> {
    const snapshot = await this.load();
    return [...snapshot.departments.keys()].filter((id) => this.resolve(snapshot, id).includes(userId));
  }

  /**
   * One read of the whole tree: every department, the configured heads, the
   * DEPARTMENT_HEAD role holders and the branch heads. A few dozen rows, so a
   * single snapshot per call costs less than walking the tree query by query.
   */
  private async load(): Promise<Snapshot> {
    const [departments, branches] = await Promise.all([
      this.prisma.department.findMany({
        select: { id: true, parentId: true, branchId: true, headEmployeeId: true },
      }),
      this.prisma.branch.findMany({
        select: { id: true, headEmployee: { select: { userId: true, user: { select: { status: true } } } } },
      }),
    ]);
    const headEmployeeIds = departments.map((d) => d.headEmployeeId).filter((id): id is string => Boolean(id));
    const noHeads: { id: string; userId: string | null; user: { status: string } | null }[] = [];
    const [heads, roleHolders] = await Promise.all([
      headEmployeeIds.length
        ? this.prisma.employee.findMany({
            where: { id: { in: headEmployeeIds }, userId: { not: null } },
            select: { id: true, userId: true, user: { select: { status: true } } },
          })
        : noHeads,
      this.prisma.userRole.findMany({
        where: { role: { name: 'DEPARTMENT_HEAD' }, user: { status: 'ACTIVE' } },
        select: { userId: true, user: { select: { employee: { select: { departmentId: true } } } } },
      }),
    ]);

    const snapshot: Snapshot = {
      departments: new Map(departments.map((d) => [d.id, d])),
      chosenHead: new Map(),
      roleHeads: new Map(),
      branchHead: new Map(),
    };
    const employeeHead = new Map(
      heads.filter((h) => h.userId && h.user?.status === 'ACTIVE').map((h) => [h.id, h.userId as string]),
    );
    for (const dept of departments) {
      const userId = dept.headEmployeeId ? employeeHead.get(dept.headEmployeeId) : undefined;
      if (userId) snapshot.chosenHead.set(dept.id, userId);
    }
    for (const row of roleHolders) {
      const deptId = row.user?.employee?.departmentId;
      if (!deptId) continue;
      snapshot.roleHeads.set(deptId, [...(snapshot.roleHeads.get(deptId) ?? []), row.userId]);
    }
    for (const branch of branches) {
      const head = branch.headEmployee;
      if (head?.userId && head.user?.status === 'ACTIVE') snapshot.branchHead.set(branch.id, head.userId);
    }
    return snapshot;
  }

  private resolve(snapshot: Snapshot, departmentId: string): string[] {
    const first = snapshot.departments.get(departmentId);
    if (!first) return [];
    let cursor: Dept | undefined = first;
    for (let guard = 0; cursor && guard < 25; guard++) {
      const ids: string[] = [];
      const chosen = snapshot.chosenHead.get(cursor.id);
      if (chosen) ids.push(chosen);
      ids.push(...(snapshot.roleHeads.get(cursor.id) ?? []));
      if (ids.length > 0) return [...new Set(ids)];
      cursor = cursor.parentId ? snapshot.departments.get(cursor.parentId) : undefined;
    }
    const branchHead = first.branchId ? snapshot.branchHead.get(first.branchId) : undefined;
    return branchHead ? [branchHead] : [];
  }
}

interface Snapshot {
  departments: Map<string, Dept>;
  /** department id → the configured head's user id (active only) */
  chosenHead: Map<string, string>;
  /** department id → active DEPARTMENT_HEAD holders based in it */
  roleHeads: Map<string, string[]>;
  /** branch id → the branch head's user id (active only) */
  branchHead: Map<string, string>;
}
