import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useEditor, EditorContent } from '@tiptap/react';
import { CellSelection, TableMap, selectionCell } from '@tiptap/pm/tables';
import {
  createExtensions,
  FONT_SIZE_OPTIONS,
  HIGHLIGHT_COLOR_PALETTE,
  TEXT_COLOR_PALETTE,
} from '../manual/tiptap-extensions';
import { mintPreviewUrl } from '../util/previewTicket';
import { toast } from './Toast';
import { EditorIcon } from './EditorIcons';

interface Props {
  value: any;
  onChange: (json: any, html: string) => void;
  minHeight?: number;
  titleMm?: string;
  titleEn?: string;
  onImageFile?: (file: File) => Promise<string>;
  imageDisabled?: boolean;
  onCompositionStart?: () => void;
  onCompositionEnd?: () => void;
}

const SAFE_LINK = /^https?:\/\/[^\s"'<>`]+$/i;
const WRAP_OPTIONS = [
  ['left', 'wrapLeft', 'Float left, text wraps on the right'],
  ['right', 'wrapRight', 'Float right, text wraps on the left'],
  ['center', 'wrapCenter', 'Centered, no text wrap'],
  ['none', 'wrapBlock', 'Own row, left aligned, no text wrap'],
] as const;

export function TiptapEditor({ value, onChange, minHeight = 480, titleMm, titleEn, onImageFile, imageDisabled = false, onCompositionStart, onCompositionEnd }: Props) {
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const [linkOpen, setLinkOpen] = useState(false);
  const [linkUrl, setLinkUrl] = useState('');
  const [linkError, setLinkError] = useState('');
  const [linkExisting, setLinkExisting] = useState(false);
  const [pop, setPop] = useState<'text' | 'bg' | null>(null);
  const [helpOpen, setHelpOpen] = useState(false);
  const [insertMenuOpen, setInsertMenuOpen] = useState(false);
  const [panelPos, setPanelPos] = useState({ left: 0, top: 0 });
  const [tableClosedAt, setTableClosedAt] = useState<number | null>(null);
  const [imagePanelOpen, setImagePanelOpen] = useState(false);
  const [imageWidthDraft, setImageWidthDraft] = useState<number | null>(null);
  const imageWidthDraftRef = useRef<number | null>(null);
  const imageWidthTimerRef = useRef<number | null>(null);
  const imageWidthRafRef = useRef<number | null>(null);
  const pendingPreviewWidthRef = useRef<number | null>(null);
  const [imageHeightDraft, setImageHeightDraft] = useState<string | null>(null);
  const imageHeightDraftRef = useRef<string | null>(null);
  const imageHeightTimerRef = useRef<number | null>(null);
  const imageHeightRafRef = useRef<number | null>(null);
  const pendingPreviewHeightRef = useRef<string | null>(null);
  const placePanelRef = useRef<(() => void) | null>(null);
  const imagePanelRef = useRef<HTMLDivElement | null>(null);
  const imageInputRef = useRef<HTMLInputElement | null>(null);
  const flushImageDraftRef = useRef<() => void>(() => {});
  const insertImageRef = useRef<((file: File) => Promise<void>) | null>(null);
  const openLinkRef = useRef<() => void>(() => {});

  const editor = useEditor({
    extensions: createExtensions(),
    // Tiptap v3 does not re-render React on selection changes by default.
    // The table/image panels depend on the current selection, so enable it.
    shouldRerenderOnTransaction: true,
    content: value || { type: 'doc', content: [{ type: 'paragraph' }] },
    editorProps: {
      // A picture copied from another page/clipboard is uploaded and inserted
      // the same way the image button does.
      handlePaste: (_view, event) => {
        const items = event.clipboardData?.items;
        if (!items || !insertImageRef.current) return false;
        for (const it of Array.from(items)) {
          if (it.kind === 'file' && it.type.startsWith('image/')) {
            const file = it.getAsFile();
            if (file) {
              event.preventDefault();
              void insertImageRef.current(file);
              return true;
            }
          }
        }
        return false;
      },
    },
    onUpdate: ({ editor }) => {
      onChangeRef.current(editor.getJSON(), editor.getHTML());
    },
  });

  // Sync external value (e.g. reset) into editor.
  useEffect(() => {
    if (!editor) return;
    const current = JSON.stringify(editor.getJSON());
    const next = JSON.stringify(value || { type: 'doc', content: [{ type: 'paragraph' }] });
    if (current !== next) {
      editor.commands.setContent(value || { type: 'doc', content: [{ type: 'paragraph' }] }, { emitUpdate: false });
    }
  }, [value, editor]);

  const insertImage = useCallback(async (file: File) => {
    if (!editor || !onImageFile) return;
    if (imageDisabled) {
      toast('Screenshot limit reached (20/20). Remove an unused screenshot first.', 'error');
      return;
    }
    try {
      const path = await onImageFile(file);
      const m = path.match(/\/api\/attachments\/([0-9a-fA-F-]{36})\/download/);
      if (m) {
        editor.chain().focus().setImage({ attachmentId: m[1], alt: file.name } as any).run();
      }
    } catch (e) {
      toast((e as Error)?.message || 'Image upload failed', 'error');
    }
  }, [editor, onImageFile, imageDisabled]);
  insertImageRef.current = insertImage;

  // Swap stored attachment paths for ticketed preview URLs so images render
  // during editing (an <img> cannot send the session header).
  useLayoutEffect(() => {
    if (!editor) return;
    let cancelled = false;
    const swap = async () => {
      const imgs = Array.from(editor.view.dom.querySelectorAll("img"));
      await Promise.all(imgs.map(async (img) => {
        const src = img.getAttribute("src") || "";
        const stored = img.dataset.srcPath || "";
        if (src.includes("?ticket=") || stored.includes("?ticket=")) return;
        // One in-flight ticket per picture: the mutation observer and the
        // update event can both fire before the first ticket lands.
        if (img.dataset.ticketPending === "1") return;
        const path = src.startsWith("/api/attachments/") ? src : stored;
        if (!(path.indexOf("/api/attachments/") === 0 && path.endsWith("/download"))) return;
        if (src.startsWith("/api/attachments/")) { img.dataset.srcPath = src; img.removeAttribute("src"); }
        img.dataset.ticketPending = "1";
        try {
          const t = await mintPreviewUrl(path);
          if (!cancelled) img.setAttribute("src", t);
        } catch { /* ignore */ } finally {
          delete img.dataset.ticketPending;
        }
      }));
    };
    void swap();
    const mo = new MutationObserver(() => { void swap(); });
    mo.observe(editor.view.dom, { childList: true, subtree: true });
    const onUpdate = () => { void swap(); };
    editor.on("update", onUpdate);
    return () => { cancelled = true; mo.disconnect(); editor.off("update", onUpdate); };
  }, [editor]);

  // Open the Edit image panel only after the user clicks a picture; never
  // auto-open it on the initial selection, where it would cover neighbours.
  useEffect(() => {
    if (!editor) return;
    const dom = editor.view.dom;
    const onClick = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest('figure, img')) setImagePanelOpen(true);
    };
    dom.addEventListener('click', onClick);
    return () => dom.removeEventListener('click', onClick);
  }, [editor]);

  // Clear pending image draft timers when the editor closes.
  useEffect(() => () => {
    if (imageWidthTimerRef.current != null) window.clearTimeout(imageWidthTimerRef.current);
    if (imageWidthRafRef.current != null) cancelAnimationFrame(imageWidthRafRef.current);
    if (imageHeightTimerRef.current != null) window.clearTimeout(imageHeightTimerRef.current);
    if (imageHeightRafRef.current != null) cancelAnimationFrame(imageHeightRafRef.current);
    placePanelRef.current = null;
  }, []);

  // Close the color palettes / help card on an outside click.
  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      const t = e.target as HTMLElement | null;
      if (!t || !t.closest) return;
      if (!t.closest('[data-pop]')) setPop(null);
      if (!t.closest('[data-help]')) setHelpOpen(false);
      if (!t.closest('[data-insert-menu]')) setInsertMenuOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, []);

  // Ctrl+K opens the link dialog; Esc closes the dialog, palettes and help.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setPop(null);
        setHelpOpen(false);
        setInsertMenuOpen(false);
        setLinkOpen(false);
        setLinkError('');
        if (editor) {
          if (editor.isActive('image')) {
            flushImageDraftRef.current();
            setImagePanelOpen(false);
            editor.chain().focus().setTextSelection(editor.state.selection.to).run();
          } else if (editor.isActive('table')) setTableClosedAt(editor.state.selection.from);
        }
        return;
      }
      if (!(e.ctrlKey || e.metaKey) || e.key.toLowerCase() !== 'k') return;
      const active = document.activeElement;
      if (active && editor && editor.view.dom.contains(active)) {
        e.preventDefault();
        openLinkRef.current();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [editor]);

  // Shift+Click selects a block of table cells, like the mock editor.
  useEffect(() => {
    if (!editor) return;
    const dom = editor.view.dom as HTMLElement;
    let anchor: number | null = null;
    const cellPosAt = (cell: HTMLElement): number | null => {
      try {
        const pos = editor.view.posAtDOM(cell, 0);
        const $p = editor.state.doc.resolve(pos);
        for (let d = $p.depth; d > 0; d -= 1) {
          const name = $p.node(d).type.name;
          if (name === 'tableCell' || name === 'tableHeader') return $p.before(d);
        }
      } catch { /* not inside the edited document */ }
      return null;
    };
    const currentCellPos = (): number | null => {
      const $from = editor.state.selection.$from;
      for (let d = $from.depth; d > 0; d -= 1) {
        const name = $from.node(d).type.name;
        if (name === 'tableCell' || name === 'tableHeader') return $from.before(d);
      }
      return null;
    };
    const onDown = (e: MouseEvent) => {
      const cell = (e.target as HTMLElement).closest?.('td, th') as HTMLElement | null;
      if (!cell || !dom.contains(cell)) { anchor = null; return; }
      const pos = cellPosAt(cell);
      if (pos === null) return;
      if (e.shiftKey) {
        const start = anchor ?? currentCellPos();
        if (start !== null && start !== pos) {
          const sel = CellSelection.create(editor.state.doc, start, pos);
          editor.view.dispatch(editor.state.tr.setSelection(sel).scrollIntoView());
          editor.view.focus();
          e.preventDefault();
          e.stopPropagation();
          return;
        }
      }
      anchor = pos;
    };
    const onSel = () => {
      if (editor.state.selection instanceof CellSelection) return;
      anchor = currentCellPos();
    };
    dom.addEventListener('mousedown', onDown, true);
    editor.on('selectionUpdate', onSel);
    return () => {
      dom.removeEventListener('mousedown', onDown, true);
      editor.off('selectionUpdate', onSel);
    };
  }, [editor]);


  const selFrom = editor ? editor.state.selection.from : 0;
  const inTable = !!editor?.isActive('table');
  const imgSelected = !!editor?.isActive('image');
  const showImagePanel = imgSelected && imagePanelOpen;
  const tableOpen = inTable && tableClosedAt !== selFrom;

  useEffect(() => {
    if (!imgSelected) {
      setImagePanelOpen(false);
      imageWidthDraftRef.current = null;
      setImageWidthDraft(null);
      imageHeightDraftRef.current = null;
      setImageHeightDraft(null);
    }
  }, [imgSelected]);

  // A different selection cancels any uncommitted slider draft.
  useEffect(() => {
    if (imageWidthTimerRef.current != null) {
      window.clearTimeout(imageWidthTimerRef.current);
      imageWidthTimerRef.current = null;
    }
    if (imageWidthRafRef.current != null) {
      cancelAnimationFrame(imageWidthRafRef.current);
      imageWidthRafRef.current = null;
    }
    pendingPreviewWidthRef.current = null;
    imageWidthDraftRef.current = null;
    setImageWidthDraft(null);
    if (imageHeightTimerRef.current != null) {
      window.clearTimeout(imageHeightTimerRef.current);
      imageHeightTimerRef.current = null;
    }
    if (imageHeightRafRef.current != null) {
      cancelAnimationFrame(imageHeightRafRef.current);
      imageHeightRafRef.current = null;
    }
    pendingPreviewHeightRef.current = null;
    imageHeightDraftRef.current = null;
    setImageHeightDraft(null);
  }, [selFrom]);

  // Place the floating panel beside the selected picture / table cell.
  useLayoutEffect(() => {
    if (!editor || (!showImagePanel && !tableOpen)) return;
    const place = () => {
      const sel = editor.state.selection;
      let node: Node | null = null;
      try {
        if (showImagePanel) {
          node = editor.view.nodeDOM(sel.from);
        } else {
          const cellDom = editor.view.nodeDOM(selectionCell(editor.state).pos);
          const cellEl = cellDom instanceof HTMLElement ? cellDom : (cellDom?.parentElement ?? null);
          // Anchor the Table panel beside the whole table so it never hides columns.
          node = cellEl?.closest('table') ?? cellDom;
        }
      } catch { node = null; }
      const el = node instanceof HTMLElement ? node : (node?.parentElement ?? null);
      if (!el) return;
      const r = el.getBoundingClientRect();
      const W = showImagePanel ? 268 : 276;
      const H = showImagePanel ? (imagePanelRef.current?.offsetHeight || 366) : 340;
      const M = 10;
      let left: number;
      let top: number;
      if (!showImagePanel) {
        left = r.right + M;
        if (left + W > window.innerWidth - M) {
          left = r.left - W - M;
          if (left < M) left = Math.max(M, Math.min(window.innerWidth - W - M, r.left));
        }
        top = Math.min(Math.max(M, r.top), Math.max(M, window.innerHeight - H - M));
      } else {
        // Keep the panel clear of the selected photo and its neighbours.
        const obstacles = Array.from(editor.view.dom.querySelectorAll('figure, img'))
          .map((o) => o.getBoundingClientRect())
          .filter((q) => q.width > 0 && q.height > 0);
        const clampX = (x: number) => Math.max(M, Math.min(window.innerWidth - W - M, x));
        const clampY = (y: number) => Math.max(M, Math.min(window.innerHeight - H - M, y));
        const candidates = [
          { left: clampX(r.right + M), top: clampY(r.top) },
          { left: clampX(r.left - W - M), top: clampY(r.top) },
          { left: clampX(r.left), top: clampY(r.bottom + M) },
          { left: clampX(r.left), top: clampY(r.top - H - M) },
          { left: M, top: M },
          { left: clampX(window.innerWidth - W - M), top: clampY(window.innerHeight - H - M) },
        ];
        const overlap = (c: { left: number; top: number }) => obstacles.reduce((sum, q) => {
          const ox = Math.max(0, Math.min(c.left + W, q.right) - Math.max(c.left, q.left));
          const oy = Math.max(0, Math.min(c.top + H, q.bottom) - Math.max(c.top, q.top));
          return sum + ox * oy;
        }, 0);
        let best = candidates[0];
        let bestOverlap = overlap(best);
        for (const c of candidates.slice(1)) {
          const o = overlap(c);
          if (o < bestOverlap) { best = c; bestOverlap = o; }
        }
        left = best.left;
        top = best.top;
      }
      setPanelPos((prev) => (prev.left === left && prev.top === top ? prev : { left, top }));
    };
    place();
    placePanelRef.current = place;
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    // The image panel must stay put while the picture is resized, so it does
    // not chase the image edge on every width/height tick. Reposition it only
    // when the selection or the window changes.
    if (!showImagePanel) editor.on('update', place);
    editor.on('selectionUpdate', place);
    return () => {
      placePanelRef.current = null;
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
      if (!showImagePanel) editor.off('update', place);
      editor.off('selectionUpdate', place);
    };
  }, [editor, showImagePanel, tableOpen, selFrom]);

  if (!editor) return <div className="word-editor-loading">Loading editor…</div>;

  const btn = (label: any, onClick: () => void, active: boolean | null = null, title?: string, disabled = false) => (
    <button
      type="button"
      title={title || (typeof label === 'string' ? label : undefined)}
      aria-label={title || (typeof label === 'string' ? label : undefined)}
      aria-pressed={active === null ? undefined : active}
      disabled={disabled}
      onClick={onClick}
      className={`word-tb${active ? ' is-active' : ''}`}
    >
      {label}
    </button>
  );

  // Text alignment: apply to the current block (or every selected block).
  // Clicking the active alignment again removes it.
  const setAlign = (value: 'left' | 'center' | 'right' | 'justify') => {
    const next = editor.isActive({ textAlign: value }) ? null : value;
    editor.chain().focus().updateAttributes('paragraph', { textAlign: next }).run();
    editor.chain().focus().updateAttributes('heading', { textAlign: next }).run();
  };

  // Remove inline formatting (bold, italic, underline, strike, link, font size,
  // colors) and block alignment, but keep the block type (heading, list, table,
  // image).
  const clearFormatting = () => {
    editor.chain().focus().unsetAllMarks().run();
    editor.chain().focus().updateAttributes('paragraph', { textAlign: null }).run();
    editor.chain().focus().updateAttributes('heading', { textAlign: null }).run();
  };

  const openLinkDialog = () => {
    const existing = editor.isActive('link') ? String(editor.getAttributes('link').href || '') : '';
    setLinkExisting(!!existing);
    setLinkUrl(existing || 'https://');
    setLinkError('');
    setLinkOpen(true);
  };
  openLinkRef.current = openLinkDialog;

  const insertLinkAction = () => {
    setInsertMenuOpen(false);
    openLinkDialog();
  };
  const insertTableAction = () => {
    setInsertMenuOpen(false);
    editor.chain().focus().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run();
  };
  const insertImageAction = () => {
    if (imageDisabled) return;
    setInsertMenuOpen(false);
    imageInputRef.current?.click();
  };

  const applyLink = () => {
    const url = linkUrl.trim();
    if (!SAFE_LINK.test(url)) {
      setLinkError('Enter a URL starting with http:// or https://');
      return;
    }
    const hasSelection = !editor.state.selection.empty;
    if (linkExisting) {
      editor.chain().focus().extendMarkRange('link').setLink({ href: url }).run();
    } else if (!hasSelection) {
      editor.chain().focus().insertContent({
        type: 'text',
        text: url,
        marks: [{ type: 'link', attrs: { href: url } }],
      }).run();
    } else {
      editor.chain().focus().setLink({ href: url }).run();
    }
    setLinkOpen(false);
    setLinkError('');
  };

  const removeLink = () => {
    editor.chain().focus().extendMarkRange('link').unsetLink().run();
    setLinkOpen(false);
    setLinkError('');
  };

  const fontSize = String(editor.getAttributes('fontSize').size || '');
  const textColor = String(editor.getAttributes('textColor').color || '');
  const highlight = String(editor.getAttributes('highlight').color || '');
  const block = editor.isActive('heading', { level: 1 }) ? '1'
    : editor.isActive('heading', { level: 2 }) ? '2'
      : editor.isActive('heading', { level: 3 }) ? '3' : '0';

  const imgAttrs = imgSelected ? editor.getAttributes('image') : {};
  const imgWidth = typeof imgAttrs.width === 'number' ? imgAttrs.width : null;
  const imgHeight = typeof imgAttrs.height === 'number' ? imgAttrs.height : null;
  const imgWrap = imgAttrs.wrap === 'left' || imgAttrs.wrap === 'right' || imgAttrs.wrap === 'none' ? imgAttrs.wrap : 'center';
  const imgCaptionTop = typeof imgAttrs.captionTop === 'string' ? imgAttrs.captionTop : '';
  const imgCaption = typeof imgAttrs.caption === 'string' ? imgAttrs.caption : '';
  const imgAlt = typeof imgAttrs.alt === 'string' ? imgAttrs.alt : '';
  const rowHeight = inTable ? (typeof editor.getAttributes('tableRow')?.height === 'number' ? editor.getAttributes('tableRow').height : null) : null;
  const [rowHeightDraft, setRowHeightDraft] = useState<string>(rowHeight != null ? String(rowHeight) : '');
  const rowHeightDraftRef = useRef(rowHeightDraft);
  useEffect(() => { const v = rowHeight != null ? String(rowHeight) : ''; setRowHeightDraft(v); rowHeightDraftRef.current = v; }, [rowHeight]);
  const setImg = (patch: Record<string, any>) => {
    editor.chain().focus().updateAttributes('image', patch).run();
  };
  const selectedImageEl = (): HTMLElement | null => {
    try {
      const node = editor.view.nodeDOM(editor.state.selection.from);
      return node instanceof HTMLElement ? node : (node?.parentElement ?? null);
    } catch { return null; }
  };
  // Preview a width tick directly in the DOM, without a Tiptap transaction.
  const paintImageWidth = (pct: number) => {
    const el = selectedImageEl();
    if (!el) return;
    const img = (el.tagName === 'IMG' ? el : el.querySelector('img')) as HTMLImageElement | null;
    if (!img) return;
    img.setAttribute('width', `${pct}%`);
    const fig = el.tagName === 'FIGURE' ? el : img.closest('figure');
    if (fig) fig.style.width = `${pct}%`;
    else img.style.width = `${pct}%`;
  };
  const previewImageWidth = (pct: number) => {
    pendingPreviewWidthRef.current = pct;
    if (imageWidthRafRef.current != null) return;
    imageWidthRafRef.current = requestAnimationFrame(() => {
      imageWidthRafRef.current = null;
      const next = pendingPreviewWidthRef.current;
      if (next == null) return;
      paintImageWidth(next);
    });
  };
  const commitImageWidth = (pctParam?: number) => {
    if (imageWidthTimerRef.current != null) {
      window.clearTimeout(imageWidthTimerRef.current);
      imageWidthTimerRef.current = null;
    }
    const pct = pctParam ?? imageWidthDraftRef.current;
    if (pct == null) return;
    imageWidthDraftRef.current = null;
    pendingPreviewWidthRef.current = null;
    if (imageWidthRafRef.current != null) {
      cancelAnimationFrame(imageWidthRafRef.current);
      imageWidthRafRef.current = null;
    }
    setImageWidthDraft(null);
    if (editor.getAttributes('image').width === pct) return;
    editor.chain().updateAttributes('image', { width: pct }).run();
  };
  // Preview / commit a fixed height (40-1200 px) the same way as width.
  const paintImageHeight = (raw: string) => {
    const el = selectedImageEl();
    if (!el) return;
    const img = (el.tagName === 'IMG' ? el : el.querySelector('img')) as HTMLImageElement | null;
    if (!img) return;
    const trimmed = raw.trim();
    const px = Number(trimmed);
    if (trimmed === '') {
      img.style.removeProperty('height');
      img.style.removeProperty('object-fit');
    } else if (Number.isInteger(px) && px >= 40 && px <= 1200) {
      img.style.height = `${px}px`;
      img.style.objectFit = 'cover';
    }
  };
  const previewImageHeight = (raw: string) => {
    pendingPreviewHeightRef.current = raw;
    if (imageHeightRafRef.current != null) return;
    imageHeightRafRef.current = requestAnimationFrame(() => {
      imageHeightRafRef.current = null;
      const next = pendingPreviewHeightRef.current;
      if (next == null) return;
      paintImageHeight(next);
    });
  };
  const commitImageHeight = (rawParam?: string, fromBlur = false) => {
    if (imageHeightTimerRef.current != null) {
      window.clearTimeout(imageHeightTimerRef.current);
      imageHeightTimerRef.current = null;
    }
    const raw = rawParam !== undefined ? rawParam : imageHeightDraftRef.current;
    if (raw == null) return;
    const trimmed = raw.trim();
    let nextHeight: number | null = null;
    if (trimmed !== '') {
      const n = Number(trimmed);
      if (!Number.isInteger(n) || n < 40 || n > 1200) {
        if (fromBlur) {
          imageHeightDraftRef.current = null;
          setImageHeightDraft(null);
        }
        return;
      }
      nextHeight = n;
    }
    pendingPreviewHeightRef.current = null;
    if (imageHeightRafRef.current != null) {
      cancelAnimationFrame(imageHeightRafRef.current);
      imageHeightRafRef.current = null;
    }
    imageHeightDraftRef.current = null;
    setImageHeightDraft(null);
    const current = typeof editor.getAttributes('image').height === 'number' ? editor.getAttributes('image').height : null;
    if (current === nextHeight) return;
    editor.chain().updateAttributes('image', { height: nextHeight }).run();
  };
  flushImageDraftRef.current = () => { commitImageWidth(); commitImageHeight(); };
  // Select every cell in the current row or column so TableKit's mergeCells
  // can merge it into one cell (rowspan/colspan is computed by the command).
  // Merge the current cell with the cell directly to its right / below it.
  const mergeNeighbor = (dir: 'right' | 'down') => {
    if (!editor.isActive('table')) return;
    const { state, view } = editor;
    const $cell = selectionCell(state);
    const table = $cell.node(-1);
    const tableStart = $cell.start(-1);
    const map = TableMap.get(table);
    const cell = map.findCell($cell.pos - tableStart);
    if (dir === 'right' && cell.right >= map.width) return;
    if (dir === 'down' && cell.bottom >= map.height) return;
    const rect = dir === 'right'
      ? { left: cell.left, top: cell.top, right: Math.min(map.width, cell.right + 1), bottom: cell.bottom }
      : { left: cell.left, top: cell.top, right: cell.right, bottom: Math.min(map.height, cell.bottom + 1) };
    const cells = map.cellsInRect(rect);
    if (cells.length < 2) return;
    const sel = CellSelection.create(state.doc, tableStart + cells[0], tableStart + cells[cells.length - 1]);
    view.dispatch(state.tr.setSelection(sel));
    editor.chain().focus().mergeCells().run();
  };

  return (
    <>
      <div className="word-ribbon" role="toolbar" aria-label="Editor toolbar">
        <div className="word-rb-group" role="group" aria-label="History">
          {btn(<EditorIcon name="undo" />, () => editor.chain().focus().undo().run(), null, 'Undo (Ctrl+Z)', !editor.can().undo())}
          {btn(<EditorIcon name="redo" />, () => editor.chain().focus().redo().run(), null, 'Redo (Ctrl+Y)', !editor.can().redo())}
        </div>
        <div className="word-rb-group" role="group" aria-label="Text style">
        <select
          aria-label="Paragraph style"
          title="Paragraph style"
          value={block}
          onChange={(e) => {
            const v = e.target.value;
            if (v === '0') editor.chain().focus().setParagraph().run();
            else editor.chain().focus().setHeading({ level: Number(v) as 1 | 2 | 3 }).run();
          }}
          className="word-tb-select"
        >
          <option value="0">Paragraph</option>
          <option value="1">Heading 1</option>
          <option value="2">Heading 2</option>
          <option value="3">Heading 3</option>
        </select>
        <select
          aria-label="Font size"
          title="Font size"
          value={fontSize}
          onChange={(e) => {
            const size = e.target.value;
            if (size) editor.chain().focus().setMark('fontSize', { size }).run();
            else editor.chain().focus().unsetMark('fontSize').run();
          }}
          className="word-tb-select"
        >
          <option value="">Size</option>
          {FONT_SIZE_OPTIONS.map((size) => (
            <option key={size} value={size}>{parseInt(size, 10)}</option>
          ))}
        </select>
        {btn('B', () => editor.chain().focus().toggleBold().run(), editor.isActive('bold'), 'Bold (Ctrl+B)')}
        {btn('I', () => editor.chain().focus().toggleItalic().run(), editor.isActive('italic'), 'Italic (Ctrl+I)')}
        {btn('U', () => editor.chain().focus().toggleUnderline().run(), editor.isActive('underline'), 'Underline (Ctrl+U)')}
        {btn(<span className="word-strike-t">S</span>, () => editor.chain().focus().toggleStrike().run(), editor.isActive('strike'), 'Strike')}
        <div className="word-pop-wrap" data-pop>
          <button
            type="button"
            title="Text color"
            aria-label="Text color"
            aria-expanded={pop === 'text'}
            aria-pressed={pop === 'text'}
            onClick={() => setPop(pop === 'text' ? null : 'text')}
            className={`word-tb word-color-btn${pop === 'text' ? ' is-active' : ''}`}
          >
            A
            <span className="word-color-bar" style={{ background: textColor || 'currentColor' }} />
          </button>
          {pop === 'text' && (
            <div className="word-pop">
              <div className="word-swatches">
                {TEXT_COLOR_PALETTE.map((c) => (
                  <button
                    key={c}
                    type="button"
                    title={c}
                    aria-label={`Text color ${c}`}
                    onClick={() => { editor.chain().focus().setMark('textColor', { color: c }).run(); setPop(null); }}
                    className={`word-swatch${textColor === c ? ' is-active' : ''}`}
                    style={{ background: c }}
                  />
                ))}
              </div>
              <button
                type="button"
                onClick={() => { editor.chain().focus().unsetMark('textColor').run(); setPop(null); }}
                className="word-pop-clear"
              >
                Remove color
              </button>
            </div>
          )}
        </div>
        <div className="word-pop-wrap" data-pop>
          <button
            type="button"
            title="Highlight color"
            aria-label="Highlight color"
            aria-expanded={pop === 'bg'}
            aria-pressed={pop === 'bg'}
            onClick={() => setPop(pop === 'bg' ? null : 'bg')}
            className={`word-tb word-color-btn${pop === 'bg' ? ' is-active' : ''}`}
          >
            <span className="word-highlight-chip" style={{ background: highlight || '#fef08a' }}>ab</span>
          </button>
          {pop === 'bg' && (
            <div className="word-pop">
              <div className="word-swatches word-swatches-4">
                {HIGHLIGHT_COLOR_PALETTE.map((c) => (
                  <button
                    key={c}
                    type="button"
                    title={c}
                    aria-label={`Highlight color ${c}`}
                    onClick={() => { editor.chain().focus().setMark('highlight', { color: c }).run(); setPop(null); }}
                    className={`word-swatch word-swatch-lg${highlight === c ? ' is-active' : ''}`}
                    style={{ background: c }}
                  />
                ))}
              </div>
              <button
                type="button"
                onClick={() => { editor.chain().focus().unsetMark('highlight').run(); setPop(null); }}
                className="word-pop-clear"
              >
                Remove highlight
              </button>
            </div>
          )}
        </div>
        {btn(<EditorIcon name="clearFormat" />, clearFormatting, null, 'Clear formatting')}
        </div>
        <div className="word-rb-group" role="group" aria-label="Lists and alignment">
        {btn(<EditorIcon name="bulletList" />, () => editor.chain().focus().toggleBulletList().run(), editor.isActive('bulletList'), 'Bullet list')}
        {btn(<EditorIcon name="orderedList" />, () => editor.chain().focus().toggleOrderedList().run(), editor.isActive('orderedList'), 'Ordered list')}
        {btn(<EditorIcon name="quote" />, () => editor.chain().focus().toggleBlockquote().run(), editor.isActive('blockquote'), 'Quote')}
        <span className="word-rb-sep" />
        {btn(<AlignIcon kind="left" />, () => setAlign('left'), editor.isActive({ textAlign: 'left' }), 'Align left')}
        {btn(<AlignIcon kind="center" />, () => setAlign('center'), editor.isActive({ textAlign: 'center' }), 'Align center')}
        {btn(<AlignIcon kind="right" />, () => setAlign('right'), editor.isActive({ textAlign: 'right' }), 'Align right')}
        {btn(<AlignIcon kind="justify" />, () => setAlign('justify'), editor.isActive({ textAlign: 'justify' }), 'Justify')}
        </div>
        <div className="word-rb-group" role="group" aria-label="Insert">
          <div className="word-rb-insert-wide">
            {btn(<><EditorIcon name="link" /> Link</>, insertLinkAction, editor.isActive('link'), 'Link add/edit/remove (Ctrl+K)')}
            {btn(<><EditorIcon name="table" /> Table</>, insertTableAction, null, 'Insert table')}
            {onImageFile && (
              <label
                className={`word-tb word-upload-btn${imageDisabled ? ' is-disabled' : ''}`}
                title={imageDisabled ? 'Screenshot limit reached (20/20) — remove an unused screenshot first' : 'Insert image (paste from clipboard also works)'}
                aria-label="Insert image"
                aria-disabled={imageDisabled}
              >
                <EditorIcon name="image" /> Image
                <input
                  ref={imageInputRef}
                  type="file"
                  accept="image/*"
                  className="hidden"
                  disabled={imageDisabled}
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (f) void insertImage(f);
                    e.target.value = '';
                  }}
                />
              </label>
            )}
          </div>
          <div className="word-pop-wrap word-rb-insert-compact" data-insert-menu>
            <button
              type="button"
              className={`word-tb${insertMenuOpen ? ' is-active' : ''}`}
              title="Insert"
              aria-label="Insert"
              aria-haspopup="menu"
              aria-expanded={insertMenuOpen}
              onClick={() => setInsertMenuOpen((v) => !v)}
            >
              <EditorIcon name="plus" /> Insert <EditorIcon name="chevronDown" size={12} />
            </button>
            {insertMenuOpen && (
              <div className="word-more-menu word-rb-menu" role="menu" aria-label="Insert">
                <button
                  type="button"
                  role="menuitem"
                  className="word-more-item"
                  title="Link add/edit/remove (Ctrl+K)"
                  onClick={insertLinkAction}
                >
                  <EditorIcon name="link" /> Link
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="word-more-item"
                  title="Insert table"
                  onClick={insertTableAction}
                >
                  <EditorIcon name="table" /> Table
                </button>
                {onImageFile && (
                  <button
                    type="button"
                    role="menuitem"
                    className="word-more-item"
                    disabled={imageDisabled}
                    title={imageDisabled ? 'Screenshot limit reached (20/20) — remove an unused screenshot first' : 'Insert image (paste from clipboard also works)'}
                    onClick={insertImageAction}
                  >
                    <EditorIcon name="image" /> Image
                  </button>
                )}
              </div>
            )}
          </div>
        </div>
        <div className="word-pop-wrap word-rb-group word-help-wrap" role="group" aria-label="Help" data-help>
          <button
            type="button"
            title="Help and shortcuts"
            aria-label="Help and shortcuts"
            aria-expanded={helpOpen}
            aria-pressed={helpOpen}
            onClick={() => setHelpOpen((v) => !v)}
            className={`word-tb${helpOpen ? ' is-active' : ''}`}
          >
            <EditorIcon name="help" />
          </button>
          {helpOpen && (
            <div className="word-pop word-help-card">
              <div className="word-help-title">Useful shortcuts</div>
              <dl className="word-help-list">
                <dt>Ctrl + Z</dt><dd>Undo</dd>
                <dt>Ctrl + Y</dt><dd>Redo</dd>
                <dt>Ctrl + B / I / U</dt><dd>Bold / Italic / Underline</dd>
                <dt>Ctrl + K</dt><dd>Add/edit link</dd>
                <dt>Ctrl + S</dt><dd>Save</dd>
                <dt>Tab</dt><dd>Move to next cell</dd>
                <dt>Shift + Click</dt><dd>Select multiple cells</dd>
                <dt>Paste</dt><dd>Insert image from clipboard</dd>
                <dt>Drag</dt><dd>Resize column width</dd>
                <dt>Esc</dt><dd>Close panel/dialog</dd>
              </dl>
            </div>
          )}
        </div>
      </div>

      <div className="word-canvas">
        <div className="word-paper">
          <h2 className="text-xl font-bold tracking-tight text-gray-900">{titleMm || titleEn || 'Untitled'}</h2>
          {titleEn && titleMm && titleMm !== titleEn ? <div className="mt-0.5 text-sm text-gray-500 word-doc-sub">{titleEn}</div> : null}
          {/* Same typography classes ManualBody uses, so Editor, Preview and Live match. */}
          <EditorContent
            ref={(el) => { if (!el) return; for (const img of el.querySelectorAll("img")) { const src = img.getAttribute("src") ?? ""; if (src.startsWith("/api/attachments/") && !src.includes("?ticket=")) { img.dataset.srcPath = src; img.removeAttribute("src"); } } }}
            editor={editor}
            className="rich-content manual-editor-content mt-4 text-[15px] leading-7 text-gray-800 [&_img]:my-3 [&_figure_img]:my-0 [&_img]:max-w-full [&_img]:rounded-lg [&_img]:ring-1 [&_img]:ring-gray-200 [overflow-wrap:anywhere]"
            style={{ minHeight }}
            onCompositionStart={onCompositionStart}
            onCompositionEnd={onCompositionEnd}
          />
        </div>
      </div>

      {inTable && tableOpen && (
        <div
          className="word-float word-table-panel"
          role="dialog"
          aria-label="Table controls"
          style={{ left: panelPos.left, top: panelPos.top }}
        >
          <div className="word-float-head">
            <span className="word-float-title"><EditorIcon name="table" /> Table</span>
            <button type="button" aria-label="Close panel" title="Close" onClick={() => setTableClosedAt(selFrom)}>×</button>
          </div>
          <div className="word-float-label">Merge / split cells</div>
          <div className="word-float-grid">
            <button type="button" onClick={() => mergeNeighbor('right')} title="Merge with cell on the right">Merge right</button>
            <button type="button" onClick={() => mergeNeighbor('down')} title="Merge with cell below">Merge below</button>
            <button type="button" onClick={() => editor.chain().focus().mergeCells().run()} title="Merge selected cells">Merge selected</button>
            <button type="button" onClick={() => editor.chain().focus().splitCell().run()} title="Split merged cell">Split</button>
          </div>
          <div className="word-float-label">Rows / columns</div>
          <div className="word-float-grid">
            <button type="button" onClick={() => editor.chain().focus().addRowAfter().run()} title="Add row below">+ Row</button>
            <button type="button" onClick={() => editor.chain().focus().addColumnAfter().run()} title="Add column right">+ Column</button>
            <button type="button" onClick={() => editor.chain().focus().deleteRow().run()} title="Delete current row">- Row</button>
            <button type="button" onClick={() => editor.chain().focus().deleteColumn().run()} title="Delete current column">- Column</button>
          </div>
          <label className="word-float-field">
            <span>Row height (px)</span>
            <div className="word-range-row">
              <button type="button" onClick={() => { const v = Math.max(10, (rowHeight ?? 30) - 5); editor.chain().focus().updateAttributes('tableRow', { height: v }).run(); setRowHeightDraft(String(v)); rowHeightDraftRef.current = String(v); }}>−</button>
              <input
                type="number"
                min={10}
                max={600}
                step={5}
                value={rowHeightDraft}
                placeholder="Auto"
                aria-label="Row height (px)"
                onChange={(e) => { setRowHeightDraft(e.target.value); rowHeightDraftRef.current = e.target.value; const v = Number(e.target.value); if (e.target.value !== '' && Number.isFinite(v) && v >= 10 && v <= 600) { editor.chain().updateAttributes('tableRow', { height: Math.round(v) }).run(); } else if (e.target.value === '') { editor.chain().updateAttributes('tableRow', { height: null }).run(); } }}
                onBlur={() => {
                  const raw = (rowHeightDraftRef.current || '').trim();
                  if (raw === '') { editor.chain().updateAttributes('tableRow', { height: null }).run(); setRowHeightDraft(''); rowHeightDraftRef.current = ''; return; }
                  const v = Number(raw);
                  const clamped = Number.isFinite(v) ? Math.min(600, Math.max(10, Math.round(v))) : null;
                  editor.chain().updateAttributes('tableRow', { height: clamped }).run();
                  setRowHeightDraft(clamped != null ? String(clamped) : '');
                  rowHeightDraftRef.current = clamped != null ? String(clamped) : '';
                }}
                onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); const raw = (rowHeightDraftRef.current || '').trim(); if (raw === '') { editor.chain().updateAttributes('tableRow', { height: null }).run(); setRowHeightDraft(''); rowHeightDraftRef.current = ''; } else { const v = Number(raw); const clamped = Number.isFinite(v) ? Math.min(600, Math.max(10, Math.round(v))) : null; editor.chain().updateAttributes('tableRow', { height: clamped }).run(); setRowHeightDraft(clamped != null ? String(clamped) : ''); rowHeightDraftRef.current = clamped != null ? String(clamped) : ''; } } }}
              />
              <button type="button" onClick={() => { const v = Math.min(600, (rowHeight ?? 30) + 5); editor.chain().focus().updateAttributes('tableRow', { height: v }).run(); setRowHeightDraft(String(v)); rowHeightDraftRef.current = String(v); }}>+</button>
              <button type="button" onClick={() => { editor.chain().focus().updateAttributes('tableRow', { height: null }).run(); setRowHeightDraft(''); rowHeightDraftRef.current = ''; }}>Auto</button>
            </div>
          </label>
          <button
            type="button"
            className="word-float-danger"
            onClick={() => editor.chain().focus().deleteTable().run()}
            title="Delete entire table"
          >
            Delete table
          </button>
          <p className="word-float-tip">Shift+Click or drag to select multiple cells. Drag the column edge to resize width.</p>
        </div>
      )}

      {showImagePanel && (
        <div
          ref={imagePanelRef}
          className="word-float word-photo"
          role="dialog"
          aria-label="Image controls"
          style={{ left: panelPos.left, top: panelPos.top }}
        >
          <div className="word-float-head">
            <span className="word-float-title"><EditorIcon name="image" /> Edit image</span>
            <button
              type="button"
              aria-label="Close panel"
              title="Close"
              onClick={() => {
                commitImageWidth();
                commitImageHeight();
                setImagePanelOpen(false);
                editor.chain().focus().setTextSelection(editor.state.selection.to).run();
              }}
            >
              ×
            </button>
          </div>
          <label className="word-float-field">
            <span>Width</span>
            <div className="word-range-row">
              <input
                type="range"
                min={10}
                max={100}
                step={1}
                value={imageWidthDraft ?? imgWidth ?? 100}
                aria-label="Image width slider"
                title="Image width (%): 10-100, step 1"
                onChange={(e) => {
                  const pct = Number(e.target.value);
                  setImageWidthDraft(pct);
                  imageWidthDraftRef.current = pct;
                  previewImageWidth(pct);
                  if (imageWidthTimerRef.current != null) window.clearTimeout(imageWidthTimerRef.current);
                  imageWidthTimerRef.current = window.setTimeout(() => {
                    imageWidthTimerRef.current = null;
                    commitImageWidth(pct);
                  }, 150);
                }}
                onPointerUp={(e) => commitImageWidth(Number((e.target as HTMLInputElement).value))}
                onKeyUp={(e) => commitImageWidth(Number((e.target as HTMLInputElement).value))}
                onBlur={() => commitImageWidth()}
              />
              <b>{(imageWidthDraft ?? imgWidth) !== null ? `${imageWidthDraft ?? imgWidth}%` : 'Auto'}</b>
            </div>
          </label>
          <label className="word-float-field">
            <span>Height (px)</span>
            <div className="word-range-row">
              <input
                type="number"
                min={40}
                max={1200}
                step={1}
                value={imageHeightDraft ?? (imgHeight != null ? String(imgHeight) : '')}
                placeholder="Auto"
                aria-label="Image height (px)"
                title="Image height in pixels: 40-1200 (empty = Auto)"
                onChange={(e) => {
                  const raw = e.target.value;
                  setImageHeightDraft(raw);
                  imageHeightDraftRef.current = raw;
                  previewImageHeight(raw);
                  if (imageHeightTimerRef.current != null) window.clearTimeout(imageHeightTimerRef.current);
                  imageHeightTimerRef.current = window.setTimeout(() => {
                    imageHeightTimerRef.current = null;
                    commitImageHeight(raw);
                  }, 150);
                }}
                onBlur={() => commitImageHeight(undefined, true)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    commitImageHeight(undefined, true);
                  }
                }}
              />
              <button
                type="button"
                onClick={() => {
                  setImageHeightDraft('');
                  imageHeightDraftRef.current = '';
                  previewImageHeight('');
                  commitImageHeight('');
                }}
                title="Original height (Auto)"
              >
                Auto
              </button>
            </div>
          </label>
          <div className="word-float-field">
            <span>Text wrap</span>
            <div className="word-wrap-grid" role="group" aria-label="Image placement">
              {WRAP_OPTIONS.map(([key, icon, title]) => (
                <button
                  key={key}
                  type="button"
                  title={title}
                  aria-label={title}
                  aria-pressed={imgWrap === key}
                  onClick={() => setImg({ wrap: key })}
                  className={imgWrap === key ? 'is-active' : ''}
                >
                  <EditorIcon name={icon} />
                </button>
              ))}
            </div>
          </div>
          <label className="word-float-field">
            <span>Alt text</span>
            <input
              type="text"
              key={`${imgAttrs.attachmentId || 'image'}-alt`}
              defaultValue={imgAlt}
              placeholder="Describe the image for screen readers..."
              aria-label="Image alt text"
              maxLength={200}
              onChange={(e) => { editor.chain().updateAttributes('image', { alt: e.target.value.slice(0, 200) }).run(); }}
            />
          </label>
          <label className="word-float-field">
            <span>Caption (below)</span>
            <input
              type="text"
              key={`${imgAttrs.attachmentId || 'image'}-caption`}
              defaultValue={imgCaption}
              placeholder="Write caption below image..."
              aria-label="Image caption"
              maxLength={300}
              onChange={(e) => { editor.chain().updateAttributes('image', { caption: e.target.value.slice(0, 300) }).run(); } }
            />
          </label>
          <label className="word-float-field">
            <span>Text above image</span>
            <input
              type="text"
              key={`${imgAttrs.attachmentId || 'image'}-top`}
              defaultValue={imgCaptionTop}
              placeholder="Write text above image..."
              aria-label="Text above image"
              maxLength={300}
              onChange={(e) => { editor.chain().updateAttributes('image', { captionTop: e.target.value.slice(0, 300) }).run(); } }
            />
          </label>
          <div className="word-float-actions">
            <button type="button" onClick={() => setImg({ width: null, height: null, wrap: 'center' })} title="Reset to original size">Reset</button>
            <button type="button" onClick={() => setImg({ wrap: 'center' })} title="Center image">Center</button>
            <button type="button" className="danger" onClick={() => editor.chain().focus().deleteSelection().run()} title="Delete image">Delete</button>
          </div>
        </div>
      )}

      {linkOpen && (
        <div
          className="fixed inset-0 z-[100] flex items-center justify-center bg-black/40 p-4"
          role="dialog"
          aria-modal="true"
          aria-label="Add link"
          onMouseDown={(e) => { if (e.target === e.currentTarget) { setLinkOpen(false); setLinkError(''); } }}
        >
          <div className="w-full max-w-sm rounded-xl bg-white p-4 shadow-xl" onMouseDown={(e) => e.stopPropagation()}>
            <h3 className="mb-2 text-sm font-semibold text-gray-900">Add link</h3>
            <input
              type="url"
              autoFocus
              value={linkUrl}
              placeholder="https://"
              aria-label="Link URL"
              onChange={(e) => { setLinkUrl(e.target.value); setLinkError(''); }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') { e.preventDefault(); applyLink(); }
                else if (e.key === 'Escape') { e.preventDefault(); setLinkOpen(false); setLinkError(''); }
              }}
              className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm focus:border-blue-500 focus:outline-none"
            />
            {linkError && <p className="mt-1 text-xs text-red-600" role="alert">{linkError}</p>}
            <div className="mt-3 flex flex-wrap items-center justify-end gap-2">
              {linkExisting && (
                <button type="button" onClick={removeLink} className="rounded px-2.5 py-1.5 text-xs font-medium text-red-600 hover:bg-red-50">
                  Remove link
                </button>
              )}
              <button type="button" onClick={() => { setLinkOpen(false); setLinkError(''); }} className="rounded border border-gray-300 px-2.5 py-1.5 text-xs font-medium text-gray-700 hover:bg-gray-50">
                Cancel
              </button>
              <button type="button" onClick={applyLink} className="rounded bg-blue-600 px-2.5 py-1.5 text-xs font-medium text-white hover:bg-blue-700">
                Add
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}

function AlignIcon({ kind }: { kind: 'left' | 'center' | 'right' | 'justify' }) {
  const lines = kind === 'left' ? [16, 11, 16, 11]
    : kind === 'center' ? [16, 11, 16, 11]
      : kind === 'right' ? [16, 11, 16, 11]
        : [16, 16, 16, 16];
  return (
    <svg width="16" height="14" viewBox="0 0 16 14" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
      {lines.map((w, i) => {
        const x1 = kind === 'left' || kind === 'justify' ? 1
          : kind === 'center' ? (16 - w) / 2 : 16 - w - 1;
        return <line key={i} x1={x1} y1={2 + i * 3.4} x2={x1 + w} y2={2 + i * 3.4} />;
      })}
    </svg>
  );
}
