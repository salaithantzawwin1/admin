import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.module';

/** One department row, only the fields the head resolution walks. */
interface DeptLite {
  id: string;
  name: string;
  parentId: string | null;
  branchId: string | null;
  headEmployeeId: string | null;
}

/**
 * Who heads a department, and which departments a person heads.
 *
 * Departments form a tree (Finance → ChanYin, Mining). A request is approved
 * by the head of its own department. If that department has no head, the
 * nearest parent department with a head signs instead, and a branch head is
 * the last fallback. The same rules therefore serve workflow approvals, the
 * approval inbox, car-request acknowledgement and any future approver steps —
 * one place to change, every flow follows.
 */
@Injectable()
export class DepartmentHeadsService {
  constructor(private prisma: PrismaService) {}

  /** The department and each parent above it (child → root). */
  async chain(departmentId: string): Promise<DeptLite[]> {
    const out: DeptLite[] = [];
    let cursor: string | null | undefined = departmentId;
    for (let guard = 0; cursor && guard < 25; guard++) {
      const row: DeptLite | null = await this.prisma.department.findUnique({
        where: { id: cursor },
        select: { id: true, name: true, parentId: true, branchId: true, headEmployeeId: true },
      });
      if (!row) break;
      out.push(row);
      cursor = row.parentId;
    }
    return out;
  }

  /** The department plus every department below it. */
  async subtreeIds(departmentId: string): Promise<string[]> {
    const all = await this.allDepartments();
    const byParent = new Map<string | null, DeptLite[]>();
    for (const d of all) {
      const key = d.parentId;
      byParent.set(key, [...(byParent.get(key) ?? []), d]);
    }
    const out: string[] = [];
    const walk = (id: string) => {
      if (out.includes(id)) return;
      out.push(id);
      for (const child of byParent.get(id) ?? []) walk(child.id);
    };
    walk(departmentId);
    return out;
  }

  /**
   * Active users who may sign for this department:
   * the configured head of the nearest department in the parent chain that
   * has one, plus active DEPARTMENT_HEAD holders based in that department.
   * If the chain has no head at all, the branch head is the fallback.
   */
  async headUserIds(departmentId: string): Promise<string[]> {
    const chain = await this.chain(departmentId);
    for (const dept of chain) {
      const ids: string[] = [];
      if (dept.headEmployeeId) {
        const head = await this.prisma.employee.findUnique({
          where: { id: dept.headEmployeeId },
          select: { userId: true, user: { select: { status: true } } },
        });
        if (head?.userId && head.user?.status === 'ACTIVE') ids.push(head.userId);
      }
      const holders = await this.prisma.userRole.findMany({
        where: {
          role: { name: 'DEPARTMENT_HEAD' },
          user: { status: 'ACTIVE', employee: { departmentId: dept.id } },
        },
        select: { userId: true },
      });
      ids.push(...holders.map((h) => h.userId));
      if (ids.length > 0) return [...new Set(ids)];
    }
    const branchHead = chain[0]?.branchId ? await this.branchHeadUserIds(chain[0].branchId) : [];
    return branchHead;
  }

  /** Can this user sign as the head of this department? */
  async canHead(userId: string, departmentId: string): Promise<boolean> {
    return (await this.headUserIds(departmentId)).includes(userId);
  }

  /** Departments this user heads: their own department's subtree, departments
   * they are the configured head of, and every department of a branch they head. */
  async scopeDepartmentIds(userId: string): Promise<string[]> {
    const employees = await this.prisma.employee.findMany({
      where: { userId },
      select: {
        departmentId: true,
        headedDepartments: { select: { id: true } },
        headedBranches: { select: { id: true } },
      },
    });
    const out = new Set<string>();
    for (const emp of employees) {
      if (emp.departmentId) for (const id of await this.subtreeIds(emp.departmentId)) out.add(id);
      for (const d of emp.headedDepartments) for (const id of await this.subtreeIds(d.id)) out.add(id);
      for (const b of emp.headedBranches) {
        const depts = await this.prisma.department.findMany({ where: { branchId: b.id }, select: { id: true } });
        for (const d of depts) out.add(d.id);
      }
    }
    return [...out];
  }

  async branchHeadUserIds(branchId: string): Promise<string[]> {
    const branch = await this.prisma.branch.findUnique({
      where: { id: branchId },
      select: { headEmployee: { select: { userId: true, user: { select: { status: true } } } } },
    });
    const head = branch?.headEmployee;
    return head?.userId && head.user?.status === 'ACTIVE' ? [head.userId] : [];
  }

  private async allDepartments(): Promise<DeptLite[]> {
    return this.prisma.department.findMany({
      select: { id: true, name: true, parentId: true, branchId: true, headEmployeeId: true },
    });
  }
}
