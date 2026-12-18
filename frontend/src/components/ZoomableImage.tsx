import { useEffect, useRef, useState, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import { TicketImg } from './TicketMedia';

const MIN_SCALE = 1;
const MAX_SCALE = 6;
const WHEEL_SENSITIVITY = 0.0015;

interface View {
  scale: number;
  x: number;
  y: number;
}


const clampAbs = (value: number, max: number) => Math.min(max, Math.max(-max, value));

/** Keep the zoomed picture from being dragged completely out of the stage. */
function clampPosition(x: number, y: number, scale: number, stage: HTMLElement | null) {
  if (!stage || scale <= 1) return { x: 0, y: 0 };
  const img = stage.querySelector('img');
  if (!img || !img.naturalWidth || !img.naturalHeight) {
    const max = (Math.max(stage.clientWidth, stage.clientHeight) * (scale - 1)) / 2;
    return { x: clampAbs(x, max), y: clampAbs(y, max) };
  }
  const fit = Math.min(1, stage.clientWidth / img.naturalWidth, stage.clientHeight / img.naturalHeight);
  const baseW = img.naturalWidth * fit;
  const baseH = img.naturalHeight * fit;
  return {
    x: clampAbs(x, Math.max(0, (baseW * scale - stage.clientWidth) / 2)),
    y: clampAbs(y, Math.max(0, (baseH * scale - stage.clientHeight) / 2)),
  };
}

/** Zoom toward the pointer when its position is known; otherwise toward the centre. */
function zoomedView(prev: View, rawScale: number, stage: HTMLElement | null, clientX?: number, clientY?: number): View {
  const scale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, rawScale));
  if (scale === prev.scale) return prev;
  if (scale === MIN_SCALE) return { scale: MIN_SCALE, x: 0, y: 0 };
  const ratio = scale / prev.scale;
  let x = prev.x * ratio;
  let y = prev.y * ratio;
  if (stage && clientX != null && clientY != null) {
    const rect = stage.getBoundingClientRect();
    const cx = clientX - (rect.left + rect.width / 2);
    const cy = clientY - (rect.top + rect.height / 2);
    x = cx - (cx - prev.x) * ratio;
    y = cy - (cy - prev.y) * ratio;
  }
  const clamped = clampPosition(x, y, scale, stage);
  return { scale, x: clamped.x, y: clamped.y };
}

export interface ZoomableImageProps {
  /** Blob / normal URL. Use `ticketPath` instead for auth-ticketed media. */
  src?: string | null;
  /** Authenticated media route rendered through TicketImg. */
  ticketPath?: string | null;
  alt: string;
  /** Classes for the stage — it needs a height (e.g. h-[70vh] w-full). */
  className?: string;
  /** Extra classes for the picture (rounded, shadow, ...). */
  imgClassName?: string;
  /** Changing this key resets the zoom (e.g. when stepping to another photo). */
  resetKey?: string | number;
  /** Shown when neither src nor ticketPath is available. */
  fallback?: ReactNode;
  /** Hide the small "Scroll to zoom" hint. */
  hideHint?: boolean;
}

/**
 * Photo stage with wheel / pinch zoom, drag-pan, double-click toggle and
 * on-screen − / % / + controls. Used by every photo lightbox so they behave
 * the same way.
 */
