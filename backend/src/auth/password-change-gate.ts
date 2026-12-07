/**
 * The allowlist a `mustChangePassword` account can still reach.
 *
 * A password an administrator issued is a one-time key: until the owner
 * replaces it, every other route is refused (403 PASSWORD_CHANGE_REQUIRED), so
 * a shared or guessed hand-out password cannot read the system.
 *
 * The stream is the client's own session — `/auth/me` lets the shell boot and
 * `/auth/change-password` performs the change. Nothing else is needed to get
 * out of the state, so nothing else is allowed.
 */
const ALLOWED = ['/api/auth/me', '/api/auth/change-password'];

/** True when `path` may be used before the password has been replaced. */
export function passwordChangeIsAllowed(path: string): boolean {
  const clean = String(path ?? '').split('?')[0].replace(/\/+$/, '');
  return ALLOWED.includes(clean);
}

/** The 403 body the client recognises (see api.ts / RequireAuth). */
export const PASSWORD_CHANGE_REQUIRED = {
  statusCode: 403,
  code: 'PASSWORD_CHANGE_REQUIRED',
  message: 'Set a new password before continuing — your current one was issued by an administrator.',
} as const;
