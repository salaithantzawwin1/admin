import { useEffect, useRef, useState } from 'react';

const DEFAULT_CLASS = 'max-h-[70vh] overflow-y-auto rounded-lg border border-gray-200 bg-gray-50 p-2';

/**
 * A PDF drawn onto canvases. The browser's built-in viewer is refused by our
 * CSP on some machines and renders blank on others, so we do it ourselves.
 */
export function PdfPreview({ file, name, className }: { file: File; name: string; className?: string }) {
  const host = useRef<HTMLDivElement | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    let pdf: { destroy: () => Promise<void> } | null = null;
    const drawn: HTMLCanvasElement[] = [];

    setError('');
    setLoading(true);

    void (async () => {
      try {
        const pdfjs = await import('pdfjs-dist');
        const worker = await import('pdfjs-dist/build/pdf.worker.min.mjs?url');
        pdfjs.GlobalWorkerOptions.workerSrc = worker.default;
        // read the bytes here: pdf.js fetching the blob URL is refused by connect-src
        const data = await file.arrayBuffer();
        const doc = await pdfjs.getDocument({ data: new Uint8Array(data) }).promise;
        pdf = doc;
        const width = Math.max(280, host.current?.clientWidth || 640);
        for (let n = 1; n <= doc.numPages && !cancelled; n += 1) {
          const page = await doc.getPage(n);
          const viewport = page.getViewport({ scale: width / page.getViewport({ scale: 1 }).width });
          const canvas = document.createElement('canvas');
          canvas.width = Math.floor(viewport.width);
          canvas.height = Math.floor(viewport.height);
          canvas.className = 'mb-2 h-auto w-full rounded-lg bg-white ring-1 ring-gray-200';
          const context = canvas.getContext('2d');
          if (!context) throw new Error('this browser cannot draw the page');
          host.current?.appendChild(canvas);
          drawn.push(canvas);
          await page.render({ canvasContext: context, viewport }).promise;
        }
        if (!cancelled) setLoading(false);
      } catch (e) {
        if (!cancelled) {
          setError(e instanceof Error ? e.message : 'could not read the file');
          setLoading(false);
        }
      }
    })();

    return () => {
      cancelled = true;
      drawn.forEach((canvas) => canvas.remove());
      void pdf?.destroy();
    };
  }, [file]);

  return (
    <div className={className ?? DEFAULT_CLASS}>
      {loading && !error && <p className="py-8 text-center text-sm text-gray-400">Opening {name}…</p>}
      {error && <p className="py-8 text-center text-sm text-red-500">Could not open this PDF — {error}</p>}
      <div ref={host} />
    </div>
  );
}
