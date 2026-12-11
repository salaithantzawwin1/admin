import { useEffect, useRef, useState, type ReactNode } from 'react';

/**
 * Minimal rich-text composer for announcements (Plan §18).
 *
 * Uses document.execCommand on a contentEditable div — no external editor
 * dependency — producing the small sanitized HTML subset the backend accepts:
 * bold, italic, underline, strike, H2/H3, lists, alignment, undo/redo.
 * Everything is sanitized again server-side before storage.
 */

const BTN = 'px-2 py-1 rounded text-sm text-gray-700 hover:bg-gray-100 active:bg-gray-200 min-w-[28px]';

function ToolBtn({ label, title, onClick }: { label: ReactNode; title: string; onClick: () => void }) {
  return (
    <button
      type="button"
      title={title}
      className={BTN}
      onMouseDown={(e) => e.preventDefault()} // keep the editor selection
      onClick={onClick}
    >
      {label}
    </button>
  );
}

export function RichTextEditor({
  value,
  onChange,
  minHeight = 140,
  apiRef,
  onImageSrc,
}: {
  value: string;
  onChange: (html: string) => void;
  minHeight?: number;
  /** optional imperative handle — the manual editor inserts uploaded screenshots at the caret */
  apiRef?: { current: { insertHtml: (html: string) => void } | null };
  /**
   * Resolve a stored attachment path to a displayable URL (media ticket) so
   * screenshots preview inside the editor. When omitted, images stay broken
   * placeholders — announcements never insert images, so they never pass it.
   */
  onImageSrc?: (path: string) => Promise<string>;
}): ReactNode {
  const ref = useRef<HTMLDivElement>(null);
  const synced = useRef(false);
  const [selectedImg, setSelectedImg] = useState<HTMLImageElement | null>(null);

  // Push DOM → state without re-rendering the content under the caret
  const emit = () => {
    if (!ref.current) return;
    onChange(ref.current.innerHTML);
  };

  // Attachments sit behind the session header an <img> cannot send, so swap
  // every stored path for a ticketed URL — otherwise the editor shows broken
  // placeholders and the user cannot tell where a screenshot landed. On save
  // the caller strips ticketed URLs back to paths (ManualEditor does).
  useEffect(() => {
    const root = ref.current;
    if (!root || !onImageSrc) return;
    let alive = true;
    const imgs = [...root.querySelectorAll('img')].filter((img) =>
      (img.getAttribute('src') ?? '').startsWith('/api/attachments/'),
    );
    for (const img of imgs) {
      const path = img.getAttribute('src')!;
      img.dataset.srcPath = path;
      void onImageSrc(path).then((url) => {
        if (alive && img.isConnected) img.src = url;
      }).catch(() => undefined);
    }
    return () => {
      alive = false;
    };
    // onImageSrc identity is stable in the manual editor; mount-only is enough
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // External value → DOM once on mount (create = empty, edit = prefill).
  // The modal remounts this component each time it opens, so one fill is enough.
  useEffect(() => {
    if (ref.current && !synced.current) {
      ref.current.innerHTML = value || '';
      synced.current = true;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const cmd = (command: string, arg?: string) => {
    ref.current?.focus();
    document.execCommand(command, false, arg);
    emit();
  };

  // ---- image block: select, caption / wrap / delete -----------------------
  const findFigure = (img: HTMLElement): HTMLElement =>
    (img.closest('figure') as HTMLElement | null) ?? img;

  const selectImage = (img: HTMLImageElement | null) => {
    if (selectedImg && selectedImg.isConnected) {
      selectedImg.style.outline = '';
    }
    setSelectedImg(img);
    if (img) img.style.outline = '2px solid #2563eb';
  };

  const wrapFigure = (img: HTMLImageElement) => {
    const block = findFigure(img);
    if (block.tagName === 'FIGURE') return block;
    const fig = document.createElement('figure');
    const cap = document.createElement('figcaption');
    cap.textContent = img.getAttribute('alt') || '';
    block.replaceWith(fig);
    fig.append(img, cap);
    return fig;
  };

  const setCaption = (text: string) => {
    if (!selectedImg) return;
    const fig = wrapFigure(selectedImg);
    const cap = fig.querySelector('figcaption') ?? document.createElement('figcaption');
    if (!cap.isConnected) fig.append(cap);
    cap.textContent = text;
    selectedImg.alt = text;
    emit();
  };

  const setFloat = (side: 'left' | 'right' | null) => {
    if (!selectedImg) return;
    const fig = wrapFigure(selectedImg);
    if (side) fig.setAttribute('style', `float: ${side}`);
    else fig.removeAttribute('style');
    emit();
  };

  const deleteImage = () => {
    if (!selectedImg) return;
    const block = findFigure(selectedImg);
    const parent = block.parentElement;
    block.remove();
    selectImage(null);
    if (parent) {
      const p = document.createElement('p');
      p.append(document.createElement('br'));
      parent.append(p);
      const sel = window.getSelection();
      sel?.removeAllRanges();
      const range = document.createRange();
      range.setStart(p, 0);
      sel?.addRange(range);
    }
    emit();
  };

  const onImgKeyDown = (e: React.KeyboardEvent) => {
    if ((e.key === 'Delete' || e.key === 'Backspace') && selectedImg) {
      e.preventDefault();
      deleteImage();
    }
  };

  // expose insertHtml so a caller can drop a screenshot at the caret
  useEffect(() => {
    if (!apiRef) return;
    apiRef.current = {
      insertHtml: (html: string) => {
        ref.current?.focus();
        document.execCommand('insertHTML', false, html);
        emit();
      },
    };
    return () => {
      apiRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [apiRef]);

  return (
    <div className="border border-gray-300 rounded-lg overflow-hidden focus-within:border-blue-400 bg-white" onKeyDown={onImgKeyDown}>
      <div className="flex items-center gap-0.5 flex-wrap px-1.5 py-1 border-b border-gray-200 bg-gray-50">
        <ToolBtn label={<b>B</b>} title="Bold" onClick={() => cmd('bold')} />
        <ToolBtn label={<i>I</i>} title="Italic" onClick={() => cmd('italic')} />
        <ToolBtn label={<u>U</u>} title="Underline" onClick={() => cmd('underline')} />
        <ToolBtn label={<s>S</s>} title="Strikethrough" onClick={() => cmd('strikeThrough')} />
        <span className="w-px h-5 bg-gray-200 mx-1" />
        <ToolBtn label="H2" title="Heading 2" onClick={() => cmd('formatBlock', '<h2>')} />
        <ToolBtn label="H3" title="Heading 3" onClick={() => cmd('formatBlock', '<h3>')} />
        <ToolBtn label="¶" title="Normal text" onClick={() => cmd('formatBlock', '<p>')} />
        <span className="w-px h-5 bg-gray-200 mx-1" />
        <ToolBtn label="•—" title="Bullet list" onClick={() => cmd('insertUnorderedList')} />
        <ToolBtn label="1—" title="Numbered list" onClick={() => cmd('insertOrderedList')} />
        <span className="w-px h-5 bg-gray-200 mx-1" />
        <ToolBtn label="⇤" title="Align left" onClick={() => cmd('justifyLeft')} />
        <ToolBtn label="⇆" title="Align center" onClick={() => cmd('justifyCenter')} />
        <ToolBtn label="⇥" title="Align right" onClick={() => cmd('justifyRight')} />
        <ToolBtn label="☰" title="Justify" onClick={() => cmd('justifyFull')} />
        <span className="w-px h-5 bg-gray-200 mx-1" />
        <ToolBtn label="↺" title="Undo" onClick={() => cmd('undo')} />
        <ToolBtn label="↻" title="Redo" onClick={() => cmd('redo')} />
      </div>
      {selectedImg ? (
        <div className="flex items-center gap-1.5 flex-wrap px-2 py-1.5 border-b border-blue-100 bg-blue-50 text-xs text-gray-700">
          <span className="font-medium text-blue-800">ပုံ</span>
          <input
            key={selectedImg.dataset.srcPath ?? selectedImg.src}
            type="text"
            defaultValue={selectedImg.closest('figure')?.querySelector('figcaption')?.textContent ?? selectedImg.alt}
            placeholder="Caption — ပုံအောက် စာထည့်ရန်"
            className="min-w-[180px] flex-1 rounded border border-gray-300 px-2 py-1 text-sm bg-white"
            onMouseDown={(e) => e.stopPropagation()}
            onChange={(e) => setCaption(e.target.value)}
          />
          <ToolBtn label="⬅ စာဘေး" title="ပုံကို ဘယ်ဘက်မှာ ထား၍ စာကို ပုံဘေးတွင် ပတ်စေရန်" onClick={() => setFloat('left')} />
          <ToolBtn label="စာဘေး ➡" title="ပုံကို ညာဘက်မှာ ထား၍ စာကို ပုံဘေးတွင် ပတ်စေရန်" onClick={() => setFloat('right')} />
          <ToolBtn label="⬌ အလယ်" title="စာကို ပုံဘေးမှ ဖယ်ပြီး ပုံကို အလယ်တွင် ပြန်ထားရန်" onClick={() => setFloat(null)} />
          <ToolBtn label="🗑" title="ပုံကို ဖျက်ရန်" onClick={deleteImage} />
        </div>
      ) : null}
      <div
        ref={ref}
        contentEditable
        suppressContentEditableWarning
        role="textbox"
        aria-multiline="true"
        className="px-3 py-2 text-sm text-gray-800 outline-none rich-content"
        style={{ minHeight }}
        onInput={emit}
        onBlur={emit}
        onClick={(e) => {
          const img = (e.target as HTMLElement).closest('img') as HTMLImageElement | null;
          selectImage(img);
        }}
      />
    </div>
  );
}
