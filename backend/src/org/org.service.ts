import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import * as bcrypt from 'bcryptjs';
import { Prisma, RoleName } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.module';
import { AuditService } from '../audit/audit.service';
import { assertStrongPassword } from '../util/password-policy';
import { nextEmployeeNo as computeNextEmployeeNo } from './employee-no';

/** Unusable bcrypt hash — AD accounts never authenticate with a local password. */
const AD_UNUSABLE_HASH = '$2a$10$disabled$account$uses$ad$auth$0000000000000000000000';

@Injectable()
export class OrgService {
  constructor(private prisma: PrismaService, private audit: AuditService) {}

  // ---------- Branches ----------
  listBranches() {
    return this.prisma.branch.findMany({
      orderBy: { code: 'asc' },
      include: {
        headEmployee: { select: { id: true, fullName: true } },
        headList: { orderBy: [{ priority: 'asc' }, { createdAt: 'asc' }], include: { employee: { select: { id: true, fullName: true } } } },
      },
    });
  }

  async createBranch(data: { code: string; name: string; address?: string; phone?: string; headEmployeeId?: string; headEmployeeIds?: string[] }, actor: Actor) {
    const { headEmployeeIds, ...rest } = data;
    const ids = headEmployeeIds ? await this.cleanHeadIds(headEmployeeIds) : rest.headEmployeeId ? await this.cleanHeadIds([rest.headEmployeeId]) : [];
    const branch = await this.prisma.$transaction(async (tx) => {
      const created = await tx.branch.create({ data: { ...rest, headEmployeeId: ids[0] ?? null } });
      for (let i = 1; i < ids.length; i++) {
        await tx.branchHead.create({ data: { branchId: created.id, employeeId: ids[i], priority: i + 1 } });
      }
      return created;
    });
    await this.audit.log({ ...actor, action: 'BRANCH_CREATED', module: 'ORG', recordId: branch.id, newValue: { ...data, headEmployeeIds: ids } });
    return branch;
  }

  async updateBranch(id: string, data: { name?: string; address?: string; phone?: string; headEmployeeId?: string | null; headEmployeeIds?: string[]; isActive?: boolean }, actor: Actor) {
    const old = await this.mustFindBranch(id);
    const { headEmployeeIds, ...rest } = data;
    const ids = headEmployeeIds ? await this.cleanHeadIds(headEmployeeIds) : undefined;
    if (rest.headEmployeeId) await this.mustFindEmployee(rest.headEmployeeId);
    const branch = await this.prisma.$transaction(async (tx) => {
      const updated = await tx.branch.update({ where: { id }, data: ids ? { ...rest, headEmployeeId: ids[0] ?? null } : rest });
      if (ids) {
        await tx.branchHead.deleteMany({ where: { branchId: id } });
        for (let i = 1; i < ids.length; i++) {
          await tx.branchHead.create({ data: { branchId: id, employeeId: ids[i], priority: i + 1 } });
        }
      } else if (rest.headEmployeeId) {
        // the same person cannot be both primary and backup
        await tx.branchHead.deleteMany({ where: { branchId: id, employeeId: rest.headEmployeeId } });
      }
      return updated;
    });
    await this.audit.log({ ...actor, action: 'BRANCH_UPDATED', module: 'ORG', recordId: id, oldValue: old, newValue: data });
    return branch;
  }

  // ---------- Departments ----------
  listDepartments() {
    return this.prisma.department.findMany({
      orderBy: { code: 'asc' },
      include: {
        branch: true,
        parent: { select: { id: true, code: true, name: true } },
        headEmployee: true,
        headList: { orderBy: [{ priority: 'asc' }, { createdAt: 'asc' }], include: { employee: { select: { id: true, fullName: true } } } },
        _count: { select: { employees: true, children: true } },
      },
    });
  }

