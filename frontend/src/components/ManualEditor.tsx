import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { generateJSON } from '@tiptap/core';
import { api, getToken } from '../api';
import { createExtensions } from '../manual/tiptap-extensions';
import { ManualBody } from '../components/ManualBody';
import { fmtDateTime } from '../util/yangonTime';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { EditorIcon } from '../components/EditorIcons';
import { TiptapEditor } from '../components/TiptapEditor';
import { toast } from '../components/Toast';
import { useLatestRequest } from '../util/latestRequest';
import { mintPreviewUrl } from '../util/previewTicket';

const COMPACT_PREF_KEY = 'ams_word_compact_toolbar';
const moreMenuItems = (root: ParentNode | null) =>
  Array.from(root?.querySelectorAll<HTMLButtonElement>('.word-more-item:not(:disabled)') ?? []);

/**
 * Edit one manual page (manual.manage).
 *
 * The body is edited with the same composer announcements use. Screenshots go
 * through the manual's own upload route (manual.manage only — no
 * attachments.use needed) and are inserted at the caret as a figure, so the
 * editor can caption them and float them beside the text.
 *
 * Preview needs a media ticket (an <img> cannot send the session header).
 * Ticketed URLs are swapped back to stored paths before save, so the server
 * only ever sees /api/attachments/<id>/download — a ticketed URL in the body
 * would be dropped by the sanitizer. The ticket registry and the swap live
 * in util/previewTicket, shared with the announcements editor (Step D15-16).
 */

interface EditableSection {
  id: string;
  slug: string;
  titleEn: string;
  titleMm: string | null;
  bodyHtml: string;
  bodyJson?: any;
  lockVersion?: number;
  keywords?: string | null;
  status: string;
  updatedAt?: string;
  _count?: { attachments?: number };
}

interface ScreenshotRow {
  id: string;
  filename: string;
  mimeType: string;
  size: number;
  createdAt: string;
  used: boolean;
}

interface SaveSnapshot {
  titleEn: string;
  titleMm: string;
  body: string;
  bodyJson: any;
  status: string;
}

interface ConflictInfo {
  currentLockVersion: number | null;
  bodyJson?: any;
  bodyHtml?: string;
  updatedAt?: string | null;
  updatedByName?: string | null;
}

interface QueuedSave {
  snapshot: SaveSnapshot;
  isAutosave: boolean;
  resolve: (v: any) => void;
  reject: (e: any) => void;
}

/** Myanmar word count (Intl.Segmenter when available) + character count. */
const SegmenterCtor = (Intl as any).Segmenter;
let wordSegmenter: any = null;
try {
  if (SegmenterCtor) wordSegmenter = new SegmenterCtor('my', { granularity: 'word' });
} catch { /* older browser: fall back to whitespace */ }

