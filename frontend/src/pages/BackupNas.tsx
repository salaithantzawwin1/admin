import { Fragment, useEffect, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { ApiError, api, getUser, hasRole } from '../api';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { NavGlyph } from '../components/NavIcons';
import { toast } from '../components/Toast';
import {
  Badge,
  Button,
  Card,
  Empty,
  Input,
  NumberField,
  PageHeader,
  PageLoader,
  Select,
  Table,
  type BadgeColor,
} from '../components/ui';
import { fmtDateTime } from '../util/yangonTime';
import { leaveWithHistory, setHistoryGuard } from '../util/historyGuard';

type BackupTab = 'configuration' | 'schedule' | 'history';

interface NasPreset {
  label: string;
  path: string;
}

interface BackupNasStatus {
  enabled: boolean;
  share_path: string;
  mount_point: string;
  domain: string;
  username: string;
  hasPassword: boolean;
  presets: NasPreset[];
  configured: boolean;
  connected: boolean;
  writable: boolean;
  free_bytes: number | null;
  total_bytes: number | null;
  error: string | null;
  checked_at: string | null;
}

interface BackupSwitches {
  keep_local: boolean;
  verify_after_upload: boolean;
}

interface ScheduleShape {
  daily: { enabled: boolean; time: string; type: 'database' };
  weekly: { enabled: boolean; day: string; time: string; type: 'database+code' };
  retention: { local_days: number; nas_days: number };
}

interface SchedulePreview {
  enabled: boolean;
  time: string;
  day: string | null;
  type: string;
  cron: string;
  next_run: string | null;
  next_run_label: string;
}

interface BackupConfigResponse {
  nas: BackupNasStatus;
  backup: BackupSwitches;
  schedule: ScheduleShape;
  retention: { local_days: number; nas_days: number };
  local: {
    path: string;
    free_bytes: number | null;
    total_bytes: number | null;
    writable: boolean;
  };
  previews: { daily: SchedulePreview; weekly: SchedulePreview };
}

interface BackupHistoryRow {
  id: string | null;
  started_at: string | null;
  type: string | null;
  content: string | null;
  local_status: string;
  nas_status: string;
  size_bytes: number;
  deleted_old_files: number;
  deleted_old_local?: number;
  deleted_old_nas?: number;
  error?: string;
  filename?: string | null;
  finished_at?: string | null;
  archive_sha256?: string | null;
}

const HISTORY_PAGE_SIZE = 20;

interface BackupHistoryPageResponse {
  items: BackupHistoryRow[];
  total: number;
}

interface ConfigDraft {
  enabled: boolean;
  share_path: string;
  mount_point: string;
  domain: string;
  username: string;
  keep_local: boolean;
  verify_after_upload: boolean;
}

interface ScheduleDraft {
  dailyEnabled: boolean;
  dailyTime: string;
  weeklyEnabled: boolean;
  weeklyDay: string;
  weeklyTime: string;
  localDays: number;
  nasDays: number;
}

interface TestConnectionResult {
  ok: boolean;
  message: string;
  connected: boolean;
  writable: boolean;
  share_path: string;
  checked_at: string | null;
}

type Alert = { kind: 'success' | 'error' | 'info'; text: string };

const WEEKDAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

const EXCLUDED_CHIPS = [
  '/opt/admin/backup',
  '/opt/admin/backups',
  '__pycache__',
  'node_modules',
  '.git',
  'venv',
  '.venv',
  '*.log',
  'tmp/',
  'cache/',
];

const TABS: { key: BackupTab; label: string }[] = [
  { key: 'configuration', label: '⚙️ Configuration' },
  { key: 'schedule', label: '⏰ Schedule' },
  { key: 'history', label: '📜 Recent Backups' },
];

const EMPTY_DRAFT: ConfigDraft = {
  enabled: true,
  share_path: '',
  mount_point: '/mnt/nas-backup',
  domain: 'WORKGROUP',
  username: '',
  keep_local: true,
  verify_after_upload: true,
};

const EMPTY_SCHEDULE: ScheduleDraft = {
  dailyEnabled: true,
  dailyTime: '02:00',
  weeklyEnabled: true,
  weeklyDay: 'Sunday',
  weeklyTime: '03:00',
  localDays: 60,
  nasDays: 180,
};

function errorText(e: unknown): string {
  if (e instanceof ApiError) {
    const d = e.details as { error?: unknown; message?: unknown } | undefined;
    if (typeof d?.message === 'string' && d.message) return d.message;
    if (Array.isArray(d?.message)) return d.message.join(', ');
    if (typeof d?.error === 'string' && d.error && d.error !== 'Bad Request') return d.error;
    if (e.message) return e.message;
  }
  return e instanceof Error ? e.message : 'Request failed';
}

function fmtBytes(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return '—';
  if (n < 1024) return `${Math.round(n)} B`;
  const units = ['KB', 'MB', 'GB', 'TB', 'PB'];
  let value = n / 1024;
  let idx = 0;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx += 1;
  }
  return `${value >= 100 ? value.toFixed(0) : value.toFixed(1)} ${units[idx]}`;
}

async function copyToClipboard(text: string): Promise<boolean> {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      /* fall through to the legacy path (plain-http LAN site) */
    }
  }
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(area);
    return ok;
  } catch {
    return false;
  }
}

function CopyValueButton({ value, label }: { value: string; label: string }) {
  return (
    <button
      type="button"
      aria-label={`Copy ${label}`}
      onClick={async () => {
        const ok = await copyToClipboard(value);
        toast(ok ? `${label} copied` : `Could not copy ${label.toLowerCase()}`, ok ? 'success' : 'error');
      }}
      className="shrink-0 rounded-md border border-gray-300 bg-white px-2 py-0.5 text-[11px] font-medium text-gray-700 hover:bg-gray-50"
    >
      Copy
    </button>
  );
}

function Spinner() {
  return (
    <span
      aria-hidden="true"
      className="inline-block h-3.5 w-3.5 shrink-0 rounded-full border-2 border-current border-t-transparent animate-spin"
    />
  );
}

function AlertBox({ alert }: { alert: Alert }) {
  const cls =
    alert.kind === 'success'
      ? 'border-green-200 bg-green-50 text-green-800'
      : alert.kind === 'error'
        ? 'border-red-200 bg-red-50 text-red-700'
        : 'border-blue-200 bg-blue-50 text-blue-800';
  return (
    <div
      role={alert.kind === 'error' ? 'alert' : 'status'}
      className={`rounded-lg border px-3 py-2 text-sm break-words ${cls}`}
    >
      {alert.text}
    </div>
  );
}