  async createDepartment(data: { code: string; name: string; branchId?: string; parentId?: string; headEmployeeId?: string; headEmployeeIds?: string[] }, actor: Actor) {
    const { headEmployeeIds, ...rest } = data;
    if (rest.parentId) await this.mustFindDepartment(rest.parentId);
    const ids = headEmployeeIds ? await this.cleanHeadIds(headEmployeeIds) : rest.headEmployeeId ? await this.cleanHeadIds([rest.headEmployeeId]) : [];
    const dept = await this.prisma.$transaction(async (tx) => {
      const created = await tx.department.create({ data: { ...rest, headEmployeeId: ids[0] ?? null } });
      for (let i = 1; i < ids.length; i++) {
        await tx.departmentHead.create({ data: { departmentId: created.id, employeeId: ids[i], priority: i + 1 } });
      }
      return created;
    });
    await this.audit.log({ ...actor, action: 'DEPARTMENT_CREATED', module: 'ORG', recordId: dept.id, newValue: { ...data, headEmployeeIds: ids } });
    return dept;
  }

  async updateDepartment(id: string, data: { name?: string; branchId?: string | null; parentId?: string | null; headEmployeeId?: string | null; headEmployeeIds?: string[]; isActive?: boolean }, actor: Actor) {
    const old = await this.mustFindDepartment(id);
    const { headEmployeeIds, ...rest } = data;
    const ids = headEmployeeIds ? await this.cleanHeadIds(headEmployeeIds) : undefined;
    // binding a head that does not exist would only fail later, in Prisma
    if (rest.headEmployeeId) await this.mustFindEmployee(rest.headEmployeeId);
    if (rest.parentId) {
      await this.mustFindDepartment(rest.parentId);
      await this.assertNotDescendant(id, rest.parentId);
    }
    const dept = await this.prisma.$transaction(async (tx) => {
      const updated = await tx.department.update({ where: { id }, data: ids ? { ...rest, headEmployeeId: ids[0] ?? null } : rest });
      if (ids) {
        await tx.departmentHead.deleteMany({ where: { departmentId: id } });
        for (let i = 1; i < ids.length; i++) {
          await tx.departmentHead.create({ data: { departmentId: id, employeeId: ids[i], priority: i + 1 } });
        }
      } else if (rest.headEmployeeId) {
        // the same person cannot be both primary and backup
        await tx.departmentHead.deleteMany({ where: { departmentId: id, employeeId: rest.headEmployeeId } });
      }
      return updated;
    });
    await this.audit.log({ ...actor, action: 'DEPARTMENT_UPDATED', module: 'ORG', recordId: id, oldValue: old, newValue: data });
    return dept;
  }

  /** At most three heads, no duplicates, every employee must exist. */
  private async cleanHeadIds(ids: string[]): Promise<string[]> {
    const clean = [...new Set(ids.filter(Boolean))];
    if (clean.length > 3) throw new BadRequestException('A department or branch can have at most 3 heads');
    for (const id of clean) await this.mustFindEmployee(id);
    return clean;
  }

  /** A department may not become its own parent or sit below one of its children. */
  private async assertNotDescendant(id: string, parentId: string) {
    if (id === parentId) throw new BadRequestException('A department cannot be its own parent');
    let cursor: string | null = parentId;
    for (let guard = 0; cursor && guard < 50; guard++) {
      if (cursor === id) throw new BadRequestException('A department cannot sit under its own sub-department');
      const row: { parentId: string | null } | null = await this.prisma.department.findUnique({ where: { id: cursor }, select: { parentId: true } });
      cursor = row?.parentId ?? null;
    }
  }