function countManualText(html: string): { words: number; chars: number } {
  if (!html) return { words: 0, chars: 0 };
  const text = (new DOMParser().parseFromString(html, 'text/html').body.textContent || '').replace(/\u200b/g, '');
  const chars = text.replace(/\s/g, '').length;
  if (!text.trim()) return { words: 0, chars };
  if (wordSegmenter) {
    let words = 0;
    for (const seg of wordSegmenter.segment(text)) if (seg.isWordLike) words += 1;
    return { words, chars };
  }
  return { words: text.trim().split(/\s+/).length, chars };
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// ---- P3 #12: version diff helpers -----------------------------------------
type DiffLine = { type: 'same' | 'add' | 'del'; text: string };

function htmlToDiffLines(html: string): string[] {
  const doc = new DOMParser().parseFromString(html || '', 'text/html');
  const out: string[] = [];
  const walk = (el: Element) => {
    for (const node of Array.from(el.childNodes)) {
      if (node.nodeType === Node.TEXT_NODE) {
        const t = (node.textContent ?? '').replace(/\s+/g, ' ').trim();
        if (t) out.push(t);
      } else if (node.nodeType === Node.ELEMENT_NODE) {
        const e = node as Element;
        const tag = e.tagName.toUpperCase();
        if (tag === 'BR') continue;
        if (tag === 'IMG') {
          const alt = (e.getAttribute('alt') ?? '').replace(/\s+/g, ' ').trim();
          const id = /\/api\/attachments\/([^/?#]+)/.exec(e.getAttribute('src') ?? '')?.[1] ?? '';
          out.push(`[Image${id ? ` ${id}` : ''}${alt ? ` — ${alt}` : ''}]`);
          continue;
        }
        if (tag === 'TR') {
          const cells = Array.from(e.querySelectorAll('th,td'))
            .map((c) => (c.textContent ?? '').replace(/\s+/g, ' ').trim())
            .filter(Boolean);
          if (cells.length > 0) out.push(cells.join(' | '));
          else walk(e);
          continue;
        }
        if (/^(P|H[1-6]|LI|DIV|FIGCAPTION|BLOCKQUOTE)$/.test(tag)) {
          const t = (e.textContent ?? '').replace(/\s+/g, ' ').trim();
          if (t) out.push(tag === 'H2' ? `## ${t}` : tag === 'H3' ? `### ${t}` : tag === 'LI' ? `• ${t}` : t);
        } else {
          walk(e);
        }
      }
    }
  };
  walk(doc.body);
  return out;
}

function diffLines(a: string[], b: string[]): DiffLine[] {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA -= 1; endB -= 1; }
  const head: DiffLine[] = a.slice(0, start).map((text) => ({ type: 'same', text }));
  const tail: DiffLine[] = a.slice(endA).map((text) => ({ type: 'same', text }));
  const midA = a.slice(start, endA);
  const midB = b.slice(start, endB);
  const n = midA.length;
  const m = midB.length;
  if (n === 0 && m === 0) return head.concat(tail);
  if (n * m > 250000) {
    return head.concat(
      midA.map((text) => ({ type: 'del' as const, text })),
      midB.map((text) => ({ type: 'add' as const, text })),
      tail,
    );
  }
  const dp: Int32Array[] = Array.from({ length: n + 1 }, () => new Int32Array(m + 1));
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      dp[i][j] = midA[i] === midB[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const mid: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (midA[i] === midB[j]) { mid.push({ type: 'same', text: midA[i] }); i += 1; j += 1; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) { mid.push({ type: 'del', text: midA[i] }); i += 1; }
    else { mid.push({ type: 'add', text: midB[j] }); j += 1; }
  }
  while (i < n) mid.push({ type: 'del', text: midA[i++] });
  while (j < m) mid.push({ type: 'add', text: midB[j++] });
  return head.concat(mid, tail);
}

// ---- P3 #13: image upload size check + browser compression ----------------
function fmtBytes(n: number): string {
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(n / 1024))} KB`;
}

let webpChecked: boolean | null = null;
function supportsWebp(): boolean {
  if (webpChecked !== null) return webpChecked;
  try {
    const c = document.createElement('canvas');
    c.width = 1; c.height = 1;
    webpChecked = c.toDataURL('image/webp').startsWith('data:image/webp');
  } catch { webpChecked = false; }
  return webpChecked;
}

function loadImageFile(file: File): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('ပုံကို ဖတ်မရပါ။')); };
    img.src = url;
  });
}

function canvasToBlob(canvas: HTMLCanvasElement, type: string, quality: number): Promise<Blob | null> {
  return new Promise((resolve) => canvas.toBlob(resolve, type, quality));
}

/** Check size/type; resize big or heavy screenshots to <=1600px WebP/JPEG. */
async function compressImageFile(file: File): Promise<File> {
  if (!file.type.startsWith('image/')) throw new Error('ပုံဖိုင် မဟုတ်ပါ။');
  const MAX_BYTES = 5 * 1024 * 1024;
  if (file.size > 25 * 1024 * 1024) throw new Error('ပုံဖိုင် 25 MB ထက် ကြီးနေပါတယ်။');
  if (file.type === 'image/svg+xml' || file.type === 'image/gif') {
    if (file.size > MAX_BYTES) throw new Error('ပုံဖိုင် 5 MB ထက် ကြီးနေပါတယ်။');
    return file;
  }
  const MAX_DIM = 1600;
  const SKIP_BYTES = 300 * 1024;
  const img = await loadImageFile(file);
  const iw = img.naturalWidth || 1;
  const ih = img.naturalHeight || 1;
  const scale = Math.min(1, MAX_DIM / Math.max(iw, ih));
  if (scale === 1 && file.size <= SKIP_BYTES) return file;
  const w = Math.max(1, Math.round(iw * scale));
  const h = Math.max(1, Math.round(ih * scale));
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (!ctx) return file;
  const mime = supportsWebp() ? 'image/webp' : 'image/jpeg';
  if (mime === 'image/jpeg') { ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, w, h); }
  ctx.drawImage(img, 0, 0, w, h);
  let blob: Blob | null = null;
  let quality = 0.85;
  for (let i = 0; i < 4; i += 1) {
    blob = await canvasToBlob(canvas, mime, quality);
    if (blob && blob.size <= 450 * 1024) break;
    quality -= 0.12;
  }
  if (!blob || blob.size >= file.size) {
    if (file.size > MAX_BYTES) throw new Error('ပုံဖိုင် 5 MB ထက် ကြီးနေပါတယ်။');
    return file;
  }
  if (blob.size > MAX_BYTES) throw new Error('ပုံဖိုင် compress လုပ်ပြီးနောက် 5 MB ထက် ကြီးနေပါတယ်။');
  const ext = mime === 'image/webp' ? 'webp' : 'jpg';
  const base = file.name.replace(/\.[^.]+$/, '') || 'image';
  const out = new File([blob], `${base}.${ext}`, { type: mime });
  toast(`Image compressed: ${fmtBytes(file.size)} → ${fmtBytes(out.size)}`);
  return out;
}

/** Standalone reader CSS for the downloaded HTML file. */
const EXPORT_CSS = `
body{margin:0;background:#eef1f3;color:#1b2428;font-family:"Padauk","Myanmar Text","Noto Sans Myanmar",system-ui,sans-serif;line-height:1.75}
.doc{max-width:860px;margin:32px auto;background:#fff;padding:48px 56px;box-shadow:0 8px 28px rgba(15,30,35,.12);border-radius:6px}
.doc h1{margin:0 0 6px;font-size:28px;line-height:1.4}
.doc .sub{margin:0 0 22px;color:#6b7a82;font-size:14px}
.doc img{max-width:100%;height:auto;display:block}
.doc figure{margin:18px 0;text-align:center}
.doc figure[style*="text-align: left"]{text-align:left;margin-left:0;margin-right:0}
.doc figure[style*="text-align: right"]{text-align:right;margin-left:0}
.doc figcaption{font-size:13px;color:#66747b;margin-top:6px}
.doc table{border-collapse:collapse;width:100%;margin:16px 0}
.doc th,.doc td{border:1px solid #ccd6da;padding:8px 10px;vertical-align:top;text-align:left}
.doc th{background:#f1f5f7;font-weight:600}
.doc blockquote{margin:14px 0;padding:6px 14px;border-left:3px solid #287a73;color:#4b5c64}
.doc a{color:#1f6f8b}
.doc ul,.doc ol{padding-left:26px}
@media print{body{background:#fff}.doc{box-shadow:none;margin:0;padding:0;max-width:none}}
`;

export function ManualEditor({ slug, onClose, onSaved }: { slug: string; onClose: () => void; onSaved: () => void }) {
  const [section, setSection] = useState<EditableSection | null>(null);
  const [titleEn, setTitleEn] = useState('');
  const [titleMm, setTitleMm] = useState('');
  const [body, setBody] = useState('');
  const [bodyJson, setBodyJson] = useState<any>(null);
  const [lockVersion, setLockVersion] = useState(0);
  const [previewHtml, setPreviewHtml] = useState('');
  const [status, setStatus] = useState('DRAFT');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [saveStatus, setSaveStatus] = useState<'idle' | 'saving' | 'saved' | 'error' | 'conflict'>('idle');
  const [composing, setComposing] = useState(false);
  const [legacy, setLegacy] = useState(false);
  const [legacyConfirmed, setLegacyConfirmed] = useState(false);
  const [conflict, setConflict] = useState<ConflictInfo | null>(null);
  const [pendingOverwrite, setPendingOverwrite] = useState<{ lockVersion: number } | null>(null);
  const [overwriting, setOverwriting] = useState(false);
  const autosaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const retryTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const retryAttempt = useRef(0);
  const inFlightRef = useRef(false);
  const queueGenRef = useRef(0);
  const pendingRef = useRef<QueuedSave | null>(null);
  const lockVersionRef = useRef(0);
  const unmountedRef = useRef(false);
  const [draftSavedAt, setDraftSavedAt] = useState<string | null>(null);
  const [draftRestored, setDraftRestored] = useState(false);
  const [confirmClose, setConfirmClose] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const moreRef = useRef<HTMLDivElement | null>(null);
  const moreBtnRef = useRef<HTMLButtonElement | null>(null);
  const moreMenuRef = useRef<HTMLDivElement | null>(null);
  const moreFocusLastRef = useRef(false);
  const [showVersions, setShowVersions] = useState(false);
  const versionsPanelRef = useRef<HTMLDivElement | null>(null);
  const diffSeqRef = useRef(0);
  const [shotCount, setShotCount] = useState(0);
  const shotCountRef = useRef(0);
  const [screenshotsOpen, setScreenshotsOpen] = useState(false);
  const [screenshots, setScreenshots] = useState<ScreenshotRow[]>([]);
  const [screenshotsLoading, setScreenshotsLoading] = useState(false);
  const [screenshotsError, setScreenshotsError] = useState('');
  const [removingShotId, setRemovingShotId] = useState<string | null>(null);
  const [confirmRemoveShot, setConfirmRemoveShot] = useState<ScreenshotRow | null>(null);
  const [versions, setVersions] = useState<{ id: string; titleEn: string; status: string; savedByName: string | null; createdAt: string; hasPhotos?: boolean }[]>([]);
  const [versionsLoading, setVersionsLoading] = useState(false);
  const [versionsError, setVersionsError] = useState('');
  const [diffVersion, setDiffVersion] = useState<{ id: string; titleEn: string; createdAt: string } | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffError, setDiffError] = useState('');
  const [diffData, setDiffData] = useState<{ titleOld: string; titleNew: string; statusOld: string; statusNew: string; lines: DiffLine[] } | null>(null);
  const [restoring, setRestoring] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);
  const [confirmRestore, setConfirmRestore] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const versionsBusy = restoring !== null || deleting !== null;
  const initialRef = useRef<{ titleEn: string; titleMm: string; body: string; status: string } | null>(null);
  const latestRef = useRef<{ titleEn: string; titleMm: string; body: string; bodyJson: any; status: string; dirty: boolean; legacy: boolean; legacyConfirmed: boolean }>({
    titleEn: '', titleMm: '', body: '', bodyJson: null, status: 'DRAFT', dirty: false, legacy: false, legacyConfirmed: false,
  });
  const draftKey = `ams_manual_draft_${slug}`;
  const [layoutMode, setLayoutMode] = useState<'editor' | 'preview'>('editor');
  const [confirmReload, setConfirmReload] = useState(false);
  const [metaOpen, setMetaOpen] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [theme, setTheme] = useState<'light' | 'dark'>(() => {
    try { return localStorage.getItem('ams_word_theme') === 'dark' ? 'dark' : 'light'; } catch { return 'light'; }
  });
  const [compactToolbar, setCompactToolbar] = useState<boolean>(() => {
    try {
      const saved = localStorage.getItem(COMPACT_PREF_KEY);
      if (saved === '1') return true;
      if (saved === '0') return false;
    } catch { /* ignore */ }
    return window.matchMedia('(max-height: 760px)').matches;
  });

  const toggleCompactToolbar = () => {
    setCompactToolbar((v) => {
      const next = !v;
      try { localStorage.setItem(COMPACT_PREF_KEY, next ? '1' : '0'); } catch { /* ignore */ }
      return next;
    });
  };

  // Before the user picks a preference, follow short viewports automatically.
  useEffect(() => {
    const onMq = () => {
      try {
        if (localStorage.getItem(COMPACT_PREF_KEY) !== null) return;
      } catch { /* ignore */ }
      setCompactToolbar(mq.matches);
    };
    const mq = window.matchMedia('(max-height: 760px)');
    mq.addEventListener('change', onMq);
    window.addEventListener('resize', onMq);
    return () => {
      mq.removeEventListener('change', onMq);
      window.removeEventListener('resize', onMq);
    };
  }, []);
  const saveRef = useRef<() => void>(() => {});
  const saveBusyRef = useRef(false);

  const toggleTheme = () => {
    setTheme((t) => {
      const next = t === 'dark' ? 'light' : 'dark';
      try { localStorage.setItem('ams_word_theme', next); } catch { /* ignore */ }
      return next;
    });
  };

  // Ctrl+S saves, like the mock editor.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        // A modal confirmation owns the keyboard; never save underneath it.
        if (document.querySelector('[aria-modal="true"]')) return;
        if (!e.repeat) saveRef.current();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // Escape closes the screenshot list (like other editor popups/dialogs).
  useEffect(() => {
    if (!screenshotsOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setScreenshotsOpen(false);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [screenshotsOpen]);

  // Overflow menu: outside click, Escape with focus return, keyboard focus
  // handoff, and close if the viewport grows past the compact breakpoint.
  useEffect(() => {
    if (!moreOpen) return;
    const wrap = moreRef.current;
    const onDown = (e: MouseEvent) => {
      if (wrap && !wrap.contains(e.target as Node)) setMoreOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      setMoreOpen(false);
      moreBtnRef.current?.focus();
    };
    document.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    const mq = window.matchMedia('(max-width: 1100px)');
    const onMq = () => { if (!mq.matches) setMoreOpen(false); };
    mq.addEventListener('change', onMq);
    window.addEventListener('resize', onMq);
    const items = moreMenuItems(moreMenuRef.current);
    const target = moreFocusLastRef.current ? items[items.length - 1] : items[0];
    moreFocusLastRef.current = false;
    target?.focus();
    return () => {
      document.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey);
      mq.removeEventListener('change', onMq);
      window.removeEventListener('resize', onMq);
    };
  }, [moreOpen]);

  const loadLatest = useLatestRequest();
  useEffect(() => {
    const still = loadLatest.begin();
    api<EditableSection>(`/manual/manage/sections/${encodeURIComponent(slug)}`)
      .then((s) => {
        if (!still()) return;
        let loadedJson = s.bodyJson ?? null;
        const isLegacy = loadedJson === null;
        if (isLegacy) {
          try { loadedJson = generateJSON(s.bodyHtml || '', createExtensions()); }
          catch { loadedJson = { type: 'doc', content: [{ type: 'paragraph' }] }; }
        }
        setSection(s);
        setShotCount(s._count?.attachments ?? 0);
        shotCountRef.current = s._count?.attachments ?? 0;
        setTitleEn(s.titleEn);
        setTitleMm(s.titleMm ?? '');
        setBody(s.bodyHtml ?? '');
        setBodyJson(loadedJson);
        setLockVersion(s.lockVersion ?? 0);
        lockVersionRef.current = s.lockVersion ?? 0;
        setStatus(s.status);
        setLegacy(isLegacy);
        setLegacyConfirmed(false);
        setConflict(null);
        setSaveStatus('idle');
        initialRef.current = { titleEn: s.titleEn, titleMm: s.titleMm ?? '', body: s.bodyHtml ?? '', status: s.status };
        // Auto-save draft (#3): a local draft for this page wins over the
        // server copy only when it actually differs, so a stale draft from
        // an older session never silently replaces newer server text.
        try {
          const raw = localStorage.getItem(`ams_manual_draft_${slug}`);
          if (raw) {
            const d = JSON.parse(raw) as { titleEn?: string; titleMm?: string; body?: string; bodyJson?: any; status?: string; at?: number };
            if (d && typeof d.body === 'string' && (d.body !== (s.bodyHtml ?? '') || (d.titleEn ?? s.titleEn) !== s.titleEn || (d.titleMm ?? '') !== (s.titleMm ?? '') || (d.status ?? s.status) !== s.status)) {
              setTitleEn(d.titleEn ?? s.titleEn);
              setTitleMm(d.titleMm ?? '');
              setBody(d.body);
              setBodyJson(d.bodyJson ?? loadedJson);
              setStatus(d.status ?? s.status);
              setDirty(true);
              setDraftRestored(true);
              if (d.at) setDraftSavedAt(new Date(d.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }));
            }
          }
        } catch { /* corrupt draft is ignored */ }
      })
      .catch((e) => { if (still()) setError((e as Error).message || 'Could not load this page'); });
    return () => { loadLatest.cancel(); };
  }, [slug, loadLatest]);

  useEffect(() => {
    latestRef.current = { titleEn, titleMm, body, bodyJson, status, dirty, legacy, legacyConfirmed };
  });

  // Dirty tracking + auto-save draft (#3). Debounced local write only.
  useEffect(() => {
    if (!section || !initialRef.current) return;
    const init = initialRef.current;
    const isDirty =
      titleEn !== init.titleEn || titleMm !== init.titleMm || body !== init.body || status !== init.status;
    setDirty(isDirty);
    latestRef.current.dirty = isDirty;
    if (!isDirty) {
      try { localStorage.removeItem(draftKey); } catch { /* private mode */ }
      return;
    }
    const timer = setTimeout(() => {
      try {
        localStorage.setItem(draftKey, JSON.stringify({ titleEn, titleMm, body, bodyJson, status, at: Date.now() }));
        setDraftSavedAt(new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }));
      } catch { /* quota / private mode: dirty warning still protects */ }
    }, 600);
    return () => clearTimeout(timer);
  }, [section, titleEn, titleMm, body, bodyJson, status, draftKey]);

  // Mint preview tickets for images in the live preview. Only while the
  // Preview tab is shown: minting on every editor update (each keystroke and
  // each width/height change) asked for a fresh media ticket per picture.
  useEffect(() => {
    if (layoutMode !== 'preview') return;
    if (!body) { setPreviewHtml(''); return; }
    let cancelled = false;
    (async () => {
      const doc = new DOMParser().parseFromString(body, 'text/html');
      await Promise.all(Array.from(doc.querySelectorAll('img')).map(async (img) => {
        const src = img.getAttribute('src') || '';
        if (/^\/api\/attachments\/.+\/download$/.test(src)) {
          try { img.setAttribute('src', await mintPreviewUrl(src)); } catch { /* ignore */ }
        }
      }));
      if (!cancelled) setPreviewHtml(doc.body.innerHTML);
    })();
    return () => { cancelled = true; };
  }, [body, layoutMode]);

  function clearRetryTimer() {
    if (retryTimer.current) { clearTimeout(retryTimer.current); retryTimer.current = null; }
    retryAttempt.current = 0;
  }

  /** Drop queued work, timers and make any in-flight response stale. */
  function clearSaveQueue(reason: Error = new Error('Save cancelled')) {
    if (autosaveTimer.current) { clearTimeout(autosaveTimer.current); autosaveTimer.current = null; }
    clearRetryTimer();
    queueGenRef.current += 1;
    const p = pendingRef.current;
    pendingRef.current = null;
    if (p) p.reject(reason);
  }

  // Save queue: one in-flight request; newer saves replace the queued one
  // (latest-wins) and always send the latest lockVersion from the last response.
  async function runNextSave() {
    if (inFlightRef.current || unmountedRef.current) return;
    const job = pendingRef.current;
    if (!job) return;
    pendingRef.current = null;
    inFlightRef.current = true;
    const gen = queueGenRef.current;
    if (job.isAutosave) setSaveStatus('saving');
    try {
      const payload: any = {
        titleEn: job.snapshot.titleEn,
        titleMm: job.snapshot.titleMm,
        bodyJson: job.snapshot.bodyJson,
        expectedLockVersion: lockVersionRef.current,
      };
      if (job.isAutosave) payload.autosave = true;
      else payload.status = job.snapshot.status;
      const res = await api<{ lockVersion?: number }>(`/manual/manage/sections/${encodeURIComponent(slug)}`, {
        method: 'PATCH',
        body: payload,
      });
      if (gen !== queueGenRef.current) { job.reject(new Error('Save cancelled')); return; }
      if (typeof res?.lockVersion === 'number') {
        lockVersionRef.current = res.lockVersion;
        setLockVersion(res.lockVersion);
      }
      initialRef.current = { titleEn: job.snapshot.titleEn, titleMm: job.snapshot.titleMm, body: job.snapshot.body, status: job.snapshot.status };
      const latest = latestRef.current;
      const same = latest.titleEn === job.snapshot.titleEn && latest.titleMm === job.snapshot.titleMm && latest.body === job.snapshot.body && latest.status === job.snapshot.status;
      if (same) { setDirty(false); latestRef.current.dirty = false; }
      setConflict(null);
      clearRetryTimer();
      if (job.isAutosave) { setSaveStatus('saved'); setError(''); }
      job.resolve(res);
    } catch (e: any) {
      if (gen !== queueGenRef.current) { job.reject(e); return; }
      const isConflict = e?.status === 409 || (e?.message || '').toLowerCase().includes('conflict') || (e?.message || '').includes('409');
      if (isConflict) {
        // 409: drop any queued autosaves/manual saves and stale retry timers.
        clearSaveQueue(new Error('Conflict: save queue dropped'));
        const d = e?.details ?? {};
        setConflict({
          currentLockVersion: typeof d.currentLockVersion === 'number' ? d.currentLockVersion : null,
          bodyJson: d.bodyJson, bodyHtml: d.bodyHtml, updatedAt: d.updatedAt, updatedByName: d.updatedByName,
        });
        setSaveStatus('conflict');
        setError('Conflict: the page was changed by someone else. Choose Reload latest or Overwrite.');
      } else {
        setSaveStatus('error');
        setError(e?.message || 'Save failed');
        if (job.isAutosave && retryAttempt.current < 3) {
          const delay = [1000, 2000, 4000][retryAttempt.current];
          retryAttempt.current += 1;
          if (retryTimer.current) clearTimeout(retryTimer.current);
          retryTimer.current = setTimeout(() => {
            retryTimer.current = null;
            if (gen !== queueGenRef.current || unmountedRef.current) return;
            const cur = latestRef.current;
            if (cur.dirty && cur.status !== 'PUBLISHED' && (!cur.legacy || cur.legacyConfirmed)) {
              void enqueueSaveRef.current({ titleEn: cur.titleEn, titleMm: cur.titleMm, body: cur.body, bodyJson: cur.bodyJson, status: cur.status }, true).catch(() => {});
            }
          }, delay);
        }
      }
      job.reject(e);
    } finally {
      inFlightRef.current = false;
      if (pendingRef.current && !unmountedRef.current && gen === queueGenRef.current) void runNextSaveRef.current();
    }
  }
  const runNextSaveRef = useRef(runNextSave);
  runNextSaveRef.current = runNextSave;

  function enqueueSave(snapshot: SaveSnapshot, isAutosave: boolean): Promise<any> {
    return new Promise((resolve, reject) => {
      if (unmountedRef.current) { reject(new Error('Editor closed')); return; }
      const prev = pendingRef.current;
      if (prev) prev.resolve({ superseded: true });
      pendingRef.current = { snapshot, isAutosave, resolve, reject };
      void runNextSaveRef.current();
    });
  }
  const enqueueSaveRef = useRef(enqueueSave);
  enqueueSaveRef.current = enqueueSave;

  // Debounced autosave: 1.5s after last change, composition-aware. DRAFT only;
  // PUBLISHED pages save only on explicit Save; legacy pages wait for confirm.
  useEffect(() => {
    if (!section || !dirty || composing) return;
    if (status === 'PUBLISHED') return;
    if (legacy && !legacyConfirmed) return;
    if (conflict || overwriting) return;
    if (confirmClose) return;
    if (autosaveTimer.current) clearTimeout(autosaveTimer.current);
    if (retryTimer.current) clearTimeout(retryTimer.current);
    retryTimer.current = null;
    autosaveTimer.current = setTimeout(() => {
      autosaveTimer.current = null;
      const cur = latestRef.current;
      if (!cur.dirty || cur.status === 'PUBLISHED' || (cur.legacy && !cur.legacyConfirmed)) return;
      void enqueueSaveRef.current({ titleEn: cur.titleEn, titleMm: cur.titleMm, body: cur.body, bodyJson: cur.bodyJson, status: cur.status }, true).catch(() => {});
    }, 1500);
    return () => { if (autosaveTimer.current) clearTimeout(autosaveTimer.current); };
  }, [section, dirty, composing, status, legacy, legacyConfirmed, conflict, overwriting, confirmClose, titleEn, titleMm, body, bodyJson]);

  // Flush on unmount.
  useEffect(() => {
    return () => {
      unmountedRef.current = true;
      if (autosaveTimer.current) clearTimeout(autosaveTimer.current);
      if (retryTimer.current) clearTimeout(retryTimer.current);
      const cur = latestRef.current;
      if (cur.dirty && cur.status !== 'PUBLISHED' && (!cur.legacy || cur.legacyConfirmed) && cur.bodyJson) {
        const token = getToken();
        try {
          void fetch(`/api/manual/manage/sections/${encodeURIComponent(slug)}`, {
            method: 'PATCH', keepalive: true,
            headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
            body: JSON.stringify({ titleEn: cur.titleEn, titleMm: cur.titleMm, bodyJson: cur.bodyJson, expectedLockVersion: lockVersionRef.current, autosave: true }),
          }).catch(() => {});
        } catch { /* ignore */ }
      }
      if (autosaveTimer.current) { clearTimeout(autosaveTimer.current); autosaveTimer.current = null; }
      if (retryTimer.current) { clearTimeout(retryTimer.current); retryTimer.current = null; }
      queueGenRef.current += 1;
      const pending = pendingRef.current;
      pendingRef.current = null;
      if (pending) pending.reject(new Error('Editor closed'));
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [slug]);

  // Warn before leaving and best-effort flush draft autosave.
  useEffect(() => {
    if (!dirty) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      const cur = latestRef.current;
      if (cur.dirty && cur.status !== 'PUBLISHED' && (!cur.legacy || cur.legacyConfirmed) && cur.bodyJson) {
        const token = getToken();
        try {
          void fetch(`/api/manual/manage/sections/${encodeURIComponent(slug)}`, {
            method: 'PATCH', keepalive: true,
            headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
            body: JSON.stringify({ titleEn: cur.titleEn, titleMm: cur.titleMm, bodyJson: cur.bodyJson, expectedLockVersion: lockVersionRef.current, autosave: true }),
          }).catch(() => {});
        } catch { /* ignore */ }
      }
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [dirty, slug]);

  const retryAutosaveNow = () => {
    clearRetryTimer();
    setError('');
    const cur = latestRef.current;
    if (!cur.dirty || cur.status === 'PUBLISHED' || (cur.legacy && !cur.legacyConfirmed) || conflict) return;
    void enqueueSaveRef.current({ titleEn: cur.titleEn, titleMm: cur.titleMm, body: cur.body, bodyJson: cur.bodyJson, status: cur.status }, true).catch(() => {});
  };

  const requestClose = () => {
    if (!dirty) { clearSaveQueue(new Error('Editor closed')); onClose(); return; }
    setConfirmClose(true);
  };

  const discardAndClose = () => {
    clearSaveQueue(new Error('Editor closed'));
    latestRef.current.dirty = false;
    try { localStorage.removeItem(draftKey); } catch { /* ignore */ }
    setDirty(false);
    setConfirmClose(false);
    onClose();
  };

  const closeMoreToTrigger = () => {
    setMoreOpen(false);
    moreBtnRef.current?.focus();
  };

  const onMoreMenuKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Tab') {
      closeMoreToTrigger();
      return;
    }
    const items = moreMenuItems(e.currentTarget);
    if (!items.length) return;
    const idx = items.indexOf(document.activeElement as HTMLButtonElement);
    let next: HTMLButtonElement | undefined;
    if (e.key === 'ArrowDown') next = items[(idx + 1 + items.length) % items.length];
    else if (e.key === 'ArrowUp') next = items[(idx - 1 + items.length) % items.length];
    else if (e.key === 'Home') next = items[0];
    else if (e.key === 'End') next = items[items.length - 1];
    if (next) {
      e.preventDefault();
      next.focus();
    }
  };

  const discardDraft = () => {
    clearSaveQueue(new Error('Draft discarded'));
    const init = initialRef.current;
    if (init) { setTitleEn(init.titleEn); setTitleMm(init.titleMm); setBody(init.body); setStatus(init.status); }
    latestRef.current.dirty = false;
    try { localStorage.removeItem(draftKey); } catch { /* ignore */ }
    setDirty(false);
    setDraftRestored(false);
    setDraftSavedAt(null);
  };

  const confirmLegacy = () => {
    setLegacyConfirmed(true);
    latestRef.current.legacyConfirmed = true;
    setError('');
  };

  const reloadLatest = async () => {
    // Drop queued autosaves and stale retry timers before loading server state.
    clearSaveQueue(new Error('Reloaded latest'));
    setError('');
    setConflict(null);
    setSaveStatus('idle');
    try {
      const s = await api<EditableSection>(`/manual/manage/sections/${encodeURIComponent(slug)}`);
      let loadedJson = s.bodyJson ?? null;
      const isLegacy = loadedJson === null;
      if (isLegacy) {
        try { loadedJson = generateJSON(s.bodyHtml || '', createExtensions()); }
        catch { loadedJson = { type: 'doc', content: [{ type: 'paragraph' }] }; }
      }
      setSection(s);
      setShotCount(s._count?.attachments ?? 0);
      shotCountRef.current = s._count?.attachments ?? 0;
      setTitleEn(s.titleEn);
      setTitleMm(s.titleMm ?? '');
      setBody(s.bodyHtml ?? '');
      setBodyJson(loadedJson);
      setLockVersion(s.lockVersion ?? 0);
      lockVersionRef.current = s.lockVersion ?? 0;
      setStatus(s.status);
      setLegacy(isLegacy);
      setLegacyConfirmed(false);
      initialRef.current = { titleEn: s.titleEn, titleMm: s.titleMm ?? '', body: s.bodyHtml ?? '', status: s.status };
      setDirty(false);
      latestRef.current.dirty = false;
      setDraftRestored(false);
      setDraftSavedAt(null);
      try { localStorage.removeItem(draftKey); } catch { /* ignore */ }
      toast('Loaded the latest version');
    } catch (e) {
      setError((e as Error).message || 'Could not reload the latest version');
    }
  };

  const requestReload = () => {
    if (dirty || conflict) setConfirmReload(true);
    else void reloadLatest();
  };

  const startOverwrite = async () => {
    clearSaveQueue(new Error('Overwrite started'));
    setError('');
    try {
      const s = await api<EditableSection>(`/manual/manage/sections/${encodeURIComponent(slug)}`);
      setPendingOverwrite({ lockVersion: s.lockVersion ?? 0 });
    } catch (e) {
      setError((e as Error).message || 'Could not fetch the latest version');
    }
  };

  const confirmOverwrite = async () => {
    if (!pendingOverwrite) return;
    setOverwriting(true);
    clearSaveQueue(new Error('Overwrite started'));
    setError('');
    try {
      lockVersionRef.current = pendingOverwrite.lockVersion;
      setLockVersion(pendingOverwrite.lockVersion);
      setConflict(null);
      await enqueueSaveRef.current({ titleEn, titleMm, body, bodyJson, status }, false);
      latestRef.current.dirty = false;
      try { localStorage.removeItem(draftKey); } catch { /* ignore */ }
      setDirty(false);
      setDraftRestored(false);
      setDraftSavedAt(null);
      clearSaveQueue(new Error('Overwritten'));
      toast(status === 'PUBLISHED' ? 'Overwritten and published' : 'Overwritten as draft');
      setSection((prev) => (prev ? { ...prev, titleEn, titleMm, status, updatedAt: new Date().toISOString() } : prev));
      setSaveStatus('saved');
      onSaved();
    } catch (e) {
      setError((e as Error).message || 'Overwrite failed');
    } finally {
      setOverwriting(false);
      setPendingOverwrite(null);
    }
  };

  const closeDiff = () => {
    diffSeqRef.current += 1;
    setDiffVersion(null);
    setDiffLoading(false);
    setDiffError('');
    setDiffData(null);
  };

  const loadVersions = async (forceOpen = false) => {
    const opening = forceOpen || !showVersions;
    if (!opening) {
      setShowVersions(false);
      closeDiff();
      return;
    }
    setShowVersions(true);
    setVersionsLoading(true);
    setVersionsError('');
    try {
      const rows = await api<{ id: string; titleEn: string; status: string; savedByName: string | null; createdAt: string; hasPhotos?: boolean }[]>(
        `/manual/manage/sections/${encodeURIComponent(slug)}/versions`,
      );
      setVersions(rows);
      if (!forceOpen) window.setTimeout(() => versionsPanelRef.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }), 50);
    } catch (e) {
      setVersionsError((e as Error).message || 'Could not load versions');
    } finally {
      setVersionsLoading(false);
    }
  };

  const loadScreenshots = async () => {
    setScreenshotsLoading(true);
    setScreenshotsError('');
    try {
      const rows = await api<ScreenshotRow[]>(`/manual/manage/sections/${encodeURIComponent(slug)}/screenshots`);
      setScreenshots(rows);
      setShotCount(rows.length);
      shotCountRef.current = rows.length;
    } catch (e) {
      setScreenshotsError((e as Error).message || 'Could not load screenshots');
    } finally {
      setScreenshotsLoading(false);
    }
  };

  const toggleScreenshots = () => {
    const next = !screenshotsOpen;
    setScreenshotsOpen(next);
    if (next) void loadScreenshots();
  };

  const removeScreenshot = async (shot: ScreenshotRow) => {
    // Unsaved editor content may already use this image even though the saved
    // body does not reference it yet. Never delete an image still on paper.
    if ((body ?? '').includes(shot.id) || JSON.stringify(bodyJson ?? '').includes(shot.id)) {
      setScreenshotsError('This screenshot is still used in the editor. Remove it from the page content first.');
      return;
    }
    setRemovingShotId(shot.id);
    setScreenshotsError('');
    try {
      await api(`/manual/manage/sections/${encodeURIComponent(slug)}/screenshots/${encodeURIComponent(shot.id)}`, { method: 'DELETE' });
      setScreenshots((prev) => prev.filter((x) => x.id !== shot.id));
      setShotCount((c) => { const n = Math.max(0, c - 1); shotCountRef.current = n; return n; });
      toast('Screenshot removed');
    } catch (e) {
      setScreenshotsError((e as Error).message || 'Could not remove screenshot');
    } finally {
      setRemovingShotId(null);
    }
  };

  const openDiff = async (v: { id: string; titleEn: string; createdAt: string }) => {
    const seq = diffSeqRef.current + 1;
    diffSeqRef.current = seq;
    setDiffVersion(v);
    setDiffLoading(true);
    setDiffError('');
    setDiffData(null);
    try {
      const old = await api<{ titleEn: string; titleMm?: string | null; status: string; bodyHtml: string }>(
        `/manual/manage/sections/${encodeURIComponent(slug)}/versions/${encodeURIComponent(v.id)}`,
      );
      if (seq !== diffSeqRef.current) return;
      const oldLines = htmlToDiffLines(old.bodyHtml || '');
      const newLines = htmlToDiffLines(body || '');
      setDiffData({
        titleOld: old.titleEn,
        titleNew: titleEn,
        statusOld: old.status,
        statusNew: status,
        lines: diffLines(oldLines, newLines),
      });
    } catch (e) {
      if (seq !== diffSeqRef.current) return;
      setDiffError((e as Error).message || 'Could not load version');
    } finally {
      if (seq === diffSeqRef.current) setDiffLoading(false);
    }
  };

  const restoreVersion = async (versionId: string) => {
    setRestoring(versionId);
    setError('');
    try {
      await api(`/manual/manage/sections/${encodeURIComponent(slug)}/versions/${encodeURIComponent(versionId)}/restore`, { method: 'POST' });
      toast('Version restored');
      try { localStorage.removeItem(draftKey); } catch { /* ignore */ }
      setDirty(false);
      latestRef.current.dirty = false;
      setConfirmRestore(null);
      onSaved();
      onClose();
    } finally {
      setRestoring(null);
    }
  };

  const deleteVersion = async (versionId: string) => {
    setDeleting(versionId);
    setError('');
    try {
      await api(`/manual/manage/sections/${encodeURIComponent(slug)}/versions/${encodeURIComponent(versionId)}`, { method: 'DELETE' });
      setVersions((vs) => vs.filter((v) => v.id !== versionId));
      if (diffVersion?.id === versionId) closeDiff();
      setConfirmDelete(null);
      toast('Version deleted');
    } finally {
      setDeleting(null);
    }
  };

  const uploadImage = async (file: File): Promise<string> => {
    if (!section) throw new Error('No section');
    if (shotCountRef.current >= 20) {
      throw new Error('A manual page is limited to 20 screenshots. Remove an unused screenshot first.');
    }
    setError('');
    const prepared = await compressImageFile(file);
    const fd = new FormData();
    fd.append('file', prepared);
    const res = await fetch(`/api/manual/manage/sections/${encodeURIComponent(section.slug)}/screenshot`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${getToken()}` },
      body: fd,
    });
    if (!res.ok) {
      const detail = await res.json().catch(() => null);
      throw new Error(detail?.message || `Upload failed (${res.status})`);
    }
    const saved = (await res.json()) as { id: string; filename: string };
    const path = `/api/attachments/${saved.id}/download`;
    setShotCount((c) => { const n = Math.min(20, c + 1); shotCountRef.current = n; return n; });
    if (screenshotsOpen) void loadScreenshots();
    toast('Image inserted');
    return path;
  };
  const upload = uploadImage;

  const save = async () => {
    if (legacy && !legacyConfirmed) {
      setError('Confirm the legacy content before saving.');
      return;
    }
    // Clean pages need no save (the Save button is disabled; Ctrl+S also
    // stops here so it cannot create needless versions/audit rows).
    if (!latestRef.current.dirty && !(legacy && legacyConfirmed)) return;
    if (saveBusyRef.current) return;
    saveBusyRef.current = true;
    setSaving(true);
    clearSaveQueue(new Error('Manual save started'));
    setError('');
    try {
      await enqueueSaveRef.current({ titleEn, titleMm, body, bodyJson, status }, false);
      latestRef.current.dirty = false;
      try { localStorage.removeItem(draftKey); } catch { /* ignore */ }
      setDirty(false);
      setDraftRestored(false);
      setDraftSavedAt(null);
      clearSaveQueue(new Error('Saved'));
      setSection((prev) => (prev ? { ...prev, titleEn, titleMm, status, updatedAt: new Date().toISOString() } : prev));
      setSaveStatus('saved');
      toast(status === 'PUBLISHED' ? 'Saved and published' : 'Saved as draft');
      onSaved();
      // Stay in the editor after saving, like the mock; only Close leaves.
    } catch (e) {
      setError((e as Error).message || 'Save failed');
    } finally {
      saveBusyRef.current = false;
      setSaving(false);
    }
  };
  saveRef.current = () => { void save(); };

  const counts = useMemo(() => countManualText(body), [body]);

  // Download the current content as one standalone HTML file, with images
  // embedded as data URLs so the file works offline.
  const downloadHtml = async () => {
    if (!section) return;
    setExporting(true);
    setError('');
    try {
      const doc = new DOMParser().parseFromString(body || '<p></p>', 'text/html');
      for (const img of Array.from(doc.querySelectorAll('img'))) {
        const src = img.getAttribute('src') || '';
        if (!/^\/api\/attachments\/[0-9a-fA-F-]{36}\/download$/.test(src)) continue;
        try {
          const res = await fetch(src, { headers: { Authorization: `Bearer ${getToken()}` } });
          if (!res.ok) continue;
          const blob = await res.blob();
          const dataUrl = await new Promise<string>((resolve, reject) => {
            const fr = new FileReader();
            fr.onload = () => resolve(String(fr.result));
            fr.onerror = () => reject(fr.error);
            fr.readAsDataURL(blob);
          });
          img.setAttribute('src', dataUrl);
        } catch { /* keep the stored path if this image cannot be fetched */ }
      }
      const docTitle = titleMm || titleEn || section.titleEn || slug;
      const sub = titleEn && titleMm && titleMm !== titleEn ? `<p class="sub">${escapeHtml(titleEn)}</p>` : '';
      const html = `<!doctype html>\n<html lang="my">\n<head>\n<meta charset="utf-8">\n<meta name="viewport" content="width=device-width,initial-scale=1">\n<title>${escapeHtml(docTitle)}</title>\n<style>${EXPORT_CSS}</style>\n</head>\n<body>\n<article class="doc">\n<h1>${escapeHtml(titleMm || titleEn || '')}</h1>\n${sub}\n${doc.body.innerHTML}\n</article>\n</body>\n</html>\n`;
      const url = URL.createObjectURL(new Blob([html], { type: 'text/html;charset=utf-8' }));
      const a = document.createElement('a');
      a.href = url;
      a.download = `${slug}.html`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      toast('HTML file downloaded');
    } catch (e) {
      setError((e as Error).message || 'Download failed');
    } finally {
      setExporting(false);
    }
  };

  const legacySave = legacy && legacyConfirmed;
  const canSave = !!section && !saving && !conflict && (!legacy || legacyConfirmed) && (dirty || legacySave);
  const saveClean = !dirty && !legacySave;
  const canReload = dirty || !!conflict || draftRestored;
  const atShotLimit = shotCount >= 20;
  const showAlerts = !!error || draftRestored || (dirty && !draftRestored) || (legacy && !legacyConfirmed) || !!conflict || showVersions;

  return (
    <>
    <div className={`word-shell${theme === 'dark' ? ' word-theme-dark' : ''}${compactToolbar ? ' is-compact-toolbar' : ''}`}>
      <header className="word-appbar">
        <div className="word-brand">
          <span className="word-logo" aria-hidden="true">A</span>
          <input
            className="word-title"
            aria-label="Title (Myanmar)"
            placeholder={titleEn || 'Document title'}
            value={titleMm}
            maxLength={200}
            onChange={(e) => setTitleMm(e.target.value)}
          />
        </div>
        <div className="word-appbar-actions">
          <div className="word-appbar-group" role="group" aria-label="Page">
            <button
              type="button"
              className={`word-abtn${metaOpen ? ' is-on' : ''}`}
              title="Page info (English title / Status / Slug)"
              aria-label="Page info"
              aria-expanded={metaOpen}
              aria-pressed={metaOpen}
              onClick={() => setMetaOpen((v) => !v)}
            >
              <EditorIcon name="info" /> <span className="word-abtn-text">Info</span>
            </button>
            <button
              type="button"
              className={`word-abtn${showVersions ? ' is-on' : ''}`}
              onClick={() => void loadVersions()}
              title="Version history"
              aria-label="Version history"
              aria-expanded={showVersions}
              aria-pressed={showVersions}
            >
              <EditorIcon name="history" /> <span className="word-abtn-text">History</span>
            </button>
            <button
              type="button"
              className={`word-abtn${screenshotsOpen ? ' is-on' : ''}`}
              title="Screenshots on this page (limit 20)"
              aria-label={`Screenshots on this page (${shotCount}/20)`}
              aria-expanded={screenshotsOpen}
              aria-pressed={screenshotsOpen}
              onClick={toggleScreenshots}
            >
              <EditorIcon name="camera" /> {shotCount}/20
            </button>
          </div>
          <span className="word-appbar-sep" aria-hidden="true" />
          <div className="word-appbar-group" role="group" aria-label="View">
            <button
              type="button"
              className="word-abtn word-abtn-collapse"
              aria-label={layoutMode === 'preview' ? 'Back to edit' : 'Preview'}
              aria-pressed={layoutMode === 'preview'}
              onClick={() => setLayoutMode((m) => (m === 'editor' ? 'preview' : 'editor'))}
              title={layoutMode === 'preview' ? 'Back to edit' : 'Preview'}
            >
              <EditorIcon name={layoutMode === 'preview' ? 'edit' : 'eye'} /> <span className="word-abtn-text">{layoutMode === 'preview' ? 'Back to edit' : 'Preview'}</span>
            </button>
          </div>
          <span className="word-appbar-sep" aria-hidden="true" />
          <div className="word-appbar-group" role="group" aria-label="File">
            <button
              type="button"
              className="word-abtn word-abtn-collapse word-appbar-secondary"
              disabled={!canReload}
              onClick={requestReload}
              aria-label="Reload last saved"
              title={canReload ? 'Reload last saved' : 'Nothing to reload — current content is saved'}
            >
              <EditorIcon name="reload" /> <span className="word-abtn-text">Reload</span>
            </button>
            <button
              type="button"
              className="word-abtn word-abtn-collapse word-appbar-secondary"
              disabled={exporting || !section}
              onClick={() => void downloadHtml()}
              aria-label="Download HTML"
              title="Download as HTML"
            >
              <EditorIcon name="download" /> <span className="word-abtn-text">{exporting ? 'Exporting…' : 'Download'}</span>
            </button>
            <button
              type="button"
              className="word-abtn word-icon-btn word-appbar-secondary"
              title={compactToolbar ? 'Compact toolbar is on — click for normal height' : 'Compact toolbar — more writing space'}
              aria-label="Compact toolbar"
              aria-pressed={compactToolbar}
              onClick={toggleCompactToolbar}
            >
              <EditorIcon name="compact" />
            </button>
            <button
              type="button"
              className="word-abtn word-icon-btn word-appbar-secondary"
              title={theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}
              aria-label={theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}
              aria-pressed={theme === 'dark'}
              onClick={toggleTheme}
            >
              <EditorIcon name={theme === 'dark' ? 'sun' : 'moon'} />
            </button>
            <div className="word-more-wrap" ref={moreRef}>
              <button
                ref={moreBtnRef}
                type="button"
                className={`word-abtn${moreOpen ? ' is-on' : ''}`}
                aria-label="More actions"
                title="More actions"
                aria-haspopup="menu"
                aria-controls={moreOpen ? 'word-more-menu' : undefined}
                aria-expanded={moreOpen}
                onClick={() => setMoreOpen((v) => !v)}
                onKeyDown={(e) => {
                  if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
                  e.preventDefault();
                  if (moreOpen) {
                    const items = moreMenuItems(moreMenuRef.current);
                    const target = e.key === 'ArrowUp' ? items[items.length - 1] : items[0];
                    target?.focus();
                  } else {
                    moreFocusLastRef.current = e.key === 'ArrowUp';
                    setMoreOpen(true);
                  }
                }}
              >
                <EditorIcon name="more" /> <span className="word-abtn-text">More</span>
              </button>
              {moreOpen && (
                <div
                  ref={moreMenuRef}
                  id="word-more-menu"
                  className="word-more-menu"
                  role="menu"
                  aria-label="More actions"
                  onKeyDown={onMoreMenuKeyDown}
                >
                  <button
                    type="button"
                    role="menuitem"
                    tabIndex={-1}
                    className="word-more-item"
                    onClick={() => { closeMoreToTrigger(); toggleTheme(); }}
                  >
                    <EditorIcon name={theme === 'dark' ? 'sun' : 'moon'} /> {theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}
                  </button>
                  <button
                    type="button"
                    role="menuitemcheckbox"
                    aria-checked={compactToolbar}
                    tabIndex={-1}
                    className="word-more-item"
                    title="Compact toolbar — more writing space"
                    onClick={() => { closeMoreToTrigger(); toggleCompactToolbar(); }}
                  >
                    <EditorIcon name="compact" /> Compact toolbar
                    {compactToolbar && <span className="word-more-check"><EditorIcon name="check" size={14} /></span>}
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    tabIndex={-1}
                    className="word-more-item"
                    disabled={!canReload}
                    title={canReload ? 'Reload last saved' : 'Nothing to reload — current content is saved'}
                    onClick={() => { closeMoreToTrigger(); requestReload(); }}
                  >
                    <EditorIcon name="reload" /> Reload
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    tabIndex={-1}
                    className="word-more-item"
                    disabled={exporting || !section}
                    onClick={() => { closeMoreToTrigger(); void downloadHtml(); }}
                  >
                    <EditorIcon name="download" /> {exporting ? 'Exporting…' : 'Download HTML'}
                  </button>
                </div>
              )}
            </div>
          </div>
          <span className="word-appbar-sep" aria-hidden="true" />
          <div className="word-appbar-group" role="group" aria-label="Save and close">
            <button
              type="button"
              className={`word-save${saveClean ? ' is-clean' : ''}`}
              disabled={!canSave}
              onClick={() => void save()}
              title={saveClean ? 'All changes saved' : 'Save (Ctrl+S)'}
            >
              {saving ? 'Saving…' : saveClean ? '✓ Saved' : 'Save'}
            </button>
            <button
              type="button"
              className="word-abtn word-icon-btn"
              aria-label="Close editor"
              title={dirty ? 'Close (unsaved changes)' : 'Close'}
              onClick={requestClose}
            >
              <EditorIcon name="close" size={17} />
            </button>
          </div>
        </div>
      </header>

      {screenshotsOpen && (
        <div className="word-shot-panel" role="dialog" aria-label="Screenshots on this page">
          <div className="word-shot-head">
            <span>Screenshots on this page ({shotCount}/20)</span>
            <button
              type="button"
              className="word-shot-close"
              aria-label="Close screenshots list"
              onClick={() => setScreenshotsOpen(false)}
            >
              ×
            </button>
          </div>
          {screenshotsLoading ? (
            <div className="word-shot-empty">Loading…</div>
          ) : screenshotsError ? (
            <div className="word-shot-error">{screenshotsError}</div>
          ) : screenshots.length === 0 ? (
            <div className="word-shot-empty">No screenshots uploaded for this page yet.</div>
          ) : (
            <ul className="word-shot-list">
              {screenshots.map((s) => {
                const usedNow = s.used || (body ?? '').includes(s.id) || JSON.stringify(bodyJson ?? '').includes(s.id);
                return (
                  <li key={s.id} className="word-shot-row">
                    <div className="word-shot-info">
                      <div className="word-shot-name" title={s.filename}>{s.filename}</div>
                      <div className="word-shot-meta">
                        {fmtBytes(s.size)} · {usedNow ? 'In use on page' : 'Unused'}
                      </div>
                    </div>
                    <button
                      type="button"
                      className="word-shot-del"
                      disabled={usedNow || removingShotId === s.id}
                      title={usedNow ? 'Still used on the page — remove it from the page content first' : 'Delete this unused screenshot file'}
                      onClick={() => setConfirmRemoveShot(s)}
                    >
                      {removingShotId === s.id ? '…' : usedNow ? 'In use' : 'Remove'}
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
          {atShotLimit && (
            <div className="word-shot-limit">Limit reached (20/20). Remove an unused screenshot before uploading a new one.</div>
          )}
        </div>
      )}

      <div className="word-main">
        {!section && !error ? (
          <div className="word-loading">Loading…</div>
        ) : !section ? (
          <div className="word-alerts">
            <div className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-600" role="alert">{error}</div>
            <button type="button" className="word-abtn" onClick={() => void reloadLatest()}>Retry</button>
          </div>
        ) : (
          <>
            {showAlerts && (
            <div className="word-alerts">
              {error ? (
                <div className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-600" role="alert">{error}</div>
              ) : null}
              {draftRestored && (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-900" role="status">
                  <span>Draft restored{draftSavedAt ? ` (${draftSavedAt})` : ''}.</span>
                  <button type="button" className="font-medium underline" onClick={discardDraft}>Discard draft</button>
                </div>
              )}
              {dirty && !draftRestored && (
                <div className="rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-900" role="status">
                  {status === 'PUBLISHED'
                    ? 'Unsaved changes — this page is published. Live still shows the saved version. Press Save (Ctrl+S) to update Live.'
                    : `Unsaved changes${draftSavedAt ? ` — draft saved ${draftSavedAt}` : ''}.`}
                </div>
              )}
              {legacy && !legacyConfirmed && (
                <div className="rounded-lg bg-orange-50 px-3 py-2 text-xs text-orange-900" role="status">
                  <div className="font-medium">Legacy content</div>
                  <p className="mt-0.5">This page was converted from old HTML. Review it, then confirm before saving. Autosave is off until you confirm.</p>
                  <button
                    type="button"
                    className="mt-1.5 rounded bg-orange-600 px-2 py-1 font-medium text-white"
                    onClick={confirmLegacy}
                  >
                    Confirm and edit
                  </button>
                </div>
              )}
              {conflict && (
                <div className="rounded-lg bg-red-50 px-3 py-2 text-xs text-red-800" role="alert">
                  <div className="font-medium">Conflict: this page was changed by someone else.</div>
                  <p className="mt-0.5">Your content is still here. Reload the latest server version, or overwrite it. Overwrite snapshots the server version first.</p>
                  <div className="mt-1.5 flex flex-wrap gap-2">
                    <button
                      type="button"
                      className="rounded bg-white px-2 py-1 font-medium text-red-700 ring-1 ring-red-300"
                      onClick={() => void reloadLatest()}
                    >
                      Reload latest
                    </button>
                    <button
                      type="button"
                      className="rounded bg-red-600 px-2 py-1 font-medium text-white"
                      onClick={() => void startOverwrite()}
                    >
                      Overwrite…
                    </button>
                  </div>
                </div>
              )}
              {showVersions && (
                <div ref={versionsPanelRef} className="rounded-lg border border-gray-200 bg-white/80 px-3 py-2 text-xs" role="region" aria-label="Version history" aria-busy={versionsLoading}>
                  <div className="mb-1 font-medium text-gray-700">Version history</div>
                  {versionsLoading ? (
                    <div className="text-gray-400">Loading versions…</div>
                  ) : versionsError ? (
                    <div className="flex flex-wrap items-center gap-2 text-red-600">
                      <span>{versionsError}</span>
                      <button
                        type="button"
                        onClick={() => void loadVersions(true)}
                        className="rounded bg-gray-100 px-2 py-0.5 font-medium text-gray-700 hover:bg-gray-200"
                      >
                        Retry
                      </button>
                    </div>
                  ) : versions.length === 0 ? (
                    <div className="text-gray-400">No earlier versions yet.</div>
                  ) : (
                    <ul className="divide-y divide-gray-100">
                      {versions.map((v) => (
                        <li key={v.id} className="flex flex-wrap items-center justify-between gap-2 py-1.5">
                          <span>{v.hasPhotos ? '📷 ' : ''}{v.titleEn} · {v.status}{v.savedByName ? ` · ${v.savedByName}` : ''} · {fmtDateTime(v.createdAt)}</span>
                          <div className="flex gap-1">
                            <button
                              type="button"
                              disabled={versionsBusy}
                              onClick={() => void openDiff(v)}
                              className="rounded bg-gray-100 px-2 py-1 font-medium text-gray-700 hover:bg-gray-200 disabled:opacity-50"
                            >
                              Diff
                            </button>
                            <button
                              type="button"
                              disabled={versionsBusy}
                              onClick={() => setConfirmRestore(v.id)}
                              className="rounded bg-blue-600 px-2 py-1 font-medium text-white disabled:opacity-50"
                            >
                              {restoring === v.id ? 'Restoring…' : 'Restore'}
                            </button>
                            <button
                              type="button"
                              disabled={versionsBusy}
                              onClick={() => setConfirmDelete(v.id)}
                              className="rounded bg-red-600 px-2 py-1 font-medium text-white disabled:opacity-50"
                            >
                              {deleting === v.id ? 'Deleting…' : 'Delete'}
                            </button>
                          </div>
                        </li>
                      ))}
                    </ul>
                  )}
                  {diffVersion && (
                    <div className="mt-2 border-t border-gray-100 pt-2">
                      <div className="mb-1 flex items-center justify-between gap-2">
                        <span className="font-medium text-gray-700">Diff — {fmtDateTime(diffVersion.createdAt)} → Current</span>
                        <button
                          type="button"
                          onClick={closeDiff}
                          className="rounded bg-gray-100 px-2 py-0.5 text-gray-600 hover:bg-gray-200"
                        >
                          Close diff
                        </button>
                      </div>
                      {diffLoading ? (
                        <div className="text-gray-400">Loading diff…</div>
                      ) : diffError ? (
                        <div className="text-red-600">{diffError}</div>
                      ) : diffData && (
                        <>
                          {(diffData.titleOld !== diffData.titleNew || diffData.statusOld !== diffData.statusNew) && (
                            <div className="mb-1 space-y-0.5">
                              {diffData.titleOld !== diffData.titleNew && (
                                <div>
                                  <span className="rounded bg-red-50 px-1 text-red-700">- {diffData.titleOld}</span>{' '}
                                  <span className="rounded bg-emerald-50 px-1 text-emerald-700">+ {diffData.titleNew}</span>
                                </div>
                              )}
                              {diffData.statusOld !== diffData.statusNew && (
                                <div>
                                  Status: <span className="rounded bg-red-50 px-1 text-red-700">- {diffData.statusOld}</span>{' '}
                                  <span className="rounded bg-emerald-50 px-1 text-emerald-700">+ {diffData.statusNew}</span>
                                </div>
                              )}
                            </div>
                          )}
                          {diffData.lines.every((l) => l.type === 'same') ? (
                            <div className="text-gray-500">No changes in body text or images between this version and the current editor content.</div>
                          ) : (
                            <div className="max-h-60 overflow-y-auto rounded border border-gray-100 bg-gray-50 font-mono text-[11px] leading-5">
                              {diffData.lines.map((l, i) => (
                                <div
                                  key={i}
                                  className={`whitespace-pre-wrap px-2 py-0.5 ${
                                    l.type === 'add' ? 'bg-emerald-50 text-emerald-800' : l.type === 'del' ? 'bg-red-50 text-red-800' : 'text-gray-500'
                                  }`}
                                >
                                  <span className="mr-1 select-none">{l.type === 'add' ? '+' : l.type === 'del' ? '-' : ' '}</span>
                                  {l.text}
                                </div>
                              ))}
                            </div>
                          )}
                        </>
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>
            )}

            {layoutMode === 'editor' ? (
              <>
                {metaOpen && (
                <div className="word-meta">
                  <label className="word-meta-field">
                    <span>Title (English)</span>
                    <input value={titleEn} onChange={(e) => setTitleEn(e.target.value)} maxLength={200} aria-label="Title (English)" />
                  </label>
                  <label className="word-meta-field">
                    <span>Status</span>
                    <select value={status} onChange={(e) => setStatus(e.target.value)} aria-label="Status">
                      <option value="DRAFT">Draft</option>
                      <option value="PUBLISHED">Published</option>
                    </select>
                  </label>
                  <span className="word-meta-slug" title={section.updatedAt ? `/manual/${slug} — edited ${fmtDateTime(section.updatedAt)}` : `/manual/${slug}`}>
                    /manual/{slug}
                  </span>
                </div>
                )}
                <TiptapEditor
                  value={bodyJson}
                  onChange={(j, h) => { setBodyJson(j); setBody(h); }}
                  minHeight={480}
                  titleMm={titleMm}
                  titleEn={titleEn}
                  onImageFile={(f) => uploadImage(f)}
                  imageDisabled={atShotLimit}
                  onCompositionStart={() => setComposing(true)}
                  onCompositionEnd={() => setComposing(false)}
                />
              </>
            ) : (
              <div className="word-canvas">
                <article className="word-paper preview-paper">
                  <h2 className="text-xl font-bold tracking-tight text-gray-900">{titleMm || titleEn || 'Untitled'}</h2>
                  {titleEn && titleMm && titleMm !== titleEn ? <div className="mt-0.5 text-sm text-gray-500 word-doc-sub">{titleEn}</div> : null}
                  {body.trim() ? (
                    previewHtml
                      ? <ManualBody html={previewHtml} />
                      : <p className="text-sm text-gray-400">Loading preview…</p>
                  ) : (
                    <p className="text-sm text-gray-400">Nothing to preview yet</p>
                  )}
                </article>
              </div>
            )}
          </>
        )}
      </div>

      <footer className="word-statusbar">
        <span className="word-draft" aria-live="polite">
          {!section
            ? ''
            : saveStatus === 'saving'
              ? '● Autosaving…'
              : saveStatus === 'error'
                ? '● Autosave failed'
                : saveStatus === 'conflict'
                  ? '● Conflict'
                  : dirty
                    ? status === 'PUBLISHED'
                      ? '● Unsaved changes — press Save to update Live'
                      : draftSavedAt
                        ? `● Draft auto-saved ${draftSavedAt}`
                        : '● Unsaved changes'
                    : '● Saved'}
        </span>
        <span className="word-status-right">
          {saveStatus === 'error' && (
            <button type="button" className="word-retry" onClick={retryAutosaveNow}>Retry</button>
          )}
          <span className="word-counts">
            {counts.words.toLocaleString()} words · {counts.chars.toLocaleString()} chars
          </span>
        </span>
      </footer>
    </div>
    {confirmClose ? (
      <ConfirmDialog
        role="alertdialog"
        title="Close without saving?"
        description={
          dirty ? (
            <>Unsaved changes{draftSavedAt ? ` (draft ${draftSavedAt})` : ''} will be lost. Close the editor anyway?</>
          ) : (
            <>Close the editor?</>
          )
        }
        confirmLabel={dirty ? 'Discard and close' : 'Close editor'}
        variant={dirty ? 'danger' : 'primary'}
        onConfirm={discardAndClose}
        onClose={() => setConfirmClose(false)}
      />
    ) : null}
    {confirmReload ? (
      <ConfirmDialog
        title="Reload saved version?"
        description={
          dirty ? (
            <>Unsaved changes{draftSavedAt ? ` (draft ${draftSavedAt})` : ''} will be lost. Reload the latest saved version from the server.</>
          ) : (
            <>Reload the latest saved version from the server.</>
          )
        }
        confirmLabel="Reload"
        variant="danger"
        onConfirm={() => { setConfirmReload(false); void reloadLatest(); }}
        onClose={() => setConfirmReload(false)}
      />
    ) : null}
    {confirmRestore ? (
      <ConfirmDialog
        title="Restore this version?"
        description={
          dirty ? (
            <>Unsaved changes{draftSavedAt ? ` (draft saved ${draftSavedAt})` : ''} will be lost. The page will revert to the selected version and the editor will close.</>
          ) : (
            <>The page will revert to the selected version and the editor will close.</>
          )
        }
        confirmLabel="Restore version"
        variant="danger"
        confirmDisabled={restoring !== null}
        onConfirm={() => restoreVersion(confirmRestore)}
        onClose={() => { if (restoring === null) setConfirmRestore(null); }}
      />
    ) : null}
    {confirmDelete ? (
      <ConfirmDialog
        title="Delete this version?"
        description={<>This saved version will be removed permanently. This cannot be undone.</>}
        confirmLabel="Delete version"
        variant="danger"
        confirmDisabled={deleting !== null}
        onConfirm={() => deleteVersion(confirmDelete)}
        onClose={() => { if (deleting === null) setConfirmDelete(null); }}
      />
    ) : null}
    {confirmRemoveShot ? (
      <ConfirmDialog
        title={`Remove “${confirmRemoveShot.filename}”?`}
        description={<>Delete this unused screenshot file? This cannot be undone.</>}
        confirmLabel="Remove screenshot"
        variant="danger"
        confirmDisabled={removingShotId === confirmRemoveShot.id}
        onConfirm={() => { const shot = confirmRemoveShot; setConfirmRemoveShot(null); void removeScreenshot(shot); }}
        onClose={() => setConfirmRemoveShot(null)}
      />
    ) : null}
    {pendingOverwrite ? (
      <ConfirmDialog
        title="Overwrite the latest version?"
        description={<>Someone else changed this page. Your content will replace the latest server version. The server version is snapshotted first. This cannot be undone.</>}
        confirmLabel="Overwrite"
        variant="danger"
        confirmDisabled={overwriting}
        onConfirm={confirmOverwrite}
        onClose={() => { if (!overwriting) setPendingOverwrite(null); }}
      />
    ) : null}
  </>
  );
}
