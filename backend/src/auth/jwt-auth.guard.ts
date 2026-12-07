import { ExecutionContext, Injectable, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AuthGuard } from '@nestjs/passport';
import { IS_PUBLIC_KEY } from './public.decorator';
import { MediaTicketService } from './media-ticket.service';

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

  canActivate(context: ExecutionContext) {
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
    return super.canActivate(context);
  }
}
