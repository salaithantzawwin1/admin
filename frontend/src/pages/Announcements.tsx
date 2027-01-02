import { useCallback, useEffect, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import { ApiError, api, fetchAll, getToken, hasPermission } from '../api';
import { Badge, Button, Card, Empty, Input, PageHeader, Select } from '../components/ui';
import { EmployeePicker } from '../components/EmployeePicker';
import { RichTextEditor } from '../components/RichTextEditor';
import { Modal, useFocusTrap, useScrollLock } from '../components/Modal';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { AnnouncementCalendar } from '../components/AnnouncementCalendar';
import { toast } from '../components/Toast';
import { fmtDate as fmtDateYgn, fmtDateTime as fmtDateTimeYgn, fmtDateTimeInput } from '../util/yangonTime';
import { useLiveReload } from '../hooks/useLiveReload';
import type { ThreadsResponse } from './Messages';
import { NavGlyph } from '../components/NavIcons';
import { TicketImg, TicketLink } from '../components/TicketMedia';
import { PdfPreview } from '../components/PdfPreview';
import { ZoomableImage } from '../components/ZoomableImage';
import { useLatestRequest } from '../util/latestRequest';
import { TicketedBody } from '../components/TicketedBody';

const CATEGORIES = ['GENERAL', 'OFFICE', 'FACILITY', 'TRANSPORT', 'MEETING_ROOM', 'MAINTENANCE', 'SAFETY', 'HOLIDAY', 'IT', 'EMERGENCY', 'OTHER'];
const PRIORITIES = ['NORMAL', 'IMPORTANT', 'URGENT', 'EMERGENCY'];

/** Audience kinds that can be combined in one notice (a department + 3 people). */
type Kind = 'DEPARTMENT' | 'BRANCH' | 'ROLE' | 'EMPLOYEE';
const KINDS: { key: Kind; label: string }[] = [
  { key: 'DEPARTMENT', label: 'Departments' },
  { key: 'BRANCH', label: 'Branches' },
  { key: 'ROLE', label: 'Roles' },
  { key: 'EMPLOYEE', label: 'Employees' },
];
const ROLES = ['ADMINISTRATION', 'MANAGEMENT', 'DEPARTMENT_HEAD', 'EMPLOYEE', 'MAINTENANCE_COORDINATOR', 'SYSTEM_ADMIN'];

interface Picks { ALL: boolean; DEPARTMENT: string[]; BRANCH: string[]; ROLE: string[]; EMPLOYEE: string[] }
const emptyPicks = (): Picks => ({ ALL: false, DEPARTMENT: [], BRANCH: [], ROLE: [], EMPLOYEE: [] });
const countPicks = (p: Picks) =>
  (p.ALL ? 1 : 0) + p.DEPARTMENT.length + p.BRANCH.length + p.ROLE.length + p.EMPLOYEE.length;


/** A picked file's type — browsers sometimes hand it over empty, and the PDF
 * viewer will not open a blob it cannot identify. */
function fileMime(f: File): string {
  if (f.type) return f.type;
  const ext = (f.name.toLowerCase().split('.').pop() ?? '').trim();
  if (ext === 'pdf') return 'application/pdf';
  if (ext === 'png') return 'image/png';
  if (ext === 'jpg' || ext === 'jpeg') return 'image/jpeg';
  if (ext === 'webp') return 'image/webp';
  if (ext === 'gif') return 'image/gif';
  return 'application/octet-stream';
}

/** The one thing still missing before this notice can be created (empty = ready). */
function missingRequirement(title: string, body: string, editing: boolean, picks: Picks): string {
  if (!title.trim()) return 'Add a title first';
  if (!body.trim()) return 'Add a message first';
  if (!editing && countPicks(picks) === 0) return 'Pick at least one recipient on the Audience tab';
  return '';
}
/** Picks → the target array the API takes (one row per tick). */
const picksToTargets = (p: Picks): { targetType: string; targetId?: string }[] => [
  ...(p.ALL ? [{ targetType: 'ALL' }] : []),
  ...p.DEPARTMENT.map((id) => ({ targetType: 'DEPARTMENT', targetId: id })),
  ...p.BRANCH.map((id) => ({ targetType: 'BRANCH', targetId: id })),
  ...p.ROLE.map((r) => ({ targetType: 'ROLE', targetId: r })),
  ...p.EMPLOYEE.map((id) => ({ targetType: 'EMPLOYEE', targetId: id })),
];

const PRIORITY_STYLE: Record<string, string> = {
  NORMAL: 'bg-gray-100 text-gray-600',
  IMPORTANT: 'bg-blue-100 text-blue-700',
  URGENT: 'bg-orange-100 text-orange-700',
  EMERGENCY: 'bg-red-100 text-red-700',
};

const STATUS_STYLE: Record<string, string> = {
  DRAFT: 'bg-gray-100 text-gray-500',
  SCHEDULED: 'bg-blue-50 text-blue-600',
  PUBLISHED: 'bg-emerald-50 text-emerald-600',
  EXPIRED: 'bg-red-50 text-red-500',
};

interface Target { targetType: string; targetId: string | null; targetLabel: string; memberCount?: number | null }
interface Announcement {
  id: string; code: string; title: string; content: string;
  category: string; priority: string; status: string;
  publishAt: string | null; endAt: string | null; requiresAck: boolean;
  pinnedAt?: string | null;
  createdBy?: string; targets?: Target[];
  read?: boolean; acked?: string | null;
  readCount?: number;
  /** admin list enrichment */
  audienceCount?: number;
  /** how many of the audience explicitly acknowledged (requiresAck notices — Normal opted in, or IMPORTANT/URGENT/EMERGENCY) */
  ackCount?: number;
  targetsWithCounts?: Target[];
  /** photo thumbnails included in /mine responses (first 4) */
  photos?: Attachment[];
  createdAt: string;
}
interface Attachment { id: string; filename: string; size: number; mimeType: string }
interface DeptReadRow { departmentId: string | null; name: string; target: number; read: number; acked: number }
interface ReadPerson { userId: string; name: string; username: string; department: string | null; readAt: string | null; ackAt: string | null }
interface ReadStats {
  target: number; read: number; unread: number; acked: number; requiresAck: boolean;
  departments?: DeptReadRow[];
  /** every target with their own read/ack time — the chase list (F3) */
  people?: ReadPerson[];
}

/** Same sentences the API uses — the client shows them under the date field. */
const SEND_RULE = 'End date must be after the send date';
const LIVE_RULE = 'A live notice cannot expire in the past — unpublish it instead';

/** The server refuses anything larger; checking here keeps it visible. */
const MAX_FILE_BYTES = 5 * 1024 * 1024;
const MAX_FILES = 10; // per announcement (server enforces the same limit)

const fmtSize = (n: number) => (n > 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

const isImage = (mime: string) => mime.startsWith('image/');

/** Enum → human label (raw codes like EMERGENCY read harsh and shouty). */
const FRIENDLY: Record<string, string> = {
  GENERAL: 'General', OFFICE: 'Office', FACILITY: 'Facility', TRANSPORT: 'Transport',
  MEETING_ROOM: 'Meeting room', MAINTENANCE: 'Maintenance', SAFETY: 'Safety',
  HOLIDAY: 'Holiday', IT: 'IT', EMERGENCY: 'Emergency', OTHER: 'Other',
  NORMAL: 'Normal', IMPORTANT: 'Important', URGENT: 'Urgent',
  PUBLISHED: 'Published', DRAFT: 'Draft', SCHEDULED: 'Scheduled', EXPIRED: 'Expired',
  ALL: 'Everyone', DEPARTMENT: 'Department', BRANCH: 'Branch', ROLE: 'Role', EMPLOYEE: 'Employee',
};
const nice = (s: string) => FRIENDLY[s] ?? s;

/** Read-stats timestamp — matches the mock format (30 Dec 2026, 17:35:28 Yangon). */
const fmtStatsTime = (iso: string) => {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Yangon', day: 'numeric', month: 'short', year: 'numeric',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  }).format(d);
};

/** "2h ago" relative time (full date on hover via title). */
const relTime = (s: string | null) => {
  if (!s) return '';
  const min = Math.round((Date.now() - new Date(s).getTime()) / 60000);
  if (min < 1) return 'just now';
  if (min < 60) return `${min}m ago`;
  const h = Math.round(min / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.round(h / 24);
  if (d < 7) return `${d}d ago`;
  return fmtDateYgn(s).split(' ').slice(0, 2).join(' '); // "2 Oct" — Yangon-anchored via util/yangonTime
};

/** Priority card accent — emergencies must be unmissable when scanning. */
const PRIORITY_ACCENT: Record<string, string> = {
  EMERGENCY: 'border-l-4 border-l-red-500 bg-red-50/40',
  URGENT: 'border-l-4 border-l-orange-400 bg-orange-50/40',
  IMPORTANT: 'border-l-4 border-l-amber-300',
  NORMAL: '',
};

/** Strip tags for one-line previews (content itself is sanitized server-side). */
const plain = (html: string) =>
  (html || '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();

const splitFiles = (files: Attachment[]) => ({
  photos: files.filter((f) => isImage(f.mimeType)),
  docs: files.filter((f) => !isImage(f.mimeType)),
});

/** Full-screen photo viewer — arrows, keyboard, counter, download link. */
function Lightbox({ photos, index, onClose, onIndex }: { photos: Attachment[]; index: number; onClose: () => void; onIndex: (i: number) => void }) {
  const f = photos[index];
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
      if (e.key === 'ArrowRight' && index < photos.length - 1) onIndex(index + 1);
      if (e.key === 'ArrowLeft' && index > 0) onIndex(index - 1);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [index, photos.length, onClose, onIndex]);
  if (!f) return null;
  // <img>/<a> cannot send the auth header — TicketImg/TicketLink mint a
  // short-lived single-use ticket instead, and renew it while the modal is open
  const imagePath = `/api/attachments/${f.id}/download`;
  return (
    <div className="fixed inset-0 z-[60] bg-black/90 flex flex-col" onClick={onClose}>
      <div className="flex items-center justify-between px-4 py-3 text-white/90 text-sm" onClick={(e) => e.stopPropagation()}>
        <span className="font-mono text-xs truncate">{f.filename}</span>
        <div className="flex items-center gap-3">
          <span>{index + 1} / {photos.length}</span>
          <TicketLink path={imagePath} download className="hover:text-white" title="Download"><NavGlyph name="download" className="mr-1 inline-block h-4 w-4 align-[-2px]" /></TicketLink>
          <button onClick={onClose} className="hover:text-white text-lg leading-none" title="Close (Esc)">×</button>
        </div>
      </div>
      <div className="flex-1 flex items-center justify-center min-h-0 relative px-14">
        {index > 0 && (
          <button
            className="absolute left-2 top-1/2 z-20 -translate-y-1/2 w-10 h-10 rounded-full bg-white/10 hover:bg-white/25 text-white text-xl transition-colors"
            onClick={(e) => { e.stopPropagation(); onIndex(index - 1); }}
            title="Previous (←)"
          >‹</button>
        )}
        <ZoomableImage
          ticketPath={imagePath}
          alt={f.filename}
          resetKey={f.id}
          className="h-full w-full"
          imgClassName="rounded shadow-2xl"
        />
        {index < photos.length - 1 && (
          <button
            className="absolute right-2 top-1/2 z-20 -translate-y-1/2 w-10 h-10 rounded-full bg-white/10 hover:bg-white/25 text-white text-xl transition-colors"
            onClick={(e) => { e.stopPropagation(); onIndex(index + 1); }}
            title="Next (→)"
          >›</button>
        )}
      </div>
      <div className="h-16 shrink-0 flex items-center justify-center gap-2" onClick={(e) => e.stopPropagation()}>
        {photos.map((p, i) => (
          <TicketImg
            key={p.id}
            path={`/api/attachments/${p.id}/download`}
            alt=""
            onClick={() => onIndex(i)}
            className={`h-10 w-14 object-cover rounded cursor-pointer transition-all ${i === index ? 'ring-2 ring-white opacity-100' : 'opacity-50 hover:opacity-80'}`}
          />
        ))}
      </div>
    </div>
  );
}

const isPdf = (mime: string) => mime === 'application/pdf';

/**
 * Full-screen PDF viewer for a stored attachment.
 * A fetch CAN send the session header, so the bytes come straight from the
 * download endpoint and PdfPreview draws them — no media ticket needed here.
 * The download button still goes through TicketLink (fresh ticket per click).
 */
function PdfFilePreview({ file, onClose }: { file: Attachment; onClose: () => void }) {
  const dialogRef = useFocusTrap<HTMLDivElement>(true);
  useScrollLock(true);
  const [localFile, setLocalFile] = useState<File | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch(`/api/attachments/${file.id}/download`, {
          headers: { Authorization: `Bearer ${getToken()}` },
        });
        if (!res.ok) throw new Error(`server answered ${res.status}`);
        const blob = await res.blob();
        if (!cancelled) setLocalFile(new File([blob], file.filename, { type: 'application/pdf' }));
      } catch (e) {
        if (!cancelled) setError(e instanceof Error ? e.message : 'could not load the file');
      }
    })();
    return () => { cancelled = true; };
  }, [file.id, file.filename]);
  return (
    <div ref={dialogRef} role="dialog" aria-modal="true" aria-label={`PDF preview: ${file.filename}`} tabIndex={-1} className="fixed inset-0 z-[70] bg-black/90 flex flex-col outline-none" onClick={onClose}>
      <div className="flex items-center justify-between gap-3 px-3 py-2.5 text-sm text-white/90 sm:px-4 sm:py-3" onClick={(e) => e.stopPropagation()}>
        <span className="font-mono text-xs truncate">{file.filename} <span className="text-white/50">({fmtSize(file.size)})</span></span>
        <div className="flex items-center gap-3 shrink-0">
          <TicketLink
            path={`/api/attachments/${file.id}/download`}
            download
            className="inline-flex min-h-11 items-center gap-1 rounded-md bg-white/10 px-3 py-2 text-xs font-medium hover:bg-white/25"
            title="Download this PDF"
          >
            <NavGlyph name="download" className="h-4 w-4" /> <span className="hidden xs:inline sm:inline">Download</span>
          </TicketLink>
          <button onClick={onClose} className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-md text-xl leading-none hover:bg-white/10 hover:text-white" title="Close preview (Esc)" aria-label="Close PDF preview">×</button>
        </div>
      </div>
      <div className="flex-1 min-h-0 overflow-y-auto px-2 pb-3 sm:px-4 sm:pb-4" onClick={(e) => e.stopPropagation()}>
        <div className="mx-auto w-full max-w-3xl">
          {error && <p className="py-10 text-center text-sm text-red-300">Could not open this PDF — {error}. Use Download to save the file.</p>}
          {!error && !localFile && <p className="py-10 text-center text-sm text-white/70">Opening {file.filename}…</p>}
          {localFile && <PdfPreview file={localFile} name={file.filename} className="max-h-none overflow-visible border-0 bg-transparent p-0 sm:max-h-[70vh] sm:overflow-y-auto sm:rounded-lg sm:border sm:border-gray-200 sm:bg-gray-50 sm:p-2" />}
        </div>
      </div>
    </div>
  );
}

