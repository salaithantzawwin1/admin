import { useCallback, useEffect, useRef } from 'react';
import { useEditor, EditorContent } from '@tiptap/react';
import { createExtensions } from '../manual/tiptap-extensions';
import { mintPreviewUrl } from '../util/previewTicket';

interface Props {
  value: any;
  onChange: (json: any, html: string) => void;
  minHeight?: number;
  onImageFile?: (file: File) => Promise<string>;
  onCompositionStart?: () => void;
  onCompositionEnd?: () => void;
}

const WIDTH_OPTIONS = Array.from({ length: 19 }, (_, i) => 10 + i * 5);

export function TiptapEditor({ value, onChange, minHeight = 280, onImageFile, onCompositionStart, onCompositionEnd }: Props) {
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  const editor = useEditor({
    extensions: createExtensions(),
    content: value || { type: 'doc', content: [{ type: 'paragraph' }] },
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
    const path = await onImageFile(file);
    const m = path.match(/\/api\/attachments\/([0-9a-fA-F-]{36})\/download/);
    if (m) {
      editor.chain().focus().setImage({ attachmentId: m[1], alt: file.name } as any).run();
    }
  }, [editor, onImageFile]);

  // Swap stored attachment paths for ticketed preview URLs so images render
  // during editing (an <img> cannot send the session header).
  useEffect(() => {
    if (!editor) return;
    let cancelled = false;
    const swap = async () => {
      const imgs = Array.from(editor.view.dom.querySelectorAll('img'));
      await Promise.all(imgs.map(async (img) => {
        const src = img.getAttribute('src') || '';
        if (/^\/api\/attachments\/.+\/download$/.test(src)) {
          try {
            const t = await mintPreviewUrl(src);
            if (!cancelled) img.setAttribute('src', t);
          } catch { /* ignore */ }
        }
      }));
    };
    void swap();
    const onUpdate = () => { void swap(); };
    editor.on('update', onUpdate);
    return () => { cancelled = true; editor.off('update', onUpdate); };
  }, [editor]);

  if (!editor) return <div className="text-sm text-gray-400">Loading editor…</div>;

  const btn = (label: string, onClick: () => void, active = false, title?: string) => (
    <button
      type="button"
      title={title || label}
      onClick={onClick}
      className={`rounded px-2 py-1 text-xs font-medium ${active ? 'bg-blue-100 text-blue-700' : 'text-gray-700 hover:bg-gray-100'}`}
    >
      {label}
    </button>
  );

  const inTable = editor.isActive('table');
  const imgSelected = editor.isActive('image');
  const imgAttrs = imgSelected ? editor.getAttributes('image') : {};
  const imgWidth = typeof imgAttrs.width === 'number' ? imgAttrs.width : null;
  const imgWrap = imgAttrs.wrap === 'left' || imgAttrs.wrap === 'right' || imgAttrs.wrap === 'center' ? imgAttrs.wrap : 'center';
  const setImg = (patch: Record<string, any>) => {
    editor.chain().focus().updateAttributes('image', patch).run();
  };

  return (
    <div className="rounded-lg border border-gray-300">
      <div className="flex flex-wrap items-center gap-1 border-b border-gray-200 bg-gray-50 px-2 py-1.5">
        {btn('B', () => editor.chain().focus().toggleBold().run(), editor.isActive('bold'), 'Bold')}
        {btn('I', () => editor.chain().focus().toggleItalic().run(), editor.isActive('italic'), 'Italic')}
        {btn('U', () => editor.chain().focus().toggleUnderline().run(), editor.isActive('underline'), 'Underline')}
        {btn('S', () => editor.chain().focus().toggleStrike().run(), editor.isActive('strike'), 'Strike')}
        <span className="mx-1 text-gray-300">|</span>
        {btn('H1', () => editor.chain().focus().toggleHeading({ level: 1 }).run(), editor.isActive('heading', { level: 1 }))}
        {btn('H2', () => editor.chain().focus().toggleHeading({ level: 2 }).run(), editor.isActive('heading', { level: 2 }))}
        {btn('H3', () => editor.chain().focus().toggleHeading({ level: 3 }).run(), editor.isActive('heading', { level: 3 }))}
        <span className="mx-1 text-gray-300">|</span>
        {btn('•', () => editor.chain().focus().toggleBulletList().run(), editor.isActive('bulletList'), 'Bullet list')}
        {btn('1.', () => editor.chain().focus().toggleOrderedList().run(), editor.isActive('orderedList'), 'Ordered list')}
        {btn('❝', () => editor.chain().focus().toggleBlockquote().run(), editor.isActive('blockquote'), 'Quote')}
        <span className="mx-1 text-gray-300">|</span>
        {btn('🔗', () => {
          const url = window.prompt('URL');
          if (url) editor.chain().focus().setLink({ href: url }).run();
        }, editor.isActive('link'), 'Link')}
        {btn('⊞', () => editor.chain().focus().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run(), false, 'Table')}
        {onImageFile && (
          <label className="cursor-pointer rounded px-2 py-1 text-xs font-medium text-gray-700 hover:bg-gray-100">
            🖼
            <input
              type="file"
              accept="image/*"
              className="hidden"
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) void insertImage(f);
                e.target.value = '';
              }}
            />
          </label>
        )}
      </div>

      {inTable && (
        <div className="flex flex-wrap items-center gap-1 border-b border-amber-100 bg-amber-50 px-2 py-1.5" aria-label="Table controls">
          <span className="mr-1 text-[11px] font-semibold text-amber-900">Table</span>
          {btn('+ Row ↑', () => editor.chain().focus().addRowBefore().run(), false, 'Add row above')}
          {btn('+ Row ↓', () => editor.chain().focus().addRowAfter().run(), false, 'Add row below')}
          {btn('+ Col ←', () => editor.chain().focus().addColumnBefore().run(), false, 'Add column left')}
          {btn('+ Col →', () => editor.chain().focus().addColumnAfter().run(), false, 'Add column right')}
          {btn('− Row', () => editor.chain().focus().deleteRow().run(), false, 'Delete row')}
          {btn('− Col', () => editor.chain().focus().deleteColumn().run(), false, 'Delete column')}
          {btn('Merge', () => editor.chain().focus().mergeCells().run(), false, 'Merge selected cells')}
          {btn('Split', () => editor.chain().focus().splitCell().run(), false, 'Split cell')}
          {btn('Delete table', () => editor.chain().focus().deleteTable().run(), false, 'Delete table')}
        </div>
      )}

      {imgSelected && (
        <div className="border-b border-blue-100 bg-blue-50 px-2 py-2 text-xs text-gray-700" aria-label="Image controls">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
            <span className="font-semibold text-blue-800">🖼 ပုံ</span>
            <label className="flex items-center gap-1.5">
              <span className="text-gray-600">Size</span>
              <select
                value={imgWidth ?? ''}
                aria-label="Image width"
                className="rounded border border-gray-300 bg-white px-2 py-1 text-xs"
                onChange={(e) => {
                  const v = e.target.value ? Number(e.target.value) : null;
                  setImg({ width: v });
                }}
              >
                <option value="">Auto</option>
                {WIDTH_OPTIONS.map((w) => (
                  <option key={w} value={w}>{w}%</option>
                ))}
              </select>
            </label>
            <div className="inline-flex overflow-hidden rounded border border-blue-200 bg-white" role="group" aria-label="Image placement">
              {([['left', '⬅ ဘယ်'], ['center', '⬌ အလယ်'], ['right', 'ညာ ➡']] as const).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  onClick={() => setImg({ wrap: key })}
                  className={`px-2 py-1 text-xs ${imgWrap === key ? 'bg-blue-600 text-white' : 'text-gray-700 hover:bg-blue-50'}`}
                >
                  {label}
                </button>
              ))}
            </div>
            <input
              type="text"
              key={imgAttrs.attachmentId || 'caption'}
              defaultValue={typeof imgAttrs.caption === 'string' ? imgAttrs.caption : ''}
              placeholder="Caption (ပုံအောက် စာ)"
              aria-label="Image caption"
              maxLength={300}
              className="min-w-[160px] flex-1 rounded border border-gray-300 bg-white px-2 py-1 text-xs"
              onChange={(e) => editor.commands.updateAttributes('image', { caption: e.target.value.slice(0, 300) })}
              onMouseDown={(e) => e.stopPropagation()}
            />
          </div>
        </div>
      )}

      <EditorContent
        editor={editor}
        className="rich-content manual-editor-content prose max-w-none px-3 py-2"
        style={{ minHeight }}
        onCompositionStart={onCompositionStart}
        onCompositionEnd={onCompositionEnd}
      />
    </div>
  );
}