  // ---------- Employees ----------
  async listEmployees(
    page = 1,
    pageSize = 25,
    departmentId?: string,
    q?: string,
    status?: 'ACTIVE' | 'INACTIVE',
  ) {
    // Every filter is applied in SQL across the WHOLE directory, not the loaded
    // page — otherwise a match on page 2 would read as "no results" and any
    // record past the page size would be unreachable from the UI.
    // Role names are an enum, so "dept head" cannot be matched with contains:
    // readable labels map back to the enum values the directory stores.
    const qLower = (q ?? '').toLowerCase();
    const ROLE_ALIASES: [string, RoleName][] = [
      ['system admin', 'SYSTEM_ADMIN'],
      ['administration', 'ADMINISTRATION'],
      ['department head', 'DEPARTMENT_HEAD'],
      ['dept head', 'DEPARTMENT_HEAD'],
      ['purchasing', 'PURCHASING'],
      ['finance', 'FINANCE'],
      ['management', 'MANAGEMENT'],
      ['maintenance', 'MAINTENANCE_COORDINATOR'],
      ['employee', 'EMPLOYEE'],
    ];
    const roleHits = qLower
      ? ROLE_ALIASES.filter(([label]) => label.includes(qLower)).map(([, role]) => role)
      : [];
    const where: Prisma.EmployeeWhereInput = {
      ...(departmentId ? { departmentId } : {}),
      ...(status ? { status } : {}),
      ...(q
        ? {
            OR: [
              { employeeNo: { contains: q, mode: 'insensitive' } },
              { fullName: { contains: q, mode: 'insensitive' } },
              { position: { contains: q, mode: 'insensitive' } },
              { email: { contains: q, mode: 'insensitive' } },
              { phone: { contains: q, mode: 'insensitive' } },
              { department: { name: { contains: q, mode: 'insensitive' } } },
              { branch: { name: { contains: q, mode: 'insensitive' } } },
              { user: { username: { contains: q, mode: 'insensitive' } } },
              ...(roleHits.length > 0
                ? [{ user: { userRoles: { some: { role: { name: { in: roleHits } } } } } }]
                : []),
            ],
          }
        : {}),
    };
    const [items, total] = await this.prisma.$transaction([
      this.prisma.employee.findMany({
        where,
        orderBy: { employeeNo: 'asc' },
        skip: (page - 1) * pageSize,
        take: pageSize,
        include: { department: true, branch: true, user: { select: { username: true, mustChangePassword: true, userRoles: { select: { role: { select: { name: true } } } } } } },
      }),
      this.prisma.employee.count({ where }),
    ]);
    return {
      items: items.map((e) => ({
        ...e,
        roles: e.user?.userRoles?.map((ur) => ur.role.name) ?? [],
        user: e.user ? { username: e.user.username, mustChangePassword: e.user.mustChangePassword } : null,
      })),
      total, page, pageSize,
    };
  }

  /** Every existing number — the source for the next auto value. */
  private async allEmployeeNos(): Promise<string[]> {
    const rows = await this.prisma.employee.findMany({ select: { employeeNo: true } });
    return rows.map((r) => r.employeeNo);
  }

  /** The number the next New Employee would get (EMP-0015 exists → EMP-0016). */
  async nextEmployeeNo() {
    return { employeeNo: computeNextEmployeeNo(await this.allEmployeeNos()) };
  }

