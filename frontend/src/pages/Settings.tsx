import { Suspense, Fragment, lazy, useCallback, useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { api, fetchAll, getToken, getUser, hasPermission, hasRole } from '../api';
import { Modal } from '../components/Modal';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { toast } from '../components/Toast';
import { Badge, Button, Card, Empty, Input, NumberField, PageHeader, RowMenu, SearchPicker, Select, Textarea } from '../components/ui';
import { fmtDate, fmtDateTime } from '../util/yangonTime';
import { prCurrencyLabel } from '../util/pricing';
import { NavGlyph, type NavIconName } from '../components/NavIcons';
import { useLatestRequest } from '../util/latestRequest';
// trained a tab at a time, next to the fleet whose dashboards it reads — lazy so
// the Settings chunk (everyone's page) does not carry the training screen
const OdometerTraining = lazy(() => import('./OdometerTraining'));

interface AdConfig {
  url: string;
  baseDn: string;
  bindDn: string;
  bindPassword: string; // masked from server? we keep it simple: returned as stored
  defaultRole: string;
  enabled: boolean;
}

interface Holiday {
  date: string; // YYYY-MM-DD
  name: string;
}

interface TelegramConfig {
  /** comes back masked from the API — never the real token */
  botToken: string;
  /** true when a token is stored, so the mask does not have to be interpreted */
  botTokenSet?: boolean;
  enabled: boolean;
  webUrl: string;
  /** auto-clean TTL for an unanswered /car form card, 5–120 minutes (default 30) */
  carFormTtlMinutes?: number;
  /** §24.7 item 3 — Admin Telegram retention (info 2h, digests 3h, action alerts keep) */
  messageRetention?: { infoTtlMinutes: number; digestTtlMinutes: number; actionTtlMinutes: number };
  /** legacy shape from the API; the wording is edited in Driver Messages */
  odoReject?: { belowDeparture: string; belowLastReturn: string; samePhoto: string; generic: string };
  driverTemplates?: Record<string, string>;
}

interface DriverTemplateHistoryEntry {
  id: string;
  at: string;
  by: string;
  byUsername?: string;
  changed: string[];
  restoredFrom?: string;
}

/** P3-4 email config (Settings -> Email). Password comes back masked from the
 *  API, so the field starts empty and only a newly typed value replaces it. */
interface EmailConfig {
  enabled: boolean;
  host: string;
  port: number;
  secure: boolean;
  user: string;
  password: string;
  passwordSet?: boolean;
  from: string;
  /** empty list = every notification type may send email */
  types: string[];
  notifyRequesterOnIntermediate: boolean;
}

interface EmailDelivery {
  id: string;
  recipient: string;
  subject: string;
  body: string | null;
  link: string | null;
  status: string;
  attempts: number;
  nextAttemptAt: string | null;
  lastError: string | null;
  sentAt: string | null;
  createdAt: string;
}

const EMAIL_TYPE_OPTIONS: { value: string; label: string }[] = [
  { value: 'SUBMITTED', label: 'Request submitted' },
  { value: 'APPROVED', label: 'Approved' },
  { value: 'REJECTED', label: 'Rejected' },
  { value: 'RETURNED', label: 'Returned for revision' },
  { value: 'FINAL_APPROVED', label: 'Final approval (all levels done)' },
  { value: 'APPROVED_INTERMEDIATE', label: 'Intermediate approval (one level done)' },
  { value: 'DELEGATED', label: 'Delegated to you' },
  { value: 'ESCALATED', label: 'Escalated (SLA)' },
  { value: 'REMINDER', label: 'Reminder' },
  { value: 'CANCELLED', label: 'Request cancelled' },
  { value: 'PO_CREATED', label: 'Purchase order raised' },
  { value: 'PO_APPROVED', label: 'Purchase order approved' },
  { value: 'PR_COMPLETED', label: 'Request completed (all received)' },
  { value: 'CAR_ASSIGNED', label: 'Car assigned' },
  { value: 'TRIP_STARTED', label: 'Trip started' },
  { value: 'TRIP_COMPLETED', label: 'Trip completed' },
  { value: 'MEETING_ROOM_ASSIGNED', label: 'Meeting room assigned' },
  { value: 'MEETING_COMPLETED', label: 'Meeting completed' },
  { value: 'LOW_STOCK', label: 'Low stock' },
  { value: 'SUPPLY_PURCHASING', label: 'Supply purchasing' },
  { value: 'SUPPLY_READY_FOR_PICKUP', label: 'Supply ready for pickup' },
  { value: 'SUPPLY_COLLECTED', label: 'Supply collected' },
  { value: 'SUPPLY_PICKUP_REMINDER', label: 'Supply pickup reminder' },
  { value: 'ANNOUNCEMENT', label: 'Announcement' },
  { value: 'VEHICLE_DOC_EXPIRY', label: 'Vehicle document expiry' },
  { value: 'LICENSE_EXPIRY', label: 'Licence expiry' },
  { value: 'CLAMAV_ALERT', label: 'ClamAV health alert' },
];

const EMAIL_STATUS_TONE: Record<string, 'green' | 'red' | 'blue' | 'gray'> = {
  SENT: 'green', FAILED: 'red', PENDING: 'blue',
};

interface ClamavHealth {
  enabled: boolean;
  status: 'ok' | 'warning' | 'stale' | 'disabled' | 'unavailable';
  version: string | null;
  definitionVersion: string | null;
  definitionDate: string | null;
  ageSeconds: number | null;
  checkedAt: string;
  message?: string;
}

const CLAMAV_STATUS: Record<ClamavHealth['status'], { label: string; color: 'green' | 'yellow' | 'red' | 'gray' }> = {
  ok: { label: 'OK', color: 'green' },
  warning: { label: 'Warning', color: 'yellow' },
  stale: { label: 'Stale', color: 'red' },
  disabled: { label: 'Disabled', color: 'gray' },
  unavailable: { label: 'Scanner unavailable', color: 'red' },
};

function fmtClamavAge(seconds: number | null): string {
  if (seconds == null) return '—';
  if (seconds < 60) return 'just now';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h ${minutes % 60} min ago`;
  const days = Math.floor(hours / 24);
  return `${days} d ${hours % 24} h ago`;
}

/** Read-only ClamAV definition age card. No update action by design. */
function ClamavHealthCard() {
  const [health, setHealth] = useState<ClamavHealth | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    let live = true;
    setError('');
    api<ClamavHealth>('/settings/clamav-health')
      .then((h) => { if (live) setHealth(h); })
      .catch((e) => { if (live) setError(e instanceof Error ? e.message : 'Failed to load ClamAV health'); });
    return () => { live = false; };
  }, []);

  const info = CLAMAV_STATUS[health?.status ?? 'unavailable'] ?? CLAMAV_STATUS.unavailable;
  return (
    <div className="bg-white rounded-xl border border-gray-200/80 shadow-card p-5 mb-5">
      <div className="flex items-center justify-between mb-4">
        <h2 className="font-semibold text-gray-800">ClamAV Antivirus</h2>
        {health && <Badge color={info.color}>{info.label}</Badge>}
      </div>
      <p className="text-sm text-gray-500 mb-4">
        Virus definitions update automatically inside the ClamAV container. This card is read-only.
        Definition age above 24 hours shows Warning; above 48 hours shows Stale.
      </p>
      {error && <div className="mb-3 text-sm text-red-600 bg-red-50 rounded-lg px-3 py-2">{error}</div>}
      {!health && !error && <div className="text-sm text-gray-500">Loading…</div>}
      {health && (
      <>
        {health.message && (
          <div className="mb-3 text-sm text-yellow-800 bg-yellow-50 rounded-lg px-3 py-2">{health.message}</div>
        )}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div className="rounded-lg bg-gray-50 px-3 py-2">
            <div className="text-xs text-gray-500">ClamAV version</div>
            <div className="text-sm font-medium text-gray-800">{health.version ?? '—'}</div>
          </div>
          <div className="rounded-lg bg-gray-50 px-3 py-2">
            <div className="text-xs text-gray-500">Definition version</div>
            <div className="text-sm font-medium text-gray-800">{health.definitionVersion ? `#${health.definitionVersion}` : '—'}</div>
          </div>
          <div className="rounded-lg bg-gray-50 px-3 py-2">
            <div className="text-xs text-gray-500">Definition date</div>
            <div className="text-sm font-medium text-gray-800">{health.definitionDate ? fmtDateTime(health.definitionDate) : '—'}</div>
          </div>
          <div className="rounded-lg bg-gray-50 px-3 py-2">
            <div className="text-xs text-gray-500">Definition age</div>
            <div className="text-sm font-medium text-gray-800">{fmtClamavAge(health.ageSeconds)}</div>
          </div>
        </div>
        <div className="mt-3 text-xs text-gray-400">Checked {fmtDateTime(health.checkedAt)} (Yangon time). No update action is available here.</div>
      </>
      )}
    </div>
  );
}

/** ADMINISTRATION users reach Settings only for the read-only System Health card. */
function SystemHealthPage() {
  return (
    <div className="max-w-5xl">
      <PageHeader title="Settings" subtitle="System health and integrations" />
      <ClamavHealthCard />
    </div>
  );
}

type JoinStatusFilter = 'PENDING' | 'APPROVED' | 'REJECTED' | 'ALL';
interface JoinCounts { pending: number; approved: number; rejected: number; total: number }

interface TgJoin {
  id: string;
  chatId: string;
  tgUsername: string | null;
  displayName: string | null;
  status: string;
  createdAt: string;
  bound?: { kind: 'user' | 'driver'; id: string; name: string; telegramUsername: string | null } | null;
}

/** One server page of join requests (search + pagination run on the server). */
interface JoinsPage { rows: TgJoin[]; total: number; page: number; pageSize: number }

interface PickUser { id: string; fullName: string; username: string; telegramChatId?: string | null; status?: string; userRoles?: { role: { name: string } }[] }
interface PickDriver { id: string; name: string; telegramChatId?: string | null; telegramUsername?: string | null; status?: string; vehicles?: { vehicleNo: string }[] }

/** Stable colour per chat, so the same joiner keeps the same avatar. */
const JOIN_AVATAR_COLORS = [
  'bg-rose-100 text-rose-700',
  'bg-emerald-100 text-emerald-700',
  'bg-sky-100 text-sky-700',
  'bg-amber-100 text-amber-700',
  'bg-violet-100 text-violet-700',
  'bg-slate-200 text-slate-600',
];
function joinAvatarColor(seed: string): string {
  let h = 0;
  for (let i = 0; i < seed.length; i++) h = (h * 31 + seed.charCodeAt(i)) % 9973;
  return JOIN_AVATAR_COLORS[h % JOIN_AVATAR_COLORS.length];
}

/** One timeline entry of a Telegram chat's bind history. */
interface ChatHistoryRow {
  at: string;
  action: string;
  label: string;
  account: string | null;
  by: string;
}

/** Visual treatment per bind-history event type. */
const EVENT_STYLE: Record<string, { icon: NavIconName; tone: 'green' | 'red' | 'blue' | 'amber' | 'gray' }> = {
  TELEGRAM_JOIN_REQUESTED: { icon: 'mail', tone: 'blue' },
  TELEGRAM_JOIN_APPROVED: { icon: 'checkCircle', tone: 'green' },
  TELEGRAM_JOIN_REASSIGNED: { icon: 'refresh', tone: 'amber' },
  TELEGRAM_JOIN_REJECTED: { icon: 'x', tone: 'red' },
  TELEGRAM_USER_BOUND: { icon: 'link', tone: 'green' },
  TELEGRAM_DRIVER_BOUND: { icon: 'car', tone: 'green' },
  TELEGRAM_ADMIN_UNBIND: { icon: 'key', tone: 'red' },
  TELEGRAM_JOIN_DELETED: { icon: 'trash', tone: 'red' },
};

const TONE_RING: Record<string, string> = {
  green: 'bg-green-100 border-green-400',
  red: 'bg-red-100 border-red-400',
  blue: 'bg-blue-100 border-blue-400',
  amber: 'bg-amber-100 border-amber-400',
  gray: 'bg-gray-100 border-gray-400',
};

const TONE_CARD: Record<string, string> = {
  green: 'border-l-green-400',
  red: 'border-l-red-400',
  blue: 'border-l-blue-400',
  amber: 'border-l-amber-400',
  gray: 'border-l-gray-300',
};

/** "just now / 12 min ago / 3 h ago / 2 d ago" for timeline rows. */
function relTime(iso: string): string {
  const diff = Date.now() - new Date(iso).getTime();
  const m = Math.floor(diff / 60000);
  if (m < 1) return 'just now';
  if (m < 60) return `${m} min ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h} h ago`;
  const d = Math.floor(h / 24);
  if (d < 30) return `${d} d ago`;
  return fmtDate(iso); // Yangon-anchored via util/yangonTime
}

const ROLES = ['EMPLOYEE', 'ADMINISTRATION', 'DEPARTMENT_HEAD', 'BRANCH_HEAD', 'MANAGEMENT', 'PURCHASING', 'FINANCE', 'MAINTENANCE_COORDINATOR', 'SYSTEM_ADMIN'];

type SettingsTab = 'ad' | 'timetable' | 'holidays' | 'telegram' | 'joins' | 'fleet' | 'workflows' | 'budgets' | 'accounts' | 'procurement' | 'odometer' | 'driver-messages' | 'email' | 'health';

/** Company Time Table — office hours the leave windows are derived from. */
interface Timetable {
  fullStart: string;
  fullEnd: string;
  morningStart: string;
  morningEnd: string;
  eveningStart: string;
  eveningEnd: string;
  workDays: number[];
}
const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/** Procurement → purchase request form settings (P1-2, P1-3). */
interface ProcurementSettings {
  requesterPricing: boolean;
  showPurchaseType: boolean;
  showBudgetCode: boolean;
  /** P2-2 (ND-7): URGENT SLA in calendar hours */
  urgentSlaHours: number;
  /** P3-7 (ND-6): the one named store pickup notices point to ('' = default). */
  storeName?: string;
  /** D19 (ND-4): the one configured procurement currency (default MMK). */
  currency?: string;
  grnCustodianDefault?: boolean;
}

