import { useCallback, useEffect, useState } from 'react';
import { api, getToken } from '../api';
import { Button } from './ui';
import { ConfirmDialog } from './ConfirmDialog';
import { toast } from './Toast';

interface AttachmentRow {
  id: string;
  filename: string;
  size: number;
  createdAt: string;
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
              <span className="text-xs text-gray-400">{a.size < 1024 ? '<1 KB' : `${(a.size / 1024).toFixed(0)} KB`} · {a.createdAt.slice(0, 10)}</span>
              <span className="ml-auto flex gap-2">
                <Button variant="ghost" onClick={() => void download(a)}>Download</Button>
                {removeAllowed && (
                  <Button variant="danger" onClick={() => setToDelete(a)}>Remove</Button>
                )}
              </span>
            </li>
          ))}
        </ul>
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