/** Photos first (grid), then text, then document links — Plan §18 attachments. */
function AttachmentSections({ files, className = '' }: { files: Attachment[]; className?: string }) {
  const { photos, docs } = splitFiles(files);
  const [lightbox, setLightbox] = useState<number | null>(null);
  const [pdfPreview, setPdfPreview] = useState<Attachment | null>(null);
  if (files.length === 0) return null;
  return (
    <div className={className}>
      {photos.length > 0 && (
        <div className="ann-gallery mt-3">
          {photos.map((f, i) => (
            <TicketImg
              key={f.id}
              path={`/api/attachments/${f.id}/download`}
              alt={f.filename}
              onClick={() => setLightbox(i)}
            />
          ))}
        </div>
      )}
      {docs.length > 0 && (
        <div className="mt-3 border-t border-gray-100 pt-3">
          <div className="text-xs font-medium text-gray-500 uppercase tracking-wide mb-2">Attachments</div>
          <div className="space-y-1">
            {docs.map((f) => isPdf(f.mimeType) ? (
              <div key={f.id} className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setPdfPreview(f)}
                  className="flex flex-1 min-w-0 items-center gap-2 text-left text-sm text-blue-600 hover:underline"
                  title={`Preview ${f.filename}`}
                >
                  <NavGlyph name="folder" className="mr-1 inline-block h-4 w-4 shrink-0 align-[-2px]" />
                  <span className="truncate">{f.filename}</span>
                  <span className="text-xs text-gray-400 shrink-0">({fmtSize(f.size)})</span>
                  <span className="text-[11px] text-gray-400 shrink-0">Preview</span>
                </button>
                <TicketLink
                  path={`/api/attachments/${f.id}/download`}
                  download
                  className="shrink-0 rounded-md border border-gray-200 px-2 py-1 text-xs text-gray-600 hover:bg-gray-50"
                  title={`Download ${f.filename}`}
                >
                  <NavGlyph name="download" className="mr-1 inline-block h-3.5 w-3.5 align-[-2px]" />Download
                </TicketLink>
              </div>
            ) : (
              <TicketLink
                key={f.id}
                path={`/api/attachments/${f.id}/download`}
                className="flex items-center gap-2 text-sm text-blue-600 hover:underline"
              >
                                  <NavGlyph name="folder" className="mr-1 inline-block h-4 w-4 align-[-2px]" /> {f.filename} <span className="text-xs text-gray-400">({fmtSize(f.size)})</span>
                </TicketLink>
            ))}
          </div>
        </div>
      )}
      {lightbox != null && <Lightbox photos={photos} index={lightbox} onIndex={setLightbox} onClose={() => setLightbox(null)} />}
      {pdfPreview && <PdfFilePreview file={pdfPreview} onClose={() => setPdfPreview(null)} />}
    </div>
  );
}

/** Copy the announcement's deep link (?ann=<id> reopens it) to the clipboard. */
function ShareButton({ id, code }: { id: string; code: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    const url = `${location.origin}/announcements?ann=${id}`;
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // clipboard API can be blocked (http LAN) — fall back to the old way
      const ta = document.createElement('textarea');
      ta.value = url;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    }
  };
  return (
    <button
      onClick={copy}
      className={`text-xs px-2 py-1 rounded-md border transition-colors ${copied ? 'bg-green-50 border-green-300 text-green-700' : 'border-gray-200 text-gray-500 hover:bg-gray-50 hover:text-gray-700'}`}
      title={`Copy a link to ${code}`}
    >
      {copied ? (<><NavGlyph name="check" className="mr-1 inline-block h-4 w-4 align-[-2px]" />Link copied</>) : (<><NavGlyph name="link" className="mr-1 inline-block h-4 w-4 align-[-2px]" />Share</>)}
    </button>
  );
}

/** Open an announcement straight from a shared ?ann=<id> link (once items arrive). */
function useDeepLink(items: Announcement[], open: (a: Announcement) => void, fetchPath: (id: string) => string = (id) => `/announcements/${id}`) {
  const done = useRef('');
  useEffect(() => {
    const id = new URLSearchParams(location.search).get('ann');
    if (!id || done.current === id) return;
    // In the loaded page? Open it straight away (no extra request).
    const local = items.find((x) => x.id === id);
    if (local) {
      done.current = id;
      open(local);
      const url = new URL(location.href);
      url.searchParams.delete('ann');
      history.replaceState(null, '', url.pathname + url.search);
      return;
    }
    // Not on this page (the list is paged/filtered) — or the list has not
    // loaded yet. The admin endpoint GET /announcements/:id returns any
    // notice, so fetch it directly. Mark done first so a slow list refresh
    // cannot fire the same link twice.
    done.current = id;
    void api<Announcement>(fetchPath(id))
      .then((a) => open(a))
      .catch(() => undefined)
      .finally(() => {
        // drop the consumed ?ann= but keep the rest of the query (?tab=) intact
        const url = new URL(location.href);
        if (new URLSearchParams(location.search).get('ann') === id) {
          url.searchParams.delete('ann');
          history.replaceState(null, '', url.pathname + url.search);
        }
      });
  }, [items, open]);
}

const fmtDate = (s: string | null) => fmtDateTimeYgn(s);

/** Mock-style short date for the list meta row — "8 Dec 2026". */
const fmtShortDate = (s: string | null) => (s ? fmtDateYgn(s).split(' ').slice(0, 2).join(' ') + ' ' + new Date(s).toLocaleDateString('en-GB', { timeZone: 'Asia/Yangon', year: 'numeric' }) : '');

/** Miniature photo strip for list cards — inline, lazy, click-through to the detail view. */
function PhotoStrip({ photos, onOpen, dim }: { photos: Attachment[]; onOpen: () => void; dim?: boolean }) {
  if (photos.length === 0) return null;
  return (
    <div className="mt-2 flex items-center gap-2">
      <div className="flex gap-1">
        {photos.slice(0, 4).map((f) => (
          <TicketImg
            key={f.id}
            path={`/api/attachments/${f.id}/download`}
            alt={f.filename}
            loading="lazy"
            className={`w-14 h-14 object-cover rounded-lg border border-gray-200 cursor-pointer transition-opacity ${dim ? 'opacity-60' : 'hover:opacity-80'}`}
            onClick={onOpen}
          />
        ))}
      </div>
      {photos.length > 4 && <span className="text-xs text-gray-400">+{photos.length - 4} more</span>}
    </div>
  );
}

/** ============ Employee view ============ */
type EmpTab = 'ALL' | 'UNREAD' | 'ACK';

type FormTab = 'content' | 'audience' | 'delivery';

