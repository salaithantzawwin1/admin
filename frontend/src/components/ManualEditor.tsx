import { useCallback, useEffect, useRef, useState } from 'react';
import { api, getToken } from '../api';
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
  const autosaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const unmountedRef = useRef(false);
  const [draftSavedAt, setDraftSavedAt] = useState<string | null>(null);
  const [draftRestored, setDraftRestored] = useState(false);
  const [discardArmed, setDiscardArmed] = useState(false);
  const [showVersions, setShowVersions] = useState(false);
  const [versions, setVersions] = useState<{ id: string; titleEn: string; status: string; savedByName: string | null; createdAt: string }[]>([]);
  const [restoring, setRestoring] = useState<string | null>(null);
  const [confirmRestore, setConfirmRestore] = useState<string | null>(null);
  const initialRef = useRef<{ titleEn: string; titleMm: string; body: string; status: string } | null>(null);
  const draftKey = `ams_manual_draft_${slug}`;
  const [layoutMode, setLayoutMode] = useState<'editor' | 'preview'>('editor');
  const editorApi = useRef<{ insertHtml: (html: string) => void } | null>(null);
  const onImageSrc = useCallback(async (path: string) => mintPreviewUrl(path), []);

  const loadLatest = useLatestRequest();
  useEffect(() => {
    const still = loadLatest.begin();
    api<EditableSection>(`/manual/manage/sections/${encodeURIComponent(slug)}`)
      .then((s) => {
        if (!still()) return;
        setSection(s);
        setTitleEn(s.titleEn);
        setTitleMm(s.titleMm ?? '');
        setBody(s.bodyHtml ?? '');
        setBodyJson(s.bodyJson ?? null);
        setLockVersion(s.lockVersion ?? 0);
        setStatus(s.status);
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
              setBodyJson(d.bodyJson ?? s.bodyJson ?? null);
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

  // Dirty tracking + auto-save draft (#3). Debounced local write only —
  // the server row changes only on explicit Save, so a draft here can never
  // publish half-edited text.
  useEffect(() => {
    if (!section || !initialRef.current) return;
    const init = initialRef.current;
    const isDirty =
      titleEn !== init.titleEn || titleMm !== init.titleMm || body !== init.body || status !== init.status;
    setDirty(isDirty);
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
  }, [section, titleEn, titleMm, body, status, draftKey]);

  // Mint preview tickets for images in the live preview (an <img> cannot send
  // the session header), so screenshots render while editing.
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

  // Warn before leaving with unsaved changes (#3).
  useEffect(() => {
    if (!dirty) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = ''; };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [dirty]);

  const doAutosave = useCallback(async () => {
    if (!section || !dirty) return;
    setSaveStatus('saving');
    try {
      const res = await api<{ lockVersion?: number }>(`/manual/manage/sections/${encodeURIComponent(slug)}`, {
        method: 'PATCH',
        body: { titleEn, titleMm, bodyJson, expectedLockVersion: lockVersion, status },
      });
      if (typeof res?.lockVersion === 'number') setLockVersion(res.lockVersion);
      initialRef.current = { titleEn, titleMm, body: body, status };
      setDirty(false);
      setSaveStatus('saved');
    } catch (e) {
      const msg = (e as Error).message || 'Autosave failed';
      if (msg.toLowerCase().includes('conflict') || msg.includes('409')) {
        setSaveStatus('conflict');
        setError('Conflict: the page was changed by someone else. Reload to get the latest version.');
      } else {
        setSaveStatus('error');
        setError(msg);
      }
    }
  }, [section, dirty, slug, titleEn, titleMm, body, bodyJson, lockVersion, status]);

  // Debounced autosave: 1.5s after last change, composition-aware.
  useEffect(() => {
    if (!section || !dirty) return;
    if (autosaveTimer.current) clearTimeout(autosaveTimer.current);
    autosaveTimer.current = setTimeout(() => {
      if (composing) return;
      void doAutosave();
    }, 1500);
    return () => { if (autosaveTimer.current) clearTimeout(autosaveTimer.current); };
  }, [section, dirty, titleEn, titleMm, body, bodyJson, status, composing, doAutosave]);

  // Flush on unmount.
  useEffect(() => {
    return () => {
      unmountedRef.current = true;
      if (autosaveTimer.current) clearTimeout(autosaveTimer.current);
      if (dirty) void doAutosave();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const requestClose = () => {
    if (!dirty) { onClose(); return; }
    if (!discardArmed) { setDiscardArmed(true); return; }
    try { localStorage.removeItem(draftKey); } catch { /* ignore */ }
    setDirty(false);
    onClose();
  };

  const discardDraft = () => {
    const init = initialRef.current;
    if (init) { setTitleEn(init.titleEn); setTitleMm(init.titleMm); setBody(init.body); setStatus(init.status); }
    try { localStorage.removeItem(draftKey); } catch { /* ignore */ }
    setDirty(false);
    setDraftRestored(false);
    setDraftSavedAt(null);
    setDiscardArmed(false);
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
    setSaving(true);
    setError('');
    try {
      await api(`/manual/manage/sections/${encodeURIComponent(slug)}`, {
        method: 'PATCH',
        body: { titleEn, titleMm, bodyJson, expectedLockVersion: lockVersion, status },
      });
      try { localStorage.removeItem(draftKey); } catch { /* ignore */ }
      setDirty(false);
      setDraftRestored(false);
      setDraftSavedAt(null);
      toast(status === 'PUBLISHED' ? 'Saved and published' : 'Saved as draft');
      onSaved();
      onClose();
    } catch (e) {
      setError((e as Error).message || 'Save failed');
    } finally {
      setSaving(false);
    }
  };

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
            <Button disabled={!section || saving} onClick={save}>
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
                  {body.replace(/<[^>]+>/g, '').length} characters · ပြင်ဆင်ချိန် {section ? fmtDateTime(section.updatedAt ?? new Date().toISOString()) : '—'}
                </p>
              </div>
          </aside>
          <div>
            <div className="mt-1.5 grid gap-1.5 rounded-md bg-blue-50 px-2.5 py-2 text-xs leading-5 text-blue-900 sm:grid-cols-2">
              <p><strong>🖼 ပုံ:</strong> ပုံကို နှိပ်ပါ → Caption · စာပတ် (ဘယ်/ညာ/အလယ်) · အကျယ်။ ပုံဘေးမှာ စာရိုက်ရန် <strong>✍ ပုံဘေးမှာ စာရိုက်ရန်</strong> ကို နှိပ်ပါ။ ပုံကို paste/drop လုပ်လျှင်လည်း upload ဖြစ်ပါသည်။</p>
              <p><strong>▦ Table:</strong> Table ထည့်ပြီး cell ကို နှိပ်ပါ → row/column တိုးရန် ခလုတ်များ ပေါ်မည်။ ရွေးထားတဲ့ cell ရဲ့ ညာဘက် <strong>↔</strong> / အောက်ဘက် <strong>↕</strong> မျဉ်းကို mouse နဲ့ ဆွဲ၍ Column အကျယ် / Row အမြင့် ပြောင်းနိုင်သည်။</p>
              <p><strong>🔗 Link:</strong> စာကို ရွေးပါ → 🔗 Link ခလုတ်နှိပ် → URL ထည့်ပါ။ <strong>😀 Emoji:</strong> နှိပ်ပြီး ရွေးပါ။ <strong>Color:</strong> စာရွေးပြီး အရောင်ရွေးပါ။</p>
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
  </>
  );
}