export function ZoomableImage({
  src,
  ticketPath,
  alt,
  className = '',
  imgClassName = '',
  resetKey,
  fallback = null,
  hideHint = false,
}: ZoomableImageProps) {
  const stageRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<{ px: number; py: number; x: number; y: number } | null>(null);
  const touchesRef = useRef<Map<number, { x: number; y: number }>>(new Map());
  const pinchRef = useRef<{
    distance: number;
    midX: number;
    midY: number;
    scale: number;
    x: number;
    y: number;
  } | null>(null);
  const viewRef = useRef<View>({ scale: 1, x: 0, y: 0 });
  const [view, setView] = useState<View>({ scale: 1, x: 0, y: 0 });
  const [dragging, setDragging] = useState(false);

  const applyView = (next: View) => {
    viewRef.current = next;
    setView(next);
  };

  const reset = () => {
    dragRef.current = null;
    touchesRef.current.clear();
    pinchRef.current = null;
    setDragging(false);
    applyView({ scale: 1, x: 0, y: 0 });
  };

  useEffect(() => {
    reset();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resetKey, src, ticketPath]);

  // Native listener so preventDefault works (wheel must not scroll the page).
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const factor = Math.exp(-e.deltaY * WHEEL_SENSITIVITY);
      const next = zoomedView(viewRef.current, viewRef.current.scale * factor, stage, e.clientX, e.clientY);
      viewRef.current = next;
      setView(next);
    };
    stage.addEventListener('wheel', onWheel, { passive: false });
    return () => stage.removeEventListener('wheel', onWheel);
  }, []);

  const zoomBy = (factor: number) => {
    const stage = stageRef.current;
    applyView(zoomedView(viewRef.current, viewRef.current.scale * factor, stage));
  };

  const beginPinch = () => {
    const points = [...touchesRef.current.values()];
    if (points.length < 2) return;
    const [a, b] = points;
    const distance = Math.hypot(b.x - a.x, b.y - a.y);
    if (distance < 1) return;
    dragRef.current = null;
    pinchRef.current = {
      distance,
      midX: (a.x + b.x) / 2,
      midY: (a.y + b.y) / 2,
      scale: viewRef.current.scale,
      x: viewRef.current.x,
      y: viewRef.current.y,
    };
    setDragging(true);
  };

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.pointerType === 'touch') {
      e.preventDefault();
      touchesRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch {
        /* pointer capture can be refused on some browsers — pinch still works */
      }
      if (touchesRef.current.size >= 2) {
        beginPinch();
      } else if (viewRef.current.scale > MIN_SCALE) {
        dragRef.current = { px: e.clientX, py: e.clientY, x: viewRef.current.x, y: viewRef.current.y };
        setDragging(true);
      }
      return;
    }
    if (viewRef.current.scale <= MIN_SCALE || e.button !== 0) return;
    e.preventDefault();
    dragRef.current = { px: e.clientX, py: e.clientY, x: viewRef.current.x, y: viewRef.current.y };
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      /* pointer capture can be refused on some browsers — drag still works */
    }
    setDragging(true);
  };

  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.pointerType === 'touch' && touchesRef.current.has(e.pointerId)) {
      e.preventDefault();
      touchesRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
      const pinch = pinchRef.current;
      const points = [...touchesRef.current.values()];
      if (pinch && points.length >= 2) {
        const [a, b] = points;
        const distance = Math.hypot(b.x - a.x, b.y - a.y);
        if (distance < 1 || pinch.distance < 1) return;
        const scale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, pinch.scale * (distance / pinch.distance)));
        const stage = stageRef.current;
        const rect = stage?.getBoundingClientRect();
        let x = pinch.x;
        let y = pinch.y;
        if (rect) {
          const ratio = scale / pinch.scale;
          const startX = pinch.midX - (rect.left + rect.width / 2);
          const startY = pinch.midY - (rect.top + rect.height / 2);
          const midX = (a.x + b.x) / 2 - (rect.left + rect.width / 2);
          const midY = (a.y + b.y) / 2 - (rect.top + rect.height / 2);
          x = midX - (startX - pinch.x) * ratio;
          y = midY - (startY - pinch.y) * ratio;
        }
        const clamped = clampPosition(x, y, scale, stage);
        applyView({ scale, x: clamped.x, y: clamped.y });
        return;
      }
    }
    const drag = dragRef.current;
    if (!drag) return;
    const pos = clampPosition(
      drag.x + (e.clientX - drag.px),
      drag.y + (e.clientY - drag.py),
      viewRef.current.scale,
      stageRef.current,
    );
    applyView({ ...viewRef.current, ...pos });
  };

  const endDrag = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.pointerType === 'touch') {
      touchesRef.current.delete(e.pointerId);
      try {
        e.currentTarget.releasePointerCapture(e.pointerId);
      } catch {
        /* ignore */
      }
      const remaining = touchesRef.current.size;
      if (remaining >= 2) {
        beginPinch();
      } else if (remaining === 1) {
        pinchRef.current = null;
        const point = [...touchesRef.current.values()][0];
        if (viewRef.current.scale > MIN_SCALE) {
          dragRef.current = { px: point.x, py: point.y, x: viewRef.current.x, y: viewRef.current.y };
          setDragging(true);
        } else {
          dragRef.current = null;
          setDragging(false);
        }
      } else {
        pinchRef.current = null;
        dragRef.current = null;
        setDragging(false);
      }
      return;
    }
    if (!dragRef.current) return;
    dragRef.current = null;
    setDragging(false);
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
  };

  const onDoubleClick = (e: ReactMouseEvent<HTMLDivElement>) => {
    e.stopPropagation();
    if (viewRef.current.scale > MIN_SCALE) {
      applyView({ scale: MIN_SCALE, x: 0, y: 0 });
      return;
    }
    applyView(zoomedView(viewRef.current, 2, stageRef.current, e.clientX, e.clientY));
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const panStep = 40;
    if (e.key === '+' || e.key === '=') {
      e.preventDefault();
      zoomBy(1.25);
    } else if (e.key === '-') {
      e.preventDefault();
      zoomBy(1 / 1.25);
    } else if (e.key === '0') {
      e.preventDefault();
      reset();
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      const pos = clampPosition(viewRef.current.x + panStep, viewRef.current.y, viewRef.current.scale, stageRef.current);
      applyView({ ...viewRef.current, ...pos });
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      const pos = clampPosition(viewRef.current.x - panStep, viewRef.current.y, viewRef.current.scale, stageRef.current);
      applyView({ ...viewRef.current, ...pos });
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      const pos = clampPosition(viewRef.current.x, viewRef.current.y + panStep, viewRef.current.scale, stageRef.current);
      applyView({ ...viewRef.current, ...pos });
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      const pos = clampPosition(viewRef.current.x, viewRef.current.y - panStep, viewRef.current.scale, stageRef.current);
      applyView({ ...viewRef.current, ...pos });
    }
  };

  const imageClass = `max-h-full max-w-full select-none object-contain ${imgClassName}`;

  return (
    <div
      ref={stageRef}
      tabIndex={0}
      onKeyDown={onKeyDown}
      aria-label={alt}
      className={`relative select-none overflow-hidden outline-none focus-visible:ring-2 focus-visible:ring-white/40 ${className}`}
    >
      <div
        className="absolute inset-0 flex items-center justify-center"
        style={{
          transform: `translate3d(${view.x}px, ${view.y}px, 0) scale(${view.scale})`,
          transition: dragging ? 'none' : 'transform 140ms ease-out',
          cursor: view.scale > MIN_SCALE ? (dragging ? 'grabbing' : 'grab') : 'zoom-in',
          touchAction: 'none',
        }}
        onClick={(e) => e.stopPropagation()}
        onDoubleClick={onDoubleClick}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
      >
        {ticketPath ? (
          <TicketImg path={ticketPath} alt={alt} draggable={false} className={imageClass} />
        ) : src ? (
          <img src={src} alt={alt} draggable={false} className={imageClass} />
        ) : (
          fallback
        )}
      </div>

      <div
        className="absolute bottom-3 right-3 z-10 flex items-center gap-1 rounded-full bg-slate-950/80 p-1.5 text-xs font-medium text-white shadow-lg ring-1 ring-white/15 backdrop-blur"
        onClick={(e) => e.stopPropagation()}
        onDoubleClick={(e) => e.stopPropagation()}
        onPointerDown={(e) => e.stopPropagation()}
      >
        <button
          type="button"
          onClick={() => zoomBy(1 / 1.25)}
          disabled={view.scale <= MIN_SCALE}
          aria-label="Zoom out"
          title="Zoom out"
          className="grid h-9 w-9 place-items-center rounded-full text-base leading-none hover:bg-white/15 disabled:opacity-35"
        >
          −
        </button>
        <button
          type="button"
          onClick={reset}
          aria-label={`Reset zoom, currently ${Math.round(view.scale * 100)}%`}
          title="Reset zoom (0)"
          aria-live="polite"
          className="min-w-[4rem] rounded-full px-2 py-1.5 text-[11px] tabular-nums hover:bg-white/15"
        >
          {Math.round(view.scale * 100)}%
        </button>
        <button
          type="button"
          onClick={() => zoomBy(1.25)}
          disabled={view.scale >= MAX_SCALE}
          aria-label="Zoom in"
          title="Zoom in"
          className="grid h-9 w-9 place-items-center rounded-full text-base leading-none hover:bg-white/15 disabled:opacity-35"
        >
          +
        </button>
      </div>

      {!hideHint && (
        <div className="pointer-events-none absolute bottom-4 left-3 z-10 hidden rounded-full bg-slate-950/65 px-2.5 py-1 text-[11px] text-white/70 backdrop-blur sm:block">
          {view.scale > MIN_SCALE ? 'Drag to pan · double-click to fit' : 'Pinch or scroll to zoom · double-click to zoom'}
        </div>
      )}
    </div>
  );
}
