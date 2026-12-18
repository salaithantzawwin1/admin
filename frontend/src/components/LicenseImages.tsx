import { useCallback, useEffect, useRef, useState } from 'react';
import { api, getToken } from '../api';
import { toast } from './Toast';
import { Button } from './ui';
import { useLatestRequest } from '../util/latestRequest';
import { PdfPreview } from './PdfPreview';
import { ZoomableImage } from './ZoomableImage';

/** Files kept per license — mirrors the server cap. */
export const LICENSE_IMAGE_MAX = 10;
const MAX_BYTES = 5 * 1024 * 1024;
const ACCEPT = 'image/jpeg,image/png,image/webp,application/pdf,.pdf';
const PDF_MIME = 'application/pdf';

export interface LicenseImageMeta {
  id: string;
  mimeType: string;
  size: number;
  createdAt: string;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function safeName(name: string): string {
  const trimmed = name.trim().replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^_+|_+$/g, '');
  return trimmed || 'license';
}

/**
 * Scans sit behind an authenticated route, so they are fetched as a blob (a
 * plain <img src> cannot send the bearer token) and the object URL is revoked
 * when the tile goes away.
 */
function useImageBlob(licenseId: string, imageId: string) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!imageId) {
      setUrl(null);
      return;
    }
    let created: string | null = null;
    let cancelled = false;
    setUrl(null);
    void (async () => {
      try {
        const res = await fetch(`/api/licenses/${licenseId}/images/${imageId}`, {
          headers: { Authorization: `Bearer ${getToken() ?? ''}` },
        });
        if (!res.ok) return;
        created = URL.createObjectURL(await res.blob());
        if (!cancelled) setUrl(created);
      } catch {
        /* a missing preview never breaks the row or the dialog */
      }
    })();
    return () => {
      cancelled = true;
      if (created) URL.revokeObjectURL(created);
    };
  }, [licenseId, imageId]);
  return url;
}

/** One fetch for the lightbox: blob URL for download and a File for the PDF renderer. */
function useLicensePreview(licenseId: string, image: LicenseImageMeta | null, fileName: string) {
  const [state, setState] = useState<{ url: string | null; file: File | null; failed: boolean; loading: boolean }>({
    url: null,
    file: null,
    failed: false,
    loading: true,
  });
  useEffect(() => {
    if (!image) return;
    let created: string | null = null;
    let cancelled = false;
    setState({ url: null, file: null, failed: false, loading: true });
    void (async () => {
      try {
        const res = await fetch(`/api/licenses/${licenseId}/images/${image.id}`, {
          headers: { Authorization: `Bearer ${getToken() ?? ''}` },
        });
        if (!res.ok) throw new Error(`server answered ${res.status}`);
        const blob = await res.blob();
        created = URL.createObjectURL(blob);
        const file = image.mimeType === PDF_MIME ? new File([blob], fileName, { type: PDF_MIME }) : null;
        if (!cancelled) setState({ url: created, file, failed: false, loading: false });
      } catch {
        if (!cancelled) setState({ url: null, file: null, failed: true, loading: false });
      }
    })();
    return () => {
      cancelled = true;
      if (created) URL.revokeObjectURL(created);
    };
  }, [licenseId, image, fileName]);
  return state;
}

