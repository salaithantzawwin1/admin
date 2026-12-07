import { ExecutionContext, ForbiddenException, Injectable, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AuthGuard } from '@nestjs/passport';
import { IS_PUBLIC_KEY } from './public.decorator';
import { MediaTicketService } from './media-ticket.service';
import { PASSWORD_CHANGE_REQUIRED, passwordChangeIsAllowed } from './password-change-gate';

/**
 * Global JWT guard.
 *
 * A session JWT travels in the Authorization: Bearer header ONLY. Media URLs
 * (<img>, download links) cannot set headers, so they carry a short-lived,
 * single-use ticket minted by POST /auth/media-ticket — never the JWT itself,
 * which would be copied into access logs, browser history and Referer headers.
 */
@Injectable()
export class JwtAuthGuard extends AuthGuard('jwt') {
  constructor(private reflector: Reflector) {
    super();
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isPublic) return true;
    const req = context.switchToHttp().getRequest();
    // one request can hit this guard twice (global APP_GUARD + controller @UseGuards);
    // the ticket was already redeemed on the first pass
    if (req.user?.id) return true;
    const method = String(req.method ?? 'GET').toUpperCase();
    const readOnly = method === 'GET' || method === 'HEAD';
    if (readOnly && !req.headers?.authorization && typeof req.query?.ticket === 'string') {
      // redeem against the exact path it was minted for; a ticket is single use
      const userId = MediaTicketService.shared.consume(req.query.ticket, String(req.path ?? ''));
      if (!userId) throw new UnauthorizedException('This media link expired — reload the page');
      // the ticket proves WHO asked; PermissionsGuard still checks WHAT they may read
      req.user = { id: userId };
      return true;
    }
    const activated = await (super.canActivate(context) as boolean | Promise<boolean>);
    if (!activated) return false;
    this.enforcePasswordChange(req);
    return true;
  }

  /**
   * A password an administrator issued is a one-time key: until its owner
   * replaces it, every route except the change-password pair is refused.
   */
  private enforcePasswordChange(req: any) {
    if (!req.user?.mustChangePassword) return;
    if (passwordChangeIsAllowed(String(req.path ?? ''))) return;
    throw new ForbiddenException(PASSWORD_CHANGE_REQUIRED);
  }
}
