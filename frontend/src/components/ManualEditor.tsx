import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { generateJSON } from '@tiptap/core';
import { api, getToken } from '../api';
import { createExtensions } from '../manual/tiptap-extensions';
import { Badge, Button, Input, Select } from '../components/ui';
import { ManualBody } from '../components/ManualBody';
import { fmtDateTime } from '../util/yangonTime';
import { Modal } from '../components/Modal';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { TiptapEditor } from '../components/TiptapEditor';
import { toast } from '../components/Toast';
import { useLatestRequest } from '../util/latestRequest';
import { mintPreviewUrl } from '../util/previewTicket';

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
  const [discardArmed, setDiscardArmed] = useState(false);
  const [showVersions, setShowVersions] = useState(false);
  const [versions, setVersions] = useState<{ id: string; titleEn: string; status: string; savedByName: string | null; createdAt: string }[]>([]);
  const [restoring, setRestoring] = useState<string | null>(null);
  const [confirmRestore, setConfirmRestore] = useState<string | null>(null);
  const initialRef = useRef<{ titleEn: string; titleMm: string; body: string; status: string } | null>(null);
  const latestRef = useRef<{ titleEn: string; titleMm: string; body: string; bodyJson: any; status: string; dirty: boolean; legacy: boolean; legacyConfirmed: boolean }>({
    titleEn: '', titleMm: '', body: '', bodyJson: null, status: 'DRAFT', dirty: false, legacy: false, legacyConfirmed: false,
  });
  const draftKey = `ams_manual_draft_${slug}`;
  const [layoutMode, setLayoutMode] = useState<'editor' | 'preview'>('editor');
  const saveRef = useRef<() => void>(() => {});

  // Ctrl+S saves, like the mock editor.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        saveRef.current();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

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
    setDiscardArmed(false);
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

  // Mint preview tickets for images in the live preview.
  useEffect(() => {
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
  }, [body]);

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
  }, [section, dirty, composing, status, legacy, legacyConfirmed, conflict, overwriting, titleEn, titleMm, body, bodyJson]);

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
    if (!discardArmed) { setDiscardArmed(true); return; }
    clearSaveQueue(new Error('Editor closed'));
    try { localStorage.removeItem(draftKey); } catch { /* ignore */ }
    setDirty(false);
    onClose();
  };

  const discardDraft = () => {
    clearSaveQueue(new Error('Draft discarded'));
    const init = initialRef.current;
    if (init) { setTitleEn(init.titleEn); setTitleMm(init.titleMm); setBody(init.body); setStatus(init.status); }
    try { localStorage.removeItem(draftKey); } catch { /* ignore */ }
    setDirty(false);
    setDraftRestored(false);
    setDraftSavedAt(null);
    setDiscardArmed(false);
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
      onSaved();
      onClose();
    } catch (e) {
      setError((e as Error).message || 'Overwrite failed');
    } finally {
      setOverwriting(false);
      setPendingOverwrite(null);
    }
  };

  const loadVersions = async () => {
    setShowVersions((v) => !v);
    try {
      const rows = await api<{ id: string; titleEn: string; status: string; savedByName: string | null; createdAt: string }[]>(
        `/manual/manage/sections/${encodeURIComponent(slug)}/versions`,
      );
      setVersions(rows);
    } catch (e) {
      setError((e as Error).message || 'Could not load versions');
    }
  };

  const restoreVersion = async (versionId: string) => {
    setRestoring(versionId);
    setError('');
    try {
      await api(`/manual/manage/sections/${encodeURIComponent(slug)}/versions/${encodeURIComponent(versionId)}/restore`, { method: 'POST' });
      toast('Version restored — reload the page');
      try { localStorage.removeItem(draftKey); } catch { /* ignore */ }
      setDirty(false);
      latestRef.current.dirty = false;
      onSaved();
      onClose();
    } catch (e) {
      setError((e as Error).message || 'Restore failed');
      throw e instanceof Error ? e : new Error('Restore failed');
    } finally {
      setRestoring(null);
      setConfirmRestore(null);
    }
  };

  const uploadImage = async (file: File): Promise<string> => {
    if (!section) throw new Error('No section');
    setError('');
    const fd = new FormData();
    fd.append('file', file);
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
    toast('ပုံ ထည့်ပြီးပါပြီ');
    return path;
  };
  const upload = uploadImage;

  const save = async () => {
    if (legacy && !legacyConfirmed) {
      setError('Confirm the legacy content before saving.');
      return;
    }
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
      toast(status === 'PUBLISHED' ? 'Saved and published' : 'Saved as draft');
      onSaved();
      onClose();
    } catch (e) {
      setError((e as Error).message || 'Save failed');
    } finally {
      setSaving(false);
    }
  };
  saveRef.current = () => { void save(); };

  const counts = useMemo(() => countManualText(body), [body]);

  return (
    <>
    <Modal
      title={section ? `Edit — ${section.titleEn}` : 'Edit page'}
      onClose={requestClose}
      xl
      resizable
      footer={
        <div>
          {error ? (
            <div
              className="mb-2 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-600"
              role="alert"
            >
              {error}
            </div>
          ) : null}
          <div className="flex items-center justify-between gap-2">
            <span className="hidden truncate text-xs text-gray-400 sm:inline" aria-live="polite">
            {dirty
              ? draftSavedAt
                ? `Unsaved changes — draft saved ${draftSavedAt}`
                : 'Unsaved changes'
              : section
                ? 'Saved'
                : ''}
          </span>
          <div className="flex items-center gap-2">
            <Button variant="ghost" onClick={() => void loadVersions()}>
              History
            </Button>
            <Button variant="ghost" onClick={requestClose}>
              {dirty && discardArmed ? 'Discard changes' : 'Cancel'}
            </Button>
            <span className="text-xs text-gray-500">
              {saveStatus === 'saving' && 'Autosaving…'}
              {saveStatus === 'saved' && 'Autosaved'}
              {saveStatus === 'error' && 'Autosave failed'}
              {saveStatus === 'conflict' && 'Conflict'}
            </span>
            {saveStatus === 'error' && (
              <Button variant="ghost" onClick={retryAutosaveNow}>
                Retry
              </Button>
            )}
            <Button disabled={!section || saving || !!conflict || (legacy && !legacyConfirmed)} onClick={save}>
              {saving ? 'Saving…' : 'Save'}
            </Button>
          </div>
          </div>
        </div>
      }
    >
      {!section && !error ? (
        <div className="py-8 text-center text-sm text-gray-400">Loading…</div>
      ) : (
        <div className="space-y-3">
          {draftRestored && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-900">
              <span>မသိမ်းရသေးသော draft ကို ပြန်ဖွင့်ထားပါသည်{draftSavedAt ? ` (${draftSavedAt})` : ''}။</span>
              <button type="button" className="font-medium underline" onClick={discardDraft}>Discard draft</button>
            </div>
          )}
          {dirty && !draftRestored && (
            <div className="rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-900" role="status">
              Unsaved changes{draftSavedAt ? ` — draft saved ${draftSavedAt}` : ''}. Cancel twice to discard.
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
            <div className="rounded-lg border border-gray-200 px-3 py-2 text-xs">
              <div className="mb-1 font-medium text-gray-700">Version history</div>
              {versions.length === 0 ? (
                <div className="text-gray-400">No earlier versions yet.</div>
              ) : (
                <ul className="divide-y divide-gray-100">
                  {versions.map((v) => (
                    <li key={v.id} className="flex flex-wrap items-center justify-between gap-2 py-1.5">
                      <span>{v.titleEn} · {v.status}{v.savedByName ? ` · ${v.savedByName}` : ''} · {new Date(v.createdAt).toLocaleString()}</span>
                      <button
                        type="button"
                        disabled={restoring !== null}
                        onClick={() => setConfirmRestore(v.id)}
                        className="rounded bg-blue-600 px-2 py-1 font-medium text-white disabled:opacity-50"
                      >
                        {restoring === v.id ? 'Restoring…' : 'Restore'}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="block">
              <span className="mb-1 block text-xs font-medium text-gray-600">Title (English)</span>
              <Input value={titleEn} onChange={(e) => setTitleEn(e.target.value)} maxLength={200} />
            </label>
            <label className="block">
              <span className="mb-1 block text-xs font-medium text-gray-600">ခေါင်းစဉ် (မြန်မာ)</span>
              <Input value={titleMm} onChange={(e) => setTitleMm(e.target.value)} maxLength={200} />
            </label>
          </div>
          <div className="flex flex-wrap items-end gap-3">
            <label className="block">
              <span className="mb-1 block text-xs font-medium text-gray-600">Status</span>
              <Select value={status} onChange={(e) => setStatus(e.target.value)}>
                <option value="DRAFT">Draft</option>
                <option value="PUBLISHED">Published</option>
              </Select>
            </label>
            <label className="block w-full min-w-0 sm:w-auto sm:flex-1 sm:max-w-xs">
              <span className="mb-1 block text-xs font-medium text-gray-600">Slug (URL — read-only)</span>
              <Input value={slug} readOnly aria-readonly="true" title="/manual/<slug> — ပြန်လည် မပြောင်းပါ" />
            </label>
            <span className="w-full pb-2 text-xs text-gray-400 sm:w-auto" title="ဤစာမျက်နှာကို ဖတ်လိုလျှင် /manual/<slug>">
              /manual/{slug}
            </span>
          </div>
          <div className="mb-1 flex justify-end" role="group" aria-label="Editor layout">
            <div className="flex items-center rounded-lg bg-gray-100 p-0.5">
              {([['editor', 'Editor'], ['preview', 'Preview']] as const).map(([mode, label]) => (
                <button
                  key={mode}
                  type="button"
                  aria-pressed={layoutMode === mode}
                  onClick={() => setLayoutMode(mode)}
                  className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${layoutMode === mode ? 'bg-white text-gray-900 shadow-sm' : 'text-gray-500 hover:text-gray-700'}`}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
          <div className={`min-w-0 ${layoutMode === 'preview' ? 'hidden' : ''}`}>
            <div className="mb-1">
              <span className="text-xs font-medium text-gray-600">Content</span>
            </div>
            <TiptapEditor value={bodyJson} onChange={(j, h) => { setBodyJson(j); setBody(h); }} minHeight={280} onImageFile={(f) => uploadImage(f)} onCompositionStart={() => setComposing(true)} onCompositionEnd={() => setComposing(false)} />
            <p className="mt-1 text-right text-[11px] text-gray-400">
              {counts.words.toLocaleString()} စကားလုံး · {counts.chars.toLocaleString()} အက္ခရာ
            </p>
          </div>
          <aside className={`min-w-0 ${layoutMode === 'editor' ? 'hidden' : ''}`} aria-label="Live preview">
              <div className="rounded-lg border border-gray-200 bg-gray-50/60 p-3">
                <div className="mb-2 flex items-center justify-between gap-2">
                  <span className="text-[11px] font-semibold uppercase tracking-wide text-gray-500">Live Preview</span>
                  <Badge color={status === 'PUBLISHED' ? 'green' : 'gray'}>{status === 'PUBLISHED' ? 'Published' : 'Draft'}</Badge>
                </div>
                <div className="rounded-md border border-gray-200 bg-white p-3">
                  <h2 className="text-xl font-bold tracking-tight text-gray-900">{titleMm || titleEn || 'Untitled'}</h2>
                  {titleEn && titleMm && titleMm !== titleEn ? <div className="mt-0.5 text-sm text-gray-500">{titleEn}</div> : null}
                  <div>
                    {body.trim() ? (
                      <ManualBody html={previewHtml || body} />
                    ) : (
                      <p className="text-sm text-gray-400">Preview တွင် ဘာမှ မရှိသေးပါ</p>
                    )}
                  </div>
                </div>
                <p className="mt-2 text-[11px] text-gray-400">
                  {counts.words.toLocaleString()} စကားလုံး · {counts.chars.toLocaleString()} အက္ခရာ · ပြင်ဆင်ချိန် {section ? fmtDateTime(section.updatedAt ?? new Date().toISOString()) : '—'}
                </p>
              </div>
          </aside>
          <div>
            <div className="mt-1.5 grid gap-1.5 rounded-md bg-blue-50 px-2.5 py-2 text-xs leading-5 text-blue-900 sm:grid-cols-2">
              <p><strong>🖼 ပုံ (Photo Adjust):</strong> ပုံကို နှိပ်ပါ → Size slider (အကျယ် %) · ဘယ်/အလယ်/ညာ/တစ်တန်း · ပုံအပေါ်စာ/အောက်စာ (Caption) · ပုံဖျက်။ Clipboard မှ ပုံကို Paste လုပ်လျှင်လည်း ထည့်ပေးမည်။</p>
              <p><strong>▦ Table:</strong> Table ထည့်ပြီး cell ကို နှိပ်ပါ → Row/Column တိုး/ဖျက်ရန် · Merge · Merge row · Merge col · Split ခလုတ်များ ပေါ်မည်။ Column ညာဘက်မျဉ်း၊ Row အောက်ချန်မျဉ်းကို ဆွဲ၍ အကျယ်/အမြင့် ပြောင်းနိုင်သည်။</p>
              <p><strong>🔗 Link / စာလုံးအသွင်း:</strong> စာကို ရွေးပါ → 🔗 (သို့) Ctrl+K → URL ထည့်ပါ။ Font size၊ စာလုံးအရောင်၊ Highlight၊ Align ၄ ခု၊ Clear၊ Undo/Redo နှင့် Ctrl+S သိမ်းခြင်း ရှိသည်။ ? ခလုတ်တွင် Shortcut စာရင်း ကြည့်နိုင်သည်။</p>
            </div>
          </div>
        </div>
      )}
    </Modal>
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
        onClose={() => setConfirmRestore(null)}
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
