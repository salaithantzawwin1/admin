import { ReactNode, useCallback, useEffect, useRef, useState } from 'react';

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
 * - if the user typed or changed data, closing by ESC / backdrop / × asks
 *   "Discard changes?" first. Changes are detected automatically; pass
 *   `dirty` when the page tracks its own form state (e.g. preset buttons).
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
  dirty,
  backdropClassName = 'bg-black/40',
}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
  /** controlled unsaved-data flag; when omitted, edits inside the dialog are tracked automatically */
  dirty?: boolean;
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
  const [dirtyLocal, setDirtyLocal] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const isDirty = dirty ?? dirtyLocal;
  const keepEditRef = useRef<HTMLButtonElement | null>(null);
  const beforeConfirmRef = useRef<HTMLElement | null>(null);

  // A drag must not leave window listeners behind if the dialog closes mid-drag.
  useEffect(() => () => resizeCleanup.current?.(), []);

  // Auto-track real edits inside the dialog when the page does not pass `dirty`.
  // Search boxes (type=search) and anything marked data-discard-ignore are not data.
  useEffect(() => {
    const el = dialogRef.current;
    if (!el || dirty !== undefined) return;
    const isIgnored = (target: EventTarget | null) => {
      if (!(target instanceof HTMLElement)) return true;
      if (target.closest('[data-discard-ignore]')) return true;
      if (target instanceof HTMLInputElement) {
        const type = (target.type || '').toLowerCase();
        if (['search', 'hidden', 'button', 'submit', 'reset'].includes(type)) return true;
      }
      return false;
    };
    const isChoiceClick = (target: EventTarget | null) => {
      if (!(target instanceof Element)) return false;
      // Button/chip/toggle choices are state too (preset chips, aria-pressed,
      // switches, radios, custom checkboxes) — plain action buttons are not.
      const choice = target.closest('[aria-pressed], [aria-checked], [role="switch"], [role="checkbox"], [role="radio"], [data-dirty]');
      if (!choice) return false;
      if (choice.closest('[data-discard-ignore]')) return false;
      if (choice instanceof HTMLButtonElement && choice.disabled) return false;
      return true;
    };
    const onEdit = (e: Event) => {
      if (!isIgnored(e.target)) setDirtyLocal(true);
    };
    const onClick = (e: Event) => {
      if (isChoiceClick(e.target)) setDirtyLocal(true);
    };
    el.addEventListener('input', onEdit, true);
    el.addEventListener('change', onEdit, true);
    el.addEventListener('click', onClick, true);
    return () => {
      el.removeEventListener('input', onEdit, true);
      el.removeEventListener('change', onEdit, true);
      el.removeEventListener('click', onClick, true);
    };
  }, [dirty]);

  const cancelDiscard = useCallback(() => {
    setConfirmDiscard(false);
    beforeConfirmRef.current?.focus?.();
  }, []);

  const discardAndClose = useCallback(() => {
    setConfirmDiscard(false);
    onClose();
  }, [onClose]);

  const requestClose = useCallback(() => {
    if (confirmDiscard) { cancelDiscard(); return; }
    if (isDirty) {
      beforeConfirmRef.current = document.activeElement as HTMLElement | null;
      setConfirmDiscard(true);
      return;
    }
    onClose();
  }, [confirmDiscard, cancelDiscard, isDirty, onClose]);

  useEffect(() => {
    if (confirmDiscard) keepEditRef.current?.focus();
  }, [confirmDiscard]);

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
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (confirmDiscard) { cancelDiscard(); return; }
      // A nested dialog (e.g. an in-modal confirm) handles its own Escape.
      if (dialogRef.current?.querySelector('[role="dialog"], [role="alertdialog"]')) return;
      requestClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [confirmDiscard, cancelDiscard, requestClose]);

  return (
    <div className={`fixed inset-0 z-50 flex items-center justify-center ${backdropClassName}`} onMouseDown={requestClose}>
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
          <button type="button" aria-label="Close" title="Close" className="text-gray-500 hover:text-gray-700 text-xl leading-none" onClick={requestClose}>×</button>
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
        {confirmDiscard && (
          <div
            className="fixed inset-0 z-30 flex items-center justify-center bg-black/40 p-3"
            onMouseDown={(e) => { e.stopPropagation(); cancelDiscard(); }}
          >
            <div
              role="alertdialog"
              aria-modal="true"
              aria-label="Discard changes?"
              className="w-full max-w-sm rounded-xl bg-white shadow-xl outline-none animate-[modalIn_.15s_ease-out]"
              onMouseDown={(e) => e.stopPropagation()}
            >
              <div className="px-5 py-4 border-b border-gray-100">
                <h2 className="font-semibold text-gray-800">Discard changes?</h2>
              </div>
              <div className="p-5 space-y-4">
                <p className="text-sm text-gray-600">You have typed data that is not saved yet. Closing now will lose it.</p>
                <div className="flex flex-wrap justify-end gap-2">
                  <button
                    ref={keepEditRef}
                    type="button"
                    className="rounded-lg border border-gray-300 bg-white px-4 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50 focus:outline-none focus:ring-2 focus:ring-gold/60"
                    onClick={cancelDiscard}
                  >
                    Keep editing
                  </button>
                  <button
                    type="button"
                    className="rounded-lg border border-red-300 bg-red-50 px-4 py-2 text-sm font-medium text-red-700 hover:bg-red-100 focus:outline-none focus:ring-2 focus:ring-red-300/60"
                    onClick={discardAndClose}
                  >
                    Discard and close
                  </button>
                </div>
              </div>
            </div>
          </div>
        )}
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
