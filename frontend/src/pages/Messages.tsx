import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { api, getUser, hasPermission, hasRole, refreshSession } from '../api';
import { PageLoader } from '../components/ui';
import { toast } from '../components/Toast';
import { useLiveReload } from '../hooks/useLiveReload';
import { useLatestRequest } from '../util/latestRequest';
import { fmtDate, fmtTime } from '../util/yangonTime';
import { NavGlyph } from '../components/NavIcons';
import { TicketImg, TicketLink } from '../components/TicketMedia';

/**
 * The Messages inbox (plan §7–§8 / P5) — the only inbox in the app.
 *
 * Three buckets the API exposes, side by side with the transcript:
 *   • All messages    — every stored subscriber message;
 *   • Direct messages — what people wrote to the bot (no announcement);
 *   • Vehicle trips   — what a trip flow consumed (odometer, ETA, reject…);
 * plus one thread per notice that has replies, reachable by `?ann=<id>`.
 *
 * The caption path writes rows from Telegram; this page lists them, sets the read
 * flag, and — for a direct message or an announcement thread — answers them.
 * Vehicle trips stay read-only: an armed flow is waiting for the driver's next
 * answer in that chat, so an admin reply there would be read as one.
 */

/** One announcement thread (or a bucket) as `GET /messages/threads` returns it. */
export interface ThreadRow {
  announcementId: string;
  code: string | null;
  title: string;
  status: string | null;
  publishAt: string | null;
  requiresAck: boolean;
  total: number;
  unread: number;
  lastAt: string | null;
}
export interface Bucket {
  total: number;
  unread: number;
  lastAt: string | null;
}
/** One person in the mock chat list: `GET /messages/conversations`. */
export interface ConversationRow {
  chatId: string;
  kind: 'user' | 'driver';
  partnerId: string;
  name: string;
  subtitle: string | null;
  linked: boolean;
  preview: string;
  lastAt: string;
  total: number;
  unread: number;
}

export interface ThreadsResponse {
  conversations?: ConversationRow[];
  /** messages the subscriber wrote to the bot, not tied to a notice */
  general: Bucket;
  /** messages a vehicle-trip flow consumed (odometer, ETA, reject reason, …) */
  trips: Bucket;
  threads: ThreadRow[];
}

/** A subscriber message as `GET /messages` returns it. */
export interface MessageRow {
  id: string;
  chatId: string;
  messageId: string | null;
  replyToMessageId: string | null;
  mediaGroupId: string | null;
  sender: { userId: string | null; driverId: string | null; name: string | null; department: string | null; linked: boolean };
  kind: 'TEXT' | 'PHOTO' | 'DOCUMENT';
  text: string | null;
  photo: { fileId: string; width: number | null; height: number | null } | null;
  documentName: string | null;
  announcementId: string | null;
  handledBy: string;
  state: 'NEW' | 'READ';
  /** IN = the subscriber wrote it; OUT = an admin answered from this page */
  direction?: 'IN' | 'OUT';
  readAt: string | null;
  receivedAt: string;
  ackAt: string | null;
  /**
   * The trip this message belongs to — resolved from the driver's assignment
   * when it arrived. An odometer reading is just a number on its own, so the
   * bubble shows the car and the request number behind it.
   */
  trip: { requestId: string; docNumber: string; vehicleNo: string | null } | null;
}

/** An AMS user or driver whose Telegram chat a new direct message can be sent to. */
export interface Recipient {
  kind: 'user' | 'driver';
  id: string;
  name: string;
  username: string | null;
  chatId: string;
  telegramUsername: string | null;
  subtitle: string | null;
}

const BUCKETS = [
  {
    key: 'all',
    label: 'All messages',
    short: 'All',
    desc: 'Everything in your inbox',
    title: 'All Messages',
    sub: 'Everything the bot has received',
    icon: 'M3 6.5A1.5 1.5 0 0 1 4.5 5h15A1.5 1.5 0 0 1 21 6.5v11A1.5 1.5 0 0 1 19.5 19h-15A1.5 1.5 0 0 1 3 17.5zM3.6 6.2 12 12.6l8.4-6.4',
  },
  {
    key: 'direct',
    label: 'Direct messages',
    short: 'Direct',
    desc: 'Written to the bot',
    title: 'Direct Messages',
    sub: 'Written to the bot — not tied to a notice or a trip',
    icon: 'M21 11.5a8.4 8.4 0 0 1-9 8.4 9.9 9.9 0 0 1-3.9-.8L3 21l1.9-4.6a8.2 8.2 0 0 1-1-3.9 8.4 8.4 0 0 1 8.4-8.4h.5A8.4 8.4 0 0 1 21 11.5z',
  },
  {
    key: 'trips',
    label: 'Vehicle trips',
    short: 'Trips',
    desc: 'Answered by the trip flow',
    title: 'Vehicle Trips',
    sub: 'Messages a trip flow consumed',
    icon: 'M5 17h14l-1.6-2.4V9a5.4 5.4 0 0 0-10.8 0v5.6zM5 17a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2M9.5 19.5h5',
  },
] as const;

type BucketKey = (typeof BUCKETS)[number]['key'];
type View =
  | { kind: 'bucket'; key: BucketKey }
  | { kind: 'thread'; id: string }
  | { kind: 'partner'; chatId: string };

/** The inbox slices the old Announcements tab offered, now as one chip row. */
type Filter = 'ALL' | 'NEW' | 'NOT_ACKED' | 'REPLIES';
interface Chip {
  key: Filter;
  label: string;
  hint: string;
}
const CHIP_ALL: Chip = { key: 'ALL', label: 'All', hint: 'Every stored message in this view' };
const CHIP_NEW: Chip = { key: 'NEW', label: 'New', hint: 'Not read yet' };
/**
 * A chip only appears where it can match: "Not acked" and "Announcement
 * replies" mean something inside a notice thread, while on Direct or Trips they
 * could only ever produce an empty list.
 */
const BUCKET_CHIPS: Chip[] = [CHIP_ALL, CHIP_NEW];
const VIEW_CHIPS: Record<BucketKey | 'thread' | 'partner', Chip[]> = {
  all: BUCKET_CHIPS,
  direct: BUCKET_CHIPS,
  trips: BUCKET_CHIPS,
  partner: BUCKET_CHIPS,
  thread: [
    CHIP_ALL,
    CHIP_NEW,
    { key: 'NOT_ACKED', label: 'Not acked', hint: 'Sender has not acknowledged the notice' },
    { key: 'REPLIES', label: 'Announcement replies', hint: 'Sent with Telegram Reply to a notice card' },
  ],
};

/** The wire filters behind a chip + the search box; shared by page 1 and "Load older". */
function applyFilters(p: URLSearchParams, filter: Filter, searchTerm: string) {
  if (searchTerm) p.set('q', searchTerm);
  if (filter === 'NEW') p.set('state', 'NEW');
  if (filter === 'NOT_ACKED') p.set('ack', 'pending');
  if (filter === 'REPLIES') p.set('handledBy', 'ANNOUNCEMENT_REPLY');
  return p;
}

// One page of a transcript, not a whole mailbox: "Load older" asks for the next
// slice, so a chat with thousands of rows still opens fast.
const PAGE_SIZE = 50;

interface Group {
  key: string;
  sender: MessageRow['sender'];
  messages: MessageRow[];
}
interface Day {
  key: string;
  label: string;
  groups: Group[];
}

/** "Today" / "Yesterday" / "17 Nov 2026", always in office time. */
function dayLabel(iso: string): string {
  const d = fmtDate(iso);
  if (d === fmtDate(Date.now())) return 'Today';
  if (d === fmtDate(Date.now() - 864e5)) return 'Yesterday';
  return d;
}

/** Oldest first, split by calendar day, then by a run of one sender. */
function buildDays(items: MessageRow[]): Day[] {
  const days: Day[] = [];
  for (const m of items) {
    const dateKey = fmtDate(m.receivedAt);
    let day = days[days.length - 1];
    if (!day || day.key !== dateKey) {
      day = { key: dateKey, label: dayLabel(m.receivedAt), groups: [] };
      days.push(day);
    }
    // an unknown sender still groups by chat, so one stranger is one run, not one per message
    const senderKey = m.sender.userId ?? m.sender.driverId ?? m.sender.name ?? m.chatId;
    let group = day.groups[day.groups.length - 1];
    if (!group || group.key !== senderKey) {
      group = { key: senderKey, sender: m.sender, messages: [] };
      day.groups.push(group);
    }
    group.messages.push(m);
  }
  return days;
}

const AVATAR_COLORS = [
  'bg-rose-100 text-rose-700',
  'bg-emerald-100 text-emerald-700',
  'bg-sky-100 text-sky-700',
  'bg-amber-100 text-amber-700',
  'bg-violet-100 text-violet-700',
  'bg-slate-200 text-slate-600',
];

/** Stable colour per person — the same sender keeps the same avatar all day. */
function avatarColor(seed: string): string {
  let h = 0;
  for (let i = 0; i < seed.length; i++) h = (h * 31 + seed.charCodeAt(i)) % 9973;
  return AVATAR_COLORS[h % AVATAR_COLORS.length];
}

const initial = (name: string | null) => (name?.trim()?.[0] ?? '?').toUpperCase();

/** Grow a composer textarea with its content (mock auto-resize), capped so the
 *  transcript keeps most of the screen. */
function autoGrow(el: HTMLTextAreaElement | null) {
  if (!el) return;
  el.style.height = 'auto';
  el.style.height = `${Math.min(el.scrollHeight, 128)}px`;
}

const MAX_ATTACH_BYTES = 5 * 1024 * 1024;

/** One attach upload (photo or document) with the composer caption, if any. */
async function uploadFile(
  path: string,
  file: File,
  caption: string,
  recipient?: Recipient,
): Promise<void> {
  const fd = new FormData();
  fd.append('file', file);
  if (caption.trim()) fd.append('caption', caption.trim());
  if (recipient) {
    if (recipient.kind === 'driver') fd.append('driverId', recipient.id);
    else fd.append('userId', recipient.id);
  }
  const token = localStorage.getItem('ams_token');
  const res = await fetch(`/api${path}`, {
    method: 'POST',
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    body: fd,
  });
  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as { message?: string | string[] };
    const msg = Array.isArray(data.message) ? data.message.join(', ') : data.message;
    throw new Error(msg ?? `Telegram did not accept the file (${res.status})`);
  }
}

function UnreadDot() {
  return <span className="inline-block h-2 w-2 shrink-0 rounded-full bg-[#4f46e5]" aria-hidden="true" />;
}