/** One step of the compose dialog. A red dot marks a still-missing requirement. */
function FormTabButton({
  id,
  controls,
  label,
  active,
  warn,
  onClick,
}: {
  id: string;
  controls: string;
  label: string;
  active: boolean;
  warn?: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      role="tab"
      id={id}
      aria-selected={active}
      aria-controls={controls}
      onClick={onClick}
      className={`flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-medium transition-colors ${
        active ? 'bg-gray-900 text-white' : 'bg-gray-100 text-gray-600 hover:bg-gray-200'
      }`}
    >
      {label}
      {warn && <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-red-500" title={warn} aria-label={warn} />}
    </button>
  );
}

function EmployeeAnnouncements({ items, reload }: { items: Announcement[]; reload: () => void }) {
  const filesLatest = useLatestRequest();
  const [open, setOpen] = useState<Announcement | null>(null);
  const [files, setFiles] = useState<Attachment[]>([]);
  const [tab, setTab] = useState<EmpTab>('ALL');

  useDeepLink(items, (a) => { void openDetail(a); }, (id) => `/announcements/mine/${id}`);

  const needsAck = items.filter((a) => a.requiresAck && !a.acked);
  const unread = items.filter((a) => !a.read);
  const shown = tab === 'UNREAD' ? unread : tab === 'ACK' ? needsAck : items;

  const openDetail = async (a: Announcement) => {
    setOpen(a);
    setFiles([]);
    if (!a.read) {
      try { await api(`/announcements/${a.id}/read`, { method: 'POST' }); } catch { /* best-effort */ }
      reload();
    }
    const still = filesLatest.begin();
    try {
      const rows = await api<Attachment[]>(`/attachments/announcement/${a.id}`);
      if (still()) setFiles(rows);
    } catch { /* files are supplementary */ }
  };

  const ack = async (a: Announcement) => {
    try {
      await api(`/announcements/${a.id}/ack`, { method: 'POST' });
      toast('Acknowledged — thank you!');
      setOpen(null);
      reload();
    } catch (e) {
      toast(e instanceof Error ? e.message : 'Failed');
    }
  };

  if (items.length === 0) return <Empty label="No announcements right now" />;

  const tabs: { key: EmpTab; label: string; count?: number }[] = [
    { key: 'ALL', label: 'All', count: items.length },
    { key: 'UNREAD', label: 'Unread', count: unread.length },
    { key: 'ACK', label: 'Needs ack', count: needsAck.length },
  ];

  return (
    <div className="space-y-3">
      <div className="flex gap-1.5">
        {tabs.map((t) => (
          <button
            key={t.key}
            onClick={() => setTab(t.key)}
            className={`px-3 py-1.5 rounded-full text-xs font-medium transition-colors ${
              tab === t.key ? 'bg-gray-900 text-white' : 'bg-gray-100 text-gray-600 hover:bg-gray-200'
            }`}
          >
            {t.label}{t.count != null && t.count > 0 && ` · ${t.count}`}
          </button>
        ))}
      </div>
      {shown.length === 0 && <Empty label={tab === 'ACK' ? 'Nothing waiting for acknowledgement' : 'Nothing here'} />}
      {/* F8 — an unread notice is marked in EVERY priority: NORMAL gets the blue
          left border, the accent-coloured ones keep their colour and get a ring
          (the border is already spoken for by the priority). */}
      {shown.map((a) => (
        <Card
          key={a.id}
          className={`p-4 ${!a.read && a.priority === 'NORMAL' ? 'border-l-4 border-l-blue-500' : ''} ${!a.read && a.priority !== 'NORMAL' ? 'ring-1 ring-inset ring-blue-300' : ''} ${PRIORITY_ACCENT[a.priority] ?? ''} ${a.acked ? 'opacity-75' : ''}`}
        >
          <div className="flex flex-col gap-2">
            <div className="min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                {a.priority !== 'NORMAL' && <span className={`text-xs font-medium px-2 py-0.5 rounded ${PRIORITY_STYLE[a.priority]}`}>{nice(a.priority)}</span>}
                {nice(a.category) !== nice(a.priority) && <span className="text-xs text-gray-400">{nice(a.category)}</span>}
                {a.code && <span className="text-xs text-gray-300 font-mono">{a.code}</span>}
              </div>
              <button
                className="mt-1 inline-flex items-center gap-1 text-left text-[15px] font-semibold leading-snug text-gray-900 hover:text-blue-700 group sm:text-base"
                onClick={() => openDetail(a)}
                title="Open announcement"
              >
                {a.title}
                <span className="text-blue-400 opacity-0 group-hover:opacity-100 transition-opacity">→</span>
              </button>
              <div className="text-xs text-gray-400 mt-0.5">
                {a.createdBy} · <span title={fmtDate(a.publishAt)}>{relTime(a.publishAt)}</span>
                {a.endAt ? ` → until ${fmtDate(a.endAt)}` : ''}
                {a.requiresAck && !a.acked && <span className="text-orange-500 font-medium"> · acknowledgement needed</span>}
              </div>
            </div>
            <div className="flex shrink-0 flex-col items-end gap-2">
              {!a.read && <Badge color="blue">NEW</Badge>}
              {a.requiresAck && (a.acked
                ? <Badge color="green"><NavGlyph name="check" className="mr-1 inline-block h-[13px] w-[13px] align-[-2px]" />Acked</Badge>
                // F6 — acknowledging is recorded against the reader's name and cannot
                // be taken back, so the card opens the notice first; the confirm lives
                // in the detail view ("I acknowledge this notice").
                : <Button onClick={() => openDetail(a)} title="Read the notice, then acknowledge it">Acknowledge…</Button>)}
            </div>
          </div>
          <p className={`text-sm text-gray-600 mt-2 ${a.read ? 'line-clamp-2' : 'line-clamp-3'}`}>{plain(a.content)}</p>
          <PhotoStrip photos={a.photos ?? []} dim={!!a.acked} onOpen={() => openDetail(a)} />
        </Card>
      ))}

      {open && (
        <Modal title={`${open.code ? `${open.code} — ` : ''}${open.title}`} onClose={() => setOpen(null)}>
          <div className="flex items-center gap-2 flex-wrap mb-3">
            <span className={`text-xs font-medium px-2 py-0.5 rounded ${PRIORITY_STYLE[open.priority]}`}>{nice(open.priority)}</span>
            {nice(open.category) !== nice(open.priority) && <span className="text-xs text-gray-500">{nice(open.category)}</span>}
            <span className="text-xs text-gray-400">{fmtDate(open.publishAt)}</span>
            <span className="ml-auto"><ShareButton id={open.id} code={open.code} /></span>
          </div>
          <TicketedBody className="text-sm text-gray-700 rich-content" html={open.content} />
          <AttachmentSections files={files} />
          {open.requiresAck && !open.acked && (
            <div className="mt-4 flex flex-wrap items-center justify-end gap-2 border-t border-gray-100 pt-3">
              <span className="text-xs text-gray-500 mr-auto">
                Acknowledging is recorded against your name and cannot be undone.
              </span>
              <Button onClick={() => ack(open)}><NavGlyph name="check" className="mr-1 inline-block h-4 w-4 align-[-2px]" />I acknowledge this notice</Button>
            </div>
          )}
        </Modal>
      )}
    </div>
  );
}

/**
 * Compact multi-select for departments, branches and roles — the same list
 * pattern as the employee picker, without the chips (the summary line below the
 * audience block already spells the selection out).
 */
function Picker({
  items,
  value,
  onChange,
  empty = 'Nothing to pick',
}: {
  items: { id: string; label: string }[];
  value: string[];
  onChange: (ids: string[]) => void;
  empty?: string;
}) {
  const [q, setQ] = useState('');
  const needle = q.trim().toLowerCase();
  const shown = needle ? items.filter((i) => i.label.toLowerCase().includes(needle)) : items;
  return (
    <div className="rounded-xl border border-gray-200 bg-white">
      <div className="flex items-center justify-between gap-2 border-b border-gray-100 px-2.5 py-2">
        <span className="text-xs font-medium text-gray-700">
          Selected{value.length > 0 && <span className="text-gray-400"> · {value.length}</span>}
        </span>
        {value.length > 0 && (
          <button
            type="button"
            className="rounded px-1.5 py-0.5 text-[11px] font-medium text-gray-500 hover:bg-gray-100"
            onClick={() => onChange([])}
          >
            Clear
          </button>
        )}
      </div>
      {items.length > 4 && (
        <div className="px-2.5 py-2">
          <Input
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="Search…"
            aria-label="Search this list"
            className="text-xs py-1.5"
          />
        </div>
      )}
      <div className="max-h-44 overflow-y-auto border-t border-gray-100 px-1 py-1">
        {shown.length === 0 && <div className="px-2 py-3 text-xs text-gray-400">{empty}</div>}
        {shown.map((i) => (
          <label key={i.id} className="flex cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-sm hover:bg-gray-50">
            <input
              type="checkbox"
              className="h-4 w-4 shrink-0 rounded border-gray-300 text-blue-600 focus:ring-blue-500"
              checked={value.includes(i.id)}
              onChange={() => onChange(value.includes(i.id) ? value.filter((x) => x !== i.id) : [...value, i.id])}
            />
            <span className="min-w-0 truncate text-gray-800">{i.label}</span>
          </label>
        ))}
      </div>
    </div>
  );
}

/** "3 selections: Administration, 2 employees" — the audience in one line. */
function audienceSummary(
  p: Picks,
  org: { departments: { id: string; name: string }[]; branches: { id: string; name: string }[] },
) {
  const parts: string[] = [];
  if (p.ALL) parts.push('Everyone');
  const depts = p.DEPARTMENT.map((id) => org.departments.find((d) => d.id === id)?.name).filter(Boolean) as string[];
  if (depts.length) parts.push(depts.join(', '));
  const branches = p.BRANCH.map((id) => org.branches.find((b) => b.id === id)?.name).filter(Boolean) as string[];
  if (branches.length) parts.push(branches.join(', '));
  if (p.ROLE.length) parts.push(p.ROLE.map(nice).join(', '));
  if (p.EMPLOYEE.length) parts.push(`${p.EMPLOYEE.length} employee${p.EMPLOYEE.length === 1 ? '' : 's'}`);
  const n = countPicks(p);
  return `${n} selection${n === 1 ? '' : 's'}: ${parts.join(' · ')}`;
}

/** Read stats modal — layout per mock: fixed height, 4 summary cards, tabs,
 *  live people/department filters, copy-list and keyboard-friendly controls. */
function ReadStatsModal({ announcement, stats, error, refreshing, onClose, onRetry, onRefresh }: {
  announcement: Announcement;
  stats: ReadStats | null;
  error: string;
  refreshing: boolean;
  onClose: () => void;
  onRetry: () => void;
  onRefresh: () => void;
}) {
  useScrollLock(true);
  const titleRef = useRef<HTMLHeadingElement | null>(null);
  // Focus the heading (not the close button) on open so no blue focus ring
  // flashes immediately; the Tab trap still cycles through all controls.
  const trapRef = useFocusTrap<HTMLDivElement>(true, false, titleRef);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const copyTimer = useRef<number | null>(null);
  const [tab, setTab] = useState<'people' | 'departments'>('people');
  const [peopleFilter, setPeopleFilter] = useState<'ALL' | 'UNREAD' | 'READ' | 'NOT_ACKED'>('ALL');
  const [deptFilter, setDeptFilter] = useState<'ALL' | 'UNREAD' | 'READ'>('ALL');
  const [query, setQuery] = useState('');
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);
  useEffect(() => () => { if (copyTimer.current) window.clearTimeout(copyTimer.current); }, []);
  // switching tabs resets only the inner scroll, never the modal itself
  useEffect(() => { if (bodyRef.current) bodyRef.current.scrollTop = 0; }, [tab]);

  const title = announcement.code ? `Read stats — ${announcement.code}` : 'Read stats';
  const people = stats?.people ?? [];
  const departments = stats?.departments ?? [];
  const q = query.trim().toLowerCase();
  const visiblePeople = people.filter((p) => {
    const byStatus = peopleFilter === 'ALL'
      || (peopleFilter === 'UNREAD' ? !p.readAt : peopleFilter === 'READ' ? !!p.readAt : !!p.readAt && !p.ackAt);
    const byQuery = !q
      || p.name.toLowerCase().includes(q)
      || (p.department ?? 'No department').toLowerCase().includes(q);
    return byStatus && byQuery;
  });
  const visibleDepartments = departments.filter((d) =>
    deptFilter === 'ALL' || (deptFilter === 'UNREAD' ? d.read === 0 : d.read > 0),
  );
  const peopleCount = {
    ALL: people.length,
    UNREAD: people.filter((p) => !p.readAt).length,
    READ: people.filter((p) => !!p.readAt).length,
    NOT_ACKED: people.filter((p) => !!p.readAt && !p.ackAt).length,
  };
  const peopleFilters = stats?.requiresAck ? (['ALL', 'UNREAD', 'READ', 'NOT_ACKED'] as const) : (['ALL', 'UNREAD', 'READ'] as const);
  const deptCount = {
    ALL: departments.length,
    UNREAD: departments.filter((d) => d.read === 0).length,
    READ: departments.filter((d) => d.read > 0).length,
  };

  const switchTab = (next: 'people' | 'departments') => {
    setTab(next);
    if (bodyRef.current) bodyRef.current.scrollTop = 0;
  };

  const copyList = () => {
    const lines = visiblePeople
      .map((p) => `${p.name} — ${p.department ?? 'No department'}`)
      .join('\n');
    const done = () => {
      setCopied(true);
      if (copyTimer.current) window.clearTimeout(copyTimer.current);
      copyTimer.current = window.setTimeout(() => setCopied(false), 1600);
    };
    const fallback = () => {
      // the app is served over plain HTTP on the LAN, where navigator.clipboard is undefined
      const ta = document.createElement('textarea');
      ta.value = lines;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      let ok = false;
      try { ok = document.execCommand('copy'); } catch { ok = false; }
      document.body.removeChild(ta);
      if (ok) done();
      else toast('Could not copy — the list is selectable', 'error');
    };
    if (!navigator.clipboard?.writeText) return fallback();
    navigator.clipboard.writeText(lines).then(done, fallback);
  };

  const tabKeyDown = (e: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
    e.preventDefault();
    const next = e.key === 'ArrowRight' || e.key === 'End' ? 'departments' : 'people';
    switchTab(next);
    requestAnimationFrame(() => {
      document.getElementById(next === 'people' ? 'rs-tab-people' : 'rs-tab-departments')?.focus();
    });
  };

  const filterPill = (active: boolean) =>
    `rounded-full px-2.5 py-1 text-[11px] font-medium transition-colors ${
      active ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-500 hover:text-slate-700'
    }`;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-3"
      onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}
    >
      <div
        ref={(el) => { trapRef.current = el; }}
        role="dialog"
        aria-modal="true"
        aria-labelledby="rs-title"
        className="read-stats-modal bg-white text-slate-900"
      >
        <div className="flex flex-none items-center justify-between gap-3 px-5 pb-3 pt-5">
          <h2 id="rs-title" ref={titleRef} tabIndex={-1} className="truncate text-[17px] font-semibold tracking-[-0.01em] text-slate-900 outline-none">{title}</h2>
          <div className="flex flex-none items-center gap-1">
            <button
              type="button"
              onClick={onRefresh}
              disabled={refreshing || !stats}
              aria-label="Refresh read stats"
              title={refreshing ? 'Refreshing…' : 'Refresh counts'}
              className="flex h-8 w-8 flex-none items-center justify-center rounded-lg text-slate-400 transition-colors hover:bg-slate-100 hover:text-slate-700 disabled:cursor-not-allowed disabled:opacity-50"
            >
              <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" className={`h-4 w-4 ${refreshing ? 'animate-spin' : ''}`} aria-hidden="true">
                <path d="M16.5 10a6.5 6.5 0 1 1-1.9-4.6" />
                <path d="M16.5 3.5v3.2h-3.2" />
              </svg>
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close read stats"
              title="Close (Esc)"
              className="flex h-8 w-8 flex-none items-center justify-center rounded-lg text-xl leading-none text-slate-400 transition-colors hover:bg-slate-100 hover:text-slate-700"
            >×</button>
          </div>
        </div>

        {stats ? (
          <>
            <div className="read-stats-stats grid flex-none gap-2.5 px-5 pb-4">
              {[
                { label: 'Target', value: stats.target, color: 'text-slate-900' },
                { label: 'Read', value: stats.read, color: 'text-blue-600' },
                { label: 'Unread', value: stats.unread, color: 'text-slate-500' },
                { label: 'Acked', value: stats.acked, color: 'text-emerald-600' },
              ].map((c) => (
                <div key={c.label} className="rounded-xl border border-slate-200/80 bg-slate-50/70 px-3 py-2.5 text-center">
                  <div className={`text-[22px] font-bold leading-tight tabular-nums ${c.color}`}>{c.value}</div>
                  <div className="mt-0.5 text-[10px] font-semibold uppercase tracking-[0.08em] text-slate-400">{c.label}</div>
                </div>
              ))}
            </div>

            <div role="tablist" aria-label="Read stats views" className="flex flex-none gap-1 border-b border-slate-200 px-5">
              <button
                type="button" role="tab" id="rs-tab-people" aria-selected={tab === 'people'} aria-controls="rs-panel-people"
                tabIndex={tab === 'people' ? 0 : -1}
                onClick={() => switchTab('people')}
                onKeyDown={tabKeyDown}
                className={`relative px-2 pb-2.5 pt-1 text-[13px] font-semibold transition-colors ${tab === 'people' ? 'text-slate-900' : 'text-slate-400 hover:text-slate-600'}`}
              >
                By People ({people.length})
                {tab === 'people' && <span className="absolute inset-x-0 -bottom-px h-0.5 rounded-full bg-blue-600" aria-hidden="true" />}
              </button>
              <button
                type="button" role="tab" id="rs-tab-departments" aria-selected={tab === 'departments'} aria-controls="rs-panel-departments"
                tabIndex={tab === 'departments' ? 0 : -1}
                onClick={() => switchTab('departments')}
                onKeyDown={tabKeyDown}
                className={`relative px-2 pb-2.5 pt-1 text-[13px] font-semibold transition-colors ${tab === 'departments' ? 'text-slate-900' : 'text-slate-400 hover:text-slate-600'}`}
              >
                By Department ({departments.length})
                {tab === 'departments' && <span className="absolute inset-x-0 -bottom-px h-0.5 rounded-full bg-blue-600" aria-hidden="true" />}
              </button>
            </div>

            <div ref={bodyRef} className="min-h-0 flex-1 overflow-y-auto px-5 py-3.5">
              {tab === 'people' ? (
                <div key="people" role="tabpanel" id="rs-panel-people" aria-labelledby="rs-tab-people" className="read-stats-pane min-h-full">
                  <div className="mb-3 flex min-h-[36px] flex-nowrap items-center gap-2 max-[520px]:flex-wrap">
                    <div className="flex flex-none flex-nowrap gap-1 rounded-full bg-slate-100 p-1" role="group" aria-label="Filter people by read status">
                      {peopleFilters.map((f) => (
                        <button
                          key={f}
                          type="button"
                          onClick={() => setPeopleFilter(f)}
                          aria-pressed={peopleFilter === f}
                          className={filterPill(peopleFilter === f)}
                        >
                          {f === 'ALL' ? `All (${peopleCount.ALL})` : f === 'UNREAD' ? `Unread (${peopleCount.UNREAD})` : f === 'READ' ? `Read (${peopleCount.READ})` : `Not acked (${peopleCount.NOT_ACKED})`}
                        </button>
                      ))}
                    </div>
                    <div className="ml-auto flex min-w-0 flex-1 items-center justify-end gap-2 max-[520px]:w-full">
                      <input
                        type="search"
                        value={query}
                        onChange={(e) => setQuery(e.target.value)}
                        placeholder="Search name/dept..."
                        aria-label="Search people by name or department"
                        className="read-stats-search h-8 min-w-0 flex-1 rounded-lg border border-slate-200 bg-slate-50 px-2.5 text-xs text-slate-700 outline-none transition focus:border-blue-400 focus:bg-white"
                      />
                      <button
                        type="button"
                        onClick={copyList}
                        disabled={visiblePeople.length === 0}
                        className="h-8 flex-none rounded-lg border border-slate-200 bg-white px-2.5 text-[11px] font-medium text-slate-600 transition-colors hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        {copied ? 'Copied!' : 'Copy list'}
                      </button>
                    </div>
                  </div>
                  <div className="overflow-hidden rounded-xl border border-slate-200">
                    <table className="w-full border-collapse text-left text-xs">
                      <thead className="bg-slate-50 text-[10px] uppercase tracking-[0.06em] text-slate-400">
                        <tr>
                          <th scope="col" className="px-3 py-2 font-semibold">Name</th>
                          <th scope="col" className="px-3 py-2 font-semibold">Department</th>
                          <th scope="col" className="px-3 py-2 font-semibold">Read Status</th>
                        </tr>
                      </thead>
                      <tbody>
                        {visiblePeople.map((p) => (
                          <tr key={p.userId} className="border-t border-slate-100 align-top hover:bg-slate-50/70">
                            <td className="px-3 py-2 font-medium text-slate-800">{p.name}</td>
                            <td className="px-3 py-2 text-slate-500">{p.department ?? 'No department'}</td>
                            <td className="px-3 py-2">
                              {p.readAt ? (
                                <span className="inline-flex items-center whitespace-nowrap rounded-full bg-emerald-50 px-2 py-0.5 text-[11px] font-medium text-emerald-700 ring-1 ring-inset ring-emerald-600/15">{fmtStatsTime(p.readAt)}</span>
                              ) : (
                                <span className="inline-flex items-center rounded-full bg-slate-100 px-2 py-0.5 text-[11px] font-medium text-slate-500">Not read</span>
                              )}
                              {stats.requiresAck && (
                                <div className={`mt-1 text-[10px] font-medium ${p.ackAt ? 'text-emerald-600' : 'text-amber-600'}`}>
                                  {p.ackAt ? `Acked ${fmtStatsTime(p.ackAt)}` : 'Not acked'}
                                </div>
                              )}
                            </td>
                          </tr>
                        ))}
                        {visiblePeople.length === 0 && (
                          <tr>
                            <td colSpan={3} className="px-3 py-8 text-center text-xs text-slate-400">
                              {q ? 'No people match your search.' : 'No people in this filter.'}
                            </td>
                          </tr>
                        )}
                      </tbody>
                    </table>
                  </div>
                </div>
              ) : (
                <div key="departments" role="tabpanel" id="rs-panel-departments" aria-labelledby="rs-tab-departments" className="read-stats-pane min-h-full">
                  <div className="mb-2 flex min-h-[36px] flex-wrap items-center gap-2">
                    <div className="flex flex-wrap gap-1 rounded-full bg-slate-100 p-1" role="group" aria-label="Filter departments by read status">
                      {(['ALL', 'UNREAD', 'READ'] as const).map((f) => (
                        <button
                          key={f}
                          type="button"
                          onClick={() => setDeptFilter(f)}
                          aria-pressed={deptFilter === f}
                          className={filterPill(deptFilter === f)}
                        >
                          {f === 'ALL' ? `All (${deptCount.ALL})` : f === 'UNREAD' ? `Unread (${deptCount.UNREAD})` : `Read (${deptCount.READ})`}
                        </button>
                      ))}
                    </div>
                  </div>
                  <div className="border-t border-slate-100">
                    {visibleDepartments.map((d) => {
                      // A nonzero read must never display as 0% with an empty bar
                      // (e.g. 1/300): clamp the displayed value and bar width to 1% min.
                      const pct = d.target > 0 && d.read > 0
                        ? Math.min(100, Math.max(1, Math.round((d.read / d.target) * 100)))
                        : 0;
                      const barColor = d.read === 0 ? 'bg-blue-600' : pct >= 50 ? 'bg-emerald-600' : 'bg-amber-500';
                      return (
                        <div
                          key={d.departmentId ?? 'none'}
                          className="read-stats-dept-row grid grid-cols-[minmax(0,1fr)_auto_150px] items-center gap-x-3 gap-y-1 border-b border-slate-100 px-1 py-2.5 transition-colors hover:bg-slate-50/70"
                        >
                          <div className="truncate text-[13px] font-semibold text-slate-800">{d.name}</div>
                          <div className="whitespace-nowrap text-right text-[11px] text-slate-400">
                            {d.read}/{d.target} read
                            {stats.requiresAck && (
                              <span className="ml-1 text-emerald-600/80">· {d.acked} acked</span>
                            )}
                          </div>
                          <div className="read-stats-dept-progress flex items-center gap-2">
                            <div className="h-1.5 min-w-0 flex-1 overflow-hidden bg-slate-100">
                              <div className={`h-full ${barColor} transition-[width] duration-300`} style={{ width: `${pct}%` }} />
                            </div>
                            <span className="w-9 flex-none text-right text-[11px] font-medium tabular-nums text-slate-500">{pct}%</span>
                          </div>
                        </div>
                      );
                    })}
                    {visibleDepartments.length === 0 && (
                      <div className="px-3 py-8 text-center text-xs text-slate-400">No departments in this filter.</div>
                    )}
                  </div>
                </div>
              )}
            </div>
          </>
        ) : (
          <div className="min-h-0 flex-1 overflow-y-auto px-5 pb-5">
            {error ? (
              <div className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-600">
                {error}{' '}
                <button type="button" className="underline" onClick={onRetry}>Retry</button>
              </div>
            ) : (
              <div className="text-sm text-slate-400">Loading…</div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

/** ============ Administration manage view ============ */
function AdminAnnouncements({ items, reload, replyCounts, onOpenMessages, pagination, statusCounts, onFiltersChange, calendarItems, calendarLoading, onViewChange }: {
  items: Announcement[];
  /** server pagination for the admin list (page/pageSize/total from /announcements) */
  pagination: { page: number; pageSize: number; total: number; onPage: (page: number, pageSize: number) => void };
  /** per-status counts for the active search/priority (from the server) */
  statusCounts: Record<string, number> | null;
  /** status/priority/search live on the server now — report changes up */
  onFiltersChange: (f: { status: string; priority: string; q: string }) => void;
  /** every notice matching the filters (all pages) for the calendar view */
  calendarItems: Announcement[];
  calendarLoading: boolean;
  onViewChange: (calendar: boolean) => void;
  reload: () => void;
  /** announcementId → stored subscriber messages (absent = none) */
  replyCounts: Record<string, number>;
  onOpenMessages: (announcementId: string) => void;
}) {
  const filesLatest = useLatestRequest();
  const statsLatest = useLatestRequest();
  const [formOpen, setFormOpen] = useState(false);

  // which step of the compose dialog is showing — a fresh form starts on Content
  const [formTab, setFormTab] = useState<FormTab>('content');


  // a picked-but-not-yet-uploaded file, opened in a preview dialog
  const [pendingPreview, setPendingPreview] = useState<{ file: File; url: string; name: string; type: string } | null>(null);

  useEffect(() => {
    if (formOpen) setFormTab('content');
  }, [formOpen]);
  const [editing, setEditing] = useState<Announcement | null>(null);
  const [deleteFor, setDeleteFor] = useState<Announcement | null>(null);
  const [publishFor, setPublishFor] = useState<Announcement | null>(null);
  const [statsFor, setStatsFor] = useState<Announcement | null>(null);
  const [stats, setStats] = useState<ReadStats | null>(null);
  const [statsError, setStatsError] = useState('');
  const [statsRefreshing, setStatsRefreshing] = useState(false);
  /** code from the last rejected save — see endAtFieldError */
  const [errorCode, setErrorCode] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  // list controls — status chips, priority filter, search
  const [statusFilter, setStatusFilter] = useState<'ALL' | 'LIVE' | 'PUBLISHED' | 'DRAFT' | 'SCHEDULED' | 'EXPIRED'>('LIVE');
  const [priorityFilter, setPriorityFilter] = useState('ALL');
  const [search, setSearch] = useState('');
  const [searchDebounced, setSearchDebounced] = useState('');
  useEffect(() => {
    const id = setTimeout(() => setSearchDebounced(search.trim()), 300);
    return () => clearTimeout(id);
  }, [search]);
  useEffect(() => {
    onFiltersChange({ status: statusFilter, priority: priorityFilter, q: searchDebounced });
  }, [statusFilter, priorityFilter, searchDebounced, onFiltersChange]);
  const { page, pageSize, total } = pagination;
  const pageCount = Math.max(1, Math.ceil(total / pageSize));
  const goPage = (n: number) => pagination.onPage(Math.min(pageCount, Math.max(1, n)), pageSize);
  const [view, setView] = useState<'list' | 'calendar'>('list');
  useEffect(() => { onViewChange(view === 'calendar'); }, [view, onViewChange]);

  const [form, setForm] = useState({
    title: '', content: '', category: 'GENERAL', priority: 'NORMAL', requiresAck: false,
    publishAt: '', endAt: '',
    picks: emptyPicks(),
  });
  // which audience list is expanded (the selections live in `form.picks`)
  const [openKind, setOpenKind] = useState<Kind | null>('EMPLOYEE');
  // live head-count of the current picks (union, duplicates removed)
  const [preview, setPreview] = useState<{ total: number; groups: { label: string; count: number }[]; duplicates: number } | null>(null);
  const [previewBusy, setPreviewBusy] = useState(false);

  // Ask the server who the current picks reach — it is the only place that knows
  // department memberships and roles, and it removes the overlaps for us.
  useEffect(() => {
    if (editing) return;
    const targets = picksToTargets(form.picks);
    if (targets.length === 0) {
      setPreview(null);
      setPreviewBusy(false);
      return;
    }
    let dead = false;
    setPreviewBusy(true);
    const timer = setTimeout(() => {
      api<{ total: number; groups: { label: string; count: number }[]; duplicates: number }>(
        '/announcements/audience/preview',
        { method: 'POST', body: { targets } },
      )
        .then((r) => {
          if (!dead) setPreview(r);
        })
        .catch(() => {
          if (!dead) setPreview(null);
        })
        .finally(() => {
          if (!dead) setPreviewBusy(false);
        });
    }, 350);
    return () => {
      dead = true;
      clearTimeout(timer);
    };
  }, [form.picks, editing]);

  const [org, setOrg] = useState<{ departments: { id: string; name: string }[]; branches: { id: string; name: string }[]; users: { id: string; fullName: string; username: string }[] }>({
    departments: [], branches: [], users: [],
  });
  const [pendingFiles, setPendingFiles] = useState<File[]>([]);
  // imperative handle so a pasted picture can be inserted at the caret
  const editorApi = useRef<{ insertHtml: (html: string) => void } | null>(null);
  // Pasted pictures on the CREATE form: the notice row does not exist yet,
  // so they wait here (blob: placeholder in the body) until submit uploads
  // them and swaps the placeholder for the stored path.
  const pastQueue = useRef<File[]>([]);
  const pastedBlobs = useRef(new Map<string, File>());
  const [uploadIds, setUploadIds] = useState<Announcement['id'][]>([]);
  // files already on the announcement (edit modal) / detail view
  const [existingFiles, setExistingFiles] = useState<Attachment[]>([]);
  const [detailFor, setDetailFor] = useState<Announcement | null>(null);
  const editFilesLatest = useLatestRequest();
  const [detailFiles, setDetailFiles] = useState<Attachment[]>([]);

  const loadFiles = (id: string) => {
    const still = filesLatest.begin();
    api<Attachment[]>(`/attachments/announcement/${id}`).then((rows) => { if (still()) setDetailFiles(rows); }).catch(() => { if (still()) setDetailFiles([]); });
  };

  const loadOrg = useCallback(() => {
    // org lists live under /org/* — /departments was a 404 that silently emptied the pickers.
    // Pickers load only for announcement managers: the /org/* read endpoints are
    // gated by departments.read/employees.read, which non-managers may not hold.
    if (!hasPermission('announcements.manage')) return;
    api<{ id: string; name: string }[]>('/org/departments').then((r) => setOrg((o) => ({ ...o, departments: r }))).catch(() => {});
    api<{ id: string; name: string }[]>('/org/branches').then((r) => setOrg((o) => ({ ...o, branches: r }))).catch(() => {});
    // every account, page by page — a single capped page hid the rest from the picker
    fetchAll<{ id: string; fullName: string; username: string }>('/users')
      .then((users) => setOrg((o) => ({ ...o, users }))).catch(() => {});
  }, []);
  useEffect(loadOrg, [loadOrg]);

  const openCreate = (publishDay?: string) => {
    setEditing(null);
    setPreview(null);
    setForm({
      title: '', content: '', category: 'GENERAL', priority: 'NORMAL', requiresAck: false,
      publishAt: publishDay ? `${publishDay}T09:00` : '', endAt: '', picks: emptyPicks(),
    });
    setPendingFiles([]);
    pastQueue.current = [];
    pastedBlobs.current.clear();
    setExistingFiles([]);
    setError('');
    setErrorCode('');
    setFormOpen(true);
  };

  /** The server's own reason for a failed upload, else the status. */
  const serverMessage = (body: { message?: string } | null, status: number) =>
    body?.message || `Upload failed (${status})`;

  /** Upload files for a created announcement (best-effort — name+content already saved).
   *  Returns the uploads that landed, so pasted pictures can be swapped into the body. */
  const uploadFiles = async (announcementId: string, files: File[] = pendingFiles) => {
    // the notice is already saved, so a failed upload must be reported by name —
    // otherwise the admin believes the photo went out with it
    const failed: string[] = [];
    const uploaded: { file: File; id: string }[] = [];
    for (const f of files) {
      const fd = new FormData();
      fd.append('file', f);
      try {
        const res = await fetch(`/api/attachments/upload?announcementId=${announcementId}`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${getToken()}` },
          body: fd,
        });
        const body = await res.json().catch(() => null);
        if (res.ok && body?.id) uploaded.push({ file: f, id: body.id });
        else failed.push(`${f.name} (${serverMessage(body, res.status)})`);
      } catch {
        failed.push(f.name);
      }
    }
    setPendingFiles([]);
    if (failed.length > 0) {
      toast(
        `Announcement saved, but ${failed.length} file${failed.length === 1 ? '' : 's'} could not be uploaded: ${failed.join(', ')}`,
        'error',
      );
    }
    return uploaded;
  };

  /**
   * A picture pasted/dropped into the message editor (Step D-rest). It must
   * be uploaded like any other file — the browser default embeds it as a
   * data: URL, which the server drops and which overflows the content size
   * limit. Editing: upload now and insert the stored path. Creating: the
   * notice row does not exist yet, so queue the file behind a blob:
   * placeholder; submit() uploads it and swaps in the stored path.
   */
  const pasteImage = async (file: File) => {
    if (file.size > MAX_FILE_BYTES) {
      toast(`Max 5 MB each — skipped ${file.name}`);
      return;
    }
    const clean = file.name.replace(/["<>&]/g, '') || 'picture';
    const targetId = editing?.id;
    const held = targetId ? existingFiles.length : pendingFiles.length + pastQueue.current.length;
    if (held >= MAX_FILES) {
      toast(`Not added ${file.name} — this announcement already has ${held} of ${MAX_FILES} files (the limit). Delete a file first.`, 'error');
      return;
    }
    if (!targetId) {
      const url = URL.createObjectURL(file);
      pastedBlobs.current.set(url, file);
      pastQueue.current.push(file);
      editorApi.current?.insertHtml(
        `<figure><img src="${url}" alt="${clean}" /><figcaption>${clean}</figcaption></figure><p></p>`,
      );
      return;
    }
    try {
      const fd = new FormData();
      fd.append('file', file);
      const res = await fetch(`/api/attachments/upload?announcementId=${targetId}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${getToken()}` },
        body: fd,
      });
      if (!res.ok) throw new Error(serverMessage(await res.json().catch(() => null), res.status));
      const saved = (await res.json()) as { id: string };
      const path = `/api/attachments/${saved.id}/download`;
      editorApi.current?.insertHtml(
        `<figure><img data-src-path="${path}" alt="${clean}" /><figcaption>${clean}</figcaption></figure><p></p>`,
      );
      setExistingFiles((prev) => [...prev, { id: saved.id, filename: file.name, size: file.size, mimeType: file.type || 'image/png' }]);
    } catch (e) {
      toast(`Could not upload ${file.name}: ${e instanceof Error ? e.message : 'network error'}`, 'error');
    }
  };

  const openEdit = (a: Announcement) => {
    setEditing(a);
    setPreview(null);
    setForm({
      title: a.title, content: a.content, category: a.category, priority: a.priority, requiresAck: a.requiresAck,
      // keep both in Yangon wall clock — the expiry is compared against publishAt
      publishAt: fmtDateTimeInput(a.publishAt), endAt: fmtDateTimeInput(a.endAt),
      picks: emptyPicks(),
    });
    setPendingFiles([]);
    pastQueue.current = [];
    pastedBlobs.current.clear();
    setExistingFiles([]);
    const stillEdit = editFilesLatest.begin();
    api<Attachment[]>(`/attachments/announcement/${a.id}`).then((rows) => { if (stillEdit()) setExistingFiles(rows); }).catch(() => {});
    setError('');
    setErrorCode('');
    setFormOpen(true);
  };

  /** Admin detail view — same layout as the employee one (photos first).
   *  Opening it also marks the admin's own read (best-effort, like the
   *  employee view): admins are in the audience too, so without this the
   *  read stats would never count the people who open notices most. */
  const openDetail = (a: Announcement) => {
    setDetailFor(a);
    setDetailFiles([]);
    loadFiles(a.id);
    if (!a.read) {
      void api(`/announcements/${a.id}/read`, { method: 'POST' }).catch(() => { /* best-effort */ });
    }
  };

  // the shared ?ann=<id> link is copied from this very list, so it has to open here
  useDeepLink(items, (a) => openDetail(a));

  // The end date is judged by one rule on each side and both compare timestamps:
  // endRule() mirrors assertEndDate() on the server. A rejection the local rule
  // cannot see — a clock, or a status that moved since the list was loaded — arrives
  // as an error code and stays on the field until one of the dates is edited.
  // An expiry the admin did not touch is not re-sent, so it must not be judged.
  const SERVER_RULE: Record<string, string> = { END_BEFORE_SEND: SEND_RULE, END_IN_PAST: LIVE_RULE };
  const endAtUnchanged = !!editing && form.endAt === fmtDateTimeInput(editing.endAt);
  // A notice that already has acknowledgements keeps the Acknowledge button on:
  // turning it off would orphan the ack history (the server also enforces this).
  const ackHistoryLocked = !!editing && editing.requiresAck && (editing.ackCount ?? 0) > 0;
  const endRule = (endAt: string, publishAt: string, live: boolean): string | undefined => {
    if (!endAt) return undefined;
    const end = new Date(endAt).getTime();
    if (Number.isNaN(end)) return 'That is not a valid date';
    if (publishAt && end <= new Date(publishAt).getTime()) return SEND_RULE;
    if (live && end <= Date.now()) return LIVE_RULE;
    return undefined;
  };
  const endAtFieldError =
    endRule(form.endAt, form.publishAt, editing?.status === 'PUBLISHED' && !endAtUnchanged)
    ?? SERVER_RULE[errorCode];
  // a date edit is the answer to a rejected date, so its code and banner go with it
  const clearDateError = () => { setErrorCode(''); setError(''); };

  const submit = async () => {
    // the button is already disabled for this — belt and braces, since a PATCH
    // used to reach the server with an end date before the send date
    if (endAtFieldError) {
      setError(endAtFieldError);
      return;
    }
    // a data: picture never survives the server sanitizer, and an oversize
    // body came back as an opaque 400 — refuse both here, in plain words
    if (/src=["']data:/i.test(form.content)) {
      setError('A pasted picture is embedded in the message instead of uploaded — remove it and add the file again.');
      return;
    }
    if (form.content.length > 20000) {
      setError('The message is too long (server limit 20,000 characters) — shorten it and save again.');
      return;
    }
    setBusy(true); setError(''); setErrorCode('');
    try {
      const body: Record<string, unknown> = {
        title: form.title, content: form.content, category: form.category, priority: form.priority,
        // NORMAL may opt into the Acknowledge button; higher priorities always require ack.
        requiresAck: form.priority === 'NORMAL' ? (ackHistoryLocked ? true : form.requiresAck) : true,
        // publishAt is fixed once the notice exists: the PATCH does not accept it
        ...(!editing && form.publishAt ? { publishAt: new Date(form.publishAt).toISOString() } : {}),
        ...(form.endAt ? { endAt: new Date(form.endAt).toISOString() } : {}),
      };
      if (!editing) {
        // Every kind becomes its own target row — a department plus a few people
        // is one notice with a union audience (the server de-duplicates them).
        body.targets = picksToTargets(form.picks);
        const created = await api<{ id: string }>('/announcements', { method: 'POST', body });
        setUploadIds([created.id]);
        const uploaded = await uploadFiles(created.id, [...pendingFiles, ...pastQueue.current]);
        pastQueue.current = [];
        // swap each pasted picture's blob: placeholder for its stored path,
        // then store the final body — the create above could not keep them
        // (the notice owned no files yet, so the sanitizer dropped blob: srcs)
        let finalContent = form.content;
        for (const [url, file] of pastedBlobs.current) {
          const hit = uploaded.find((u) => u.file === file);
          if (hit) finalContent = finalContent.split(url).join(`/api/attachments/${hit.id}/download`);
        }
        pastedBlobs.current.clear();
        if (finalContent !== form.content) {
          await api(`/announcements/${created.id}`, { method: 'PATCH', body: { content: finalContent } });
        }
      } else {
        if (form.endAt === '' && editing.endAt) body.endAt = null; // explicit clear
        else if (endAtUnchanged) delete body.endAt; // untouched — leave the stored one alone
        await api(`/announcements/${editing.id}`, { method: 'PATCH', body });
      }
      toast(editing ? 'Announcement updated' : 'Announcement created (draft — publish when ready)');
      setFormOpen(false);
      reload();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed');
      setErrorCode(e instanceof ApiError ? String((e.details as { code?: string })?.code ?? '') : '');
    } finally {
      setBusy(false);
    }
  };

  /** Publish is irreversible for the audience — always confirm first (F4). */
  const publish = async (a: Announcement) => {
    await api(`/announcements/${a.id}/publish`, { method: 'POST' });
    toast(`Published — audience notified`);
    setPublishFor(null);
    reload();
  };

  const unpublish = async (a: Announcement) => {
    try {
      await api(`/announcements/${a.id}/unpublish`, { method: 'POST' });
      toast(a.code ? `Unpublished — ${a.code} is back to draft` : 'Unpublished — back to draft');
      reload();
    } catch (e) {
      toast(e instanceof Error ? e.message : 'Failed');
    }
  };

  const doDelete = async () => {
    if (!deleteFor) return;
    try {
      await api(`/announcements/${deleteFor.id}`, { method: 'DELETE' });
      toast('Deleted');
      // anything still showing this notice must go with it
      if (detailFor?.id === deleteFor.id) setDetailFor(null);
      if (statsFor?.id === deleteFor.id) setStatsFor(null);
      setDeleteFor(null);
      reload();
    } catch (e) {
      toast(e instanceof Error ? e.message : 'Failed');
      setDeleteFor(null);
    }
  };

  const showStats = async (a: Announcement, keep = false) => {
    setStatsFor(a);
    if (!keep) {
      setStats(null);
      setStatsError('');
    }
    setStatsRefreshing(true);
    const still = statsLatest.begin();
    try {
      const s = await api<ReadStats>(`/announcements/${a.id}/read-stats`);
      if (still()) {
        setStats(s);
        setStatsError('');
      }
    } catch (e) {
      if (still()) {
        const msg = e instanceof Error ? e.message : 'Could not load the read stats';
        // a manual refresh keeps the numbers already on screen and reports the failure
        if (keep) toast(msg, 'error');
        else setStatsError(msg);
      }
    } finally {
      if (still()) setStatsRefreshing(false);
    }
  };

  const togglePin = async (a: Announcement) => {
    try {
      await api(`/announcements/${a.id}/pin`, { method: 'POST' });
      toast(a.pinnedAt ? 'Unpinned' : 'Pinned — it will stay at the top of every list');
      reload();
    } catch (e) {
      toast(e instanceof Error ? e.message : 'Failed');
    }
  };

  /** Template: same text, classification and audience, saved as a fresh draft. */
  const duplicate = async (a: Announcement) => {
    try {
      const copy = await api<{ code: string | null }>(`/announcements/${a.id}/duplicate`, { method: 'POST' });
      toast('Copied to a new draft — edit and publish when ready');
      setStatusFilter('DRAFT');
      reload();
    } catch (e) {
      toast(e instanceof Error ? e.message : 'Could not duplicate');
    }
  };

  // status/priority/search run on the server over every announcement;
  // `items` is already the filtered page, so the list renders it as-is.
  const filtered = items;

  const chipCount = (key: string) =>
    statusCounts ? (statusCounts[key] ?? 0) : key === 'ALL' ? total : items.filter((a) => a.status === key).length;
  const statusChips: { key: typeof statusFilter; label: string; count: number }[] = [
    { key: 'LIVE', label: 'Live', count: chipCount('LIVE') },
    { key: 'ALL', label: 'All', count: chipCount('ALL') },
    { key: 'PUBLISHED', label: 'Published', count: chipCount('PUBLISHED') },
    { key: 'DRAFT', label: 'Drafts', count: chipCount('DRAFT') },
    { key: 'SCHEDULED', label: 'Scheduled', count: chipCount('SCHEDULED') },
    { key: 'EXPIRED', label: 'Expired', count: chipCount('EXPIRED') },
  ];
  // LIVE is the default view, so it alone does not count as a filter.
  const hasActiveFilter = statusFilter !== 'LIVE' || priorityFilter !== 'ALL' || search.trim() !== '';
  const hasAnyAnnouncements = (statusCounts?.ALL ?? total) > 0;

  return (
    <>
      <div className="mb-4 flex flex-wrap items-end justify-between gap-2">
        <p className="text-xs text-gray-500">
          {total === 0
            ? (statusFilter === 'LIVE' ? 'No live notices' : 'No notices yet')
            : `${total} notice${total === 1 ? '' : 's'}`}
        </p>
        <Button onClick={() => openCreate()} className="!bg-[#c5a017] hover:!bg-[#a98613]">+ New announcement</Button>
      </div>

      {(hasActiveFilter || hasAnyAnnouncements) && (
        <div className="mb-4 flex flex-wrap items-center gap-2">
        {statusChips.map((c) => (
              <button
                key={c.key}
                onClick={() => setStatusFilter(c.key)}
                aria-pressed={statusFilter === c.key}
                className={`px-3 py-1.5 rounded-lg text-xs font-medium transition-colors ${
                  statusFilter === c.key ? 'bg-gray-900 text-white shadow-sm' : 'text-gray-600 hover:bg-gray-100'
                }`}
              >
                {c.label}
                <span className={`ml-1.5 rounded-full px-1.5 py-0.5 text-[10px] tabular-nums ${statusFilter === c.key ? 'bg-white/20 text-white' : 'bg-gray-100 text-gray-400'}`}>{c.count}</span>
              </button>
            ))}
            <span className="mx-1 hidden h-5 w-px bg-gray-200 sm:block" aria-hidden="true" />
            <Select
              value={priorityFilter}
              onChange={(e) => setPriorityFilter(e.target.value)}
              aria-label="Filter by priority"
              className="!w-auto text-xs py-1.5"
            >
              <option value="ALL">All priorities</option>
              {PRIORITIES.map((p) => <option key={p} value={p}>{nice(p)}</option>)}
            </Select>
            <Input
              placeholder="Search title or text..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              aria-label="Search announcements"
              className="ml-auto w-full text-xs py-1.5 sm:!w-56"
            />
            <div className="flex items-center rounded-lg bg-gray-100 p-0.5" role="group" aria-label="View">
              {(['list', 'calendar'] as const).map((v) => (
                <button
                  key={v}
                  type="button"
                  onClick={() => { setView(v); onViewChange(v === 'calendar'); }}
                  aria-pressed={view === v}
                  aria-label={v === 'list' ? 'Show as list' : 'Show as calendar'}
                  className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
                    view === v ? 'bg-white text-gray-900 shadow-sm' : 'text-gray-500 hover:text-gray-700'
                  }`}
                >
                  {v === 'list' ? (<><NavGlyph name="menu" className="mr-1 inline-block h-4 w-4 align-[-2px]" />List</>) : (<><NavGlyph name="calendar" className="mr-1 inline-block h-4 w-4 align-[-2px]" />Calendar</>)}
                </button>
              ))}
            </div>
        </div>
      )}

      {total === 0 && !hasActiveFilter && (
        <Empty label={statusFilter === 'LIVE' ? 'No live announcements' : 'No announcements yet'} />
      )}

      {total === 0 && hasActiveFilter && (
        <div className="rounded-xl border border-dashed border-gray-200 bg-white px-4 py-10 text-center">
          <div className="text-sm font-medium text-gray-700">No announcement matches</div>
          <div className="mt-1 text-xs text-gray-400">
            {search ? `Nothing for “${search}”` : 'Nothing in this status'} — try another filter.
          </div>
          <button
            className="mt-3 rounded-lg border border-gray-200 px-3 py-1.5 text-xs font-medium text-gray-600 hover:bg-gray-50"
            onClick={() => { setStatusFilter('LIVE'); setPriorityFilter('ALL'); setSearch(''); }}
          >
            Clear filters
          </button>
        </div>
      )}

      {view === 'calendar' ? (
        <>
          {calendarLoading && <p className="mb-2 text-xs text-gray-400">Loading calendar…</p>}
        <AnnouncementCalendar
          items={calendarItems.length > 0 || calendarLoading ? calendarItems : filtered}
          onCreate={openCreate}
          onOpen={(hit) => {
            const full = calendarItems.find((x) => x.id === hit.id) ?? filtered.find((x) => x.id === hit.id);
            if (full) { openDetail(full); return; }
            void api<Announcement>(`/announcements/${hit.id}`)
              .then((a) => openDetail(a))
              .catch(() => undefined);
          }}
        />
        </>
      ) : (
      <div className="space-y-3">
        {filtered.map((a) => {
          const audience = a.audienceCount ?? 0;
          const pct = audience > 0 ? Math.round(((a.readCount ?? 0) / audience) * 100) : 0;
          const emptyDept = (a.targetsWithCounts ?? []).find((t) => t.memberCount === 0);
          const labels = (a.targets ?? []).map((t) => t.targetLabel);
          return (
          <Card key={a.id} className={`px-4 py-3.5 sm:px-5 ${PRIORITY_ACCENT[a.priority] ?? ''} ${a.status === 'EXPIRED' ? 'opacity-70' : ''}`}>
            <div className="flex flex-col gap-2">
              <div className="min-w-0">
                <div className="flex items-center gap-2 flex-wrap">
                  {a.pinnedAt && <span title="Pinned" className="text-xs"><NavGlyph name="pin" className="inline-block h-3.5 w-3.5" /></span>}
                  <span className={`text-xs font-medium px-2 py-0.5 rounded ${STATUS_STYLE[a.status]}`}>{nice(a.status)}</span>
                  {a.priority !== 'NORMAL' && <span className={`text-xs font-medium px-2 py-0.5 rounded ${PRIORITY_STYLE[a.priority]}`}>{nice(a.priority)}</span>}
                  {nice(a.category) !== nice(a.priority) && <span className="text-xs text-gray-400">{nice(a.category)}</span>}
                  {a.code && <span className="ml-auto font-mono text-[11px] text-gray-300">{a.code}</span>}
                </div>
                <button
                  className="mt-1 inline-flex items-center gap-1 text-left text-[15px] font-semibold leading-snug text-gray-900 hover:text-blue-700 group sm:text-base"
                  onClick={() => openDetail(a)}
                  title="Open announcement"
                >
                  {a.title}
                  <span className="text-blue-400 opacity-0 group-hover:opacity-100 transition-opacity">→</span>
                </button>
                <p className="mt-1 line-clamp-2 text-sm text-gray-600">{plain(a.content)}</p>
                <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-gray-400">
                  <span className="inline-flex min-w-0 items-center gap-1" title={labels.join(', ') || 'No target'}>
                    <NavGlyph name="users" className="mr-1 inline-block h-4 w-4 align-[-2px]" /> {audience > 0 ? `${audience} ${audience === 1 ? 'person' : 'people'}` : 'no audience'}
                    {labels.length > 0 && (
                      <span className="truncate text-gray-500">
                        · {labels.slice(0, 2).join(', ')}
                        {labels.length > 2 ? ` +${labels.length - 2}` : ''}
                      </span>
                    )}
                  </span>
                  <span className="inline-flex items-center gap-1" title={fmtDate(a.publishAt)}>
                    <NavGlyph name="calendar" className="mr-1 inline-block h-4 w-4 align-[-2px]" /> {a.status === 'SCHEDULED' ? 'goes out ' : ''}{fmtShortDate(a.publishAt) || 'not published'}
                  </span>
                  {a.endAt && <span className="inline-flex items-center gap-1"><NavGlyph name="clock" className="h-4 w-4" /> until {fmtDate(a.endAt)}</span>}
                </div>
                {emptyDept && (
                  <div className="text-xs text-orange-600 bg-orange-50 rounded px-2 py-1 mt-1.5 inline-block">
                    <NavGlyph name="alert" className="mr-1 inline-block h-4 w-4 align-[-2px]" /> "{emptyDept.targetLabel}" has no members — nobody will receive this
                  </div>
                )}
                {audience > 0 && (
                  <button className="flex items-center gap-2 mt-2 group/stats" onClick={() => showStats(a)} title="Open read stats">
                    <div className="w-28 h-1.5 bg-gray-100 rounded-full overflow-hidden">
                      <div
                        className={`h-full rounded-full ${pct >= 80 ? 'bg-green-500' : pct >= 40 ? 'bg-blue-500' : 'bg-orange-400'}`}
                        style={{ width: `${pct}%` }}
                      />
                    </div>
                    <span className="text-xs text-gray-400 group-hover/stats:text-blue-600 transition-colors">
                      {a.readCount ?? 0}/{audience} read
                    </span>
                  </button>
                )}
                {/* F2 — acknowledgement is the number that matters for requiresAck notices */}
                {a.requiresAck && audience > 0 && (
                  <button
                    className="flex items-center gap-2 mt-1 group/ack"
                    onClick={() => showStats(a)}
                    title="Open who acknowledged"
                  >
                    <div className="w-28 h-1.5 bg-gray-100 rounded-full overflow-hidden">
                      <div
                        className={`h-full rounded-full ${(a.ackCount ?? 0) >= audience ? 'bg-green-500' : 'bg-amber-400'}`}
                        style={{ width: `${Math.min(100, Math.round(((a.ackCount ?? 0) / audience) * 100))}%` }}
                      />
                    </div>
                    <span className={`text-xs group-hover/ack:underline ${(a.ackCount ?? 0) >= audience ? 'text-green-600' : 'text-amber-600'}`}>
                      Acked {a.ackCount ?? 0}/{audience}
                    </span>
                  </button>
                )}
              </div>
              <div className="mt-1 flex flex-wrap items-center justify-end gap-1.5 border-t border-gray-100 pt-2.5">
                {(a.status === 'DRAFT' || a.status === 'SCHEDULED') && <Button onClick={() => setPublishFor(a)}>Publish</Button>}
                {a.status === 'PUBLISHED' && (
                  <Button variant="ghost" onClick={() => unpublish(a)}>Unpublish</Button>
                )}
                <div className="flex flex-wrap items-center gap-1">
                  {(replyCounts[a.id] ?? 0) > 0 && (
                    <>
                      <button
                        className="text-xs text-blue-600 hover:underline"
                        onClick={() => onOpenMessages(a.id)}
                        title={`${replyCounts[a.id]} subscriber message(s) — open Messages`}
                      >
                        <NavGlyph name="chat" className="mr-1 inline-block h-4 w-4 align-[-2px]" /> {replyCounts[a.id]}
                      </button>
                      <span className="text-gray-200">·</span>
                    </>
                  )}
                  <button
                    className="text-xs text-gray-500 hover:underline"
                    onClick={() => duplicate(a)}
                    title="Copy this notice into a new draft (text and audience)"
                  >
                    ⧉ Duplicate
                  </button>
                  <span className="text-gray-200">·</span>
                  <button
                    className={`text-xs hover:underline ${a.pinnedAt ? 'text-gray-900 font-semibold' : 'text-gray-400 hover:text-gray-700'}`}
                    onClick={() => togglePin(a)}
                    title={a.pinnedAt ? 'Unpin' : 'Pin to top'}
                  >
                    <><NavGlyph name="pin" className="mr-1 inline-block h-4 w-4 align-[-2px]" />{a.pinnedAt ? 'Unpin' : 'Pin'}</>
                  </button>
                  {a.status !== 'EXPIRED' && <span className="text-gray-200">·</span>}
                  {a.status !== 'EXPIRED' && <button className="text-xs text-blue-600 hover:underline" onClick={() => openEdit(a)}>Edit</button>}
                  <span className="text-gray-200">·</span>
                  <button className="text-xs text-blue-600 hover:underline" onClick={() => showStats(a)}>Read stats</button>
                  {(a.status === 'DRAFT' || a.status === 'SCHEDULED') && (
                    <>
                      <span className="text-gray-200">·</span>
                      <button className="text-xs text-red-600 hover:underline" onClick={() => setDeleteFor(a)}>Delete</button>
                    </>
                  )}
                </div>
              </div>
            </div>
          </Card>
          );
        })}
      </div>
      )}

      {view !== 'calendar' && total > pageSize && (
        <div className="mt-4 flex flex-wrap items-center justify-between gap-2" aria-label="Announcement pages">
          <span className="text-xs text-gray-500">
            Page {page} of {pageCount} · {total} notices
          </span>
          <div className="flex flex-wrap items-center gap-1.5">
            <button type="button" disabled={page <= 1} onClick={() => goPage(page - 1)} aria-label="Previous page"
              className="min-h-11 rounded-lg border border-gray-200 px-3 text-xs font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-40 sm:min-h-9">‹ Prev</button>
            {Array.from({ length: pageCount }, (_, i) => i + 1)
              .filter((n) => n === 1 || n === pageCount || Math.abs(n - page) <= 1)
              .reduce<(number | '…')[]>((acc, n, i, arr) => { if (i > 0 && n - (arr[i - 1] as number) > 1) acc.push('…'); acc.push(n); return acc; }, [])
              .map((n, i) => n === '…' ? (
                <span key={`gap-${i}`} className="px-1 text-xs text-gray-400" aria-hidden="true">…</span>
              ) : (
                <button key={n} type="button" onClick={() => goPage(n as number)} aria-current={(n as number) === page ? 'page' : undefined}
                  className={`min-h-11 min-w-11 rounded-lg px-2 text-xs font-medium sm:min-h-9 sm:min-w-9 ${(n as number) === page ? 'bg-gray-900 text-white' : 'border border-gray-200 text-gray-700 hover:bg-gray-50'}`}>{n}</button>
              ))}
            <button type="button" disabled={page >= pageCount} onClick={() => goPage(page + 1)} aria-label="Next page"
              className="min-h-11 rounded-lg border border-gray-200 px-3 text-xs font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-40 sm:min-h-9">Next ›</button>
            <label className="ml-1 flex items-center gap-1.5 text-xs text-gray-500">
              Per page
              <Select value={String(pageSize)} onChange={(e) => pagination.onPage(1, Number(e.target.value))} aria-label="Announcements per page" className="!w-auto py-1.5 text-xs">
                {[10, 20, 50, 100].map((n) => <option key={n} value={n}>{n}</option>)}
              </Select>
            </label>
          </div>
        </div>
      )}

      {/* create / edit modal */}
      {formOpen && (
        <Modal
          title={editing ? (editing.code ? `Edit ${editing.code}` : 'Edit announcement') : 'New announcement'}
          onClose={() => setFormOpen(false)}
          error={error && !endAtFieldError ? error : null}
          xl
        >
                    {/* three steps instead of one tall scroll — the audience picker and its
              head-count sat between the message and the schedule, so nobody
              could see what they were writing and who would get it at once */}
          <div role="tablist" aria-label="Announcement sections" className="mb-4 flex flex-wrap gap-1.5">
            <FormTabButton
              id="ann-tab-content"
              controls="ann-panel-content"
              label="Content"
              active={formTab === 'content'}
              warn={!form.title || !plain(form.content) ? 'Title and message are required' : undefined}
              onClick={() => setFormTab('content')}
            />
            {!editing && (
              <FormTabButton
                id="ann-tab-audience"
                controls="ann-panel-audience"
                label="Audience"
                active={formTab === 'audience'}
                warn={countPicks(form.picks) === 0 ? 'Pick at least one recipient' : undefined}
                onClick={() => setFormTab('audience')}
              />
            )}
            <FormTabButton
              id="ann-tab-delivery"
              controls="ann-panel-delivery"
              label="Schedule & files"
              active={formTab === 'delivery'}
              onClick={() => setFormTab('delivery')}
            />
          </div>

          {/* editing has no audience step — never leave the dialog on an empty panel */}
          {(formTab === 'content' || (formTab === 'audience' && !!editing)) && (
            <div role="tabpanel" id="ann-panel-content" aria-labelledby="ann-tab-content" className="space-y-4">
              <div>
                <label htmlFor="announcement-title" className="mb-1 block text-xs font-medium text-gray-600">Title *</label>
                <Input
                  id="announcement-title"
                  placeholder="e.g. Office closed on Friday afternoon"
                  value={form.title}
                  onChange={(e) => setForm({ ...form, title: e.target.value })}
                />
              </div>
              <div>
                <div className="text-xs text-gray-500 mb-1">Message *</div>
                {/* onImageSrc omitted: the editor mints preview tickets itself (D15-16),
    so a picture already in the body previews here too. */}
<RichTextEditor value={form.content} onChange={(html) => setForm((f) => ({ ...f, content: html }))} apiRef={editorApi} links emoji fontSizes insertImage onImageFile={(f) => pasteImage(f)} />
                <div className="text-xs text-gray-400 mt-1">Bold, italic, underline, headings, lists, and alignment are supported — paste or drop a picture to insert it. Telegram shows plain text.</div>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <Select value={form.category} onChange={(e) => setForm({ ...form, category: e.target.value })}>
                  {CATEGORIES.map((c) => <option key={c} value={c}>{nice(c)}</option>)}
                </Select>
                <Select
                  value={form.priority}
                  onChange={(e) => {
                    const p = e.target.value;
                    setForm((f) => ({
                      ...f,
                      priority: p,
                      requiresAck: p === 'NORMAL' ? (ackHistoryLocked ? true : (f.priority === 'NORMAL' ? f.requiresAck : false)) : true,
                    }));
                  }}
                >
                  {PRIORITIES.map((p) => <option key={p} value={p}>{nice(p)}{p !== 'NORMAL' ? ' — requires ack' : ''}</option>)}
                </Select>
              </div>
              {form.priority === 'NORMAL' ? (
                <label htmlFor="announcement-requires-ack" className={`flex items-start gap-2.5 rounded-lg border border-gray-200 bg-gray-50/70 px-3 py-2.5 ${ackHistoryLocked ? 'cursor-not-allowed' : 'cursor-pointer'}`}>
                  <input
                    id="announcement-requires-ack"
                    type="checkbox"
                    checked={ackHistoryLocked ? true : form.requiresAck}
                    disabled={ackHistoryLocked}
                    onChange={(e) => setForm((f) => ({ ...f, requiresAck: e.target.checked }))}
                    className="mt-0.5 h-4 w-4 rounded border-gray-300 text-blue-600 focus:ring-blue-500 disabled:cursor-not-allowed disabled:opacity-60"
                  />
                  <span>
                    <span className="block text-xs font-medium text-gray-700">Require acknowledgement (show Acknowledge button)</span>
                    <span className="block text-[11px] text-gray-500">Employees press “Acknowledge…” and confirm “I acknowledge this notice”; acknowledgements are counted in Read stats. Leave unchecked for a normal read-only notice.</span>
                    {ackHistoryLocked && (
                      <span className="mt-1 block text-[11px] font-medium text-amber-700">This notice already has acknowledgements, so the Acknowledge button must stay on.</span>
                    )}
                  </span>
                </label>
              ) : (
                <p className="text-[11px] text-gray-500">Important, Urgent and Emergency announcements always show the Acknowledge button.</p>
              )}
            </div>
          )}

          {formTab === 'audience' && !editing && (
            <div role="tabpanel" id="ann-panel-audience" aria-labelledby="ann-tab-audience">
              <div className="mb-1 flex flex-wrap items-baseline gap-2">
                <span className="text-xs font-medium text-gray-600">Target audience</span>
                <span className="text-[11px] text-gray-400">who receives it, and gets the Telegram card</span>
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  aria-pressed={form.picks.ALL}
                  onClick={() => setForm((f) => ({ ...f, picks: { ...f.picks, ALL: !f.picks.ALL } }))}
                  className={`rounded-full px-3 py-1.5 text-xs font-medium transition-colors ${
                    form.picks.ALL ? 'bg-gray-900 text-white' : 'bg-gray-100 text-gray-600 hover:bg-gray-200'
                  }`}
                >
                  Everyone
                </button>
                {KINDS.map((k) => {
                  const n = form.picks[k.key].length;
                  return (
                    <button
                      key={k.key}
                      type="button"
                      aria-pressed={n > 0}
                      aria-expanded={openKind === k.key}
                      onClick={() => setOpenKind(openKind === k.key ? null : k.key)}
                      className={`rounded-full px-3 py-1.5 text-xs font-medium transition-colors ${
                        n > 0 ? 'bg-blue-600 text-white' : 'bg-gray-100 text-gray-600 hover:bg-gray-200'
                      }`}
                    >
                      {k.label}
                      {n > 0 && <span className="ml-1 text-white/70">{n}</span>}
                      <span className="ml-1 text-[10px] opacity-70">{openKind === k.key ? '▴' : '▾'}</span>
                    </button>
                  );
                })}
              </div>

              {form.picks.ALL && (
                <p className="mt-2 rounded-lg bg-gray-50 px-3 py-2 text-xs text-gray-600">
                  Everyone — every active employee, plus anyone already in the audience.
                </p>
              )}

              {openKind === 'DEPARTMENT' && (
                <div className="mt-2">
                  <Picker
                    items={org.departments.map((d) => ({ id: d.id, label: d.name }))}
                    value={form.picks.DEPARTMENT}
                    onChange={(ids) => setForm((f) => ({ ...f, picks: { ...f.picks, DEPARTMENT: ids } }))}
                    empty="No department loaded"
                  />
                </div>
              )}
              {openKind === 'BRANCH' && (
                <div className="mt-2">
                  <Picker
                    items={org.branches.map((b) => ({ id: b.id, label: b.name }))}
                    value={form.picks.BRANCH}
                    onChange={(ids) => setForm((f) => ({ ...f, picks: { ...f.picks, BRANCH: ids } }))}
                    empty="No branch loaded"
                  />
                </div>
              )}
              {openKind === 'ROLE' && (
                <div className="mt-2">
                  <Picker
                    items={ROLES.map((r) => ({ id: r, label: nice(r) }))}
                    value={form.picks.ROLE}
                    onChange={(ids) => setForm((f) => ({ ...f, picks: { ...f.picks, ROLE: ids } }))}
                  />
                </div>
              )}
              {openKind === 'EMPLOYEE' && (
                <div className="mt-2">
                  <EmployeePicker
                    users={org.users}
                    value={form.picks.EMPLOYEE}
                    onChange={(ids) => setForm((f) => ({ ...f, picks: { ...f.picks, EMPLOYEE: ids } }))}
                  />
                </div>
              )}

              <p className={`mt-1.5 text-[11px] ${countPicks(form.picks) === 0 ? 'text-amber-600' : 'text-gray-400'}`}>
                {countPicks(form.picks) === 0
                  ? 'Pick at least one group or employee — a notice with no audience cannot be published.'
                  : audienceSummary(form.picks, org)}
              </p>

              {/* the real head-count, before anything is sent */}
              <div className="mt-2 rounded-lg border border-blue-100 bg-blue-50/60 px-3 py-2 text-xs text-blue-900" aria-live="polite">
                {countPicks(form.picks) === 0 ? (
                  <span className="text-blue-700/70">Pick a group or employee to see how many people this reaches.</span>
                ) : preview ? (
                  <>
                    <div className="flex flex-wrap items-baseline gap-x-2">
                      <span>
                        <NavGlyph name="users" className="mr-1 inline-block h-4 w-4 align-[-2px]" /> <strong className="text-sm">{preview.total}</strong>{' '}
                        {preview.total === 1 ? 'person' : 'people'} will receive this
                      </span>
                      {preview.duplicates > 0 && (
                        <span className="text-[11px] text-blue-700/80">
                          · {preview.duplicates} duplicate{preview.duplicates === 1 ? '' : 's'} removed
                        </span>
                      )}
                      {previewBusy && <span className="text-[11px] text-blue-700/60">updating…</span>}
                    </div>
                    {preview.groups.length > 0 && (
                      <div className="mt-0.5 text-[11px] text-blue-700/80">
                        {preview.groups.map((g) => `${g.label} (${g.count})`).join(' · ')}
                      </div>
                    )}
                    {preview.total === 0 && (
                      <div className="mt-0.5 text-[11px] text-amber-700">
                        Nobody matches these picks — check the department has members.
                      </div>
                    )}
                  </>
                ) : (
                  <span className="text-blue-700/70">Counting recipients…</span>
                )}
              </div>
            </div>
          )}

          {formTab === 'delivery' && (
            <div role="tabpanel" id="ann-panel-delivery" aria-labelledby="ann-tab-delivery" className="space-y-4">
              {editing && (
                <div className="rounded-lg bg-gray-50 px-3 py-2 text-xs text-gray-600">
                  {editing.status === 'SCHEDULED' ? (
                    <>Scheduled to go out {fmtDate(editing.publishAt)} — “Publish now” sends it immediately.</>
                  ) : editing.status === 'PUBLISHED' ? (
                    <>Published {fmtDate(editing.publishAt)} — the send date cannot be moved afterwards.</>
                  ) : (
                    <>Still a draft — publish it from the list when you are ready.</>
                  )}
                </div>
              )}
              {editing && (
                <div className="rounded-lg bg-gray-50 px-3 py-2 text-xs text-gray-600">
                  Audience is fixed after creation:{' '}
                  <span className="font-medium">
                    {(editing.targets ?? []).map((t) => t.targetLabel).join(', ') || 'no target'}
                  </span>{' '}
                  — duplicate the notice to send it to someone else.
                </div>
              )}
              <div className="grid grid-cols-2 gap-3">
                {!editing && (
                  <div>
                    <label htmlFor="announcements-publish-at-empty-draft" className="text-xs text-gray-500">Publish at (empty = draft)</label>
                    <Input id="announcements-publish-at-empty-draft" type="datetime-local" value={form.publishAt} onChange={(e) => { setForm({ ...form, publishAt: e.target.value }); clearDateError(); }} />
                  </div>
                )}
                <div>
                  <label htmlFor="announcements-expires-at" className="text-xs text-gray-500">Expires at</label>
                  <Input id="announcements-expires-at" type="datetime-local" error={endAtFieldError} value={form.endAt} onChange={(e) => { setForm({ ...form, endAt: e.target.value }); clearDateError(); }} />
                </div>
              </div>
              {!editing && (
                <div>
                  <label className="text-xs text-gray-500">Photos &amp; documents (optional, up to {MAX_FILES} — images show in the announcement, PDFs ride along as download cards; max 5 MB each)</label>
                  <input
                    type="file"
                    multiple
                    accept="image/jpeg,image/png,image/gif,image/webp,application/pdf"
                    className="block w-full text-sm text-gray-600 file:mr-3 file:py-2 file:px-3 file:rounded-lg file:border-0 file:bg-gray-100 file:text-gray-700 file:cursor-pointer hover:file:bg-gray-200"
                    onChange={(e) => {
                      const picked = Array.from(e.target.files ?? []);
                      e.target.value = '';
                      const tooBig = picked.filter((f) => f.size > MAX_FILE_BYTES);
                      if (tooBig.length > 0) {
                        toast(`Max 5 MB each — skipped ${tooBig.map((f) => f.name).join(', ')}`);
                      }
                      const fits = picked.filter((f) => f.size <= MAX_FILE_BYTES);
                      const held = pendingFiles.length + pastQueue.current.length;
                      const leftOut = fits.slice(MAX_FILES - held);
                      if (leftOut.length > 0) {
                        toast(`Not added ${leftOut.map((f) => f.name).join(', ')} — this announcement already has ${held} of ${MAX_FILES} files (the limit). Delete a file first.`, 'error');
                      }
                      const admitted = fits.slice(0, Math.max(0, MAX_FILES - held));
                      if (admitted.length > 0) setPendingFiles((prev) => [...prev, ...admitted]);
                    }}
                  />
                  {pendingFiles.length > 0 && (
                    <div className="mt-2 space-y-1">
                      {pendingFiles.map((f, i) => (
                        <div key={`${f.name}-${i}`} className="flex items-center justify-between gap-2 text-xs bg-gray-50 rounded px-2 py-1">
                          <span className="truncate">{isImage(f.type) ? (<NavGlyph name="camera" className="mr-1 inline-block h-4 w-4 align-[-2px]" />) : (<NavGlyph name="fileText" className="mr-1 inline-block h-4 w-4 align-[-2px]" />)} {f.name} <span className="text-gray-400">({fmtSize(f.size)})</span></span>
                          <span className="flex shrink-0 items-center gap-2">
                          <button
                            type="button"
                            className="text-blue-600 hover:underline"
                            onClick={() => {
                              const type = fileMime(f);
                              const url = URL.createObjectURL(new Blob([f], { type }));
                              setPendingPreview({ file: f, url, name: f.name, type });
                            }}
                          >
                            preview
                          </button>
                          <button
                            type="button"
                            className="text-red-500 hover:underline"
                            onClick={() => setPendingFiles((prev) => prev.filter((_, j) => j !== i))}
                          >
                            remove
                          </button>
                        </span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
              {editing && existingFiles.length > 0 && (
                <AttachmentSections files={existingFiles} className="border-t border-gray-100 pt-3" />
              )}
            </div>
          )}

          <div className="mt-4 flex flex-wrap items-center justify-end gap-2 border-t border-gray-100 pt-3">
            <span className="mr-auto text-[11px] text-amber-600">{missingRequirement(form.title, plain(form.content), !!editing, form.picks)}</span>
            <Button variant="ghost" onClick={() => setFormOpen(false)}>Cancel</Button>
            <Button
              disabled={busy || !form.title || !plain(form.content) || (!editing && countPicks(form.picks) === 0) || !!endAtFieldError}
              onClick={submit}
            >
              {editing ? 'Save' : 'Create'}
            </Button>
          </div>
</Modal>
      )}

      {/* a picked file, before it is uploaded */}
      {pendingPreview && (
        <Modal
          title={pendingPreview.name}
          onClose={() => {
            URL.revokeObjectURL(pendingPreview.url);
            setPendingPreview(null);
          }}
          wide
        >
          {pendingPreview.type.startsWith('image/') ? (
            <ZoomableImage
              src={pendingPreview.url}
              alt={pendingPreview.name}
              resetKey={pendingPreview.url}
              className="h-[70vh] w-full overflow-hidden rounded-xl bg-slate-950"
              imgClassName="rounded-lg"
            />
          ) : (
            <PdfPreview file={pendingPreview.file} name={pendingPreview.name} />
          )}
        </Modal>
      )}

      {/* admin detail modal — photos first, then text, then docs (same as employee view) */}
      {detailFor && (
        <Modal title={`${detailFor.code ? `${detailFor.code} — ` : ''}${detailFor.title}`} onClose={() => setDetailFor(null)}>
          <div className="flex items-center gap-2 flex-wrap mb-3">
            <span className={`text-xs font-medium px-2 py-0.5 rounded ${STATUS_STYLE[detailFor.status]}`}>{nice(detailFor.status)}</span>
            <span className={`text-xs font-medium px-2 py-0.5 rounded ${PRIORITY_STYLE[detailFor.priority]}`}>{nice(detailFor.priority)}</span>
            {nice(detailFor.category) !== nice(detailFor.priority) && <span className="text-xs text-gray-500">{nice(detailFor.category)}</span>}
            <span className="text-xs text-gray-400">{fmtDate(detailFor.publishAt)}</span>
            <span className="ml-auto"><ShareButton id={detailFor.id} code={detailFor.code} /></span>
          </div>
          <TicketedBody className="text-sm text-gray-700 rich-content" html={detailFor.content} />
          <AttachmentSections files={detailFiles} />
        </Modal>
      )}

      {/* read stats modal — mock layout: fixed height, tabs, live filters, copy list */}
      {statsFor && (
        <ReadStatsModal
          announcement={statsFor}
          stats={stats}
          error={statsError}
          refreshing={statsRefreshing}
          onClose={() => { setStatsFor(null); setStatsRefreshing(false); }}
          onRetry={() => { void showStats(statsFor); }}
          onRefresh={() => { void showStats(statsFor, true); }}
        />
      )}

      {/* publish is one click away from reaching everyone — show what it will do (F4) */}
      {publishFor && (
        <ConfirmDialog
          title={publishFor.status === 'SCHEDULED' ? `Publish ${publishFor.code ?? 'this announcement'} now?` : `Publish ${publishFor.code ?? 'this announcement'}?`}
          description={
            <div className="space-y-2">
              <div className="font-medium text-gray-800">{publishFor.title}</div>
              <div>
                Goes to <strong>{publishFor.audienceCount ?? 0}</strong> {
                  (publishFor.audienceCount ?? 0) === 1 ? 'person' : 'people'
                }{' '}
                ({(publishFor.targets ?? []).map((t) => t.targetLabel).join(', ') || 'no target'}) — in-app notification
                plus a Telegram card to every bound chat.
              </div>
              {publishFor.requiresAck ? (
                <div className="text-amber-700 bg-amber-50 rounded-lg px-3 py-2">
                  Subscribers must <strong>acknowledge</strong> this notice{publishFor.priority === 'NORMAL' ? '.' : ` (${nice(publishFor.priority)}).`}
                </div>
              ) : (
                <div className="text-gray-500">Everyone can read it; no acknowledgement is asked for.</div>
              )}
              {publishFor.status === 'SCHEDULED' && (
                <div className="text-gray-500">It was scheduled for {fmtDate(publishFor.publishAt)} — publishing now sends it immediately.</div>
              )}
            </div>
          }
          confirmLabel="Publish now"
          onConfirm={async () => { await publish(publishFor); }}
          onClose={() => setPublishFor(null)}
        />
      )}

      {deleteFor && (
        <ConfirmDialog
          title="Delete announcement"
          description={deleteFor.code ? `Delete draft ${deleteFor.code} "${deleteFor.title}"? This cannot be undone.` : `Delete draft "${deleteFor.title}"? This cannot be undone.`}
          confirmLabel="Delete"
          onConfirm={doDelete}
          onClose={() => setDeleteFor(null)}
        />
      )}
    </>
  );
}

export default function Announcements() {
  const canManage = hasPermission('announcements.manage');
  const canMessages = hasPermission('messages.read');
  const navigate = useNavigate();

  const [items, setItems] = useState<Announcement[]>([]);
  const [mine, setMine] = useState<Announcement[]>([]);
  // admin list pagination (server-side, bounded page from /announcements)
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(10);
  const [total, setTotal] = useState(0);
  const adminPageRef = useRef({ page: 1, pageSize: 10 });
  const onAdminPage = useCallback((nextPage: number, nextPageSize: number) => {
    adminPageRef.current = { page: nextPage, pageSize: nextPageSize };
    setPage(nextPage);
    setPageSize(nextPageSize);
  }, []);
  // list filters run on the server over ALL announcements (not just this page)
  const [adminQuery, setAdminQuery] = useState({ status: 'ALL', priority: 'ALL', q: '' });
  const adminQueryRef = useRef(adminQuery);
  const [statusCounts, setStatusCounts] = useState<Record<string, number> | null>(null);
  const onAdminFilters = useCallback((f: { status: string; priority: string; q: string }) => {
    const cur = adminQueryRef.current;
    if (cur.status === f.status && cur.priority === f.priority && cur.q === f.q) return;
    adminQueryRef.current = f;
    setAdminQuery(f);
    adminPageRef.current = { page: 1, pageSize: adminPageRef.current.pageSize };
    setPage(1);
  }, []);
  // calendar needs every matching notice, not one page — loaded lazily on demand
  const [wantCalendar, setWantCalendar] = useState(false);
  const [calendarItems, setCalendarItems] = useState<Announcement[]>([]);
  const [calendarLoading, setCalendarLoading] = useState(false);
  useEffect(() => {
    if (!canManage || !wantCalendar) return;
    let cancelled = false;
    setCalendarLoading(true);
    const params: Record<string, string> = {};
    if (adminQuery.status !== 'ALL') params.status = adminQuery.status;
    if (adminQuery.priority !== 'ALL') params.priority = adminQuery.priority;
    if (adminQuery.q) params.q = adminQuery.q;
    fetchAll<Announcement & { _count?: { reads: number } }>('/announcements', params)
      .then((all) => {
        if (!cancelled) setCalendarItems(all.map((x) => ({ ...x, readCount: x._count?.reads })));
      })
      .catch(() => { if (!cancelled) setCalendarItems([]); })
      .finally(() => { if (!cancelled) setCalendarLoading(false); });
    return () => { cancelled = true; };
  }, [canManage, wantCalendar, adminQuery]);
  const [error, setError] = useState('');
  const [replyCounts, setReplyCounts] = useState<Record<string, number>>({});

  /** Tab badge + per-notice reply counts (they share one call). */
  const threadsLatest = useLatestRequest();
  const loadThreads = useCallback(() => {
    if (!canMessages) return;
    const still = threadsLatest.begin();
    api<ThreadsResponse>('/messages/threads')
      .then((r) => {
        if (still()) setReplyCounts(Object.fromEntries(r.threads.map((t) => [t.announcementId, t.total])));
      })
      .catch(() => { /* the tab still works; the list shows its own error */ });
  }, [canMessages, threadsLatest]);
  useEffect(loadThreads, [loadThreads]);
  useLiveReload(['message.new'], loadThreads);
  useEffect(() => {
    if (!canMessages) return;
    const t = setInterval(loadThreads, 15000); // fallback while the stream is down
    return () => clearInterval(t);
  }, [canMessages, loadThreads]);

  const loadLatest = useLatestRequest();
  const load = useCallback(() => {
    const still = loadLatest.begin();
    if (canManage) {
      const { page: p, pageSize: ps } = adminPageRef.current;
      const { status, priority, q } = adminQueryRef.current;
      const qs = new URLSearchParams({ page: String(p), pageSize: String(ps) });
      if (status !== 'ALL') qs.set('status', status);
      if (priority !== 'ALL') qs.set('priority', priority);
      if (q) qs.set('q', q);
      api<{ items: Array<Announcement & { _count?: { reads: number } }>; total: number; statusCounts?: Record<string, number> }>(
        `/announcements?${qs.toString()}`,
      )
        .then((r) => {
          if (!still()) return;
          setTotal(r.total);
          if (r.statusCounts) setStatusCounts(r.statusCounts);
          setItems(r.items.map((x) => ({ ...x, readCount: x._count?.reads })));
        })
        .catch((e) => { if (still()) setError(e.message); });
    } else {
      // walk every server page so notices past the first page still appear
      fetchAll<Announcement>('/announcements/mine')
        .then((r) => { if (still()) setMine(r); })
        .catch((e) => { if (still()) setError(e.message); });
    }
  }, [canManage, loadLatest, adminQuery]);
  useEffect(load, [load]);
  useEffect(() => { load(); }, [page, pageSize, load]);

  return (
    <div>
      <PageHeader title="Announcements" subtitle="Company and office notices (Plan §18)" />

      {error && <div className="text-sm text-red-600 bg-red-50 rounded-lg px-3 py-2 mb-4">{error}</div>}

      {canManage ? (
        <AdminAnnouncements
          items={items}
          reload={load}
          replyCounts={replyCounts}
          onOpenMessages={(id) => navigate(`/messages?ann=${id}`)}
          pagination={{ page, pageSize, total, onPage: onAdminPage }}
          statusCounts={statusCounts}
          onFiltersChange={onAdminFilters}
          calendarItems={calendarItems}
          calendarLoading={calendarLoading}
          onViewChange={setWantCalendar}
        />
      ) : (
        <EmployeeAnnouncements items={mine} reload={load} />
      )}
    </div>
  );
}
