/**
 * Media tickets — the short-lived, single-use URLs that let an <img>/<a> reach
 * an authenticated file without carrying the session JWT.
 *
 * These tests pin the properties the design rests on, because each one is a
 * one-line change away from turning a ticket back into a long-lived credential:
 *   1. mint → the URL names the path plus a ?ticket=, and that ticket redeems
 *      to the user who minted it, expiring 60 seconds later;
 *   2. single use — redeeming a ticket twice fails the second time;
 *   3. expiry — a ticket past its TTL fails, and stays spent afterwards;
 *   4. path binding — a ticket minted for one file cannot fetch another, and
 *      the failed attempt still burns it;
 *   5. the guard reads a ticket on GET/HEAD only, never accepts ?token= (a JWT
 *      in the URL), refuses an unknown ticket, and survives the second guard
 *      pass one request gets (global APP_GUARD + controller @UseGuards);
 *   6. the mint DTO accepts only a plain /api/ path.
 *
 * Run:  cd backend && node -r ts-node/register/transpile-only test/media-ticket.test.ts
 */
const assert = require('assert');
const { UnauthorizedException } = require('@nestjs/common');
const { validate } = require('class-validator');

const { MediaTicketService } = require('../src/auth/media-ticket.service');
const { JwtAuthGuard } = require('../src/auth/jwt-auth.guard');
const { AuthController, MediaTicketDto } = require('../src/auth/auth.controller');
const { IS_PUBLIC_KEY } = require('../src/auth/public.decorator');

let passed = 0;
const failures: string[] = [];
function test(name: string, fn: () => void | Promise<void>) {
  return Promise.resolve()
    .then(fn)
    .then(() => {
      passed++;
      console.log(`  ✓ ${name}`);
    })
    .catch((e: unknown) => {
      failures.push(`${name}: ${e instanceof Error ? e.message : String(e)}`);
      console.error(`  ✗ ${name}\n    ${e instanceof Error ? e.message : e}`);
    });
}

const TTL_MS = 60_000;
const PATH_A = '/api/attachments/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/download';
const PATH_B = '/api/messages/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb/photo';

/** The ticket out of a minted URL, the way the browser would hand it over. */
const ticketOf = (url: string) => new URL(url, 'http://ams.local').searchParams.get('ticket') as string;

/** Nest resolves IS_PUBLIC_KEY through the reflector; nothing here is public. */
const reflector = { getAllAndOverride: () => undefined } as any;

/**
 * The guard's fallback is passport (AuthGuard('jwt')). Passport needs a strategy
 * registered on a live app, so the stand-in below plays the header check: no
 * Authorization header → 401, a header → the session user.
 */
const PassportBase: any = Object.getPrototypeOf(JwtAuthGuard.prototype);
const passportCanActivate = PassportBase.canActivate;
let delegated = 0;
const installPassportStandIn = () => {
  delegated = 0;
  PassportBase.canActivate = (ctx: any) => {
    delegated++;
    const req = ctx.switchToHttp().getRequest();
    if (!req.headers.authorization) throw new UnauthorizedException('No auth token');
    req.user = { id: 'header-user' };
    return true;
  };
};
const restorePassport = () => {
  PassportBase.canActivate = passportCanActivate;
};

/** The slice of ExecutionContext the guard reads. */
const guardCtx = (req: any) =>
  ({
    getHandler: () => function handler() {},
    getClass: () => class Ctl {},
    switchToHttp: () => ({ getRequest: () => req }),
  }) as any;

const request = (over: any = {}) => ({
  method: 'GET',
  headers: {},
  query: {},
  path: PATH_A,
  ...over,
});