function Bubble({
  m,
  unread,
  onRead,
  onReply,
  selected,
  focused,
  onFocusBubble,
  onPhotoError,
  deadPhoto,
}: {
  m: MessageRow;
  unread: boolean;
  onPhotoError?: (messageId: string) => void;
  /** Telegram no longer has this photo (load kept failing) — show a label, not a broken image */
  deadPhoto?: boolean;
  onRead: (m: MessageRow) => void;
  /** set only where an answer can land in this chat (direct message / notice thread) */
  onReply?: (m: MessageRow) => void;
  /** this exact message is the one the composer answers */
  selected?: boolean;
  /** the roving tab stop: only one bubble is in the tab order at a time */
  focused: boolean;
  onFocusBubble: (id: string) => void;
}) {
  // an <img>/<a> cannot send a header — each element mints its own short-lived
  // single-use ticket instead of putting the session JWT in the URL
  const photoPath = `/api/messages/${m.id}/photo`;
  const out = m.direction === 'OUT';
  // the server masks the password line of a login template before storing it;
  // say so on the row instead of leaving a quietly shortened message
  const loginMasked = !!m.text && m.text.startsWith('🔐 AMS — login details');
  // the thumbnail is only a preview: a dashboard photo has to be readable, and
  // opening a new tab for it lost the transcript. Escape (capture phase, so the
  // page's own shortcuts stay quiet) or a click on the backdrop closes it.
  const [lightbox, setLightbox] = useState(false);
  const [actualSize, setActualSize] = useState(false);
  useEffect(() => {
    if (!lightbox) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      setLightbox(false);
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [lightbox]);
  const copyText = async () => {
    if (!m.text) return;
    try {
      await navigator.clipboard.writeText(m.text);
    } catch {
      // clipboard API needs a secure context; fall back to the legacy path
      const ta = document.createElement('textarea');
      ta.value = m.text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      let ok = false;
      try {
        ok = document.execCommand('copy');
      } catch {
        ok = false;
      }
      ta.remove();
      if (!ok) {
        toast('Could not copy this message', 'error');
        return;
      }
    }
    toast('Copied');
  };
  const isFile = m.kind !== 'TEXT';
  // Photo/document bubbles usually have no caption to copy, so copy their
  // file name/label instead of hiding Copy entirely.
  const copyValue = m.text ?? (m.kind === 'DOCUMENT' ? m.documentName : null) ?? (m.kind === 'PHOTO' ? `Photo from ${m.sender.name ?? 'subscriber'}` : null);
  const copyAny = async () => {
    if (!copyValue) return;
    try {
      await navigator.clipboard.writeText(copyValue);
    } catch {
      const ta = document.createElement('textarea');
      ta.value = copyValue;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      let ok = false;
      try { ok = document.execCommand('copy'); } catch { ok = false; }
      ta.remove();
      if (!ok) { toast('Could not copy this message', 'error'); return; }
    }
    toast(isFile && !m.text ? 'File name copied' : 'Copied');
  };
  // Download through a fresh media ticket (the same proof TicketLink mints),
  // then click a temporary anchor with a download name.
  const downloadFile = async () => {
    try {
      const res = await api<{ url: string }>('/auth/media-ticket', {
        method: 'POST',
        body: { path: photoPath },
      });
      const a = document.createElement('a');
      a.href = res.url;
      a.download = m.documentName ?? `photo-${m.id}.jpg`;
      document.body.appendChild(a);
      a.click();
      a.remove();
    } catch {
      toast('Could not download this file', 'error');
    }
  };

  return (
    <div className={`group relative flex ${out ? 'justify-end' : ''}`}>
    <div
      id={`message-${m.id}`}
      tabIndex={focused ? 0 : -1}
      onFocus={() => onFocusBubble(m.id)}
      className={`min-w-0 max-w-[85%] border px-4 py-3.5 text-[14px] leading-relaxed break-words shadow-sm sm:max-w-[70%] ${
        out
          ? 'border-[#4f46e5] bg-[#4f46e5] text-white'
          : unread
            ? 'border-indigo-100 bg-indigo-50 text-slate-700'
            : 'border-slate-200/80 bg-[#f1f5f9] text-slate-700'
      } ${unread ? 'cursor-pointer' : ''} ${selected ? 'ring-2 ring-indigo-500 ring-offset-1' : ''}`}
      style={{ borderRadius: out ? '16px 2px 16px 16px' : '2px 16px 16px 16px' }}
      // one click reads this message only — the bucket-wide clear keeps its own button
      onClick={unread ? () => onRead(m) : undefined}
      onKeyDown={
        unread
          ? (e) => {
              // Enter is the transcript shortcut (J/K/Enter); Space is the
              // button-like one, kept here so both keys still work
              if (e.key === ' ') {
                e.preventDefault();
                onRead(m);
              }
            }
          : undefined
      }
      role={unread ? 'button' : undefined}
      title={unread ? 'Mark this message read' : undefined}
    >
      {m.text && <p className="m-0 whitespace-pre-wrap break-words">{m.text}</p>}
      {m.kind === 'PHOTO' && (
        <>
          <button
            type="button"
            onClick={() => {
              setActualSize(false);
              setLightbox(true);
            }}
            className={`group/photo relative block w-full max-w-[300px] cursor-zoom-in overflow-hidden rounded-[10px] border border-slate-200 leading-none ${
              m.text ? 'mt-3' : ''
            }`}
            aria-label={`Open photo from ${m.sender.name ?? 'subscriber'} larger`}
          >
            {deadPhoto ? (
              <span className="block w-full px-3 py-4 text-center text-xs text-slate-400">Photo no longer available</span>
            ) : (
              <TicketImg
                path={photoPath}
                onError={() => onPhotoError?.(m.id)}
                alt={`Photo from ${m.sender.name ?? 'subscriber'}`}
                className="block h-auto w-full"
                loading="lazy"
              />
            )}
            <span
              aria-hidden="true"
              className="absolute bottom-1.5 right-1.5 rounded-full bg-slate-900/60 px-2 py-0.5 text-[10px] font-semibold text-white opacity-0 transition-opacity group-hover/photo:opacity-100 group-focus/photo:opacity-100"
            >
              Zoom
            </span>
          </button>
          {lightbox && (
            <div
              className="fixed inset-0 z-[70] flex flex-col bg-slate-900/90 p-3 sm:p-6"
              role="dialog"
              aria-modal="true"
              aria-label={`Photo from ${m.sender.name ?? 'subscriber'}`}
              onClick={() => setLightbox(false)}
            >
              <div className="mb-2 flex items-center gap-2 text-white">
                <span className="min-w-0 truncate text-xs font-medium sm:text-sm">
                  Photo from {m.sender.name ?? 'subscriber'} · {fmtTime(m.receivedAt)}
                </span>
                <div className="ml-auto flex shrink-0 items-center gap-1.5">
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      setActualSize((v) => !v);
                    }}
                    aria-pressed={actualSize}
                    className="rounded-full border border-white/30 px-2.5 py-1 text-[11px] font-semibold text-white/90 hover:bg-white/10"
                  >
                    {actualSize ? 'Fit to screen' : 'Actual size'}
                  </button>
                  <TicketLink
                    path={photoPath}
                    target="_blank"
                    rel="noreferrer"
                    onClick={(e) => e.stopPropagation()}
                    className="rounded-full border border-white/30 px-2.5 py-1 text-[11px] font-semibold text-white/90 hover:bg-white/10"
                  >
                    Open original
                  </TicketLink>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      setLightbox(false);
                    }}
                    aria-label="Close photo"
                    className="grid h-8 w-8 place-items-center rounded-full text-white/90 hover:bg-white/10"
                  >
                    <NavGlyph name="x" className="h-4 w-4" />
                  </button>
                </div>
              </div>
              <div className="min-h-0 flex-1 overflow-auto">
                <TicketImg
                  path={photoPath}
                  alt={`Photo from ${m.sender.name ?? 'subscriber'}`}
                  onClick={(e) => e.stopPropagation()}
                  className={
                    actualSize
                      ? 'block max-w-none cursor-zoom-out'
                      : 'm-auto block max-h-full max-w-full cursor-zoom-in object-contain'
                  }
                />
              </div>
              <p className="mt-2 text-center text-[11px] text-white/60">Esc or click outside to close</p>
            </div>
          )}
        </>
      )}
      {m.kind === 'DOCUMENT' && (
        <TicketLink
          path={photoPath}
          className="mt-2 inline-flex max-w-full items-center gap-2 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs font-medium text-slate-700"
        >
          <span aria-hidden="true"><NavGlyph name="fileText" className="h-4 w-4" /></span>
          <span className="truncate">{m.documentName ?? 'Document'}</span>
        </TicketLink>
      )}
      {loginMasked && (
        <span className="mt-2 inline-flex items-center gap-1 rounded-full border border-amber-200 bg-amber-50 px-2 py-0.5 text-[11px] font-semibold text-amber-700">
          <NavGlyph name="lock" className="h-3.5 w-3.5 shrink-0" />
          password masked · sent once
        </span>
      )}
      {(m.handledBy !== 'GENERAL' && m.handledBy !== 'ANNOUNCEMENT_REPLY') || m.trip ? (
        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          {m.handledBy !== 'GENERAL' && m.handledBy !== 'ANNOUNCEMENT_REPLY' && (
            <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[11px] font-medium text-slate-500">
              {m.handledBy.toLowerCase().replace(/_/g, ' ')}
            </span>
          )}
          {m.trip && (
            // the number in the bubble means nothing on its own — name the car
            // and the request, and make the chip the way into the trip
            <Link
              to={`/requests/${m.trip.requestId}`}
              className="inline-flex max-w-full items-center gap-1 rounded-full border border-indigo-200 bg-indigo-50 px-2 py-0.5 text-[11px] font-semibold text-[#4f46e5] hover:bg-indigo-100"
              title={`Open trip ${m.trip.docNumber}`}
            >
              <NavGlyph name="car" className="h-3.5 w-3.5 shrink-0" />
              <span className="truncate">
                {m.trip.vehicleNo ? `${m.trip.vehicleNo} · ` : ''}
                {m.trip.docNumber}
              </span>
            </Link>
          )}
        </div>
      ) : null}
      {/* The group header only knows the newest time, so each bubble carries its
          own — always on a phone, on hover/focus where there is a pointer. */}
      <span
        className={`mt-1.5 block text-[10px] leading-none ${out ? 'text-right text-indigo-100/80' : 'text-slate-400'} sm:opacity-0 sm:transition-opacity sm:group-hover:opacity-100 sm:group-focus-within:opacity-100`}
        title={new Date(m.receivedAt).toLocaleString()}
      >
        {out ? (
          <>
            sent {fmtTime(m.receivedAt)}
            {m.readAt ? (
              <span aria-label="Read" title="Read" className="ml-1 font-bold">✓✓</span>
            ) : (
              <span aria-label="Sent" className="ml-1">✓</span>
            )}
          </>
        ) : (
          fmtTime(m.receivedAt)
        )}
      </span>
    </div>
      {/* One reply control per incoming bubble, in a hover toolbar — the ghost
          icon that used to float beside the bubble never said what it did. A
          phone has no hover, so the toolbar is always visible below `sm`. */}
      {((onReply && !out) || !!m.text || m.kind !== 'TEXT') && (
        <div className="absolute -top-3 right-2 z-10 flex items-center gap-1 rounded-full border border-slate-200 bg-white px-1 py-0.5 text-[11px] font-semibold text-slate-600 shadow-sm sm:invisible sm:group-focus-within:visible sm:group-hover:visible">
          {onReply && !out && (
          <button
            type="button"
            onClick={() => onReply(m)}
            aria-pressed={selected}
            title={`Reply to this message from ${m.sender.name ?? 'this subscriber'} (R)`}
            className={`inline-flex items-center gap-1 rounded-full px-2 py-1 transition-colors hover:bg-blue-50 hover:text-blue-700 ${
              selected ? 'bg-[#4f46e5] text-white hover:bg-[#4f46e5] hover:text-white' : ''
            }`}
          >
            <svg
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
              className="h-3.5 w-3.5"
            >
              <path d="M9 14 4 9l5-5M4 9h9a7 7 0 0 1 7 7v3" />
            </svg>
            Reply
          </button>
            )}
          {copyValue && (
            <button
              type="button"
              onClick={() => void copyAny()}
              title="Copy this message"
              className="inline-flex items-center gap-1 rounded-full px-2 py-1 transition-colors hover:bg-indigo-50 hover:text-[#4f46e5]"
            >
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true" className="h-3.5 w-3.5"><rect x="9" y="9" width="12" height="12" rx="2" /><path d="M5 15V5a2 2 0 0 1 2-2h10" /></svg>
              Copy
            </button>
          )}
          {isFile && !deadPhoto && (
            <button
              type="button"
              onClick={() => void downloadFile()}
              title="Download this file"
              className="inline-flex items-center gap-1 rounded-full px-2 py-1 transition-colors hover:bg-emerald-50 hover:text-emerald-700"
            >
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="h-3.5 w-3.5"><path d="M12 3v12m0 0 4-4m-4 4-4-4M4 21h16" /></svg>
              Download
            </button>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * What a login link may point at.
 *
 * `Settings → Telegram → AMS web URL` is canonical — it is the address the
 * recipient types in their own browser. A loopback value is a developer's
 * leftover, not something to send, and with nothing saved the fallback is this
 * host: `:8030` is only the testing mirror of production on the same machine,
 * so the port is dropped there (a production build already runs on :80).
 */
const ENV_LABEL =
  ((import.meta as unknown as { env?: Record<string, string | undefined> }).env?.VITE_ENV_LABEL) ?? '';

function fallbackLoginUrl(): string {
  const { protocol, hostname, port } = window.location;
  return `${protocol}//${hostname}${port && ENV_LABEL === 'Testing' ? '' : port}`;
}

function loginUrlDefault(saved?: string): string {
  const url = (saved ?? '').trim().replace(/\/$/, '');
  const usable =
    /^https?:\/\/\S+$/i.test(url) && !/^https?:\/\/(localhost|127\.0\.0\.1)(?::|\/|$)/i.test(url);
  return usable ? url : fallbackLoginUrl();
}

export default function Messages() {
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const annParam = searchParams.get('ann');
  const chatParam = searchParams.get('chat');

  const [threads, setThreads] = useState<ThreadsResponse | null>(null);
  const [items, setItems] = useState<MessageRow[]>([]);
  const [total, setTotal] = useState(0);
  const [unread, setUnread] = useState(0);
  const [view, setView] = useState<View>(
    annParam
      ? { kind: 'thread', id: annParam }
      : chatParam
        ? { kind: 'partner', chatId: chatParam }
        : { kind: 'bucket', key: 'direct' },
  );
  const [filter, setFilter] = useState<Filter>('ALL');
  const [search, setSearch] = useState('');
  // typing must not fire a request per keystroke — the list waits for a pause
  const [searchTerm, setSearchTerm] = useState('');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [tick, setTick] = useState(0);
  const [page, setPage] = useState(1);
  // `page` state alone goes stale in loadOlder: a quiet 20s refresh reloads
  // page 1 but never resets `page`, so the next "older" fetch asked for page 4
  // and got nothing back. Keep the next page in a ref both paths maintain.
  const pageRef = useRef(1);
  const olderBusyRef = useRef(false);
  const [olderBusy, setOlderBusy] = useState(false);
  const [replyText, setReplyText] = useState('');
  // Attach button + drag-and-drop onto the transcript: one file at a time,
  // sent with the composer text as its caption (photo if it is an image).
  const [attachOpen, setAttachOpen] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [fileBusy, setFileBusy] = useState(false);
  const [newSearch, setNewSearch] = useState('');
  const [sending, setSending] = useState(false);
  // A new direct chat has no stored message to quote, so it needs its own
  // recipient and template. Only SYSTEM_ADMIN gets the login-details template
  // (the server checks the same role before it composes the message).
  const [recipients, setRecipients] = useState<Recipient[]>([]);
  const [to, setTo] = useState('');
  const [composeMode, setComposeMode] = useState<'MESSAGE' | 'LOGIN'>('MESSAGE');
  const [loginUrl, setLoginUrl] = useState(() => fallbackLoginUrl());
  const [loginPassword, setLoginPassword] = useState('');
  const [newText, setNewText] = useState('');
  const [newSending, setNewSending] = useState(false);
  // sending a password is irreversible, so the first Send only opens a review
  // step; nothing leaves the browser until the second, deliberate press
  const [confirmLogin, setConfirmLogin] = useState(false);
  const sysAdmin = hasRole(getUser(), 'SYSTEM_ADMIN');
  // The message the admin picked, stamped with the bucket+filter it was picked in:
  // a pick from another view simply stops matching, so nothing has to clear it.
  const [picked, setPicked] = useState<{ scope: string; message: MessageRow } | null>(null);
  // roving focus for J/K: one bubble carries the tab stop, the rest are -1
  const [focusId, setFocusId] = useState<string | null>(null);
  // "New message" (pick a person, or send login details) is its own dialog: the
  // inline composer always answers the transcript on screen.
  const [newOpen, setNewOpen] = useState(false);
  const replyRef = useRef<HTMLTextAreaElement | null>(null);
  const newDialogRef = useRef<HTMLDivElement | null>(null);
  const [canReply, setCanReply] = useState(() => hasPermission('messages.reply'));
  const bodyRef = useRef<HTMLDivElement | null>(null);
  // set before "load older" so the extra slice does not yank the transcript to the end
  const keepScroll = useRef<{ height: number; top: number } | null>(null);
  // every Bubble mounts its own TicketImg, and TicketImg remints a ticket when
  // an <img> errors (its ticket expired). A photo Telegram no longer has 404s
  // forever, so that retry looped forever per dead photo. Mint once per
  // message id here: a handed-down ticket is reused, and reminting is capped.
  const photoTried = useRef(new Map<string, number>());
  const [deadPhotos, setDeadPhotos] = useState<Set<string>>(new Set());
  // a background refresh (live signal / poll) must not blank the transcript and
  // put the spinner back, and must not drag a reader who scrolled up to the end
  const softRef = useRef(false);
  const noScrollRef = useRef(false);
  // mock three-pane layout: the conversation list can be dragged wider/narrower
  // on desktop (kept in a ref-free state so no loader effect depends on it)
  const [listW, setListW] = useState<number>(() => {
    const v = Number(localStorage.getItem('ams-msg-list-w'));
    return v >= 260 && v <= 600 ? v : 340;
  });
  // mobile (<768px) shows one pane at a time: list first, chat after picking one
  const [mobileChat, setMobileChat] = useState(false);
  const [soundOn, setSoundOn] = useState(() => localStorage.getItem('ams-msg-sound') !== 'off');
  const audioRef = useRef<AudioContext | null>(null);
  const playBeep = useCallback(() => {
    try {
      audioRef.current ??= new (window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext)();
      const ctx = audioRef.current;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.frequency.value = 880;
      gain.gain.setValueAtTime(0.07, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.18);
      osc.connect(gain).connect(ctx.destination);
      osc.start();
      osc.stop(ctx.currentTime + 0.2);
    } catch {
      // no audio (autoplay policy / no device) — the toast already says it
    }
  }, []);
  const toggleSound = () => {
    const next = !soundOn;
    setSoundOn(next);
    localStorage.setItem('ams-msg-sound', next ? 'on' : 'off');
    if (next) playBeep();
  };
  /** Drag the divider between the list and the transcript (260–600px, mock range). */
  const startResize = (e: ReactPointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    const startX = e.clientX;
    const startW = listW;
    const move = (ev: PointerEvent) => {
      setListW(Math.min(600, Math.max(260, startW + ev.clientX - startX)));
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      setListW((w) => {
        localStorage.setItem('ams-msg-list-w', String(w));
        return w;
      });
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };
  const resizeByKey = (e: { key: string; preventDefault: () => void }) => {
    const step = e.key === 'ArrowLeft' ? -16 : e.key === 'ArrowRight' ? 16 : 0;
    if (!step) return;
    e.preventDefault();
    setListW((w) => {
      const next = Math.min(600, Math.max(260, w + step));
      localStorage.setItem('ams-msg-list-w', String(next));
      return next;
    });
  };
  const olderLatest = useLatestRequest();

  // One key for the open view: the effect refetches when it changes and not when
  // a click re-selects the bucket already showing.
  const viewKey =
    view.kind === 'bucket' ? `bucket:${view.key}` : view.kind === 'thread' ? `thread:${view.id}` : `partner:${view.chatId}`;
  const reload = useCallback(() => setTick((t) => t + 1), []);
  const chips = view.kind === 'bucket' ? VIEW_CHIPS[view.key] : VIEW_CHIPS[view.kind];

  // a chip carried over from a notice thread cannot apply to a bucket
  useEffect(() => {
    if (!chips.some((c) => c.key === filter)) setFilter('ALL');
  }, [chips, filter]);

  // debounce the search box: one request after the typing pauses
  useEffect(() => {
    const id = window.setTimeout(() => setSearchTerm(search.trim()), 300);
    return () => window.clearTimeout(id);
  }, [search]);

  // a thread is shareable and survives a reload
  useEffect(() => {
    const want =
      view.kind === 'thread'
        ? `?ann=${encodeURIComponent(view.id)}`
        : view.kind === 'partner'
          ? `?chat=${encodeURIComponent(view.chatId)}`
          : '';
    if (window.location.search !== want) navigate({ pathname: '/messages', search: want }, { replace: true });
  }, [view, navigate]);

  useEffect(() => {
    // The previous bucket's rows must not linger under the new heading, and a
    // slow answer for a bucket the admin already left must not win: clear on
    // entry, and drop anything that arrives after the view changed.
    let live = true;
    olderLatest.cancel();
    olderBusyRef.current = false;
    setOlderBusy(false);
    const soft = softRef.current;
    softRef.current = false;
    const atBottom = !bodyRef.current || bodyRef.current.scrollHeight - bodyRef.current.scrollTop - bodyRef.current.clientHeight < 120;
    if (!soft) {
      setLoading(true);
      setItems([]);
      setTotal(0);
      setUnread(0);
      setPage(1);
      pageRef.current = 1;
    }
    setError('');
    if (soft && !atBottom) noScrollRef.current = true;

    const p = new URLSearchParams({ page: '1', pageSize: String(PAGE_SIZE) });
    if (viewKey.startsWith('thread:')) p.set('announcementId', viewKey.slice('thread:'.length));
    else if (viewKey.startsWith('partner:')) p.set('chatId', viewKey.slice('partner:'.length));
    else if (viewKey !== 'bucket:all') p.set('source', viewKey.slice('bucket:'.length));
    applyFilters(p, filter, searchTerm);

    Promise.all([
      api<ThreadsResponse>('/messages/threads'),
      api<{ items: MessageRow[]; total: number; unread: number }>(`/messages?${p.toString()}`),
    ])
      .then(([heads, list]) => {
        if (!live) return;
        setThreads(heads);
        setItems([...list.items].reverse()); // the API answers newest-first; a transcript reads oldest-first
        pageRef.current = 1;
        setPage(1);
        setTotal(list.total);
        setUnread(list.unread);
      })
      .catch((e: unknown) => {
        if (live) setError(e instanceof Error ? e.message : 'Could not load messages');
      })
      .finally(() => {
        if (live) setLoading(false);
      });

    return () => {
      live = false;
    };
  }, [viewKey, filter, tick, searchTerm]);

  // A subscriber messaged the bot: refetch whichever slice is open without a
  // spinner, and say so — the page used to need a manual refresh to find out.
  useLiveReload(['message.new'], () => {
    softRef.current = true;
    reload();
    if (soundOn) playBeep();
    toast('New message received', 'info');
  });

  // The socket can be blocked by a proxy that buffers it; this slow poll is the
  // fallback the hook documents, and the page had none of its own.
  useEffect(() => {
    const id = window.setInterval(() => {
      if (document.hidden) return;
      softRef.current = true;
      reload();
    }, 20_000);
    return () => window.clearInterval(id);
  }, [reload]);

  // an existing session carries the permissions it logged in with, so a freshly
  // granted messages.reply would stay invisible until the next sign-in
  useEffect(() => {
    void refreshSession();
    const sync = () => setCanReply(hasPermission('messages.reply'));
    window.addEventListener('ams_session', sync);
    return () => window.removeEventListener('ams_session', sync);
  }, []);

  // The dialog owns the keyboard while it is open: Escape closes it, Tab cycles
  // inside it, and closing puts focus back on the button that opened it.
  useEffect(() => {
    if (!newOpen) return;
    const card = newDialogRef.current;
    const previous = document.activeElement as HTMLElement | null;
    const focusable = () =>
      card
        ? Array.from(
            card.querySelectorAll<HTMLElement>(
              'button:not([disabled]), select:not([disabled]), input:not([disabled]), textarea:not([disabled]), a[href]',
            ),
          ).filter((el) => el.offsetParent !== null)
        : [];
    (card?.querySelector<HTMLElement>('#new-search') ?? focusable()[0])?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setNewOpen(false);
        return;
      }
      if (e.key !== 'Tab') return;
      const list = focusable();
      if (list.length === 0) return;
      const first = list[0];
      const last = list[list.length - 1];
      if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      } else if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      previous?.focus();
    };
  }, [newOpen]);

  // A credential must not sit in a hidden form: opening or closing the dialog,
  // changing who it goes to, or switching the template clears the typed password
  // (and any half-finished review), so it can only ever be sent once, on purpose.
  useEffect(() => {
    setLoginPassword('');
    setConfirmLogin(false);
  }, [newOpen, to, composeMode]);

  // who a direct message can reach: every user/driver whose Telegram chat is linked
  useEffect(() => {
    if (!canReply) return;
    api<Recipient[]>('/messages/recipients')
      .then(setRecipients)
      .catch(() => setRecipients([]));
  }, [canReply]);

  // Login details go out over Telegram to someone who is not sitting in the
  // browser, so the URL must be the address people actually use (Settings →
  // Telegram → AMS web URL), not the host the admin happens to be on — the :8030
  // testing port would send a link nobody else can open. The field stays
  // editable, and the current origin is only the fallback when none is saved.
  useEffect(() => {
    if (!sysAdmin) return;
    api<{ webUrl?: string }>('/settings/telegram')
      .then((cfg) => {
        const url = loginUrlDefault(cfg.webUrl);
        // do not clobber a URL the admin already typed
        setLoginUrl((current) => (current === fallbackLoginUrl() ? url : current));
      })
      .catch(() => {});
  }, [sysAdmin]);

  // a transcript belongs at its newest end — unless a slice was just prepended
  useEffect(() => {
    const el = bodyRef.current;
    if (!el) return;
    const keep = keepScroll.current;
    if (keep) {
      el.scrollTop = keep.top + (el.scrollHeight - keep.height);
      keepScroll.current = null;
    } else if (noScrollRef.current) {
      // a quiet refresh landed while the admin was reading older messages
      noScrollRef.current = false;
    } else if (!keep) {
      el.scrollTop = el.scrollHeight;
    }
  }, [items]);

  /** TicketImg reports a failed photo load; remint at most twice per message,
   *  then leave the broken thumbnail alone (Telegram dropped the file). */
  const handlePhotoError = useCallback((messageId: string) => {
    const tried = (photoTried.current.get(messageId) ?? 0) + 1;
    photoTried.current.set(messageId, tried);
    if (tried > 2) {
      setDeadPhotos((prev) => (prev.has(messageId) ? prev : new Set(prev).add(messageId)));
      return;
    }
    setPhotoRetry((n) => n + 1);
  }, []);
  const [photoRetry, setPhotoRetry] = useState(0);
  void photoRetry;

  const days = useMemo(() => buildDays(items), [items, photoRetry]);

  const totalAll =
    (threads?.general.total ?? 0) +
    (threads?.trips.total ?? 0) +
    (threads?.threads ?? []).reduce((n, t) => n + t.total, 0);
  const unreadAll =
    (threads?.general.unread ?? 0) +
    (threads?.trips.unread ?? 0) +
    (threads?.threads ?? []).reduce((n, t) => n + t.unread, 0);

  const partner: ConversationRow | undefined =
    view.kind === 'partner' ? threads?.conversations?.find((c) => c.chatId === view.chatId) : undefined;
  const partnerName = partner?.name ?? items.find((m) => m.direction !== 'OUT')?.sender.name ?? 'Conversation';

  const thread: ThreadRow | undefined =
    view.kind === 'thread' ? threads?.threads.find((t) => t.announcementId === view.id) : undefined;

  const heading =
    view.kind === 'bucket'
      ? BUCKETS.find((b) => b.key === view.key)!
      : view.kind === 'partner'
        ? {
            title: partnerName,
            sub: [partner?.kind === 'driver' ? 'Driver' : 'Employee', partner?.subtitle].filter(Boolean).join(' · '),
          }
        : {
            title: thread?.title ?? 'Announcement thread',
            sub: [thread?.code, thread?.publishAt ? fmtDate(thread.publishAt) : null].filter(Boolean).join(' · '),
          };

  const unacked = !!thread?.requiresAck && items.some((m) => !m.ackAt && m.direction !== 'OUT');

  // Vehicle trips are never answerable, and "All messages" mixes them in, so the
  // composer only appears where a reply cannot collide with an armed flow.
  const composerFor: 'direct' | 'thread' | 'partner' | null =
    view.kind === 'thread'
      ? 'thread'
      : view.kind === 'partner'
        ? 'partner'
        : view.kind === 'bucket' && view.key === 'direct'
          ? 'direct'
          : null;
  const canAnswer = !!composerFor && canReply;
  const loginMode = composeMode === 'LOGIN' && sysAdmin;
  const newTarget = recipients.find((r) => `${r.kind}:${r.id}` === to);
  const newFiltered = recipients.filter((r) => {
    const q = newSearch.trim().toLowerCase();
    if (!q) return true;
    return `${r.name} ${r.username ?? ''} ${r.telegramUsername ?? ''} ${r.subtitle ?? ''}`.toLowerCase().includes(q);
  });
  const canSendNew =
    !!newTarget &&
    (loginMode
      ? newTarget.kind === 'user' && !!loginPassword.trim() && /^https?:\/\/\S+$/i.test(loginUrl.trim())
      : !!newText.trim());

  // Only GENERAL / ANNOUNCEMENT_REPLY inbound rows (or announcement-linked
  // rows) can be quoted as a reply parent. COMMAND and trip-flow rows fail
  // the server guard, so the composer must not auto-pick them.
  const isAnswerable = (m: MessageRow) =>
    m.direction !== 'OUT' &&
    (m.announcementId !== null || m.handledBy === 'GENERAL' || m.handledBy === 'ANNOUNCEMENT_REPLY');

  // The newest answerable inbound row on screen: the composer already answers
  // that person, so replying does not start with hunting for a small icon.
  const lastInbound = useMemo(() => {
    for (let i = items.length - 1; i >= 0; i--) if (isAnswerable(items[i])) return items[i];
    return null;
  }, [items]);

  // Linked person for a partner chat with no answerable row on screen
  // (e.g. a chat whose only inbound row is /start COMMAND). Text sends to
  // this person as a new direct message, exactly like file sends do.
  const partnerRecipient = view.kind === 'partner'
    ? recipients.find((r) => r.chatId === view.chatId)
    : undefined;

  // The composer answers the message the admin clicked: a list reload (new message,
  // live refresh, the refetch after sending) keeps the pick, because only the scope
  // is compared — leaving the bucket/thread or changing the filter stops it matching.
  const replyScope = `${viewKey}|${filter}`;
  const pickedTo = picked?.scope === replyScope ? picked.message : null;
  const replyTo = pickedTo && isAnswerable(pickedTo) ? pickedTo : lastInbound;
  // Direct-message target when no answerable row exists (partner view only).
  const directTarget = !replyTo && composerFor === 'partner' ? partnerRecipient : undefined;

  /** Pick this message as the one the composer answers. */
  const pickReply = useCallback(
    (m: MessageRow) => {
      setPicked({ scope: replyScope, message: m });
      // the textarea is disabled until a target exists, so focus it once that
      // state has painted (a timeout, not a frame: frames stop in a background tab)
      setTimeout(() => replyRef.current?.focus(), 0);
    },
    [replyScope],
  );

  // `R` starts a reply without the mouse: the message J/K focused, or the
  // newest inbound one when nothing is focused yet.
  useEffect(() => {
    if (!canAnswer || newOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'r' && e.key !== 'R') return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const el = e.target as HTMLElement | null;
      if (el && (el.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName))) return;
      const focused = focusId ? items.find((m) => m.id === focusId) : undefined;
      const target = focused && focused.direction !== 'OUT' ? focused : replyTo;
      if (!target) return;
      e.preventDefault();
      pickReply(target);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [canAnswer, newOpen, replyTo, pickReply, focusId, items]);

  /** Ask for the next-oldest page and put it above what is already shown. */
  const loadOlder = async () => {
    if (olderBusyRef.current) return;
    olderBusyRef.current = true;
    const still = olderLatest.begin();
    const scope = `${viewKey}|${filter}|${searchTerm}`;
    const el = bodyRef.current;
    if (el) keepScroll.current = { height: el.scrollHeight, top: el.scrollTop };
    setOlderBusy(true);
    try {
      const p = applyFilters(
        new URLSearchParams({ page: String(pageRef.current + 1), pageSize: String(PAGE_SIZE) }),
        filter,
        searchTerm,
      );
      if (viewKey.startsWith('thread:')) p.set('announcementId', viewKey.slice('thread:'.length));
      else if (viewKey.startsWith('partner:')) p.set('chatId', viewKey.slice('partner:'.length));
      else if (viewKey !== 'bucket:all') p.set('source', viewKey.slice('bucket:'.length));
      const list = await api<{ items: MessageRow[]; total: number }>(`/messages?${p.toString()}`);
      if (!still() || scope !== `${viewKey}|${filter}|${searchTerm}`) return;
      setItems((prev) => {
        const have = new Set(prev.map((m) => m.id));
        const older = [...list.items].reverse().filter((m) => !have.has(m.id));
        return [...older, ...prev];
      });
      pageRef.current += 1;
      setPage(pageRef.current);
      setTotal(list.total);
    } catch (e) {
      if (!still()) return;
      keepScroll.current = null;
      toast(e instanceof Error ? e.message : 'Could not load older messages');
    } finally {
      olderBusyRef.current = false;
      setOlderBusy(false);
    }
  };

  /**
   * Read this one message. The list already has the wire shape, so the flag flips
   * here first and is put back if the API refuses — no full refetch, which would
   * also jump a scrolled transcript.
   */
  const readOne = async (m: MessageRow) => {
    if (m.state !== 'NEW') return;
    setItems((prev) => prev.map((x) => (x.id === m.id ? { ...x, state: 'READ' as const, readAt: new Date().toISOString() } : x)));
    setUnread((n) => Math.max(0, n - 1));
    setThreads((t) => {
      if (!t) return t;
      if (m.announcementId) {
        return {
          ...t,
          threads: t.threads.map((x) =>
            x.announcementId === m.announcementId ? { ...x, unread: Math.max(0, x.unread - 1) } : x,
          ),
        };
      }
      if (t.conversations?.some((c) => c.chatId === m.chatId)) {
        return {
          ...t,
          conversations: t.conversations.map((c) =>
            c.chatId === m.chatId ? { ...c, unread: Math.max(0, c.unread - 1) } : c,
          ),
        };
      }
      const dec = (b: Bucket) => ({ ...b, unread: Math.max(0, b.unread - 1) });
      return m.handledBy === 'GENERAL' ? { ...t, general: dec(t.general) } : { ...t, trips: dec(t.trips) };
    });
    try {
      await api(`/messages/${m.id}/read`, { method: 'POST' });
    } catch (e) {
      setItems((prev) => prev.map((x) => (x.id === m.id ? { ...x, state: 'NEW' as const, readAt: null } : x)));
      setUnread((n) => n + 1);
      toast(e instanceof Error ? e.message : 'Could not mark the message read');
    }
  };

  // A view change (or a refresh that drops a row) must leave exactly one tab
  // stop behind; default it to the newest bubble, like a chat window.
  useEffect(() => {
    if (!items.length) {
      if (focusId) setFocusId(null);
      return;
    }
    if (!focusId || !items.some((m) => m.id === focusId)) setFocusId(items[items.length - 1].id);
  }, [items, focusId]);

  // J/K walks the transcript, Enter reads the focused message, R answers it.
  // Anything that types, a dialog, or a modifier key wins over this.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (newOpen || e.metaKey || e.ctrlKey || e.altKey) return;
      const el = e.target as HTMLElement | null;
      if (el && (el.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName))) return;
      const key = e.key.toLowerCase();
      if (key !== 'j' && key !== 'k' && e.key !== 'Enter') return;
      if (!items.length) return;
      if (key === 'j' || key === 'k') {
        e.preventDefault();
        const i = focusId ? items.findIndex((m) => m.id === focusId) : -1;
        const next =
          key === 'j'
            ? Math.min(items.length - 1, i < 0 ? items.length - 1 : i + 1)
            : Math.max(0, i < 0 ? items.length - 1 : i - 1);
        const target = items[next];
        setFocusId(target.id);
        const node = document.getElementById(`message-${target.id}`);
        // programmatic focus works even before the -1 tab stop repaints, and a
        // frame would be skipped in a background tab — so focus straight away
        node?.focus({ preventScroll: true });
        node?.scrollIntoView({ block: 'nearest' });
        return;
      }
      const focused = focusId ? items.find((m) => m.id === focusId) : undefined;
      if (focused && focused.state === 'NEW') {
        e.preventDefault();
        void readOne(focused);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [items, focusId, newOpen, readOne]);

  /** Send one dropped/picked file into the open conversation. */
  const sendComposerFile = async (file: File) => {
    if (fileBusy) return;
    if (file.size > MAX_ATTACH_BYTES) {
      toast('File is too large — the limit is 5 MB', 'error');
      return;
    }
    // Attach from the composer answers a message, but a chat can be open with
    // no answerable row on screen (new/empty partner chat). Then send to the
    // linked person instead of silently doing nothing.
    if (!replyTo && !partnerRecipient) {
      toast('Open a conversation first, then drop the file', 'error');
      return;
    }
    setAttachOpen(false);
    setFileBusy(true);
    try {
      if (replyTo) await uploadFile(`/messages/${replyTo.id}/file`, file, replyText);
      else await uploadFile('/messages/send-file', file, replyText, partnerRecipient);
      setReplyText('');
      requestAnimationFrame(() => autoGrow(replyRef.current));
      toast('File sent on Telegram');
      reload();
    } catch (e) {
      toast(e instanceof Error ? e.message : 'Could not send the file');
    } finally {
      setFileBusy(false);
    }
  };

  /** Send one attached file as the first message of a new chat. */
  const sendNewFile = async (file: File) => {
    const target = recipients.find((r) => `${r.kind}:${r.id}` === to);
    if (!target || newSending) return;
    if (file.size > MAX_ATTACH_BYTES) {
      toast('File is too large — the limit is 5 MB', 'error');
      return;
    }
    setNewSending(true);
    try {
      await uploadFile(
        '/messages/send-file',
        file,
        composeMode === 'LOGIN' && sysAdmin ? '' : newText,
      );
      toast(`File sent to ${target.name}`);
      setNewText('');
      setNewOpen(false);
      setView({ kind: 'partner', chatId: target.chatId });
      setMobileChat(true);
      setFilter('ALL');
      reload();
    } catch (e) {
      toast(e instanceof Error ? e.message : 'Could not send the file');
    } finally {
      setNewSending(false);
    }
  };

  /** Scrolling to the very top (or anywhere near it) asks for the next older page. */
  useEffect(() => {
    const el = bodyRef.current;
    if (!el) return;
    const onScroll = () => {
      if (el.scrollTop > 120 || olderBusy || loading || items.length >= total) return;
      void loadOlder();
    };
    el.addEventListener('scroll', onScroll, { passive: true });
    return () => el.removeEventListener('scroll', onScroll);
  }, [olderBusy, loading, items.length, total, loadOlder]);

  /** Send the composer's text to the subscriber this transcript belongs to. */
  const sendReply = async () => {
    const text = replyText.trim();
    if (!text || (!replyTo && !directTarget)) return;
    setSending(true);
    try {
      if (replyTo) {
        await api(`/messages/${replyTo.id}/reply`, { method: 'POST', body: { text } });
      } else {
        // No answerable row (e.g. COMMAND-only chat): open a new direct chat.
        await api('/messages/send', {
          method: 'POST',
          body: directTarget!.kind === 'user' ? { userId: directTarget!.id, text } : { driverId: directTarget!.id, text },
        });
      }
      setReplyText('');
      requestAnimationFrame(() => autoGrow(replyRef.current));
      toast('Reply sent on Telegram');
      reload(); // brings the new outbound row in from the server, newest end visible
    } catch (e) {
      toast(e instanceof Error ? e.message : 'Could not send the reply');
    } finally {
      setSending(false);
    }
  };

  /** Send the first message of a direct chat (no stored message to quote). */
  const sendNew = async () => {
    const target = recipients.find((r) => `${r.kind}:${r.id}` === to);
    if (!target) return;
    const login = composeMode === 'LOGIN' && sysAdmin;
    if (login && (target.kind !== 'user' || !loginPassword.trim() || !/^https?:\/\/\S+$/i.test(loginUrl.trim()))) return;
    if (!login && !newText.trim()) return;
    // first press = review the recipient/URL, second press = send
    if (login && !confirmLogin) {
      setConfirmLogin(true);
      return;
    }
    setNewSending(true);
    try {
      await api('/messages/send', {
        method: 'POST',
        body: {
          ...(target.kind === 'user' ? { userId: target.id } : { driverId: target.id }),
          ...(login
            ? { template: 'LOGIN', password: loginPassword, url: loginUrl.trim() }
            : { text: newText }),
        },
      });
      toast(login ? `Login details sent to ${target.name}` : `Message sent to ${target.name}`);
      setNewText('');
      setLoginPassword('');
      setConfirmLogin(false);
      setComposeMode('MESSAGE');
      setNewOpen(false);
      setView({ kind: 'partner', chatId: target.chatId });
      setMobileChat(true);
      setFilter('ALL');
      reload();
    } catch (e) {
      toast(e instanceof Error ? e.message : 'Could not send the message');
    } finally {
      setNewSending(false);
    }
  };

  /**
   * Clear the unread rows of the view on screen — the same bucket, chip and
   * search the list was built from. It used to know only a bucket, which is why
   * a filtered list had to disable the button instead of doing the obvious.
   */
  const markAllRead = async () => {
    setBusy(true);
    try {
      const p = new URLSearchParams();
      if (view.kind === 'thread') p.set('announcementId', view.id);
      else if (view.kind === 'partner') p.set('chatId', view.chatId);
      else if (view.key !== 'all') p.set('source', view.key);
      applyFilters(p, filter, searchTerm);
      const r = await api<{ updated: number }>(`/messages/read-all?${p.toString()}`, { method: 'POST' });
      toast(r.updated > 0 ? `Marked ${r.updated} message${r.updated === 1 ? '' : 's'} read` : 'Nothing was unread');
      reload();
    } catch (e) {
      toast(e instanceof Error ? e.message : 'Could not mark as read');
    } finally {
      setBusy(false);
    }
  };

  if (loading && !threads) return <PageLoader />;

  // one label, one meaning: a filtered/search list marks that list, not the inbox
  const markScope = searchTerm ? 'this search' : filter !== 'ALL' ? 'this filter' : 'this view';
  const markLabel =
    unread === 0 ? 'All read' : filter !== 'ALL' || searchTerm ? `Mark these ${unread} read` : `Mark all read (${unread})`;

  return (
    // One screen, no page scroll: the buckets and the transcript share the
    // height left by the real header (a Layout CSS var), so the composer stays
    // at the bottom of the card instead of leaving a white strip below it.
    <div className="flex h-[calc(100dvh-var(--ams-header-h,64px)-1.5rem)] min-h-0 flex-col gap-4 md:h-[calc(100dvh-var(--ams-header-h,64px)-3rem)] md:min-h-[24rem] md:flex-row md:gap-3">
      {/* ---------------- buckets + threads ---------------- */}
      <aside
        style={{ '--ams-list-w': `${listW}px` } as CSSProperties}
        className={`${mobileChat ? 'hidden md:flex' : 'flex'} w-full shrink-0 flex-col gap-1 overflow-hidden rounded-xl border border-slate-200 bg-white shadow-sm md:w-[var(--ams-list-w)]`}
        aria-label="Conversations"
      >
        {/* The three buckets are filters of one inbox, not separate pages. They
            used to be a horizontal strip with its scrollbar hidden, which on a
            phone silently cut "Vehicle trips" off the edge; a segmented control
            keeps all three on screen at every width. */}
        <div
          className="mx-3 mt-3 flex flex-col gap-1 rounded-[12px] bg-slate-100 p-1"
          role="group"
          aria-label="Message buckets"
        >
        {BUCKETS.map((b) => {
          const active = view.kind === 'bucket' && view.key === b.key;
          const stats = b.key === 'all' ? null : threads?.[b.key === 'direct' ? 'general' : 'trips'];
          const count = stats ? stats.total : totalAll;
          const dot = stats ? stats.unread : unreadAll;
          return (
            <button
              key={b.key}
              type="button"
              onClick={() => { setView({ kind: 'bucket', key: b.key }); setMobileChat(true); }}
              aria-current={active ? 'page' : undefined}
              title={`${b.label} — ${b.desc}`}
              className={`relative flex w-full min-w-0 items-center gap-2 rounded-[10px] px-2.5 py-1.5 text-left transition-colors ${
                active ? 'bg-white shadow-sm' : 'hover:bg-white/70'
              }`}
            >
              <svg
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.8"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
                className={`h-5 w-5 shrink-0 ${active ? 'text-[#4f46e5]' : 'text-slate-400'}`}
              >
                <path d={b.icon} />
              </svg>
              <span className="min-w-0 flex-1">
                <span className={`block truncate text-[13px] font-semibold ${active ? 'text-[#4f46e5]' : 'text-slate-800'}`}>{b.label}</span>
              </span>
              <span
                className={`shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-bold leading-none ${
                  dot > 0 ? 'bg-[#4f46e5] text-white' : 'bg-slate-100 text-slate-500'
                }`}
              >
                {count}
              </span>
            </button>
          );
        })}
        </div>

        <p className="px-2.5 pb-1 pt-3 text-[11px] font-semibold uppercase tracking-[0.08em] text-slate-400">
          People
        </p>
        <div className="flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto px-1 pb-1">
          {(threads?.conversations ?? []).map((c) => {
            const active = view.kind === 'partner' && view.chatId === c.chatId;
            return (
              <button
                key={c.chatId}
                type="button"
                onClick={() => { setView({ kind: 'partner', chatId: c.chatId }); setMobileChat(true); }}
                aria-current={active ? 'page' : undefined}
                className={`flex w-full min-w-0 items-center gap-2.5 rounded-[10px] px-2.5 py-2 text-left transition-colors ${
                  active ? 'bg-indigo-50' : 'hover:bg-slate-50'
                }`}
              >
                <span className={`grid h-9 w-9 shrink-0 place-items-center rounded-full text-[13px] font-semibold ${avatarColor(c.name)}`} aria-hidden="true">
                  {initial(c.name)}
                </span>
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className={`truncate text-[13px] font-semibold ${active ? 'text-[#4f46e5]' : 'text-slate-800'}`}>{c.name}</span>
                  <span className="truncate text-[11px] text-slate-400">
                    {c.unread > 0 ? '' : 'You: '}{c.preview}
                  </span>
                </span>
                <span className="ml-auto flex shrink-0 flex-col items-end gap-1">
                  <span className="text-[10px] text-slate-400">{fmtTime(c.lastAt)}</span>
                  {c.unread > 0 ? (
                    <span className="rounded-full bg-[#4f46e5] px-1.5 py-0.5 text-[10px] font-bold leading-none text-white">{c.unread}</span>
                  ) : (
                    <span className="text-[11px] text-slate-400">{c.total}</span>
                  )}
                </span>
              </button>
            );
          })}
          {(threads?.conversations?.length ?? 0) === 0 && (
            <p className="px-2.5 py-2 text-[12px] text-slate-400">No conversations yet.</p>
          )}
        </div>

        {(threads?.threads.length ?? 0) > 0 && (
          <>
            <p className="px-2.5 pb-1 pt-4 text-[11px] font-semibold uppercase tracking-[0.08em] text-slate-400">
              Announcement replies
            </p>
            <div className="flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto px-2 pb-2">
              {threads!.threads.map((t) => {
                const active = view.kind === 'thread' && view.id === t.announcementId;
                return (
                  <button
                    key={t.announcementId}
                    type="button"
                    onClick={() => { setView({ kind: 'thread', id: t.announcementId }); setMobileChat(true); }}
                    aria-current={active ? 'page' : undefined}
                    className={`flex w-full min-w-0 items-center gap-2.5 rounded-[10px] px-2.5 py-2.5 text-left transition-colors ${
                      active ? 'bg-indigo-50' : 'hover:bg-slate-50'
                    }`}
                  >
                    <span className={`grid h-9 w-9 shrink-0 place-items-center rounded-full ${active ? 'bg-indigo-100 text-[#4f46e5]' : 'bg-slate-100 text-slate-500'}`} aria-hidden="true">
                      <NavGlyph name="megaphone" className="h-4 w-4" />
                    </span>
                    <span className="flex min-w-0 flex-1 flex-col">
                      <span className={`text-[11px] font-semibold ${active ? 'text-blue-600' : 'text-slate-500'}`}>
                        {t.code ?? '—'}
                      </span>
                      {/* a long notice title is read on two lines instead of being
                          cut at 190px with no way to see the rest */}
                      <span className="line-clamp-2 text-xs leading-snug text-slate-700">{t.title}</span>
                    </span>
                    <span className="ml-auto flex shrink-0 flex-col items-end gap-1">
                      <span className="text-[10px] text-slate-400">{t.lastAt ? fmtTime(t.lastAt) : ''}</span>
                      {t.unread > 0 ? (
                        <span className="rounded-full bg-[#4f46e5] px-1.5 py-0.5 text-[10px] font-bold leading-none text-white">{t.unread}</span>
                      ) : (
                        <span className="text-[11px] text-slate-400">{t.total}</span>
                      )}
                    </span>
                  </button>
                );
              })}
            </div>
          </>
        )}
      </aside>

      <div
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize conversation list"
        aria-valuemin={260}
        aria-valuemax={600}
        aria-valuenow={listW}
        tabIndex={0}
        title="Drag to resize the conversation list"
        onPointerDown={startResize}
        onKeyDown={resizeByKey}
        className="hidden w-3 shrink-0 cursor-col-resize touch-none items-center justify-center rounded-full outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 md:flex"
      >
        <span aria-hidden="true" className="h-10 w-1 rounded-full bg-slate-300" />
      </div>

      {/* ---------------- transcript ---------------- */}
      <section
        className={`${mobileChat ? 'flex' : 'hidden md:flex'} min-h-0 flex-1 flex-col overflow-hidden rounded-xl border border-slate-200 bg-white shadow-xl`}
        onDragEnter={(e) => { if (e.dataTransfer.types.includes('Files')) { e.preventDefault(); setDragOver(true); } }}
        onDragOver={(e) => { if (e.dataTransfer.types.includes('Files')) e.preventDefault(); }}
        onDragLeave={(e) => { if (e.relatedTarget instanceof Node && !e.currentTarget.contains(e.relatedTarget)) setDragOver(false); }}
        onDrop={(e) => {
          e.preventDefault();
          setDragOver(false);
          const f = e.dataTransfer.files?.[0];
          if (f) void sendComposerFile(f);
        }}
      >
        <header className="flex flex-wrap items-center gap-3 border-b border-slate-200 px-4 py-3 sm:px-6 sm:py-4">
          <button
            type="button"
            onClick={() => setMobileChat(false)}
            aria-label="Back to conversation list"
            className="grid h-9 w-9 shrink-0 place-items-center rounded-full text-slate-500 transition-colors hover:bg-slate-100 hover:text-slate-800 md:hidden"
          >
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="h-5 w-5"><path d="m12 19-7-7 7-7M19 12H5" /></svg>
          </button>
          <span className="hidden h-10 w-10 shrink-0 place-items-center rounded-full bg-indigo-100 text-sm font-bold text-[#4f46e5] sm:grid" aria-hidden="true">
            {initial(heading.title)}
          </span>
          <div className="min-w-0 flex-1 basis-48">
            <h1 className="line-clamp-2 break-words text-base font-bold tracking-tight text-slate-900 sm:text-lg">{heading.title}</h1>
            <p className="mt-0.5 line-clamp-2 break-words text-xs text-slate-500 sm:text-sm">{heading.sub}</p>
          </div>
          <div className="ml-auto flex shrink-0 flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={toggleSound}
            aria-pressed={soundOn}
            aria-label={soundOn ? 'Mute new-message sound' : 'Unmute new-message sound'}
            title={soundOn ? 'New-message sound on' : 'New-message sound off'}
            className={`grid h-[38px] w-[38px] place-items-center rounded-[10px] border transition-colors ${soundOn ? 'border-indigo-200 bg-indigo-50 text-[#4f46e5]' : 'border-slate-200 bg-white text-slate-400 hover:bg-slate-50'}`}
          >
            <NavGlyph name="bell" className="h-4 w-4" />
          </button>
          {canReply && (
            <button
              type="button"
              onClick={() => setNewOpen(true)}
              title="Start a new direct message — pick a person, or send login details"
              className="inline-flex items-center gap-1.5 rounded-[10px] border border-indigo-200 bg-indigo-50 px-3 py-2 text-[13px] font-semibold leading-none text-[#4f46e5] transition-colors hover:border-indigo-300 hover:bg-indigo-100"
            >
              <svg
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2.2"
                strokeLinecap="round"
                aria-hidden="true"
                className="h-4 w-4"
              >
                <path d="M12 5v14M5 12h14" />
              </svg>
              New message
            </button>
          )}
          <button
            type="button"
            onClick={() => void markAllRead()}
            disabled={busy || unread === 0}
            title={
              unread === 0
                ? 'Nothing unread in this view'
                : `Clears the ${unread} unread message${unread === 1 ? '' : 's'} in ${markScope} only`
            }
            className={`inline-flex shrink-0 items-center gap-2 rounded-[10px] border px-3 py-2 text-[13px] font-semibold leading-none transition-colors ${
              unread === 0
                ? 'cursor-default border-green-200 bg-green-50 text-green-700'
                : 'border-slate-200 bg-white text-slate-700 hover:border-slate-300 hover:bg-slate-50'
            } disabled:cursor-default`}
          >
            <svg
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
              className="h-4 w-4"
            >
              <path d="M20 6 9.5 16.5 4 11" />
            </svg>
            <span className="whitespace-nowrap">{markLabel}</span>
          </button>
          </div>
        </header>

        <div className="flex flex-wrap items-center gap-1.5 border-b border-slate-200 px-4 py-2 sm:px-6" role="group" aria-label="Filter and search messages">
          {chips.map((f) => {
            const active = filter === f.key;
            return (
              <button
                key={f.key}
                type="button"
                onClick={() => setFilter(f.key)}
                aria-pressed={active}
                title={f.hint}
                className={`rounded-full px-3 py-1.5 text-xs font-medium transition-colors ${
                  active ? 'bg-[#4f46e5] text-white' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                }`}
              >
                {f.label}
              </button>
            );
          })}
          <div className="relative ml-auto w-full min-w-[200px] sm:w-[260px]">
            <svg
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              aria-hidden="true"
              className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400"
            >
              <circle cx="11" cy="11" r="7" />
              <path d="m20 20-3.5-3.5" />
            </svg>
            <input
              type="search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search name, text, doc no…"
              aria-label="Search messages by sender, text or document number"
              className="w-full rounded-full border border-slate-200 bg-white py-1.5 pl-8 pr-7 text-xs text-slate-700 outline-none transition-colors placeholder:text-slate-400 focus:border-blue-400 [&::-webkit-search-cancel-button]:appearance-none"
            />
            {search && (
              <button
                type="button"
                onClick={() => setSearch('')}
                aria-label="Clear search"
                className="absolute right-1 top-1/2 grid h-6 w-6 -translate-y-1/2 place-items-center rounded-full text-slate-400 transition-colors hover:bg-slate-100 hover:text-slate-700"
              >
                <NavGlyph name="x" className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
          {/* a tooltip is invisible on a phone: the scope of "mark read" is spelled
              out under the chips instead of hidden in a title attribute */}
          <p className="w-full text-[11px] leading-snug text-slate-400">
            {unread === 0
              ? 'Everything in this view is read.'
              : `Marking read clears the ${unread} unread message${unread === 1 ? '' : 's'} in ${markScope} only — not the whole inbox.`}
          </p>
        </div>

        {error && <div className="border-b border-red-100 bg-red-50 px-4 py-2 text-sm text-red-600 sm:px-6">{error}</div>}

        <div
          ref={bodyRef}
          // `relative` keeps the sr-only (absolute) labels inside this scroll
          // box: without it they escaped into the page and made it scroll into
          // blank white space past the end of the card.
          className="relative flex min-h-0 flex-1 flex-col overflow-y-auto overflow-x-hidden overscroll-contain bg-slate-50 p-3 [scrollbar-color:#cbd5e1_transparent] [scrollbar-width:thin] sm:p-6"
          onDragEnter={(e) => { if (e.dataTransfer.types.includes('Files')) { e.preventDefault(); setDragOver(true); } }}
          onDragOver={(e) => { if (e.dataTransfer.types.includes('Files')) e.preventDefault(); }}
          onDragLeave={(e) => { if (e.relatedTarget instanceof Node && !e.currentTarget.contains(e.relatedTarget)) setDragOver(false); }}
          onDrop={(e) => {
            e.preventDefault();
            setDragOver(false);
            const f = e.dataTransfer.files?.[0];
            if (f) void sendComposerFile(f);
          }}
        >
          {dragOver && (
            <div className="pointer-events-none sticky top-0 z-30 mb-3 flex items-center justify-center gap-2 rounded-[10px] border-2 border-dashed border-[#4f46e5] bg-indigo-50/95 px-4 py-3 text-sm font-semibold text-[#4f46e5]" role="status">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="h-5 w-5"><path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48" /></svg> Drop to send on Telegram
            </div>
          )}
          {total > items.length && (
            <div className="mb-4 flex flex-col items-center gap-1.5">
              <button
                type="button"
                onClick={() => void loadOlder()}
                disabled={olderBusy}
                className="rounded-full border border-slate-200 bg-white px-4 py-1.5 text-xs font-semibold text-slate-600 shadow-sm transition-colors hover:border-slate-300 hover:bg-slate-50 disabled:cursor-default disabled:text-slate-400"
              >
                {olderBusy ? 'Loading…' : `Load ${Math.min(PAGE_SIZE, total - items.length)} older`}
              </button>
              <p className="text-[11px] text-slate-400">
                Showing {items.length} of {total}
              </p>
            </div>
          )}

          {view.kind === 'thread' && unacked && (
            <div className="mb-4 flex flex-wrap items-center gap-x-2.5 gap-y-1 rounded-[10px] border border-amber-200 border-l-4 border-l-amber-500 bg-amber-50 px-3.5 py-2.5">
              <svg
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
                className="h-[18px] w-[18px] shrink-0 text-amber-500"
              >
                <path d="M10.3 3.9 2.4 17a2 2 0 0 0 1.7 3h15.8a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0zM12 9v4M12 17h.01" />
              </svg>
              <span className="text-[13.5px] font-semibold text-amber-800">
                Acknowledgement pending — {thread?.code}
              </span>
              <a
                href={`/announcements?ann=${view.id}`}
                className="ml-auto whitespace-nowrap text-[12.5px] font-semibold text-amber-700 hover:underline"
              >
                Open announcement →
              </a>
            </div>
          )}

          {loading && <p className="m-auto py-12 text-center text-sm text-slate-500">Loading messages…</p>}

          {!loading && !error && days.length === 0 && (
            <p className="m-auto py-16 text-center text-sm text-slate-500">
              {searchTerm
                ? `No message matches “${searchTerm}”.`
                : filter === 'ALL'
                  ? 'No messages in this bucket yet.'
                  : 'Nothing matches this filter.'}
            </p>
          )}

          {days.map((day) => (
            <div key={day.key}>
              <div className="mb-5 mt-1 flex items-center gap-3 text-[11px] font-semibold uppercase tracking-[0.08em] text-slate-400">
                <span className="h-px min-w-4 flex-1 bg-slate-200" />
                <span className="whitespace-nowrap">{day.label}</span>
                <span className="h-px min-w-4 flex-1 bg-slate-200" />
              </div>

              {day.groups.map((group, gi) => {
                const anyUnread = group.messages.some((m) => m.state === 'NEW');
                const name = group.sender.name ?? 'Unknown sender';
                const last = group.messages[group.messages.length - 1];
                return (
                  <article key={`${group.key}-${gi}`} className="mb-7 flex gap-2.5 sm:gap-3">
                    <span
                      className={`grid h-[34px] w-[34px] shrink-0 place-items-center rounded-full text-[13px] font-semibold ${avatarColor(name)}`}
                      aria-hidden="true"
                    >
                      {initial(group.sender.name)}
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="mb-2.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-[13px]">
                        {anyUnread && <UnreadDot />}
                        <span className={`font-semibold ${anyUnread ? 'text-blue-700' : 'text-slate-900'}`}>{name}</span>
                        {!group.sender.linked && (
                          <span className="rounded-full border border-amber-200 bg-amber-50 px-2 py-0.5 text-[11px] font-medium text-amber-700">
                            Telegram not linked
                          </span>
                        )}
                        {group.sender.department && (
                          <span className="rounded-full border border-slate-200 bg-slate-100 px-2 py-0.5 text-[11px] font-medium text-slate-600">
                            {group.sender.department}
                          </span>
                        )}
                        {group.messages[0].direction === 'OUT' && (
                          <span className="rounded-full border border-blue-200 bg-blue-50 px-2 py-0.5 text-[11px] font-medium text-blue-700">
                            {group.messages[0].replyToMessageId ? 'reply' : 'sent'}
                          </span>
                        )}
                        <span className="ml-auto text-xs text-slate-400">{fmtTime(last.receivedAt)}</span>
                      </div>
                      <div className="flex flex-col gap-1.5">
                        {group.messages.map((m) => (
                          <Bubble
                            key={m.id}
                            m={m}
                            deadPhoto={deadPhotos.has(m.id)}
                            onPhotoError={handlePhotoError}
                            unread={m.state === 'NEW'}
                            onRead={readOne}
                            // only offered where an admin answer may land at all
                            onReply={canAnswer && isAnswerable(m) ? pickReply : undefined}
                            selected={replyTo?.id === m.id}
                            focused={focusId === m.id}
                            onFocusBubble={setFocusId}
                          />
                        ))}
                      </div>
                    </div>
                  </article>
                );
              })}
            </div>
          ))}
        </div>

        {/* New message is its own dialog: the inline composer always answers the
            transcript on screen, so starting a chat with someone else must not
            look like a reply to the person the admin is reading. */}
        {newOpen && (
          <div
            className="fixed inset-0 z-50 flex items-end justify-center bg-slate-900/40 sm:items-center sm:p-6"
            role="dialog"
            aria-modal="true"
            aria-labelledby="new-message-title"
            onClick={() => setNewOpen(false)}
          >
            <div
              ref={newDialogRef}
              className="max-h-[92dvh] w-full max-w-2xl overflow-y-auto rounded-t-2xl border border-slate-200 bg-white shadow-xl sm:rounded-2xl"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="flex items-start gap-3 border-b border-slate-200 px-4 py-3 sm:px-6">
                <div>
                  <h2 id="new-message-title" className="text-base font-bold text-slate-900">New message</h2>
                  <p className="text-xs text-slate-500">Pick a person, then write — or send their login details.</p>
                </div>
                <button
                  type="button"
                  onClick={() => setNewOpen(false)}
                  aria-label="Close"
                  className="ml-auto grid h-8 w-8 shrink-0 place-items-center rounded-full text-slate-500 transition-colors hover:bg-slate-100 hover:text-slate-800"
                >
                  <NavGlyph name="x" className="h-4 w-4" />
                </button>
              </div>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void sendNew();
            }}
            className="px-4 py-3 sm:px-6 sm:py-4"
          >
            <div className="mb-3">
              <label htmlFor="new-search" className="mb-1 block text-[11px] font-semibold uppercase tracking-[0.06em] text-slate-400">
                To — a Telegram-linked account
              </label>
              <input
                id="new-search"
                type="search"
                value={newSearch}
                onChange={(e) => setNewSearch(e.target.value)}
                placeholder="Search name or @username…"
                className="w-full rounded-[10px] border border-slate-200 bg-white px-3 py-2.5 text-sm text-slate-800 outline-none transition-colors focus:border-blue-400"
              />
              <div className="mt-2 max-h-52 overflow-y-auto rounded-[10px] border border-slate-100" role="listbox" aria-label="Telegram-linked accounts">
                {newFiltered.length === 0 ? (
                  <p className="px-3 py-3 text-sm text-slate-400">No Telegram-linked account matches.</p>
                ) : (
                  newFiltered.map((r) => {
                    const active = `${r.kind}:${r.id}` === to;
                    return (
                      <button
                        key={`${r.kind}:${r.id}`}
                        type="button"
                        role="option"
                        aria-selected={active}
                        onClick={() => setTo(`${r.kind}:${r.id}`)}
                        className={`flex w-full items-center gap-3 px-3 py-2 text-left transition-colors hover:bg-indigo-50 ${active ? 'bg-indigo-50' : ''}`}
                      >
                        <span className={`grid h-8 w-8 shrink-0 place-items-center rounded-full text-[12px] font-semibold ${avatarColor(r.name)}`} aria-hidden="true">
                          {initial(r.name)}
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-sm font-semibold text-slate-800">{r.name}</span>
                          <span className="block truncate text-[11px] text-slate-400">
                            {[r.kind === 'driver' ? 'Driver' : 'Employee', r.telegramUsername ? `@${r.telegramUsername}` : r.username, r.subtitle].filter(Boolean).join(' · ')}
                          </span>
                        </span>
                        {active && <span className="shrink-0 text-xs font-semibold text-[#4f46e5]">Selected</span>}
                      </button>
                    );
                  })
                )}
              </div>
{sysAdmin && (
                <div className="flex shrink-0 rounded-[10px] border border-slate-200 bg-slate-50 p-0.5" role="group" aria-label="Message type">
                  {([
                    { key: 'MESSAGE', label: 'Message' },
                    { key: 'LOGIN', label: 'Login details' },
                  ] as const).map((m) => (
                    <button
                      key={m.key}
                      type="button"
                      onClick={() => setComposeMode(m.key)}
                      aria-pressed={composeMode === m.key}
                      title={
                        m.key === 'LOGIN'
                          ? 'Send the AMS URL, the account username and the password typed below'
                          : 'Write a normal direct message'
                      }
                      className={`rounded-lg px-3 py-2 text-xs font-semibold transition-colors ${
                        composeMode === m.key ? 'bg-white text-blue-700 shadow-sm' : 'text-slate-500 hover:text-slate-700'
                      }`}
                    >
                      {m.label}
                    </button>
                  ))}
                </div>
              )}
            </div>

            {loginMode ? (
              confirmLogin ? (
                // nothing leaves the browser until this review is confirmed
                <div className="mt-2 rounded-[10px] border border-amber-200 bg-amber-50 p-3 text-xs leading-relaxed text-amber-900">
                  <p className="flex items-center gap-1.5 font-semibold">
                    <NavGlyph name="lock" className="h-3.5 w-3.5 shrink-0" />
                    Send these login details once?
                  </p>
                  <p className="mt-1 break-words">
                    To <span className="font-semibold">{newTarget?.name ?? '—'}</span>
                    {newTarget?.kind === 'user' && newTarget.username ? ` · username ${newTarget.username}` : ''} ·{' '}
                    {loginUrl.trim()}
                  </p>
                  <p className="mt-1">
                    The password goes to Telegram once and cannot be recalled. This transcript keeps it masked.
                  </p>
                  <button
                    type="button"
                    onClick={() => setConfirmLogin(false)}
                    className="mt-2 font-semibold underline underline-offset-2 hover:text-amber-950"
                  >
                    Back — edit before sending
                  </button>
                </div>
              ) : (
              <div className="mt-2 grid items-start gap-2 sm:grid-cols-3">
                <label className="block text-[11px] text-slate-500">
                  <span className="flex h-8 items-center">Login URL</span>
                  <input
                    value={loginUrl}
                    onChange={(e) => setLoginUrl(e.target.value)}
                    placeholder="http://192.168.100.117"
                    autoComplete="off"
                    className="h-[42px] w-full rounded-[10px] border border-slate-200 px-3 py-2.5 text-sm text-slate-800 outline-none transition-colors focus:border-blue-400"
                  />
                </label>
                <div className="block text-[11px] text-slate-500">
                  <span className="flex h-8 items-center">Username (from the Telegram-linked account)</span>
                  <div
                    className="flex h-[42px] items-center truncate rounded-[10px] border border-slate-100 bg-slate-50 px-3 py-2.5 font-mono text-sm text-slate-700"
                    title={newTarget?.username ?? ''}
                  >
                    {newTarget?.kind === 'user' ? newTarget.username : 'choose a system user'}
                  </div>
                </div>
                <label className="block text-[11px] text-slate-500">
                  <span className="flex h-8 items-center gap-1">
                    <NavGlyph name="lock" className="h-3.5 w-3.5 shrink-0 text-amber-600" />
                    Password — sent once, cannot be recalled
                  </span>
                  <input
                    type="password"
                    value={loginPassword}
                    onChange={(e) => setLoginPassword(e.target.value)}
                    autoComplete="new-password"
                    placeholder="the account's password"
                    className="h-[42px] w-full rounded-[10px] border border-slate-200 px-3 py-2.5 font-mono text-sm text-slate-800 outline-none transition-colors focus:border-blue-400"
                  />
                  <span className="mt-1 flex items-start gap-1 text-[11px] text-amber-700">
                    <NavGlyph name="lock" className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                    <span>Sent to Telegram once; this transcript keeps it masked. Changing the person or closing clears it.</span>
                  </span>
                </label>
              </div>
              )
            ) : (
              <>
              <textarea
                id="new-text"
                rows={2}
                value={newText}
                onChange={(e) => { setNewText(e.target.value); autoGrow(e.target); }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault();
                    void sendNew();
                  }
                }}
                disabled={newSending || !newTarget}
                placeholder={
                  newTarget
                    ? `Write to ${newTarget.name}…  (Enter sends, Shift+Enter adds a line)`
                    : 'Choose a Telegram-linked account above to start the chat'
                }
                className="mt-2 max-h-32 min-h-[46px] w-full resize-none rounded-[10px] border border-slate-200 px-3 py-2.5 text-sm text-slate-800 outline-none transition-colors focus:border-blue-400 disabled:bg-slate-50"
              />
              <div className="mt-2 flex items-center gap-2">
                <label className="inline-flex h-[38px] cursor-pointer items-center gap-1.5 rounded-[10px] border border-slate-200 bg-white px-3 text-[13px] font-medium text-slate-700 hover:bg-slate-50">
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="h-4 w-4"><path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48" /></svg>
                  Attach file or photo
                  <input type="file" className="sr-only" disabled={newSending || !newTarget} onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) void sendNewFile(f); }} />
                </label>
                <span className="text-[11px] text-slate-400">Sent with the text above as its caption.</span>
              </div>
              </>
            )}
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <button
                type="submit"
                disabled={newSending || !canSendNew}
                title={
                  canSendNew
                    ? undefined
                    : loginMode
                      ? 'Pick a system user; login details also need a full URL and the password'
                      : 'Pick a recipient and write a message'
                }
                className="inline-flex h-[42px] shrink-0 items-center gap-1.5 rounded-[10px] bg-[#4f46e5] px-4 text-sm font-semibold text-white transition-colors hover:bg-indigo-700 disabled:cursor-default disabled:bg-slate-200 disabled:text-slate-400"
              >
                {newSending ? 'Sending…' : loginMode ? (confirmLogin ? 'Confirm & send once' : 'Review login details') : 'Send'}
              </button>
              <button type="button" onClick={() => setNewOpen(false)} disabled={newSending} className="inline-flex h-[42px] shrink-0 items-center rounded-[10px] border border-slate-200 px-4 text-sm font-semibold text-slate-600 transition-colors hover:bg-slate-50 disabled:cursor-default disabled:text-slate-300">
                Cancel
              </button>
              <p className="text-[11px] text-slate-400">
                {loginMode
                  ? 'The server composes the message from the URL, the account username and the password you type — only a System Admin can send it.'
                  : `${recipients.length} Telegram-linked account${recipients.length === 1 ? '' : 's'} can receive a direct message.`}
              </p>
            </div>
          </form>
            </div>
          </div>
        )}

        {/* Vehicle trips and "All messages" never get a composer: a reply there
            would land in a chat a trip flow is still holding for an answer. */}
        {canAnswer && (composerFor === 'direct' || composerFor === 'thread' || composerFor === 'partner') && !replyTo && !directTarget && (
          <div className="border-t border-slate-200 bg-white px-3 py-2.5 text-[12.5px] text-slate-500 sm:px-6 sm:py-3">
            Nothing to answer in this view yet —{' '}
            <button type="button" onClick={() => setNewOpen(true)} className="font-semibold text-blue-600 hover:underline">
              start a new message
            </button>
            .
          </div>
        )}
        {canAnswer && (!!replyTo || !!directTarget) && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void sendReply();
            }}
            className="border-t border-slate-200 bg-white px-3 py-2.5 sm:px-6 sm:py-3"
          >
            <label htmlFor="reply-text" className="sr-only">
              Message {replyTo?.sender.name ?? directTarget?.name ?? 'this subscriber'} on Telegram
            </label>
            <div className="flex items-end gap-2">
              <div className="relative shrink-0">
                <button
                  type="button"
                  onClick={() => setAttachOpen((v) => !v)}
                  aria-label="Attach file or photo"
                  aria-haspopup="menu"
                  aria-expanded={attachOpen}
                  title="Attach file or photo"
                  disabled={sending || fileBusy}
                  className="grid h-[42px] w-[42px] place-items-center rounded-[10px] border border-slate-200 bg-white text-slate-600 transition-colors hover:bg-slate-50 hover:text-slate-800 disabled:cursor-default disabled:text-slate-300"
                >
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="h-5 w-5"><path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48" /></svg>
                </button>
                {attachOpen && (
                  <>
                    <button type="button" aria-label="Close attach menu" className="fixed inset-0 z-10 cursor-default" onClick={() => setAttachOpen(false)} />
                    <div role="menu" aria-label="Attach" className="absolute bottom-full left-0 z-20 mb-2 flex w-44 flex-col gap-0.5 rounded-xl border border-slate-200 bg-white p-1.5 shadow-lg">
                      <label role="menuitem" className="flex cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-[13px] font-medium text-slate-700 hover:bg-indigo-50 hover:text-[#4f46e5]">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="h-4 w-4"><rect x="3" y="3" width="18" height="18" rx="2" /><circle cx="9" cy="9" r="2" /><path d="m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21" /></svg> Photo
                        <input type="file" accept="image/*" className="sr-only" disabled={fileBusy} onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) void sendComposerFile(f); }} />
                      </label>
                      <label role="menuitem" className="flex cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-[13px] font-medium text-slate-700 hover:bg-indigo-50 hover:text-[#4f46e5]">
                        <NavGlyph name="fileText" className="h-4 w-4" /> Document
                        <input type="file" className="sr-only" disabled={fileBusy} onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) void sendComposerFile(f); }} />
                      </label>
                      <p className="px-2 pb-1 pt-0.5 text-[11px] leading-snug text-slate-400">Or drag a file onto the conversation.</p>
                    </div>
                  </>
                )}
              </div>
              <textarea
                ref={replyRef}
                id="reply-text"
                rows={1}
                value={replyText}
                onChange={(e) => { setReplyText(e.target.value); autoGrow(e.target); }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault();
                    void sendReply();
                  }
                }}
                disabled={sending}
                placeholder={`Message to ${replyTo?.sender.name ?? directTarget?.name ?? 'this subscriber'} on Telegram…  (Enter sends, Shift+Enter adds a line)`}
                className="max-h-32 min-h-[42px] flex-1 resize-none rounded-[10px] border border-slate-200 px-3 py-2.5 text-sm text-slate-800 outline-none transition-colors focus:border-blue-400 disabled:bg-slate-50"
              />
              <button
                type="submit"
                disabled={sending || !replyText.trim()}
                className="inline-flex h-[42px] shrink-0 items-center gap-1.5 rounded-[10px] bg-[#4f46e5] px-4 text-sm font-semibold text-white transition-colors hover:bg-indigo-700 disabled:cursor-default disabled:bg-slate-200 disabled:text-slate-400"
              >
                {sending ? 'Sending…' : 'Send'}
              </button>
            </div>
            <p className="mt-1.5 text-[11px] text-slate-400">
              Delivered to <span className="font-semibold text-slate-500">{replyTo?.sender.name ?? directTarget?.name ?? 'this subscriber'}</span>{' '}
              on Telegram{composerFor === 'thread' ? ' inside this notice thread.' : composerFor === 'partner' ? '.' : ' as a direct message.'}
              {' · '}
              <kbd className="rounded border border-slate-200 bg-slate-50 px-1 font-sans text-[10px] font-semibold text-slate-500">R</kbd>{' '}
              replies to the newest message.
            </p>
          </form>
        )}
      </section>
    </div>
  );
}
