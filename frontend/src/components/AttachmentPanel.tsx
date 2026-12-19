import { useCallback, useEffect, useRef, useState } from 'react';
import { api, getToken } from '../api';
import { Button } from './ui';
import { ConfirmDialog } from './ConfirmDialog';
import { PdfPreview } from './PdfPreview';
import { ZoomableImage } from './ZoomableImage';
import { useFocusTrap, useScrollLock } from './Modal';
import { toast } from './Toast';

interface AttachmentRow {
  id: string;
  filename: string;
  size: number;
  createdAt: string;
  mimeType: string;
}

export interface AttachmentPanelProps {
  listUrl: string;
  uploadUrl: string;
  canAttach: boolean;
  canRemove?: boolean;
  title: string;
  emptyText: string;
  onChanged?: () => Promise<void>;
  onCount?: (count: number) => void;
}

function formatSize(bytes: number) {
  return bytes < 1024 ? '<1 KB' : `${(bytes / 1024).toFixed(0)} KB`;
}

function typeLabel(mime: string) {
  if (mime === 'application/pdf') return 'PDF';
  if (mime === 'image/jpeg') return 'JPEG';
  if (mime === 'image/png') return 'PNG';
  if (mime === 'image/webp') return 'WebP';
  return mime.split('/').pop()?.toUpperCase() || 'File';
}

/** Photo or PDF files open in the built-in preview; other papers stay download-only. */
function previewKind(a: AttachmentRow): 'image' | 'pdf' | null {
  if (a.mimeType === 'application/pdf') return 'pdf';
  return a.mimeType.startsWith('image/') ? 'image' : null;
}

interface PreviewState {
  item: AttachmentRow;
  kind: 'image' | 'pdf';
  url?: string;
  file?: File;
  error?: string;
}

/** Full-screen photo/PDF preview. PDF pages are drawn by PdfPreview because
 *  the browser's built-in PDF viewer can be blocked by the page CSP. */
function PreviewOverlay({
  preview,
  onClose,
  onDownload,
}: {
  preview: PreviewState;
  onClose: () => void;
  onDownload: (a: AttachmentRow) => void;
}) {
  const dialogRef = useFocusTrap<HTMLDivElement>(true);
  useScrollLock(true);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  return (
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-label={`Preview: ${preview.item.filename}`}
      tabIndex={-1}
      className="fixed inset-0 z-[80] flex flex-col bg-black/90 outline-none"
      onClick={onClose}
    >
      <div
        className="flex items-center justify-between gap-3 px-3 py-2.5 text-sm text-white/90 sm:px-4 sm:py-3"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="min-w-0 border-l-[3px] border-gold pl-2.5">
          <div className="truncate font-mono text-xs text-white/95">{preview.item.filename}</div>
          <div className="text-[11px] text-white/60">{formatSize(preview.item.size)} · {typeLabel(preview.item.mimeType)}</div>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <button
            type="button"
            onClick={() => onDownload(preview.item)}
            className="rounded-lg bg-gold px-3 py-1.5 text-xs font-semibold text-slate-900 hover:bg-gold-light"
          >
            Download
          </button>
          <button
            type="button"
            onClick={onClose}
            className="grid h-8 w-8 place-items-center rounded-full text-lg leading-none text-white/80 hover:bg-white/10 hover:text-white"
            aria-label="Close preview"
            title="Close (Esc)"
          >
            ×
          </button>
        </div>
      </div>
      <div className="min-h-0 flex-1 overflow-auto px-2 pb-3 sm:px-4 sm:pb-4" onClick={(e) => e.stopPropagation()}>
        {preview.error ? (
          <p className="py-10 text-center text-sm text-red-300">
            Could not open this file — {preview.error}. Use Download to save it.
          </p>
        ) : preview.kind === 'pdf' && preview.file ? (
          <div className="mx-auto w-full max-w-3xl">
            <PdfPreview
              file={preview.file}
              name={preview.item.filename}
              zoomable
              className="max-h-none overflow-auto border-0 bg-transparent p-0 sm:max-h-[75vh] sm:rounded-lg sm:border sm:border-gray-200 sm:bg-gray-50 sm:p-2"
            />
          </div>
        ) : preview.url ? (
          <div className="flex min-h-full items-center justify-center">
            <ZoomableImage
              src={preview.url}
              alt={preview.item.filename}
              resetKey={`${preview.item.id}-${preview.url}`}
              className="h-[80vh] w-full max-w-5xl"
              imgClassName="rounded-lg bg-white shadow-2xl"
            />
          </div>
        ) : (
          <p className="py-10 text-center text-sm text-white/70">Opening {preview.item.filename}…</p>
        )}
      </div>
    </div>
  );
}