function Tile({ licenseId, image, canManage, onOpen, onRemoved }: {
  licenseId: string;
  image: LicenseImageMeta;
  canManage: boolean;
  onOpen: () => void;
  onRemoved: () => void;
}) {
  const isPdf = image.mimeType === PDF_MIME;
  const url = useImageBlob(licenseId, isPdf ? '' : image.id);
  const [removing, setRemoving] = useState(false);

  const remove = async () => {
    setRemoving(true);
    try {
      await api(`/licenses/${licenseId}/images/${image.id}`, { method: 'DELETE' });
      toast('File removed');
      onRemoved();
    } catch (e) {
      toast(e instanceof Error ? e.message : 'Remove failed', 'error');
      setRemoving(false);
    }
  };

  return (
    <div className="group relative">
      <button
        type="button"
        onClick={onOpen}
        aria-label={isPdf ? 'View PDF' : 'View picture'}
        title={`${isPdf ? 'PDF' : 'Picture'} · ${formatBytes(image.size)}`}
        className="block aspect-[4/3] w-full overflow-hidden rounded-lg border border-gray-200 bg-gray-50 transition-all hover:border-gold hover:shadow-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-gold/60"
      >
        {isPdf ? (
          <span className="flex h-full w-full flex-col items-center justify-center gap-1 bg-red-50 text-red-700">
            <span className="text-3xl" aria-hidden>📄</span>
            <span className="text-[11px] font-semibold">PDF</span>
          </span>
        ) : url ? (
          <img src={url} alt="" className="h-full w-full object-cover" />
        ) : (
          <span className="flex h-full w-full items-center justify-center text-lg text-gray-300">📷</span>
        )}
      </button>
      {canManage && (
        <button
          type="button"
          onClick={() => void remove()}
          disabled={removing}
          title="Remove this file"
          aria-label="Remove this file"
          className="absolute right-1 top-1 grid h-6 w-6 place-items-center rounded-full border border-gray-200 bg-white/95 text-xs leading-none text-red-600 shadow-sm transition-opacity hover:bg-red-50 focus:opacity-100 disabled:text-gray-300 sm:opacity-0 sm:group-hover:opacity-100"
        >
          ×
        </button>
      )}
    </div>
  );
}

/**
 * License files — the certificate pages and PDFs of one company licence. Stored
 * privately on the server (image EXIF stripped) and only served to staff with
 * import/export license access.
 */
