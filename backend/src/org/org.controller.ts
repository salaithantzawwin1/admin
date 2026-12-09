import { Body, Controller, Delete, Get, Param, Patch, Post, Query, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { ArrayMaxSize, IsArray, IsBoolean, IsEmail, IsIn, IsOptional, IsString, MaxLength, MinLength } from 'class-validator';
import { RoleName } from '@prisma/client';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { AnyPermission, RequirePermissions } from '../auth/permissions.guard';
import { PERMISSIONS } from '../auth/permissions';
import { OrgService, Actor } from './org.service';

class BranchDto {
  @IsString() @MinLength(2) @MaxLength(16) code!: string;
  @IsString() @MinLength(2) @MaxLength(128) name!: string;
  @IsOptional() @IsString() @MaxLength(255) address?: string;
  @IsOptional() @IsString() @MaxLength(32) phone?: string;
  /** the branch head/manager — fallback approver for its departments */
  @IsOptional() @IsString() headEmployeeId?: string;
  /** up to three heads in priority order (first = primary) */
  @IsOptional() @IsArray() @ArrayMaxSize(3) @IsString({ each: true }) headEmployeeIds?: string[];
}

class BranchUpdateDto {
  @IsOptional() @IsString() @MinLength(2) @MaxLength(128) name?: string;
  @IsOptional() @IsString() @MaxLength(255) address?: string;
  @IsOptional() @IsString() @MaxLength(32) phone?: string;
  @IsOptional() @IsString() headEmployeeId?: string | null;
  @IsOptional() @IsArray() @ArrayMaxSize(3) @IsString({ each: true }) headEmployeeIds?: string[];
  @IsOptional() @IsBoolean() isActive?: boolean;
}

class DepartmentDto {
  @IsString() @MinLength(2) @MaxLength(16) code!: string;
  @IsString() @MinLength(2) @MaxLength(128) name!: string;
  @IsOptional() @IsString() branchId?: string;
  /** parent department — a sub-department such as ChanYin under Finance */
  @IsOptional() @IsString() parentId?: string;
  @IsOptional() @IsString() headEmployeeId?: string;
  /** up to three heads in priority order (first = primary) */
  @IsOptional() @IsArray() @ArrayMaxSize(3) @IsString({ each: true }) headEmployeeIds?: string[];
}

class DepartmentUpdateDto {
  @IsOptional() @IsString() @MinLength(2) @MaxLength(128) name?: string;
  // null clears the link ("no branch" / "no parent" / "no head") — @IsOptional lets null through
  @IsOptional() @IsString() branchId?: string | null;
  @IsOptional() @IsString() parentId?: string | null;
  @IsOptional() @IsString() headEmployeeId?: string | null;
  @IsOptional() @IsArray() @ArrayMaxSize(3) @IsString({ each: true }) headEmployeeIds?: string[];
  @IsOptional() @IsBoolean() isActive?: boolean;
}

class EmployeeDto {
  /** blank/omitted → the server assigns the next EMP-#### (GET employees/next-number) */
  @IsOptional() @IsString() @MinLength(4) @MaxLength(32) employeeNo?: string;
  @IsString() @MinLength(2) @MaxLength(128) fullName!: string;
  @IsOptional() @IsEmail() email?: string;
  @IsOptional() @IsString() @MaxLength(32) phone?: string;
  @IsOptional() @IsString() @MaxLength(64) position?: string;
  @IsOptional() @IsString() departmentId?: string;
  @IsOptional() @IsString() branchId?: string;
  // optional login account created together with the employee
  @IsOptional() @IsString() @MinLength(3) @MaxLength(32) username?: string;
  @IsOptional() @IsString() @MinLength(8) @MaxLength(128) password?: string;
  @IsOptional() @IsArray() @IsIn(Object.values(RoleName), { each: true }) roles?: RoleName[];
  @IsOptional() @IsIn(['LOCAL', 'AD']) authSource?: 'LOCAL' | 'AD';
  /** LOCAL account: force a new password at the first sign-in (default yes) */
  @IsOptional() @IsBoolean() mustChangePassword?: boolean;
}

class EmployeeUpdateDto {
  @IsOptional() @IsString() @MinLength(2) @MaxLength(128) fullName?: string;
  @IsOptional() @IsEmail() email?: string;
  @IsOptional() @IsString() @MaxLength(32) phone?: string;
  @IsOptional() @IsString() @MaxLength(64) position?: string;
  @IsOptional() @IsString() departmentId?: string;
  @IsOptional() @IsString() branchId?: string;
  @IsOptional() @IsIn(['ACTIVE', 'INACTIVE']) status?: 'ACTIVE' | 'INACTIVE';
  /** the linked login account: "Change password at next login" */
  @IsOptional() @IsBoolean() mustChangePassword?: boolean;
}

@ApiTags('org')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('org')
export class OrgController {
  constructor(private org: OrgService) {}

  private actor(req): Actor {
    return { userId: req.user.id, username: req.user.username };
  }

  // ----- read: department/branch pickers + directory, gated by the dedicated
  // matrix-editable read codes (org.read is a legacy catch-all held by roles
  // that must not see the directory — see migration 35) -----
  @Get('branches')
  @AnyPermission([PERMISSIONS.DEPARTMENTS_READ], [PERMISSIONS.EMPLOYEES_READ])
  branches() {
    return this.org.listBranches();
  }

  @Get('departments')
  // Dedicated departments.read controls the department lists (matrix-editable).
  // org.read was an OR-leg here but it silently granted department lists to
  // every legacy role holding it (FINANCE, PURCHASING, …) even with the
  // matrix's Departments group unticked — same bypass class as the suppliers fix.
  @RequirePermissions(PERMISSIONS.DEPARTMENTS_READ)
  departments() {
    return this.org.listDepartments();
  }

  @Get('employees')
  // Dedicated employees.read controls the directory (matrix-editable).
  // org.read was an OR-leg here, so roles like FINANCE (legacy org.read seed)
  // saw the full employee list despite Employees being unticked in the matrix.
  @RequirePermissions(PERMISSIONS.EMPLOYEES_READ)
  employees(
    @Query('page') page?: string,
    @Query('pageSize') pageSize?: string,
    @Query('departmentId') departmentId?: string,
    @Query('q') q?: string,
    @Query('status') status?: string,
  ) {
    return this.org.listEmployees(
      // NaN from a hand-typed ?page= would otherwise reach Prisma as skip: NaN
      Math.max(1, Number(page) || 1),
      Math.min(100, Math.max(1, Number(pageSize) || 25)),
      departmentId || undefined,
      // a blank box is "no search", not "match everything"
      q?.trim() || undefined,
      status === 'ACTIVE' || status === 'INACTIVE' ? status : undefined,
    );
  }

  // ----- write: SYSTEM_ADMIN or ADMINISTRATION -----
  @RequirePermissions(PERMISSIONS.ORG_MANAGE)
  @Post('branches')
  createBranch(@Req() req, @Body() dto: BranchDto) {
    return this.org.createBranch(dto, this.actor(req));
  }

  @RequirePermissions(PERMISSIONS.ORG_MANAGE)
  @Patch('branches/:id')
  updateBranch(@Req() req, @Param('id') id: string, @Body() dto: BranchUpdateDto) {
    return this.org.updateBranch(id, dto, this.actor(req));
  }

  @AnyPermission([PERMISSIONS.ORG_MANAGE], [PERMISSIONS.DEPARTMENTS_MANAGE])
  @Post('departments')
  createDepartment(@Req() req, @Body() dto: DepartmentDto) {
    return this.org.createDepartment(dto, this.actor(req));
  }

  @AnyPermission([PERMISSIONS.ORG_MANAGE], [PERMISSIONS.DEPARTMENTS_MANAGE])
  @Patch('departments/:id')
  updateDepartment(@Req() req, @Param('id') id: string, @Body() dto: DepartmentUpdateDto) {
    return this.org.updateDepartment(id, dto, this.actor(req));
  }

  /** The number the next New Employee would receive — the dialog shows it as the auto value. */
  @AnyPermission([PERMISSIONS.ORG_MANAGE], [PERMISSIONS.EMPLOYEES_MANAGE])
  @Get('employees/next-number')
  nextEmployeeNo() {
    return this.org.nextEmployeeNo();
  }

  @AnyPermission([PERMISSIONS.ORG_MANAGE], [PERMISSIONS.EMPLOYEES_MANAGE])
  @Post('employees')
  createEmployee(@Req() req, @Body() dto: EmployeeDto) {
    return this.org.createEmployee(dto, this.actor(req));
  }

  @AnyPermission([PERMISSIONS.ORG_MANAGE], [PERMISSIONS.EMPLOYEES_MANAGE])
  @Patch('employees/:id')
  updateEmployee(@Req() req, @Param('id') id: string, @Body() dto: EmployeeUpdateDto) {
    return this.org.updateEmployee(id, dto, this.actor(req));
  }

  @AnyPermission([PERMISSIONS.ORG_MANAGE], [PERMISSIONS.EMPLOYEES_MANAGE])
  @Post('employees/:id/login')
  linkLogin(@Req() req, @Param('id') id: string, @Body() dto: { userId?: string; username?: string; password?: string; roles?: RoleName[]; authSource?: 'LOCAL' | 'AD' }) {
    return this.org.linkLogin(id, dto, this.actor(req));
  }

  /** Remove the employee ↔ user link (the account itself is kept on the Users page). */
  @AnyPermission([PERMISSIONS.ORG_MANAGE], [PERMISSIONS.EMPLOYEES_MANAGE])
  @Delete('employees/:id/login')
  unlinkLogin(@Req() req, @Param('id') id: string) {
    return this.org.unlinkLogin(id, this.actor(req));
  }

  @RequirePermissions(PERMISSIONS.ORG_MANAGE)
  @Get('employees/:id/roles')
  employeeRoles(@Param('id') id: string) {
    return this.org.employeeRoles(id);
  }

  @RequirePermissions(PERMISSIONS.ORG_MANAGE)
  @Patch('employees/:id/roles')
  setEmployeeRoles(@Req() req, @Param('id') id: string, @Body() dto: { roles: RoleName[] }) {
    return this.org.setEmployeeRoles(id, dto.roles ?? [], this.actor(req));
  }

  @RequirePermissions(PERMISSIONS.ORG_MANAGE)
  @Delete('branches/:id')
  deleteBranch(@Req() req, @Param('id') id: string) {
    return this.org.deleteBranch(id, this.actor(req));
  }

  @AnyPermission([PERMISSIONS.ORG_MANAGE], [PERMISSIONS.DEPARTMENTS_MANAGE])
  @Delete('departments/:id')
  deleteDepartment(@Req() req, @Param('id') id: string) {
    return this.org.deleteDepartment(id, this.actor(req));
  }

  @AnyPermission([PERMISSIONS.ORG_MANAGE], [PERMISSIONS.EMPLOYEES_MANAGE])
  @Delete('employees/:id')
  deleteEmployee(@Req() req, @Param('id') id: string) {
    return this.org.deleteEmployee(id, this.actor(req));
  }
}