export function AttachmentPanel({
  listUrl,
  uploadUrl,
  canAttach,
  canRemove,
  title,
  emptyText,
  onChanged,
  onCount,
}: AttachmentPanelProps) {
  const [items, setItems] = useState<AttachmentRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [toDelete, setToDelete] = useState<AttachmentRow | null>(null);
  const [preview, setPreview] = useState<PreviewState | null>(null);
  const previewUrlRef = useRef<string | null>(null);
  const previewSeq = useRef(0);
  const removeAllowed = canRemove ?? canAttach;

  const refresh = useCallback(async () => {
    const rows = await api<AttachmentRow[]>(listUrl);
    setItems(rows);
    onCount?.(rows.length);
  }, [listUrl, onCount]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    refresh()
      .catch((e) => { if (!cancelled) setError(e instanceof Error ? e.message : 'Could not load attachments'); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [refresh]);

  const dropPreviewUrl = () => {
    if (previewUrlRef.current) {
      URL.revokeObjectURL(previewUrlRef.current);
      previewUrlRef.current = null;
    }
  };

  const closePreview = useCallback(() => {
    previewSeq.current += 1;
    if (previewUrlRef.current) {
      URL.revokeObjectURL(previewUrlRef.current);
      previewUrlRef.current = null;
    }
    setPreview(null);
  }, []);

  useEffect(() => () => {
    previewSeq.current += 1;
    if (previewUrlRef.current) URL.revokeObjectURL(previewUrlRef.current);
  }, []);

  const openPreview = async (a: AttachmentRow) => {
    const kind = previewKind(a);
    if (!kind) return;
    const seq = ++previewSeq.current;
    dropPreviewUrl();
    setPreview({ item: a, kind });
    try {
      const res = await fetch(`/api/attachments/${a.id}/download`, {
        headers: { Authorization: `Bearer ${getToken()}` },
      });
      if (!res.ok) throw new Error(`Preview failed (${res.status})`);
      const blob = await res.blob();
      if (seq !== previewSeq.current) return;
      if (kind === 'image') {
        const url = URL.createObjectURL(blob);
        previewUrlRef.current = url;
        setPreview({ item: a, kind, url });
      } else {
        setPreview({ item: a, kind, file: new File([blob], a.filename, { type: 'application/pdf' }) });
      }
    } catch (e) {
      if (seq === previewSeq.current) {
        setPreview({ item: a, kind, error: e instanceof Error ? e.message : 'Could not open the file' });
      }
    }
  };

  const upload = async (file: File) => {
    setError('');
    if (file.size > 5 * 1024 * 1024) {
      setError('File too large (max 5 MB)');
      return;
    }
    setBusy(true);
    try {
      const body = new FormData();
      body.append('file', file);
      const res = await fetch(uploadUrl, {
        method: 'POST',
        headers: { Authorization: `Bearer ${getToken()}` },
        body,
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        const msg = Array.isArray(data?.message) ? data.message.join(', ') : data?.message;
        throw new Error(typeof msg === 'string' ? msg : `Upload failed (${res.status})`);
      }
      toast('Attachment uploaded');
      await refresh();
      await onChanged?.();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not upload the file');
    } finally {
      setBusy(false);
    }
  };

  const download = async (a: AttachmentRow) => {
    setError('');
    try {
      const res = await fetch(`/api/attachments/${a.id}/download`, {
        headers: { Authorization: `Bearer ${getToken()}` },
      });
      if (!res.ok) throw new Error(`Download failed (${res.status})`);
      const url = URL.createObjectURL(await res.blob());
      const link = document.createElement('a');
      link.href = url;
      link.download = a.filename;
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not download the file');
    }
  };

  return (
    <div className="border border-gray-200 rounded-lg p-3 mb-4">
      <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
        <div className="text-xs font-medium text-gray-500 uppercase tracking-wide">{title} ({items.length})</div>
        {canAttach && (
          <label className={`text-sm px-3 py-1.5 rounded-lg cursor-pointer border border-gray-300 bg-white text-gray-700 hover:bg-gray-50 ${busy ? 'opacity-50 pointer-events-none' : ''}`}>
            {busy ? 'Uploading…' : '+ Attach photo / PDF'}
            <input
              type="file"
              className="hidden"
              accept="image/jpeg,image/png,image/webp,application/pdf"
              disabled={busy}
              onChange={(e) => {
                const f = e.target.files?.[0];
                e.currentTarget.value = '';
                if (f) void upload(f);
              }}
            />
          </label>
        )}
      </div>
      {error && <div className="text-sm text-red-600 bg-red-50 rounded px-3 py-2 mb-2">{error}</div>}
      {loading ? (
        <div className="text-sm text-gray-400 py-2">Loading…</div>
      ) : items.length === 0 ? (
        <p className="text-sm text-gray-400 py-2">{emptyText}</p>
      ) : (
        <ul className="divide-y divide-gray-100">
          {items.map((a) => (
            <li key={a.id} className="flex flex-wrap items-center gap-2 py-2 text-sm">
              <span className="text-gray-800 break-all">{a.filename}</span>
              <span className="text-xs text-gray-400">{formatSize(a.size)} · {a.createdAt.slice(0, 10)}</span>
              <span className="ml-auto flex gap-2">
                {previewKind(a) && (
                  <Button variant="ghost" onClick={() => void openPreview(a)}>Preview</Button>
                )}
                <Button variant="ghost" onClick={() => void download(a)}>Download</Button>
                {removeAllowed && (
                  <Button variant="danger" onClick={() => setToDelete(a)}>Remove</Button>
                )}
              </span>
            </li>
          ))}
        </ul>
      )}

      {preview && (
        <PreviewOverlay
          preview={preview}
          onClose={closePreview}
          onDownload={(a) => void download(a)}
        />
      )}

      {toDelete && (
        <ConfirmDialog
          title={`Remove ${toDelete.filename}?`}
          description="The file is deleted from storage."
          confirmLabel="Remove file"
          variant="danger"
          onClose={() => setToDelete(null)}
          onConfirm={async () => {
            try {
              await api(`/attachments/${toDelete.id}`, { method: 'DELETE' });
              toast('Attachment removed');
              setToDelete(null);
              await refresh();
              await onChanged?.();
            } catch (e) {
              setError(e instanceof Error ? e.message : 'Could not remove the file');
              setToDelete(null);
            }
          }}
        />
      )}
    </div>
  );
}