export function LicenseImages({ licenseId, licenseName, canManage, onChanged }: {
  licenseId: string;
  licenseName?: string;
  canManage: boolean;
  onChanged?: () => void;
}) {
  const [images, setImages] = useState<LicenseImageMeta[] | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [previewId, setPreviewId] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  // Never clears `error` here: an upload finishes with a message of its own
  // ("the rest were skipped") that the reload that follows must not wipe.
  const reloadLatest = useLatestRequest();
  const reload = useCallback(async () => {
    const still = reloadLatest.begin();
    try {
      const rows = await api<LicenseImageMeta[]>(`/licenses/${licenseId}/images`);
      if (still()) setImages(rows);
    } catch (e) {
      if (!still()) return;
      setError(e instanceof Error ? e.message : 'Failed to load files');
      setImages([]);
    }
  }, [licenseId, reloadLatest]);

  useEffect(() => {
    void reload();
  }, [reload]);

  const changed = () => {
    void reload();
    onChanged?.();
  };

  const list = images ?? [];
  const previewIndex = previewId ? list.findIndex((x) => x.id === previewId) : -1;
  const previewItem = previewIndex >= 0 ? list[previewIndex] : null;

  const step = useCallback((delta: number) => {
    setPreviewId((current) => {
      const rows = images ?? [];
      const at = rows.findIndex((x) => x.id === current);
      if (at < 0) return current;
      const next = rows[Math.min(rows.length - 1, Math.max(0, at + delta))];
      return next ? next.id : current;
    });
  }, [images]);

  useEffect(() => {
    if (!previewId) return;
    if (images && !images.some((x) => x.id === previewId)) {
      setPreviewId(null);
      return;
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setPreviewId(null);
      else if (e.key === 'ArrowLeft') step(-1);
      else if (e.key === 'ArrowRight') step(1);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [previewId, images, step]);

  /** One pick may hold several files: they are sent one by one, and the ones
   *  that no longer fit are refused here before the round trip. */
  const upload = async (picked: File[]) => {
    setError('');
    const room = LICENSE_IMAGE_MAX - (images?.length ?? 0);
    if (room <= 0) {
      setError(`All ${LICENSE_IMAGE_MAX} files are used — remove one before adding another.`);
      return;
    }
    const files = picked.slice(0, room);
    if (files.length === 0) return;
    setBusy(true);
    let added = 0;
    let failure = '';
    for (const file of files) {
      // mirror the server rules so an obviously wrong file never leaves the browser
      if (!['image/jpeg', 'image/png', 'image/webp', PDF_MIME].includes(file.type) && !/\.pdf$/i.test(file.name)) {
        failure = 'Only JPEG, PNG, WebP images or PDF files are allowed';
        continue;
      }
      if (file.size > MAX_BYTES) {
        failure = 'File too large (max 5 MB)';
        continue;
      }
      try {
        const token = getToken();
        const fd = new FormData();
        fd.append('file', file);
        const res = await fetch(`/api/licenses/${licenseId}/images`, {
          method: 'POST',
          headers: token ? { Authorization: `Bearer ${token}` } : {},
          body: fd,
        });
        const body = (await res.json().catch(() => ({}))) as { message?: string };
        if (!res.ok) throw new Error(body.message ?? `Upload failed (${res.status})`);
        added += 1;
      } catch (e) {
        failure = e instanceof Error ? e.message : 'Upload failed';
      }
    }
    setBusy(false);
    if (picked.length > files.length) failure = `Only ${room} more file${room === 1 ? '' : 's'} fit — the rest were skipped`;
    if (failure) setError(failure);
    if (added) toast(added === 1 ? 'File added' : `${added} files added`);
    changed();
    if (inputRef.current) inputRef.current.value = '';
  };

  const full = list.length >= LICENSE_IMAGE_MAX;

  return (
    <section aria-label="License pictures">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold text-gray-800">
          🗂️ License pictures & PDFs{' '}
          <span className={`text-xs font-normal ${full ? 'text-amber-700' : 'text-gray-400'}`}>
            {list.length}/{LICENSE_IMAGE_MAX}
          </span>
        </h3>
        {canManage && (
          <Button
            variant="ghost"
            onClick={() => inputRef.current?.click()}
            disabled={full || busy}
            title={full ? `All ${LICENSE_IMAGE_MAX} files are used — remove one first` : `Choose up to ${LICENSE_IMAGE_MAX - list.length} file(s)`}
          >
            {busy ? 'Uploading…' : '+ Upload pictures / PDFs'}
          </Button>
        )}
      </div>

      {error && <p className="mb-2 text-xs text-red-600">{error}</p>}
      {full && canManage && (
        <p className="mb-2 text-xs text-amber-700">All {LICENSE_IMAGE_MAX} files are used — remove one before adding another.</p>
      )}

      {list.length === 0 ? (
        <div className="rounded-lg border border-dashed border-gray-200 px-3 py-4 text-center text-xs text-gray-400">
          {images === null ? 'Loading…' : canManage ? 'No file yet — use “+ Upload pictures / PDFs”.' : 'No file uploaded.'}
        </div>
      ) : (
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-5">
          {list.map((image) => (
            <Tile
              key={image.id}
              licenseId={licenseId}
              image={image}
              canManage={canManage}
              onOpen={() => setPreviewId(image.id)}
              onRemoved={changed}
            />
          ))}
        </div>
      )}

      <input
        ref={inputRef}
        type="file"
        accept={ACCEPT}
        multiple
        className="hidden"
        onChange={(e) => {
          const picked = [...(e.target.files ?? [])];
          if (picked.length) void upload(picked);
        }}
      />

      {previewItem && (
        <PreviewLightbox
          licenseId={licenseId}
          licenseName={licenseName}
          image={previewItem}
          index={previewIndex}
          total={list.length}
          onPrev={() => step(-1)}
          onNext={() => step(1)}
          onClose={() => setPreviewId(null)}
        />
      )}
    </section>
  );
}

function PreviewLightbox({ licenseId, licenseName, image, index, total, onPrev, onNext, onClose }: {
  licenseId: string;
  licenseName?: string;
  image: LicenseImageMeta;
  index: number;
  total: number;
  onPrev: () => void;
  onNext: () => void;
  onClose: () => void;
}) {
  const isPdf = image.mimeType === PDF_MIME;
  const fileName = `${safeName(licenseName || 'license')}-${index + 1}.${isPdf ? 'pdf' : image.mimeType === 'image/png' ? 'png' : image.mimeType === 'image/webp' ? 'webp' : 'jpg'}`;
  const { url, file, failed, loading } = useLicensePreview(licenseId, image, fileName);

  return (
    <div
      className="fixed inset-0 z-[70] flex items-center justify-center bg-slate-950/85 p-3 backdrop-blur-sm sm:p-6"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="flex max-h-[92vh] w-full max-w-5xl flex-col overflow-hidden rounded-2xl bg-slate-900 shadow-2xl ring-1 ring-white/10"
        role="dialog"
        aria-modal="true"
        aria-label={`Preview ${isPdf ? 'PDF' : 'picture'}: ${licenseName || 'license'}`}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-3 border-b border-white/10 px-4 py-3 text-white">
          <div className="min-w-0">
            <div className="truncate text-sm font-semibold">{licenseName || 'License'}</div>
            <div className="text-[11px] text-white/50">
              {isPdf ? 'PDF' : 'Picture'} · {index + 1} of {total} · {formatBytes(image.size)}
            </div>
          </div>
          <div className="ml-auto flex shrink-0 items-center gap-1.5">
            {url && (
              <a
                href={url}
                download={fileName}
                className="rounded-lg border border-white/20 px-2.5 py-1.5 text-xs font-medium text-white/90 hover:bg-white/10"
              >
                Download
              </a>
            )}
            <button
              type="button"
              onClick={onClose}
              aria-label="Close preview"
              title="Close (Esc)"
              className="grid h-8 w-8 place-items-center rounded-full text-lg leading-none text-white/80 hover:bg-white/10 hover:text-white"
            >
              ×
            </button>
          </div>
        </div>

        <div className="relative min-h-0 flex-1 bg-slate-950">
          {isPdf ? (
            file ? (
              <PdfPreview file={file} name={fileName} className="max-h-[76vh] overflow-y-auto bg-slate-950 p-3 sm:p-4" />
            ) : failed ? (
              <div className="grid h-[60vh] place-items-center px-4 text-center text-sm text-red-300">
                Could not open this PDF — use Download to save the file.
              </div>
            ) : (
              <div className="grid h-[60vh] place-items-center text-sm text-white/60">Loading PDF…</div>
            )
          ) : url ? (
            <ZoomableImage
              src={url}
              alt={`${licenseName || 'License'} · ${isPdf ? 'PDF' : 'picture'} ${index + 1}`}
              resetKey={image.id}
              className="h-[72vh] w-full"
            />
          ) : failed ? (
            <div className="grid h-[60vh] place-items-center px-4 text-center text-sm text-red-300">
              Could not open this file — try again.
            </div>
          ) : (
            <div className="grid h-[60vh] place-items-center text-sm text-white/60">Loading picture…</div>
          )}
          {total > 1 && (
            <>
              <button
                type="button"
                onClick={onPrev}
                disabled={index === 0}
                aria-label="Previous file"
                title="Previous (←)"
                className="absolute left-3 top-1/2 z-20 grid h-10 w-10 -translate-y-1/2 place-items-center rounded-full bg-slate-900/70 text-2xl leading-none text-white ring-1 ring-white/15 hover:bg-slate-800 disabled:opacity-25 disabled:hover:bg-slate-900/70"
              >
                ‹
              </button>
              <button
                type="button"
                onClick={onNext}
                disabled={index >= total - 1}
                aria-label="Next file"
                title="Next (→)"
                className="absolute right-3 top-1/2 z-20 grid h-10 w-10 -translate-y-1/2 place-items-center rounded-full bg-slate-900/70 text-2xl leading-none text-white ring-1 ring-white/15 hover:bg-slate-800 disabled:opacity-25 disabled:hover:bg-slate-900/70"
              >
                ›
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
