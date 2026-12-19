import { useEffect, useRef, useState } from 'react';

const DEFAULT_CLASS = 'max-h-[70vh] overflow-y-auto rounded-lg border border-gray-200 bg-gray-50 p-2';
const MIN_ZOOM = 0.5;
const MAX_ZOOM = 3;
const ZOOM_STEP = 0.1;

/**
 * A PDF drawn onto canvases. The browser's built-in viewer is refused by our
 * CSP on some machines and renders blank on others, so we do it ourselves.
 *
 * `zoomable` adds Ctrl/⌘ + wheel zoom and − / % / + controls. A plain wheel
 * still scrolls the pages, so reading a multi-page bill is never blocked.
 */
export function PdfPreview({
  file,
  name,
  className,
  zoomable = false,
}: {
  file: File;
  name: string;
  className?: string;
  zoomable?: boolean;
}) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const host = useRef<HTMLDivElement | null>(null);
  const pdfRef = useRef<any>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [ready, setReady] = useState(false);
  const [zoom, setZoom] = useState(1);

  // Load the document once per file.
  useEffect(() => {
    let cancelled = false;
    let pdf: any = null;
    setError('');
    setLoading(true);
    setReady(false);
    setZoom(1);

    void (async () => {
      try {
        const pdfjs = await import('pdfjs-dist');
        const worker = await import('pdfjs-dist/build/pdf.worker.min.mjs?url');
        pdfjs.GlobalWorkerOptions.workerSrc = worker.default;
        const data = await file.arrayBuffer();
        const doc = await pdfjs.getDocument({ data: new Uint8Array(data) }).promise;
        if (cancelled) {
          void doc.destroy();
          return;
        }
        pdf = doc;
        pdfRef.current = doc;
        setReady(true);
      } catch (e) {
        if (!cancelled) {
          setError(e instanceof Error ? e.message : 'could not read the file');
          setLoading(false);
        }
      }
    })();

    return () => {
      cancelled = true;
      pdfRef.current = null;
      host.current?.querySelectorAll('canvas').forEach((canvas) => canvas.remove());
      void pdf?.destroy();
    };
  }, [file]);

  // Draw (or redraw) the pages for the current zoom. A short debounce keeps a
  // burst of wheel steps from starting a render for every step.
  useEffect(() => {
    if (!ready) return;
    const doc = pdfRef.current;
    if (!doc) return;
    let cancelled = false;
    const drawn: HTMLCanvasElement[] = [];
    setLoading(true);
    const timer = window.setTimeout(() => {
      void (async () => {
        try {
          const h = host.current;
          if (!h || cancelled) return;
          h.querySelectorAll('canvas').forEach((canvas) => canvas.remove());
          const baseWidth = Math.max(280, h.clientWidth || 640);
          const width = baseWidth * zoom;
          for (let n = 1; n <= doc.numPages && !cancelled; n += 1) {
            const page = await doc.getPage(n);
            const baseVp = page.getViewport({ scale: 1 });
            const viewport = page.getViewport({ scale: width / baseVp.width });
            const canvas = document.createElement('canvas');
            const w = Math.floor(viewport.width);
            const hgt = Math.floor(viewport.height);
            canvas.width = w;
            canvas.height = hgt;
            canvas.style.width = `${w}px`;
            canvas.style.height = `${hgt}px`;
            canvas.className = 'mb-2 mx-auto block rounded-lg bg-white ring-1 ring-gray-200';
            h.appendChild(canvas);
            drawn.push(canvas);
            const context = canvas.getContext('2d');
            if (!context) throw new Error('this browser cannot draw the page');
            await page.render({ canvasContext: context, viewport }).promise;
          }
          if (!cancelled) setLoading(false);
        } catch (e) {
          if (!cancelled) {
            // RenderingCancelledException is expected under StrictMode's
            // double mount; it is not a real failure.
            if (!(e instanceof Error) || e.name !== 'RenderingCancelledException') {
              setError(e instanceof Error ? e.message : 'could not read the file');
            }
            setLoading(false);
          }
        }
      })();
    }, 120);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      drawn.forEach((canvas) => canvas.remove());
    };
  }, [ready, zoom]);

  // Ctrl/⌘ + wheel zooms; a plain wheel is left alone so the pages scroll.
  useEffect(() => {
    if (!zoomable) return;
    const el = scrollRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      setZoom((z) => {
        const next = z + (e.deltaY < 0 ? ZOOM_STEP : -ZOOM_STEP);
        return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Math.round(next * 100) / 100));
      });
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [zoomable]);

  const zoomBy = (delta: number) => {
    setZoom((z) => Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Math.round((z + delta) * 100) / 100)));
  };

  return (
    <div ref={scrollRef} className={className ?? DEFAULT_CLASS}>
      {loading && !error && <p className="py-8 text-center text-sm text-gray-400">Opening {name}…</p>}
      {error && <p className="py-8 text-center text-sm text-red-500">Could not open this PDF — {error}</p>}
      <div ref={host} />
      {zoomable && !error && (
        <div className="sticky bottom-3 z-10 ml-auto mr-3 flex w-fit items-center gap-1 rounded-full bg-slate-950/80 p-1.5 text-xs font-medium text-white shadow-lg ring-1 ring-white/15 backdrop-blur">
          <button
            type="button"
            onClick={() => zoomBy(-ZOOM_STEP * 2.5)}
            disabled={zoom <= MIN_ZOOM}
            aria-label="Zoom out"
            title="Zoom out"
            className="grid h-8 w-8 place-items-center rounded-full text-base leading-none hover:bg-white/15 disabled:opacity-35"
          >
            −
          </button>
          <button
            type="button"
            onClick={() => setZoom(1)}
            aria-label="Reset zoom"
            title="Reset zoom"
            className="min-w-[4rem] rounded-full px-2 py-1.5 text-[11px] tabular-nums hover:bg-white/15"
          >
            {Math.round(zoom * 100)}%
          </button>
          <button
            type="button"
            onClick={() => zoomBy(ZOOM_STEP * 2.5)}
            disabled={zoom >= MAX_ZOOM}
            aria-label="Zoom in"
            title="Zoom in"
            className="grid h-8 w-8 place-items-center rounded-full text-base leading-none hover:bg-white/15 disabled:opacity-35"
          >
            +
          </button>
        </div>
      )}
    </div>
  );
}