function AdminSettingsPage() {
  // active tab lives in the URL (?tab=holidays) so refresh / back / shared links keep it
  const [searchParams, setSearchParams] = useSearchParams();
  const canSeeSystemHealth = hasRole(getUser(), 'SYSTEM_ADMIN') || hasRole(getUser(), 'ADMINISTRATION');
  const tabParam = searchParams.get('tab') as SettingsTab | null;
  const tab: SettingsTab = tabParam === 'holidays' || tabParam === 'telegram' || tabParam === 'joins' || tabParam === 'timetable' || tabParam === 'fleet' || tabParam === 'workflows' || tabParam === 'budgets' || tabParam === 'accounts' || tabParam === 'procurement' || tabParam === 'odometer' || tabParam === 'driver-messages' || tabParam === 'email' || (tabParam === 'health' && canSeeSystemHealth) ? tabParam : 'ad';
  const setTab = (t: SettingsTab) => setSearchParams(t === 'ad' ? {} : { tab: t }, { replace: false });
  const [cfg, setCfg] = useState<AdConfig | null>(null);
  const [msg, setMsg] = useState('');
  const [error, setError] = useState('');
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; error?: string } | null>(null);


  // ---------- Company Time Table state ----------
  const [tt, setTt] = useState<Timetable | null>(null);
  const [ttMsg, setTtMsg] = useState('');
  const [ttError, setTtError] = useState('');
  const [ttBusy, setTtBusy] = useState(false);

  // ---------- Procurement PR-form settings (Req 1 / P1-2) ----------
  const [prSettings, setPrSettings] = useState<ProcurementSettings | null>(null);
  const [storeDraft, setStoreDraft] = useState('');
  const [currencyDraft, setCurrencyDraft] = useState('MMK');
  const [prSettingsMsg, setPrSettingsMsg] = useState('');
  const [prSettingsError, setPrSettingsError] = useState('');
  const [prSettingsBusy, setPrSettingsBusy] = useState(false);
  // P2-2: the SLA box is edited then saved, so a half-typed number never saves
  const [slaDraft, setSlaDraft] = useState('');

  // ---------- Monthly budgets (R7, design §9) state ----------
  interface BudgetRow { id: string; accountId: string; year: number; month: number; amount: string; note?: string | null; account?: { id: string; code?: string | null; name: string } | null; spent: number; remaining: number; usedPercent: number }
  const [budgets, setBudgets] = useState<BudgetRow[]>([]);
  const [budgetAccounts, setBudgetAccounts] = useState<{ id: string; code?: string | null; name: string }[]>([]);
  const [budgetYear, setBudgetYear] = useState(new Date().getFullYear());
  const [budgetMonth, setBudgetMonth] = useState(new Date().getMonth() + 1);
  const [budgetAccount, setBudgetAccount] = useState('');
  const [budgetAmount, setBudgetAmount] = useState('');
  const [budgetBusy, setBudgetBusy] = useState(false);
  const [budgetMsg, setBudgetMsg] = useState('');
  const [budgetError, setBudgetError] = useState('');
  const [budgetQuery, setBudgetQuery] = useState('');
  const [budgetCsvBusy, setBudgetCsvBusy] = useState(false);
  // Account filter (name/code, case-insensitive) — narrows the table AND the CSV export
  const budgetQueryNorm = budgetQuery.trim().toLowerCase();
  const budgetRows = budgetQueryNorm
    ? budgets.filter((b) => (b.account?.name ?? '').toLowerCase().includes(budgetQueryNorm) || (b.account?.code ?? '').toLowerCase().includes(budgetQueryNorm))
    : budgets;

  // ---------- Chart of accounts (Account master CRUD) state ----------
  interface AcctCat { id: string; name: string }
  interface AcctRow { id: string; code?: string | null; name: string; active: boolean; categoryId?: string | null; category?: AcctCat | null }
  const [accts, setAccts] = useState<AcctRow[]>([]);
  const [acctCats, setAcctCats] = useState<AcctCat[]>([]);
  const [acctLoading, setAcctLoading] = useState(false);
  const [acctQuery, setAcctQuery] = useState('');
  const [acctCreate, setAcctCreate] = useState(false);              // create modal open
  const [acctEdit, setAcctEdit] = useState<AcctRow | null>(null);  // editing an existing account
  const [acctDelete, setAcctDelete] = useState<AcctRow | null>(null); // in-app delete confirm
  const [acctCode, setAcctCode] = useState('');
  const [acctName, setAcctName] = useState('');
  const [acctCat, setAcctCat] = useState('');
  const [acctActive, setAcctActive] = useState(true);
  const [acctBusy, setAcctBusy] = useState(false);
  const [acctMsg, setAcctMsg] = useState('');
  const [acctError, setAcctError] = useState('');
  // filter (code / name / category, case-insensitive)
  const acctQueryNorm = acctQuery.trim().toLowerCase();
  const acctRows = acctQueryNorm
    ? accts.filter((a) => (a.code ?? '').toLowerCase().includes(acctQueryNorm) || a.name.toLowerCase().includes(acctQueryNorm) || (a.category?.name ?? '').toLowerCase().includes(acctQueryNorm))
    : accts;

  // ---------- Fleet (hand-back buffer) state ----------
  const [fleetBuffer, setFleetBuffer] = useState<number | null>(null);
  const [fleetMsg, setFleetMsg] = useState('');
  // Fleet odometer counting start — the day real use began (trial data stays out of gaps)
  const [odoStart, setOdoStart] = useState<string | null>(null);
  const [odoStartMsg, setOdoStartMsg] = useState('');
  const [odoStartBusy, setOdoStartBusy] = useState(false);
  const [ferryAutoReleaseTime, setFerryAutoReleaseTime] = useState<string>('05:00');
  const [ferryAutoReleaseMsg, setFerryAutoReleaseMsg] = useState('');
  const [ferryAutoReleaseBusy, setFerryAutoReleaseBusy] = useState(false);
  const [fleetError, setFleetError] = useState('');

  // ---------- Approval Workflows (amount bands, design §8) state ----------
  interface WfStep { id?: string; level: number; roleName: string; minApprovals?: number }
  interface Wf { id: string; module: string; name: string; active: boolean; minAmount: string | null; maxAmount: string | null; steps: WfStep[] }
  const [workflows, setWorkflows] = useState<Wf[]>([]);
  const [wfModules, setWfModules] = useState<string[]>([]);
  const [wfLoading, setWfLoading] = useState(false);
  const [wfEdit, setWfEdit] = useState<Wf | null>(null);        // editing an existing workflow
  const [wfCreate, setWfCreate] = useState(false);              // create modal open
  const [wfName, setWfName] = useState('');
  const [wfModule, setWfModule] = useState('');
  const [wfMin, setWfMin] = useState('');
  const [wfMax, setWfMax] = useState('');
  const [wfSteps, setWfSteps] = useState<WfStep[]>([{ level: 1, roleName: 'DEPARTMENT_HEAD', minApprovals: 1 }]);
  const [wfBusy, setWfBusy] = useState(false);
  const [wfMsg, setWfMsg] = useState('');
  const [wfError, setWfError] = useState('');

  // ---------- Public Holidays editor state ----------
  const now = new Date();
  const [holYear, setHolYear] = useState(now.getFullYear());
  const [holidays, setHolidays] = useState<Holiday[] | null>(null);
  const [holDirty, setHolDirty] = useState(false);
  const [holMsg, setHolMsg] = useState('');
  const [holError, setHolError] = useState('');
  const [holBusy, setHolBusy] = useState(false);
  const [newHol, setNewHol] = useState({ date: '', name: '' });
  const [bulkHol, setBulkHol] = useState<string>('');
  const [showBulkHol, setShowBulkHol] = useState(false);

  // ---------- Telegram (driver notifications) state ----------
  const [tgCfg, setTgCfg] = useState<TelegramConfig | null>(null);
  const [tgBot, setTgBot] = useState<{ botUsername: string | null; configured: boolean } | null>(null);
  const [tgMsg, setTgMsg] = useState('');
  const [tgError, setTgError] = useState('');
  const [tgTestChat, setTgTestChat] = useState('');
  const [tgTestResult, setTgTestResult] = useState<{ ok: boolean; error?: string } | null>(null);
  const [tgBusy, setTgBusy] = useState(false);
  const [tgTtlDraft, setTgTtlDraft] = useState('30');
  const [tgInfoTtlDraft, setTgInfoTtlDraft] = useState('120');
  const [tgDigestTtlDraft, setTgDigestTtlDraft] = useState('180');
  const [tgActionTtlDraft, setTgActionTtlDraft] = useState('0');
  // Driver wording history (who changed the text, when, and restore previous wording)
  const [dmHistory, setDmHistory] = useState<DriverTemplateHistoryEntry[] | null>(null);
  const [dmHistoryOpen, setDmHistoryOpen] = useState(false);
  const [dmHistoryBusy, setDmHistoryBusy] = useState(false);
  const [dmHistoryError, setDmHistoryError] = useState('');
  const [dmRestore, setDmRestore] = useState<DriverTemplateHistoryEntry | null>(null);

  // ---------- Email notifications (P3-4, Req 17 / ND-5) state ----------
  const [emCfg, setEmCfg] = useState<EmailConfig | null>(null);
  const [emMsg, setEmMsg] = useState('');
  const [emError, setEmError] = useState('');
  const [emBusy, setEmBusy] = useState(false);
  const [emPortDraft, setEmPortDraft] = useState('');
  const [emTestTo, setEmTestTo] = useState('');
  const [emTestResult, setEmTestResult] = useState<{ ok: boolean; message?: string } | null>(null);
  const [emDeliveries, setEmDeliveries] = useState<EmailDelivery[] | null>(null);
  const [emCounts, setEmCounts] = useState<{ pending: number; sent: number; failed: number } | null>(null);
  const [emDeliveryError, setEmDeliveryError] = useState('');
  const [emDeliveryBusy, setEmDeliveryBusy] = useState(false);
  /** expanded delivery row ids (body + last error stay hidden until opened) */
  const [emOpen, setEmOpen] = useState<Record<string, boolean>>({});

  // ---------- Telegram join requests (draft → approve / re-assign) ----------
  const [joins, setJoins] = useState<TgJoin[] | null>(null);
  const [joinsLoading, setJoinsLoading] = useState(false);
  const [joinSearch, setJoinSearch] = useState('');
  const [joinBusyId, setJoinBusyId] = useState<string | null>(null);
  const [joinCounts, setJoinCounts] = useState<JoinCounts | null>(null);
  const [joinStatus, setJoinStatus] = useState<'PENDING' | 'APPROVED' | 'REJECTED' | 'ALL'>('PENDING');
  const [joinPage, setJoinPage] = useState(1);
  const [joinTotal, setJoinTotal] = useState(0);
  const [joinPageSize, setJoinPageSize] = useState(50);
  // the box edits instantly; the server search follows it (debounced) so every
  // keystroke does not fire a request, and the page resets to the first one
  const [joinSearchQ, setJoinSearchQ] = useState('');
  useEffect(() => {
    const t = setTimeout(() => { setJoinSearchQ(joinSearch.trim()); setJoinPage(1); }, 350);
    return () => clearTimeout(t);
  }, [joinSearch]);
  const [joinUsers, setJoinUsers] = useState<PickUser[]>([]);
  const [joinDrivers, setJoinDrivers] = useState<PickDriver[]>([]);
  const [joinPick, setJoinPick] = useState<Record<string, { kind: 'user' | 'driver'; id: string }>>({});
  const [joinEditing, setJoinEditing] = useState<Record<string, boolean>>({}); // APPROVED rows: pickers stay hidden until the admin clicks Re-assign
  const [unbindJoin, setUnbindJoin] = useState<TgJoin | null>(null); // in-app confirm (replaces window.confirm)
  const [deleteJoin, setDeleteJoin] = useState<TgJoin | null>(null); // in-app confirm for permanent removal
  const [joinMsg, setJoinMsg] = useState('');
  const [joinError, setJoinError] = useState('');
  // chat bind-history dialog state
  const [histChat, setHistChat] = useState<{ chatId: string; name: string } | null>(null);
  const [histRows, setHistRows] = useState<ChatHistoryRow[] | null>(null);
  const [histError, setHistError] = useState('');
  // Every loader below can start again before the previous answer arrives (a tab,
  // a search box, a month picker, a History dialog). Only the newest request may
  // write its state — see util/latestRequest.
  const histLatest = useLatestRequest();
  const joinsLatest = useLatestRequest();
  const budgetsLatest = useLatestRequest();
  const holidaysLatest = useLatestRequest();
  const countsLatest = useLatestRequest();
  const workflowsLatest = useLatestRequest();
  const accountsLatest = useLatestRequest();
  const tgCfgLatest = useLatestRequest();
  const emCfgLatest = useLatestRequest();
  const emDelLatest = useLatestRequest();
  const tgBotLatest = useLatestRequest();
  const pickersLatest = useLatestRequest();
  const adLatest = useLatestRequest();
  const ttLatest = useLatestRequest();
  const fleetBufLatest = useLatestRequest();
  const budgetAcctsLatest = useLatestRequest();
  const acctCatsLatest = useLatestRequest();

  const loadJoinCounts = useCallback(() => {
    const still = countsLatest.begin();
    api<JoinCounts>('/settings/telegram/joins/counts')
      .then((c) => { if (still()) setJoinCounts(c); })
      .catch(() => {});
  }, []);

  const loadJoins = useCallback(() => {
    // always pass the status explicitly — omitting it makes the backend default to PENDING,
    // which broke the "All" tab (it silently showed only pending rows)
    setJoinsLoading(true);
    const still = joinsLatest.begin();
    const qs = new URLSearchParams({ status: joinStatus, page: String(joinPage), pageSize: String(joinPageSize) });
    if (joinSearchQ) qs.set('q', joinSearchQ);
    api<JoinsPage>(`/settings/telegram/joins?${qs.toString()}`)
      .then((pg) => { if (still()) { setJoins(pg.rows); setJoinTotal(pg.total); } })
      .catch((e) => {
        if (!still()) return;
        setJoins([]);
        setJoinError(e instanceof Error ? e.message : 'Failed to load join requests');
      })
      .finally(() => { if (still()) setJoinsLoading(false); });
  }, [joinStatus, joinPage, joinPageSize, joinSearchQ]);

  const load = useCallback(() => {
    const still = adLatest.begin();
    api<AdConfig>('/settings/ad').then((c) => { if (still()) setCfg(c); }).catch((e) => { if (still()) setError(e.message); });
  }, [adLatest]);

  useEffect(load, [load]);

  useEffect(() => {
    const still = ttLatest.begin();
    api<Timetable>('/settings/timetable').then((v) => { if (still()) setTt(v); }).catch((e) => { if (still()) setTtError(e instanceof Error ? e.message : 'Failed to load timetable'); });
    return () => { ttLatest.cancel(); };
  }, [ttLatest]);

  const saveTimetable = async () => {
    if (!tt) return;
    setTtBusy(true); setTtMsg(''); setTtError('');
    try {
      const saved = await api<Timetable>('/settings/timetable', { method: 'PUT', body: tt });
      setTt(saved);
      setTtMsg('Company Time Table saved — leave windows now follow these hours.');
    } catch (e) {
      setTtError(e instanceof Error ? e.message : 'Failed to save the time table');
    } finally {
      setTtBusy(false);
    }
  };

  // ---------- Procurement PR-form settings (Req 1 / P1-2, Req 3 / P1-3) ----------
  useEffect(() => {
    if (tab !== 'procurement') return;
    let live = true;
    setPrSettingsError('');
    api<ProcurementSettings>('/procurement/settings')
      .then((s) => { if (live) { setPrSettings(s); setSlaDraft(String(s.urgentSlaHours)); setStoreDraft(s.storeName ?? ''); setCurrencyDraft(prCurrencyLabel(s.currency)); } })
      .catch((e) => { if (live) setPrSettingsError(e instanceof Error ? e.message : 'Failed to load procurement settings'); });
    return () => { live = false; };
  }, [tab]);

  const savePrSettings = async (patch: Partial<ProcurementSettings>) => {
    setPrSettingsBusy(true); setPrSettingsMsg(''); setPrSettingsError('');
    try {
      const saved = await api<ProcurementSettings>('/procurement/settings', { method: 'PUT', body: patch });
      setPrSettings(saved);
      setSlaDraft(String(saved.urgentSlaHours));
      setStoreDraft(saved.storeName ?? '');
      setCurrencyDraft(prCurrencyLabel(saved.currency));
      setPrSettingsMsg('Procurement settings saved.');
    } catch (e) {
      setPrSettingsError(e instanceof Error ? e.message : 'Failed to save procurement settings');
    } finally {
      setPrSettingsBusy(false);
    }
  };

  const saveOdoStart = async (date: string | null) => {
    setOdoStartMsg('');
    setOdoStartBusy(true);
    try {
      const saved = await api<{ date: string | null }>('/settings/fleet-odometer-start', { method: 'PUT', body: { date } });
      setOdoStart(saved.date);
      setOdoStartMsg(saved.date ? `Saved — Odometer gaps counts from ${saved.date}.` : 'Cleared — Odometer gaps counts every reading again.');
    } catch (e) {
      toast(e instanceof Error ? e.message : 'Could not save the start date', 'error');
    } finally {
      setOdoStartBusy(false);
    }
  };

  // ---------- Fleet (hand-back buffer) ----------
  useEffect(() => {
    if (tab !== 'fleet') return;
    const still = fleetBufLatest.begin();
    api<number>('/settings/fleet-buffer').then((m) => { if (still()) setFleetBuffer(m); }).catch(() => { if (still()) setFleetBuffer(30); });
    api<{ date: string | null }>('/settings/fleet-odometer-start')
      .then((r) => { if (still()) setOdoStart(r.date); })
      .catch(() => { if (still()) setOdoStart(null); });
    api<{ time: string }>('/settings/ferry-auto-release-time')
      .then((r) => { if (still()) setFerryAutoReleaseTime(r.time || '05:00'); })
      .catch(() => { if (still()) setFerryAutoReleaseTime('05:00'); });
    return () => { fleetBufLatest.cancel(); };
  }, [tab, fleetBufLatest]);

  const saveFleetBuffer = async () => {
    if (fleetBuffer == null) return;
    setFleetMsg(''); setFleetError('');
    try {
      const saved = await api<{ minutes: number }>('/settings/fleet-buffer', { method: 'PUT', body: { minutes: fleetBuffer } });
      setFleetBuffer(saved.minutes);
      setFleetMsg(`Hand-back buffer saved — the fleet card now shows "likely free from ~end + ${saved.minutes} min".`);
    } catch (e) {
      setFleetError(e instanceof Error ? e.message : 'Failed to save the buffer');
    }
  };

  const saveFerryAutoReleaseTime = async () => {
    setFerryAutoReleaseMsg(''); setFleetError('');
    setFerryAutoReleaseBusy(true);
    try {
      const saved = await api<{ time: string }>('/settings/ferry-auto-release-time', { method: 'PUT', body: { time: ferryAutoReleaseTime } });
      setFerryAutoReleaseTime(saved.time);
      setFerryAutoReleaseMsg(`Auto-release cutoff saved — previous-day OPEN ferry trips auto-release at ${saved.time} (Asia/Yangon).`);
    } catch (e) {
      setFleetError(e instanceof Error ? e.message : 'Failed to save the auto-release cutoff');
    } finally {
      setFerryAutoReleaseBusy(false);
    }
  };

  // ---------- Approval Workflows (amount bands, design §8) ----------
  const loadWorkflows = useCallback(() => {
    setWfLoading(true); setWfError('');
    const still = workflowsLatest.begin();
    Promise.all([
      api<Wf[]>('/workflows'),
      api<string[]>('/workflows/modules'),
    ])
      .then(([wfs, mods]) => { if (still()) { setWorkflows(wfs); setWfModules(mods); } })
      .catch((e) => { if (still()) setWfError(e instanceof Error ? e.message : 'Failed to load workflows'); })
      .finally(() => { if (still()) setWfLoading(false); });
  }, []);

  useEffect(() => {
    if (tab !== 'workflows') return;
    loadWorkflows();
  }, [tab, loadWorkflows]);

  // ---------- Monthly budgets (R7, §9) loader ----------
  const loadBudgets = useCallback(() => {
    const still = budgetsLatest.begin();
    api<BudgetRow[]>(`/budgets?year=${budgetYear}&month=${budgetMonth}`)
      .then((rows) => { if (still()) setBudgets(rows); })
      .catch((e) => { if (still()) setBudgetError(e.message); });
  }, [budgetYear, budgetMonth]);

  /** CSV export of the visible month — same pattern as the Inventory
   *  spending/ledger CSVs (auth header → blob → anchor download); `q` keeps
   *  the download in sync with the account filter. */
  const downloadBudgetsCsv = async () => {
    setBudgetCsvBusy(true);
    setBudgetError('');
    try {
      const qs = new URLSearchParams({ year: String(budgetYear), month: String(budgetMonth) });
      const q = budgetQuery.trim();
      if (q) qs.set('q', q);
      const res = await fetch(`/api/budgets/csv?${qs.toString()}`, {
        headers: { Authorization: `Bearer ${getToken()}` },
      });
      if (!res.ok) throw new Error('Export failed');
      const blob = await res.blob();
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `budgets-${budgetYear}-${String(budgetMonth).padStart(2, '0')}.csv`;
      a.click();
      URL.revokeObjectURL(a.href);
    } catch (e) {
      setBudgetError(e instanceof Error ? e.message : 'Export failed');
    } finally {
      setBudgetCsvBusy(false);
    }
  };
  useEffect(() => {
    if (tab !== 'budgets') return;
    const still = budgetAcctsLatest.begin();
    api<{ id: string; code?: string | null; name: string }[]>('/procurement/accounts').then((rows) => {
      if (still()) setBudgetAccounts(rows.filter((r) => (r as { active?: boolean }).active !== false));
    }).catch(() => { if (still()) setBudgetAccounts([]); });
    loadBudgets();
  }, [tab, loadBudgets, budgetAcctsLatest]);

  // ---------- Chart of accounts (Account master CRUD) ----------
  const loadAccounts = useCallback(() => {
    setAcctLoading(true);
    const still = accountsLatest.begin();
    // ?all=1 includes inactive rows — the management table must show them
    api<AcctRow[]>('/procurement/accounts?all=1')
      .then((rows) => { if (still()) setAccts(rows); })
      .catch((e) => { if (still()) setAcctError(e.message); })
      .finally(() => { if (still()) setAcctLoading(false); });
  }, []);

  useEffect(() => {
    if (tab !== 'accounts') return;
    loadAccounts();
    const still = acctCatsLatest.begin();
    api<AcctCat[]>('/procurement/account-categories').then((rows) => { if (still()) setAcctCats(rows); }).catch(() => { if (still()) setAcctCats([]); });
    return () => { acctCatsLatest.cancel(); };
  }, [tab, loadAccounts, acctCatsLatest]);

  const openAcctCreate = () => {
    setAcctEdit(null); setAcctCode(''); setAcctName(''); setAcctCat(''); setAcctActive(true);
    setAcctMsg(''); setAcctError('');
    setAcctCreate(true);
  };

  const openAcctEdit = (a: AcctRow) => {
    setAcctCreate(false);
    setAcctEdit(a); setAcctCode(a.code ?? ''); setAcctName(a.name); setAcctCat(a.categoryId ?? ''); setAcctActive(a.active);
    setAcctMsg(''); setAcctError('');
  };

  const saveAcct = async () => {
    setAcctBusy(true); setAcctError(''); setAcctMsg('');
    const body = { code: acctCode.trim(), name: acctName.trim(), categoryId: acctCat || null, active: acctActive };
    try {
      if (acctEdit) {
        await api(`/procurement/accounts/${acctEdit.id}`, { method: 'PATCH', body });
        setAcctMsg(`Account "${body.name}" saved.`);
      } else {
        await api('/procurement/accounts', { method: 'POST', body });
        setAcctMsg(`Account "${body.name}" created.`);
      }
      setAcctCreate(false); setAcctEdit(null);
      loadAccounts();
    } catch (e) {
      setAcctError(e instanceof Error ? e.message : 'Failed to save account');
    } finally {
      setAcctBusy(false);
    }
  };

  const toggleAcctActive = async (a: AcctRow) => {
    setAcctBusy(true); setAcctError(''); setAcctMsg('');
    try {
      await api(`/procurement/accounts/${a.id}`, { method: 'PATCH', body: { active: !a.active } });
      setAcctMsg(a.active ? `Account "${a.name}" deactivated — it no longer appears in form pickers.` : `Account "${a.name}" activated.`);
      loadAccounts();
    } catch (e) {
      setAcctError(e instanceof Error ? e.message : 'Failed to update the account');
    } finally {
      setAcctBusy(false);
    }
  };

  const deleteAcct = async () => {
    if (!acctDelete) return;
    setAcctBusy(true); setAcctError(''); setAcctMsg('');
    try {
      await api(`/procurement/accounts/${acctDelete.id}`, { method: 'DELETE' });
      setAcctMsg(`Account "${acctDelete.name}" deleted.`);
      setAcctDelete(null);
      loadAccounts();
    } catch (e) {
      // 409 in-use → the server message says "deactivate instead"; keep it visible
      setAcctError(e instanceof Error ? e.message : 'Failed to delete the account');
      setAcctDelete(null);
    } finally {
      setAcctBusy(false);
    }
  };

  const saveBudget = async () => {
    setBudgetError('');
    setBudgetMsg('');
    setBudgetBusy(true);
    try {
      await api('/budgets', {
        method: 'POST',
        body: {
          accountId: budgetAccount,
          year: Number(budgetYear),
          month: Number(budgetMonth),
          amount: Number(budgetAmount),
        },
      });
      setBudgetMsg('Budget saved');
      setBudgetAmount('');
      loadBudgets();
    } catch (e) {
      setBudgetError(e instanceof Error ? e.message : 'Failed to save budget');
    } finally {
      setBudgetBusy(false);
    }
  };

  const removeBudget = async (id: string) => {
    setBudgetError('');
    setBudgetMsg('');
    setBudgetBusy(true);
    try {
      await api(`/budgets/${id}`, { method: 'DELETE' });
      setBudgetMsg('Budget removed');
      loadBudgets();
    } catch (e) {
      setBudgetError(e instanceof Error ? e.message : 'Failed to remove budget');
    } finally {
      setBudgetBusy(false);
    }
  };

  const openWfCreate = () => {
    setWfName(''); setWfModule(wfModules[0] ?? 'PURCHASE_REQUEST');
    setWfMin(''); setWfMax('');
    setWfSteps([{ level: 1, roleName: 'DEPARTMENT_HEAD', minApprovals: 1 }]);
    // stale banners from a previous attempt would mislead — clear on every open
    setWfMsg(''); setWfError('');
    setWfCreate(true);
  };

  const openWfEdit = (wf: Wf) => {
    setWfEdit(wf); setWfName(wf.name); setWfModule(wf.module);
    setWfMin(wf.minAmount != null ? String(Number(wf.minAmount)) : '');
    setWfMax(wf.maxAmount != null ? String(Number(wf.maxAmount)) : '');
    setWfSteps(wf.steps.map((s) => ({ level: s.level, roleName: s.roleName, minApprovals: s.minApprovals })));
    setWfMsg(''); setWfError('');
  };

  const saveWf = async () => {
    setWfBusy(true); setWfMsg(''); setWfError('');
    const body = {
      name: wfName.trim(),
      minAmount: wfMin === '' ? null : Number(wfMin),
      maxAmount: wfMax === '' ? null : Number(wfMax),
      steps: wfSteps.map((s, i) => ({ level: i + 1, roleName: s.roleName, minApprovals: s.minApprovals ?? 1 })),
    };
    try {
      if (wfCreate) {
        await api('/workflows', { method: 'POST', body: { module: wfModule, ...body } });
        setWfMsg(`Workflow "${wfName}" created and active.`);
      } else if (wfEdit) {
        await api(`/workflows/${wfEdit.id}`, { method: 'PATCH', body });
        setWfMsg(`Workflow "${wfName}" saved. New PR submissions route through it immediately.`);
      }
      setWfCreate(false);
      setWfEdit(null);
      setWfError('');
      loadWorkflows();
    } catch (e) {
      setWfError(e instanceof Error ? e.message : 'Failed to save the workflow');
    } finally {
      setWfBusy(false);
    }
  };

  const toggleWfActive = async (wf: Wf) => {
    setWfError(''); setWfMsg('');
    try {
      await api(`/workflows/${wf.id}`, { method: 'PATCH', body: { active: !wf.active } });
      loadWorkflows();
    } catch (e) {
      setWfError(e instanceof Error ? e.message : 'Failed to change the workflow');
    }
  };

  useEffect(() => {
    // the token is masked in the response; the field starts empty so nothing is
    // saved back unless the admin actually types a new one
    const stillCfg = tgCfgLatest.begin();
    const stillBot = tgBotLatest.begin();
    const stillPick = pickersLatest.begin();
    api<TelegramConfig>('/settings/telegram')
      .then((c) => {
        if (stillCfg()) {
          setTgCfg({ ...c, botToken: '' });
          setDmBaseline({ ...(c.driverTemplates ?? {}) });
          setTgTtlDraft(String(c.carFormTtlMinutes ?? 30));
          setTgInfoTtlDraft(String(c.messageRetention?.infoTtlMinutes ?? 120));
          setTgDigestTtlDraft(String(c.messageRetention?.digestTtlMinutes ?? 180));
          setTgActionTtlDraft(String(c.messageRetention?.actionTtlMinutes ?? 0));
        }
      })
      .catch((e) => { if (stillCfg()) setTgError(e.message); });
    api<{ botUsername: string | null; configured: boolean }>('/telegram/me')
      .then((b) => { if (stillBot()) setTgBot({ botUsername: b.botUsername, configured: b.configured }); })
      .catch(() => {});
    loadJoins();
    if (tab === 'joins') loadJoinCounts();
    if (tab === 'telegram' || tab === 'joins') {
      fetchAll<PickUser>('/users').then((u) => { if (stillPick()) setJoinUsers(u); }).catch(() => {});
      api<PickDriver[]>('/fleet/drivers').then((d) => { if (stillPick()) setJoinDrivers(d); }).catch(() => {});
    }
  }, [loadJoins, loadJoinCounts, tab]);

  // Driver wording groups: Group -> Sub-group -> fields. Keys/labels/rows match the
  // backend DRIVER_TEMPLATES keys in telegram/driver-templates (grouping only).
  const DRIVER_GROUPS: { group: string; hint: string; subs: { sub: string; fields: [string, string, number][] }[] }[] = [
    {
      group: 'Odometer — CAR trips',
      hint: 'For a normal car assignment (Ready / Back at Office).',
      subs: [
        { sub: 'Ask — photo + number prompts', fields: [
          ['askReadyHead', 'Ready head (before departure)', 4],
          ['askBackHead', 'Back head (return)', 4],
          ['askNumberFirst', 'Then: send the number', 2],
          ['askNumberKnown', 'Number already known — photo only', 2],
        ] },
        { sub: 'Confirm — photo matches number', fields: [
          ['askConfirmPhotoNumber', 'Confirm card text', 3],
          ['askConfirmButtonOk', 'Button: correct — record', 1],
          ['askConfirmButtonFix', 'Button: fix number', 1],
        ] },
        { sub: 'Number first', fields: [
          ['askNumberKept', 'Number kept — send photo', 2],
          ['askSendNumberOnly', 'Number only, no photo yet', 2],
          ['askNumberOnlyWithPhoto', 'Number only — photo present', 1],
          ['bareNumberKept', 'Bare number, no tap yet', 3],
        ] },
        { sub: 'Photo received', fields: [
          ['photoReceivedAskNumber', 'Photo received — ask number', 1],
          ['photoConfirmText', 'Photo confirm text', 2],
          ['photoTooBig', 'Photo too large', 1],
          ['photoGetFailed', 'Photo could not be fetched', 1],
          ['odoDocumentAsPhoto', 'Photo sent as a document — ask to send as Photo', 1],
        ] },
        { sub: 'Saved leg-card captions (clean cards)', fields: [
          ['legStartCaption', 'Start Odometer final card caption (uses {km} {docNumber} {vehicleNo} {time})', 3],
          ['legEndCaption', 'End Odometer final card caption (uses {km} {docNumber} {vehicleNo} {time})', 3],
        ] },
      ],
    },
    {
      group: 'Recorded, Cancel & Fix',
      hint: 'Wording after the driver records, cancels, or must retry.',
      subs: [
        { sub: 'Recorded', fields: [
          ['recordSuccessReady', 'Recorded: Ready', 3],
          ['odoAutoReadyPrompt', 'Auto Ready prompt', 2],
          ['odoAutoNoTrip', 'Auto odometer: no single live trip', 2],
          ['odoDepartNext', 'Next: press Depart', 2],
          ['odoOtherTripActive', 'Odometer blocked by another live trip (uses {doc})', 2],
          ['carBackTapFirst', 'Odometer sent before Back tap — trip exists, tap Back (uses {doc})', 2],
          ['reminderStaleCarReturn', 'Stale car trip — close guidance (uses {doc})', 3],
          ['recordSuccessBack', 'Recorded: Back at Office', 3],
          ['confirmRecorded', 'Confirm card after record', 1],
        ] },
        { sub: 'Cancel & retry', fields: [
          ['cancelDone', 'Cancelled', 1],
          ['fixNumberPrompt', 'Fix: type the correct number', 2],
          ['rejectRetryPrompt', 'Retry after refusal', 1],
          ['rejectSamePhotoCar', 'Same photo sent twice — CAR trips (Telegram)', 3],
        ] },
        { sub: 'Refusal wording', fields: [
          ['rejectBelowDeparture', 'Number below the last/start kilo', 4],
          ['rejectBelowLastReturn', 'Start number below the last recorded return — Car & Ferry (uses {vehicleNo} {lastReturnKm} {km})', 4],
          ['rejectGeneric', 'Other refusals', 3],
        ] },
        { sub: 'Toasts', fields: [
          ['fixNumberToast', 'Fix toast', 1],
          ['confirmExpiredToast', 'Confirm expired toast', 1],
          ['confirmNoNumberToast', 'No number toast', 1],
          ['confirmDoneToast', 'Done toast', 1],
          ['confirmFailedToast', 'Failed toast', 1],
        ] },
      ],
    },
    {
      group: 'Assignment card text',
      hint: 'The two free-text sentences and the button labels on the driver assignment card. The route/vehicle lines are layout and stay in code.',
      subs: [
        {
          sub: 'Card wording',
          fields: [
            ['cardGuide', 'Guide paragraph (📌 Odometer reminder)', 4],
            ['cardNotedPrompt', 'Prompt before Noted (fresh card)', 2],
            ['cardCancelledBanner', 'Cancelled card: banner (uses {docNumber})', 1],
            ['cardCancelledBy', 'Cancelled card: who cancelled (uses {byWhom} {commentPart})', 1],
            ['cardCancelledButtonsDead', 'Cancelled card: buttons dead note', 1],
            ['msgReceivedAck', '/msg acknowledgement', 1],
          ],
        },
        { sub: 'Vehicle confirm', fields: [
          ['vehConfirmText', 'Vehicle confirm prompt (uses {vehicleNo} {carNumber} {model})', 2],
          ['vehConfirmYes', 'Button: Yes', 1],
          ['vehConfirmNo', 'Button: No', 1],
          ['vehConfirmWrongVehicle', 'Wrong vehicle notice', 2],
        ] },
        { sub: 'Button labels', fields: [
          ['btnNoted', 'Button: Noted', 1],
          ['btnReady', 'Button: Ready', 1],
          ['btnDepart', 'Button: Depart', 1],
          ['btnBackAtOffice', 'Button: Back at Office', 1],
          ['btnLate', 'Button: Late (ETA delay)', 1],
          ['btnRequesterArrived', 'Button: Requester arrived', 1],
          ['btnRequesterArrivedDone', 'Button: Requester arrived — after tap (uses {time})', 1],
          ['btnBothTrips', 'Button: Back at Office — BOTH trips', 1],
        ] },
        { sub: 'ETA delay (clock button flow)', fields: [
          ['etaAskPrompt', 'ETA: how late prompt', 2],
          ['etaMinutes30', 'ETA: +30 minutes', 1],
          ['etaMinutes60', 'ETA: +1 hour', 1],
          ['etaMinutes180', 'ETA: +3 hours', 1],
          ['etaCustomButton', 'ETA: type my own time', 1],
          ['etaCustomPrompt', 'ETA: type the time prompt', 2],
          ['etaChooseToast', 'ETA: choose a time toast', 1],
          ['etaTypeTimeToast', 'ETA: type the time toast', 1],
        ] },
        { sub: 'Return-ETA card buttons', fields: [
          ['retaMinutes30', 'Return ETA: +30 minutes', 1],
          ['retaMinutes60', 'Return ETA: +1 hour', 1],
          ['retaMinutes120', 'Return ETA: +2 hours', 1],
        ] },
      ],
    },
    {
      group: 'Report Issue — driver chat',
      hint: 'Prompts for the Telegram Report Issue flow: location → dashboard photo → car A end odometer.',
      subs: [
        { sub: 'Driver card button', fields: [
          ['btnReportIssue', 'Report Issue button label', 1],
        ] },
        { sub: 'Prompts', fields: [
          ['issueAskLocation', 'Ask location (first prompt)', 2],
          ['issueAskPhoto', 'Ask photo', 2],
          ['issueAskEndOdo', 'Ask End Odometer km', 2],
          ['issueAskLocationFirst', 'Photo sent before location', 1],
          ['issueAskEndOdoNumber', 'Photo sent at End Odometer step', 1],
          ['issueEndOdoNeedsPhoto', 'End Odometer needs a photo', 2],
          ['issueEndOdoInvalid', 'Invalid End Odometer number', 1],
        ] },
        { sub: 'Status, errors & cancel', fields: [
          ['issueReported', 'Issue reported — success', 1],
          ['issueCancelled', 'Cancelled', 1],
          ['issuePhotoTooBig', 'Photo too large', 1],
          ['issuePhotoGetFailed', 'Photo fetch failed', 1],
          ['issueReportFailed', 'Report failed — fallback error', 1],
          ['issueStartToast', 'Start toast', 1],
        ] },
      ],
    },
    {
      group: 'Issue, replacement & INCOMPLETE notices',
      hint: 'In-app notifications (and their Telegram mirror) sent when a driver reports an issue, Administration assigns a replacement car, or the request is closed as INCOMPLETE.',
      subs: [
        { sub: 'Issue reported', fields: [
          ['carIssueRequesterTitle', 'Requester title (uses {doc})', 1],
          ['carIssueRequesterBody', 'Requester body (uses {reason}, {details})', 2],
          ['carIssueAdminTitle', 'Admin title (uses {doc})', 1],
          ['carIssueAdminBody', 'Admin body (uses {reason}, {details})', 2],
          ['carIssueLocationPart', 'Detail: location part (uses {location})', 1],
          ['carIssueEndOdoPart', 'Detail: end odometer part (uses {km})', 1],
        ] },
        { sub: 'Replacement assigned', fields: [
          ['carReplacementAssignedTitle', 'Title (uses {doc})', 1],
          ['carReplacementAssignedBody', 'Body (uses {vehicle}, {model}, {driverNote}, {oldVehicle}, {code})', 5],
          ['carReplacementDriverNote', 'With-driver note (uses {driver})', 1],
        ] },
        { sub: 'Request INCOMPLETE', fields: [
          ['carRequestIncompleteTitle', 'Title (uses {doc})', 1],
          ['carRequestIncompleteBody', 'Body (uses {reason})', 1],
        ] },
        { sub: 'Waiting handover & odometer superseded notices', fields: [
          ['carWaitingHandoverAdminTitle', 'Admin title (uses {doc})', 1],
          ['carWaitingHandoverAdminBody', 'Admin body (uses {vehicle}, {oldDriver}, {driver})', 3],
          ['carOdoSupersededTitle', 'Title (uses {doc})', 1],
          ['carOdoSupersededBody', 'Body (uses {km}, {vehicle})', 2],
        ] },
      ],
    },
    {
      group: 'Driver handover — Take Over / Hand Over',
      hint: 'Cards and prompts for changing the driver after Ready or departure: the new driver taps Take Over and sends the handover odometer; the previous driver taps Hand Over.',
      subs: [
        { sub: 'Buttons & cards', fields: [
          ['btnTakeOver', 'Take Over button', 1],
          ['btnHandOver', 'Hand Over button', 1],
          ['handoverRequestText', 'Hand Over card (uses {doc}, {driver}, {vehicle})', 3],
          ['handoverCardWaiting', 'Hand Over recorded card (uses {doc}, {time})', 2],
          ['handoverCardDone', 'Handover complete card (uses {doc}, {time})', 2],
        ] },
        { sub: 'Take Over prompts, status & errors', fields: [
          ['takeoverAskPhoto', 'Ask dashboard photo', 2],
          ['takeoverAskOdo', 'Ask handover odometer km', 2],
          ['takeoverOdoNeedsPhoto', 'Odometer needs photo', 1],
          ['takeoverOdoInvalid', 'Invalid odometer number', 1],
          ['takeoverPhotoTooBig', 'Photo too large', 1],
          ['takeoverPhotoGetFailed', 'Photo fetch failed', 1],
          ['takeoverCancelled', 'Cancelled', 1],
          ['takeoverDone', 'Take Over complete', 1],
          ['takeoverWaitingHandover', 'Odometer recorded — waiting Hand Over', 2],
          ['takeoverStartToast', 'Start toast', 1],
          ['takeoverDoneToast', 'Take Over done toast', 1],
          ['takeoverWaitingHandoverToast', 'Waiting Hand Over toast', 1],
          ['handoverRecordedToast', 'Hand Over recorded toast', 1],
          ['handoverDoneToast', 'Handover complete toast', 1],
        ] },
      ],
    },
    {
      group: 'Stage Gates & Button Acks',
      hint: 'Short pop-up toasts when a tap is blocked, and button acknowledgements.',
      subs: [
        { sub: 'Stage gates', fields: [
          ['gateNotedFirstToast', 'Noted before Ready', 1],
          ['gateReadyFirstToast', 'Finish Ready first', 1],
          ['gateDepartFirstToast', 'Depart before Back', 1],
          ['tripChangeNotice', 'Trip change notice (uses {doc}, {changes})', 4],
          ['tripChangeAckButton', 'Trip change notice: Acknowledge button', 1],
          ['tripChangeAckToast', 'Trip change notice: acknowledged toast', 1],
          ['liveShareNotice', 'Live share driver notice (uses {doc}, {partner}, {destination}, {requester})', 4],
          ['departDoneToast', 'Toast: Depart recorded', 1],
          ['nextTripBlockedToast', 'Next-trip guard blocked (uses {doc})', 1],
          ['gateReadyToast', 'Ready — send photo + number', 1],
          ['gateBackToast', 'Back — send photo + number', 1],
          ['bothNeedOdoToast', 'BOTH trips need the reading', 1],
          ['bothDoneToast', 'BOTH trips done', 1],
          ['bothConfirmToast', 'BOTH trips confirm', 1],
        ] },
        { sub: 'Button acknowledgements', fields: [
          ['ackNoted', 'Toast: Noted', 1],
          ['ackReady', 'Toast: Ready', 1],
          ['ackBack', 'Toast: Back at Office', 1],
        ] },
        { sub: 'Error toasts', fields: [
          ['toastAssignmentNotFound', 'Error: assignment not found', 1],
          ['toastNoPermission', 'Error: no permission', 1],
          ['toastInvalidRequest', 'Error: invalid request', 1],
          ['toastTripFinished', 'Error: trip already finished', 1],
          ['toastDelayBadRequest', 'Error: bad delay request', 1],
          ['toastNotRequester', 'Error: not the requester', 1],
          ['toastTripFinishedDelay', 'Error: trip finished — delay', 1],
          ['toastTripFinishedEta', 'Error: trip finished — return ETA', 1],
        ] },
      ],
    },
    {
      group: '/ferry — driver trip',
      hint: 'For the /ferry short trip flow (separate from CAR trips).',
      subs: [
        { sub: 'Start', fields: [
          ['ferryCommandWhileOdoPending', '/ferry while odometer pending', 1],
          ['ferryNotDriver', 'Not a driver', 1],
          ['ferryAskPhoto', 'Ask photo + number (start, uses {vehicleNo})', 2],
          ['ferryAskNumber', 'Ask number', 1],
          ['ferryNumberSavedAskPhoto', 'Number saved — ask new photo (uses {km})', 3],
          ['ferryPickCar', 'Pick a car', 1],
          ['ferryNoCars', 'No cars free', 1],
          ['ferryDriverBlocked', 'Driver blocked', 1],
        ] },
        { sub: 'Return', fields: [
          ['ferryAskReturnPhoto', 'Ask photo/number (return, uses {vehicleNo})', 2],
          ['ferryAskReturnNumber', 'Ask number (return, uses {vehicleNo})', 2],
          ['ferryStartNumberMissing', 'Start number missing', 2],
          ['ferryReturnHead', 'Return head', 1],
          ['ferryLongOpen', 'Long-open note', 1],
          ['ferryReturnDone', 'Return done (uses {vehicleNo} {from} {to} {kmPart})', 2],
          ['ferryReturnNewTrip', 'New trip hint', 1],
        ] },
        { sub: 'Done & errors', fields: [
          ['ferryStartDone', 'Start done', 2],
          ['ferryCancelled', 'Ferry cancelled', 1],
          ['ferryCancelAfterStart', 'Cancel after start', 2],
          ['ferryError', 'Error prefix', 1],
          ['ferryLiveCarBlock', 'Ferry blocked: live car trip (uses {doc} {vehicleNo})', 3],
          ['ferryCarHeldBlock', 'Ferry blocked: car still assigned (uses {doc} {vehicleNo})', 3],
          ['ferryOldLegBlock', 'Ferry blocked: old car still returning', 2],
          ['ferryOpenTripBlock', 'Ferry blocked: open ferry trip exists', 2],
          ['ferryLatePhotoAttached', 'Late return photo attached (uses {vehicleNo} {km})', 3],
          ['ferryLatePhotoExpired', 'Late return photo expired (uses {minutes})', 2],
          ['ferryLatePhotoAlready', 'Late return photo already on file', 2],
          ['ferryLatePhotoSamePhoto', 'Late return photo same as start', 2],
          ['ferryLatePhotoNoMatch', 'Late return photo: no matching trip', 3],
          ['ferryRejectedOdoNudge', 'Refused kilo reminder (1 h later, OPEN trips)', 6],
          ['ferryCancelButton', 'Cancel button (ferry return, long-open trip)', 1],
          ['rejectSamePhotoFerry', 'Same photo sent twice — FERRY trips (Telegram)', 3],
        ] },
      ],
    },
    {
      group: 'Ferry auto-nudges',
      hint: 'Messages the bot sends automatically for stalled ferry trips.',
      subs: [
        { sub: 'Nudges', fields: [
          ['ferryNudgeOpen', 'Open trip nudge (photo/kilo missing)', 1],
          ['ferryNudgeReturn', 'Return leg nudge (12 h, no return odo, uses {autoReleaseTime})', 2],
        ] },
        { sub: 'Auto-release', fields: [
          ['ferryAutoReleasedDriver', 'Auto-released — driver notice (uses {vehicleNo}, {startedDate}, {releasedDate}, {autoReleaseTime})', 7],
          ['ferryAutoReleasedAdmin', 'Auto-released — Admin notice (uses {vehicleNo}, {driverName}, {startedAt}, {hours}, {autoReleaseTime})', 6],
          ['ferryAutoReleasedFollowUp', 'Auto-released — follow-up after driver sends end photo/number or /cancel (uses {vehicleNo}, {autoReleaseTime})', 3],
        ] },
      ],
    },
    {
      group: 'Requester & trip notifications',
      hint: 'Messages sent to the requester (and Administration) when a driver acts.',
      subs: [
        { sub: 'Trip completed', fields: [
          ['tripCompletedTitle', 'Title', 1],
          ['tripCompletedBody', 'Body', 1],
        ] },
        { sub: 'Driver noted', fields: [
          ['driverNotedAdminTitle', 'Admin title', 1],
          ['driverNotedAdminBody', 'Admin body', 1],
          ['driverNotedRequesterTitle', 'Requester title', 1],
          ['driverNotedRequesterBody', 'Requester body', 4],
        ] },
        { sub: 'Car ready', fields: [
          ['carReadyRequesterTitle', 'Requester title', 1],
          ['carReadyRequesterBody', 'Requester body', 4],
          ['carReadyAdminTitle', 'Admin title', 1],
          ['carReadyAdminBody', 'Admin body', 1],
          ['carWrongVehicleAdminTitle', 'Wrong vehicle admin title', 1],
          ['carWrongVehicleAdminBody', 'Wrong vehicle admin body', 4],
        ] },
        { sub: 'Car available', fields: [
          ['carAvailableTitle', 'Title', 1],
          ['carAvailableBody', 'Body', 1],
        ] },
        { sub: 'Requester arrived', fields: [
          ['requesterArrivedTitle', 'Title', 1],
          ['requesterArrivedBody', 'Body', 4],
        ] },
        { sub: 'No-show', fields: [
          ['noShowTitle', 'Title', 1],
          ['noShowBody', 'Body', 1],
        ] },
        { sub: 'ETA', fields: [
          ['etaLateTitle', 'Late title', 1],
          ['etaLateBody', 'Late body', 1],
          ['etaMovedTitle', 'Moved ETA title', 1],
          ['etaMovedBody', 'Moved ETA body', 1],
        ] },
        { sub: 'Requester reminders', fields: [
          ['requestT30Title', 'T-30 title', 1],
          ['requestT30Body', 'T-30 body', 2],
          ['requesterOverdueTitle', 'Overdue title', 1],
          ['requesterOverdueBody', 'Overdue body', 2],
        ] },
        { sub: 'Requester wait cap', fields: [
          ['waitCapReachedText', 'Cap reached text', 2],
          ['adminWaitCapTitle', 'Admin wait-cap card title', 1],
          ['adminWaitCapBody', 'Admin wait-cap card body', 2],
          ['adminWaitCapButton', 'Admin wait-cap button', 1],
          ['adminWaitReasonPrompt', 'Admin wait reason prompt', 2],
          ['adminWaitExtendedText', 'Admin wait extended confirmation', 2],
          ['adminWaitExtendedBody', 'Admin wait-extended notification body (uses {reason}, {until})', 2],
          ['etaClashAdminBody', 'ETA clash notification body (uses {eta}, {doc})', 2],
        ] },
      ],
    },
    {
      group: 'Driver-facing delay/ETA messages',
      hint: 'Messages sent to the driver when a requester is late or moves the return ETA.',
      subs: [
        { sub: 'Delay (requester late)', fields: [
          ['delayDriverTitle', 'Title', 1],
          ['delayDriverBody', 'Body', 1],
        ] },
        { sub: 'ETA moved', fields: [
          ['etaDriverMovedTitle', 'Title', 1],
          ['etaDriverMovedBody', 'Body', 2],
        ] },
      ],
    },
    {
      group: 'Assignment card',
      hint: 'Headings and body labels used in the driver assignment card message.',
      subs: [
        { sub: 'Headings', fields: [
          ['cardTitle', 'Title', 1],
          ['cardPickupLabel', 'Pickup label', 1],
          ['cardDestinationLabel', 'Destination label', 1],
        ] },
        { sub: 'Body labels', fields: [
          ['cardPassengersLabel', 'Passengers', 1],
          ['cardRequesterLabel', 'Requester', 1],
          ['cardTripInstructionLabel', 'Trip instruction', 1],
          ['cardEtaLabel', 'Estimated return', 1],
          ['cardSpecialRequestLabel', 'Special request', 1],
          ['cardSharedTripHeading', 'Shared trip heading', 1],
          ['cardStageNoted', 'Stage: noted', 1],
          ['cardStageReady', 'Stage: ready', 1],
          ['cardStageBack', 'Stage: back at office', 1],
          ['cardMapLink', 'Map link', 1],
        ] },
      ],
    },
    {
      group: 'Requester & delay cards',
      hint: 'Cards sent to the requester and messages on their delay/ETA responses.',
      subs: [
        { sub: 'Requester card', fields: [
          ['carReadyTitle', 'Car ready title', 1],
          ['carReadyPrompt', 'Car ready prompt', 2],
          ['rlate15Button', 'Button: +15 min', 1],
          ['rlate30Button', 'Button: +30 min', 1],
        ] },
        { sub: 'Return-ETA card', fields: [
          ['retaCardTitle', 'Title', 1],
          ['retaCardEtaLine', 'ETA line', 1],
          ['retaCardPrompt', 'Prompt', 2],
        ] },
        { sub: 'Delay & ETA responses', fields: [
          ['delayByRequester', 'Cancelled by requester', 1],
          ['delayByAdmin', 'Cancelled by admin', 1],
          ['requesterDelayConfirmText', 'Delay confirm text', 2],
          ['requesterDelayToast', 'Delay toast', 1],
          ['requesterEtaMovedText', 'ETA moved text', 2],
          ['btnRequesterNoShow', 'Button: requester no-show', 1],
          ['verdictLate', 'Verdict: late', 1],
          ['verdictEarly', 'Verdict: early', 1],
          ['verdictOnTime', 'Verdict: on time', 1],
          ['requesterArrivedToast', 'Arrived toast', 1],
          ['noShowDriverTitle', 'No-show title', 1],
          ['noShowDriverNote', 'No-show note', 2],
          ['noShowWaitDriverTitle', 'No-show wait: title', 1],
          ['noShowWaitDriverBody', 'No-show wait: body', 2],
          ['noShowToastAlready', 'No-show toast: already', 1],
          ['noShowToastSent', 'No-show toast: sent', 1],
          ['noShowAdminSuffix', 'No-show admin suffix', 2],
        ] },
      ],
    },
    {
      group: 'Error & command messages',
      hint: 'Command guards, odometer stage labels, and error toasts.',
      subs: [
        { sub: 'Commands', fields: [
          ['meetingCommandDenied', '/meeting denied', 1],
        ] },
        { sub: 'Odometer labels', fields: [
          ['odoStageStart', 'Stage: start', 1],
          ['odoStageEnd', 'Stage: end', 1],
          ['odoFailFallback', 'Fallback reason', 1],
        ] },
        { sub: 'Error toasts', fields: [
          ['delayErrReleased', 'Delay: released', 1],
          ['delayErrNotArrived', 'Delay: not arrived', 1],
          ['delayErrInvalid', 'Delay: invalid', 1],
          ['errGeneric', 'Generic error', 1],
          ['etaErrNotStarted', 'ETA: not started', 1],
          ['etaErrOnlyForward', 'ETA: only forward', 1],
          ['etaErrInvalid', 'ETA: invalid', 1],
        ] },
      ],
    },
    {
      group: 'Remaining toasts',
      hint: 'Other toast messages shown to drivers/requesters.',
      subs: [
        { sub: 'Toasts', fields: [
          ['toastNoDelayAsk', 'No delay ask', 1],
          ['toastEnterTime', 'Enter time', 1],
          ['toastEtaMovedDone', 'ETA moved done', 1],
          ['toastAlreadyRecorded', 'Already recorded', 1],
          ['toastOdoReadyPartial', 'Odo ready partial', 2],
          ['toastStaleMessage', 'Stale message', 2],
          ['toastEtaPrompt', 'ETA prompt', 2],
          ['toastEtaInvalid', 'ETA invalid', 2],
        ] },
      ],
    },
    {
      group: 'Ferry & trip reminders',
      hint: 'Ferry admin notices and trip reminder messages.',
      subs: [
        { sub: 'Ferry', fields: [
          ['ferryAdminCancelled', 'Admin cancelled', 1],
          ['ferryAdminClosed', 'Admin closed', 1],
          ['ferryAdminEdited', 'Admin edited', 1],
          ['ferryAdminAutoCompleted', 'Admin completed missing end (driver notice, uses {vehicleNo}, {startKm}, {endKm}, {note})', 2],
          ['ferryWhatNumberOnly', 'Nudge: number only', 1],
          ['ferryWhatPhotoAndNumber', 'Nudge: photo + number', 1],
          ['ferryRejectedReasonFallback', 'Rejected reason fallback', 1],
          ['ferrySummaryFooter', 'Summary footer', 2],
          ['ferryReturnPhotoMissing', 'Return photo missing', 1],
          ['ferryReturnPhotoSamePhoto', 'Return photo rejected: same as earlier photo', 2],
          ['unitMinutes', 'Unit: minutes', 1],
          ['unitHours', 'Unit: hours', 1],
        ] },
        { sub: 'Trip reminders', fields: [
          ['reminderOdoReady', 'Odo reminder: ready', 2],
          ['reminderOdoBack', 'Odo reminder: back', 2],
          ['reminderNoted', 'Noted reminder', 2],
          ['tripExpiredTitle', 'Expired title', 1],
          ['tripExpiredBodyAssigned', 'Expired body: assigned', 2],
          ['tripExpiredBodyNoCar', 'Expired body: no car', 2],
          ['tripExpiredMirrorTitle', 'Expired mirror title', 1],
          ['tripExpiredMirrorBody', 'Expired mirror body', 2],
          ['windowEndingRequesterTitle', 'Window ending: requester title', 1],
          ['windowEndingRequesterBody', 'Window ending: requester body', 1],
          ['reminderWindowEndingDriver', 'Window ending: driver', 2],
          ['reminderWindowEndingDriverTitle', 'Window ending: driver bell title (uses {doc})', 1],
          ['reminderWindowEndingDriverBody', 'Window ending: driver bell body (uses {when})', 1],
          ['reminderWindowEndingAdminTitle', 'Window ending: admin title', 1],
          ['reminderWindowEndingAdminBody', 'Window ending: admin body', 1],
          ['etaFooterNote', 'ETA footer note', 2],
          ['reminderOverdueDriver', 'Overdue driver', 2],
        ] },
      ],
    },
    {
      group: '/car — command & form',
      hint: 'The /help card, /mytrips list, /car form card, buttons, validation and toasts.',
      subs: [
        { sub: 'Help & my trips', fields: [
          ['carHelpCard', '/help card', 6],
          ['carNoTrips', 'No open trips', 2],
          ['carTripStatusPending', 'Status: pending approval', 1],
          ['carTripStatusApproved', 'Status: approved', 1],
          ['carTripStatusInProgress', 'Status: in progress', 1],
          ['carTripsCancelButton', 'Cancel button (uses {docNumber})', 1],
          ['carCancelConfirm', 'Cancel confirm toast (uses {doc})', 1],
          ['carCancelDone', 'Cancel done (uses {doc} {stamp})', 1],
          ['carCancelDoneToast', 'Cancel done toast', 1],
          ['carCancelFailed', 'Cancel failed (uses {error})', 1],
          ['carCancelFailedToast', 'Cancel failed toast', 1],
          ['carCancelCannot', 'Cannot cancel (uses {status})', 1],
          ['carCancelNotYours', 'Not your request', 1],
          ['carShiftConfirm', 'Shift confirm toast (uses {doc} {minutes})', 1],
          ['carShiftDone', 'Shift done toast (uses {minutes})', 1],
        ] },
        { sub: 'Form cards', fields: [
          ['carCardTitle', 'Card title', 1],
          ['carReturnWizardTitle', 'Return wizard card title', 1],
          ['carCardDestinationSet', 'Destination set (uses {destination})', 1],
          ['carCardDestinationAsk', 'Destination ask', 2],
          ['carCardPickupSet', 'Pickup set (uses {pickup})', 1],
          ['carCardPickupAsk', 'Pickup ask', 2],
          ['carCardDay', 'Day set (uses {day})', 1],
          ['carCardTime', 'Time set (uses {time})', 1],
          ['carCardTimeInvalid', 'Time invalid', 1],
          ['carCardDateTimeAsk', 'Day/time ask', 2],
          ['carCardPax', 'Passengers (uses {pax})', 1],
          ['carCardPurpose', 'Purpose (uses {purpose})', 1],
          ['carCardNotes', 'Notes (uses {notes})', 1],
          ['carCardEtaCustomOk', 'Custom ETA ok (uses {end})', 1],
          ['carCardEtaCustomAsk', 'Custom ETA ask', 1],
          ['carCardEtaHintHalf', 'ETA hint: half day', 1],
          ['carCardEtaHintFull', 'ETA hint: full day', 1],
          ['carCardHint', 'Typing hint', 2],
          ['carCardLateHint', 'Late-time hint', 2],
          ['carCardQuickHint', 'Quick start hint', 1],
          ['carChooserTitle', 'Chooser title', 1],
          ['carChooserReturn', 'Chooser: return line', 2],
          ['carChooserNew', 'Chooser: new line', 2],
          ['carBtnReturn', 'Button: return to office', 1],
          ['carBtnNew', 'Button: new request', 1],
          ['carBtnChangeEta', 'Button: change ETA on return READY card', 1],
          ['carReturnTitle', 'Return card title', 1],
          ['carReturnTime', 'Return time set (uses {start} {dayLabel})', 1],
          ['carReturnTimeInvalid', 'Return time invalid', 1],
          ['carReturnTimeAsk', 'Return time ask', 2],
          ['carReturnPickup', 'Return pickup (uses {pickup})', 1],
          ['carReturnPickupAsk', 'Return pickup ask', 2],
          ['carReturnPickupAutoNote', 'Return pickup auto-fill reminder (uses {last})', 2],
          ['carReturnPax', 'Return passengers (uses {pax})', 1],
          ['carReturnEta', 'Return ETA line (uses {eta})', 1],
          ['carReturnWriteHint', 'Return typing hint', 2],
          ['carDaySuffixToday', 'Day suffix: today', 1],
          ['carDaySuffixTomorrow', 'Day suffix: tomorrow', 1],
        ] },
        { sub: 'Toasts & validation', fields: [
          ['carToastStaleCard', 'Stale card toast', 2],
          ['carToastExpired', 'Expired toast', 1],
          ['carFormExpired', 'Form expired card', 2],
          ['carCancelledText', 'Cancelled card', 2],
          ['carCancelToast', 'Cancel toast', 1],
          ['carCancelAlreadyToast', 'Already cancelled toast', 1],
          ['carUnknownFields', 'Unknown fields (uses {keys} {fields})', 5],
          ['carWarnDateUnknown', 'Bad date warning (uses {field})', 1],
          ['carWarnPax', 'Bad passengers warning', 1],
          ['carReqDestination', 'Required: destination', 1],
          ['carReqStart', 'Required: start', 1],
          ['carReqEnd', 'Required: end', 1],
          ['carReqPast', 'Required: past time', 1],
          ['carToastNeedMore', 'Need more toast', 1],
          ['carToastSubmitting', 'Submitting toast', 1],
          ['carToastSubmitted', 'Submitted toast', 1],
          ['carSubmittedText', 'Submitted card (uses {doc})', 2],
          ['carToastSubmitFailed', 'Submit failed toast', 1],
          ['carSubmitError', 'Submit error card (uses {error})', 1],
          ['carToastNewForm', 'New form toast', 1],
          ['carToastReturnReady', 'Return ready toast', 1],
          ['carToastSlotUpdated', 'Slot updated toast', 1],
          ['carToastBadDay', 'Bad day toast', 1],
          ['carToastNoPax', 'Bad pax toast', 1],
          ['carToastPax', 'Pax set toast (uses {n})', 1],
          ['carToastStart', 'Start set toast (uses {label})', 1],
          ['carDayToast', 'Day set toast (uses {day})', 1],
          ['carWarnPastTime', 'Start warning: past', 1],
          ['carWarnAfterClose', 'Start warning: after close', 1],
        ] },
      ],
    },
    {
      group: '/meeting — command & form',
      hint: 'The /meeting form card, buttons, validation and toasts.',
      subs: [
        { sub: 'Form card', fields: [
          ['meetFormExpired', 'Form expired card', 1],
          ['meetCancelledText', 'Cancelled card', 1],
          ['meetCardTitle', 'Card title', 1],
          ['meetCardTitleSet', 'Title set (uses {title})', 1],
          ['meetCardTitleAsk', 'Title ask', 1],
          ['meetCardDateSet', 'Date set (uses {date})', 1],
          ['meetWizardDatePrompt', 'Wizard: date prompt', 1],
          ['meetWizardStartPrompt', 'Wizard: start prompt', 1],
          ['meetWizardEndPrompt', 'Wizard: end prompt', 1],
          ['meetWizardAttendeesPrompt', 'Wizard: attendees prompt', 1],
          ['meetWizardReadyPrompt', 'Wizard: ready prompt', 1],
          ['meetCardStartSet', 'Start set (uses {start})', 1],
          ['meetCardStartInvalid', 'Start invalid', 1],
          ['meetCardStartAsk', 'Start ask', 1],
          ['meetCardEndSet', 'End set (uses {end})', 1],
          ['meetCardEndInvalid', 'End invalid', 1],
          ['meetCardEndAsk', 'End ask', 1],
          ['meetCardTypeLine', 'Type line (uses {type} {attendees})', 1],
          ['meetTypeExternal', 'Type label: external', 1],
          ['meetTypeInternal', 'Type label: internal', 1],
          ['meetOptNamesOn', 'Names set (uses {value})', 1],
          ['meetOptNamesOff', 'Names empty', 1],
          ['meetOptItOn', 'IT on', 1],
          ['meetOptItOff', 'IT off', 1],
          ['meetOptDriverOn', 'Driver on', 1],
          ['meetOptDriverOff', 'Driver off', 1],
          ['meetOptServicesOn', 'Services set (uses {value})', 1],
          ['meetOptServicesOff', 'Services empty', 1],
          ['meetOptExternalOn', 'External set (uses {value})', 1],
          ['meetOptExternalOff', 'External empty', 1],
          ['meetOptNotesOn', 'Notes set (uses {value})', 1],
          ['meetOptNotesOff', 'Notes empty', 1],
          ['meetExtraHint', 'Extra-fields hint', 2],
          ['meetCardHint', 'Typing hint', 2],
        ] },
        { sub: 'Buttons', fields: [
          ['meetBtnExtraShow', 'Button: show extra', 1],
          ['meetBtnExtraHide', 'Button: hide extra', 1],
          ['meetBtnTypeExternal', 'Button: type external', 1],
          ['meetBtnTypeInternal', 'Button: type internal', 1],
          ['meetBtnItOn', 'Button: IT on', 1],
          ['meetBtnItOff', 'Button: IT off', 1],
          ['meetBtnDriverOn', 'Button: driver on', 1],
          ['meetBtnDriverOff', 'Button: driver off', 1],
          ['meetBtnUndo', 'Button: undo', 1],
        ] },
        { sub: 'Toasts & validation', fields: [
          ['meetToastExpired', 'Expired toast', 1],
          ['meetStaleCard', 'Stale card toast', 2],
          ['meetToastStart', 'Start toast (uses {label})', 1],
          ['meetToastEnd', 'End toast (uses {label})', 1],
          ['meetToastType', 'Type toast (uses {type})', 1],
          ['meetToastItOn', 'IT on toast', 1],
          ['meetToastItOff', 'IT off toast', 1],
          ['meetToastDriverOn', 'Driver on toast', 1],
          ['meetToastDriverOff', 'Driver off toast', 1],
          ['meetToastCancelDone', 'Cancel done toast', 1],
          ['meetToastDate', 'Date toast (uses {date})', 1],
          ['meetToastAttendees', 'Attendees toast (uses {n})', 1],
          ['meetWizardBadChoice', 'Wizard: bad choice toast', 1],
          ['meetToastUndone', 'Undo toast', 1],
          ['meetToastNothingToUndo', 'Nothing to undo toast', 1],
          ['meetToastUnknownButton', 'Unknown button toast', 1],
          ['meetUnknownFields', 'Unknown fields (uses {keys} {fields})', 4],
          ['meetWarnDateUnknown', 'Bad date warning (uses {field})', 1],
          ['meetWarnAttendees', 'Bad attendees warning', 1],
          ['meetWarnType', 'Bad type warning', 1],
          ['meetReqTitle', 'Required: title', 1],
          ['meetReqStart', 'Required: start', 1],
          ['meetReqEndUnknown', 'Required: end unknown', 1],
          ['meetReqEndAfterStart', 'Required: end after start', 1],
          ['meetToastNeedMore', 'Need more toast', 1],
          ['meetToastSubmitting', 'Submitting toast', 1],
          ['meetToastSubmitted', 'Submitted toast', 1],
          ['meetSubmittedText', 'Submitted card (uses {doc})', 2],
          ['meetToastSubmitFailed', 'Submit failed toast', 1],
          ['meetSubmitError', 'Submit error card (uses {error})', 1],
        ] },
      ],
    },
    {
      group: 'Shared form bits',
      hint: 'Small texts used by both /car and /meeting forms.',
      subs: [
        { sub: 'Driver notices & binding', fields: [
          ['toastAlreadyDone', 'Toast: already done', 1],
          ['driverReassignNotice', 'Reassigned notice (uses {doc} {vehicle})', 3],
          ['driverTimeChangeNotice', 'Time change notice (uses {doc} {start} {end} {note})', 3],
          ['driverCancelledNotice', 'Cancelled notice (uses {doc} {who} {vehicle} {reason})', 3],
          ['driverBindInvalid', 'Bind: invalid code', 1],
          ['driverBindExpired', 'Bind: code expired', 1],
          ['driverBindInUse', 'Bind: already linked elsewhere', 1],
          ['driverBindLinked', 'Bind linked (uses {name})', 2],
        ] },
        { sub: 'Meeting driver request', fields: [
          ['meetDriverCard', 'Driver request card (uses {title} {when} {attendees} {name} {phone} {driver})', 6],
        ] },
        { sub: 'Bind & join messages', fields: [
          ['bindInvalid', 'Bind: unknown code prefix', 1],
          ['userBindInvalid', 'User bind: invalid or expired code', 1],
          ['userBindExpired', 'User bind: code expired', 1],
          ['userBindInUse', 'User bind: chat already linked (uses {name})', 1],
          ['userBindLinked', 'User bind linked (uses {name})', 2],
          ['joinAlreadyLinked', 'Join: already linked (uses {name})', 1],
          ['joinWelcome', 'Join: request received, waiting for approval', 3],
          ['joinApprovedUser', 'Join approved — system user (uses {name})', 2],
          ['joinApprovedDriver', 'Join approved — driver (uses {name})', 2],
          ['joinRejected', 'Join rejected', 2],
          ['joinReassigned', 'Join re-assigned (uses {name} {prev})', 2],
        ] },
        { sub: 'Announcement acknowledgement', fields: [
          ['ackNotLinked', 'Ack toast: chat not linked', 1],
          ['ackClosed', 'Ack toast: no longer accepts', 1],
          ['ackNotTargeted', 'Ack toast: not addressed to you', 1],
          ['ackAlready', 'Ack toast: already acknowledged', 1],
          ['ackButtonDone', 'Ack button: done label', 1],
          ['ackThanks', 'Ack toast: thank you (uses {name})', 1],
        ] },
        { sub: 'Admin approval card & actions', fields: [
          ['approvalCard', 'Approval card (uses {doc} {title} {requester} {when} {pastWarn} {dest} {special} {why})', 6],
          ['approvalBtnApprove', 'Button: Approve', 1],
          ['approvalBtnReject', 'Button: Reject', 1],
          ['approvalShift30', 'Button: shift +30 min', 1],
          ['approvalShift60', 'Button: shift +1 hour', 1],
          ['approvalBtnOpen', 'Button: Open in AMS', 1],
          ['approvalBtnAssignCar', 'Button: Assign Car', 1],
          ['approvalApprovedCard', 'Approved card (uses {doc} {time} {by} {when})', 3],
          ['approvalIntermediateCard', 'Intermediate approve card (uses {level} {total} {doc} {by} {time} {when})', 4],
          ['approvalIntermediateToast', 'Intermediate approve toast (uses {level} {total})', 2],
          ['approvalApprovedToast', 'Approved toast', 1],
          ['approvalApproveFailedCard', 'Approve failed card (uses {error})', 1],
          ['approvalApproveFailedToast', 'Approve failed toast', 1],
          ['approvalRejectPrompt', 'Reject: ask for reason (uses {doc})', 2],
          ['approvalRejectPromptToast', 'Reject: ask-reason toast', 1],
          ['approvalRejectExpired', 'Reject: window expired (uses {doc})', 2],
          ['approvalRejectCancelled', 'Reject: cancelled (uses {doc})', 2],
          ['approvalRejectedCard', 'Rejected card (uses {doc} {reason} {by} {time})', 3],
          ['approvalRejectFailed', 'Reject failed (uses {error})', 2],
          ['approvalOpenToast', 'Open in AMS toast', 1],
          ['approvalShiftBadRequest', 'Shift toast: bad request', 1],
          ['approvalShiftNoPerm', 'Shift toast: no permission', 1],
          ['approvalShiftNotPending', 'Shift toast: not pending', 1],
          ['approvalShiftStale', 'Shift toast: card out of date', 1],
          ['approvalShiftNotFound', 'Shift toast: request not found', 1],
          ['approvalShiftFailed', 'Shift toast: failed (uses {error})', 1],
          ['approvalRequestNotFound', 'Toast: request not found', 1],
          ['approvalRejectNotPending', 'Reject toast: already not pending (uses {status})', 1],
        ] },
        { sub: 'Admin /assign & ETA', fields: [
          ['assignNoPerm', 'Assign: no permission', 1],
          ['assignNoPermission', 'Assign buttons: no permission', 1],
          ['assignDriverHasLiveTrip', 'Assign: driver still has a live trip (uses {doc})', 1],
          ['assignRequestNotFound', 'Assign: request not found (uses {doc})', 1],
          ['assignAlreadyActive', 'Assign: already assigned (uses {doc})', 1],
          ['assignWrongStatus', 'Assign: wrong status (uses {doc} {status})', 2],
          ['assignWindowEnded', 'Assign: window ended (uses {doc})', 1],
          ['assignFailed', 'Assign: failed toast', 1],
          ['carMyTripsHeader', 'My trips card heading (uses {count})', 1],
          ['assignQueueEmpty', 'Assign queue: empty', 1],
          ['assignQueueHeader', 'Assign queue: heading (uses {count})', 1],
          ['assignQueueItem', 'Assign queue: row (uses {doc} {title} {requester} {dest} {when})', 5],
          ['assignNotAuthorizedToast', 'Assign: not linked toast', 1],
          ['assignBtnExpired', 'Assign: button expired toast', 1],
          ['assignPickVehicleToast', 'Assign: pick vehicle toast', 1],
          ['assignVehicleTitle', 'Assign: vehicle picker heading (uses {doc})', 1],
          ['assignVehicleNoAvail', 'Assign: no available vehicles note (uses {doc})', 1],
          ['assignHeldNote', 'Assign: held vehicles note (uses {vehicles})', 1],
          ['assignPastWindowWarn', 'Assign: past window warning', 1],
          ['assignPickDriverTitle', 'Assign: driver picker heading (uses {doc})', 1],
          ['assignNoDriverButton', 'Assign: no-driver button', 1],
          ['assignPickDriverToast', 'Assign: pick driver toast', 1],
          ['assignRequestNotFoundShort', 'Assign: request not found toast', 1],
          ['assignRequestOrVehicleNotFound', 'Assign: request or vehicle not found toast', 1],
          ['assignNotAssignable', 'Assign: not assignable toast (uses {status})', 1],
          ['assignPickDriverLine', 'Assign: vehicle chosen line (uses {doc} {vehicle} {brand})', 3],
          ['assignAssignedCard', 'Assign: assigned card (uses {doc} {who} {by} {time})', 4],
          ['assignAssignedToast', 'Assign: assigned toast', 1],
          ['assignFailedCard', 'Assign: failed card (uses {error})', 1],
          ['assignFailedToast', 'Assign: failed toast', 1],
          ['etaNotFoundToast', 'ETA entry: assignment not found toast', 1],
          ['etaNotFoundCard', 'ETA entry: assignment not found card', 1],
          ['etaNotAuthorizedToast', 'ETA entry: not authorized toast', 1],
          ['etaInvalidTime', 'ETA entry: invalid time card', 1],
          ['etaSavedToast', 'ETA entry: saved toast (uses {eta})', 1],
          ['etaSavedCard', 'ETA entry: saved card (uses {doc} {eta})', 2],
        ] },
        { sub: 'Telegram admin & announcements', fields: [
          ['tgTestMessage', 'Telegram test message', 1],
          ['tgJoinRequestTitle', 'Join request admin title (uses {who})', 1],
          ['tgJoinRequestBody', 'Join request admin body (uses {name} {username})', 3],
          ['tgUnlinkNotice', 'Unlink notice (uses {name})', 1],
          ['meetEndHandlerNotReady', 'Meeting end toast: handler not ready', 1],
          ['meetEndChatNotLinked', 'Meeting end toast: chat not linked', 1],
          ['meetEndRequestNotFound', 'Meeting end toast: request not found', 1],
          ['meetEndAlreadyEnded', 'Meeting end toast: already ended', 1],
          ['meetEndNotLive', 'Meeting end toast: not live', 1],
          ['meetEndNoPermission', 'Meeting end toast: no permission', 1],
          ['meetEndFailed', 'Meeting end toast: failed', 1],
          ['meetEndDoneButton', 'Meeting end: done button label', 1],
          ['meetEndToast', 'Meeting end toast: ended (uses {doc})', 1],
          ['openInAmsButton', 'Button: Open in AMS (plain)', 1],
          ['announcementCardHeading', 'Announcement card heading (uses {emoji} {label} {title})', 3],
          ['announcementCodeLine', 'Announcement card code line (uses {code})', 1],
          ['announcementAckButton', 'Announcement ack button', 1],
          ['announcementAlbumCaption', 'Announcement photo caption (uses {label} {title} {codePart} {body})', 4],
          ['announcementUnackedTitle', 'Announcement unacked title (uses {count} {title})', 2],
          ['announcementUnackedBody', 'Announcement unacked body (uses {code} {priority} {count} {total} {names})', 5],
          ['driverTimeChangeNote', 'Driver time change: note fragment (uses {note})', 1],
          ['driverCancelByAdmin', 'Driver cancel: who = Administration', 1],
          ['driverCancelByRequester', 'Driver cancel: who = requester', 1],
          ['driverCancelReason', 'Driver cancel: reason fragment (uses {reason})', 1],
          ['carsCloseAdminNotice', 'Car closed by admin: driver notice (uses {doc} {km} {dist})', 3],
          ['ferryStartedTitle', 'Ferry started admin title (uses {vehicle})', 1],
          ['ferryStartedBody', 'Ferry started admin body (uses {driver} {brand} {vehicle} {at} {km})', 5],
        ] },
        { sub: 'Meeting room Telegram', fields: [
          ['meetRoomCard', 'Room assigned card (uses {title} {room} {location} {when} {attendees} {link})', 6],
          ['meetEndMeetingButton', 'Room card button: End meeting', 1],
          ['meetApprovedWaitRoom', 'Approved — waiting for room (uses {doc} {title} {when})', 3],
          ['meetEndReminder', '15-min end reminder (uses {doc} {title} {room} {when})', 4],
          ['meetExtendTimeButton', 'Meeting button: Extend time', 1],
          ['meetExtendCard', 'Extend time card (uses {doc} {title} {room} {end})', 4],
          ['meetExtendBtn15', 'Extend button: +15 min', 1],
          ['meetExtendBtn30', 'Extend button: +30 min', 1],
          ['meetExtendBtn60', 'Extend button: +1 hour', 1],
          ['meetExtendBtn120', 'Extend button: +2 hours', 1],
          ['meetExtendChooseToast', 'Extend card open toast', 1],
          ['meetExtendNotReady', 'Extend handler not ready', 1],
          ['meetExtendToast', 'Extend success toast (uses {end})', 1],
          ['meetExtendedCard', 'Extended meeting card (uses {doc} {title} {room} {end})', 4],
          ['meetRsvpJoinButton', 'Invitation button: Join', 1],
          ['meetRsvpBusyButton', 'Invitation button: Busy', 1],
          ['meetRsvpJoinedStamp', 'Invitation stamp: joined', 1],
          ['meetRsvpBusyStamp', 'Invitation stamp: busy', 1],
          ['meetRsvpJoinToast', 'Invitation Join toast (uses {title})', 1],
          ['meetRsvpBusyToast', 'Invitation Busy toast (uses {title})', 1],
          ['meetAssignedTitleChanged', 'Room changed title (uses {doc})', 1],
          ['meetAssignedTitleNew', 'Room assigned title (uses {doc})', 1],
          ['meetAssignedBodyChanged', 'Room moved body (uses {room} {location})', 2],
          ['meetAssignedBodyNew', 'Room booked body (uses {room} {location})', 2],
          ['meetRemovedTitle', 'Room removed title (uses {doc})', 1],
          ['meetRemovedBody', 'Room removed body', 1],
          ['meetTimeChangedTitle', 'Meeting time changed title (uses {doc})', 1],
          ['meetTimeChangedBody', 'Meeting time changed body (uses {start} {end} {note})', 3],
          ['meetCompletedTitle', 'Meeting completed title (uses {doc})', 1],
          ['meetCompletedBody', 'Meeting completed body (uses {title})', 1],
          ['meetUnassignedTitle', 'Meeting unassigned digest title (uses {count})', 1],
          ['meetUnassignedBody', 'Meeting unassigned digest body (uses {list})', 1],
          ['meetUnassignedItem', 'Meeting unassigned digest row (uses {doc} {title} {when} {pax})', 4],
          ['meetCancelledByAdminTitle', 'Meeting cancelled title (uses {doc})', 1],
          ['meetCancelledByAdminBody', 'Meeting cancelled body', 1],
          ['meetCancelledToAdminTitle', 'Meeting cancelled admin title (uses {doc})', 1],
          ['meetCancelledToAdminBody', 'Meeting cancelled admin body', 1],
          ['meetItTitle', 'Meeting IT assist title (uses {doc})', 1],
          ['meetItBody', 'Meeting IT assist body (uses {title} {when} {pax})', 3],
          ['meetApprovedTitle', 'Meeting approved title (uses {doc})', 1],
          ['meetApprovedBody', 'Meeting approved body (uses {title} {when})', 2],
          ['meetInviteTitle', 'Meeting invitation title (uses {doc})', 1],
          ['meetInviteBody', 'Meeting invitation body (uses {title} {when} {pax})', 3],
          ['meetRsvpSummaryTitle', 'RSVP summary title (uses {doc})', 1],
          ['meetRsvpSummaryBody', 'RSVP summary body (uses {title} {join} {busy} {pending})', 4],
        ] },
        { sub: 'Shared', fields: [
          ['notLinkedAccount', 'Not linked to AMS', 1],
          ['btnSubmit', 'Button: Submit', 1],
          ['btnCancel', 'Button: Cancel', 1],
          ['toastExtraShown', 'Extra shown toast', 1],
          ['toastExtraHidden', 'Extra hidden toast', 1],
          ['toastNotAuthorized', 'Not authorized toast', 1],
          ['dayToday', 'Day: today', 1],
          ['dayTomorrow', 'Day: tomorrow', 1],
        ] },
      ],
    },
    {
      group: 'Notifications & digests',
      hint: 'Notifications and admin digest wording for requests, supplies, workflow, procurement, fleet and system alerts.',
      subs: [
        { sub: "Notifications — Cars", fields: [
          ["carAdminEditedTitle", "Cars: Admin edited request — title", 1],
          ["carAssignedRequesterTitle", "Cars: Vehicle assigned (requester) — title", 1],
          ["carAssignedRequesterBody", "Cars: Vehicle assigned (requester) — body", 4],
          ["carSharedLiveRequesterTitle", "Cars: Live share (existing requester) — title", 1],
          ["carSharedLiveRequesterBody", "Cars: Live share (existing requester) — body", 4],
          ["carAssignmentChangedTitle", "Cars: Assignment changed — title", 1],
          ["carAssignedDriverTitle", "Cars: Vehicle assigned (driver) — title", 1],
          ["carAssignedDriverBody", "Cars: Vehicle assigned (driver) — body", 7],
          ["carTimeChangedTitle", "Cars: Time changed by Administration — title", 1],
          ["carTimeChangedBody", "Cars: Time changed by Administration — body", 3],
          ["carTripCompletedTitle", "Cars: Trip completed — title", 1],
          ["carTripCompletedBody", "Cars: Trip completed — body", 1],
          ["carManualCloseRequesterTitle", "Cars: Closed manually by Administration (requester) — title", 1],
          ["carManualCloseRequesterBody", "Cars: Closed manually by Administration (requester) — body", 2],
        ] },
        { sub: "Notifications — Trip reminders", fields: [
          ["tripStartingSoonTitle", "Trip reminders: Upcoming trip for driver — title", 2],
          ["tripStartingSoonBody", "Trip reminders: Upcoming trip for driver — body", 4],
          ["tripOdometerNotCapturedTitle", "Trip reminders: Odometer not captured (admin) — title", 1],
          ["tripOdometerNotCapturedBody", "Trip reminders: Odometer not captured (admin) — body", 3],
          ["tripAutoClosedAdminTitle", "Trip reminders: Auto-closed (admin) — title", 1],
          ["tripAutoClosedAdminBody", "Trip reminders: Auto-closed (admin) — body", 2],
          ["tripWindowEndedAdminTitle", "Trip reminders: Window ended unconfirmed (admin) — title", 1],
          ["tripWindowEndedAdminBody", "Trip reminders: Window ended unconfirmed (admin) — body", 2],
          ["tripStartPassedTitle", "Trip reminders: Start time passed — title", 1],
          ["tripNoVehicleAssignedTitle", "Trip reminders: No vehicle assigned (admin) — title", 1],
          ["tripNoVehicleAssignedBody", "Trip reminders: No vehicle assigned (admin) — body", 1],
          ["tripClosedUnservedTitle", "Trip reminders: Closed unserved (admin) — title", 1],
          ["tripOdometerMissingTitle", "Trip reminders: Odometer missing (admin) — title", 1],
          ["tripOdometerMissingBody", "Trip reminders: Odometer missing (admin) — body", 3],
          ["tripServiceDueTitle", "Trip reminders: Vehicle service due — title", 1],
          ["tripServiceDueBody", "Trip reminders: Vehicle service due — body", 2],
          ["tripOverdueTitle", "Trip reminders: Trip overdue (admin) — title", 1],
          ["tripOverdueBody", "Trip reminders: Trip overdue (admin) — body", 5],
          ["tripReturnOverdueTitle", "Trip reminders: Return overdue — title", 3],
          ["tripReturnOverdueBody", "Trip reminders: Return overdue — body", 2],
        ] },
        { sub: "Notifications — Announcements", fields: [
          ["announcementNotifyTitle", "Announcements: Published notice title", 2],
          ["announcementPriorityRaisedTitle", "Announcements: Priority raised title", 2],
        ] },
        { sub: "Notifications — Inventory", fields: [
          ["supplyApprovedTitle", "Supplies: Approved — title", 1],
          ["supplyApprovedBody", "Supplies: Approved — body", 1],
          ["supplyBuyingTitle", "Supplies: Buying items — title", 1],
          ["supplyBuyingBody", "Supplies: Buying items — body", 1],
          ["supplyReadyToCollectTitle", "Supplies: Ready to collect — title", 1],
          ["supplyReadyToCollectBody", "Supplies: Ready to collect — body", 1],
          ["supplyOutOfStockTitle", "Supplies: Some items out of stock — title", 1],
          ["supplyOutOfStockBody", "Supplies: Some items out of stock — body", 1],
          ["supplyHandedOverTitle", "Supplies: Handed over — title", 1],
          ["supplyHandedOverBody", "Supplies: Handed over — body", 1],
          ["supplyPartlyIssuedTitle", "Supplies: Partly issued — title", 1],
          ["supplyPartlyIssuedBody", "Supplies: Partly issued — body", 1],
          ["supplyCollectionConfirmedTitle", "Supplies: Collection confirmed — title", 1],
          ["supplyCollectionConfirmedBody", "Supplies: Collection confirmed — body", 1],
          ["supplyCancelledTitle", "Supplies: Cancelled by Administration — title", 1],
          ["supplyNotFulfilledTitle", "Supplies: Not fulfilled — title", 1],
          ["lowStockAlertTitle", "Supplies: Low stock — title", 1],
          ["lowStockAlertBody", "Supplies: Low stock — body", 7],
          ["supplyStillWaitingTitle", "Supplies: Still waiting for collection — title", 1],
          ["supplyStillWaitingBody", "Supplies: Still waiting for collection — body", 3],
          ["supplyNotCollectedTitle", "Supplies: Not collected (admin) — title", 1],
          ["supplyNotCollectedBody", "Supplies: Not collected (admin) — body", 2],
        ] },
        { sub: "Notifications — Workflow", fields: [
          ["workflowApprovalFallbackTitle", "Workflow: Approval fallback — title", 1],
          ["workflowApprovalFallbackBody", "Workflow: Approval fallback — body", 2],
          ["workflowApprovedIntermediateTitle", "Workflow: Approved at level (requester) — title", 2],
          ["workflowApprovedIntermediateBody", "Workflow: Approved at level (requester) — body", 2],
          ["workflowApprovedAutoAdminTitle", "Workflow: Approved with no extra sign-off — title", 1],
          ["workflowApprovedAutoAdminBody", "Workflow: Approved with no extra sign-off — body", 1],
          ["workflowApprovedFinalTitle", "Workflow: Fully approved — title", 1],
          ["workflowApprovedFinalBody", "Workflow: Fully approved — body", 1],
          ["workflowRejectedTitle", "Workflow: Rejected — title", 1],
          ["workflowReturnedTitle", "Workflow: Returned for correction — title", 1],
          ["workflowWithdrawnTitle", "Workflow: Withdrawn by requester — title", 1],
          ["workflowWithdrawnBody", "Workflow: Withdrawn by requester — body", 2],
          ["workflowCancelledByAdminTitle", "Workflow: Cancelled by Administration — title", 1],
          ["workflowCancelledByAdminBody", "Workflow: Cancelled by Administration — body", 2],
          ["workflowEscalatedRequesterTitle", "Workflow: Escalated (requester) — title", 1],
          ["workflowEscalatedRequesterBody", "Workflow: Escalated (requester) — body", 1],
          ["workflowUrgentSlaRequesterTitle", "Workflow: Urgent request past SLA (requester) — title", 1],
          ["workflowUrgentSlaRequesterBody", "Workflow: Urgent request past SLA (requester) — body", 3],
          ["workflowHeadStepPassedTitle", "Workflow: Passed at head step — title", 1],
          ["workflowHeadStepPassedBody", "Workflow: Passed at head step — body", 1],
        ] },
        { sub: "Notifications — Procurement", fields: [
          ["procurementPricingNeededBody", "Procurement: Pricing needed — body", 2],
          ["procurementPricedTitle", "Procurement: Estimates set — title", 1],
          ["procurementPricedBody", "Procurement: Estimates set — body", 1],
          ["procurementCategoryCorrectedTitle", "Procurement: Category corrected — title", 1],
          ["procurementCategoryCorrectedBody", "Procurement: Category corrected — body", 2],
        ] },
        { sub: "Notifications — Purchase orders", fields: [
          ["poGoodsReceivedTitle", "Purchase orders: Goods received — title", 1],
          ["poItemsArrivedTitle", "Purchase orders: Items arrived — title", 1],
          ["poItemsArrivedBody", "Purchase orders: Items arrived — body", 2],
          ["poRequestCompleteTitle", "Purchase orders: Request complete — title", 1],
        ] },
        { sub: "Notifications — Fleet", fields: [
          ["fleetAbsenceTitle", "Fleet: Driver absence — title", 1],
          ["fleetAbsenceBody", "Fleet: Driver absence — body", 5],
        ] },
        { sub: "Notifications — Delegations", fields: [
          ["delegationReceivedTitle", "Delegations: Delegation received — title", 1],
          ["delegationReceivedBody", "Delegations: Delegation received — body", 3],
        ] },
        { sub: 'Trip & ferry admin digests', fields: [
          ["digDayTitle", "Day-end digest title", 1],
          ["digDayHeld", "Day-end: overdue returns heading", 1],
          ["digDayNoBack", "Day-end: auto-closed heading", 1],
          ["digDayMileage", "Day-end: mileage open heading", 1],
          ["digDayFooter", "Day-end: footer note", 1],
          ["digShiftTitle", "Shift handover digest title", 1],
          ["digShiftOnRoad", "Shift handover: on-the-road heading", 1],
          ["digShiftDelayed", "Shift handover: delayed heading", 1],
          ["digShiftToday", "Shift handover: today heading", 1],
          ["digShiftBlocked", "Shift handover: blocked heading", 1],
          ["digShiftDistance", "Shift handover: distance heading", 1],
          ["digWeeklyTitle", "Weekly fleet usage digest title", 2],
          ["digWeeklyPerVehicle", "Weekly usage: per-vehicle heading", 1],
          ["digWeeklyFlagged", "Weekly usage: flagged note", 1],
          ["digFerryTitle", "Ferry digest title", 1],
          ["digFerryStarted", "Ferry digest: started heading", 1],
          ["digFerryReturned", "Ferry digest: returned heading", 1],
          ["digFerryOpen", "Ferry digest: still open heading", 1],
          ["digFerryCorrected", "Ferry digest: corrected heading", 1],
          ["digFerryCancelled", "Ferry digest: cancelled heading", 1],
          ["digFerrySummary", "Ferry digest: summary line", 4],
        ] },
        { sub: 'Conditional notification & digest parts', fields: [
          ["carAssignedDriverNote", "Cars: assigned driver note (uses {name})", 1],
          ["carAssignedSharedNote", "Cars: shared-trip note", 2],
          ["carAssignedLiveShareNote", "Cars: live shared-trip note (uses {p1} {p2})", 2],
          ["carAssignedSpecialNote", "Cars: special-request note (uses {note})", 1],
          ["carTimeChangeNote", "Cars: admin time-change note (uses {note})", 1],
          ["carsReadyPickupNote", "Cars: ready-to-assign pickup note (uses {pickup})", 1],
          ["carsReadyWhen", "Cars: ready-to-assign time range (uses {start} {end})", 1],
          ["carsReadyPax", "Cars: ready-to-assign passengers (uses {count})", 1],
          ["carsReadyTypeNote", "Cars: ready-to-assign vehicle-type note (uses {type})", 1],
          ["carsEtaReporterUser", "Cars: ETA reporter (AMS user) (uses {username})", 1],
          ["carsEtaReporterDriver", "Cars: ETA reporter (driver) (uses {name})", 1],
          ["carsEtaVehicle", "Cars: ETA vehicle label (uses {brand} {vehicle})", 1],
          ["carsEtaClashNote", "Cars: ETA driver-clash note (uses {doc} {start})", 2],
          ["carsUpdatedFieldDestination", "Cars: updated field label — destination", 1],
          ["carsUpdatedFieldPurpose", "Cars: updated field label — purpose", 1],
          ["carsUpdatedFieldPassengers", "Cars: updated field label — passengers", 1],
          ["carsUpdatedFieldDriver", "Cars: updated field label — driver needed", 1],
          ["carsUpdatedFieldInstructions", "Cars: updated field label — trip instructions", 1],
          ["carsUpdatedYes", "Cars: updated field value — yes", 1],
          ["carsUpdatedNoSelfDrive", "Cars: updated field value — no (self-drive)", 1],
          ["carManualCloseEstimated", "Cars: manual-close estimated suffix", 1],
          ["carsCloseKm", "Cars: manual-close km value (uses {km})", 1],
          ["carsCloseDistance", "Cars: manual-close distance suffix (uses {km})", 1],
          ["tripStartingSoonToday", "Trip reminders: upcoming trip day — today", 1],
          ["tripStartingSoonTomorrow", "Trip reminders: upcoming trip day — tomorrow", 1],
          ["tripStartingSoonDriverNote", "Trip reminders: upcoming trip driver note (uses {driver})", 1],
          ["tripOverdueNoteNudged", "Trip reminders: overdue note — nudged", 1],
          ["tripOverdueNoteStopped", "Trip reminders: overdue note — nudges stopped", 1],
          ["tripOverdueNoteNoTelegram", "Trip reminders: overdue note — no Telegram", 1],
          ["tripOdometerMissingDriverNote", "Trip reminders: odometer-missing driver note (uses {driver})", 1],
          ["tripOdometerMissingJoin", "Trip reminders: odometer-missing list join", 1],
          ["tripOdometerMissingReady", "Trip reminders: missing departure kilometre", 1],
          ["tripOdometerMissingBack", "Trip reminders: missing return kilometre", 1],
          ["announcementDefaultLabel", "Announcements: default NORMAL label", 1],
          ["announcementCodePart", "Announcements: album caption code part (uses {code})", 1],
          ["announcementUnackedSeparator", "Announcements: unacked names separator", 1],
          ["announcementUnackedMore", "Announcements: unacked names overflow suffix", 1],
          ["invShortageItem", "Inventory: shortage item (uses {code} {requested} {available})", 2],
          ["invLowStockReservedNote", "Inventory: low-stock reserved note (uses {balance} {reserved})", 2],
          ["invReorderReservedNote", "Inventory: reorder reserved note (uses {balance} {reserved})", 1],
          ["invReorderFallbackLevel", "Inventory: reorder fallback level (uses {threshold})", 1],
          ["invReorderCostNote", "Inventory: reorder cost note (uses {cost})", 1],
          ["invReorderItemWordOne", "Inventory: reorder item word — singular", 1],
          ["invReorderItemWordMany", "Inventory: reorder item word — plural", 1],
          ["supplyDayPlural", "Inventory: day plural suffix", 1],
          ["wfUrgentNextNotified", "Workflow: urgent SLA note — next approvers told", 1],
          ["wfUrgentLastApprover", "Workflow: urgent SLA note — last approver", 1],
          ["wfApproverRoleFallback", "Workflow: approver role fallback", 1],
          ["procPricingItem", "Procurement: pricing-needed item (uses {description} {quantity})", 1],
          ["procPricingListSeparator", "Procurement: pricing-needed list separator", 1],
          ["poRequestCompleteAssets", "Purchase orders: complete assets note (uses {tags})", 1],
          ["poListNone", "Purchase orders: empty list fallback", 1],
          ["poDocFallback", "Purchase orders: missing document fallback", 1],
          ["fleetAbsenceFullDay", "Fleet: absence full-day span", 1],
          ["fleetAbsenceHalfDay", "Fleet: absence half-day span (uses {part})", 1],
          ["fleetAbsenceMorning", "Fleet: absence half — morning", 1],
          ["fleetAbsenceEvening", "Fleet: absence half — evening", 1],
          ["fleetAbsenceReasonNote", "Fleet: absence reason note (uses {reason})", 1],
          ["fleetAbsenceClashNote", "Fleet: absence trip-clash note (uses {count} {docs})", 2],
          ["licenseDayPlural", "License reminders: day plural suffix", 1],
          ["clamavMetaVersion", "ClamAV: metadata — version (uses {version})", 1],
          ["clamavMetaDefinitions", "ClamAV: metadata — definitions (uses {version})", 1],
          ["clamavMetaDate", "ClamAV: metadata — date (uses {date})", 1],
          ["clamavMetaSeparator", "ClamAV: metadata separator", 1],
          ["clamavStalePartsSuffix", "ClamAV: metadata suffix", 1],
          ["meetRoomLocationNote", "Meeting rooms: assigned room location note (uses {location})", 1],
          ["meetRoomCardLocation", "Meeting rooms: card location suffix (uses {location})", 1],
          ["meetTimeChangeNote", "Meeting rooms: admin shift note (uses {note})", 1],
          ["meetDriverPhoneNote", "Meeting rooms: driver-card phone note (uses {phone})", 1],
          ["tgJoinWhoSeparator", "Telegram: join request who separator", 1],
          ["tgJoinUsername", "Telegram: join request username note (uses {username})", 1],
          ["fallbackDriver", "Fallback word: The driver", 1],
          ["fallbackVehicle", "Fallback word: The vehicle", 1],
          ["fallbackDriverLower", "Fallback word: the driver", 1],
          ["fallbackVehicleLower", "Fallback word: the vehicle", 1],
          ["fallbackRequester", "Fallback word: The requester", 1],
          ["fallbackCar", "Fallback word: The car", 1],
          ["fallbackNoDriver", "Fallback word: no driver", 1],
          ["fallbackVehicleWord", "Fallback word: vehicle", 1],
          ["fallbackUnknown", "Fallback word: Unknown", 1],
          ["fallbackDash", "Fallback word: dash", 1],
          ["digWeeklySummary", "Weekly usage: summary line (uses {km} {fuel} {perKm})", 2],
          ["digWeeklyPerKm", "Weekly usage: cost-per-km suffix (uses {perKm})", 1],
          ["digWeeklyLitres", "Weekly usage: litres line (uses {litres} {price})", 1],
          ["digWeeklyPartKm", "Weekly usage: item part — km (uses {km})", 1],
          ["digWeeklyPartFuel", "Weekly usage: item part — fuel (uses {fuel})", 1],
          ["digWeeklyPartLitres", "Weekly usage: item part — litres (uses {litres})", 1],
          ["digWeeklyPartPerKm", "Weekly usage: item part — per-km cost (uses {perKm})", 1],
          ["digWeeklyFlag", "Weekly usage: high-cost flag suffix", 1],
          ["digShiftEtaSuffix", "Shift handover: ETA suffix (uses {eta})", 1],
          ["digShiftDriverSuffix", "Shift handover: driver suffix (uses {driver})", 1],
          ["digShiftReasonFallback", "Shift handover: blocked reason fallback", 1],
          ["digFerryOutFor", "Ferry digest: open-trip duration suffix (uses {span})", 1],
          ["digFerryCorrectedReadings", "Ferry digest: corrected readings (uses {start} {end})", 1],
          ["digFerryTripOne", "Ferry digest: trip word — singular", 1],
          ["digFerryTripMany", "Ferry digest: trip word — plural", 1],
          ["digFerryTop", "Ferry digest: top vehicle suffix (uses {vehicle} {count})", 1],
        ] },
        { sub: 'Remaining notifications & digest items', fields: [
          ["digDayHeldItem", "Day-end: overdue-return item line", 5],
          ["digDayNoBackItem", "Day-end: auto-closed item line", 4],
          ["digDayMileageItem", "Day-end: mileage-open item line", 3],
          ["digDayLate", "Day-end: late suffix", 1],
          ["digShiftOnRoadItem", "Shift handover: on-the-road item line", 5],
          ["digShiftDelayedItem", "Shift handover: delayed item line", 3],
          ["digShiftTodayItem", "Shift handover: today item line", 4],
          ["digShiftBlockedItem", "Shift handover: blocked item line", 3],
          ["digShiftDistanceItem", "Shift handover: distance item line", 2],
          ["digWeeklyItem", "Weekly usage: per-vehicle item line", 3],
          ["digMore", "Digest: overflow item line", 1],
          ["digFerryStartedItem", "Ferry digest: started item line", 5],
          ["digFerryReturnedItem", "Ferry digest: returned item line", 5],
          ["digFerryOpenItem", "Ferry digest: still-open item line", 4],
          ["digFerryCorrectedItem", "Ferry digest: corrected item line", 3],
          ["digFerryCancelledItem", "Ferry digest: cancelled item line", 4],
          ["digFerryOpenStatePhoto", "Ferry digest: open state (photo only)", 1],
          ["digFerryOpenStateMissing", "Ferry digest: open state (missing both)", 1],
          ["digFerryOpenStateOut", "Ferry digest: open state (out)", 2],
          ["digFerryLate", "Ferry digest: late suffix", 1],
          ["digFerryAuto", "Ferry digest: auto-cancelled suffix", 1],
          ["digFerryCorrectedNoReadings", "Ferry digest: corrected without readings", 1],
          ["digFerryCorrectedNoNote", "Ferry digest: correction without note", 1],
          ["carsReadyAssignTitle", "Cars: ready-to-assign title", 1],
          ["carsReadyAssignBody", "Cars: ready-to-assign body", 4],
          ["carsEtaTitleClash", "Cars: ETA title with driver clash", 1],
          ["carsEtaTitle", "Cars: ETA title", 1],
          ["carsEtaBodyLate", "Cars: ETA body (late)", 5],
          ["carsEtaBodyOnTime", "Cars: ETA body (on time)", 5],
          ["carsUpdatedItem", "Cars: request-updated change item", 3],
          ["carsAssignChangedVehicle", "Cars: assignment-changed vehicle part", 3],
          ["carsAssignChangedDriver", "Cars: assignment-changed driver part", 1],
          ["carsAssignChangedDriverGeneric", "Cars: assignment-changed driver generic", 1],
          ["carsAssignChangedSchedule", "Cars: assignment-changed schedule part", 2],
          ["carsCancelTitleRequester", "Cars: cancelled-by-requester title", 1],
          ["carsCancelTitleAdmin", "Cars: cancelled-by-admin title", 1],
          ["carsCancelBodyRequester", "Cars: cancelled-by-requester default body", 1],
          ["carsCancelBodyAdmin", "Cars: cancelled-by-admin default body", 1],
          ["carsAdminCloseTitle", "Cars: manual-close admin title", 1],
          ["carsAdminCloseBody", "Cars: manual-close admin body", 2],
          ["tripAutoCompletedBody", "Trip reminders: auto-completed requester body", 1],
          ["tripEscalatedTitle", "Trip reminders: no-ack admin title", 1],
          ["tripEscalatedBody", "Trip reminders: no-ack admin body", 4],
          ["tripEscalatedNoteReminded", "Trip reminders: no-ack note (reminded)", 1],
          ["tripEscalatedNoteNoTelegram", "Trip reminders: no-ack note (no Telegram)", 1],
          ["tripStartPassedBodyPending", "Trip reminders: start-passed body (pending)", 1],
          ["tripStartPassedBodyApproved", "Trip reminders: start-passed body (approved)", 1],
          ["tripExpiredAdminBodyAssigned", "Trip reminders: expired admin body (assigned)", 1],
          ["tripExpiredAdminBodyNoCar", "Trip reminders: expired admin body (no car)", 1],
          ["ferryStallTitle", "Ferry reminders: stall card title", 1],
          ["ferryStallBody", "Ferry reminders: stall card body", 3],
          ["ferryStallPhotoMissing", "Ferry reminders: stall state (photo only)", 1],
          ["ferryStallNoPhoto", "Ferry reminders: stall state (none)", 1],
          ["announcementFallbackTitle", "Announcement: fallback mirror title", 1],
          ["procPricingTitle", "Procurement: pricing-needed title", 1],
          ["procItApprovedTitle", "Procurement: IT review approved title", 1],
          ["procItReturnedTitle", "Procurement: IT review returned title", 1],
          ["procItApprovedBody", "Procurement: IT review approved body", 1],
          ["procCategoryCorrectedItem", "Procurement: category-corrected item", 3],
          ["poCreatedTitle", "Purchase orders: created title", 1],
          ["poApprovedTitle", "Purchase orders: approved title", 1],
          ["poCreatedBody", "Purchase orders: created body", 2],
          ["poApprovedBody", "Purchase orders: approved body", 2],
          ["poGoodsBodyCollect", "Purchase orders: goods received body (collect)", 4],
          ["poGoodsBodyService", "Purchase orders: goods received body (service)", 2],
          ["poRequestCompleteBody", "Purchase orders: request-complete body", 7],
          ["invCancelDefaultBody", "Inventory: cancelled default body", 1],
          ["invNotFulfilledDefaultBody", "Inventory: not-fulfilled default body", 1],
          ["invReorderTitle", "Inventory: reorder alert title", 2],
          ["invReorderBody", "Inventory: reorder alert body", 3],
          ["invReorderItem", "Inventory: reorder alert item line", 8],
          ["wfRejectedInternalBody", "Workflow: rejected internal body", 1],
          ["wfReturnedDefaultBody", "Workflow: returned default body", 1],
          ["wfApproverSubmittedTitle", "Workflow: approver submitted title", 1],
          ["wfApproverSubmittedBody", "Workflow: approver submitted body", 1],
          ["wfApproverNextTitle", "Workflow: next approver title", 2],
          ["wfApproverNextBody", "Workflow: next approver body", 1],
          ["wfApproverEscalatedTitle", "Workflow: approver escalated title", 1],
          ["wfApproverEscalatedBody", "Workflow: approver escalated body", 1],
          ["wfApproverUrgentTitle", "Workflow: urgent approver title", 1],
          ["wfApproverUrgentBody", "Workflow: urgent approver body", 4],
          ["fleetExpiryDriverTitle", "Fleet: expiry alert title (driver)", 1],
          ["fleetExpiryDocTitle", "Fleet: expiry alert title (vehicle document)", 2],
          ["fleetExpiryBody", "Fleet: expiry alert body", 4],
          ["fleetExpiryWhenExpired", "Fleet: expiry status (expired)", 1],
          ["fleetExpiryWhenToday", "Fleet: expiry status (today)", 1],
          ["fleetExpiryWhenInDays", "Fleet: expiry status (in days)", 1],
          ["licenseExpiredTitle", "License reminders: expired title", 3],
          ["licenseExpiringTitle", "License reminders: expiring title", 3],
          ["licenseExpiredBody", "License reminders: expired body", 2],
          ["licenseExpiringBody", "License reminders: expiring body", 3],
          ["clamavStaleTitle", "ClamAV: stale title", 1],
          ["clamavStaleBody", "ClamAV: stale body", 1],
          ["clamavStaleAgeMore", "ClamAV: stale age unknown", 1],
          ["clamavStaleAgeHours", "ClamAV: stale age hours", 1],
          ["clamavUnavailableTitle", "ClamAV: unavailable title", 1],
          ["clamavUnavailableBody", "ClamAV: unavailable body", 1],
          ["clamavUnreachable", "ClamAV: unavailable default message", 1],
          ["tgMirrorAlertTitle", "Telegram: mirror-failure alert title", 1],
          ["tgMirrorAlertBody", "Telegram: mirror-failure alert body", 3],
        ] },
      ],
    },
  ];
  // Start fully collapsed: open only the group / sub-group the admin needs.
  const [dmOpenGroups, setDmOpenGroups] = useState<Record<string, boolean>>({});
  const [dmOpenSubs, setDmOpenSubs] = useState<Record<string, boolean>>({});
  const [dmSearch, setDmSearch] = useState('');
  const [dmPreviewKey, setDmPreviewKey] = useState<string | null>(null);
  const DRIVERSAMPLE: Record<string, string> = { time: '14:30', byWhom: 'Administration', commentPart: ' — test', docNumber: 'CAR-202612-0036', doc: 'CAR-202612-0036', km: '342,429', stageAction: '"Ready"', reason: 'Return reading cannot be less', name: 'U Aung Kyaw', driverName: 'U Aung Kyaw', vehicleNo: 'YGN-1234', vehicleModel: 'Toyota Hiace', from: '342,423', to: '342,429', pickup: 'Office', destination: 'Airport', kmPart: ' (6 km)', timePart: '', hours: '3', stage: 'End', startKm: '342,423', lastReturnKm: '342,423', last: '342,423', lastReturnDate: '2026-12-05', who: 'Daw Mya', minutes: '15', arrivedTime: '14:45', verdict: 'အချိန်မှန်', until: '15:00', what: 'odometer ဓာတ်ပုံနှင့် ဂဏန်း ကျန်သည်', arrivedAt: '', title: 'Airport pickup', requester: 'Daw Hla', when: '7/12 09:00 → 7/12 11:00', pastWarn: '', dest: '\n🗺 Airport', special: '', why: '', error: 'sample error', by: 'admin', prev: 'U Old', status: 'completed', username: ' (@aung)', count: '3', vehicles: '• YGN-1234\n• YGN-5678', vehicle: 'YGN-1234', brand: 'Toyota Hiace', dist: ' · 6 km', at: '7/12 09:00', emoji: '📢', label: 'Announcement', codePart: ' (ANN-1)', body: 'Announcement body', priority: 'IMPORTANT', total: '10', names: 'Daw Hla, U Aung', list: '• CAR-1 — Trip (7/12, 5 pax)', pax: '5', room: 'Board Room', location: ' · 2F', link: 'https://calendar.example', note: ' — note' , p1: 'sample1', p2: 'sample2', p3: 'sample3', p4: 'sample4', p5: 'sample5', p6: 'sample6', p7: 'sample7', p8: 'sample8', p9: 'sample9', p10: 'sample10' , route: "Airport (pickup Office)", type: " · Sedan", reporter: "Driver U Aung", planned: "09:00", clash: "", field: "destination", ended: "7/12 11:00", days: "2", late: "", eta: " · ⏰ ETA 10:30", driver: " · U Aung", flag: " ⚠️ high", parts: "", outFor: " · out 2h", endKm: "45,200", tripKm: "6", took: "1h 10m", state: "out since 09:00 (2h)", auto: "", span: "2h", docLabel: "Insurance", date: "2026-12-31", daysWord: "s", reg: "IE-001", due: "2026-12-31", age: "72 hours old", threshold: "30", level: "2", role: "IT_HEAD", request: "", reason2: "", word: "items", lines: "item lines", reorder: "5", qty: "10", cost: " (≈ 5,000)", reserved: "", available: "2", unit: "pcs", code: "IT-001", grn: "GRN-1", store: "Main Store", po: "PO-1", accepted: "1", receiptCount: "1", grns: "GRN-1", poCount: "1", pos: "PO-1", assets: "", changes: "A: x → y", old: "x", new: "y", message: "Virus scanner is not reachable", parts2: ""};
  const previewDriver = (key: string) => {
    const raw = tgCfg?.driverTemplates?.[key] ?? '';
    let out = raw;
    for (const [p, v] of Object.entries(DRIVERSAMPLE)) out = out.split('{' + p + '}').join(v);
    return out;
  };
  const resetDriverDefaults = () => {
    if (!tgCfg) return;
    setTgCfg({ ...tgCfg, driverTemplates: {} });
    setTgMsg('Driver wording reset to built-in defaults — press Save settings to apply.');
    setTgError('');
  };

  // The API returns all built-in lines merged over any saved overrides, so a
  // non-empty line alone does not mean "custom". A field counts as changed only
  // when its text differs from the line as first loaded (dmBaseline).
  const [dmBaseline, setDmBaseline] = useState<Record<string, string>>({});
  const dmBaselineRef = useMemo(() => dmBaseline, [dmBaseline]);
  const dmChangedKeys = useMemo(() => {
    const t = tgCfg?.driverTemplates ?? {};
    const keys = DRIVER_GROUPS.flatMap((g) => g.subs.flatMap((x) => x.fields.map(([k]) => k)));
    return keys.filter((k) => (t[k] ?? '') !== (dmBaselineRef[k] ?? ''));
  }, [tgCfg?.driverTemplates, dmBaselineRef]);
  const dmHasChanges = dmChangedKeys.length > 0;
  const dmSearchLc = dmSearch.trim().toLowerCase();
  const dmMatches = (key: string, label: string) =>
    !dmSearchLc || key.toLowerCase().includes(dmSearchLc) || label.toLowerCase().includes(dmSearchLc);
  const toggleDmGroup = (g: string) => setDmOpenGroups((p) => ({ ...p, [g]: !p[g] }));
  const toggleDmSub = (k: string) => setDmOpenSubs((p) => ({ ...p, [k]: !p[k] }));
  const loadDmHistory = useCallback(() => {
    setDmHistoryBusy(true); setDmHistoryError('');
    api<DriverTemplateHistoryEntry[]>('/settings/telegram/driver-templates/history')
      .then((h) => setDmHistory(h))
      .catch((e) => setDmHistoryError(e instanceof Error ? e.message : 'Failed to load history'))
      .finally(() => setDmHistoryBusy(false));
  }, []);
  const toggleDmHistory = () => {
    const next = !dmHistoryOpen;
    setDmHistoryOpen(next);
    if (next) loadDmHistory();
  };

  const saveTelegram = async () => {
    if (!tgCfg) return;
    setTgBusy(true); setTgMsg(''); setTgError('');
    try {
      const ttl = Number(tgTtlDraft);
      if (!Number.isInteger(ttl) || ttl < 5 || ttl > 120) {
        setTgError('Car request form auto-clean must be a whole number from 5 to 120 minutes.');
        return;
      }
      const infoTtl = Number(tgInfoTtlDraft);
      if (!Number.isInteger(infoTtl) || infoTtl < 15 || infoTtl > 1440) {
        setTgError('Admin info auto-delete must be a whole number from 15 to 1440 minutes.');
        return;
      }
      const digestTtl = Number(tgDigestTtlDraft);
      if (!Number.isInteger(digestTtl) || digestTtl < 120 || digestTtl > 240) {
        setTgError('Digest auto-delete must be a whole number from 120 to 240 minutes (2–4 hours).');
        return;
      }
      const actionTtl = Number(tgActionTtlDraft);
      if (!Number.isInteger(actionTtl) || !(actionTtl === 0 || (actionTtl >= 60 && actionTtl <= 1440))) {
        setTgError('Action-alert auto-delete must be 0 (keep) or a whole number from 60 to 1440 minutes.');
        return;
      }
      const typed = tgCfg.botToken.trim();
      const saved = await api<TelegramConfig>('/settings/telegram', {
        method: 'PATCH',
        // an empty field means "keep the stored token" — never blank it by accident
        body: {
          enabled: tgCfg.enabled,
          carFormTtlMinutes: ttl,
          messageRetention: { infoTtlMinutes: infoTtl, digestTtlMinutes: digestTtl, actionTtlMinutes: actionTtl },
          ...(typed ? { botToken: typed } : {}),
          ...(dmHasChanges && tgCfg.driverTemplates ? { driverTemplates: tgCfg.driverTemplates } : {}),
        },
      });
      tgCfgLatest.cancel(); // a load that started before the save must not overwrite it
      setTgCfg({ ...saved, botToken: '' });
      setTgTtlDraft(String(saved.carFormTtlMinutes ?? ttl));
      setTgInfoTtlDraft(String(saved.messageRetention?.infoTtlMinutes ?? infoTtl));
      setTgDigestTtlDraft(String(saved.messageRetention?.digestTtlMinutes ?? digestTtl));
      setTgActionTtlDraft(String(saved.messageRetention?.actionTtlMinutes ?? actionTtl));
      setDmBaseline({ ...(saved.driverTemplates ?? {}) });
      setTgMsg('Telegram settings saved');
      if (dmHistoryOpen) loadDmHistory();
    } catch (e) {
      setTgError(e instanceof Error ? e.message : 'Failed to save Telegram settings');
    } finally {
      setTgBusy(false);
    }
  };

  const testTelegram = async () => {
    setTgTestResult(null);
    setTgBusy(true);
    try {
      setTgTestResult(await api<{ ok: boolean; error?: string }>('/settings/telegram/test', {
        method: 'POST',
        body: { chatId: tgTestChat.trim() },
      }));
    } catch (e) {
      setTgTestResult({ ok: false, error: e instanceof Error ? e.message : 'Test failed' });
    } finally {
      setTgBusy(false);
    }
  };

  const loadEmail = useCallback(() => {
    const still = emCfgLatest.begin();
    api<EmailConfig>('/settings/email')
      .then((c) => { if (still()) { setEmCfg({ ...c, password: '' }); setEmPortDraft(String(c.port)); } })
      .catch((e) => { if (still()) setEmError(e.message); });
  }, [emCfgLatest]);

  const loadEmailDeliveries = useCallback(() => {
    setEmDeliveryBusy(true);
    setEmDeliveryError('');
    const still = emDelLatest.begin();
    Promise.all([
      api<EmailDelivery[]>('/settings/email/deliveries?limit=50'),
      api<{ pending: number; sent: number; failed: number }>('/settings/email/deliveries/counts'),
    ])
      .then(([rows, counts]) => { if (still()) { setEmDeliveries(rows); setEmCounts(counts); } })
      .catch((e) => { if (still()) setEmDeliveryError(e instanceof Error ? e.message : 'Failed to load email deliveries'); })
      .finally(() => { if (still()) setEmDeliveryBusy(false); });
  }, [emDelLatest]);

  useEffect(() => {
    if (tab !== 'email') return;
    loadEmail();
    loadEmailDeliveries();
  }, [tab, loadEmail, loadEmailDeliveries]);

  const saveEmail = async () => {
    if (!emCfg) return;
    setEmBusy(true); setEmMsg(''); setEmError(''); setEmTestResult(null);
    try {
      const port = Number(emPortDraft);
      if (!Number.isFinite(port) || port < 1 || port > 65535) {
        setEmError('Port must be a number from 1 to 65535.');
        return;
      }
      const typed = (emCfg.password || '').trim();
      const saved = await api<EmailConfig>('/settings/email', {
        method: 'PATCH',
        // an empty password field means "keep the stored password" — never blank it by accident
        body: {
          enabled: emCfg.enabled,
          host: emCfg.host.trim(),
          port: Math.round(port),
          secure: emCfg.secure,
          user: emCfg.user.trim(),
          ...(typed ? { password: typed } : {}),
          from: emCfg.from.trim(),
          types: emCfg.types,
          notifyRequesterOnIntermediate: emCfg.notifyRequesterOnIntermediate,
        },
      });
      emCfgLatest.cancel(); // a load that started before the save must not overwrite it
      setEmCfg({ ...saved, password: '' });
      setEmPortDraft(String(saved.port));
      setEmMsg('Email settings saved.');
    } catch (e) {
      setEmError(e instanceof Error ? e.message : 'Failed to save email settings');
    } finally {
      setEmBusy(false);
    }
  };

  const testEmail = async () => {
    setEmTestResult(null);
    setEmBusy(true);
    try {
      setEmTestResult(await api<{ ok: boolean; message?: string }>('/settings/email/test', {
        method: 'POST',
        body: { to: emTestTo.trim() },
      }));
    } catch (e) {
      setEmTestResult({ ok: false, message: e instanceof Error ? e.message : 'Test failed' });
    } finally {
      setEmBusy(false);
    }
  };

  const loadHolidays = useCallback(() => {
    setHolidays(null);
    setHolDirty(false);
    setHolMsg('');
    setHolError('');
    const still = holidaysLatest.begin();
    api<Holiday[]>(`/settings/holidays/${holYear}`)
      .then((list) => { if (still()) setHolidays(list); })
      .catch((e) => { if (still()) setHolError(e instanceof Error ? e.message : 'Failed to load holidays'); });
  }, [holYear]);

  useEffect(loadHolidays, [loadHolidays]);

  const updateHoliday = (idx: number, patch: Partial<Holiday>) => {
    setHolidays((list) => (list ?? []).map((h, i) => (i === idx ? { ...h, ...patch } : h)));
    setHolDirty(true);
  };

  const removeHoliday = (idx: number) => {
    setHolidays((list) => (list ?? []).filter((_, i) => i !== idx));
    setHolDirty(true);
  };

  const addHoliday = () => {
    if (!newHol.date || !newHol.name.trim()) return;
    if (holidays?.some((h) => h.date === newHol.date)) {
      setHolError(`${newHol.date} already exists`);
      return;
    }
    setHolidays([...(holidays ?? []), { date: newHol.date, name: newHol.name.trim() }].sort((a, b) => a.date.localeCompare(b.date)));
    setNewHol({ date: '', name: '' });
    setHolError('');
    setHolDirty(true);
  };

  /** Bulk-import holidays from pasted text — one per line, "YYYY-MM-DD Name" (comma/semicolon/tab also OK). */
  const importBulkHolidays = () => {
    setHolError('');
    const parsed: { date: string; name: string }[] = [];
    const skipped: string[] = [];
    for (const raw of bulkHol.split(/\r?\n/)) {
      const line = raw.trim();
      if (!line) continue;
      const m = line.match(/(\d{4}-\d{2}-\d{2})[,;\t ]+(.+)/);
      if (!m) {
        skipped.push(line);
        continue;
      }
      const [, date, name] = m;
      if (Number(date.slice(0, 4)) !== holYear) {
        skipped.push(`${line} (not ${holYear})`);
        continue;
      }
      if ((holidays ?? []).some((h) => h.date === date) || parsed.some((p) => p.date === date)) {
        skipped.push(`${line} (duplicate)`);
        continue;
      }
      parsed.push({ date, name: name.trim() });
    }
    if (parsed.length) {
      setHolidays([...(holidays ?? []), ...parsed].sort((a, b) => a.date.localeCompare(b.date)));
      setHolDirty(true);
      toast(`Imported ${parsed.length} holiday${parsed.length === 1 ? '' : 's'}${skipped.length ? ` — ${skipped.length} line${skipped.length === 1 ? '' : 's'} skipped` : ''}`);
      setBulkHol('');
      setShowBulkHol(false);
    } else {
      toast('Nothing imported — check the date format', 'error');
    }
  };

  const saveHolidays = async () => {
    setHolBusy(true);
    setHolError('');
    setHolMsg('');
    try {
      const saved = await api<Holiday[]>(`/settings/holidays/${holYear}`, {
        method: 'PUT',
        body: { holidays: holidays ?? [] },
      });
      setHolidays(saved);
      setHolDirty(false);
      setHolMsg(`Holidays for ${holYear} saved`);
      setTimeout(() => setHolMsg(''), 3000);
    } catch (e) {
      setHolError(e instanceof Error ? e.message : 'Failed to save holidays');
    } finally {
      setHolBusy(false);
    }
  };

  const save = async () => {
    if (!cfg) return;
    setError('');
    setMsg('');
    try {
      const saved = await api<AdConfig>('/settings/ad', { method: 'PATCH', body: cfg });
      setCfg(saved);
      setMsg('Settings saved');
      setTimeout(() => setMsg(''), 3000);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to save');
    }
  };

  const test = async () => {
    if (!cfg) return;
    setError('');
    setTestResult(null);
    setTesting(true);
    try {
      const r = await api<{ ok: boolean; error?: string }>('/settings/ad/test', {
        method: 'POST',
        body: { url: cfg.url, baseDn: cfg.baseDn, bindDn: cfg.bindDn, bindPassword: cfg.bindPassword },
      });
      setTestResult(r);
    } catch (e) {
      setTestResult({ ok: false, error: e instanceof Error ? e.message : 'Test failed' });
    } finally {
      setTesting(false);
    }
  };

  if (!cfg) {
    return (
      <div className="max-w-5xl">
        <PageHeader title="Settings" subtitle="Company defaults, integrations and access modules" />
        <div className="rounded-xl border border-gray-200/80 bg-white p-6 shadow-card">
          {error ? (
            <div className="text-sm text-red-600">{error}</div>
          ) : (
            <div className="flex items-center gap-3 text-sm text-gray-500">
              <span className="h-4 w-4 animate-spin rounded-full border-2 border-gray-200 border-t-gray-500" />
              Loading settings…
            </div>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="max-w-5xl">
      <PageHeader title="Settings" subtitle="Company defaults, integrations and access modules" />

      {error && <div className="mb-4 text-sm text-red-600 bg-red-50 rounded-lg px-3 py-2">{error}</div>}
      {msg && <div className="mb-4 text-sm text-green-700 bg-green-50 rounded-lg px-3 py-2">{msg}</div>}

      {/* Tabs */}
      <div role="tablist" aria-label="Settings sections" className="mb-4 flex flex-wrap gap-x-1 border-b border-gray-200">
        {([
          { key: 'ad', label: 'AD / LDAP' },
          { key: 'timetable', label: 'Company Time Table' },
          { key: 'holidays', label: 'Public Holidays' },
          { key: 'fleet', label: 'Fleet' },
          { key: 'workflows', label: 'Approval Workflows' },
          { key: 'accounts', label: 'Accounts' },
          { key: 'budgets', label: 'Budgets' },
          { key: 'procurement', label: 'Procurement' },
          { key: 'telegram', label: 'Telegram' },
          { key: 'joins', label: 'Telegram Joins' },
          { key: 'driver-messages', label: 'Driver Messages' },
          { key: 'email', label: 'Email' },
          { key: 'health', label: 'System Health', show: () => canSeeSystemHealth },
          // only the people who see the dashboard photos can train the reader
          { key: 'odometer', label: 'Odometer Training', show: () => hasPermission('cars.assign') },
        ] as { key: SettingsTab; label: string; show?: () => boolean }[])
          .filter((t) => !t.show || t.show())
          .map((t) => (
          <button
            key={t.key}
            type="button"
            role="tab"
            aria-selected={tab === t.key}
            className={`shrink-0 whitespace-nowrap px-4 py-2 text-sm font-medium rounded-t-lg -mb-px border-b-2 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 ${
              tab === t.key
                ? 'border-yellow-600 text-yellow-800 bg-yellow-50/60'
                : 'border-transparent text-gray-500 hover:text-gray-700 hover:bg-gray-50'
            }`}
            onClick={() => setTab(t.key)}
          >
            {t.key === 'joins' && joinCounts && joinCounts.pending > 0 ? `${t.label} (${joinCounts.pending})` : t.label}
          </button>
        ))}
      </div>

      {tab === 'ad' && (
      <div className="bg-white rounded-xl border border-gray-200/80 shadow-card p-5 mb-5">
        <div className="flex items-center justify-between mb-4">
          <h2 className="font-semibold text-gray-800">Windows Active Directory (LDAP)</h2>
          <Badge color={cfg.enabled ? 'green' : 'gray'}>{cfg.enabled ? 'ENABLED' : 'DISABLED'}</Badge>
        </div>

        <p className="text-sm text-gray-500 mb-4">
          AD users sign in with their Windows account — AMS verifies the password against the directory and
          creates the local account automatically with the default role below. Roles (and therefore permissions)
          always come from AMS. Keep at least one LOCAL sysadmin so you can always sign in if the directory is down.
        </p>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div className="sm:col-span-2">
            <label htmlFor="settings-server-url-ldaps-host-636-recomm" className="block text-xs text-gray-500 mb-1">Server URL (ldaps://host:636 recommended)</label>
            <Input id="settings-server-url-ldaps-host-636-recomm" placeholder="ldaps://dc01.company.local:636" value={cfg.url} onChange={(e) => setCfg({ ...cfg, url: e.target.value })} />
          </div>
          <div>
            <label htmlFor="settings-base-dn" className="block text-xs text-gray-500 mb-1">Base DN</label>
            <Input id="settings-base-dn" placeholder="DC=company,DC=local" value={cfg.baseDn} onChange={(e) => setCfg({ ...cfg, baseDn: e.target.value })} />
          </div>
          <div>
            <label htmlFor="settings-bind-dn-read-only-service-accoun" className="block text-xs text-gray-500 mb-1">Bind DN (read-only service account)</label>
            <Input id="settings-bind-dn-read-only-service-accoun" placeholder="CN=ams-reader,CN=Users,DC=company,DC=local" value={cfg.bindDn} onChange={(e) => setCfg({ ...cfg, bindDn: e.target.value })} />
          </div>
          <div>
            <label htmlFor="settings-bind-password" className="block text-xs text-gray-500 mb-1">Bind password</label>
            <Input id="settings-bind-password" type="password" value={cfg.bindPassword} onChange={(e) => setCfg({ ...cfg, bindPassword: e.target.value })} />
          </div>
          <div>
            <label htmlFor="settings-default-role-for-new-ad-users" className="block text-xs text-gray-500 mb-1">Default role for new AD users</label>
            <Select id="settings-default-role-for-new-ad-users"
              value={cfg.defaultRole}
              onChange={(e) => setCfg({ ...cfg, defaultRole: e.target.value })}
            >
              {ROLES.map((r) => <option key={r} value={r}>{r}</option>)}
            </Select>
          </div>
        </div>

        <label className="flex items-center gap-2 text-sm text-gray-700 mt-4">
          <input
            type="checkbox"
            checked={cfg.enabled}
            onChange={(e) => setCfg({ ...cfg, enabled: e.target.checked })}
            className="w-4 h-4 accent-yellow-600"
          />
          Enabled — allow AD accounts to sign in
        </label>

        {testResult && (
          <div className={`mt-3 text-sm rounded-lg px-3 py-2 ${testResult.ok ? 'text-green-700 bg-green-50' : 'text-red-600 bg-red-50'}`}>
            {testResult.ok ? 'Connection successful — service account can read the directory' : `${testResult.error}`}
          </div>
        )}

        <div className="flex justify-end gap-2 mt-4">
          <Button variant="ghost" onClick={test} disabled={testing || !cfg.url || !cfg.bindDn}>
            {testing ? 'Testing…' : 'Test connection'}
          </Button>
          <Button onClick={save}>Save settings</Button>
        </div>
      </div>
      )}

      {/* ---------- Tab: Company Time Table ---------- */}
      {tab === 'timetable' && (
      <div className="bg-white rounded-xl border border-gray-200/80 shadow-card p-5 mb-5">
        <div className="flex items-center justify-between mb-1">
          <h2 className="font-semibold text-gray-800">Company Time Table</h2>
          {tt && <Badge color="blue">{tt.fullStart} – {tt.fullEnd}</Badge>}
        </div>
        <p className="text-sm text-gray-500 mb-4">
          Office hours used company-wide. Driver Absences (Fleet) derive their leave windows from these
          ranges — Full Day = {tt?.fullStart ?? '…'}–{tt?.fullEnd ?? '…'}, Half Day (Morning) = {tt?.morningStart ?? '…'}–{tt?.morningEnd ?? '…'},
          Half Day (Evening) = {tt?.eveningStart ?? '…'}–{tt?.eveningEnd ?? '…'}. The driver's status flips to Leave at
          the range's Start Time and back to Available after its End Time. Times are 24h office time (Asia/Yangon).
        </p>

        {ttError && <div className="mb-3 text-sm text-red-600 bg-red-50 rounded-lg px-3 py-2">{ttError}</div>}
        {ttMsg && <div className="mb-3 text-sm text-green-700 bg-green-50 rounded-lg px-3 py-2">{ttMsg}</div>}

        {!tt ? (
          <Empty />
        ) : (
        <>
        <div className="space-y-3">
          {([
            ['Full Day', 'fullStart', 'fullEnd'],
            ['Half Day (Morning)', 'morningStart', 'morningEnd'],
            ['Half Day (Evening)', 'eveningStart', 'eveningEnd'],
          ] as const).map(([label, startKey, endKey]) => (
            <div key={startKey} className="grid grid-cols-1 sm:grid-cols-3 gap-3 items-center">
              <label className="block text-xs text-gray-500 sm:text-sm sm:text-gray-700 font-medium">{label}</label>
              <div>
                <label htmlFor="settings-start-time" className="block text-xs text-gray-500 mb-1">Start Time</label>
                <Input id="settings-start-time" type="time" value={tt[startKey]} onChange={(e) => setTt({ ...tt, [startKey]: e.target.value })} />
              </div>
              <div>
                <label htmlFor="settings-end-time" className="block text-xs text-gray-500 mb-1">End Time</label>
                <Input id="settings-end-time" type="time" value={tt[endKey]} onChange={(e) => setTt({ ...tt, [endKey]: e.target.value })} />
              </div>
            </div>
          ))}
        </div>

        <div className="mt-4">
          <label className="block text-xs text-gray-500 mb-2">Working days</label>
          <div className="flex flex-wrap gap-2">
            {DAY_NAMES.map((name, idx) => {
              const on = tt.workDays.includes(idx);
              return (
                <button
                  key={name}
                  type="button"
                  className={`px-3 py-1.5 text-xs font-medium rounded-full border transition-colors ${
                    on ? 'bg-yellow-600 border-yellow-600 text-white' : 'bg-white border-gray-200 text-gray-600 hover:border-yellow-400'
                  }`}
                  onClick={() =>
                    setTt({ ...tt, workDays: on ? tt.workDays.filter((d) => d !== idx) : [...tt.workDays, idx].sort((a, b) => a - b) })
                  }
                >
                  {name}
                </button>
              );
            })}
          </div>
        </div>

        <div className="flex justify-end mt-4">
          <Button onClick={saveTimetable} disabled={ttBusy || !tt.fullStart || !tt.fullEnd || !tt.morningStart || !tt.morningEnd || !tt.eveningStart || !tt.eveningEnd}>
            {ttBusy ? 'Saving…' : 'Save time table'}
          </Button>
        </div>
        </>
        )}
      </div>
      )}

      {/* ---------- Tab: Procurement (purchase request form settings) ---------- */}
      {tab === 'procurement' && (
      <div className="bg-white rounded-xl border border-gray-200/80 shadow-card p-5 mb-5">
        <div className="flex items-center justify-between mb-1">
          <h2 className="font-semibold text-gray-800">Purchase request form</h2>
          {prSettings && <Badge color="blue">{prSettings.requesterPricing ? 'Requester prices ON' : 'Requester prices OFF'}</Badge>}
        </div>
        <p className="text-sm text-gray-500 mb-4">
          These settings change what the purchase request form asks for. They apply to every department.
        </p>
        {prSettingsError && <div className="mb-3 text-sm text-red-600 bg-red-50 rounded-lg px-3 py-2">{prSettingsError}</div>}
        {prSettingsMsg && <div className="mb-3 text-sm text-green-700 bg-green-50 rounded-lg px-3 py-2">{prSettingsMsg}</div>}
        {!prSettings && !prSettingsError && <div className="text-sm text-gray-500">Loading…</div>}
        {prSettings && (
          <div className="space-y-4">
            <label className="flex items-start gap-3 text-sm text-gray-700">
              <input
                type="checkbox"
                className="mt-0.5 rounded border-gray-300"
                checked={prSettings.requesterPricing}
                disabled={prSettingsBusy}
                onChange={(e) => void savePrSettings({ requesterPricing: e.target.checked })}
              />
              <span>
                <span className="font-medium">Requester can enter prices</span>
                <span className="block text-xs text-gray-500">
                  ON: the requester types the estimated unit prices (current behaviour).
                  OFF: Administration estimates every line, and the request waits in the pricing queue first.
                </span>
              </span>
            </label>
            <label className="flex items-start gap-3 text-sm text-gray-700">
              <input
                type="checkbox"
                className="mt-0.5 rounded border-gray-300"
                checked={prSettings.showPurchaseType}
                disabled={prSettingsBusy}
                onChange={(e) => void savePrSettings({ showPurchaseType: e.target.checked })}
              />
              <span>
                <span className="font-medium">Show Purchase type</span>
                <span className="block text-xs text-gray-500">
                  ON: the form asks Normal / Emergency / Direct / Petty cash (current behaviour).
                  OFF: the field is hidden and every new request is stored as Normal — an old value is ignored.
                </span>
              </span>
            </label>
            <label className="flex items-start gap-3 text-sm text-gray-700">
              <input
                type="checkbox"
                className="mt-0.5 rounded border-gray-300"
                checked={prSettings.showBudgetCode}
                disabled={prSettingsBusy}
                onChange={(e) => void savePrSettings({ showBudgetCode: e.target.checked })}
              />
              <span>
                <span className="font-medium">Show Budget code</span>
                <span className="block text-xs text-gray-500">
                  ON: the form has the optional Budget code box (current behaviour).
                  OFF: the field is hidden and the code is stored empty.
                </span>
              </span>
            </label>
            <div className="border-t border-gray-100 pt-4">
              <label htmlFor="settings-urgent-sla" className="block text-xs text-gray-500 mb-1">Urgent SLA (hours, 1–720)</label>
              <div className="flex items-end gap-3">
                <Input
                  id="settings-urgent-sla"
                  type="number"
                  min={1}
                  max={720}
                  value={slaDraft}
                  disabled={prSettingsBusy}
                  onChange={(e) => setSlaDraft(e.target.value)}
                  className="w-32"
                />
                <Button
                  variant="ghost"
                  disabled={prSettingsBusy || !Number.isFinite(Number(slaDraft)) || Number(slaDraft) < 1}
                  onClick={() => void savePrSettings({ urgentSlaHours: Number(slaDraft) })}
                >
                  Save
                </Button>
              </div>
              <p className="text-xs text-gray-500 mt-2">
                A URGENT purchase request that waits longer than this at one approval step tells the next approvers and the requester.
                Calendar hours. It never skips a step and never approves. NORMAL requests have no clock.
              </p>
            </div>
            <div className="border-t border-gray-100 pt-4">
              <label htmlFor="settings-store-name" className="block text-xs text-gray-500 mb-1">Store name (single store, ND-6)</label>
              <div className="flex items-end gap-3">
                <Input
                  id="settings-store-name"
                  type="text"
                  maxLength={120}
                  placeholder="Administration store"
                  value={storeDraft}
                  disabled={prSettingsBusy}
                  onChange={(e) => setStoreDraft(e.target.value)}
                  className="w-64"
                />
                <Button
                  variant="ghost"
                  disabled={prSettingsBusy}
                  onClick={() => void savePrSettings({ storeName: storeDraft })}
                >
                  Save
                </Button>
              </div>
              <p className="text-xs text-gray-500 mt-2">
                The one store pickup notices point to: “Collect them from the …”. Leave blank for “Administration store”.
                There is one store; a second store gets its own table later (D13, not now).
              </p>
            </div>
            <div className="border-t border-gray-100 pt-4">
              <label htmlFor="settings-currency" className="block text-xs text-gray-500 mb-1">Currency (single, ND-4)</label>
              <div className="flex items-end gap-3">
                <Input
                  id="settings-currency"
                  type="text"
                  maxLength={3}
                  placeholder="MMK"
                  value={currencyDraft}
                  disabled={prSettingsBusy}
                  onChange={(e) => setCurrencyDraft(e.target.value.toUpperCase())}
                  className="w-32"
                />
                <Button
                  variant="ghost"
                  disabled={prSettingsBusy || prCurrencyLabel(currencyDraft) !== currencyDraft.trim().toUpperCase()}
                  onClick={() => void savePrSettings({ currency: prCurrencyLabel(currencyDraft) })}
                >
                  Save
                </Button>
              </div>
              <p className="text-xs text-gray-500 mt-2">
                One code (three letters, e.g. MMK), shown after money amounts on these screens only: purchase
                requests, purchase orders, quotations, invoices, payments, purchase reports, inventory, spend, assets
                and the Settings workflow and budget amounts. Every other money screen keeps its own label. Changing
                it changes only these labels — amounts already stored stay as they are.
              </p>
            </div>
          </div>
        )}
      </div>
      )}

      {/* ---------- Tab: Fleet (hand-back buffer) ---------- */}
      {tab === 'fleet' && (
      <div className="bg-white rounded-xl border border-gray-200/80 shadow-card p-5 mb-5">
        <div className="flex items-center justify-between mb-1">
          <h2 className="font-semibold text-gray-800">Fleet — hand-back buffer</h2>
          {fleetBuffer != null && <Badge color="blue">{fleetBuffer} min</Badge>}
        </div>
        <p className="text-sm text-gray-500 mb-4">
          How long a car typically needs after its window ends for parking / handover before it is realistically free.
          The Fleet Availability card and the request form's clash hint show "likely free from ~end + buffer" for each booking.
          Set 0 to hide the hint.
        </p>

        {fleetError && <div className="mb-3 text-sm text-red-600 bg-red-50 rounded-lg px-3 py-2">{fleetError}</div>}
        {fleetMsg && <div className="mb-3 text-sm text-green-700 bg-green-50 rounded-lg px-3 py-2">{fleetMsg}</div>}

        {fleetBuffer != null && (
        <div className="flex items-end gap-3">
          <div>
            <label htmlFor="settings-fleet-buffer" className="block text-xs text-gray-500 mb-1">Buffer (minutes, 0–240)</label>
            <Input
              id="settings-fleet-buffer"
              type="number"
              min={0}
              max={240}
              value={fleetBuffer}
              onChange={(e) => setFleetBuffer(e.target.value === '' ? null : Number(e.target.value))}
              className="!w-32"
            />
          </div>
          <Button onClick={saveFleetBuffer} disabled={fleetBuffer == null || fleetBuffer < 0 || fleetBuffer > 240}>Save</Button>
        </div>
        )}
      </div>
      )}

      {/* ---------- Tab: Fleet (ferry auto-release cutoff) ---------- */}
      {tab === 'fleet' && (
      <div className="bg-white rounded-xl border border-gray-200/80 shadow-card p-5 mb-5">
        <div className="flex items-center justify-between mb-1">
          <h2 className="font-semibold text-gray-800">Fleet — ferry auto-release cutoff</h2>
          <Badge color="blue">{ferryAutoReleaseTime} Yangon</Badge>
        </div>
        <p className="text-sm text-gray-500 mb-4">
          Previous-day OPEN ferry trips are auto-cancelled after this Yangon time. Today's trips are never touched.
          The same time fills {'{autoReleaseTime}'} in ferry reminder messages. Every change is written to the Audit Log.
        </p>
        {ferryAutoReleaseMsg && <div className="mb-3 text-sm text-green-700 bg-green-50 rounded-lg px-3 py-2">{ferryAutoReleaseMsg}</div>}
        <div className="flex flex-wrap items-end gap-3">
          <div>
            <label htmlFor="settings-ferry-auto-release-time" className="block text-xs text-gray-500 mb-1">Cutoff time (Asia/Yangon, HH:mm)</label>
            <Input
              id="settings-ferry-auto-release-time"
              type="time"
              value={ferryAutoReleaseTime}
              onChange={(e) => setFerryAutoReleaseTime(e.target.value)}
              className="!w-36"
            />
          </div>
          <Button onClick={saveFerryAutoReleaseTime} disabled={ferryAutoReleaseBusy || !/^([01]\d|2[0-3]):[0-5]\d$/.test(ferryAutoReleaseTime)}>
            {ferryAutoReleaseBusy ? 'Saving…' : 'Save'}
          </Button>
        </div>
      </div>
      )}

      {/* ---------- Tab: Fleet (odometer counting start) ---------- */}
      {tab === 'fleet' && (
      <div className="bg-white rounded-xl border border-gray-200/80 shadow-card p-5 mb-5">
        <div className="flex items-center justify-between mb-1">
          <h2 className="font-semibold text-gray-800">Fleet — odometer counting starts</h2>
          {odoStart && <Badge color="blue">{odoStart}</Badge>}
        </div>
        <p className="text-sm text-gray-500 mb-4">
          The day the fleet started recording odometers for real. Fleet → Odometer gaps only compares readings from
          this day onward, so trial or testing trips before it can never look like an unlogged run. Leave it empty to
          compare every reading.
        </p>
        {odoStartMsg && <div className="mb-3 text-sm text-green-700 bg-green-50 rounded-lg px-3 py-2">{odoStartMsg}</div>}
        <div className="flex flex-wrap items-end gap-3">
          <div>
            <label htmlFor="settings-odo-start" className="block text-xs text-gray-500 mb-1">Counting from</label>
            <Input
              id="settings-odo-start"
              type="date"
              value={odoStart ?? ''}
              max={new Date(Date.now() + 6.5 * 3600000).toISOString().slice(0, 10)}
              onChange={(e) => setOdoStart(e.target.value || null)}
              className="!w-44"
            />
          </div>
          <Button onClick={() => saveOdoStart(odoStart)} disabled={odoStartBusy || !odoStart}>{odoStartBusy ? 'Saving…' : 'Save'}</Button>
          <Button variant="ghost" onClick={() => saveOdoStart(null)} disabled={odoStartBusy || !odoStart}>Clear</Button>
        </div>
      </div>
      )}

      {/* ---------- Tab: Approval Workflows (amount bands, design §8) ---------- */}
      {tab === 'workflows' && (
      <div className="bg-white rounded-xl border border-gray-200/80 shadow-card p-5 mb-5">
        <div className="flex items-center justify-between mb-1">
          <h2 className="font-semibold text-gray-800">Approval Workflows</h2>
          <Button onClick={openWfCreate}>+ New workflow</Button>
        </div>
        <p className="text-sm text-gray-500 mb-4">
          Routing rules per document type. A request is routed by its <b>estimated total</b>:
          the first workflow whose amount band contains the total wins (bounds inclusive).
          Leave both bounds empty for the module <b>default</b> workflow (used when no amount is known).
          Create exactly the bands you need — the §8 example bands are ≤500K / ≤2M / ≤10M / &gt;10M.
          Editing takes effect for new submissions immediately; in-flight approvals keep the workflow they started on.
        </p>

        {wfError && <div className="mb-3 text-sm text-red-600 bg-red-50 rounded-lg px-3 py-2">{wfError}</div>}
        {wfMsg && <div className="mb-3 text-sm text-green-700 bg-green-50 rounded-lg px-3 py-2">{wfMsg}</div>}

        {wfLoading ? (
          <Empty label="Loading…" />
        ) : workflows.length === 0 ? (
          <Empty label="No workflows configured — submissions fall back to the generic workflow" />
        ) : (
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-gray-500 border-b">
                <th className="py-2 pr-2">Module</th>
                <th className="py-2 pr-2">Name</th>
                <th className="py-2 pr-2">Amount band</th>
                <th className="py-2 pr-2">Steps</th>
                <th className="py-2 pr-2 text-center">State</th>
                <th className="py-2 pr-2 text-center">Actions</th>
              </tr>
            </thead>
            <tbody>
              {workflows.map((wf) => (
                <tr key={wf.id} className="border-b last:border-0">
                  <td className="py-2 pr-2 font-mono text-xs">{wf.module}</td>
                  <td className="py-2 pr-2 font-medium">{wf.name}</td>
                  <td className="py-2 pr-2">
                    {wf.minAmount == null && wf.maxAmount == null ? (
                      <Badge color="blue">default (all amounts)</Badge>
                    ) : (
                      <span>
                        {wf.minAmount != null ? `${Number(wf.minAmount).toLocaleString()} ${prCurrencyLabel(prSettings?.currency)}` : '0'} ≤ total{wf.maxAmount != null ? ` ≤ ${Number(wf.maxAmount).toLocaleString()} ${prCurrencyLabel(prSettings?.currency)}` : ' and above'}
                      </span>
                    )}
                  </td>
                  <td className="py-2 pr-2">
                    {wf.steps.map((s) => `L${s.level}: ${s.roleName}${(s.minApprovals ?? 1) > 1 ? ` (×${s.minApprovals})` : ''}`).join(' → ')}
                  </td>
                  <td className="py-2 pr-2 text-center"><Badge color={wf.active ? 'green' : 'gray'}>{wf.active ? 'ACTIVE' : 'INACTIVE'}</Badge></td>
                  <td className="py-2 pr-2 text-center space-x-2 whitespace-nowrap">
                    <Button variant="ghost" onClick={() => openWfEdit(wf)}>Edit</Button>
                    <Button variant="ghost" onClick={() => toggleWfActive(wf)}>{wf.active ? 'Deactivate' : 'Activate'}</Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
      )}

      {/* Workflow create/edit modal */}
      {(wfCreate || wfEdit) && (
        <Modal onClose={() => { setWfCreate(false); setWfEdit(null); }} title={wfCreate ? 'New approval workflow' : `Edit workflow — ${wfEdit?.name}`} wide>
          <div className="space-y-3">
            <div className="grid grid-cols-2 gap-3">
              <label className="block text-sm">
                <span className="text-gray-600">Module (document type) *</span>
                <Select value={wfModule} disabled={!wfCreate} onChange={(e) => setWfModule(e.target.value)}>
                  {wfModules.map((m) => <option key={m} value={m}>{m}</option>)}
                </Select>
              </label>
              <label className="block text-sm">
                <span className="text-gray-600">Name *</span>
                <Input value={wfName} onChange={(e) => setWfName(e.target.value)} placeholder="e.g. Small purchases ≤ 500K" />
              </label>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <label className="block text-sm">
                <span className="text-gray-600">Min amount ({prCurrencyLabel(prSettings?.currency)}, optional)</span>
                <Input type="number" min="0" value={wfMin} onChange={(e) => setWfMin(e.target.value)} />
              </label>
              <label className="block text-sm">
                <span className="text-gray-600">Max amount ({prCurrencyLabel(prSettings?.currency)}, optional)</span>
                <Input type="number" min="0" value={wfMax} onChange={(e) => setWfMax(e.target.value)} />
              </label>
            </div>
            <div className="text-sm text-gray-500">Leave both empty for the module default workflow. A band needs at least one bound, and bands must not overlap.</div>

            <div className="border rounded p-3 space-y-2">
              <div className="text-sm font-medium text-gray-600">Approval steps (level 1 first)</div>
              {wfSteps.map((s, idx) => (
                <div key={idx} className="grid grid-cols-12 gap-2 items-end">
                  <div className="col-span-2 text-sm text-gray-500 text-center">L{idx + 1}</div>
                  <label className="col-span-7 block text-sm">
                    <span className="text-gray-600">Approver role</span>
                    <Select value={s.roleName} onChange={(e) => setWfSteps((ss) => ss.map((x, i) => i === idx ? { ...x, roleName: e.target.value } : x))}>
                      {ROLES.filter((r) => r !== 'SYSTEM_ADMIN').map((r) => <option key={r} value={r}>{r}</option>)}
                    </Select>
                  </label>
                  <label className="col-span-2 block text-sm">
                    <span className="text-gray-600">Approvals</span>
                    <NumberField min={1} integer value={s.minApprovals ?? 1} onChange={(n) => setWfSteps((ss) => ss.map((x, i) => i === idx ? { ...x, minApprovals: n } : x))} />
                  </label>
                  <div className="col-span-1">
                    <Button variant="ghost" onClick={() => setWfSteps((ss) => ss.filter((_, i) => i !== idx))} disabled={wfSteps.length <= 1}><NavGlyph name="x" className="h-4 w-4" /></Button>
                  </div>
                </div>
              ))}
              <Button variant="ghost" onClick={() => setWfSteps((ss) => [...ss, { level: ss.length + 1, roleName: 'ADMINISTRATION', minApprovals: 1 }])}>+ Add step</Button>
            </div>

            <div className="flex justify-end gap-2">
              <Button variant="ghost" onClick={() => { setWfCreate(false); setWfEdit(null); }}>Cancel</Button>
              <Button disabled={wfBusy || !wfName.trim()} onClick={saveWf}>{wfCreate ? 'Create workflow' : 'Save changes'}</Button>
            </div>
          </div>
        </Modal>
      )}

      {/* ---------- Tab: Chart of Accounts (Account master CRUD) ---------- */}
      {tab === 'accounts' && (
      <>
      <div className="bg-white rounded-xl border border-gray-200/80 shadow-card p-5 mb-5">
        <div className="flex items-center justify-between mb-1">
          <h2 className="font-semibold text-gray-800">Chart of Accounts</h2>
          {hasPermission('procurement.manage') && <Button onClick={openAcctCreate}>+ New account</Button>}
        </div>
        <p className="text-sm text-gray-500 mb-4">
          Accounts that purchases are charged to — PO lines, invoice lines, monthly budgets and purchase reports all
          reference them. Deactivate an account you want to retire instead of deleting it once it has history.
        </p>

        {acctError && <div className="mb-3 text-sm text-red-600 bg-red-50 rounded-lg px-3 py-2">{acctError}</div>}
        {acctMsg && <div className="mb-3 text-sm text-green-700 bg-green-50 rounded-lg px-3 py-2">{acctMsg}</div>}

        <div className="flex items-end justify-between gap-3 mb-3">
          <div>
            <label htmlFor="settings-acct-search" className="block text-xs text-gray-500 mb-1">Filter</label>
            <Input id="settings-acct-search" placeholder="Code, name or category…" value={acctQuery} onChange={(e) => setAcctQuery(e.target.value)} className="!w-56" />
          </div>
          <div className="text-xs text-gray-400 pb-2">{acctRows.length} of {accts.length} account{accts.length === 1 ? '' : 's'}</div>
        </div>

        <table className="w-full text-sm">
          <thead>
            <tr className="border-b border-gray-200 text-left text-xs text-gray-500 uppercase tracking-wider bg-gray-50/70">
              <th className="px-3 py-2 font-semibold first:pl-0">Code</th>
              <th className="px-3 py-2 font-semibold">Name</th>
              <th className="px-3 py-2 font-semibold">Category</th>
              <th className="px-3 py-2 font-semibold text-center">Status</th>
              {hasPermission('procurement.manage') && <th className="px-3 py-2 font-semibold text-center">Actions</th>}
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-100">
            {accts.length === 0 && (
              <tr>
                <td colSpan={hasPermission('procurement.manage') ? 5 : 4}>
                  <Empty label={acctLoading ? 'Loading…' : 'No accounts yet — create the first one'} />
                </td>
              </tr>
            )}
            {accts.length > 0 && acctRows.length === 0 && (
              <tr>
                <td colSpan={hasPermission('procurement.manage') ? 5 : 4}>
                  <Empty label={`No accounts match “${acctQuery.trim()}”`} />
                </td>
              </tr>
            )}
            {acctRows.map((a) => (
              <tr key={a.id} className="hover:bg-gray-50">
                <td className="px-3 py-2 first:pl-0 font-mono text-xs text-gray-500">{a.code ?? '—'}</td>
                <td className="px-3 py-2 font-medium text-gray-800">{a.name}</td>
                <td className="px-3 py-2 text-gray-600">{a.category?.name ?? '—'}</td>
                <td className="px-3 py-2 text-center"><Badge color={a.active ? 'green' : 'gray'}>{a.active ? 'ACTIVE' : 'INACTIVE'}</Badge></td>
                {hasPermission('procurement.manage') && (
                  <td className="px-3 py-2 text-center whitespace-nowrap">
                    <Button variant="ghost" disabled={acctBusy} onClick={() => openAcctEdit(a)}>Edit</Button>{' '}
                    <Button variant="ghost" disabled={acctBusy} onClick={() => toggleAcctActive(a)}>{a.active ? 'Deactivate' : 'Activate'}</Button>{' '}
                    <Button variant="danger" disabled={acctBusy} onClick={() => { setAcctDelete(a); setAcctError(''); setAcctMsg(''); }}>Delete</Button>
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {/* Create / edit account */}
      {(acctCreate || acctEdit) && (
        <Modal title={acctEdit ? 'Edit account' : 'New account'} onClose={() => { setAcctCreate(false); setAcctEdit(null); }} error={acctError} wide>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label htmlFor="settings-acct-code" className="block text-xs text-gray-500 mb-1">Code (optional, unique)</label>
              <Input id="settings-acct-code" placeholder="ACC-OS-001" value={acctCode} onChange={(e) => setAcctCode(e.target.value)} maxLength={32} />
            </div>
            <div>
              <label htmlFor="settings-acct-cat" className="block text-xs text-gray-500 mb-1">Category</label>
              <Select id="settings-acct-cat" value={acctCat} onChange={(e) => setAcctCat(e.target.value)}>
                <option value="">— none —</option>
                {acctCats.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
              </Select>
            </div>
            <div className="sm:col-span-2">
              <label htmlFor="settings-acct-name" className="block text-xs text-gray-500 mb-1">Name *</label>
              <Input id="settings-acct-name" placeholder="Office Supplies" value={acctName} onChange={(e) => setAcctName(e.target.value)} maxLength={200} />
            </div>
            <label className="sm:col-span-2 flex items-center gap-2 text-sm text-gray-700">
              <input type="checkbox" checked={acctActive} onChange={(e) => setAcctActive(e.target.checked)} className="rounded border-gray-300" />
              Active — offered in PO / invoice / budget pickers (inactive accounts stay on old documents)
            </label>
          </div>
          <div className="flex justify-end gap-2 mt-4">
            <Button variant="ghost" onClick={() => { setAcctCreate(false); setAcctEdit(null); }}>Cancel</Button>
            <Button onClick={saveAcct} disabled={acctBusy || !acctName.trim()}>{acctBusy ? 'Saving…' : acctEdit ? 'Save changes' : 'Create account'}</Button>
          </div>
        </Modal>
      )}

      {/* Delete account (confirm — server rejects in-use accounts) */}
      {acctDelete && (
        <Modal title="Delete account" onClose={() => setAcctDelete(null)} error={acctError}>
          <p className="text-sm text-gray-600 mb-4">
            Permanently delete <span className="font-medium text-gray-800">{acctDelete.code ? `${acctDelete.code} — ` : ''}{acctDelete.name}</span>?
            Accounts with purchase-request, PO, invoice or budget history cannot be deleted — deactivate them instead.
          </p>
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={() => setAcctDelete(null)}>Cancel</Button>
            <Button variant="danger" onClick={deleteAcct} disabled={acctBusy}>{acctBusy ? 'Deleting…' : 'Delete'}</Button>
          </div>
        </Modal>
      )}
      </>
      )}

      {/* ---------- Tab: Monthly budgets (R7, design §9) ---------- */}
      {tab === 'budgets' && (
      <div className="bg-white rounded-xl border border-gray-200/80 shadow-card p-5 mb-5">
        <div className="flex items-center justify-between mb-1">
          <h2 className="font-semibold text-gray-800">Monthly Budgets</h2>
          <div className="flex items-end gap-2">
            <div>
              <label htmlFor="settings-budget-year" className="block text-xs text-gray-500 mb-1">Year</label>
              <Select id="settings-budget-year" value={String(budgetYear)} onChange={(e) => setBudgetYear(Number(e.target.value))} className="!w-28">
                {Array.from({ length: 5 }, (_, i) => now.getFullYear() - 2 + i).map((y) => (
                  <option key={y} value={y}>{y}</option>
                ))}
              </Select>
            </div>
            <div>
              <label htmlFor="settings-budget-month" className="block text-xs text-gray-500 mb-1">Month</label>
              <Select id="settings-budget-month" value={String(budgetMonth)} onChange={(e) => setBudgetMonth(Number(e.target.value))} className="!w-32">
                {['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'].map((m, i) => (
                  <option key={m} value={i + 1}>{m}</option>
                ))}
              </Select>
            </div>
          </div>
        </div>
        <p className="text-sm text-gray-500 mb-4">
          Per-account monthly budget (§9). PR submissions estimate against the remaining amount —
          real spend is measured from APPROVED/POSTED invoice lines for the same account + month.
          Accounts without a budget are not enforced.
        </p>

        {budgetError && <div className="mb-3 text-sm text-red-600 bg-red-50 rounded-lg px-3 py-2">{budgetError}</div>}
        {budgetMsg && <div className="mb-3 text-sm text-green-700 bg-green-50 rounded-lg px-3 py-2">{budgetMsg}</div>}

        {hasPermission('procurement.manage') ? (
        <div className="flex flex-wrap items-end gap-3 mb-5 border-b border-gray-100 pb-4">
          <div>
            <label htmlFor="settings-budget-account" className="block text-xs text-gray-500 mb-1">Account</label>
            <Select id="settings-budget-account" value={budgetAccount} onChange={(e) => setBudgetAccount(e.target.value)} className="!w-64">
              <option value="">Account…</option>
              {budgetAccounts.map((a) => (
                <option key={a.id} value={a.id}>{a.code ? `${a.code} — ` : ''}{a.name}</option>
              ))}
            </Select>
          </div>
          <div>
            <label htmlFor="settings-budget-amount" className="block text-xs text-gray-500 mb-1">Amount ({prCurrencyLabel(prSettings?.currency)})</label>
            <Input
              id="settings-budget-amount"
              type="number"
              min={0}
              value={budgetAmount}
              onChange={(e) => setBudgetAmount(e.target.value)}
              className="!w-40"
            />
          </div>
          <Button onClick={saveBudget} disabled={budgetBusy || !budgetAccount || budgetAmount === '' || Number(budgetAmount) < 0}>
            {budgetBusy ? 'Saving…' : 'Save budget'}
          </Button>
        </div>
        ) : (
          <p className="text-sm text-gray-400 mb-4"> procurement.manage permission is required to change budgets.</p>
        )}

        <div className="flex flex-wrap items-end justify-between gap-3 mb-3">
          <div className="flex items-end gap-2">
            <div>
              <label htmlFor="settings-budget-search" className="block text-xs text-gray-500 mb-1">Filter by account</label>
              <Input id="settings-budget-search" placeholder="Account name or code…" value={budgetQuery} onChange={(e) => setBudgetQuery(e.target.value)} className="!w-56" />
            </div>
            <Button variant="ghost" onClick={downloadBudgetsCsv} disabled={budgetCsvBusy}>{budgetCsvBusy ? 'Exporting…' : 'CSV'}</Button>
          </div>
          <div className="text-xs text-gray-400 pb-2">{budgetRows.length} of {budgets.length} budget{budgets.length === 1 ? '' : 's'}</div>
        </div>

        <table className="w-full text-sm">
          <thead>
            <tr className="border-b border-gray-200 text-left text-xs text-gray-500 uppercase tracking-wider bg-gray-50/70">
              <th className="px-3 py-2 font-semibold first:pl-0">Account</th>
              <th className="px-3 py-2 font-semibold">Budget</th>
              <th className="px-3 py-2 font-semibold">Spent</th>
              <th className="px-3 py-2 font-semibold">Remaining</th>
              <th className="px-3 py-2 font-semibold">Used</th>
              {hasPermission('procurement.manage') && <th className="px-3 py-2 font-semibold text-center">Actions</th>}
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-100">
            {budgets.length === 0 && (
              <tr>
                <td colSpan={hasPermission('procurement.manage') ? 6 : 5}>
                  <Empty label="No budgets for this year/month yet" />
                </td>
              </tr>
            )}
            {budgets.length > 0 && budgetRows.length === 0 && (
              <tr>
                <td colSpan={hasPermission('procurement.manage') ? 6 : 5}>
                  <Empty label={`No accounts match “${budgetQuery.trim()}”`} />
                </td>
              </tr>
            )}
            {budgetRows.map((b) => (
              <tr key={b.id} className="hover:bg-gray-50">
                <td className="px-3 py-2 first:pl-0 font-medium text-gray-800">
                  {b.account?.name ?? '—'}
                  {b.account?.code && <span className="text-xs text-gray-400 ml-2">{b.account.code}</span>}
                </td>
                <td className="px-3 py-2 text-gray-600">{Number(b.amount).toLocaleString()}</td>
                <td className="px-3 py-2">{b.spent.toLocaleString()}</td>
                <td className={`px-3 py-2 font-medium ${b.remaining < 0 ? 'text-red-700' : 'text-gray-800'}`}>{b.remaining.toLocaleString()}</td>
                <td className="px-3 py-2">
                  <Badge color={b.usedPercent >= 100 ? 'red' : b.usedPercent >= 80 ? 'orange' : b.usedPercent >= 50 ? 'yellow' : 'green'}>{b.usedPercent}%</Badge>
                </td>
                {hasPermission('procurement.manage') && (
                  <td className="px-3 py-2 text-center">
                    <Button variant="danger" disabled={budgetBusy} onClick={() => removeBudget(b.id)}>
                      Remove
                    </Button>
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      )}

      {/* ---------- Tab: Public Holidays editor ---------- */}
      {tab === 'holidays' && (
      <div className="bg-white rounded-xl border border-gray-200/80 shadow-card p-5 mb-5">
        <div className="flex items-center justify-between mb-1">
          <h2 className="font-semibold text-gray-800">Public Holidays</h2>
          <div className="flex items-center gap-2">
            <Button variant="ghost" onClick={() => setHolYear(holYear - 1)}>←</Button>
            <select
              className="border border-gray-300 rounded-lg px-2 py-1.5 text-sm bg-white focus:outline-none focus:ring-2 focus:ring-gold/60 focus:border-gold"
              value={holYear}
              onChange={(e) => setHolYear(Number(e.target.value))}
            >
              {Array.from({ length: 6 }, (_, i) => now.getFullYear() - 1 + i).map((y) => (
                <option key={y} value={y}>{y}</option>
              ))}
            </select>
            <Button variant="ghost" onClick={() => setHolYear(holYear + 1)}>→</Button>
          </div>
        </div>
        <p className="text-sm text-gray-500 mb-4">
          These dates tint weekends/holidays on the Meeting Rooms calendar and warn requesters who pick them.
          Myanmar fixed-date holidays are provided as defaults — lunar festivals (Thadingyut, Eid, Diwali…) move
          every year, so adjust the list when the gazette is announced. Saving replaces the whole list for the year.
        </p>

        {holError && <div className="mb-3 text-sm text-red-600 bg-red-50 rounded-lg px-3 py-2">{holError}</div>}
        {holMsg && <div className="mb-3 text-sm text-green-700 bg-green-50 rounded-lg px-3 py-2">{holMsg}</div>}

        {holidays === null ? (
          <div className="text-sm text-gray-400 py-4">Loading…</div>
        ) : (
          <>
            <table className="w-full text-sm mb-4">
              <thead>
                <tr className="border-b border-gray-200 text-left text-xs text-gray-500 uppercase tracking-wide">
                  <th className="px-2 py-2 font-medium w-36">Date</th>
                  <th className="px-2 py-2 font-medium">Holiday name</th>
                  <th className="px-2 py-2 font-medium text-center">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {holidays.length === 0 && (
                  <tr><td colSpan={3} className="px-2 py-3 text-sm text-gray-400">No holidays configured for {holYear} — weekends only.</td></tr>
                )}
                {holidays.map((h, i) => {
                  const bad = !/^\d{4}-\d{2}-\d{2}$/.test(h.date) || !h.name.trim() || Number(h.date.slice(0, 4)) !== holYear;
                  return (
                    <tr key={i} className={bad ? 'bg-red-50' : ''}>
                      <td className="px-2 py-1.5">
                        <Input type="date" value={h.date} onChange={(e) => updateHoliday(i, { date: e.target.value })} />
                      </td>
                      <td className="px-2 py-1.5">
                        <Input value={h.name} onChange={(e) => updateHoliday(i, { name: e.target.value })} />
                      </td>
                      <td className="px-2 py-1.5 text-center">
                        <button className="text-red-600 hover:underline" onClick={() => removeHoliday(i)}>Remove</button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>

            <div className="flex flex-wrap items-end gap-2 mb-4">
              <div>
                <label htmlFor="settings-add-date" className="block text-xs text-gray-500 mb-1">Add date</label>
                <Input id="settings-add-date" type="date" value={newHol.date} onChange={(e) => setNewHol({ ...newHol, date: e.target.value })} />
              </div>
              <div className="flex-1 min-w-[200px]">
                <label htmlFor="settings-holiday-name" className="block text-xs text-gray-500 mb-1">Holiday name</label>
                <Input id="settings-holiday-name" placeholder="e.g. Thadingyut holiday" value={newHol.name} onChange={(e) => setNewHol({ ...newHol, name: e.target.value })} />
              </div>
              <Button variant="ghost" onClick={addHoliday} disabled={!newHol.date || !newHol.name.trim()}>+ Add</Button>
              <Button variant="ghost" onClick={() => { setShowBulkHol(true); setBulkHol(''); }}><NavGlyph name="clipboard" className="mr-1 inline-block h-4 w-4 align-[-2px]" />Bulk import</Button>
            </div>

            {showBulkHol && (
              <Modal title={`Bulk import holidays — ${holYear}`} onClose={() => setShowBulkHol(false)}>
                <div className="space-y-3">
                  <p className="text-sm text-gray-600">
                    Paste one holiday per line — <code className="bg-gray-100 rounded px-1">YYYY-MM-DD Name</code>
                    {' '}(comma, semicolon or tab also work). Lines that are not in {holYear} or duplicate existing dates are skipped.
                  </p>
                  <Textarea
                    className="font-mono"
                    rows={8}
                    placeholder={`2026-10-25 Thadingyut holiday\n2026-10-26 Thadingyut holiday\n2026-11-11 Full Moon Day of Tazaungmone`}
                    value={bulkHol}
                    onChange={(e) => setBulkHol(e.target.value)}
                    autoFocus
                  />
                  <div className="flex justify-end gap-2">
                    <Button variant="ghost" onClick={() => setShowBulkHol(false)}>Cancel</Button>
                    <Button onClick={importBulkHolidays} disabled={!bulkHol.trim()}>Import into list</Button>
                  </div>
                </div>
              </Modal>
            )}

            <div className="flex justify-end items-center gap-3">
              {holDirty && <span className="text-xs text-amber-700">Unsaved changes</span>}
              <Button variant="ghost" onClick={loadHolidays} disabled={!holDirty || holBusy}>Reset</Button>
              <Button onClick={saveHolidays} disabled={!holDirty || holBusy}>{holBusy ? 'Saving…' : `Save ${holYear} holidays`}</Button>
            </div>
          </>
        )}
      </div>
      )}

      {/* ---------- Tab: Telegram Joins (draft → approve / re-assign) ---------- */}
      {tab === 'joins' && (
        <div className="space-y-4">
          <Card className="p-5">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0">
                <h2 className="text-base font-semibold text-gray-900">Telegram — Join Requests</h2>
                <p className="mt-1 max-w-none text-sm leading-6 text-gray-500">
                  Anyone who opens <span className="font-medium text-gray-700">@glgadmin_bot</span> in Telegram and sends /start lands here as a draft.
                  Approve to link their chat to a system user (or a driver) — until then they receive nothing.
                  Made a wrong link? Open <button type="button" className="font-medium text-blue-700 underline-offset-2 hover:underline" onClick={() => { setJoinStatus('APPROVED'); setJoinPage(1); }}>Approved</button> and
                  re-assign the chat to the right account — the previous holder is freed automatically.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <div className="relative">
                  <input
                    value={joinSearch}
                    onChange={(e) => setJoinSearch(e.target.value)}
                    placeholder="Search name, @username or chat id"
                    aria-label="Search join requests"
                    className="w-64 max-w-full rounded-lg border border-gray-300 bg-white px-3 py-1.5 pr-8 text-sm placeholder:text-gray-400 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-100"
                  />
                  {joinSearch && (
                    <button type="button" aria-label="Clear search" onClick={() => setJoinSearch('')} className="absolute right-1 top-1/2 -translate-y-1/2 rounded px-1 text-gray-400 hover:text-gray-700">✕</button>
                  )}
                </div>
                <Button variant="ghost" className="shrink-0" onClick={() => { loadJoins(); loadJoinCounts(); }} disabled={joinsLoading}>
                  <NavGlyph name="refresh" className={`h-4 w-4 ${joinsLoading ? 'animate-spin' : ''}`} />
                  {joinsLoading ? 'Refreshing…' : 'Refresh'}
                </Button>
              </div>
            </div>

            <div className="mt-4 flex flex-wrap gap-2" role="tablist" aria-label="Join request status">
              {([
                { key: 'PENDING', label: 'Pending', active: 'bg-amber-100 text-amber-900 border-amber-300', idle: 'bg-white text-gray-600 border-gray-300 hover:border-amber-400 hover:text-amber-800' },
                { key: 'APPROVED', label: 'Approved', active: 'bg-emerald-100 text-emerald-900 border-emerald-300', idle: 'bg-white text-gray-600 border-gray-300 hover:border-emerald-400 hover:text-emerald-800' },
                { key: 'REJECTED', label: 'Rejected', active: 'bg-rose-100 text-rose-900 border-rose-300', idle: 'bg-white text-gray-600 border-gray-300 hover:border-rose-400 hover:text-rose-800' },
                { key: 'ALL', label: 'All', active: 'bg-slate-800 text-white border-slate-800', idle: 'bg-white text-gray-600 border-gray-300 hover:border-slate-500 hover:text-slate-900' },
              ] as const).map((t) => {
                const count = t.key === 'PENDING' ? joinCounts?.pending : t.key === 'APPROVED' ? joinCounts?.approved : t.key === 'REJECTED' ? joinCounts?.rejected : joinCounts?.total;
                const selected = joinStatus === t.key;
                return (
                  <button
                    key={t.key}
                    type="button"
                    role="tab"
                    aria-selected={selected}
                    onClick={() => { setJoinStatus(t.key); setJoinPage(1); }}
                    className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 ${selected ? t.active : t.idle}`}
                  >
                    {selected && <span aria-hidden className="h-1.5 w-1.5 rounded-full bg-current" />}
                    {t.label}
                    {count !== undefined && (
                      <span className={`rounded-full px-1.5 py-0.5 text-[11px] font-semibold leading-none ${selected ? 'bg-white/70 text-gray-800' : 'bg-gray-100 text-gray-600'}`}>{count}</span>
                    )}
                  </button>
                );
              })}
            </div>
          </Card>

          {joinMsg && (
            <div className="flex items-center justify-between gap-3 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-sm text-emerald-800" role="status">
              <span className="min-w-0">{joinMsg}</span>
              <button type="button" aria-label="Dismiss" onClick={() => setJoinMsg('')} className="shrink-0 rounded px-1 text-emerald-600 hover:text-emerald-900">✕</button>
            </div>
          )}
          {joinError && (
            <div className="flex items-center justify-between gap-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800" role="alert">
              <span className="min-w-0"><NavGlyph name="alert" className="mr-1 inline-block h-4 w-4 align-[-2px]" />{joinError}</span>
              <button type="button" aria-label="Dismiss" onClick={() => setJoinError('')} className="shrink-0 rounded px-1 text-red-500 hover:text-red-900">✕</button>
            </div>
          )}

          {joinsLoading ? (
            <Card className="p-5" aria-busy="true">
              <div className="space-y-3" aria-hidden>
                {[0, 1, 2].map((i) => (
                  <div key={i} className="flex animate-pulse items-center gap-3 rounded-lg border border-gray-100 p-3">
                    <div className="h-10 w-10 shrink-0 rounded-full bg-gray-200" />
                    <div className="min-w-0 flex-1 space-y-2">
                      <div className="h-3.5 w-40 rounded bg-gray-200" />
                      <div className="h-3 w-64 max-w-full rounded bg-gray-100" />
                    </div>
                    <div className="h-6 w-20 rounded-full bg-gray-200" />
                  </div>
                ))}
              </div>
              <p className="mt-3 text-center text-sm text-gray-400">Loading join requests…</p>
            </Card>
          ) : !joins || joins.length === 0 ? (
            <Card className="p-5">
              <Empty
                label={
                  joinStatus === 'PENDING'
                    ? 'No pending join requests. New requests appear here as soon as someone sends /start to the bot.'
                    : joinStatus === 'APPROVED'
                      ? 'No approved links yet.'
                      : joinStatus === 'REJECTED'
                        ? 'No rejected join requests.'
                        : 'No join requests recorded yet.'
                }
              />
            </Card>
          ) : (() => {
            // search runs on the server (q) — these rows are already the filtered page
            const visible = joins;
            if (visible.length === 0) {
              return (
                <Card className="p-5">
                  <Empty label={`No join requests match “${joinSearch.trim()}”.`} />
                  <div className="flex justify-center pb-4">
                    <Button variant="ghost" onClick={() => setJoinSearch('')}>Clear search</Button>
                  </div>
                </Card>
              );
            }
            return (
              <div className="space-y-3">
                {visible.map((j) => {
                  const editing = !!joinEditing[j.id];
                  // smart default: pre-pick the account matching the Telegram @username or display name
                  const pick = joinPick[j.id] ?? (() => {
                    const uname = (j.tgUsername ?? '').trim().toLowerCase();
                    const nm = (j.displayName ?? '').trim().toLowerCase();
                    const free = (chat: string | null | undefined) => !chat || chat === j.chatId;
                    const u = joinUsers.find((x) => (uname ? x.username.toLowerCase() === uname : false) && free(x.telegramChatId))
                      ?? joinUsers.find((x) => (nm ? x.fullName.toLowerCase() === nm : false) && free(x.telegramChatId));
                    if (u) return { kind: 'user' as const, id: u.id };
                    const d = joinDrivers.find((x) => (uname ? (x.telegramUsername ?? '').toLowerCase() === uname : false) && free(x.telegramChatId))
                      ?? joinDrivers.find((x) => (nm ? x.name.toLowerCase() === nm : false) && free(x.telegramChatId));
                    if (d) return { kind: 'driver' as const, id: d.id };
                    return { kind: 'user' as const, id: '' };
                  })();
                  const autoPicked = j.status === 'PENDING' && !joinPick[j.id] && !!pick.id;
                  const userTaken = (u: PickUser) => !!u.telegramChatId && u.telegramChatId !== j.chatId;
                  const driverTaken = (d: PickDriver) => !!d.telegramChatId && d.telegramChatId !== j.chatId;
                  const roleLabel = (u: PickUser) => (u.userRoles?.length ? u.userRoles.map((r) => r.role.name.replace(/_/g, ' ')).join(', ') : 'no role');
                  const same = !!j.bound && j.bound.kind === pick.kind && j.bound.id === pick.id;
                  const pickError = (() => {
                    if (!pick.id) return null;
                    if (pick.kind === 'user') {
                      const u = joinUsers.find((x) => x.id === pick.id);
                      if (u && userTaken(u)) return 'already linked to another chat — pick someone else or unbind them first';
                      if (u && u.status && u.status !== 'ACTIVE') return 'user is not ACTIVE';
                    } else {
                      const d = joinDrivers.find((x) => x.id === pick.id);
                      if (d && driverTaken(d)) return 'already linked to another chat — pick another driver or unbind first';
                    }
                    return null;
                  })();
                  const statusMeta =
                    j.status === 'APPROVED'
                      ? { cls: 'bg-emerald-50 text-emerald-700 border-emerald-200', label: 'Approved' }
                      : j.status === 'REJECTED'
                        ? { cls: 'bg-rose-50 text-rose-700 border-rose-200', label: 'Rejected' }
                        : j.status === 'SUPERSEDED'
                          ? { cls: 'bg-violet-50 text-violet-700 border-violet-200', label: 'Superseded (already linked via code)' }
                          : { cls: 'bg-amber-50 text-amber-700 border-amber-200', label: 'Pending' };
                  const boundInfo = j.status === 'APPROVED'
                    ? j.bound
                      ? `Linked to: ${j.bound.name} (${j.bound.kind === 'user' ? 'System user' : 'Driver'})${j.tgUsername ? ` · recorded @${j.tgUsername}` : ''}`
                      : 'Approved — no live link found (the holder was unlinked elsewhere). Re-assign or unbind to fix it.'
                    : j.status === 'REJECTED'
                      ? 'Rejected — this chat was not linked. If they send /start again they appear as a new request.'
                      : j.status === 'SUPERSEDED'
                        ? 'Superseded — this chat linked itself with a bind code, so no action is needed here.'
                        : 'Waiting — approve to link this chat to a system user or a driver before it receives anything.';
                  const busy = joinBusyId === j.id;
                  const borderCls = j.status === 'APPROVED' ? 'border-l-emerald-400' : j.status === 'REJECTED' ? 'border-l-rose-300' : j.status === 'SUPERSEDED' ? 'border-l-violet-300' : 'border-l-amber-400';
                  return (
                    <Card key={j.id} className={`p-4 border-l-4 ${borderCls}`}>
                      <div className="flex flex-wrap items-start gap-3">
                        <span
                          aria-hidden
                          className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-sm font-semibold text-white"
                          style={{ backgroundColor: joinAvatarColor(j.chatId) }}
                        >
                          {(j.displayName ?? '?').trim().charAt(0).toUpperCase() || '?'}
                        </span>
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                            <span className="truncate text-sm font-semibold text-gray-900">{j.displayName ?? 'Unknown Telegram user'}</span>
                            {j.tgUsername ? (
                              <span className="text-green-700" title="Telegram username recorded on this join request"><NavGlyph name="check" className="mr-1 inline-block h-4 w-4 align-[-2px]" />@{j.tgUsername}</span>
                            ) : (
                              <span className="text-gray-400">—</span>
                            )}
                            <span className={`rounded-full border px-2 py-0.5 text-[11px] font-semibold uppercase tracking-wide ${statusMeta.cls}`}>{statusMeta.label}</span>
                          </div>
                          <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-gray-500">
                            <span>
                              Telegram chat <span className="font-mono select-all text-gray-600">{j.chatId}</span>
                            </span>
                            <span aria-hidden>·</span>
                            <span>{j.status === 'PENDING' ? 'asked' : 'requested'} {fmtDate(j.createdAt)}</span>
                            <span aria-hidden>·</span>
                            <span>{relTime(j.createdAt)}</span>
                          </div>
                          <p className="mt-1.5 text-sm text-gray-600">{boundInfo}</p>
                          {j.status === 'APPROVED' && j.bound && (
                            <p className="mt-1 text-sm" title="Live Telegram link for this chat">
                              {j.tgUsername ? (
                                <span className="text-green-700"><NavGlyph name="check" className="mr-1 inline-block h-4 w-4 align-[-2px]" />@{j.tgUsername}</span>
                              ) : (
                                <span className="text-green-700"><NavGlyph name="check" className="mr-1 inline-block h-4 w-4 align-[-2px]" />Linked</span>
                              )}
                            </p>
                          )}
                        </div>
                        <div className="flex shrink-0 flex-wrap items-center gap-1">
                          <RowMenu
                            label={`Actions for ${j.displayName ?? j.chatId}`}
                            items={[
                              {
                                label: 'History',
                                onClick: () => {
                                  setHistChat({ chatId: j.chatId, name: j.displayName ?? j.chatId });
                                  setHistRows(null);
                                  setHistError('');
                                  const still = histLatest.begin();
                                  api<ChatHistoryRow[]>(`/settings/telegram/chats/${encodeURIComponent(j.chatId)}/history`)
                                    .then((rows) => { if (still()) setHistRows(Array.isArray(rows) ? rows : []); })
                                    .catch((e) => { if (still()) setHistError(e instanceof Error ? e.message : 'Failed to load bind history'); });
                                },
                              },
                              ...((j.status === 'PENDING' || j.status === 'APPROVED') && !editing
                                ? [{
                                    label: j.status === 'APPROVED' ? 'Re-assign' : 'Assign',
                                    disabled: busy,
                                    onClick: () => setJoinEditing((p) => ({ ...p, [j.id]: true })),
                                  }]
                                : []),
                              ...(j.status === 'APPROVED'
                                ? [{ label: 'Unbind Telegram', disabled: busy, title: 'Release this chat from its account — they stop receiving notifications in Telegram', onClick: () => setUnbindJoin(j) }]
                                : []),
                              ...(j.status !== 'APPROVED'
                                ? [{ label: 'Delete', danger: true, disabled: busy, onClick: () => setDeleteJoin(j) }]
                                : []),
                            ]}
                          />
                        </div>
                      </div>


                      {editing && (
                        <div className="mt-3 space-y-2 rounded-lg border border-gray-200 bg-gray-50/70 p-3">
                          <div className="flex flex-wrap items-center gap-2">
                            <label className="text-xs font-medium text-gray-600" htmlFor={`join-kind-${j.id}`}>Link this chat to</label>
                            <select
                              id={`join-kind-${j.id}`}
                              className="rounded-lg border border-gray-300 bg-white px-2 py-1.5 text-sm focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-100"
                              value={pick.kind}
                              onChange={(e) => setJoinPick({ ...joinPick, [j.id]: { ...pick, kind: e.target.value as 'user' | 'driver', id: '' } })}
                            >
                              <option value="user">System user</option>
                              <option value="driver">Driver</option>
                            </select>
                            {pick.kind === 'user' ? (
                              <div className="w-full sm:w-[320px]">
                                <SearchPicker
                                  items={joinUsers}
                                  value={pick.id}
                                  onChange={(id) => setJoinPick({ ...joinPick, [j.id]: { ...pick, id } })}
                                  keyOf={(u) => u.id}
                                  label={(u) => `${u.fullName} (${u.username})${u.userRoles?.length ? ` · ${roleLabel(u)}` : ''}`}
                                  placeholder="Type a name or username…"
                                  notFound="No user matches."
                                  isDisabled={(u) => userTaken(u)}
                                  hint={(u) => (userTaken(u) ? '· already linked' : undefined)}
                                />
                              </div>
                            ) : (
                              <div className="w-full sm:w-[320px]">
                                <SearchPicker
                                  items={joinDrivers}
                                  value={pick.id}
                                  onChange={(id) => setJoinPick({ ...joinPick, [j.id]: { ...pick, id } })}
                                  keyOf={(d) => d.id}
                                  label={(d) => `${d.name}${d.vehicles?.length ? ` · ${d.vehicles.map((v) => v.vehicleNo).join(', ')}` : ''}`}
                                  placeholder="Type a driver name…"
                                  notFound="No driver matches."
                                  isDisabled={(d) => driverTaken(d)}
                                  hint={(d) => (driverTaken(d) ? '· already linked' : undefined)}
                                />
                              </div>
                            )}
                            <Button
                              variant="ghost"
                              disabled={busy}
                              onClick={() => { setJoinEditing((p) => ({ ...p, [j.id]: false })); setJoinError(''); }}
                            >
                              Cancel
                            </Button>
                          </div>
                          {pickError && (
                            <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800" role="alert">
                              <NavGlyph name="alert" className="mr-1 inline-block h-4 w-4 align-[-2px]" />{pickError}
                            </div>
                          )}
                          {autoPicked && !pickError && (
                            <div className="rounded-lg border border-blue-200 bg-blue-50 px-3 py-2 text-xs text-blue-800">
                              <NavGlyph name="eye" className="mr-1 inline-block h-4 w-4 align-[-2px]" />Pre-picked from the Telegram name — confirm it is the right person, then {j.status === 'APPROVED' ? 'Re-assign' : 'Approve'}.
                            </div>
                          )}
                          <div className="flex flex-wrap items-center gap-2">
                            <Button
                              disabled={!pick.id || same || !!pickError || busy}
                              onClick={async () => {
                                setJoinError(''); setJoinMsg('');
                                setJoinBusyId(j.id);
                                const body = pick.kind === 'user' ? { userId: pick.id } : { driverId: pick.id };
                                const targetName = pick.kind === 'user' ? joinUsers.find((u) => u.id === pick.id)?.fullName : joinDrivers.find((d) => d.id === pick.id)?.name;
                                try {
                                  if (j.status === 'APPROVED') {
                                    const res = await api<{ moved: string | null; to: string }>(`/settings/telegram/joins/${j.id}/reassign`, { method: 'POST', body });
                                    setJoinMsg(`Re-assigned — chat moved from ${res.moved ?? 'unlinked'} to ${res.to}.`);
                                  } else {
                                    await api(`/settings/telegram/joins/${j.id}/approve`, { method: 'POST', body });
                                    setJoinMsg(`Approved — linked to ${targetName ?? 'the picked account'}. They will receive Telegram notifications now.`);
                                  }
                                  setJoinEditing((p) => ({ ...p, [j.id]: false }));
                                  loadJoins(); loadJoinCounts();
                                } catch (e) {
                                  setJoinError(e instanceof Error ? e.message : 'Action failed');
                                } finally {
                                  setJoinBusyId(null);
                                }
                              }}
                            >
                              {busy ? 'Working…' : j.status === 'APPROVED' ? 'Re-assign' : 'Approve & link'}
                            </Button>
                            {j.status === 'PENDING' && (
                              <Button
                                variant="danger"
                                disabled={busy}
                                onClick={async () => {
                                  setJoinError(''); setJoinMsg('');
                                  setJoinBusyId(j.id);
                                  try {
                                    await api(`/settings/telegram/joins/${j.id}/reject`, { method: 'POST' });
                                    setJoinMsg(`Rejected — ${j.displayName ?? 'that chat'} was not linked.`);
                                    setJoinEditing((p) => ({ ...p, [j.id]: false }));
                                    loadJoins(); loadJoinCounts();
                                  } catch (e) {
                                    setJoinError(e instanceof Error ? e.message : 'Reject failed');
                                  } finally {
                                    setJoinBusyId(null);
                                  }
                                }}
                              >
                                Reject
                              </Button>
                            )}
                          </div>
                        </div>
                      )}
                    </Card>
                  );
                })}
                {joinTotal > 0 && (
                  <div className="mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-gray-100 pt-3">
                    <p className="text-sm text-gray-500" role="status">
                      Showing {(joinPage - 1) * joinPageSize + 1}–{Math.min(joinTotal, joinPage * joinPageSize)} of {joinTotal}
                      {joinSearchQ && <> matching “{joinSearchQ}”</>}
                    </p>
                    <div className="flex flex-wrap items-center gap-2">
                      <label className="text-sm text-gray-500" htmlFor="join-page-size">Per page</label>
                      <Select id="join-page-size" value={String(joinPageSize)} onChange={(e) => { setJoinPageSize(Number(e.target.value)); setJoinPage(1); }} className="!w-auto">
                        {[25, 50, 100, 200].map((n) => <option key={n} value={n}>{n}</option>)}
                      </Select>
                      <Button variant="ghost" disabled={joinPage <= 1 || joinsLoading} onClick={() => setJoinPage((pg) => Math.max(1, pg - 1))}>Previous</Button>
                      <span className="text-sm text-gray-600">Page {joinPage} of {Math.max(1, Math.ceil(joinTotal / joinPageSize))}</span>
                      <Button variant="ghost" disabled={joinPage * joinPageSize >= joinTotal || joinsLoading} onClick={() => setJoinPage((pg) => pg + 1)}>Next</Button>
                    </div>
                  </div>
                )}
              </div>
            );
          })()}
        </div>
      )}

        {histChat && (
        <div className="fixed inset-0 bg-black/40 z-50 flex items-center justify-center p-4" onClick={() => { histLatest.cancel(); setHistChat(null); }}>
          <div className="bg-white rounded-xl shadow-xl max-w-2xl w-full max-h-[85vh] overflow-auto p-5" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center justify-between mb-3">
              <h3 className="font-semibold text-gray-800">Bind history — {histChat.name} <span className="text-gray-400 font-normal text-sm">chat {histChat.chatId}</span></h3>
              <Button variant="ghost" onClick={() => { histLatest.cancel(); setHistChat(null); }}><NavGlyph name="x" className="h-4 w-4" /></Button>
            </div>
            {histError && <div className="text-sm text-red-600 bg-red-50 rounded-lg px-3 py-2">{histError}</div>}
            {!histError && !histRows && <div className="py-10 text-center text-sm text-gray-400" role="status">Loading bind history…</div>}
            {histRows && histRows.length === 0 && <Empty label="No binding events recorded for this chat yet" />}
            {histRows && histRows.length > 0 && (() => {
              const rows = [...histRows].reverse(); // newest first — the modal answers "what changed recently?"
              const first = histRows[0]; // oldest (backend orders ascending)
              const last = histRows[histRows.length - 1];
              return (
                <div>
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-gray-500 bg-gray-50 border border-gray-100 rounded-lg px-3 py-2 mb-4">
                    <span className="font-medium text-gray-700"><NavGlyph name="folder" className="mr-1 inline-block h-4 w-4 align-[-2px]" />{histRows.length} event{histRows.length === 1 ? '' : 's'}</span>
                    <span>· first seen {fmtDate(first.at)}</span>
                    <span>· last change {relTime(last.at)}</span>
                  </div>
                  <ol className="relative ml-2 border-l-2 border-gray-100">
                    {rows.map((r, i) => {
                      const st = EVENT_STYLE[r.action] ?? { icon: 'clock', tone: 'gray' as const };
                      return (
                        <li key={i} className="relative ml-4 pb-4 last:pb-0">
                          <span className={`absolute -left-[27px] top-1 flex h-6 w-6 items-center justify-center rounded-full border-2 text-xs ${TONE_RING[st.tone]}`}><NavGlyph name={st.icon} className="h-3.5 w-3.5" /></span>
                          <div className={`bg-white border border-gray-200 border-l-4 rounded-lg px-3 py-2 shadow-sm ${TONE_CARD[st.tone]}`}>
                            <div className="flex flex-wrap items-center justify-between gap-x-2">
                              <div className="text-sm font-medium text-gray-800">
                                {r.label}
                                {i === 0 && rows.length > 1 && (
                                  <span className="ml-2 text-[10px] font-semibold uppercase tracking-wide text-yellow-800 bg-yellow-100 border border-yellow-200 rounded-full px-2 py-0.5">Latest</span>
                                )}
                              </div>
                              <span className="text-xs text-gray-500 whitespace-nowrap" title={fmtDateTime(r.at)}>{relTime(r.at)}</span>
                            </div>
                            <div className="text-xs text-gray-400 mt-1 flex flex-wrap items-center gap-x-2">
                              <span title={fmtDateTime(r.at)}>{fmtDateTime(r.at)}</span>
                              <span>·</span>
                              <span>by {r.by === 'driver-telegram' ? 'the driver (Telegram)' : r.by === 'requester-telegram' ? 'the requester (Telegram)' : r.by}</span>
                            </div>
                            {r.account && (
                              <div className="mt-1.5">
                                <span className="inline-block text-xs font-medium text-gray-700 bg-gray-100 border border-gray-200 rounded-full px-2 py-0.5"><NavGlyph name="user" className="mr-1 inline-block h-4 w-4 align-[-2px]" />{r.account === 'driver-telegram' ? 'the driver (Telegram)' : r.account === 'requester-telegram' ? 'the requester (Telegram)' : r.account}</span>
                              </div>
                            )}
                          </div>
                        </li>
                      );
                    })}
                  </ol>
                </div>
              );
            })()}
          </div>
        </div>
        )}

      {/* ---------- Tab: Telegram (bot config) ---------- */}
      {tab === 'odometer' && (
        <div className="max-w-6xl">
          <Suspense
            fallback={
              <div className="flex items-center gap-3 text-sm text-gray-500">
                <span className="h-4 w-4 animate-spin rounded-full border-2 border-gray-200 border-t-gray-500" />
                Loading training…
              </div>
            }
          >
            <OdometerTraining embedded />
          </Suspense>
        </div>
      )}

      {tab === 'driver-messages' && tgCfg && (
      <div className="bg-white rounded-xl border border-gray-200/80 shadow-card p-5 mb-5">
        <div className="flex flex-wrap items-center justify-between gap-2 mb-1">
          <h2 className="font-semibold text-gray-800">Driver Messages — Telegram wording</h2>
          <div className="flex items-center gap-2">
            {dmHasChanges && <Badge color="yellow">{dmChangedKeys.length} changed</Badge>}
            <Badge color="gray">EDITABLE</Badge>
            <Button variant="ghost" onClick={toggleDmHistory} disabled={tgBusy}>{dmHistoryOpen ? 'Hide history' : 'History'}</Button>
          </div>
        </div>
        <p className="text-sm text-gray-500 mb-1">
          Every message the bot sends to a driver. Edit the text, then Save settings. Blank fields fall back to the built-in wording.
        </p>
        <p className="text-xs text-gray-400">
          Placeholders: {'{docNumber}'}, {'{km}'}, {'{stageAction}'}, {'{reason}'}, {'{name}'}, {'{vehicleNo}'}, {'{from}'}, {'{to}'}, {'{kmPart}'}, {'{timePart}'}, {'{hours}'}, {'{stage}'}, {'{startKm}'}, {'{lastReturnKm}'}, {'{last}'}, {'{lastReturnDate}'}, {'{time}'}, {'{docNumber}'}, {'{byWhom}'}, {'{commentPart}'}, {'{autoReleaseTime}'}, {'{startedDate}'}, {'{releasedDate}'}.
          A mistyped {'{name}'} stays visible in the message — it is never silently dropped. This tab changes wording only; the assignment card layout is unchanged.
        </p>

        <div className="flex flex-wrap items-center gap-2 mt-4 mb-1">
          <div className="flex-1 min-w-[220px]">
            <Input
              id="settings-driver-search"
              value={dmSearch}
              onChange={(e) => setDmSearch(e.target.value)}
              placeholder="Search messages… (e.g. ferry, number, cancel)"
            />
          </div>
          <Button variant="ghost" onClick={() => { setDmOpenGroups(Object.fromEntries(DRIVER_GROUPS.map((g) => [g.group, true]))); setDmOpenSubs(Object.fromEntries(DRIVER_GROUPS.flatMap((g) => g.subs.map((x) => [g.group + '::' + x.sub, true])))); }} disabled={tgBusy}>Expand all</Button>
          <Button variant="ghost" onClick={() => setDmOpenGroups({})} disabled={tgBusy}>Collapse all</Button>
        </div>

        <div className="space-y-3 mt-3">
          {DRIVER_GROUPS.map(({ group, hint, subs }) => {
            const visibleSubs = subs
              .map((sub) => ({ ...sub, fields: sub.fields.filter(([k, l]) => dmMatches(k, l)) }))
              .filter((sub) => sub.fields.length > 0);
            if (visibleSubs.length === 0) return null;
            const total = subs.reduce((n, x) => n + x.fields.length, 0);
            const changed = subs.flatMap((x) => x.fields.map(([k]) => k)).filter((k) => dmChangedKeys.includes(k)).length;
            const open = dmSearchLc ? true : !!dmOpenGroups[group];
            const skey = (sub: string) => group + '::' + sub;
            return (
              <section key={group} className="border border-gray-200 rounded-xl overflow-hidden">
                <button
                  type="button"
                  onClick={() => toggleDmGroup(group)}
                  aria-expanded={open}
                  className="w-full flex items-center justify-between gap-3 px-4 py-3 bg-gray-50 hover:bg-gray-100 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500"
                >
                  <span className="min-w-0">
                    <span className="block text-sm font-semibold text-gray-800">{group}</span>
                    <span className="block text-xs text-gray-500">{hint}</span>
                  </span>
                  <span className="flex items-center gap-2 shrink-0">
                    {changed > 0 && <Badge color="yellow">{changed} changed</Badge>}
                    <span className="text-xs text-gray-400">{total}</span>
                    <span aria-hidden="true" className={'text-gray-500 transition-transform ' + (open ? 'rotate-180' : '')}>▾</span>
                  </span>
                </button>
                {open && (
                <div className="divide-y divide-gray-100">
                  {visibleSubs.map((sub) => {
                    const subOpen = dmSearchLc ? true : !!dmOpenSubs[skey(sub.sub)];
                    const subChanged = sub.fields.filter(([k]) => dmChangedKeys.includes(k)).length;
                    return (
                      <div key={sub.sub}>
                        <button
                          type="button"
                          onClick={() => toggleDmSub(skey(sub.sub))}
                          aria-expanded={subOpen}
                          className="w-full flex items-center justify-between gap-3 px-4 py-2.5 bg-white hover:bg-gray-50 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500"
                        >
                          <span className="text-sm font-medium text-gray-700">{sub.sub}</span>
                          <span className="flex items-center gap-2 shrink-0">
                            {subChanged > 0 && <Badge color="yellow">{subChanged} changed</Badge>}
                            <span className="text-xs text-gray-400">{sub.fields.length}</span>
                            <span aria-hidden="true" className={'text-gray-400 transition-transform ' + (subOpen ? 'rotate-180' : '')}>▾</span>
                          </span>
                        </button>
                        {subOpen && (
                        <div className="px-4 pb-4 space-y-3">
                          {sub.fields.map(([key, label, rows]) => {
                            const isChanged = dmChangedKeys.includes(key);
                            const isPreview = dmPreviewKey === key;
                            return (
                            <div key={key} className={'rounded-lg border p-3 ' + (isChanged ? 'border-yellow-300 bg-yellow-50/40' : 'border-gray-100')}>
                              <div className="flex flex-wrap items-center justify-between gap-2 mb-1">
                                <label htmlFor={`settings-driver-${key}`} className="text-xs font-medium text-gray-600">{label}</label>
                                <span className="flex items-center gap-2">
                                  {isChanged && <Badge color="yellow">changed</Badge>}
                                  <span className="text-[11px] text-gray-300">#{key}</span>
                                  <button
                                    type="button"
                                    onClick={() => setDmPreviewKey(isPreview ? null : key)}
                                    aria-expanded={isPreview}
                                    className="text-xs text-blue-600 hover:text-blue-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 rounded px-1"
                                  >{isPreview ? 'Hide preview' : 'Preview'}</button>
                                </span>
                              </div>
                              <Textarea
                                id={`settings-driver-${key}`}
                                rows={rows}
                                value={tgCfg.driverTemplates?.[key] ?? ''}
                                onChange={(e) => setTgCfg({ ...tgCfg, driverTemplates: { ...(tgCfg.driverTemplates ?? {}), [key]: e.target.value } })}
                              />
                              <p className="mt-1 text-xs text-gray-400">Empty = built-in default.</p>
                              {isPreview && <p className="mt-1 text-xs text-gray-600 bg-white border border-gray-100 rounded p-2 whitespace-pre-wrap">Preview: {previewDriver(key)}</p>}
                            </div>
                            );
                          })}
                        </div>
                        )}
                      </div>
                    );
                  })}
                </div>
                )}
              </section>
            );
          })}
        </div>
        {dmSearchLc && DRIVER_GROUPS.every((g) => g.subs.every((sub) => sub.fields.every(([k, l]) => !dmMatches(k, l)))) && (
          <p className="mt-4 text-sm text-gray-500">No messages match “{dmSearch}”. Clear the search to see all groups.</p>
        )}

        {dmHistoryOpen && (
          <div className="mt-4 rounded-xl border border-gray-200 bg-gray-50 p-4">
            <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
              <h3 className="text-sm font-semibold text-gray-800">Wording history</h3>
              <span className="text-xs text-gray-400">Who changed the wording, when, and the text before the change. Keeps the last 30 changes.</span>
            </div>
            {dmHistoryError && <div className="mb-2 text-sm text-red-600">{dmHistoryError}</div>}
            {dmHistoryBusy && !dmHistory && <div className="text-sm text-gray-500">Loading history…</div>}
            {dmHistory && dmHistory.length === 0 && (
              <div className="text-sm text-gray-500">No changes recorded yet. Save a change to see it here.</div>
            )}
            {dmHistory && dmHistory.length > 0 && (
              <ul className="space-y-2">
                {dmHistory.map((h) => (
                  <li key={h.id} className="flex flex-wrap items-start justify-between gap-2 rounded-lg border border-gray-200 bg-white p-3">
                    <div className="min-w-0">
                      <div className="text-sm text-gray-800">
                        <span className="font-medium">{h.by}</span>
                        {h.byUsername && h.byUsername !== h.by ? <span className="text-gray-400"> (@{h.byUsername})</span> : null}
                        <span className="text-gray-500"> — {fmtDateTime(h.at)}</span>
                      </div>
                      <div className="mt-0.5 text-xs text-gray-500">
                        {h.restoredFrom ? 'Restored earlier wording — ' : ''}{h.changed.length} field(s) changed: {h.changed.slice(0, 6).join(', ')}{h.changed.length > 6 ? ` +${h.changed.length - 6} more` : ''}
                      </div>
                    </div>
                    <Button variant="ghost" onClick={() => setDmRestore(h)} disabled={tgBusy || dmHistoryBusy}>Restore wording before</Button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
        {tgMsg && <div className="mt-4 text-sm text-green-700 bg-green-50 rounded-lg px-3 py-2">{tgMsg}</div>}
        {tgError && <div className="mt-4 text-sm text-red-600 bg-red-50 rounded-lg px-3 py-2">{tgError}</div>}
        <div className="flex flex-wrap justify-end items-center gap-2 mt-4">
          <span className="text-xs text-gray-400 mr-auto">{dmHasChanges ? dmChangedKeys.length + ' field(s) differ from the built-in wording. Save to apply.' : 'No changes yet. Empty fields use the built-in wording.'}</span>
          <Button variant="ghost" onClick={resetDriverDefaults} disabled={tgBusy || !tgCfg.driverTemplates || Object.keys(tgCfg.driverTemplates).length === 0}>Reset to defaults</Button>
          <Button onClick={saveTelegram} disabled={tgBusy}>{tgBusy ? 'Saving…' : 'Save settings'}</Button>
        </div>
      </div>
      )}

      {tab === 'telegram' && tgCfg && (
      <>
      <div className="bg-white rounded-xl border border-gray-200/80 shadow-card p-5 mb-5">
        <div className="flex items-center justify-between mb-4">
          <h2 className="font-semibold text-gray-800">Telegram — Driver Notifications</h2>
          <Badge color={tgCfg.enabled && tgCfg.botTokenSet ? 'green' : 'gray'}>{tgCfg.enabled && tgCfg.botTokenSet ? 'ENABLED' : 'DISABLED'}</Badge>
        </div>

        <p className="text-sm text-gray-500 mb-4">
          Drivers receive car assignments in Telegram and acknowledge with <b>Noted</b>, <b>Arrived</b> and
          <b> Back at Office</b> buttons. Administration and requesters see the acknowledgments in AMS.
          Create the bot with @BotFather, paste the token here, then link each driver from Fleet → Drivers.
          Until a token is set, the feature stays silently off — car assignments are unaffected.
        </p>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div className="sm:col-span-2">
            <label htmlFor="settings-bot-token-from-botfather" className="block text-xs text-gray-500 mb-1">Bot token (from @BotFather)</label>
            <Input id="settings-bot-token-from-botfather"
              type="password"
              placeholder={tgCfg.botTokenSet ? '•••••••• saved — leave blank to keep it' : '123456789:AAF...'}
              value={tgCfg.botToken}
              onChange={(e) => setTgCfg({ ...tgCfg, botToken: e.target.value })}
            />
            {tgCfg.botTokenSet && (
              <div className="mt-1 text-xs text-gray-500">
                A token is saved. Paste a new one here only to replace it.
              </div>
            )}
            {tgBot && (
              <div className="mt-1 text-xs text-gray-500">
                {tgBot.botUsername
                  ? <>Connected bot: <a className="text-blue-600 underline" href={`https://t.me/${tgBot.botUsername}`} target="_blank" rel="noreferrer">@{tgBot.botUsername}</a> — users link their chat from My Profile → Telegram.</>
                  : tgBot.configured ? 'Token set — bot identity will appear once Telegram is reachable.' : 'No token set — the feature stays off until configured.'}
              </div>
            )}
          </div>
          <div className="sm:col-span-2">
            <label htmlFor="settings-ams-web-url-for-open-in-ams-butt" className="block text-xs text-gray-500 mb-1">AMS web URL (for "Open in AMS" buttons in notifications — optional)</label>
            <Input id="settings-ams-web-url-for-open-in-ams-butt"
              placeholder="http://192.168.100.117"
              value={tgCfg.webUrl}
              onChange={(e) => setTgCfg({ ...tgCfg, webUrl: e.target.value })}
            />
            <div className="mt-1 text-xs text-gray-500">
              Set this to the address users type in their browser — Telegram notifications then get an
              <b> Open in AMS</b> button that jumps straight to the related request.
            </div>
          </div>
          <div className="sm:col-span-2">
            <label htmlFor="settings-car-form-ttl-minutes" className="block text-xs text-gray-500 mb-1">Car request form auto-clean minutes (5–120)</label>
            <Input id="settings-car-form-ttl-minutes"
              type="number"
              min={5}
              max={120}
              step={1}
              value={tgTtlDraft}
              onChange={(e) => setTgTtlDraft(e.target.value)}
            />
            <div className="mt-1 text-xs text-gray-500">
              The bot removes an unanswered <b>/car</b> form card after this many inactive minutes. Default 30.
            </div>
          </div>
          <div className="sm:col-span-2 rounded-lg border border-gray-100 bg-gray-50/60 p-3">
            <div className="text-sm font-medium text-gray-800">Admin Telegram message auto-delete (§24.7)</div>
            <div className="mt-1 text-xs text-gray-500">
              Informational messages are removed after 2 hours by default. Action-required alerts are kept until resolved (0 = keep).
              Digests are removed after 2–4 hours. In-app notifications and audit history are never deleted.
            </div>
            <div className="mt-3 grid gap-3 sm:grid-cols-3">
              <div>
                <label htmlFor="settings-tg-info-ttl" className="block text-xs text-gray-500 mb-1">Info auto-delete (15–1440 min)</label>
                <Input id="settings-tg-info-ttl" type="number" min={15} max={1440} step={1}
                  value={tgInfoTtlDraft} onChange={(e) => setTgInfoTtlDraft(e.target.value)} />
              </div>
              <div>
                <label htmlFor="settings-tg-digest-ttl" className="block text-xs text-gray-500 mb-1">Digest auto-delete (120–240 min)</label>
                <Input id="settings-tg-digest-ttl" type="number" min={120} max={240} step={1}
                  value={tgDigestTtlDraft} onChange={(e) => setTgDigestTtlDraft(e.target.value)} />
              </div>
              <div>
                <label htmlFor="settings-tg-action-ttl" className="block text-xs text-gray-500 mb-1">Action alerts (0 = keep, or 60–1440 min)</label>
                <Input id="settings-tg-action-ttl" type="number" min={0} max={1440} step={1}
                  value={tgActionTtlDraft} onChange={(e) => setTgActionTtlDraft(e.target.value)} />
              </div>
            </div>
          </div>
        </div>

        <label className="flex items-center gap-2 text-sm text-gray-700 mt-4">
          <input
            type="checkbox"
            checked={tgCfg.enabled}
            onChange={(e) => setTgCfg({ ...tgCfg, enabled: e.target.checked })}
            className="w-4 h-4 accent-yellow-600"
          />
          Enabled — send assignments to drivers via Telegram
        </label>

        <div className="mt-4 border-t border-gray-100 pt-4">
          <label className="block text-xs text-gray-500 mb-1">Send test message — chat ID (get yours from @userinfobot)</label>
          <div className="flex gap-2">
            <div className="flex-1">
              <Input
                placeholder="e.g. 123456789"
                value={tgTestChat}
                onChange={(e) => setTgTestChat(e.target.value)}
              />
            </div>
            <Button variant="ghost" onClick={testTelegram} disabled={tgBusy || !tgTestChat.trim()}>Send test</Button>
          </div>
          {tgTestResult && (
            <div className={`mt-2 text-sm rounded-lg px-3 py-2 ${tgTestResult.ok ? 'text-green-700 bg-green-50' : 'text-red-600 bg-red-50'}`}>
              {tgTestResult.ok ? 'Test message sent — check Telegram' : `${tgTestResult.error}`}
            </div>
          )}
        </div>

        {tgMsg && <div className="mt-3 text-sm text-green-700 bg-green-50 rounded-lg px-3 py-2">{tgMsg}</div>}
        {tgError && <div className="mt-3 text-sm text-red-600 bg-red-50 rounded-lg px-3 py-2">{tgError}</div>}

        <div className="flex justify-end mt-4">
          <Button onClick={saveTelegram} disabled={tgBusy}>{tgBusy ? 'Saving…' : 'Save settings'}</Button>
        </div>
      </div>
      </>)}

      {/* ---------- Tab: Email (P3-4) ---------- */}
      {tab === 'email' && (
      <>
      <div className="bg-white rounded-xl border border-gray-200/80 shadow-card p-5 mb-5">
        <div className="flex items-center justify-between mb-4">
          <h2 className="font-semibold text-gray-800">Email Notifications</h2>
          {emCfg && <Badge color={emCfg.enabled && emCfg.host.trim() ? 'green' : 'gray'}>{emCfg.enabled && emCfg.host.trim() ? 'ENABLED' : 'DISABLED'}</Badge>}
        </div>

        <p className="text-sm text-gray-500 mb-4">
          The first copy of every notification stays inside AMS. Email is the second copy: when this is on,
          the system also sends a copy to the person's email address. A failed email never stops the in-app
          notification. Off is the default — nothing is sent until a mail server (host) is set here.
        </p>

        {emError && <div className="mb-3 text-sm text-red-600 bg-red-50 rounded-lg px-3 py-2">{emError}</div>}
        {emMsg && <div className="mb-3 text-sm text-green-700 bg-green-50 rounded-lg px-3 py-2">{emMsg}</div>}
        {!emCfg && !emError && <div className="text-sm text-gray-500">Loading…</div>}
        {emCfg && (
        <>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div>
            <label htmlFor="settings-email-host" className="block text-xs text-gray-500 mb-1">Mail server host (SMTP)</label>
            <Input
              id="settings-email-host"
              placeholder="mail.example.com"
              value={emCfg.host}
              onChange={(e) => setEmCfg({ ...emCfg, host: e.target.value })}
            />
          </div>
          <div>
            <label htmlFor="settings-email-port" className="block text-xs text-gray-500 mb-1">Port (1–65535)</label>
            <Input
              id="settings-email-port"
              type="number"
              min={1}
              max={65535}
              step={1}
              value={emPortDraft}
              onChange={(e) => setEmPortDraft(e.target.value)}
            />
            <div className="mt-1 text-xs text-gray-500">Common: 587 (STARTTLS), 465 (SSL), 25.</div>
          </div>
          <div className="sm:col-span-2">
            <label htmlFor="settings-email-from" className="block text-xs text-gray-500 mb-1">From address (the sender people see)</label>
            <Input
              id="settings-email-from"
              placeholder="ams@your-company.com"
              value={emCfg.from}
              onChange={(e) => setEmCfg({ ...emCfg, from: e.target.value })}
            />
          </div>
          <div>
            <label htmlFor="settings-email-user" className="block text-xs text-gray-500 mb-1">User name (mail server login)</label>
            <Input
              id="settings-email-user"
              placeholder="optional"
              value={emCfg.user}
              onChange={(e) => setEmCfg({ ...emCfg, user: e.target.value })}
            />
          </div>
          <div>
            <label htmlFor="settings-email-password" className="block text-xs text-gray-500 mb-1">Password</label>
            <Input
              id="settings-email-password"
              type="password"
              placeholder={emCfg.passwordSet ? '•••••••• saved — leave blank to keep it' : 'optional'}
              autoComplete="new-password"
              value={emCfg.password}
              onChange={(e) => setEmCfg({ ...emCfg, password: e.target.value })}
            />
            {emCfg.passwordSet && (
              <div className="mt-1 text-xs text-gray-500">
                A password is saved. Type a new one here only to replace it.
              </div>
            )}
          </div>
        </div>

        <div className="mt-4 space-y-3">
          <label className="flex items-center gap-2 text-sm text-gray-700">
            <input
              type="checkbox"
              checked={emCfg.enabled}
              onChange={(e) => setEmCfg({ ...emCfg, enabled: e.target.checked })}
              className="w-4 h-4 accent-yellow-600"
            />
            <span>
              <span className="font-medium">Enable email</span>
              <span className="block text-xs text-gray-500">
                ON: notifications are also queued as email. OFF: nothing is queued, even if a host is set below.
              </span>
            </span>
          </label>
          <label className="flex items-center gap-2 text-sm text-gray-700">
            <input
              type="checkbox"
              checked={emCfg.secure}
              onChange={(e) => setEmCfg({ ...emCfg, secure: e.target.checked })}
              className="w-4 h-4 accent-yellow-600"
            />
            <span>
              <span className="font-medium">Use SSL/TLS from the first connection</span>
              <span className="block text-xs text-gray-500">
                ON for port 465. OFF for port 587 (the connection upgrades with STARTTLS).
              </span>
            </span>
          </label>
          <label className="flex items-start gap-3 text-sm text-gray-700">
            <input
              type="checkbox"
              className="mt-0.5 rounded border-gray-300"
              checked={emCfg.notifyRequesterOnIntermediate}
              onChange={(e) => setEmCfg({ ...emCfg, notifyRequesterOnIntermediate: e.target.checked })}
            />
            <span>
              <span className="font-medium">Tell the requester at each approval step</span>
              <span className="block text-xs text-gray-500">
                ON: after an intermediate approval (not the last step), the requester also gets a notification.
                OFF: only the next approvers are told, as before.
              </span>
            </span>
          </label>
        </div>

        <div className="mt-4 border-t border-gray-100 pt-4">
          <h3 className="text-sm font-semibold text-gray-800 mb-1">Which notifications also go by email</h3>
          <p className="text-xs text-gray-500 mb-3">
            Tick the kinds you want. <b>Nothing ticked sends every kind.</b> This list only matters when
            Enable email is ON.
          </p>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-2">
            {EMAIL_TYPE_OPTIONS.map((o) => (
              <label key={o.value} className="flex items-center gap-2 text-sm text-gray-700">
                <input
                  type="checkbox"
                  checked={emCfg.types.includes(o.value)}
                  onChange={(e) =>
                    setEmCfg({
                      ...emCfg,
                      types: e.target.checked ? [...emCfg.types, o.value] : emCfg.types.filter((v) => v !== o.value),
                    })
                  }
                  className="w-4 h-4 accent-yellow-600"
                />
                <span>
                  {o.label}
                  <span className="block text-[11px] text-gray-400">{o.value}</span>
                </span>
              </label>
            ))}
          </div>
        </div>

        <div className="mt-4 border-t border-gray-100 pt-4">
          <label className="block text-xs text-gray-500 mb-1">Send test email — to address</label>
          <div className="flex gap-2">
            <div className="flex-1">
              <Input
                placeholder="you@example.com"
                value={emTestTo}
                onChange={(e) => setEmTestTo(e.target.value)}
              />
            </div>
            <Button variant="ghost" onClick={testEmail} disabled={emBusy || !emTestTo.trim()}>Send test</Button>
          </div>
          <div className="mt-1 text-xs text-gray-500">
            Save the settings first — the test uses the saved host, port and password.
          </div>
          {emTestResult && (
            <div className={'mt-2 text-sm rounded-lg px-3 py-2 ' + (emTestResult.ok ? 'text-green-700 bg-green-50' : 'text-red-600 bg-red-50')}>
              {emTestResult.ok ? (emTestResult.message || 'Test email sent') : 'Test failed: ' + (emTestResult.message || 'unknown error')}
            </div>
          )}
        </div>

        <div className="flex justify-end mt-4">
          <Button onClick={saveEmail} disabled={emBusy}>{emBusy ? 'Saving…' : 'Save settings'}</Button>
        </div>
        </>
        )}
      </div>

      <div className="bg-white rounded-xl border border-gray-200/80 shadow-card p-5 mb-5">
        <div className="flex items-center justify-between mb-1">
          <h2 className="font-semibold text-gray-800">Email Outbox (recent deliveries)</h2>
          <Button variant="ghost" onClick={loadEmailDeliveries} disabled={emDeliveryBusy}>Refresh</Button>
        </div>
        <p className="text-sm text-gray-500 mb-3">
          The waiting list for emails. When sending fails, the system tries again after 1 minute, 5 minutes,
          15 minutes, then 1 hour. After the 5th failure the email is marked FAILED and its error stays here.
        </p>
        {emCounts && (
          <div className="flex flex-wrap gap-2 mb-3">
            <Badge color="blue">Pending {emCounts.pending}</Badge>
            <Badge color="green">Sent {emCounts.sent}</Badge>
            <Badge color="red">Failed {emCounts.failed}</Badge>
          </div>
        )}
        {emDeliveryError && <div className="mb-3 text-sm text-red-600 bg-red-50 rounded-lg px-3 py-2">{emDeliveryError}</div>}
        {emDeliveryBusy && !emDeliveries && <div className="text-sm text-gray-500">Loading…</div>}
        {emDeliveries && emDeliveries.length === 0 && (
          <div className="text-sm text-gray-500">No emails have been queued yet.</div>
        )}
        {emDeliveries && emDeliveries.length > 0 && (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-xs text-gray-500">
                  <th className="px-2 py-1 font-semibold">To</th>
                  <th className="px-2 py-1 font-semibold">Subject</th>
                  <th className="px-2 py-1 font-semibold">Status</th>
                  <th className="px-2 py-1 font-semibold">Tries</th>
                  <th className="px-2 py-1 font-semibold">Queued</th>
                  <th className="px-2 py-1 font-semibold">Sent</th>
                </tr>
              </thead>
              <tbody>
                {emDeliveries.map((d) => (
                  <Fragment key={d.id}>
                  <tr key={d.id} className="border-t border-gray-100 align-top">
                    <td className="px-2 py-1.5">
                      <button
                        type="button"
                        className="text-blue-600 hover:underline text-left"
                        onClick={() => setEmOpen((p) => ({ ...p, [d.id]: !p[d.id] }))}
                      >
                        {d.recipient}
                      </button>
                    </td>
                    <td className="px-2 py-1.5">{d.subject}</td>
                    <td className="px-2 py-1.5"><Badge color={EMAIL_STATUS_TONE[d.status] ?? 'gray'}>{d.status}</Badge></td>
                    <td className="px-2 py-1.5">{d.attempts}</td>
                    <td className="px-2 py-1.5 whitespace-nowrap">{fmtDateTime(d.createdAt)}</td>
                    <td className="px-2 py-1.5 whitespace-nowrap">{d.sentAt ? fmtDateTime(d.sentAt) : '—'}</td>
                  </tr>
                  {emOpen[d.id] && (
                  <tr key={d.id + '-detail'} className="border-t border-gray-100 bg-gray-50">
                    <td colSpan={6} className="px-2 py-2 text-xs text-gray-600">
                      <div><span className="font-medium">Body:</span> {d.body || '—'}</div>
                      {d.nextAttemptAt && <div className="mt-1"><span className="font-medium">Next try:</span> {fmtDateTime(d.nextAttemptAt)}</div>}
                      {d.lastError && <div className="mt-1 text-red-600"><span className="font-medium">Last error:</span> {d.lastError}</div>}
                      {d.link && <div className="mt-1"><span className="font-medium">Link:</span> {d.link}</div>}
                    </td>
                  </tr>
                  )}
                  </Fragment>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
      </>
      )}

      {/* ---------- Tab: System Health (admin/sysadmin only, read-only) ---------- */}
      {tab === 'health' && canSeeSystemHealth && <ClamavHealthCard />}

      {dmRestore && (
        <ConfirmDialog
          title="Restore earlier driver wording?"
          description={
            <>
              Puts back the wording as it was before <b>{dmRestore.by}</b>'s change on {fmtDateTime(dmRestore.at)}.
              The restore is saved and logged as a new change. You can undo it from this history list.
            </>
          }
          confirmLabel="Restore"
          onConfirm={async () => {
            try {
              const res = await api<{ config: TelegramConfig; history: DriverTemplateHistoryEntry[] }>('/settings/telegram/driver-templates/restore', {
                method: 'POST',
                body: { versionId: dmRestore.id },
              });
              tgCfgLatest.cancel();
              setTgCfg({ ...res.config, botToken: '' });
              setDmBaseline({ ...(res.config.driverTemplates ?? {}) });
              setDmHistory(res.history);
              setTgMsg('Driver wording restored — the change is in the history list.');
              setTgError('');
              setDmRestore(null);
            } catch (e) {
              setTgError(e instanceof Error ? e.message : 'Restore failed');
              throw e;
            }
          }}
          onClose={() => setDmRestore(null)}
        />
      )}

      {unbindJoin && (
        <ConfirmDialog
          title={`Unbind ${unbindJoin.displayName ?? unbindJoin.chatId}?`}
          description={
            <>
              Releases the Telegram chat from <b>{unbindJoin.bound?.name ?? 'its account'}</b>. The person is
              notified in Telegram and the join goes back to Pending.
            </>
          }
          confirmLabel="Unbind"
          variant="danger"
          onConfirm={async () => {
            try {
              const res = await api<{ unbound: string }>(`/settings/telegram/joins/${unbindJoin.id}/unbind`, { method: 'POST' });
              setUnbindJoin(null);
              setJoinMsg(`Unbound — released from ${res.unbound}. The join is back in Pending.`);
              loadJoins(); loadJoinCounts();
            } catch (e) {
              setJoinError(e instanceof Error ? e.message : 'Unbind failed');
              throw e; // dialog stays open, error shown inside
            }
          }}
          onClose={() => setUnbindJoin(null)}
        />
      )}

      {deleteJoin && (
        <ConfirmDialog
          title={`Delete ${deleteJoin.displayName ?? deleteJoin.chatId}?`}
          description={
            <>
              Permanently removes this {deleteJoin.status.toLowerCase()} join request from the list
              (chat {deleteJoin.chatId}). If the person sends /start again they appear as a new request.
              This cannot be undone.
            </>
          }
          confirmLabel="Delete"
          variant="danger"
          onConfirm={async () => {
            try {
              await api(`/settings/telegram/joins/${deleteJoin.id}`, { method: 'DELETE' });
              setDeleteJoin(null);
              setJoinMsg('Join request deleted.');
              loadJoins(); loadJoinCounts();
            } catch (e) {
              setJoinError(e instanceof Error ? e.message : 'Delete failed');
              throw e; // dialog stays open, error shown inside
            }
          }}
          onClose={() => setDeleteJoin(null)}
        />
      )}
    </div>
  );
}

export default function Settings() {
  const canManageSettings = hasPermission('users.manage');
  const canSeeSystemHealth = hasRole(getUser(), 'SYSTEM_ADMIN') || hasRole(getUser(), 'ADMINISTRATION');
  if (!canManageSettings) {
    if (canSeeSystemHealth) return <SystemHealthPage />;
    return (
      <div className="max-w-5xl">
        <PageHeader title="Settings" subtitle="Company defaults, integrations and access modules" />
        <div className="rounded-xl border border-gray-200/80 bg-white p-6 shadow-card text-sm text-gray-500">
          You do not have permission to open Settings.
        </div>
      </div>
    );
  }
  return <AdminSettingsPage />;
}