  /**
   * Create an employee, optionally creating the linked login account in
   * the same transaction (A: Employee + login in one step).
   */
  async createEmployee(data: {
    /** blank → the next free EMP-#### (see nextEmployeeNo) */
    employeeNo?: string; fullName: string; email?: string; phone?: string; position?: string;
    departmentId?: string; branchId?: string;
    // login account (optional) — LOCAL validates the password here, AD delegates it to the directory
    username?: string; password?: string; roles?: RoleName[]; authSource?: 'LOCAL' | 'AD';
    /** LOCAL account: force a new password at the first sign-in (default yes) */
    mustChangePassword?: boolean;
  }, actor: Actor) {
    const wantsLogin = !!data.username;
    // no number typed → the next free one, so HR never has to look it up
    const typedNo = data.employeeNo?.trim();
    const employeeNo = typedNo || computeNextEmployeeNo(await this.allEmployeeNos());
    if (await this.prisma.employee.findUnique({ where: { employeeNo } })) {
      throw new ConflictException(
        typedNo
          ? `Employee No ${employeeNo} is already used`
          : `Employee No ${employeeNo} was just taken — press Create again`,
      );
    }
    const isAd = data.authSource === 'AD';
    if (wantsLogin && !isAd && !data.password) {
      throw new BadRequestException('Password is required for a local account');
    }
    if (wantsLogin && !isAd) assertStrongPassword(data.password);
    if (wantsLogin && (!data.roles || data.roles.length === 0)) {
      throw new BadRequestException('Select at least one role for the login account');
    }
    if (wantsLogin) {
      const exists = await this.prisma.user.findUnique({ where: { username: data.username! } });
      if (exists) throw new ConflictException('Username already exists');
    }

    const employee = await this.prisma.$transaction(async (tx) => {
      let userId: string | undefined;
      if (wantsLogin) {
        const user = await tx.user.create({
          data: {
            username: data.username!,
            fullName: data.fullName,
            email: data.email,
            passwordHash: isAd ? AD_UNUSABLE_HASH : await bcrypt.hash(data.password!, 10),
            passwordChangedAt: isAd ? null : new Date(),
            authSource: isAd ? 'AD' : 'LOCAL',
            // an administrator set this password: its owner replaces it at sign-in
            mustChangePassword: !isAd && data.mustChangePassword !== false,
            userRoles: { create: (data.roles ?? []).map((name) => ({ role: { connect: { name } } })) },
          },
        });
        userId = user.id;
      }
      return tx.employee.create({
        data: {
          employeeNo,
          fullName: data.fullName,
          email: data.email,
          phone: data.phone,
          position: data.position,
          departmentId: data.departmentId,
          branchId: data.branchId,
          userId,
        },
      });
    });

    await this.audit.log({
      ...actor, action: 'EMPLOYEE_CREATED', module: 'ORG', recordId: employee.id,
      newValue: { ...data, password: undefined },
    });
    return employee;
  }

  /**
   * Attach a login account to an existing employee (Edit modal).
   *
   * Two modes:
   * - `userId` given → link an EXISTING user account (e.g. one created on the
   *   Users page) — the missing half of the Link-User CRUD.
   * - otherwise create a NEW account (username/password/authSource required).
   */
  async linkLogin(id: string, data: { userId?: string; username?: string; password?: string; roles?: RoleName[]; authSource?: 'LOCAL' | 'AD' }, actor: Actor) {
    const employee = await this.prisma.employee.findUnique({ where: { id }, include: { user: true } });
    if (!employee) throw new NotFoundException('Employee not found');
    if (employee.user) throw new ConflictException('Employee already has a login account');

    // ---- mode A: link an existing user ----
    if (data.userId) {
      if (data.username) throw new BadRequestException('Pick either an existing user or a new username, not both');
      const target = await this.prisma.user.findUnique({ where: { id: data.userId }, include: { employee: true } });
      if (!target) throw new NotFoundException('User not found');
      if (target.employee) throw new ConflictException(`User "${target.username}" is already linked to employee ${target.employee.employeeNo}`);
      await this.prisma.employee.update({ where: { id }, data: { userId: target.id } });
      await this.audit.log({
        ...actor, action: 'EMPLOYEE_LOGIN_LINKED', module: 'ORG', recordId: id,
        newValue: { linkedUserId: target.id, username: target.username, existing: true },
      });
      return this.employeeRoles(id);
    }

    // ---- mode B: create a new account and link it ----
    const username = data.username ?? '';
    if (username.length < 3) throw new BadRequestException('Username is required');
    if (!data.roles || data.roles.length === 0) {
      throw new BadRequestException('Select at least one role');
    }
    const isAd = data.authSource === 'AD';
    if (!isAd && !data.password) {
      throw new BadRequestException('Password is required for a local account');
    }
    if (!isAd) assertStrongPassword(data.password);
    const exists = await this.prisma.user.findUnique({ where: { username } });
    if (exists) throw new ConflictException('Username already exists');

    await this.prisma.$transaction(async (tx) => {
      const user = await tx.user.create({
        data: {
          username,
          fullName: employee.fullName,
          email: employee.email ?? undefined,
          passwordHash: isAd ? AD_UNUSABLE_HASH : await bcrypt.hash(data.password!, 10),
          passwordChangedAt: isAd ? null : new Date(),
          authSource: isAd ? 'AD' : 'LOCAL',
          // an administrator set this password: its owner replaces it at sign-in
          mustChangePassword: !isAd,
          userRoles: { create: data.roles!.map((name) => ({ role: { connect: { name } } })) },
        },
      });
      await tx.employee.update({ where: { id }, data: { userId: user.id } });
    });

    await this.audit.log({
      ...actor, action: 'EMPLOYEE_LOGIN_LINKED', module: 'ORG', recordId: id,
      newValue: { username, roles: data.roles },
    });
    return this.employeeRoles(id);
  }

