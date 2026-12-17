import { Injectable, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import * as bcrypt from 'bcryptjs';
import { PrismaService } from '../prisma/prisma.module';
import { AuditService } from '../audit/audit.service';
import { LdapService } from '../settings/ldap.service';
import { assertStrongPassword } from '../util/password-policy';

/** A bcrypt hash of a value nobody knows — compared when the user does not
 *  exist, so a missing account and a wrong password take the same time
 *  (no username enumeration by response time). */
const DUMMY_HASH = '$2a$10$at2wFn0PcsOFQR4gpooxNOUKr6qUdXOrz3y/t6G6Yv4BlxJ7AoN7W';

@Injectable()
export class AuthService {
  constructor(
    private prisma: PrismaService,
    private jwt: JwtService,
    private audit: AuditService,
    private ldap: LdapService,
  ) {}

  async login(username: string, password: string, ip?: string, userAgent?: string) {
    let user = await this.prisma.user.findUnique({
      where: { username },
      include: { userRoles: { include: { role: true } }, employee: { include: { department: true } } },
    });

    if (!user) await bcrypt.compare(password, DUMMY_HASH);
    let valid = !!(user && user.status === 'ACTIVE' && (await bcrypt.compare(password, user.passwordHash)));

    // AD fallback: when local check fails and AD is enabled, try directory
    // bind + auto-provision. AD is identity only; AMS roles authorize.
    if (!valid) {
      try {
        const ad = await this.ldap.authenticateAndProvision(username, password);
        if (ad) {
          user = await this.prisma.user.findUnique({
            where: { username },
            include: { userRoles: { include: { role: true } }, employee: { include: { department: true } } },
          });
          valid = !!user && user.status === 'ACTIVE';
        }
      } catch (err) {
        if (err instanceof UnauthorizedException) throw err; // explicit AD rejection
        // connection/config errors fall through to generic failure
      }
    }

    if (!valid) {
      await this.audit.log({
        action: 'LOGIN_FAILED',
        module: 'AUTH',
        username,
        ipAddress: ip,
        userAgent,
        severity: 'WARNING',
      });
      throw new UnauthorizedException('Invalid credentials');
    }

    const u = user!;
    const roles = u.userRoles.map((ur) => ur.role);
    const payload = { sub: u.id, username: u.username, roles: roles.map((r) => r.name) };
    const accessToken = await this.jwt.signAsync(payload);

    await this.prisma.user.update({ where: { id: u.id }, data: { lastLoginAt: new Date() } });
    await this.audit.log({
      userId: u.id,
      username: u.username,
      action: 'LOGIN_SUCCESS',
      module: 'AUTH',
      ipAddress: ip,
      userAgent,
    });

    return {
      accessToken,
      user: {
        id: u.id,
        username: u.username,
        fullName: u.fullName,
        roles: roles.map((r) => r.name),
        canManageOdometer:
          roles.some((r) => r.name === 'SYSTEM_ADMIN' || r.name === 'ADMINISTRATION') ||
          !!(u.employee?.department?.name && /administration/i.test(u.employee.department.name)),
        // the client sends them to the change-password screen before anything else
        mustChangePassword: u.mustChangePassword,
      },
    };
  }

  async changePassword(userId: string, currentPassword: string, newPassword: string) {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user || !(await bcrypt.compare(currentPassword, user.passwordHash))) {
      throw new UnauthorizedException('Current password is incorrect');
    }
    assertStrongPassword(newPassword);
    await this.prisma.user.update({
      where: { id: userId },
      data: {
        passwordHash: await bcrypt.hash(newPassword, 10),
        // ends every session opened before this moment (jwt.strategy)
        passwordChangedAt: new Date(),
        // the owner has now chosen their own password
        mustChangePassword: false,
      },
    });
    await this.audit.log({
      userId,
      username: user.username,
      action: 'PASSWORD_CHANGED',
      module: 'AUTH',
      severity: 'WARNING',
    });
    // every token minted before this moment is refused from here on (the
    // iat check in jwt.strategy), so the person who just chose a new password
    // would be logged out on their very next request without this one
    const fresh = await this.prisma.user.findUnique({
      where: { id: userId },
      include: { userRoles: { include: { role: true } }, employee: { include: { department: true } } },
    });
    const roles = fresh?.userRoles.map((ur) => ur.role) ?? [];
    const accessToken = await this.jwt.signAsync({
      sub: userId,
      username: fresh?.username ?? user.username,
      roles: roles.map((r) => r.name),
    });
    return { success: true, accessToken };
  }

  async profile(userId: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        username: true,
        fullName: true,
        email: true,
        lastLoginAt: true,
        mustChangePassword: true,
        userRoles: { select: { role: { select: { name: true } } } },
        employee: { select: { department: { select: { name: true } } } },
      },
    });
    const __roles = user?.userRoles?.map((ur) => ur.role.name) ?? [];
    return {
      ...user,
      roles: __roles,
      canManageOdometer:
        __roles.includes('SYSTEM_ADMIN') ||
        __roles.includes('ADMINISTRATION') ||
        !!(user?.employee?.department?.name && /administration/i.test(user.employee.department.name)),
      employee: undefined,
      userRoles: undefined,
    };
  }
}
