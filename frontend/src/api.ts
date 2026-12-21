const BASE = '/api';
const TOKEN_KEY = 'ams_token';
const USER_KEY = 'ams_user';

export interface AuthUser {
  id: string;
  username: string;
  fullName: string;
  roles: string[];
  permissions?: string[];
  /** whether this user may record an odometer reading manually */
  canManageOdometer?: boolean;
  /** an administrator issued this password — the owner must replace it */
  mustChangePassword?: boolean;
}

export function getPermissions(): string[] {
  return getUser()?.permissions ?? [];
}

export function hasPermission(perm: string): boolean {
  return getPermissions().includes(perm);
}

export function getToken(): string | null {
  return localStorage.getItem(TOKEN_KEY);
}

export function getUser(): AuthUser | null {
  const raw = localStorage.getItem(USER_KEY);
  return raw ? (JSON.parse(raw) as AuthUser) : null;
}

export function setSession(token: string, user: AuthUser) {
  localStorage.setItem(TOKEN_KEY, token);
  localStorage.setItem(USER_KEY, JSON.stringify(user));
  // let the Layout (and other tabs) re-read permissions immediately
  window.dispatchEvent(new Event('ams_session'));
}

export function clearSession() {
  localStorage.removeItem(TOKEN_KEY);
  localStorage.removeItem(USER_KEY);
  window.dispatchEvent(new Event('ams_session'));
}

export class ApiError extends Error {
  status: number;
  /** raw JSON error body — lets callers read structured payloads (e.g. the
   *  §9 BUDGET_EXCEEDED block list) instead of only the message string */
  details?: unknown;
  constructor(status: number, message: string, details?: unknown) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

/**
 * Every row of a paginated list endpoint, page by page — for dropdown pickers,
 * which must offer the WHOLE table. One call used to ask for pageSize=100/200/500,
 * so any record past that cap could never be picked. The server clamps pageSize
 * to 100, so ask for that and follow `total` until the last page.
 */
export async function fetchAll<T>(path: string, params: Record<string, string> = {}): Promise<T[]> {
  const PAGE_SIZE = 100;
  const out: T[] = [];
  for (let page = 1; page <= 1000; page++) {
    const query = new URLSearchParams({ ...params, page: String(page), pageSize: String(PAGE_SIZE) });
    const sep = path.includes('?') ? '&' : '?';
    const res = await api<{ items?: T[]; total?: number } | T[]>(`${path}${sep}${query}`);
    const items = Array.isArray(res) ? res : (res.items ?? []);
    out.push(...items);
    const total = Array.isArray(res) ? items.length : (res.total ?? out.length);
    if (items.length === 0 || out.length >= total) break;
  }
  return out;
}

export async function api<T = unknown>(
  path: string,
  options: { method?: string; body?: unknown } = {},
): Promise<T> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  const token = getToken();
  if (token) headers.Authorization = `Bearer ${token}`;

  const res = await fetch(`${BASE}${path}`, {
    method: options.method || 'GET',
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });

  if (res.status === 401 && !path.startsWith('/auth/')) {
    // expired/invalid session on a protected call → clear and bounce to login.
    // (auth endpoints like /auth/login pass through so 'Invalid credentials' shows)
    clearSession();
    if (!window.location.pathname.startsWith('/login')) {
      window.location.href = '/login';
    }
    throw new ApiError(401, 'Session expired');
  }

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg =
      (data as { message?: string | string[] })?.message != null
        ? Array.isArray((data as { message: string | string[] }).message)
          ? (data as { message: string[] }).message.join(', ')
          : (data as { message: string }).message
        : `Request failed (${res.status})`;
    throw new ApiError(res.status, msg, data);
  }
  return data as T;
}

/**
 * True when a failed call is the repeated-record refusal.
 * The text after the colon names the record on file.
 */
export function isDuplicateError(e: unknown): boolean {
  if (!(e instanceof ApiError) || e.status !== 409) return false;
  // Spend Entry / fuel / stock messages say "already recorded"; the
  // maintenance edit guard says the edit "would make the job identical to".
  return /already recorded/i.test(e.message) || /would make the job identical/i.test(e.message);
}

/** Plain dialog text for that refusal. Drops the retry instruction. */
export function duplicateDialogText(e: unknown): string {
  const raw = e instanceof Error ? e.message : '';
  // maintenance edit: "This edit would make the job identical to MRC-…: 50,000 on …"
  const editMatch = raw.match(/identical to ([^:]+):\s*(.*?)\.?\s*If it is a genuinely separate.*$/s);
  if (editMatch) {
    return `This edit would make the job the same as ${editMatch[1].trim()}: ${editMatch[2].trim()}. Save it again only if this is a genuinely separate job.`;
  }
  const afterColon = raw.includes(':') ? raw.slice(raw.indexOf(':') + 1) : '';
  const detail = afterColon.trim()
    .replace(/\. If the units were handed over again, submit again with.*$/, '')
    .replace(/\. If it is a genuinely separate.*$/, '');
  const head = raw.split(':')[0] ?? '';
  // stock issues: "…the same stock issue already recorded: 2 x ITM-… today"
  if (/stock issue/i.test(head)) {
    return detail
      ? `This stock issue is already on file: ${detail}. Issue it again only if these units were truly handed over a second time today.`
      : `This stock issue is already on file. Issue it again only if these units were truly handed over a second time today.`;
  }
  // service cost on Spend Entry: "…the same service already recorded as PC-…"
  if (/same service/i.test(head)) {
    return detail
      ? `This service record is already on file: ${detail}. Record it again only if this is a new, separate job.`
      : `This service record is already on file. Record it again only if this is a new, separate job.`;
  }
  const noun = /fuel fill/i.test(head) ? 'fuel fill' : /repair/i.test(head) ? 'repair' : 'spend';
  return detail
    ? `This ${noun} is already on file: ${detail}. Record it again only if this is a new, separate ${noun}.`
    : `This ${noun} is already on file. Record it again only if this is a new, separate ${noun}.`;
}

export function hasRole(user: AuthUser | null, role: string): boolean {
  return !!user?.roles?.includes(role);
}

/** Refresh permissions/roles after role edits so the UI stays in sync. */
export async function refreshSession(): Promise<void> {
  try {
    const me = await api<AuthUser & { permissions: string[] }>('/auth/me');
    const token = getToken();
    if (token) setSession(token, me);
  } catch {
    // ignore — session will refresh on next login
  }
}