  /**
   * Remove the employee ↔ user link — the Link-User Delete (un CRUD မပါတဲ့ အပိုင်း).
   * The login account itself is NOT deleted (it may hold workflow history);
   * it simply becomes a standalone account on the Users page.
   */
  async unlinkLogin(id: string, actor: Actor) {
    const employee = await this.prisma.employee.findUnique({ where: { id }, include: { user: true } });
    if (!employee) throw new NotFoundException('Employee not found');
    if (!employee.user) throw new BadRequestException('This employee has no linked login account');
    const username = employee.user.username;
    const userId = employee.user.id;
    await this.prisma.employee.update({ where: { id }, data: { userId: null } });
    await this.audit.log({
      ...actor, action: 'EMPLOYEE_LOGIN_UNLINKED', module: 'ORG', recordId: id,
      oldValue: { userId, username },
      newValue: { username },
    });
    return { success: true, username };
  }

  /** Read the linked user's roles (for the Employee page role column). */
  async employeeRoles(id: string) {
    const employee = await this.prisma.employee.findUnique({
      where: { id },
      include: { user: { include: { userRoles: { select: { role: { select: { name: true } } } } } } },
    });
    if (!employee) throw new NotFoundException('Employee not found');
    return {
      employeeId: id,
      username: employee.user?.username,
      roles: employee.user?.userRoles.map((ur) => ur.role.name) ?? [],
      mustChangePassword: employee.user?.mustChangePassword ?? false,
    };
  }

  /** Replace the linked user's roles (role chips on the Employee page). */
  async setEmployeeRoles(id: string, roles: RoleName[], actor: Actor) {
    const employee = await this.prisma.employee.findUnique({
      where: { id },
      include: { user: { include: { userRoles: { select: { role: { select: { name: true } } } } } } },
    });
    if (!employee) throw new NotFoundException('Employee not found');
    if (!employee.user) throw new BadRequestException('This employee has no login account');

    const oldRoles = employee.user.userRoles.map((ur) => ur.role.name);
    await this.prisma.$transaction([
      this.prisma.userRole.deleteMany({ where: { userId: employee.user.id } }),
      ...roles.map((name) =>
        this.prisma.userRole.create({
          data: { user: { connect: { id: employee.user!.id } }, role: { connect: { name } } },
        })),
    ]);
    await this.audit.log({
      ...actor, action: 'EMPLOYEE_ROLES_UPDATED', module: 'ORG', recordId: id,
      oldValue: { roles: oldRoles },
      newValue: { roles },
    });
    return this.employeeRoles(id);
  }

  async updateEmployee(id: string, data: {
    fullName?: string; email?: string; phone?: string; position?: string;
    departmentId?: string; branchId?: string; status?: 'ACTIVE' | 'INACTIVE';
    /** the linked login account: force / drop the next-login password change */
    mustChangePassword?: boolean;
  }, actor: Actor) {
    const old = await this.mustFindEmployee(id);
    // the flag belongs to the user row, not the employee row
    const { mustChangePassword, ...employeeData } = data;
    // keep the linked account's name/email in sync with the employee master record
    const sync: { fullName?: string; email?: string | null } = {};
    if (data.fullName && data.fullName !== old.fullName) sync.fullName = data.fullName;
    if (data.email !== undefined && data.email !== old.email) sync.email = data.email || null;
    const employee = await this.prisma.$transaction(async (tx) => {
      const updated = await tx.employee.update({ where: { id }, data: employeeData });
      if (updated.userId && Object.keys(sync).length > 0) {
        await tx.user.update({ where: { id: updated.userId }, data: sync }).catch(() => undefined);
      }
      if (updated.userId && mustChangePassword !== undefined) {
        await tx.user.update({ where: { id: updated.userId }, data: { mustChangePassword } });
      }
      return updated;
    });
    await this.audit.log({ ...actor, action: 'EMPLOYEE_UPDATED', module: 'ORG', recordId: id, oldValue: old, newValue: data });
    return employee;
  }