function ToggleSwitch({
  checked,
  onChange,
  disabled,
  label,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  disabled?: boolean;
  label: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-gold/60 disabled:cursor-not-allowed disabled:opacity-50 ${
        checked ? 'bg-gold' : 'bg-gray-300'
      }`}
    >
      <span
        aria-hidden="true"
        className={`inline-block h-5 w-5 transform rounded-full bg-white shadow transition-transform ${
          checked ? 'translate-x-[22px]' : 'translate-x-0.5'
        }`}
      />
    </button>
  );
}

function SwitchRow({
  label,
  hint,
  checked,
  onChange,
  disabled,
}: {
  label: string;
  hint?: string;
  checked: boolean;
  onChange: (next: boolean) => void;
  disabled?: boolean;
}) {
  return (
    <div className="flex items-start justify-between gap-4 py-2">
      <div className="min-w-0">
        <div className="text-sm font-medium text-gray-800">{label}</div>
        {hint && <div className="mt-0.5 text-xs text-gray-500">{hint}</div>}
      </div>
      <ToggleSwitch checked={checked} onChange={onChange} disabled={disabled} label={label} />
    </div>
  );
}

function UsageBar({ free, total }: { free: number | null; total: number | null }) {
  if (free === null || total === null || total <= 0) {
    return <div className="mt-2 text-xs text-gray-400">Space information unavailable.</div>;
  }
  const used = Math.max(0, total - free);
  const pct = Math.min(100, Math.max(0, (used / total) * 100));
  return (
    <div className="mt-2">
      <div className="h-2 w-full overflow-hidden rounded-full bg-gray-100">
        <div className="h-full rounded-full bg-gold" style={{ width: `${pct}%` }} />
      </div>
      <div className="mt-1 text-xs text-gray-500">
        {fmtBytes(free)} free of {fmtBytes(total)} · {pct.toFixed(0)}% used
      </div>
    </div>
  );
}

function StatusDot({ color, title, pulse }: { color: string; title: string; pulse?: boolean }) {
  return (
    <span
      title={title}
      aria-label={title}
      className={`inline-block h-2.5 w-2.5 shrink-0 rounded-full ${color} ${pulse ? 'animate-pulse' : ''}`}
    />
  );
}

function StatusBar({ cfg, testing }: { cfg: BackupConfigResponse; testing: boolean }) {
  const localDot = cfg.local.writable ? 'bg-green-500' : 'bg-red-500';
  const nasDot = !cfg.nas.enabled
    ? 'bg-gray-300'
    : cfg.nas.connected && cfg.nas.writable
      ? 'bg-green-500'
      : 'bg-red-500';
  const nasTitle = !cfg.nas.enabled
    ? 'NAS backup disabled'
    : cfg.nas.connected && cfg.nas.writable
      ? 'NAS connected and writable'
      : cfg.nas.error || 'NAS not connected';
  return (
    <div className="mb-4 flex flex-wrap items-center gap-x-4 gap-y-2 rounded-xl border border-gray-200/80 bg-white px-4 py-3 text-xs text-gray-600 shadow-card sm:text-sm">
      <span className="inline-flex items-center gap-1.5">
        <StatusDot color={localDot} title={cfg.local.writable ? 'Local backup path is writable' : 'Local backup path is not writable'} />
        <span className="font-medium text-gray-700">Local</span>
      </span>
      <span className="max-w-full break-all font-mono text-xs text-gray-500">{cfg.local.path}</span>
      <span className="inline-flex items-center gap-1.5">
        <StatusDot color={nasDot} title={nasTitle} pulse={testing} />
        <span className="font-medium text-gray-700">NAS</span>
      </span>
      <span className="max-w-full break-all font-mono text-xs text-gray-500">
        {cfg.nas.share_path || 'Not configured'}
      </span>
      <span>Daily(DB) {cfg.schedule.daily.time}</span>
      <span>
        Weekly(DB+Code) {cfg.schedule.weekly.day} {cfg.schedule.weekly.time}
      </span>
      <span>Local {cfg.retention.local_days}d</span>
      <span>NAS {cfg.retention.nas_days}d</span>
    </div>
  );
}

function statusBadge(status: string): { label: string; color: BadgeColor } {
  if (status === 'success') return { label: 'Success', color: 'green' };
  if (status === 'failed') return { label: 'Failed', color: 'red' };
  if (status === 'disabled') return { label: 'Disabled', color: 'gray' };
  if (status === 'skipped') return { label: 'Skipped', color: 'gray' };
  return { label: status || 'Unknown', color: 'gray' };
}

function overallStatus(row: BackupHistoryRow): { label: string; color: BadgeColor } {
  if (row.local_status !== 'success') return { label: 'Failed', color: 'red' };
  if (row.nas_status === 'success' || row.nas_status === 'disabled' || row.nas_status === 'skipped') {
    return { label: 'Success', color: 'green' };
  }
  return { label: 'Partial', color: 'orange' };
}

function typeBadge(type: string | null): { label: string; color: BadgeColor } {
  if (type === 'daily') return { label: 'Daily', color: 'blue' };
  if (type === 'weekly') return { label: 'Weekly', color: 'teal' };
  if (type === 'manual') return { label: 'Manual', color: 'gray' };
  return { label: type || '—', color: 'gray' };
}

function contentBadge(content: string | null): { label: string; color: BadgeColor } {
  if (content === 'database') return { label: 'Database', color: 'gray' };
  if (content === 'database+code') return { label: 'DB + Code', color: 'teal' };
  return { label: content || '—', color: 'gray' };
}

const scheduleRunFormatter = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Yangon',
  weekday: 'short',
  day: 'numeric',
  month: 'short',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

function fmtScheduleRun(v: string | null): string {
  if (!v) return '—';
  const date = new Date(v);
  if (Number.isNaN(date.getTime())) return v;
  return scheduleRunFormatter.format(date);
}

export default function BackupNas() {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const tabParam = searchParams.get('tab');
  const tab: BackupTab = tabParam === 'schedule' || tabParam === 'history' ? tabParam : 'configuration';
  const setTab = (next: BackupTab) => setSearchParams({ tab: next }, { replace: false });

  const canWrite = hasRole(getUser(), 'SYSTEM_ADMIN');

  const [cfg, setCfg] = useState<BackupConfigResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');

  const [draft, setDraft] = useState<ConfigDraft>(EMPTY_DRAFT);
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);

  const [scheduleDraft, setScheduleDraft] = useState<ScheduleDraft>(EMPTY_SCHEDULE);
  const [scheduleError, setScheduleError] = useState('');

  const [alert, setAlert] = useState<Alert | null>(null);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [running, setRunning] = useState(false);
  const [runPending, setRunPending] = useState(false);
  const [scheduleSaving, setScheduleSaving] = useState(false);
  const [confirmReset, setConfirmReset] = useState(false);
  const [leavePrompt, setLeavePrompt] = useState<
    | { kind: 'tab'; nextTab: BackupTab }
    | { kind: 'link'; href: string }
    | { kind: 'history'; delta: number }
    | null
  >(null);

  const [history, setHistory] = useState<BackupHistoryRow[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState('');
  const [historyType, setHistoryType] = useState<'all' | 'daily' | 'weekly' | 'manual'>('all');
  const [historyStatus, setHistoryStatus] = useState<'all' | 'success' | 'partial' | 'failed'>('all');
  const [historyQuery, setHistoryQuery] = useState('');
  const [expandedHistoryKey, setExpandedHistoryKey] = useState<string | null>(null);
  const [historyTotal, setHistoryTotal] = useState(0);
  const [historyPage, setHistoryPage] = useState(1);
  const [historyRefreshKey, setHistoryRefreshKey] = useState(0);
  const historyReqRef = useRef(0);

  const runPollRef = useRef<number | null>(null);
  const ctrlSRef = useRef<() => void>(() => {});

  const configDirty =
    !!cfg &&
    (draft.enabled !== cfg.nas.enabled ||
      draft.share_path.trim() !== cfg.nas.share_path ||
      draft.mount_point.trim() !== cfg.nas.mount_point ||
      draft.domain.trim() !== cfg.nas.domain ||
      draft.username.trim() !== cfg.nas.username ||
      draft.keep_local !== cfg.backup.keep_local ||
      draft.verify_after_upload !== cfg.backup.verify_after_upload ||
      password.length > 0);

  const scheduleDirty =
    !!cfg &&
    (scheduleDraft.dailyEnabled !== cfg.schedule.daily.enabled ||
      scheduleDraft.dailyTime !== cfg.schedule.daily.time ||
      scheduleDraft.weeklyEnabled !== cfg.schedule.weekly.enabled ||
      scheduleDraft.weeklyDay !== cfg.schedule.weekly.day ||
      scheduleDraft.weeklyTime !== cfg.schedule.weekly.time ||
      scheduleDraft.localDays !== cfg.retention.local_days ||
      scheduleDraft.nasDays !== cfg.retention.nas_days);

  const hasUnsavedChanges = configDirty || scheduleDirty;

  function discardCurrentDraft() {
    if (tab === 'configuration') {
      if (cfg) syncConfigDraft(cfg);
      setPassword('');
      setShowPassword(false);
      setAlert(null);
    } else if (tab === 'schedule') {
      discardSchedule();
    }
  }

  function selectTab(next: BackupTab) {
    if (next === tab) return;
    if (!hasUnsavedChanges) {
      setTab(next);
      return;
    }
    setLeavePrompt({ kind: 'tab', nextTab: next });
  }

  function syncConfigDraft(next: BackupConfigResponse) {
    setDraft({
      enabled: next.nas.enabled,
      share_path: next.nas.share_path,
      mount_point: next.nas.mount_point,
      domain: next.nas.domain,
      username: next.nas.username,
      keep_local: next.backup.keep_local,
      verify_after_upload: next.backup.verify_after_upload,
    });
  }

  function syncScheduleDraft(next: BackupConfigResponse) {
    setScheduleDraft({
      dailyEnabled: next.schedule.daily.enabled,
      dailyTime: next.schedule.daily.time,
      weeklyEnabled: next.schedule.weekly.enabled,
      weeklyDay: next.schedule.weekly.day,
      weeklyTime: next.schedule.weekly.time,
      localDays: next.retention.local_days,
      nasDays: next.retention.nas_days,
    });
  }

  async function loadInitial() {
    setLoading(true);
    setLoadError('');
    try {
      const next = await api<BackupConfigResponse>('/backup/config');
      setCfg(next);
      syncConfigDraft(next);
      syncScheduleDraft(next);
      setPassword('');
    } catch (e) {
      setLoadError(errorText(e));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void loadInitial();
    return () => {
      if (runPollRef.current !== null) window.clearInterval(runPollRef.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function loadHistory(showSkeleton: boolean) {
    const reqId = ++historyReqRef.current;
    if (showSkeleton) setHistoryLoading(true);
    setHistoryError('');
    try {
      const params = new URLSearchParams({
        page: String(historyPage),
        pageSize: String(HISTORY_PAGE_SIZE),
      });
      if (historyType !== 'all') params.set('type', historyType);
      if (historyStatus !== 'all') params.set('status', historyStatus);
      const q = historyQuery.trim();
      if (q) params.set('q', q);
      const res = await api<BackupHistoryPageResponse>(`/backup/history?${params.toString()}`);
      if (reqId !== historyReqRef.current) return;
      const items = Array.isArray(res.items) ? res.items : [];
      const total = typeof res.total === 'number' ? res.total : items.length;
      setHistory(items);
      setHistoryTotal(total);
      const pageCount = Math.max(1, Math.ceil(total / HISTORY_PAGE_SIZE));
      if (historyPage > pageCount) setHistoryPage(pageCount);
    } catch (e) {
      if (reqId !== historyReqRef.current) return;
      setHistoryError(errorText(e));
    } finally {
      if (showSkeleton && reqId === historyReqRef.current) setHistoryLoading(false);
    }
  }

  useEffect(() => {
    if (tab !== 'history') return;
    const debounce = window.setTimeout(
      () => void loadHistory(true),
      historyQuery.trim() ? 250 : 0,
    );
    const timer = window.setInterval(() => void loadHistory(false), 10000);
    return () => {
      window.clearTimeout(debounce);
      window.clearInterval(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, historyPage, historyType, historyStatus, historyQuery, historyRefreshKey]);

  async function refreshLiveConfig(nasPatch?: Partial<BackupNasStatus>) {
    if (nasPatch) {
      setCfg((prev) => (prev ? { ...prev, nas: { ...prev.nas, ...nasPatch } } : prev));
    }
    try {
      const next = await api<BackupConfigResponse>('/backup/config');
      setCfg(next);
    } catch {
      /* keep the optimistic status patch */
    }
  }

  async function saveConfig() {
    if (!cfg || !configDirty || saving || testing || !canWrite) return;
    setSaving(true);
    setAlert(null);
    try {
      const nasBody: Record<string, unknown> = {
        enabled: draft.enabled,
        share_path: draft.share_path.trim(),
        mount_point: draft.mount_point.trim(),
        domain: draft.domain.trim(),
        username: draft.username.trim(),
      };
      // Empty field keeps the saved password; never send placeholder bullets.
      if (password.length > 0) nasBody.password = password;
      const next = await api<BackupConfigResponse>('/backup/config', {
        method: 'PATCH',
        body: {
          nas: nasBody,
          backup: { keep_local: draft.keep_local, verify_after_upload: draft.verify_after_upload },
        },
      });
      setCfg(next);
      syncConfigDraft(next);
      setPassword('');
      setShowPassword(false);
      setAlert({ kind: 'success', text: 'Configuration saved.' });
      toast('Configuration saved');
    } catch (e) {
      const text = errorText(e);
      setAlert({ kind: 'error', text });
      toast(text, 'error');
    } finally {
      setSaving(false);
    }
  }

  async function testConnection() {
    if (testing || saving || !canWrite) return;
    setTesting(true);
    setAlert(null);
    try {
      const res = await api<TestConnectionResult>('/backup/test-connection', { method: 'POST' });
      const text = res.message || (res.ok ? 'Connection successful.' : 'Connection failed');
      setAlert({ kind: res.ok ? 'success' : 'error', text });
      toast(res.ok ? 'NAS connection successful' : 'NAS connection failed', res.ok ? 'success' : 'error');
      await refreshLiveConfig({
        connected: Boolean(res.connected),
        writable: Boolean(res.writable),
        error: res.ok ? null : text,
        checked_at: res.checked_at,
        ...(res.share_path ? { share_path: res.share_path } : {}),
      });
    } catch (e) {
      const text = errorText(e);
      setAlert({ kind: 'error', text });
      toast(text, 'error');
      const details = e instanceof ApiError ? (e.details as { queued?: boolean } | undefined) : undefined;
      if (details?.queued) {
        // 504 timeout: show the NAS as not connected/red in the status bar now.
        setCfg((prev) =>
          prev ? { ...prev, nas: { ...prev.nas, connected: false, writable: false, error: text } } : prev,
        );
      } else {
        await refreshLiveConfig();
      }
    } finally {
      setTesting(false);
    }
  }

  function stopRunPolling() {
    if (runPollRef.current !== null) {
      window.clearInterval(runPollRef.current);
      runPollRef.current = null;
    }
    setRunPending(false);
  }

  function startRunPolling(queuedAtMs: number) {
    if (runPollRef.current !== null) window.clearInterval(runPollRef.current);
    setRunPending(true);
    let attempts = 0;
    let busy = false;
    const check = async () => {
      if (busy) return;
      busy = true;
      attempts += 1;
      try {
        const res = await api<BackupHistoryPageResponse>(
          `/backup/history?page=1&pageSize=${HISTORY_PAGE_SIZE}`,
        );
        const rows = Array.isArray(res.items) ? res.items : [];
        const match = rows.find((r) => r.started_at && Date.parse(r.started_at) >= queuedAtMs - 2000);
        if (match) {
          stopRunPolling();
          setHistoryPage(1);
          setHistoryRefreshKey((n) => n + 1);
          const localOk = match.local_status === 'success';
          const nasFailed = match.nas_status === 'failed';
          const msg = localOk
            ? nasFailed
              ? 'Backup finished locally; NAS copy failed.'
              : 'Backup finished.'
            : `Backup failed${match.error ? `: ${match.error}` : '.'}`;
          const good = localOk && !nasFailed;
          setAlert({ kind: good ? 'success' : 'error', text: msg });
          toast(msg, good ? 'success' : 'error');
          try {
            setCfg(await api<BackupConfigResponse>('/backup/config'));
          } catch {
            /* history result is already shown */
          }
          return;
        }
        if (attempts >= 40) {
          stopRunPolling();
          setAlert({ kind: 'info', text: 'Backup is still queued. Refresh Recent Backups later.' });
          toast('Backup is still queued', 'info');
          return;
        }
        try {
          setCfg(await api<BackupConfigResponse>('/backup/config'));
        } catch {
          /* keep polling */
        }
      } catch {
        /* transient error: try again on the next tick */
      } finally {
        busy = false;
      }
    };
    runPollRef.current = window.setInterval(() => {
      void check();
    }, 3000);
  }

  async function backupNow() {
    if (running || runPending || saving || testing || !canWrite) return;
    setRunning(true);
    setAlert(null);
    try {
      const queuedAtMs = Date.now();
      const res = await api<{ request_id: string; content: string }>('/backup/run', {
        method: 'POST',
        body: { content: 'database' },
      });
      setAlert({
        kind: 'success',
        text: `Backup queued (${res.request_id.slice(0, 8)}). It starts on the next scheduler tick and will appear in Recent Backups.`,
      });
      toast('Backup queued');
      startRunPolling(queuedAtMs);
    } catch (e) {
      const text = errorText(e);
      setAlert({ kind: 'error', text });
      toast(text, 'error');
    } finally {
      setRunning(false);
    }
  }

  async function doReset() {
    try {
      const next = await api<BackupConfigResponse & { ok: boolean }>('/backup/reset', { method: 'POST' });
      setCfg(next);
      syncConfigDraft(next);
      syncScheduleDraft(next);
      setPassword('');
      setShowPassword(false);
      setScheduleError('');
      setAlert({ kind: 'success', text: 'Configuration reset to defaults.' });
      toast('Configuration reset');
      setConfirmReset(false);
    } catch (e) {
      const text = errorText(e);
      setAlert({ kind: 'error', text });
      toast(text, 'error');
      throw new Error(text);
    }
  }

  function scheduleFromShape(shape: ScheduleShape): ScheduleDraft {
    return {
      dailyEnabled: shape.daily.enabled,
      dailyTime: shape.daily.time,
      weeklyEnabled: shape.weekly.enabled,
      weeklyDay: shape.weekly.day,
      weeklyTime: shape.weekly.time,
      localDays: shape.retention.local_days,
      nasDays: shape.retention.nas_days,
    };
  }

  async function saveSchedule() {
    if (!cfg || !scheduleDirty || scheduleSaving || !canWrite) return;
    setScheduleSaving(true);
    setScheduleError('');
    try {
      const saved = await api<ScheduleShape>('/backup/schedule', {
        method: 'PATCH',
        body: {
          daily: {
            enabled: scheduleDraft.dailyEnabled,
            time: scheduleDraft.dailyTime,
            type: 'database',
          },
          weekly: {
            enabled: scheduleDraft.weeklyEnabled,
            day: scheduleDraft.weeklyDay,
            time: scheduleDraft.weeklyTime,
            type: 'database+code',
          },
          retention: {
            local_days: scheduleDraft.localDays,
            nas_days: scheduleDraft.nasDays,
          },
        },
      });
      try {
        const next = await api<BackupConfigResponse>('/backup/config');
        setCfg(next);
        syncScheduleDraft(next);
      } catch {
        // The schedule is saved; keep it visible even if the preview refresh fails.
        setCfg((prev) =>
          prev ? { ...prev, schedule: saved, retention: saved.retention } : prev,
        );
        setScheduleDraft(scheduleFromShape(saved));
      }
      toast('Schedule saved');
    } catch (e) {
      const text = errorText(e);
      setScheduleError(text);
      toast(text, 'error');
    } finally {
      setScheduleSaving(false);
    }
  }

  function discardSchedule() {
    if (!cfg) return;
    syncScheduleDraft(cfg);
    setScheduleError('');
  }

  async function copyLocalPath() {
    if (!cfg) return;
    const ok = await copyToClipboard(cfg.local.path);
    toast(ok ? 'Local path copied' : 'Could not copy local path', ok ? 'success' : 'error');
  }

  ctrlSRef.current = () => {
    if (tab === 'schedule') {
      if (scheduleDirty && !scheduleSaving && canWrite) void saveSchedule();
    } else if (tab === 'configuration') {
      if (configDirty && !saving && !testing && canWrite) void saveConfig();
    }
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 's') {
        e.preventDefault();
        ctrlSRef.current();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  useEffect(() => {
    if (!hasUnsavedChanges) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    const onClick = (e: MouseEvent) => {
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      const target = e.target instanceof Element ? e.target.closest('a[href]') : null;
      const anchor = target instanceof HTMLAnchorElement ? target : null;
      if (!anchor || anchor.target === '_blank' || anchor.hasAttribute('download')) return;
      const url = new URL(anchor.href, window.location.href);
      if (url.origin !== window.location.origin) return;
      if (url.pathname === window.location.pathname) return;
      e.preventDefault();
      e.stopPropagation();
      setLeavePrompt({ kind: 'link', href: url.pathname + url.search + url.hash });
    };
    setHistoryGuard((delta) => setLeavePrompt({ kind: 'history', delta }));
    window.addEventListener('beforeunload', onBeforeUnload);
    document.addEventListener('click', onClick, true);
    return () => {
      setHistoryGuard(null);
      window.removeEventListener('beforeunload', onBeforeUnload);
      document.removeEventListener('click', onClick, true);
    };
  }, [hasUnsavedChanges]);

  if (loading && !cfg) {
    return (
      <div className="max-w-6xl">
        <PageHeader title="Backup & NAS" subtitle="Local backup, NAS copy, schedule and backup history" />
        <PageLoader />
      </div>
    );
  }

  if (!cfg) {
    return (
      <div className="max-w-6xl">
        <PageHeader title="Backup & NAS" subtitle="Local backup, NAS copy, schedule and backup history" />
        <Card className="p-5">
          <div className="text-sm text-red-600">{loadError || 'Could not load backup configuration.'}</div>
          <div className="mt-3">
            <Button variant="ghost" onClick={() => void loadInitial()} disabled={loading}>
              {loading ? (
                <>
                  <Spinner /> Retrying…
                </>
              ) : (
                'Retry'
              )}
            </Button>
          </div>
        </Card>
      </div>
    );
  }

  const nasBadge: { label: string; color: BadgeColor } = !cfg.nas.enabled
    ? { label: 'DISABLED', color: 'gray' }
    : cfg.nas.connected && cfg.nas.writable
      ? { label: 'CONNECTED', color: 'green' }
      : { label: cfg.nas.connected ? 'NOT WRITABLE' : 'NOT CONNECTED', color: 'red' };
  const nasDotColor = !cfg.nas.enabled
    ? 'bg-gray-300'
    : cfg.nas.connected && cfg.nas.writable
      ? 'bg-green-500'
      : 'bg-red-500';
  const formDisabled = !canWrite || saving;

  const historyFilterActive =
    historyType !== 'all' || historyStatus !== 'all' || historyQuery.trim() !== '';
  const historyPageCount = Math.max(1, Math.ceil(historyTotal / HISTORY_PAGE_SIZE));
  const historyRangeStart =
    historyTotal === 0 ? 0 : (historyPage - 1) * HISTORY_PAGE_SIZE + 1;
  const historyRangeEnd = Math.min(historyTotal, historyPage * HISTORY_PAGE_SIZE);

  return (
    <div className="max-w-6xl">
      <PageHeader title="Backup & NAS" subtitle="Local backup, NAS copy, schedule and backup history" />

      {!canWrite && (
        <div className="mb-4 rounded-lg border border-blue-200 bg-blue-50 px-3 py-2 text-sm text-blue-800">
          Read-only: only System Administrators can change settings or run backups.
        </div>
      )}

      <div role="tablist" aria-label="Backup sections" className="mb-4 flex flex-wrap gap-x-1 border-b border-gray-200">
        {TABS.map((t) => (
          <button
            key={t.key}
            type="button"
            role="tab"
            aria-selected={tab === t.key}
            className={`-mb-px shrink-0 whitespace-nowrap rounded-t-lg border-b-2 px-4 py-2 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-gold/60 ${
              tab === t.key
                ? 'border-gold bg-gold/10 text-gold-dark'
                : 'border-transparent text-gray-500 hover:bg-gray-50 hover:text-gray-700'
            }`}
            onClick={() => selectTab(t.key)}
          >
            {t.label}
            {((t.key === 'schedule' && scheduleDirty) ||
              (t.key === 'configuration' && configDirty)) && (
              <span
                className="ml-1.5 inline-block h-2 w-2 rounded-full bg-amber-500 align-middle"
                title="Unsaved changes"
                aria-label="Unsaved changes"
              />
            )}
          </button>
        ))}
      </div>

      <StatusBar cfg={cfg} testing={testing} />

      {tab === 'configuration' && (
        <>
          <div className="mb-4 grid gap-4 md:grid-cols-2">
            <Card className="p-5">
              <div className="mb-3 flex items-center justify-between gap-2">
                <h2 className="font-semibold text-gray-800">Local Target</h2>
                <Badge color={cfg.local.writable ? 'green' : 'red'}>
                  {cfg.local.writable ? 'WRITABLE' : 'NOT WRITABLE'}
                </Badge>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <code className="min-w-0 flex-1 break-all rounded-lg border border-gray-200 bg-gray-50 px-2.5 py-1.5 font-mono text-xs text-gray-700">
                  {cfg.local.path}
                </code>
                <button
                  type="button"
                  onClick={() => void copyLocalPath()}
                  className="shrink-0 rounded-lg border border-gray-300 bg-white px-2.5 py-1 text-xs font-medium text-gray-700 hover:bg-gray-50"
                >
                  Copy
                </button>
              </div>
              <div className="mt-2 text-xs text-gray-500">
                Fixed path shared by the host backup job and this API.
              </div>
              <UsageBar free={cfg.local.free_bytes} total={cfg.local.total_bytes} />
            </Card>

            <Card className="p-5">
              <div className="mb-3 flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <h2 className="font-semibold text-gray-800">NAS Target</h2>
                  <StatusDot
                    color={nasDotColor}
                    title={nasBadge.label}
                    pulse={testing}
                  />
                </div>
                <Badge color={nasBadge.color}>{nasBadge.label}</Badge>
              </div>
              <div className="break-all font-mono text-xs text-gray-700">
                {cfg.nas.share_path || 'Not configured'}
              </div>
              <div className="mt-1 break-all font-mono text-[11px] text-gray-500">
                Mount point: {cfg.nas.mount_point}
              </div>
              {cfg.nas.checked_at && (
                <div className="mt-2 text-xs text-gray-500">Last checked: {fmtDateTime(cfg.nas.checked_at)}</div>
              )}
              {cfg.nas.enabled && cfg.nas.error && (
                <div className="mt-2 break-words rounded-lg bg-red-50 px-2.5 py-1.5 text-xs text-red-700">
                  {cfg.nas.error}
                </div>
              )}
              <UsageBar free={cfg.nas.connected ? cfg.nas.free_bytes : null} total={cfg.nas.connected ? cfg.nas.total_bytes : null} />
            </Card>
          </div>

          <Card className="p-5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="font-semibold text-gray-800">Configuration</h2>
              {saving ? (
                <Badge color="yellow">Saving…</Badge>
              ) : configDirty ? (
                <Badge color="orange">Unsaved changes</Badge>
              ) : (
                <Badge color="green">Saved</Badge>
              )}
            </div>
            <div className="mt-4 grid gap-4 sm:grid-cols-2">
              <div className="sm:col-span-2">
                <label htmlFor="backup-share-path" className="mb-1 block text-xs text-gray-500">
                  SMB/CIFS share path
                </label>
                <Input
                  id="backup-share-path"
                  placeholder="//NAS-HOST/share or smb://NAS-HOST/share"
                  value={draft.share_path}
                  disabled={formDisabled}
                  onChange={(e) => setDraft({ ...draft, share_path: e.target.value })}
                  describe="Pick a server preset or enter a share path. smb:// paths are saved as UNC (//host/share)."
                />
                {cfg.nas.presets.length > 0 && (
                  <div className="mt-2 flex flex-wrap items-center gap-2">
                    <span className="text-xs text-gray-500">Presets:</span>
                    {cfg.nas.presets.map((p) => (
                      <button
                        key={`${p.label}-${p.path}`}
                        type="button"
                        title={p.path}
                        disabled={formDisabled}
                        onClick={() => setDraft({ ...draft, share_path: p.path })}
                        className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-xs transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
                          draft.share_path === p.path
                            ? 'border-gold bg-gold/10 font-medium text-gold-dark'
                            : 'border-gray-300 bg-white text-gray-600 hover:bg-gray-50'
                        }`}
                      >
                        {p.label}
                      </button>
                    ))}
                  </div>
                )}
              </div>

              <div>
                <label htmlFor="backup-mount-point" className="mb-1 block text-xs text-gray-500">
                  Local mount point
                </label>
                <Input
                  id="backup-mount-point"
                  value={draft.mount_point}
                  disabled={formDisabled}
                  onChange={(e) => setDraft({ ...draft, mount_point: e.target.value })}
                />
              </div>

              <div>
                <label htmlFor="backup-domain" className="mb-1 block text-xs text-gray-500">
                  Domain / Workgroup
                </label>
                <Input
                  id="backup-domain"
                  placeholder="WORKGROUP"
                  value={draft.domain}
                  disabled={formDisabled}
                  onChange={(e) => setDraft({ ...draft, domain: e.target.value })}
                />
              </div>

              <div>
                <label htmlFor="backup-username" className="mb-1 block text-xs text-gray-500">
                  Username
                </label>
                <Input
                  id="backup-username"
                  autoComplete="off"
                  value={draft.username}
                  disabled={formDisabled}
                  onChange={(e) => setDraft({ ...draft, username: e.target.value })}
                />
              </div>

              <div>
                <label htmlFor="backup-password" className="mb-1 block text-xs text-gray-500">
                  Password
                </label>
                <div className="relative">
                  <Input
                    id="backup-password"
                    type={showPassword ? 'text' : 'password'}
                    autoComplete="new-password"
                    placeholder={cfg.nas.hasPassword ? '•••••••• (saved)' : 'Enter NAS password'}
                    value={password}
                    disabled={formDisabled}
                    onChange={(e) => setPassword(e.target.value)}
                    describe="Stored on the server with restricted file permissions; never returned by the API"
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword((v) => !v)}
                    aria-label={showPassword ? 'Hide password' : 'Show password'}
                    title={showPassword ? 'Hide password' : 'Show password'}
                    aria-pressed={showPassword}
                    className="absolute right-1.5 top-[5px] inline-flex h-7 w-7 items-center justify-center rounded-md text-gray-500 hover:bg-gray-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-gold/60"
                  >
                    <NavGlyph name="eye" className={`h-4 w-4 ${showPassword ? 'text-gold-dark' : ''}`} />
                  </button>
                </div>
              </div>
            </div>

            <div className="mt-4 divide-y divide-gray-100 border-t border-gray-100">
              <SwitchRow
                label="Enable NAS backup"
                hint="Upload each successful local backup to the NAS share."
                checked={draft.enabled}
                onChange={(v) => setDraft({ ...draft, enabled: v })}
                disabled={formDisabled}
              />
              <SwitchRow
                label="Keep local copy"
                hint="Keep the local archive after a successful NAS upload."
                checked={draft.keep_local}
                onChange={(v) => setDraft({ ...draft, keep_local: v })}
                disabled={formDisabled}
              />
              <SwitchRow
                label="Verify after upload (checksum)"
                hint="Compare SHA-256 of the local archive and the NAS copy."
                checked={draft.verify_after_upload}
                onChange={(v) => setDraft({ ...draft, verify_after_upload: v })}
                disabled={formDisabled}
              />
            </div>

            {alert && (
              <div className="mt-4">
                <AlertBox alert={alert} />
              </div>
            )}

            <div className="mt-4 flex flex-wrap justify-end gap-2">
              <Button variant="ghost" onClick={() => void testConnection()} disabled={testing || saving || !canWrite}>
                {testing ? (
                  <>
                    <Spinner /> Testing…
                  </>
                ) : (
                  'Test Connection'
                )}
              </Button>
              <Button onClick={() => void saveConfig()} disabled={!configDirty || saving || testing || !canWrite}>
                {saving ? (
                  <>
                    <Spinner /> Saving…
                  </>
                ) : (
                  'Save Configuration'
                )}
              </Button>
              <Button
                variant="ghost"
                onClick={() => void backupNow()}
                disabled={running || runPending || saving || testing || !canWrite}
                title="Runs a database backup now"
              >
                {running ? (
                  <>
                    <Spinner /> Queuing…
                  </>
                ) : runPending ? (
                  <>
                    <Spinner /> Backup queued…
                  </>
                ) : (
                  'Backup Now'
                )}
              </Button>
              <Button variant="danger" onClick={() => setConfirmReset(true)} disabled={saving || testing || running || !canWrite}>
                Reset
              </Button>
            </div>
          </Card>
        </>
      )}

      {tab === 'schedule' && (
        <>
          {scheduleError && (
            <div className="mb-4">
              <AlertBox alert={{ kind: 'error', text: scheduleError }} />
            </div>
          )}

          <div className="space-y-4">
            <Card className="p-5">
              <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="font-semibold text-gray-800">Daily Backup</h2>
                  <Badge color="blue">DATABASE ONLY</Badge>
                </div>
                <span className="text-xs text-gray-500">Asia/Yangon time</span>
              </div>
              <p className="mb-2 text-sm text-gray-500">
                Database dump only. File:{' '}
                <code className="font-mono text-xs text-gray-700">ams-db-daily-YYYYMMDD.tar.gz</code>
              </p>
              <SwitchRow
                label="Enable daily backup"
                checked={scheduleDraft.dailyEnabled}
                onChange={(v) => setScheduleDraft({ ...scheduleDraft, dailyEnabled: v })}
                disabled={!canWrite || scheduleSaving}
              />
              <div className="mt-2 grid gap-4 sm:grid-cols-2">
                <div>
                  <label htmlFor="schedule-daily-time" className="mb-1 block text-xs text-gray-500">
                    Time
                  </label>
                  <Input
                    id="schedule-daily-time"
                    type="time"
                    value={scheduleDraft.dailyTime}
                    disabled={!canWrite || scheduleSaving}
                    onChange={(e) =>
                      setScheduleDraft({ ...scheduleDraft, dailyTime: e.target.value || '02:00' })
                    }
                  />
                </div>
                <div className="rounded-lg border border-gray-200 bg-gray-50/60 p-3">
                  <div className="text-xs text-gray-500">Next run</div>
                  <div className="mt-0.5 text-sm font-medium text-gray-800">
                    {cfg.previews.daily.enabled
                      ? fmtScheduleRun(cfg.previews.daily.next_run)
                      : 'Disabled'}
                  </div>
                  {cfg.previews.daily.enabled && cfg.previews.daily.next_run && (
                    <div className="mt-0.5 text-xs text-gray-500">
                      {cfg.previews.daily.next_run_label} · Asia/Yangon
                    </div>
                  )}
                  <div className="mt-2 text-xs text-gray-500">Cron preview</div>
                  <code className="font-mono text-xs text-gray-700">{cfg.previews.daily.cron}</code>
                  {cfg.previews.daily.next_run && (
                    <div className="mt-1 break-all font-mono text-[11px] text-gray-400">
                      {cfg.previews.daily.next_run}
                    </div>
                  )}
                </div>
              </div>
            </Card>

            <Card className="p-5">
              <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="font-semibold text-gray-800">Weekly Backup</h2>
                  <Badge color="teal">DB + CODE</Badge>
                </div>
                <span className="text-xs text-gray-500">Asia/Yangon time</span>
              </div>
              <p className="mb-2 text-sm text-gray-500">
                Database + code archive. File:{' '}
                <code className="font-mono text-xs text-gray-700">ams-full-weekly-YYYYWW.tar.gz</code>
              </p>
              <div className="mb-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-gray-500">
                <span>
                  Code source: <code className="font-mono text-gray-700">/opt/admin</code>
                </span>
                <span>DB source: auto</span>
              </div>
              <SwitchRow
                label="Enable weekly backup"
                checked={scheduleDraft.weeklyEnabled}
                onChange={(v) => setScheduleDraft({ ...scheduleDraft, weeklyEnabled: v })}
                disabled={!canWrite || scheduleSaving}
              />
              <div className="mt-2 grid gap-4 sm:grid-cols-2">
                <div>
                  <label htmlFor="schedule-weekly-day" className="mb-1 block text-xs text-gray-500">
                    Day
                  </label>
                  <Select
                    id="schedule-weekly-day"
                    value={scheduleDraft.weeklyDay}
                    disabled={!canWrite || scheduleSaving}
                    onChange={(e) => setScheduleDraft({ ...scheduleDraft, weeklyDay: e.target.value })}
                  >
                    {WEEKDAYS.map((day) => (
                      <option key={day} value={day}>
                        {day}
                      </option>
                    ))}
                  </Select>
                </div>
                <div>
                  <label htmlFor="schedule-weekly-time" className="mb-1 block text-xs text-gray-500">
                    Time
                  </label>
                  <Input
                    id="schedule-weekly-time"
                    type="time"
                    value={scheduleDraft.weeklyTime}
                    disabled={!canWrite || scheduleSaving}
                    onChange={(e) =>
                      setScheduleDraft({ ...scheduleDraft, weeklyTime: e.target.value || '03:00' })
                    }
                  />
                </div>
              </div>
              <div className="mt-3 rounded-lg border border-gray-200 bg-gray-50/60 p-3">
                <div className="grid gap-3 sm:grid-cols-2">
                  <div>
                    <div className="text-xs text-gray-500">Next run</div>
                    <div className="mt-0.5 text-sm font-medium text-gray-800">
                      {cfg.previews.weekly.enabled
                        ? fmtScheduleRun(cfg.previews.weekly.next_run)
                        : 'Disabled'}
                    </div>
                    {cfg.previews.weekly.enabled && cfg.previews.weekly.next_run && (
                      <div className="mt-0.5 text-xs text-gray-500">
                        {cfg.previews.weekly.next_run_label} · Asia/Yangon
                      </div>
                    )}
                  </div>
                  <div>
                    <div className="text-xs text-gray-500">Cron preview</div>
                    <code className="font-mono text-xs text-gray-700">{cfg.previews.weekly.cron}</code>
                    {cfg.previews.weekly.next_run && (
                      <div className="mt-1 break-all font-mono text-[11px] text-gray-400">
                        {cfg.previews.weekly.next_run}
                      </div>
                    )}
                  </div>
                </div>
              </div>
              <div className="mt-3">
                <div className="mb-1.5 text-xs font-medium text-gray-500">Excluded from code archive</div>
                <div className="flex flex-wrap gap-1.5">
                  {EXCLUDED_CHIPS.map((item) => (
                    <span
                      key={item}
                      className="inline-block rounded-md bg-gray-100 px-2 py-0.5 font-mono text-[11px] text-gray-600 ring-1 ring-inset ring-gray-200"
                    >
                      {item}
                    </span>
                  ))}
                </div>
              </div>
            </Card>

            <Card className="p-5">
              <h2 className="font-semibold text-gray-800">Retention Policy</h2>
              <div className="mt-3 grid gap-4 sm:grid-cols-2">
                <div>
                  <label htmlFor="retention-local-days" className="mb-1 block text-xs text-gray-500">
                    Local retention (days)
                  </label>
                  <div className="max-w-[10rem]">
                    <NumberField
                      id="retention-local-days"
                      integer
                      min={1}
                      max={3650}
                      value={scheduleDraft.localDays}
                      disabled={!canWrite || scheduleSaving}
                      onChange={(n) => setScheduleDraft({ ...scheduleDraft, localDays: n })}
                    />
                  </div>
                  <p className="mt-1 text-xs text-gray-500">
                    Local archives older than this are deleted after a successful backup. The most recent
                    successful backup is never deleted.
                  </p>
                </div>
                <div>
                  <label htmlFor="retention-nas-days" className="mb-1 block text-xs text-gray-500">
                    NAS retention (days)
                  </label>
                  <div className="max-w-[10rem]">
                    <NumberField
                      id="retention-nas-days"
                      integer
                      min={1}
                      max={3650}
                      value={scheduleDraft.nasDays}
                      disabled={!canWrite || scheduleSaving}
                      onChange={(n) => setScheduleDraft({ ...scheduleDraft, nasDays: n })}
                    />
                  </div>
                  <p className="mt-1 text-xs text-gray-500">
                    NAS copies older than this are deleted after a successful upload. If the NAS is
                    unavailable, NAS retention is skipped.
                  </p>
                </div>
              </div>
              <p className="mt-3 text-xs text-gray-500">
                Retention deletes only backup archives that match the backup filename patterns.{' '}
                RESTORE_GUIDE.md and other non-backup files are excluded and never deleted.
              </p>
              <p className="mt-2 text-xs text-gray-400">
                Next-run and cron previews are computed by the server in Asia/Yangon and update after save.
              </p>
            </Card>
          </div>

          {scheduleDirty && (
            <div className="sticky bottom-0 z-20 mt-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-gray-200 bg-white/95 px-4 py-3 shadow-lg backdrop-blur">
              <span className="inline-flex items-center gap-2 text-sm text-gray-600">
                <span className="inline-block h-2 w-2 rounded-full bg-amber-500" aria-hidden="true" />
                Unsaved schedule changes
              </span>
              <div className="flex gap-2">
                <Button variant="ghost" onClick={discardSchedule} disabled={scheduleSaving}>
                  Discard
                </Button>
                <Button onClick={() => void saveSchedule()} disabled={scheduleSaving || !canWrite}>
                  {scheduleSaving ? (
                    <>
                      <Spinner /> Saving…
                    </>
                  ) : (
                    'Save'
                  )}
                </Button>
              </div>
            </div>
          )}
        </>
      )}

      {tab === 'history' && (
        <>
          <div className="mb-3 flex flex-wrap items-end justify-between gap-3">
            <div>
              <h2 className="font-semibold text-gray-800">Recent Backups</h2>
              <p className="text-sm text-gray-500">
                All backup runs (local + NAS)
              </p>
            </div>
            <Button variant="ghost" onClick={() => void loadHistory(true)} disabled={historyLoading}>
              {historyLoading ? (
                <>
                  <Spinner /> Loading…
                </>
              ) : (
                <>
                  <NavGlyph name="refresh" className="h-4 w-4" /> Refresh
                </>
              )}
            </Button>
          </div>

          {historyError && (
            <div className="mb-3">
              <AlertBox alert={{ kind: 'error', text: historyError }} />
            </div>
          )}

          <div className="mb-3 grid gap-2 rounded-xl border border-gray-200/80 bg-white p-3 shadow-card sm:grid-cols-[minmax(0,1fr)_150px_150px_auto]">
            <Input
              id="history-filter-query"
              placeholder="Search filename, type, status, error, hash…"
              aria-label="Search backup runs"
              value={historyQuery}
              onChange={(e) => {
                setHistoryQuery(e.target.value);
                setHistoryPage(1);
                setExpandedHistoryKey(null);
              }}
            />
            <Select
              id="history-filter-type"
              aria-label="Filter by backup type"
              value={historyType}
              onChange={(e) => {
                setHistoryType(e.target.value as typeof historyType);
                setHistoryPage(1);
                setExpandedHistoryKey(null);
              }}
            >
              <option value="all">All types</option>
              <option value="daily">Daily</option>
              <option value="weekly">Weekly</option>
              <option value="manual">Manual</option>
            </Select>
            <Select
              id="history-filter-status"
              aria-label="Filter by status"
              value={historyStatus}
              onChange={(e) => {
                setHistoryStatus(e.target.value as typeof historyStatus);
                setHistoryPage(1);
                setExpandedHistoryKey(null);
              }}
            >
              <option value="all">All statuses</option>
              <option value="success">Success</option>
              <option value="partial">Partial</option>
              <option value="failed">Failed</option>
            </Select>
            <Button
              variant="ghost"
              onClick={() => {
                setHistoryType('all');
                setHistoryStatus('all');
                setHistoryQuery('');
                setHistoryPage(1);
                setExpandedHistoryKey(null);
              }}
              disabled={!historyFilterActive}
            >
              Clear filters
            </Button>
          </div>

          <Table
            head={['Time', 'Type', 'Content', 'Local', 'NAS Share', 'Size', 'Deleted old', 'Status', 'Details']}
            minWidth={1040}
          >
            {historyLoading ? (
              Array.from({ length: 5 }).map((_, i) => (
                <tr key={`skeleton-${i}`} className="animate-pulse">
                  <td className="px-4 py-3 first:pl-5">
                    <div className="h-3.5 w-24 rounded bg-gray-200" />
                  </td>
                  <td className="px-4 py-3">
                    <div className="h-5 w-14 rounded-full bg-gray-200" />
                  </td>
                  <td className="px-4 py-3">
                    <div className="h-5 w-16 rounded-full bg-gray-200" />
                  </td>
                  <td className="px-4 py-3">
                    <div className="h-5 w-16 rounded-full bg-gray-200" />
                  </td>
                  <td className="px-4 py-3">
                    <div className="h-5 w-16 rounded-full bg-gray-200" />
                  </td>
                  <td className="px-4 py-3">
                    <div className="h-3.5 w-16 rounded bg-gray-200" />
                  </td>
                  <td className="px-4 py-3">
                    <div className="h-3.5 w-24 rounded bg-gray-200" />
                  </td>
                  <td className="px-4 py-3">
                    <div className="mx-auto h-5 w-16 rounded-full bg-gray-200" />
                  </td>
                  <td className="px-4 py-3">
                    <div className="mx-auto h-6 w-16 rounded bg-gray-200" />
                  </td>
                </tr>
              ))
            ) : history.length === 0 ? (
              <tr>
                <td colSpan={9}>
                  <Empty
                    label={
                      historyFilterActive
                        ? 'No backup runs match these filters.'
                        : 'No backup runs yet.'
                    }
                  />
                </td>
              </tr>
            ) : (
              history.map((row) => {
                const key = row.id ?? `${row.started_at}-${row.type}`;
                const type = typeBadge(row.type);
                const content = contentBadge(row.content);
                const local = statusBadge(row.local_status);
                const nas = statusBadge(row.nas_status);
                const overall = overallStatus(row);
                const hasSplit =
                  typeof row.deleted_old_local === 'number' && typeof row.deleted_old_nas === 'number';
                const deletedText = hasSplit
                  ? `${row.deleted_old_local} local · ${row.deleted_old_nas} NAS`
                  : `${row.deleted_old_files ?? 0} total`;
                const hasFile =
                  row.local_status === 'success' ||
                  row.nas_status === 'success' ||
                  (typeof row.size_bytes === 'number' && row.size_bytes > 0);
                const expanded = expandedHistoryKey === key;
                return (
                  <Fragment key={key}>
                    <tr
                      className={row.nas_status === 'failed' ? 'bg-red-50/40' : undefined}
                    >
                      <td className="whitespace-nowrap px-4 py-3 text-gray-600 first:pl-5">
                        {fmtDateTime(row.started_at)}
                      </td>
                      <td className="px-4 py-3">
                        <Badge color={type.color}>{type.label}</Badge>
                      </td>
                      <td className="px-4 py-3">
                        <Badge color={content.color}>{content.label}</Badge>
                      </td>
                      <td className="px-4 py-3">
                        <Badge color={local.color}>{local.label}</Badge>
                      </td>
                      <td className="px-4 py-3">
                        <Badge color={nas.color}>{nas.label}</Badge>
                      </td>
                      <td className="whitespace-nowrap px-4 py-3 tabular-nums text-gray-700">
                        {hasFile ? fmtBytes(row.size_bytes) : '—'}
                      </td>
                      <td className="whitespace-nowrap px-4 py-3 text-gray-600">{deletedText}</td>
                      <td className="px-4 py-3 text-center">
                        <Badge color={overall.color}>{overall.label}</Badge>
                        {row.error && row.nas_status === 'failed' && (
                          <div
                            className="mx-auto mt-1 max-w-[180px] truncate text-[11px] text-red-600"
                            title={row.error}
                          >
                            {row.error}
                          </div>
                        )}
                      </td>
                      <td className="px-4 py-3 text-center">
                        <button
                          type="button"
                          onClick={() =>
                            setExpandedHistoryKey((prev) => (prev === key ? null : key))
                          }
                          aria-expanded={expanded}
                          className="rounded-md border border-gray-300 bg-white px-2.5 py-1 text-xs font-medium text-gray-700 hover:bg-gray-50"
                        >
                          {expanded ? 'Hide' : 'Details'}
                        </button>
                      </td>
                    </tr>
                    {expanded && (
                      <tr className="bg-gray-50/80">
                        <td colSpan={9} className="px-4 pb-4 pt-0 first:pl-5">
                          <div className="grid gap-x-6 gap-y-3 rounded-lg border border-gray-200 bg-white p-3 text-xs sm:grid-cols-2">
                            <div>
                              <div className="text-[11px] uppercase tracking-wide text-gray-400">Run ID</div>
                              <div className="mt-0.5 break-all font-mono text-gray-700">{row.id || '—'}</div>
                            </div>
                            <div>
                              <div className="flex items-center justify-between gap-2">
                                <div className="text-[11px] uppercase tracking-wide text-gray-400">Filename</div>
                                {row.filename && <CopyValueButton value={row.filename} label="Filename" />}
                              </div>
                              <div className="mt-0.5 break-all font-mono text-gray-700">
                                {row.filename || '—'}
                              </div>
                            </div>
                            <div>
                              <div className="text-[11px] uppercase tracking-wide text-gray-400">Finished</div>
                              <div className="mt-0.5 text-gray-700">{fmtDateTime(row.finished_at)}</div>
                            </div>
                            <div className="sm:col-span-2">
                              <div className="flex items-center justify-between gap-2">
                                <div className="text-[11px] uppercase tracking-wide text-gray-400">Archive SHA-256</div>
                                {row.archive_sha256 && (
                                  <CopyValueButton value={row.archive_sha256} label="SHA-256" />
                                )}
                              </div>
                              <div className="mt-0.5 break-all font-mono text-gray-700">
                                {row.archive_sha256 || '—'}
                              </div>
                            </div>
                            {row.error && (
                              <div className="sm:col-span-2">
                                <div className="flex items-center justify-between gap-2">
                                  <div className="text-[11px] uppercase tracking-wide text-gray-400">Error</div>
                                  <CopyValueButton value={row.error} label="Error" />
                                </div>
                                <div className="mt-1 break-words rounded-md bg-red-50 px-2.5 py-1.5 text-red-700">
                                  {row.error}
                                </div>
                              </div>
                            )}
                          </div>
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })
            )}
          </Table>

          {historyTotal > 0 && (
            <div className="mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-gray-100 pt-3">
              <p className="text-sm text-gray-500" role="status">
                Showing {historyRangeStart}–{historyRangeEnd} of {historyTotal}
              </p>
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  variant="ghost"
                  disabled={historyPage <= 1 || historyLoading}
                  onClick={() => {
                    setExpandedHistoryKey(null);
                    setHistoryPage((p) => Math.max(1, p - 1));
                  }}
                >
                  Previous
                </Button>
                <span className="text-sm text-gray-600">
                  Page {historyPage} of {historyPageCount}
                </span>
                <Button
                  variant="ghost"
                  disabled={historyPage >= historyPageCount || historyLoading}
                  onClick={() => {
                    setExpandedHistoryKey(null);
                    setHistoryPage((p) => p + 1);
                  }}
                >
                  Next
                </Button>
              </div>
            </div>
          )}
        </>
      )}

      {leavePrompt && (
        <ConfirmDialog
          title={leavePrompt.kind === 'tab' ? 'Discard unsaved changes?' : 'Leave Backup & NAS?'}
          description={
            leavePrompt.kind === 'tab'
              ? `You have unsaved ${
                  tab === 'configuration' ? 'Configuration' : 'Schedule'
                } changes. Switching tabs will discard them.`
              : leavePrompt.kind === 'history'
                ? 'You have unsaved changes. Going back or forward will discard them.'
                : 'You have unsaved changes. Leaving this page will discard them.'
          }
          confirmLabel="Discard & leave"
          cancelLabel="Stay"
          variant="danger"
          onClose={() => setLeavePrompt(null)}
          onConfirm={() => {
            const prompt = leavePrompt;
            setLeavePrompt(null);
            if (prompt.kind === 'tab') {
              discardCurrentDraft();
              setTab(prompt.nextTab);
            } else if (prompt.kind === 'link') {
              navigate(prompt.href);
            } else {
              discardCurrentDraft();
              leaveWithHistory(prompt.delta);
            }
          }}
        />
      )}

      {confirmReset && (
        <ConfirmDialog
          title="Reset backup configuration?"
          description="This restores the default schedule, retention and switches, clears the saved NAS username and password, and leaves NAS presets unchanged. This cannot be undone."
          confirmLabel="Reset"
          variant="danger"
          onClose={() => setConfirmReset(false)}
          onConfirm={async () => {
            await doReset();
          }}
        />
      )}
    </div>
  );
}
