import { ReactNode, useEffect, useRef } from 'react';

/** Lock body scroll while `active`. */
export function useScrollLock(active: boolean) {
  useEffect(() => {
    if (!active) return;
    document.body.classList.add('modal-open');
    return () => document.body.classList.remove('modal-open');
  }, [active]);
}

/**
 * Trap Tab focus inside `ref` while `active` (a11y): Tab/Shift+Tab cycle
 * through focusable children; on open, focus moves to the first one.
 */
export function useFocusTrap<T extends HTMLElement>(active: boolean) {
  const ref = useRef<T | null>(null);

  useEffect(() => {
    if (!active || !ref.current) return;
    const root = ref.current;
    const previouslyFocused = document.activeElement as HTMLElement | null;

    const selector =
      'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]):not([type=hidden]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

    const focusables = () => Array.from(root.querySelectorAll<HTMLElement>(selector)).filter((el) => el.offsetParent !== null);

    // move focus into the dialog on open
    const first = focusables()[0];
    (first ?? root).focus();

    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Tab') return;
      const list = focusables();
      if (list.length === 0) return;
      const firstEl = list[0];
      const lastEl = list[list.length - 1];
      const activeEl = document.activeElement;
      if (e.shiftKey && activeEl === firstEl) {
        e.preventDefault();
        lastEl.focus();
      } else if (!e.shiftKey && activeEl === lastEl) {
        e.preventDefault();
        firstEl.focus();
      }
    };

    root.addEventListener('keydown', onKey);
    return () => {
      root.removeEventListener('keydown', onKey);
      // restore focus to what the user was doing (a11y)
      previouslyFocused?.focus?.();
    };
  }, [active]);

  return ref;
}

/**
 * Shared modal shell (ESC / backdrop / × all close).
 * - body scroll is locked while open
 * - Tab focus is trapped inside; focus returns to the trigger on close
 * - pass `error` to surface submit/validation failures *inside* the dialog —
 *   page-level banners stay free for list-loading errors
 */
export function Modal({
  title,
  onClose,
  children,
  error,
  wide,
  xl,
  resizable,
  footer,
  backdropClassName = 'bg-black/40',
}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
  /** validation / API error shown as a red banner inside the modal body */
  error?: string | null;
  /** wider dialog (max-w-2xl) for multi-column forms */
  wide?: boolean;
  /** widest dialog (max-w-4xl) for dense line-item grids (PO / purchase forms) */
  xl?: boolean;
  /** show a corner grip so the mouse can resize the dialog */
  resizable?: boolean;
  /** action row that stays fixed below the scrolling body */
  footer?: ReactNode;
  /** backdrop (overlay) class */
  backdropClassName?: string;
}) {
  useScrollLock(true);
  const trapRef = useFocusTrap<HTMLDivElement>(true);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const resizeCleanup = useRef<(() => void) | null>(null);

  // A drag must not leave window listeners behind if the dialog closes mid-drag.
  useEffect(() => () => resizeCleanup.current?.(), []);

  const startResize = (e: React.PointerEvent<HTMLButtonElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const el = dialogRef.current;
    if (!el) return;
    resizeCleanup.current?.();
    const rect = el.getBoundingClientRect();
    const start = { x: e.clientX, y: e.clientY, w: rect.width, h: rect.height };
    // The grip is a mouse affordance: keep the dialog inside the viewport and
    // never smaller than a usable form.
    const maxW = () => Math.max(320, window.innerWidth - 24);
    const maxH = () => Math.max(280, window.innerHeight - 24);
    const onMove = (ev: PointerEvent) => {
      const w = Math.min(maxW(), Math.max(Math.min(360, maxW()), start.w + ev.clientX - start.x));
      const h = Math.min(maxH(), Math.max(Math.min(320, maxH()), start.h + ev.clientY - start.y));
      el.style.width = `${w}px`;
      el.style.height = `${h}px`;
      el.style.maxWidth = 'calc(100vw - 24px)';
      el.style.maxHeight = 'calc(100vh - 24px)';
    };
    const cleanup = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', cleanup);
      window.removeEventListener('pointercancel', cleanup);
      resizeCleanup.current = null;
    };
    resizeCleanup.current = cleanup;
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', cleanup);
    window.addEventListener('pointercancel', cleanup);
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);

  return (
    <div className={`fixed inset-0 z-50 flex items-center justify-center ${backdropClassName}`} onMouseDown={onClose}>
      <div
        ref={(el) => {
          trapRef.current = el;
          dialogRef.current = el;
        }}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className={`relative bg-white rounded-xl shadow-xl w-full mx-3 sm:mx-0 ${xl ? 'max-w-4xl' : wide ? 'max-w-2xl' : 'max-w-lg'} max-h-[85vh] flex flex-col overflow-hidden outline-none animate-[modalIn_.15s_ease-out]`}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between px-4 sm:px-5 py-4 border-b border-gray-100 shrink-0">
          <h2 className="font-semibold text-gray-800">{title}</h2>
          <button type="button" aria-label="Close" title="Close" className="text-gray-500 hover:text-gray-700 text-xl leading-none" onClick={onClose}>×</button>
        </div>
        <div className="p-4 sm:p-5 flex-1 overflow-y-auto">
          {error ? (
            <div className="mb-3 text-sm text-red-600 bg-red-50 rounded-lg px-3 py-2">{error}</div>
          ) : null}
          {children}
        </div>
        {footer ? (
          <div className="px-4 sm:px-5 py-3 border-t border-gray-100 bg-white shrink-0">{footer}</div>
        ) : null}
        {resizable ? (
          <button
            type="button"
            aria-label="Resize dialog"
            title="Drag to resize"
            className="absolute bottom-0 right-0 z-20 hidden h-5 w-5 cursor-nwse-resize touch-none select-none items-end justify-end p-0.5 text-gray-400 hover:text-gray-600 sm:flex"
            onPointerDown={startResize}
          >
            <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
              <path d="M11 1 1 11M11 5 5 11M11 9l-2 2" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
            </svg>
          </button>
        ) : null}
      </div>
    </div>
  );
}