  // ---------- Deletes (with referential-integrity protection) ----------

  async deleteBranch(id: string, actor: Actor) {
    const branch = await this.mustFindBranch(id);
    const [depts, employees] = await Promise.all([
      this.prisma.department.count({ where: { branchId: id } }),
      this.prisma.employee.count({ where: { branchId: id } }),
    ]);
    if (depts > 0 || employees > 0) {
      throw new ConflictException(
        `Branch has ${depts} department(s) and ${employees} employee(s) — reassign or deactivate instead.`,
      );
    }
    await this.prisma.branch.delete({ where: { id } });
    await this.audit.log({ ...actor, action: 'BRANCH_DELETED', module: 'ORG', recordId: id, oldValue: { code: branch.code }, severity: 'WARNING' });
    return { success: true };
  }

  async deleteDepartment(id: string, actor: Actor) {
    const dept = await this.mustFindDepartment(id);
    const [employees, requests, children] = await Promise.all([
      this.prisma.employee.count({ where: { departmentId: id } }),
      this.prisma.requestDocument.count({ where: { departmentId: id } }),
      this.prisma.department.count({ where: { parentId: id } }),
    ]);
    if (employees > 0 || requests > 0 || children > 0) {
      throw new ConflictException(
        `Department has ${employees} employee(s), ${requests} request(s) and ${children} sub-department(s) — reassign or deactivate instead.`,
      );
    }
    await this.prisma.department.delete({ where: { id } });
    await this.audit.log({ ...actor, action: 'DEPARTMENT_DELETED', module: 'ORG', recordId: id, oldValue: { code: dept.code }, severity: 'WARNING' });
    return { success: true };
  }

  async deleteEmployee(id: string, actor: Actor) {
    const employee = await this.mustFindEmployee(id);
    const requests = employee.userId
      ? await this.prisma.requestDocument.count({ where: { requesterId: employee.userId } })
      : 0;
    const [heads, branches, backupHeads] = await Promise.all([
      this.prisma.department.count({ where: { headEmployeeId: id } }),
      this.prisma.branch.count({ where: { headEmployeeId: id } }),
      this.prisma.departmentHead.count({ where: { employeeId: id } }).then(async (n) => n + await this.prisma.branchHead.count({ where: { employeeId: id } })),
    ]);
    if (requests > 0 || heads > 0 || branches > 0 || backupHeads > 0) {
      throw new ConflictException(
        `Employee has ${requests} request(s) or heads ${heads} department(s) / ${branches} branch(es) — set INACTIVE instead.`,
      );
    }
    await this.prisma.employee.delete({ where: { id } });
    await this.audit.log({ ...actor, action: 'EMPLOYEE_DELETED', module: 'ORG', recordId: id, oldValue: { employeeNo: employee.employeeNo }, severity: 'WARNING' });
    return { success: true };
  }

  // ---------- helpers ----------
  private async mustFindBranch(id: string) {
    const b = await this.prisma.branch.findUnique({ where: { id } });
    if (!b) throw new NotFoundException('Branch not found');
    return b;
  }

  private async mustFindDepartment(id: string) {
    const d = await this.prisma.department.findUnique({ where: { id } });
    if (!d) throw new NotFoundException('Department not found');
    return d;
  }

  private async mustFindEmployee(id: string) {
    const e = await this.prisma.employee.findUnique({ where: { id } });
    if (!e) throw new NotFoundException('Employee not found');
    return e;
  }
}

export interface Actor {
  userId: string;
  username: string;
}
