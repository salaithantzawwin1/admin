import { useCallback, useEffect, useRef, useState } from 'react';
import { api, getToken } from '../api';
import { Button, Input, Select } from '../components/ui';
import { Modal } from '../components/Modal';
import { RichTextEditor } from '../components/RichTextEditor';
import { toast } from '../components/Toast';
import { useLatestRequest } from '../util/latestRequest';

/**
 * Edit one manual page (manual.manage).
 *
 * The body is edited with the same composer announcements use. Screenshots go
 * through the manual's own upload route (manual.manage only — no
 * attachments.use needed) and are inserted at the caret as a figure, so the
 * editor can caption them and float them beside the text.
 *
 * Preview needs a media ticket (an <img> cannot send the session header).
 * Ticketed URLs are swapped back to stored paths before save, and again on
 * load, so the server only ever sees /api/attachments/<id>/download — a
 * ticketed URL in the body would be dropped by the sanitizer.
 */

/** @ticketed URL we minted for display → the stored path it points at. */
const ticketed = new Map<string, string>();

/** Swap ticketed preview URLs (Editor DOM) back to stored attachment paths. */
function restorePaths(html: string): string {
  if (!ticketed.size) return html;
  const doc = document.createElement('div');
  doc.innerHTML = html;
  for (const img of doc.querySelectorAll('img')) {
    const path = ticketed.get(img.getAttribute('src') ?? '') ?? img.dataset?.srcPath;
    if (path) {
      img.src = path;
      delete (img as HTMLElement).dataset.srcPath;
    }
  }
  doc.querySelectorAll('[data-src-path]').forEach((el) => el.removeAttribute('data-src-path'));
  return doc.innerHTML;
}

/** Short-lived preview URL for one stored attachment path. */
const previewUrl = (path: string) =>
  api<{ url: string }>('/auth/media-ticket', { method: 'POST', body: { path } }).then((res) => res.url);

interface EditableSection {
  id: string;
  slug: string;
  titleEn: string;
  titleMm: string | null;
  bodyHtml: string;
  keywords?: string | null;
  status: string;
}

export function ManualEditor({ slug, onClose, onSaved }: { slug: string; onClose: () => void; onSaved: () => void }) {
  const [section, setSection] = useState<EditableSection | null>(null);
  const [titleEn, setTitleEn] = useState('');
  const [titleMm, setTitleMm] = useState('');
  const [body, setBody] = useState('');
  const [status, setStatus] = useState('DRAFT');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [uploading, setUploading] = useState(false);
  const editorApi = useRef<{ insertHtml: (html: string) => void } | null>(null);
  const fileInput = useRef<HTMLInputElement | null>(null);
  const onImageSrc = useCallback(async (path: string) => {
    const url = await previewUrl(path);
    ticketed.set(url, path);
    return url;
  }, []);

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
        setStatus(s.status);
      })
      .catch((e) => { if (still()) setError((e as Error).message || 'Could not load this page'); });
    return () => { loadLatest.cancel(); };
  }, [slug, loadLatest]);

  const upload = async (file: File) => {
    if (!section) return;
    setUploading(true);
    setError('');
    try {
      const fd = new FormData();
      fd.append('file', file);
      // the manual's own route: manual.manage is enough, attachments.use is not needed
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
      const alt = saved.filename.replace(/["<>]/g, '');
      // Insert immediately: the preview ticket is minted by the editor's DOM
      // watcher (and by the call below), so the figure shows at once instead
      // of a 401 broken placeholder. The width starts at 100% — the slider in
      // the image bar shrinks it; a QR needs far less than full width.
      const preview = await previewUrl(path).catch(() => '');
      ticketed.set(preview, path);
      editorApi.current?.insertHtml(
        `<figure><img src="${preview || path}" data-src-path="${path}" alt="${alt}" width="100%" /><figcaption>${alt}</figcaption></figure><p></p>`,
      );
      toast('ပုံ ထည့်ပြီးပါပြီ — ပုံကို နှိပ်ပြီး Caption ရေးပါ / စာဘေးတွင် ပတ်စေပါ');
    } catch (e) {
      setError((e as Error).message || 'Upload failed');
    } finally {
      setUploading(false);
      if (fileInput.current) fileInput.current.value = '';
    }
  };

  const save = async () => {
    setSaving(true);
    setError('');
    try {
      await api(`/manual/manage/sections/${encodeURIComponent(slug)}`, {
        method: 'PATCH',
        body: { titleEn, titleMm, bodyHtml: restorePaths(body), status },
      });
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
    <Modal
      title={section ? `Edit — ${section.titleEn}` : 'Edit page'}
      onClose={onClose}
      xl
      error={error}
      footer={
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <input
              ref={fileInput}
              type="file"
              accept="image/png,image/jpeg,image/gif,image/webp"
              className="hidden"
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) void upload(f);
              }}
            />
            <Button variant="ghost" disabled={!section || uploading} onClick={() => fileInput.current?.click()}>
              {uploading ? 'Uploading…' : '🖼 Add screenshot'}
            </Button>
          </div>
          <div className="flex items-center gap-2">
            <Button variant="ghost" onClick={onClose}>
              Cancel
            </Button>
            <Button disabled={!section || saving} onClick={save}>
              {saving ? 'Saving…' : 'Save'}
            </Button>
          </div>
        </div>
      }
    >
      {!section && !error ? (
        <div className="py-8 text-center text-sm text-gray-400">Loading…</div>
      ) : (
        <div className="space-y-3">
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
                <option value="DRAFT">Draft — hidden from users</option>
                <option value="PUBLISHED">Published — visible to everyone</option>
              </Select>
            </label>
            <p className="text-xs text-gray-500">
              Draft ကို manual.manage ရှိသူသာ မြင်နိုင်သည်။ Published ကို Login ရှိသူတိုင်း ဖတ်နိုင်သည်။
            </p>
          </div>
          <div>
            <span className="mb-1 block text-xs font-medium text-gray-600">Content</span>
            <RichTextEditor value={body} onChange={setBody} minHeight={280} apiRef={editorApi} onImageSrc={onImageSrc} fonts />
            <p className="mt-1.5 rounded-md bg-blue-50 px-2.5 py-1.5 text-xs leading-5 text-blue-900">
              <strong>ပုံ:</strong> ပုံကို နှိပ်လျှင် Caption / စာပတ် (ဘယ်·ညာ·အလယ်) / စာပြန်စရန် / အကျယ် ပေါ်လာမည်။ ပုံနောက် စာပိုဒ်တွင် ရိုက်လျှင် စာသည် ပုံဘေးတွင် ပတ်နေမည်။
              <br />
              <strong>Font:</strong> စာကို အရင် ရွေးပါ၊ ပြီးနောက် toolbar ထိပ်ရှိ <strong>Aa Font</strong> မှ ရွေးပါ — ထိုစာပိုက်၏ Font ပြောင်းမည်။
            </p>
          </div>
        </div>
      )}
    </Modal>
  );
}
