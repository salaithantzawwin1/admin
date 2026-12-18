import { Body, Controller, Delete, Get, Param, ParseIntPipe, Patch, Post, Query, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { IsArray, IsBoolean, IsEmail, IsIn, IsOptional, IsString, MaxLength, MinLength } from 'class-validator';
import { RoleName, UserStatus } from '@prisma/client';
import { UsersService } from './users.service';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { Roles } from '../auth/roles.decorator';
import { RequirePermissions } from '../auth/permissions.guard';
import { PERMISSIONS } from '../auth/permissions';

export class CreateUserDto {
  @IsString() @MinLength(3) @MaxLength(64) username!: string;
  @IsString() @MinLength(10) @MaxLength(128) password!: string;
  @IsString() @MinLength(1) @MaxLength(128) fullName!: string;
  @IsOptional() @IsEmail() email?: string;
  @IsArray() @IsIn(Object.values(RoleName), { each: true }) roles!: RoleName[];
  /** true (default): the owner must set a new password at the first sign-in */
  @IsOptional() @IsBoolean() mustChangePassword?: boolean;
}

export class UpdateUserDto {
  @IsOptional() @IsString() @MinLength(1) @MaxLength(128) fullName?: string;
  @IsOptional() @IsEmail() email?: string;
  @IsOptional() @IsArray() @IsIn(Object.values(RoleName), { each: true }) roles?: RoleName[];
  /** "Change password at next login" — set or cleared without touching the password */
  @IsOptional() @IsBoolean() mustChangePassword?: boolean;
}

export class SetStatusDto {
  @IsIn(Object.values(UserStatus)) status!: UserStatus;
}

export class ResetPasswordDto {
  @IsString() @MinLength(10) @MaxLength(128) newPassword!: string;
  /** true (default): the reset password must be replaced at the next sign-in */
  @IsOptional() @IsBoolean() mustChangePassword?: boolean;
}

@ApiTags('users')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('users')
export class UsersController {
  constructor(private users: UsersService) {}

  private actor(req) {
    return { userId: req.user.id, username: req.user.username };
  }

  @Get()
  @RequirePermissions(PERMISSIONS.USERS_READ)
  list(
    @Query('page') page?: string,
    @Query('pageSize') pageSize?: string,
    @Query('q') q?: string,
    @Query('role') role?: string,
    @Query('status') status?: string,
    @Query('unlinked') unlinked?: string,
  ) {
    const roles: string[] = Object.values(RoleName);
    const statuses: string[] = Object.values(UserStatus);
    return this.users.list(
      // NaN from a hand-typed ?page= would otherwise reach Prisma as skip: NaN
      Math.max(1, Number(page) || 1),
      Math.min(100, Math.max(1, Number(pageSize) || 25)),
      {
        // a blank box is "no search", not "match everything"
        q: q?.trim() || undefined,
        // unknown values are dropped instead of reaching Prisma as enum errors
        role: role && roles.includes(role) ? (role as RoleName) : undefined,
        status: status && statuses.includes(status) ? (status as UserStatus) : undefined,
        unlinked: unlinked === '1' || unlinked === 'true',
      },
    );
  }

  /** Lightweight employee directory for pickers — any signed-in user. */
  @Get('directory')
  directory() {
    return this.users.directory();
  }

  @Post()
  @RequirePermissions(PERMISSIONS.USERS_MANAGE)
  create(@Req() req, @Body() dto: CreateUserDto) {
    return this.users.create(dto, this.actor(req));
  }

  @Patch(':id')
  @RequirePermissions(PERMISSIONS.USERS_MANAGE)
  update(@Req() req, @Param('id') id: string, @Body() dto: UpdateUserDto) {
    return this.users.update(id, dto, this.actor(req));
  }

  /** Force-unbind the user's Telegram chat (Administration). */
  @Delete(':id/telegram')
  @RequirePermissions(PERMISSIONS.USERS_MANAGE)
  unbindTelegram(@Req() req, @Param('id') id: string) {
    return this.users.unbindTelegram(id, this.actor(req));
  }

  @Patch(':id/status')
  @RequirePermissions(PERMISSIONS.USERS_MANAGE)
  setStatus(@Req() req, @Param('id') id: string, @Body() dto: SetStatusDto) {
    return this.users.setStatus(id, dto.status, this.actor(req));
  }

  /** Lift a "Too many login attempts" lockout before its timer expires. */
  @Post(':id/unlock')
  @RequirePermissions(PERMISSIONS.USERS_MANAGE)
  unlock(@Req() req, @Param('id') id: string) {
    return this.users.unlock(id, this.actor(req));
  }

  @Patch(':id/password')
  @RequirePermissions(PERMISSIONS.USERS_MANAGE)
  resetPassword(@Req() req, @Param('id') id: string, @Body() dto: ResetPasswordDto) {
    return this.users.resetPassword(id, dto.newPassword, this.actor(req), dto.mustChangePassword ?? true);
  }

  @Get('roles')
  roles() {
    return Object.values(RoleName);
  }

  @Delete(':id')
  @RequirePermissions(PERMISSIONS.USERS_MANAGE)
  remove(@Req() req, @Param('id') id: string) {
    return this.users.remove(id, this.actor(req));
  }
}