(async () => {
  await test('mint names the path and a ticket, and redeems to that user', async () => {
    const svc = new MediaTicketService();
    const { url, expiresAt } = svc.issue('user-1', PATH_A);
    assert.ok(url.startsWith(`${PATH_A}?ticket=`), `url shape: ${url}`);
    const ticket = ticketOf(url);
    assert.ok(ticket && ticket.length >= 20, 'ticket must be unguessable');
    const left = new Date(expiresAt).getTime() - Date.now();
    assert.ok(left > TTL_MS - 5_000 && left <= TTL_MS, `bad TTL: ${left}ms`);
    assert.strictEqual(svc.consume(ticket, PATH_A), 'user-1');
  });

  await test('a path that already has a query gets &ticket=, not a second ?', async () => {
    const svc = new MediaTicketService();
    const { url } = svc.issue('user-1', '/api/reports/summary.csv?from=2026-01-01');
    assert.ok(url.startsWith('/api/reports/summary.csv?from=2026-01-01&ticket='), url);
    assert.strictEqual(ticketOf(url), url.split('ticket=')[1]);
  });

  await test('single use: the second redemption fails', async () => {
    const svc = new MediaTicketService();
    const ticket = ticketOf(svc.issue('user-1', PATH_A).url);
    assert.strictEqual(svc.consume(ticket, PATH_A), 'user-1');
    assert.strictEqual(svc.consume(ticket, PATH_A), null, 'a ticket must not survive its first use');
  });

  await test('expiry: a ticket older than 60s fails and stays spent', async () => {
    const realNow = Date.now;
    try {
      const svc = new MediaTicketService();
      const { url, expiresAt } = svc.issue('user-1', PATH_A);
      const ticket = ticketOf(url);
      const expiresMs = Date.parse(expiresAt);
      assert.ok(Number.isFinite(expiresMs), 'expiresAt must parse');
      Date.now = () => expiresMs + 1;
      assert.strictEqual(svc.consume(ticket, PATH_A), null, 'a ticket past its expiresAt must fail');
      Date.now = () => expiresMs - 1; // the clock coming back must not revive it
      assert.strictEqual(svc.consume(ticket, PATH_A), null, 'an expired ticket is spent, not paused');
    } finally {
      Date.now = realNow;
    }
  });

  await test('path binding: a ticket for one file cannot fetch another', async () => {
    const svc = new MediaTicketService();
    const ticket = ticketOf(svc.issue('user-1', PATH_A).url);
    assert.strictEqual(svc.consume(ticket, PATH_B), null, 'a ticket must not travel to another path');
    assert.strictEqual(svc.consume(ticket, PATH_A), null, 'the wrong-path attempt still burns it');
  });

  await test('guard: a valid ticket on GET admits its user without any header', async () => {
    installPassportStandIn();
    try {
      const guard = new JwtAuthGuard(reflector);
      const ticket = ticketOf(MediaTicketService.shared.issue('user-2', PATH_A).url);
      const req = request({ query: { ticket } });
      assert.strictEqual(await guard.canActivate(guardCtx(req)), true);
      assert.strictEqual((req as any).user.id, 'user-2');
      assert.strictEqual(delegated, 0, 'a redeemed ticket must not reach passport');
    } finally {
      restorePassport();
    }
  });

  await test('guard: HEAD is allowed too (a download probe is harmless)', async () => {
    installPassportStandIn();
    try {
      const guard = new JwtAuthGuard(reflector);
      const ticket = ticketOf(MediaTicketService.shared.issue('user-2', PATH_A).url);
      const req = request({ method: 'HEAD', query: { ticket } });
      assert.strictEqual(await guard.canActivate(guardCtx(req)), true);
    } finally {
      restorePassport();
    }
  });

  await test('guard: the second pass on one request does not spend the ticket again', async () => {
    installPassportStandIn();
    try {
      // global APP_GUARD and a controller's @UseGuards both run on the same request
      const guard = new JwtAuthGuard(reflector);
      const ticket = ticketOf(MediaTicketService.shared.issue('user-3', PATH_A).url);
      const req = request({ query: { ticket } });
      assert.strictEqual(await guard.canActivate(guardCtx(req)), true);
      assert.strictEqual(await guard.canActivate(guardCtx(req)), true, 'the already-redeemed request keeps its user');
      assert.strictEqual((req as any).user.id, 'user-3');
    } finally {
      restorePassport();
    }
  });

  await test('guard: ?token= is never accepted — a JWT in a URL does not authenticate', async () => {
    installPassportStandIn();
    try {
      const guard = new JwtAuthGuard(reflector);
      const req = request({ query: { token: 'header.payload.signature' } });
      await assert.rejects(() => guard.canActivate(guardCtx(req)), (e: any) => e instanceof UnauthorizedException);
      assert.strictEqual(delegated, 1, 'the token is not looked at; the request goes to passport and fails there');
      assert.deepStrictEqual((req as any).user, undefined);
    } finally {
      restorePassport();
    }
  });

  await test('guard: a ticket cannot authenticate a write (POST)', async () => {
    installPassportStandIn();
    try {
      const guard = new JwtAuthGuard(reflector);
      const ticket = ticketOf(MediaTicketService.shared.issue('user-3', PATH_A).url);
      await assert.rejects(
        () => guard.canActivate(guardCtx(request({ method: 'POST', query: { ticket } }))),
        (e: any) => e instanceof UnauthorizedException,
      );
    } finally {
      restorePassport();
    }
  });

  await test('guard: an unknown or spent ticket is refused', async () => {
    installPassportStandIn();
    try {
      const guard = new JwtAuthGuard(reflector);
      await assert.rejects(
        () => guard.canActivate(guardCtx(request({ query: { ticket: 'not-a-real-ticket' } }))),
        (e: any) => e instanceof UnauthorizedException && /expired/.test(e.message),
      );
      const ticket = ticketOf(MediaTicketService.shared.issue('user-3', PATH_A).url);
      await guard.canActivate(guardCtx(request({ query: { ticket } })));
      await assert.rejects(
        () => guard.canActivate(guardCtx(request({ query: { ticket } }))),
        (e: any) => e instanceof UnauthorizedException,
        'a spent ticket cannot be replayed',
      );
    } finally {
      restorePassport();
    }
  });

  await test('guard: a header session wins, and the unused ticket stays usable', async () => {
    installPassportStandIn();
    try {
      const guard = new JwtAuthGuard(reflector);
      const ticket = ticketOf(MediaTicketService.shared.issue('user-4', PATH_A).url);
      const req = request({ headers: { authorization: 'Bearer header.jwt.here' }, query: { ticket } });
      assert.strictEqual(await guard.canActivate(guardCtx(req)), true);
      assert.strictEqual((req as any).user.id, 'header-user');
      assert.strictEqual(delegated, 1);
      // the browser kept that URL for an <img>: it must still work once
      assert.strictEqual(await guard.canActivate(guardCtx(request({ query: { ticket } }))), true);
    } finally {
      restorePassport();
    }
  });

  await test('mint is authenticated, not @Public', async () => {
    installPassportStandIn();
    try {
      const guard = new JwtAuthGuard(reflector);
      await assert.rejects(
        () => guard.canActivate(guardCtx(request({ method: 'POST', path: '/api/auth/media-ticket' }))),
        (e: any) => e instanceof UnauthorizedException,
        'minting without a session must fail',
      );
      const mint = AuthController.prototype.mediaTicket;
      assert.ok(mint, 'POST /auth/media-ticket must exist');
      assert.strictEqual(Reflect.getMetadata(IS_PUBLIC_KEY, mint), undefined, 'mint must not be marked @Public');
    } finally {
      restorePassport();
    }
  });

  await test('the DTO accepts only a plain /api/ path', async () => {
    const check = async (path: string) => {
      const dto = new MediaTicketDto();
      dto.path = path;
      return (await validate(dto, { whitelist: true })).length === 0;
    };
    for (const ok of [PATH_A, '/api/inventory/items/x/image', '/api/reports/summary.csv']) {
      assert.strictEqual(await check(ok), true, `should accept ${ok}`);
    }
    for (const bad of [
      '/etc/passwd',
      'https://evil.example/x',
      '//evil.example/api/x',
      '/api/x?ticket=injected',
      '/api/x#frag',
      '/api/ x',
      '/apix/y',
      'api/y',
      '',
    ]) {
      assert.strictEqual(await check(bad), false, `should refuse ${JSON.stringify(bad)}`);
    }
  });

  const summary = failures.length ? `\nFAILED (${failures.length}): ${failures.join(' | ')}` : `\n${passed} passed, 0 failed`;
  console.log(summary);
  process.exitCode = failures.length ? 1 : 0;
})();
