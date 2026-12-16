import { useEffect, useRef, useState, type ReactNode } from 'react';
import { mintPreviewUrl, previewPathFor } from '../util/previewTicket';

/**
 * Minimal rich-text composer for announcements (Plan §18).
 *
 * Uses document.execCommand on a contentEditable div — no external editor
 * dependency — producing the small sanitized HTML subset the backend accepts:
 * bold, italic, underline, strike, H2/H3, lists, alignment, undo/redo.
 * Everything is sanitized again server-side before storage.
 */

/** Fixed manual font options — kept in step with the server sanitizer list. */
const MANUAL_FONTS = [
  { value: `'Noto Sans Myanmar'`, label: 'Noto Sans Myanmar' },
  { value: `'Padauk'`, label: 'Padauk' },
  { value: `'Myanmar Text'`, label: 'Myanmar Text' },
] as const;

/** Fixed font sizes — kept in step with the server sanitizer list. */
const FONT_SIZES = [
  { value: '8px', label: '8' },
  { value: '9px', label: '9' },
  { value: '10px', label: '10' },
  { value: '11px', label: '11' },
  { value: '12px', label: '12' },
  { value: '14px', label: '14' },
  { value: '16px', label: '16' },
  { value: '18px', label: '18' },
  { value: '20px', label: '20' },
  { value: '22px', label: '22' },
  { value: '24px', label: '24' },
  { value: '26px', label: '26' },
  { value: '28px', label: '28' },
  { value: '36px', label: '36' },
  { value: '48px', label: '48' },
  { value: '72px', label: '72' },
] as const;

/** Fixed font-color palette — kept in step with the server sanitizer list. */
const FONT_COLORS = [
  { value: '#000000', label: 'အနက်' },
  { value: '#374151', label: 'မီးခိုးရင့်' },
  { value: '#6b7280', label: 'မီးခိုးရောင်' },
  { value: '#b91c1c', label: 'အနီရင့်' },
  { value: '#dc2626', label: 'အနီ' },
  { value: '#ea580c', label: 'လိမ္မော်' },
  { value: '#d97706', label: 'ရွှေဝါ' },
  { value: '#15803d', label: 'အစိမ်းရင့်' },
  { value: '#16a34a', label: 'အစိမ်း' },
  { value: '#0f766e', label: 'စိမ်းပြာ' },
  { value: '#2563eb', label: 'အပြာ' },
  { value: '#1d4ed8', label: 'အပြာရင့်' },
  { value: '#7c3aed', label: 'ခရမ်း' },
  { value: '#db2777', label: 'ပန်းရောင်' },
] as const;

/** Emoji picker data: char + searchable names (English + Myanmar). Kept in-file,
 *  no network fetch — the manual must work offline on the office network. */
const EMOJIS: { ch: string; name: string; kw: string }[] = [
  { ch: '😀', name: 'Grinning face', kw: 'happy smile face အပြုံး ပျော်' },
  { ch: '😁', name: 'Beaming face', kw: 'happy grin smile အပြုံးကြီး' },
  { ch: '😂', name: 'Face with tears of joy', kw: 'laugh cry joy ရယ် ဟာသ' },
  { ch: '🤣', name: 'Rolling on floor laughing', kw: 'laugh rofl rolling ရယ်' },
  { ch: '😊', name: 'Smiling face with blush', kw: 'smile blush happy ကျေနပ်' },
  { ch: '😍', name: 'Smiling face with heart-eyes', kw: 'love heart eyes ချစ်' },
  { ch: '🥰', name: 'Smiling face with hearts', kw: 'love hearts ချစ်' },
  { ch: '😎', name: 'Smiling face with sunglasses', kw: 'cool sunglasses မိုက်တယ်' },
  { ch: '🤔', name: 'Thinking face', kw: 'think wonder စဉ်းစား' },
  { ch: '😴', name: 'Sleeping face', kw: 'sleep tired အိပ် ပင်ပန်း' },
  { ch: '😷', name: 'Face with medical mask', kw: 'sick mask ဖျား mask' },
  { ch: '🤒', name: 'Face with thermometer', kw: 'sick fever thermometer ဖျား' },
  { ch: '🙏', name: 'Folded hands', kw: 'pray thanks please ကျေးဇူး လက်' },
  { ch: '👍', name: 'Thumbs up', kw: 'like yes good ok ကြိုက် လက်မ' },
  { ch: '👎', name: 'Thumbs down', kw: 'dislike no bad မကြိုက်' },
  { ch: '👏', name: 'Clapping hands', kw: 'clap applause bravo လက်ခုပ်တီး' },
  { ch: '💪', name: 'Flexed biceps', kw: 'strong muscle power အား' },
  { ch: '👋', name: 'Waving hand', kw: 'hello wave hi လက်ပြ' },
  { ch: '✅', name: 'Check mark button', kw: 'check ok done yes အမှန် ပြီးပြီ' },
  { ch: '❌', name: 'Cross mark', kw: 'cross wrong no fail အမှား မဟုတ်' },
  { ch: '⚠️', name: 'Warning', kw: 'warning alert caution သတိ အန္တရာယ်' },
  { ch: '❗', name: 'Exclamation mark', kw: 'important attention အရေးကြီး' },
  { ch: '❓', name: 'Question mark', kw: 'question help မေးခွန်း' },
  { ch: '💡', name: 'Light bulb', kw: 'idea tip light အကြံ idea' },
  { ch: '📌', name: 'Pushpin', kw: 'pin note important မှတ်ထား' },
  { ch: '📝', name: 'Memo', kw: 'note write memo မှတ်စု' },
  { ch: '📎', name: 'Paperclip', kw: 'attach clip file ပူးတွဲ' },
  { ch: '🔗', name: 'Link', kw: 'link url chain လင့် ချိတ်ဆက်' },
  { ch: '🖼️', name: 'Framed picture', kw: 'image photo picture ပုံ' },
  { ch: '📷', name: 'Camera', kw: 'camera photo ကင်မရာ ပုံ' },
  { ch: '⭐', name: 'Star', kw: 'star favorite good ကြွား အမှတ်တံဆိပ်' },
  { ch: '🔥', name: 'Fire', kw: 'fire hot important အရေးကြီး' },
  { ch: '🎉', name: 'Party popper', kw: 'party celebrate tada အောင်ပွဲ ပွဲ' },
  { ch: '🎂', name: 'Birthday cake', kw: 'birthday cake မွေးနေ့' },
  { ch: '🎁', name: 'Wrapped gift', kw: 'gift present လက်ဆောင်' },
  { ch: '⚙️', name: 'Gear', kw: 'settings gear setup စက်ချက် setting' },
  { ch: '🔔', name: 'Bell', kw: 'bell notification alert အသိပေး ခေါင်းလောင်း' },
  { ch: '📢', name: 'Loudspeaker', kw: 'announce loudspeaker ကြေညာ' },
  { ch: '📅', name: 'Calendar', kw: 'calendar date schedule ရက်စွဲ ပြက္ခဒိန်' },
  { ch: '⏰', name: 'Alarm clock', kw: 'time alarm clock အချိန် နာရီ' },
  { ch: '💰', name: 'Money bag', kw: 'money payment ငွေ ပေးချေမှု' },
  { ch: '💳', name: 'Credit card', kw: 'card payment ကတ် ငွေ' },
  { ch: '🧾', name: 'Receipt', kw: 'receipt invoice bill ပြေစာ' },
  { ch: '📊', name: 'Bar chart', kw: 'chart graph report အစီရင်ခံစာ ဂရပ်' },
  { ch: '📧', name: 'Email', kw: 'email mail အီးမေးလ်' },
  { ch: '📱', name: 'Mobile phone', kw: 'phone mobile ဖုန်း' },
  { ch: '💻', name: 'Laptop', kw: 'laptop computer ကွန်ပျူတာ' },
  { ch: '🚗', name: 'Automobile', kw: 'car vehicle ကား' },
  { ch: '🏢', name: 'Office building', kw: 'office building ရုံး' },
  { ch: '🏠', name: 'House', kw: 'home house အိမ်' },
  { ch: '👤', name: 'Bust in silhouette', kw: 'user person လူ အသုံးပြုသူ' },
  { ch: '👥', name: 'Busts in silhouette', kw: 'users team people အဖွဲ့ လူများ' },
  { ch: '✅', name: 'Check', kw: 'check done ok' },
  { ch: '🔒', name: 'Lock', kw: 'lock secure password လော့ခ် လုံခြုံရေး' },
  { ch: '🔓', name: 'Unlocked', kw: 'unlock open password လော့ဖွင့်' },
  { ch: '🔑', name: 'Key', kw: 'key password login သော့ လျှို့ဝှက်နံပါတ်' },
  { ch: '🛡️', name: 'Shield', kw: 'shield protect security အကာအကွယ်' },
  { ch: '📖', name: 'Open book', kw: 'book manual guide စာအုပ် လမ်းညွှန်' },
  { ch: '🔍', name: 'Magnifying glass', kw: 'search find zoom ရှာရန်' },
  { ch: '✏️', name: 'Pencil', kw: 'pencil edit write ခဲတံ ပြင်ဆင်ရန်' },
  { ch: '🗑️', name: 'Wastebasket', kw: 'delete trash remove ဖျက်ရန်' },
  { ch: '➕', name: 'Plus', kw: 'plus add new ပေါင်းထည့် အသစ်' },
  { ch: '➖', name: 'Minus', kw: 'minus remove delete နုတ်ယူ' },
  { ch: '➡️', name: 'Right arrow', kw: 'right arrow next ညာ နောက်' },
  { ch: '⬅️', name: 'Left arrow', kw: 'left arrow back ဘယ် အရင်' },
  { ch: '⬆️', name: 'Up arrow', kw: 'up arrow အပေါ်' },
  { ch: '⬇️', name: 'Down arrow', kw: 'down arrow အောက်' },
  { ch: '🔄', name: 'Clockwise arrows', kw: 'refresh sync update ပြန်စရန်' },
  { ch: '❤️', name: 'Red heart', kw: 'heart love ချစ် နှလုံး' },
  { ch: '💙', name: 'Blue heart', kw: 'heart blue အပြာနှလုံး' },
  { ch: '💚', name: 'Green heart', kw: 'heart green အစိမ်းနှလုံး' },
  { ch: '🟢', name: 'Green circle', kw: 'green circle online အစိမ်းစက်' },
  { ch: '🔴', name: 'Red circle', kw: 'red circle error အနီစက်' },
  { ch: '🟡', name: 'Yellow circle', kw: 'yellow circle warning အဝါစက်' },
  { ch: '🚫', name: 'Prohibited', kw: 'stop prohibited forbidden တားမြစ်' },
  { ch: '🆗', name: 'OK button', kw: 'ok fine ကောင်းပြီ' },
  { ch: '🆕', name: 'New button', kw: 'new fresh အသစ်' },
  { ch: 'ℹ️', name: 'Information', kw: 'info information အချက်အလက်' },
  { ch: '📍', name: 'Round pushpin', kw: 'pin location place နေရာ' },
  { ch: '🧭', name: 'Compass', kw: 'compass guide direction လမ်းညွှန်' },
  { ch: '🗺️', name: 'World map', kw: 'map location မြေပုံ' },
  { ch: '✈️', name: 'Airplane', kw: 'flight travel plane လေယာဉ်' },
  { ch: '🚚', name: 'Delivery truck', kw: 'truck delivery ကုန်ကား ပို့ဆောင်ရေး' },
  { ch: '📦', name: 'Package', kw: 'package box parcel ပက်ကေ့ဂျ်' },
  { ch: '🏷️', name: 'Label', kw: 'label tag တံဆိပ်' },
  { ch: '🧰', name: 'Toolbox', kw: 'toolbox tool ကိရိယာသေတ္တာ' },
  { ch: '🔧', name: 'Wrench', kw: 'wrench tool repair ပြုပြင်ရန်' },
  { ch: '⚙', name: 'Gear alt', kw: 'gear settings' },
  { ch: '💬', name: 'Speech balloon', kw: 'chat message comment စကား မှတ်ချက်' },
  { ch: '📣', name: 'Megaphone', kw: 'announce megaphone ကြေညာ' },
  { ch: '☎️', name: 'Telephone', kw: 'phone call telephone ဖုန်းခေါ်ရန်' },
  { ch: '🌐', name: 'Globe', kw: 'web globe internet အင်တာနက်' },
  { ch: '🔒', name: 'Locked', kw: 'lock private ပိတ်ထား' },
];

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
  links,
  emoji,
  fonts,
  colors,
  fontSizes,
  onImageFile,
  insertImage,
  tables,
}: {
  value: string;
  onChange: (html: string) => void;
  minHeight?: number;
  /** optional imperative handle — the manual editor inserts uploaded screenshots at the caret */
  apiRef?: { current: { insertHtml: (html: string) => void } | null };
  /**
   * Optional override for resolving a stored attachment path to a
   * displayable URL. When omitted, the editor mints a media ticket itself
   * (Step D15-16) — that is what lets announcement pictures preview in the
   * editor too. A caller may still pass its own resolver.
   */
  onImageSrc?: (path: string) => Promise<string>;
  /** show the link popover (manual + announcements — decision 2). */
  links?: boolean;
  /** show the emoji picker (manual + announcements). */
  emoji?: boolean;
  /** manual only: show the font picker (3 fixed options). Announcements never pass it. */
  fonts?: boolean;
  /** manual only: show the font-colour palette. Announcements must never pass it. */
  colors?: boolean;
  /** show the font-size picker (manual + announcements). */
  fontSizes?: boolean;
  /**
   * A picture file pasted or dropped into the editor. The caller uploads it
   * and inserts it at the caret, so the saved body only ever holds stored
   * attachment paths — the browser default embeds the picture as a data:
   * URL, which the server drops and which blows the body size limit first.
   */
  onImageFile?: (file: File) => void | Promise<void>;
  /**
   * Show the toolbar "Insert image" button, which opens the file picker and
   * feeds the chosen file to onImageFile (manual + announcements pass it).
   */
  insertImage?: boolean;
  /** manual only: show the Table button (with header merge) and the in-table row/column tools */
  tables?: boolean;
}): ReactNode {
  const ref = useRef<HTMLDivElement>(null);
  const synced = useRef(false);
  const [selectedImg, setSelectedImg] = useState<HTMLImageElement | null>(null);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [tableOpen, setTableOpen] = useState(false);
  const [tableRows, setTableRows] = useState(2);
  const [tableCols, setTableCols] = useState(2);
  const [tableHeaderRows, setTableHeaderRows] = useState(1);
  const [tableMerges, setTableMerges] = useState<{ r1: number; c1: number; r2: number; c2: number }[]>([]);
  const [tableAnchor, setTableAnchor] = useState<{ r: number; c: number } | null>(null);
  const [tableFocus, setTableFocus] = useState<{ r: number; c: number } | null>(null);
  const [activeCell, setActiveCell] = useState<HTMLElement | null>(null);
  const [tableBox, setTableBox] = useState<{ left: number; top: number; width: number; height: number } | null>(null);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const [activeColor, setActiveColor] = useState('#2563eb');
  const [linkOpen, setLinkOpen] = useState(false);
  const [linkUrl, setLinkUrl] = useState('');
  const [emojiOpen, setEmojiOpen] = useState(false);
  const [emojiQuery, setEmojiQuery] = useState('');
  const savedRange = useRef<Range | null>(null);

  // Keep the editor selection alive while a popover (Link/Emoji/Color) is open:
  // typing in the popover moves focus, so save the range on every selection
  // change inside the editor and restore it before any insert/link action.
  const saveSelection = () => {
    const sel = window.getSelection();
    if (sel && sel.rangeCount > 0 && ref.current?.contains(sel.getRangeAt(0).commonAncestorContainer)) {
      savedRange.current = sel.getRangeAt(0).cloneRange();
    }
  };

  const restoreSavedSelection = () => {
    const saved = savedRange.current;
    if (!saved) return;
    const sel = window.getSelection();
    if (!sel) return;
    if (!saved.startContainer.isConnected) return;
    // Always restore: ref.focus() above may have created a fresh collapsed
    // caret inside the editor, which must not mask the saved selection.
    sel.removeAllRanges();
    sel.addRange(saved.cloneRange());
  };

  // A picture pasted/dropped in the middle of a numbered list lands inside
  // one <li> (chrome keeps the caret's item). Rendered as-is the figure
  // fills that item: centred it blows the marker into a fake step, floated
  // it fills the item and the following steps climb up beside it — the
  // "AMS သို့ ဝင်ရောက်ခြင်း" layout on :80. Instead park the figure outside
  // the list, between the halves, and continue numbering with start="":
  // 1,2, figure, 3,4… A floated figure then wraps the following steps
  // beside it (Word-style), the steps above stay above, and a centred
  // figure sits between the steps at full column width. Text before the
  // figure stays in its item; text after becomes the head of the next
  // item in the second half. Runs on the serialized body inside emit(),
  // so the live editor DOM is never rebuilt under the caret.
  const normalizeListsWithFigures = (html: string) => {
    if (!html.includes('<img') || !html.includes('<li')) return html;
    const doc = new DOMParser().parseFromString(html, 'text/html');
    for (const img of [...doc.querySelectorAll('img')]) {
      const li = img.closest('li');
      if (!li) continue;
      const list = li.closest('ol, ul');
      if (!list) continue;
      const fig = (img.closest('figure') ?? img) as HTMLElement;
      const items = [...list.querySelectorAll(':scope > li')];
      const at = items.indexOf(li);
      // The figure often lands INSIDE an inline wrapper (a caret at the
      // start of a bold run puts the figure inside <b>…</b>). Split the
      // item at the figure with a Range: extractContents() re-wraps the
      // partial boundary elements (<b>…</b>) automatically, so formatting
      // survives on both sides without bespoke recursion.
      const splitAtFigure = (parent: Node, target: Node) => {
        const range = new Range();
        range.setStartBefore(target);
        range.setEnd(parent, parent.childNodes.length);
        const frag = range.extractContents();
        return {
          before: [...parent.childNodes],
          after: [...frag.childNodes],
        };
      };
      const { before: beforeNodes, after: afterNodes } = splitAtFigure(li, fig);
      const hasBefore = beforeNodes.some((n) => (n.textContent ?? '').trim().length > 0);
      const hasAfter = afterNodes.some((n) => (n.textContent ?? '').trim().length > 0);
      const secondList = list.cloneNode(false) as HTMLElement;
      const head = document.createElement('li');
      for (const n of afterNodes) {
        if (n.nodeType === 3 && !(n.textContent ?? '').trim()) continue;
        head.append(n);
      }
      if (head.textContent?.trim()) secondList.append(head);
      for (const item of items.slice(at + 1)) secondList.append(item);
      list.after(fig);
      fig.after(secondList);
      if (hasBefore) {
        for (const n of beforeNodes) li.append(n);
      } else {
        li.remove();
      }
      if (!secondList.querySelector(':scope > li')) secondList.remove();
      if (list.tagName === 'OL' && secondList.isConnected) {
        const firstStart = Number(list.getAttribute('start') ?? '1') || 1;
        // Text after the figure continues this item's step, so the second
        // list resumes at its number; with no text after, at the next.
        const start = firstStart + at + (hasAfter ? 0 : 1);
        secondList.setAttribute('start', String(start));
      }
      if (!list.querySelector(':scope > li')) list.remove();
    }
    // Existing bodies may already park the figure between two lists
    // (e.g. "AMS သို့ ဝင်ရောက်ခြင်း" on :80: ol, figure, ol). The second
    // list then restarts at 1 on save. Continue its numbering from the
    // list above the figure so a plain re-save fixes the page.
    // Continue numbering for a figure parked between two lists, past
    // empty blocks only (<p></p>, wrapper divs — the :80 login page is
    // ol, div(figure + p), ol). Text between the lists stops the walk.
    for (const fig of [...doc.querySelectorAll('figure')]) {
      const olBefore = (el: Element | null) => {
        for (let e = el; e; e = e.previousElementSibling)
          if (e.tagName === 'OL') return e;
          else if ((e.textContent ?? '').trim()) return null;
        return null;
      };
      const olAfter = (el: Element | null) => {
        for (let e = el; e; e = e.nextElementSibling)
          if (e.tagName === 'OL') return e;
          else if ((e.textContent ?? '').trim()) return null;
        return null;
      };
      const prev = olBefore(fig.previousElementSibling) ?? olBefore(fig.parentElement?.previousElementSibling ?? null);
      const next = olAfter(fig.nextElementSibling) ?? olAfter(fig.parentElement?.nextElementSibling ?? null);
      if (prev && next && next.querySelector(':scope > li')) {
        const base = Number(prev.getAttribute('start') ?? '1') || 1;
        next.setAttribute('start', String(base + prev.querySelectorAll(':scope > li').length));
      }
    }
    return doc.body.innerHTML;
  };

  // Push DOM → state without re-rendering the content under the caret.
  // Preview images carry ticketed URLs in the DOM; the saved body must
  // keep only the stored paths, so swap them back here (Step D15-16).
  // The DOM itself keeps the ticketed URL, so the picture stays visible.
  const emit = () => {
    if (!ref.current) return;
    let html = ref.current.innerHTML;
    // Empty "text below" paragraphs are dropped from the saved body
    // only (the reader showed them as blank lines; this also cleans
    // orphans saved by earlier versions). The live hint stays in the
    // editor — deleting it from the DOM would pull the caret out from
    // under the user before they type (see restartTextBelow).
    if (html.includes('data-below-hint') || html.includes('data-beside-hint') || html.includes('clear: both')) {
      const docB = new DOMParser().parseFromString(html, 'text/html');
      for (const p of docB.querySelectorAll('p[data-below-hint], p[data-beside-hint], p[style*="clear: both"]')) {
        if (p.textContent?.trim()) {
          p.removeAttribute('data-below-hint');
          p.removeAttribute('data-beside-hint');
        } else {
          p.remove();
        }
      }
      html = docB.body.innerHTML;
    }
    // Strip keyboard-select artefacts from the saved value only (the live
    // DOM keeps them so Tab/aria still work). The server drops them anyway,
    // but a body that round-trips through here must not accumulate them.
    if (html.includes('tabindex=') || html.includes('aria-pressed')) {
      const doc0 = new DOMParser().parseFromString(html, 'text/html');
      for (const el of doc0.querySelectorAll('img')) {
        el.removeAttribute('tabindex');
        el.removeAttribute('aria-pressed');
        if (el.dataset?.srcPath) el.removeAttribute('data-src-path');
        // the blue selection ring is editor-only — strip it however Chrome serializes it
        const st = el.getAttribute('style');
        if (!st || /outline/i.test(st)) el.removeAttribute('style');
      }
      html = doc0.body.innerHTML;
    }
    // Defence in depth for pasted/dragged rich HTML whose pictures the caller
    // did NOT upload (no onImageFile): a data: picture would be dropped by
    // the sanitizer anyway, and its base64 bulk alone can overflow the body
    // size limit — strip it here so the saved body stays small and honest.
    // blob: placeholders are kept on purpose: the announcements create form
    // swaps them for stored paths at submit (see Announcements.tsx).
    // An upload/paste insert carries a blank src + data-src-path until the
    // ticket lands, so a save in that window would lose the picture unless
    // the stored path is also rescued from the data attribute. Inert parse.
    if (
      html.includes('?ticket=') ||
      html.includes('data-src-path="/api/attachments/') ||
      html.includes("data-src-path='/api/attachments/") ||
      html.includes('src="data:') ||
      html.includes("src='data:")
    ) {
      // Parse inert (DOMParser), never a live div: setting img.src on a
      // detached clone still fetches the bare path (401) even though the
      // clone is never inserted. setAttribute does not fetch, and the
      // swapped-back stored paths only enter the saved body as strings.
      const doc = new DOMParser().parseFromString(html, 'text/html');
      for (const img of doc.querySelectorAll('img')) {
        const src = img.getAttribute('src') ?? '';
        if (src.startsWith('data:')) { img.remove(); continue; }
        const path = img.dataset?.srcPath ?? previewPathFor(src);
        if (!path) continue;
        if (path) img.setAttribute('src', path);
      }
      html = doc.body.innerHTML;
    }
    // normalizeListsWithFigures(html): a picture parked inside a list item
    // (paste in the middle of a numbered list) becomes its own block
    // between two list halves — see the helper below.
    html = normalizeListsWithFigures(html);
    onChange(html);
  };

  // Attachments sit behind the session header an <img> cannot send, so swap
  // every stored path for a ticketed URL — otherwise the editor shows broken
  // placeholders and the user cannot tell where a picture landed. The swap
  // is display-only: emit() writes the stored paths back (see below), so a
  // ticketed URL never reaches the saved body.
  // Watch the DOM for new images (a fresh upload inserts one after this
  // mount pass has already run), then swap each stored path for a ticketed
  // URL. The WeakSet keeps an image from being resolved twice.
  const imgsDone = useRef(new WeakSet<HTMLImageElement>());
  useEffect(() => {
    const root = ref.current;
    if (!root) return;
    const resolveSrc = onImageSrc ?? mintPreviewUrl;
    const resolve = () => {
      // Keyboard picture select: every picture in the editor is Tab-reachable,
      // including ticketed ones the filter below skips.
      for (const img of root.querySelectorAll('img')) {
        if (img.getAttribute('tabindex') !== '0') img.setAttribute('tabindex', '0');
      }
      const imgs = [...root.querySelectorAll('img')].filter((img) => {
        const src = img.getAttribute('src') ?? '';
        if (src.includes('?ticket=')) return false; // already ticketed: never re-mint (400)
        return src.startsWith('/api/attachments/')
          || (!src && (img.dataset?.srcPath ?? '').startsWith('/api/attachments/'));
      });
      for (const img of imgs) {
        if (imgsDone.current.has(img)) continue;
        // Stored path may sit in src (plain paste) or in data-src-path
        // (upload/paste insert with blank src). Never request the bare
        // path (401): blank src while the ticket is minted, then set it.
        // A ticketed src is excluded by the filter above, so it is never
        // re-minted (400).
        const curSrc = img.getAttribute('src') ?? '';
        const path = curSrc.startsWith('/api/attachments/')
          ? curSrc
          : (img.dataset.srcPath ?? '');
        if (!path) continue;
        img.dataset.srcPath = path;
        imgsDone.current.add(img);
        img.removeAttribute('src');
        void resolveSrc(path)
          .then((url) => {
            if (img.isConnected && url) img.src = url;
            // Keep the parent's saved value in step with the DOM: the
            // picture has a ticket now, but emit() last ran while its src
            // was still blank, and the server would drop it without a path.
            emit();
          })
          .catch(() => undefined);
      }
    };
    resolve();
    const mo = new MutationObserver(resolve);
    mo.observe(root, { childList: true, subtree: true });
    return () => mo.disconnect();
    // the resolver is stable (mintPreviewUrl, or the caller's useCallback)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // External value → DOM once on mount (create = empty, edit = prefill).
  // The modal remounts this component each time it opens, so one fill is enough.
  useEffect(() => {
    if (ref.current && !synced.current) {
      ref.current.innerHTML = value || '';
      // Keyboard picture select: make every picture Tab-reachable. This is
      // inert-safe (innerHTML is set once here by design; the tabindex
      // attribute itself never fetches) and emit() strips nothing here —
      // tabindex is not in the saved body because the server drops it.
      for (const img of ref.current.querySelectorAll('img')) {
        img.setAttribute('tabindex', '0');
      }
      synced.current = true;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const cmd = (command: string, arg?: string) => {
    ref.current?.focus();
    document.execCommand(command, false, arg);
    emit();
  };

  // manual font picker: wrap the selected run in a <span style="font-family: …">
  // (the same shape as color/size, kept by the server sanitizer), or lift the
  // choice onto the nearest block when nothing is selected.
  const applyFont = (family: string) => {
    if (!family) return;
    ref.current?.focus();
    const sel = window.getSelection();
    const anchor = sel?.anchorNode;
    const block = anchor ? (anchor.nodeType === 1 ? (anchor as HTMLElement).closest('p,div,h2,h3,li,td,th') : anchor.parentElement?.closest('p,div,h2,h3,li,td,th')) : null;
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
      if (block instanceof HTMLElement) {
        block.style.fontFamily = family;
        setBlockDecl(block, 'font-family', family);
      }
      emit();
      return;
    }
    const span = document.createElement('span');
    span.setAttribute('style', `font-family: ${family}`);
    try {
      const range = sel.getRangeAt(0);
      span.appendChild(range.extractContents());
      range.insertNode(span);
      sel.removeAllRanges();
      const after = document.createRange();
      after.setStartAfter(span);
      after.collapse(true);
      sel.addRange(after);
    } catch {
      if (block instanceof HTMLElement) {
        block.style.fontFamily = family;
        setBlockDecl(block, 'font-family', family);
      }
    }
    emit();
  };

  // font-size picker: size the selection. With no selection the size goes
  // on the nearest block. execCommand('fontSize') only accepts 1-7 and wraps
  // in <font size>, which the server drops \u2014 so this wraps the run in a
  // <span style="font-size:\u2026"> by hand (like applyColor), or sets the block
  // style, the only forms the server keeps. The block style must not wipe a
  // font-family/color already chosen there, so read-modify-write the style.
  const nearestBlock = (): HTMLElement | null => {
    const sel = window.getSelection();
    const anchor = sel?.anchorNode;
    const block = anchor ? (anchor.nodeType === 1 ? (anchor as HTMLElement).closest('p,div,h2,h3,li,td,th') : anchor.parentElement?.closest('p,div,h2,h3,li,td,th')) : null;
    return block instanceof HTMLElement ? block : null;
  };

  const setBlockDecl = (block: HTMLElement, prop: string, value: string) => {
    const kept = (block.getAttribute('style') || '')
      .split(';')
      .map((d) => d.trim())
      .filter((d) => d && !new RegExp(`^${prop}\\s*:`, 'i').test(d));
    kept.push(`${prop}: ${value}`);
    block.setAttribute('style', kept.join('; '));
  };

  const applyFontSize = (px: string) => {
    if (!px) return;
    ref.current?.focus();
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
      const block = nearestBlock();
      if (block) setBlockDecl(block, 'font-size', px);
      emit();
      return;
    }
    const span = document.createElement('span');
    span.setAttribute('style', `font-size: ${px}`);
    try {
      const range = sel.getRangeAt(0);
      span.appendChild(range.extractContents());
      range.insertNode(span);
      sel.removeAllRanges();
      const after = document.createRange();
      after.setStartAfter(span);
      after.collapse(true);
      sel.addRange(after);
    } catch {
      const block = nearestBlock();
      if (block) setBlockDecl(block, 'font-size', px);
    }
    emit();
  };

  // manual font-color picker: color the selection; if nothing is selected,
  // color the whole nearest block. This Chromium build turns foreColor into
  // <font color=...>, which the server drops — so wrap the run in a palette
  // <span style="color:..."> by hand, the only color form the server keeps.
  const applyColor = (hex: string) => {
    if (!hex) return;
    setActiveColor(hex);
    ref.current?.focus();
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed) {
      const anchor = sel?.anchorNode;
      const block = anchor ? (anchor.nodeType === 1 ? (anchor as HTMLElement).closest('p,div,h2,h3,li,td,th') : anchor.parentElement?.closest('p,div,h2,h3,li,td,th')) : null;
      if (block instanceof HTMLElement) {
        block.style.color = hex;
        emit();
        return;
      }
    }
    const sel2 = window.getSelection();
    if (sel2 && !sel2.isCollapsed && sel2.rangeCount > 0) {
      const span = document.createElement('span');
      span.setAttribute('style', `color: ${hex}`);
      try {
        const range = sel2.getRangeAt(0);
        span.appendChild(range.extractContents());
        range.insertNode(span);
        sel2.removeAllRanges();
        const after = document.createRange();
        after.setStartAfter(span);
        after.collapse(true);
        sel2.addRange(after);
      } catch {
        document.execCommand('foreColor', false, hex);
      }
    } else {
      document.execCommand('foreColor', false, hex);
    }
    emit();
  };

  // ---- manual link + emoji -------------------------------------------------
  // Link: wrap the selection in a safe https anchor (the server keeps only
  // http(s) hrefs and adds rel/target). With no selection the URL itself
  // becomes the link text. Remove-link unwraps without losing the text.
  const insertLink = (url: string) => {
    const u = url.trim();
    if (!/^https?:\/\//i.test(u)) return;
    setLinkUrl(u);
    ref.current?.focus();
    restoreSavedSelection();
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed) {
      document.execCommand('insertHTML', false, `<a href="${u.replace(/"/g, '&quot;')}">${u}</a>`);
    } else {
      document.execCommand('createLink', false, u);
    }
    setLinkOpen(false);
    saveSelection();
    emit();
  };

  const removeLink = () => {
    ref.current?.focus();
    const sel = window.getSelection();
    let a = sel?.anchorNode ? (sel.anchorNode.nodeType === 1 ? (sel.anchorNode as HTMLElement).closest('a') : sel.anchorNode.parentElement?.closest('a')) : null;
    if (!a) return;
    const parent = a.parentNode;
    if (!parent) return;
    while (a.firstChild) parent.insertBefore(a.firstChild, a);
    parent.removeChild(a);
    emit();
  };

  const insertEmoji = (ch: string) => {
    ref.current?.focus();
    restoreSavedSelection();
    document.execCommand('insertText', false, ch);
    setEmojiOpen(false);
    saveSelection();
    emit();
  };

  // ---- tables (manual only): header rows, merged header cells, row/column tools ----
  const clampInt = (n: number, min: number, max: number) =>
    Math.max(min, Math.min(max, Math.floor(Number.isFinite(n) ? n : min)));

  const tableRect = (() => {
    if (!tableAnchor || !tableFocus) return null;
    return {
      r1: Math.min(tableAnchor.r, tableFocus.r),
      c1: Math.min(tableAnchor.c, tableFocus.c),
      r2: Math.max(tableAnchor.r, tableFocus.r),
      c2: Math.max(tableAnchor.c, tableFocus.c),
    };
  })();
  const mergeAt = (r: number, c: number) => tableMerges.find((m) => r >= m.r1 && r <= m.r2 && c >= m.c1 && c <= m.c2);
  const tableRectFree =
    !!tableRect &&
    !tableMerges.some((m) => !(tableRect.r2 < m.r1 || tableRect.r1 > m.r2 || tableRect.c2 < m.c1 || tableRect.c1 > m.c2));
  const canMergeTable =
    !!tableRect && (tableRect.r1 !== tableRect.r2 || tableRect.c1 !== tableRect.c2) && tableRectFree;

  const setTableSize = (nextRows: number, nextCols: number) => {
    const rows = clampInt(nextRows, 1, 20);
    const cols = clampInt(nextCols, 1, 10);
    setTableRows(rows);
    setTableCols(cols);
    setTableMerges([]);
    setTableAnchor(null);
    setTableFocus(null);
    setTableHeaderRows((h) => Math.min(h, rows));
  };

  const pickTableCell = (r: number, c: number) => {
    // a single selected cell extends to the next clicked cell; a finished
    // rectangle (or a new start) begins a fresh selection
    if (!tableAnchor || (tableFocus && (tableAnchor.r !== tableFocus.r || tableAnchor.c !== tableFocus.c))) {
      setTableAnchor({ r, c });
      setTableFocus({ r, c });
    } else {
      setTableFocus({ r, c });
    }
  };

  const mergeSelectedCells = () => {
    if (!tableRect || !canMergeTable) return;
    setTableMerges((prev) => [...prev, tableRect]);
    setTableAnchor(null);
    setTableFocus(null);
  };

  const formatPct = (n: number) => `${Number(n.toFixed(2))}%`;
  const equalPercents = (n: number) => {
    const safe = Math.max(1, n);
    const totalUnits = 10000; // 100% in 0.01% units
    const base = Math.floor(totalUnits / safe);
    const rem = totalUnits - base * safe;
    return Array.from({ length: safe }, (_, i) => (base + (i < rem ? 1 : 0)) / 100);
  };
  type TableGridPos = { cell: HTMLTableCellElement; start: number; span: number; rowSpan: number };
  const buildTableGrid = (table: HTMLTableElement) => {
    const rows = Array.from(table.rows);
    const layout: TableGridPos[][] = rows.map(() => []);
    const occ: Array<Array<TableGridPos | undefined>> = rows.map(() => []);
    rows.forEach((tr, r) => {
      let c = 0;
      for (const cell of Array.from(tr.cells)) {
        while (occ[r][c]) c++;
        const cs = cell.colSpan || 1;
        const rs = cell.rowSpan || 1;
        const pos: TableGridPos = { cell, start: c, span: cs, rowSpan: rs };
        layout[r].push(pos);
        for (let dr = 0; dr < rs && r + dr < rows.length; dr++) {
          for (let dc = 0; dc < cs; dc++) occ[r + dr][c + dc] = pos;
        }
        c += cs;
      }
    });
    const colCount = Math.max(1, ...occ.map((row) => row.length));
    return { rows, layout, occ, colCount };
  };
  const syncColgroupWidths = (table: HTMLTableElement, widths: number[]) => {
    let cg = Array.from(table.children).find((c) => c.tagName === 'COLGROUP') as HTMLTableColElement | undefined;
    if (!cg) {
      cg = document.createElement('colgroup');
      table.insertBefore(cg, table.firstChild);
    }
    while (cg.children.length < widths.length) cg.append(document.createElement('col'));
    while (cg.children.length > widths.length) cg.lastElementChild?.remove();
    widths.forEach((w, i) => (cg!.children[i] as HTMLElement).setAttribute('style', `width: ${formatPct(w)}`));
  };
  const measureColPercents = (table: HTMLTableElement) => {
    const { layout, colCount } = buildTableGrid(table);
    const sums = Array.from({ length: colCount }, () => 0);
    const counts = Array.from({ length: colCount }, () => 0);
    layout.forEach((rowLayout) => {
      rowLayout.forEach((p) => {
        const w = p.cell.getBoundingClientRect().width;
        if (!(w > 0)) return;
        for (let c = p.start; c < p.start + p.span && c < colCount; c++) {
          sums[c] += w / p.span;
          counts[c] += 1;
        }
      });
    });
    const tableW = table.getBoundingClientRect().width || 1;
    const px = sums.map((s, i) => (counts[i] ? s / counts[i] : tableW / colCount));
    const total = px.reduce((a, b) => a + b, 0) || 1;
    const raw = px.map((v) => (v / total) * 10000);
    const units = raw.map(Math.floor);
    let left = 10000 - units.reduce((a, b) => a + b, 0);
    const order = raw.map((v, i) => ({ i, frac: v - units[i] })).sort((a, b) => b.frac - a.frac);
    for (let k = 0; left > 0 && order.length; k++, left--) units[order[k % order.length].i] += 1;
    return units.map((u) => u / 100);
  };

  // Insert a table at the caret. Header rows become <th>, merged cells carry
  // colspan/rowspan (rebuilt by the server sanitizer), and rest rows are <td>.
  // Equal <col> widths start every table with a stable fixed grid, ready to resize.
  const insertTable = () => {
    if (!tables) return;
    ref.current?.focus();
    restoreSavedSelection();
    const rows = clampInt(tableRows, 1, 20);
    const cols = clampInt(tableCols, 1, 10);
    const headerRows = clampInt(tableHeaderRows, 0, rows);
    const colWidths = equalPercents(cols);
    let html = `<table><colgroup>${colWidths.map((w) => `<col style="width: ${formatPct(w)}" />`).join('')}</colgroup><tbody>`;
    for (let r = 0; r < rows; r++) {
      html += '<tr>';
      for (let c = 0; c < cols; c++) {
        const anchorMerge = tableMerges.find((m) => m.r1 === r && m.c1 === c);
        const covered = tableMerges.some(
          (m) => !(m.r1 === r && m.c1 === c) && r >= m.r1 && r <= m.r2 && c >= m.c1 && c <= m.c2,
        );
        if (covered) continue;
        const tag = r < headerRows ? 'th' : 'td';
        let attrs = '';
        if (anchorMerge) {
          if (anchorMerge.c2 > anchorMerge.c1) attrs += ` colspan="${anchorMerge.c2 - anchorMerge.c1 + 1}"`;
          if (anchorMerge.r2 > anchorMerge.r1) attrs += ` rowspan="${anchorMerge.r2 - anchorMerge.r1 + 1}"`;
        }
        html += `<${tag}${attrs}>&nbsp;</${tag}>`;
      }
      html += '</tr>';
    }
    html += '</tbody></table><p></p>';
    document.execCommand('insertHTML', false, html);
    setTableOpen(false);
    setTableAnchor(null);
    setTableFocus(null);
    saveSelection();
    emit();
  };

  const focusCell = (cell: HTMLElement) => {
    ref.current?.focus();
    const sel = window.getSelection();
    if (!sel) return;
    const range = document.createRange();
    range.selectNodeContents(cell);
    range.collapse(true);
    sel.removeAllRanges();
    sel.addRange(range);
    setActiveCell(cell);
  };

  // ---- table resize handles (manual only) ----------------------------------
  const placeTableBox = (cell: HTMLElement | null) => {
    const wrap = wrapRef.current;
    if (!tables || !cell?.isConnected || !wrap || !wrap.contains(cell)) {
      setTableBox(null);
      return;
    }
    const wr = wrap.getBoundingClientRect();
    const cr = cell.getBoundingClientRect();
    if (!(cr.width > 0) || !(cr.height > 0)) {
      setTableBox(null);
      return;
    }
    setTableBox({ left: cr.left - wr.left, top: cr.top - wr.top, width: cr.width, height: cr.height });
  };

  const addTableRow = (where: 'above' | 'below') => {
    const cell = activeCell;
    if (!cell?.isConnected || !ref.current?.contains(cell)) return;
    const row = cell.closest('tr') as HTMLTableRowElement | null;
    const table = cell.closest('table') as HTMLTableElement | null;
    if (!row || !table) return;
    const { rows, layout, colCount } = buildTableGrid(table);
    const rowIdx = rows.indexOf(row);
    const insertIdx = rowIdx + (where === 'below' ? 1 : 0);
    // Rowspans from rows above can already cover columns in the new row.
    // Extend those spans so they keep covering the original rows below the
    // insertion point, and leave their columns out of the new row.
    const covered = new Set<number>();
    for (let r = 0; r < insertIdx; r++) {
      for (const p of layout[r]) {
        if (r + p.rowSpan > insertIdx) {
          for (let c = p.start; c < p.start + p.span; c++) covered.add(c);
        }
      }
    }
    if (covered.size >= colCount) return;
    for (let r = 0; r < insertIdx; r++) {
      for (const p of layout[r]) {
        if (r + p.rowSpan > insertIdx) p.cell.rowSpan = p.rowSpan + 1;
      }
    }
    const tr = document.createElement('tr');
    for (let c = 0; c < colCount; c++) {
      if (covered.has(c)) continue;
      const td = document.createElement('td');
      td.innerHTML = '&nbsp;';
      tr.append(td);
    }
    if (where === 'above') row.before(tr);
    else row.after(tr);
    const first = tr.cells[0] as HTMLElement | undefined;
    if (first) focusCell(first);
    emit();
    placeTableBox(first ?? null);
  };

  const addTableColumn = (where: 'left' | 'right') => {
    const cell = activeCell;
    if (!cell?.isConnected || !ref.current?.contains(cell)) return;
    const row = cell.closest('tr') as HTMLTableRowElement | null;
    const table = cell.closest('table') as HTMLTableElement | null;
    if (!row || !table) return;
    // Work out each cell's real column in the grid, counting rowspans that
    // come down from rows above. Without this, a cell in a lower row looked
    // one column further left than it really is when a header had rowspan.
    const existingCg = Array.from(table.children).find((c) => c.tagName === 'COLGROUP') as HTMLTableColElement | undefined;
    const cgWidthsBefore = existingCg
      ? Array.from(existingCg.children).map((c) => parseFloat((c as HTMLElement).style.width))
      : [];
    const { rows: rowsArr, layout, occ, colCount: colCountBefore } = buildTableGrid(table);
    const activeRowIdx = rowsArr.indexOf(row);
    const activePos = layout[activeRowIdx]?.find((p) => p.cell === cell);
    if (!activePos) return;
    const target = where === 'left' ? activePos.start : activePos.start + activePos.span;
    const makeCell = (tr: HTMLTableRowElement) => {
      const tag = Array.from(tr.cells).some((c) => c.tagName === 'TH') ? 'th' : 'td';
      const nc = document.createElement(tag);
      nc.innerHTML = '&nbsp;';
      return nc;
    };
    rowsArr.forEach((tr, r) => {
      const cover = occ[r]?.[target];
      if (cover) {
        const own = cover.cell.parentElement === tr;
        if (own) {
          if (target > cover.start) {
            cover.cell.colSpan = cover.span + 1;
            return;
          }
          cover.cell.before(makeCell(tr));
          return;
        }
        // a cell from a higher row (rowspan) covers this column: its own row
        // widens it, so only rows that start after it need a new cell
        if (cover.start < target) return;
      }
      const before = Array.from(tr.cells).find((c) => {
        const p = layout[r].find((x) => x.cell === c);
        return !!p && p.start > target;
      });
      const nc = makeCell(tr);
      if (before) before.before(nc);
      else tr.append(nc);
    });
    if (existingCg) {
      const old = cgWidthsBefore.length === colCountBefore && cgWidthsBefore.every(Number.isFinite)
        ? cgWidthsBefore
        : equalPercents(colCountBefore);
      const factor = old.length / (old.length + 1);
      const scaled = old.map((w) => Math.round(w * factor * 100) / 100);
      const newWidth = Math.round((100 - scaled.reduce((a, b) => a + b, 0)) * 100) / 100;
      scaled.splice(Math.max(0, Math.min(scaled.length, target)), 0, newWidth);
      syncColgroupWidths(table, scaled);
    }
    focusCell(cell);
    emit();
    placeTableBox(cell);
  };

  const startTableColResize = (e: React.PointerEvent<HTMLDivElement>) => {
    const cell = activeCell;
    const table = cell?.closest('table') as HTMLTableElement | null;
    if (!tables || !cell || !table || !cell.isConnected) return;
    e.preventDefault();
    e.stopPropagation();
    const { layout, colCount } = buildTableGrid(table);
    const row = cell.closest('tr') as HTMLTableRowElement;
    const rowIdx = Array.from(table.rows).indexOf(row);
    const pos = layout[rowIdx]?.find((p) => p.cell === cell);
    if (!pos) return;
    const colIdx = pos.start + pos.span - 1;
    const neighbor = colIdx < colCount - 1 ? colIdx + 1 : colIdx - 1;
    if (neighbor < 0) return;
    const widths = measureColPercents(table);
    const tableWidth = table.getBoundingClientRect().width || 1;
    const startX = e.clientX;
    const minPct = 5;
    const prevUserSelect = document.body.style.userSelect;
    const prevCursor = document.body.style.cursor;
    document.body.style.userSelect = 'none';
    document.body.style.cursor = 'col-resize';
    const onMove = (ev: PointerEvent) => {
      const raw = ((ev.clientX - startX) / tableWidth) * 100;
      const minDelta = minPct - widths[colIdx];
      const maxDelta = widths[neighbor] - minPct;
      const delta = Math.max(minDelta, Math.min(maxDelta, raw));
      const next = widths.slice();
      next[colIdx] = Math.round((widths[colIdx] + delta) * 100) / 100;
      next[neighbor] = Math.round((widths[neighbor] - delta) * 100) / 100;
      const drift = Math.round(((widths[colIdx] + widths[neighbor]) - (next[colIdx] + next[neighbor])) * 100) / 100;
      next[neighbor] = Math.round((next[neighbor] + drift) * 100) / 100;
      syncColgroupWidths(table, next);
      placeTableBox(cell);
    };
    const finish = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', finish);
      window.removeEventListener('pointercancel', finish);
      document.body.style.userSelect = prevUserSelect;
      document.body.style.cursor = prevCursor;
      placeTableBox(cell);
      saveSelection();
      emit();
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', finish);
    window.addEventListener('pointercancel', finish);
  };

  const startTableRowResize = (e: React.PointerEvent<HTMLDivElement>) => {
    const cell = activeCell;
    const table = cell?.closest('table') as HTMLTableElement | null;
    const row0 = cell?.closest('tr') as HTMLTableRowElement | null;
    if (!tables || !cell || !table || !row0 || !cell.isConnected) return;
    e.preventDefault();
    e.stopPropagation();
    const { rows, layout } = buildTableGrid(table);
    const rowIdx = rows.indexOf(row0);
    const pos = layout[rowIdx]?.find((p) => p.cell === cell);
    if (!pos) return;
    // the dragged line is the bottom edge of the cell; a rowspan cell ends at
    // the last row it covers
    const targetRow = rows[Math.min(rows.length - 1, rowIdx + pos.rowSpan - 1)];
    if (!targetRow) return;
    const startY = e.clientY;
    const startHeight = targetRow.getBoundingClientRect().height;
    const prevUserSelect = document.body.style.userSelect;
    const prevCursor = document.body.style.cursor;
    document.body.style.userSelect = 'none';
    document.body.style.cursor = 'row-resize';
    const onMove = (ev: PointerEvent) => {
      const next = clampInt(startHeight + (ev.clientY - startY), 24, 600);
      targetRow.style.height = `${next}px`;
      placeTableBox(cell);
    };
    const finish = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', finish);
      window.removeEventListener('pointercancel', finish);
      document.body.style.userSelect = prevUserSelect;
      document.body.style.cursor = prevCursor;
      placeTableBox(cell);
      saveSelection();
      emit();
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', finish);
    window.addEventListener('pointercancel', finish);
  };

  // The table tools follow the caret: show them while it sits in a <td>/<th>.
  useEffect(() => {
    if (!tables) return;
    const onSelection = () => {
      const root = ref.current;
      const sel = window.getSelection();
      const node = sel?.anchorNode;
      if (!root || !node || !root.contains(node)) {
        setActiveCell(null);
        return;
      }
      const el = node.nodeType === 1 ? (node as HTMLElement) : node.parentElement;
      const cell = el?.closest('td,th') as HTMLElement | null;
      setActiveCell(cell && root.contains(cell) ? cell : null);
    };
    document.addEventListener('selectionchange', onSelection);
    return () => document.removeEventListener('selectionchange', onSelection);
  }, [tables]);

  // Keep the table resize handles glued to the active cell on scroll/resize.
  useEffect(() => {
    if (!tables) return;
    placeTableBox(activeCell);
    const onMove = () => placeTableBox(activeCell);
    window.addEventListener('resize', onMove);
    window.addEventListener('scroll', onMove, true);
    return () => {
      window.removeEventListener('resize', onMove);
      window.removeEventListener('scroll', onMove, true);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tables, activeCell]);

  // ---- image block: select, caption / wrap / delete -----------------------
  const findFigure = (img: HTMLElement): HTMLElement =>
    (img.closest('figure') as HTMLElement | null) ?? img;

  const selectImage = (img: HTMLImageElement | null) => {
    if (selectedImg && selectedImg.isConnected) {
      selectedImg.style.outline = '';
      selectedImg.removeAttribute('aria-pressed');
    }
    setSelectedImg(img);
    if (img) {
      img.style.outline = '2px solid #2563eb';
      img.setAttribute('aria-pressed', 'true');
    }
  };

  // Keyboard picture select: pictures carry tabindex="0" (set in the mount
  // pass and by the watcher below), so Tab reaches them. Enter/Space then
  // selects the focused picture and opens the image controls; ArrowUp/
  // ArrowDown move focus to the previous/next picture. The event target is
  // the picture itself, never a caption input or a toolbar control.
  //
  // Fresh-eyes review fixes (see ANNOUNCEMENTS_RICH_TEXT_PLAN.md):
  //  - Tab/Shift+Tab between pictures is NOT intercepted here. The old
  //    handler swallowed a Tab that had no next picture, trapping keyboard
  //    users inside the editor. Letting the browser move focus also lets
  //    the modal focus trap cycle normally. Pictures are tabbable, so the
  //    next Tab simply lands on the next picture.
  //  - Enter/Space on a focused picture opens the image controls but must
  //    NOT saveSelection(): the current selection is the picture node
  //    itself, and restoring it later would try to insert text at the
  //    picture.
  const onImgKeyDown = (e: React.KeyboardEvent) => {
    const t = e.target as HTMLElement;
    if (t.tagName !== 'IMG') return;
    const img = t as HTMLImageElement;
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      selectImage(img);
      return;
    }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      const root = ref.current;
      if (!root) return;
      const imgs = [...root.querySelectorAll('img')];
      const i = imgs.indexOf(img);
      const next = e.key === 'ArrowDown' ? imgs[i + 1] : imgs[i - 1];
      if (next) {
        e.preventDefault();
        next.focus();
      }
    }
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
    // the caption IS the alt text (Step D-rest): one text, shown under the
    // picture and read by screen readers — the two never drift apart
    cap.textContent = text;
    selectedImg.alt = text;
    emit();
  };

  const applyFloatStyle = (side: 'left' | 'right' | null) => {
    if (!selectedImg) return null;
    const fig = wrapFigure(selectedImg);
    // The width is saved twice: as an attribute on the <img> and mirrored
    // in the figure's style. The server keeps both (step-5 percents rebuilt).
    // A floated picture must not take the whole column: a CSS rule gives a
    // floated figure with width="100%" the full width, which is exactly the
    // "align left and the picture blows up" bug. Cap the saved width at 45%
    // (the old CSS float cap) when floating, unless the user already picked
    // a smaller width. The width stays saved for announcements too.
    const float = side ? `float: ${side}` : '';
    let widthDecl = fig.style.width;
    if (side && (!widthDecl || parseFloat(widthDecl) > 45)) {
      const pct = 45;
      selectedImg.setAttribute('width', `${pct}%`);
      widthDecl = `${pct}%`;
    }
    fig.setAttribute('style', [float, widthDecl ? `width: ${widthDecl}` : ''].filter(Boolean).join('; '));
    if (!fig.getAttribute('style')) fig.removeAttribute('style');
    emit();
    return fig;
  };

  /** Make the paragraph right after the figure ready for typing (beside the float). */
  const focusBesideText = (fig: HTMLElement) => {
    const root = ref.current;
    if (!root) return;
    const next = fig.nextElementSibling as HTMLElement | null;
    const nextIsText =
      !!next &&
      /^(P|DIV|H2|H3)$/.test(next.tagName) &&
      !(next.getAttribute('style') || '').includes('clear: both') &&
      !next.hasAttribute('data-below-hint');
    let target: HTMLElement;
    if (nextIsText) {
      target = next!;
    } else {
      target = document.createElement('p');
      fig.after(target);
    }
    const hasText = !!target.textContent?.trim();
    if (!hasText) {
      target.setAttribute('data-beside-hint', '');
      if (!target.querySelector('br')) target.append(document.createElement('br'));
    }
    target.scrollIntoView({ block: 'nearest' });
    root.focus();
    const sel = window.getSelection();
    if (!sel) return;
    const range = document.createRange();
    if (hasText) {
      range.selectNodeContents(target);
      range.collapse(false);
    } else {
      range.setStart(target, 0);
      range.collapse(true);
    }
    sel.removeAllRanges();
    sel.addRange(range);
    setActiveCell(null);
  };

  const setFloat = (side: 'left' | 'right' | null) => {
    const fig = applyFloatStyle(side);
    if (!fig) return;
    // Floating left/right is almost always the step before typing beside the
    // picture: put the caret in the beside paragraph right away and close the
    // image controls so the next keystroke lands where the user expects.
    if (side) {
      selectImage(null);
      focusBesideText(fig);
    }
  };

  const startBesideText = () => {
    if (!selectedImg) return;
    const fig = findFigure(selectedImg);
    const cur = fig.style.float;
    if (cur === 'left' || cur === 'right') {
      // A floated picture can still be 100% wide (the width slider allows it).
      // Re-apply the float so the beside paragraph has room for text.
      const floated = applyFloatStyle(cur);
      selectImage(null);
      if (floated) focusBesideText(floated);
      return;
    }
    const floated = applyFloatStyle('left');
    if (!floated) return;
    selectImage(null);
    focusBesideText(floated);
  };

  const setWidth = (pct: number) => {
    if (!selectedImg) return;
    const fig = wrapFigure(selectedImg);
    const float =
      fig.style.float === 'left' || fig.style.float === 'right' ? fig.style.float : '';
    const widthDecl = `${pct}%`;
    // The server keeps both: the width attribute and the figure's mirrored
    // style width (see setFloat). The mirror makes the editor show the same
    // size the reader will see.
    selectedImg.setAttribute('width', widthDecl);
    fig.style.width = widthDecl;
    fig.setAttribute('style', [float ? `float: ${float}` : '', `width: ${widthDecl}`].filter(Boolean).join('; '));
    emit();
  };

  const restartTextBelow = () => {
    if (!selectedImg) return;
    const fig = wrapFigure(selectedImg);
    // drop an untouched beside-placeholder so it does not leave an empty line
    for (const hint of Array.from(ref.current?.querySelectorAll('p[data-beside-hint]') ?? [])) {
      if (!hint.textContent?.trim()) hint.remove();
    }
    const target = document.createElement('p');
    target.style.clear = 'both';
    target.setAttribute('style', 'clear: both');
    target.setAttribute('data-below-hint', '');
    target.append(document.createElement('br'));
    // insert after every following block that is not already a below-image
    // block, so existing beside text stays beside the picture and the new
    // paragraph really sits below it
    let anchor: HTMLElement = fig;
    let sib = fig.nextElementSibling as HTMLElement | null;
    while (sib && sib.tagName !== 'FIGURE' && !(sib.getAttribute('style') || '').includes('clear: both')) {
      anchor = sib;
      sib = sib.nextElementSibling as HTMLElement | null;
    }
    anchor.after(target);
    selectImage(null);
    target.scrollIntoView({ block: 'center' });
    ref.current?.focus();
    const sel = window.getSelection();
    sel?.removeAllRanges();
    const range = document.createRange();
    range.setStart(target, 0);
    sel?.addRange(range);
    // No emit() here: emit() drops the still-empty hint from the
    // serialized body and pushes the hint-less value up, and the
    // parent re-render then deletes the live hint (caret included)
    // before the user can type. The next onInput/onBlur emit() sends
    // the paragraph once it holds text; if nothing is typed, the hint
    // never reaches the saved body at all.
  };

  /** Current width % of the selected figure (100 = full width when unset). */
  const currentWidth = (): number => {
    if (!selectedImg) return 100;
    const fig = findFigure(selectedImg);
    const fromStyle = parseFloat(fig.style.width || '');
    if (Number.isFinite(fromStyle)) return fromStyle;
    const fromAttr = parseFloat(selectedImg.getAttribute('width') || '');
    return Number.isFinite(fromAttr) ? fromAttr : 100;
  };

  const selectedFloat: 'left' | 'right' | 'center' = selectedImg
    ? findFigure(selectedImg).style.float === 'left'
      ? 'left'
      : findFigure(selectedImg).style.float === 'right'
        ? 'right'
        : 'center'
    : 'center';

  // Toolbar "Insert image": the picker lives here so every editor that passes
  // onImageFile gets the button. saveSelection first, so the picture lands
  // where the caret was even though the picker takes focus away.
  const imageInputRef = useRef<HTMLInputElement | null>(null);
  const openImagePicker = () => {
    saveSelection();
    imageInputRef.current?.click();
  };

  const deleteImage = () => {
    if (!selectedImg) return;
    const block = findFigure(selectedImg);
    // Neighbours captured BEFORE removal: the caret goes to the nearest
    // remaining block — no replacement paragraph is added (Step D-rest).
    const next = block.nextElementSibling;
    const prev = block.previousElementSibling;
    const root = ref.current;
    block.remove();
    selectImage(null);
    if (root) {
      root.focus();
      const sel = window.getSelection();
      if (sel) {
        const range = document.createRange();
        if (next) range.setStart(next, 0);
        else if (prev) range.setStart(prev, prev.childNodes.length);
        else range.setStart(root, 0);
        range.collapse(true);
        sel.removeAllRanges();
        sel.addRange(range);
        saveSelection();
      }
    }
    emit();
  };

  // Pictures pasted/dropped into the editor go to the caller for upload
  // (onImageFile) — the browser default would embed them as data: URLs,
  // which the server drops and which overflow the saved-body size limit
  // (the manual-save 400). Text pastes keep the default behaviour.
  const imageFilesFrom = (dt: DataTransfer | null): File[] => {
    if (!dt) return [];
    const files = Array.from(dt.files).filter((f) => f.type.startsWith('image/'));
    if (files.length) return files;
    return Array.from(dt.items)
      .filter((i) => i.type.startsWith('image/'))
      .map((i) => i.getAsFile())
      .filter((f): f is File => !!f);
  };

  // Paste/drop can carry several pictures at once. Upload + insert is async
  // in the caller, so launching every file at once let a small/fast upload
  // finish (and insert) before a large/slow one started earlier — the
  // pictures landed out of order. Chain the files through one promise so
  // they upload and insert strictly in the order they were pasted, each at
  // the caret the previous insert left behind.
  const imageQueue = useRef<Promise<void>>(Promise.resolve());
  const queueImageFiles = (files: File[]) => {
    if (!onImageFile) return;
    saveSelection();
    for (const f of files) {
      imageQueue.current = imageQueue.current
        .then(() => onImageFile(f))
        .catch(() => { /* the caller has already reported the failure */ });
    }
  };

  // Escape/Delete/Backspace for a selected picture. Runs on the wrapper
  // div (not the contentEditable): typing in the Caption box (or picking a
  // Font) must never delete the image.
  const onImgEscapeOrDelete = (e: React.KeyboardEvent) => {
    const t = e.target as HTMLElement;
    if (t.tagName === 'INPUT' || t.tagName === 'SELECT' || t.tagName === 'TEXTAREA') return;
    // A real Escape/Delete with the picture focused targets the IMG itself
    // (contentEditable swallows the synthetic events used earlier, but real
    // keys also land on the IMG). Allow those too.
    const onSelectedImg = t.tagName === 'IMG' && selectedImg === t;
    if (e.key === 'Escape' && (selectedImg || onSelectedImg)) {
      selectImage(null);
      // Keep focus in the editor so the modal Escape handler does not also
      // close the whole dialog on the same keypress.
      ref.current?.focus();
      return;
    }
    if ((e.key === 'Delete' || e.key === 'Backspace') && (selectedImg || onSelectedImg)) {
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
        // Restore the caret saved before the file picker / upload stole
        // focus. Without this the insert lands at the paragraph start (or
        // the top of the editor) whenever the picker opened first — the
        // toolbar "Insert image" flow. Paste/drop keeps the live caret, and
        // restoreSavedSelection only applies a range still inside the
        // editor, so this is a no-op in that case.
        restoreSavedSelection();
        document.execCommand('insertHTML', false, html);
        // A picture dropped into a numbered list item is parked between the two
        // list halves in the saved/preview/live body (normalizeListsWithFigures).
        // Apply the same split to the live DOM so Editor shows what Preview and
        // the reader show, then put the caret after the parked figure.
        const root = ref.current;
        if (root && root.querySelector('li figure, li img')) {
          const before = root.innerHTML;
          const after = normalizeListsWithFigures(before);
          if (after !== before) {
            root.innerHTML = after;
            const figs = root.querySelectorAll('figure');
            const fig = figs[figs.length - 1] as HTMLElement | undefined;
            let target = fig?.nextElementSibling as HTMLElement | null;
            if (target && (target.tagName === 'OL' || target.tagName === 'UL')) {
              target = target.querySelector(':scope > li') as HTMLElement | null;
            }
            const sel = window.getSelection();
            if (sel && target) {
              root.focus();
              const range = document.createRange();
              range.selectNodeContents(target);
              range.collapse(true);
              sel.removeAllRanges();
              sel.addRange(range);
            }
          }
        }
        saveSelection();
        emit();
      },
    };
    return () => {
      apiRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [apiRef]);

  return (
    <div ref={wrapRef} className="relative border border-gray-300 rounded-lg focus-within:border-blue-400 bg-white" onKeyDown={onImgEscapeOrDelete}>
      <div className="sticky top-0 z-10 flex items-center gap-0.5 flex-wrap px-1.5 py-1 border-b border-gray-200 bg-gray-50 rounded-t-lg">
        <ToolBtn label={<b>B</b>} title="Bold" onClick={() => cmd('bold')} />
        <ToolBtn label={<i>I</i>} title="Italic" onClick={() => cmd('italic')} />
        <ToolBtn label={<u>U</u>} title="Underline" onClick={() => cmd('underline')} />
        <ToolBtn label={<s>S</s>} title="Strikethrough" onClick={() => cmd('strikeThrough')} />
        <span className="w-px h-5 bg-gray-200 mx-1" />
        <ToolBtn label="H2" title="Heading 2" onClick={() => cmd('formatBlock', '<h2>')} />
        <ToolBtn label="H3" title="Heading 3" onClick={() => cmd('formatBlock', '<h3>')} />
        <ToolBtn label="¶" title="Normal text" onClick={() => cmd('formatBlock', '<p>')} />

        {links || emoji ? (
          <>
            <span className="w-px h-5 bg-gray-200 mx-1" />
            {links ? (
            <div className="relative" onMouseDown={(e) => e.stopPropagation()}>
              <ToolBtn
                label="🔗 Link"
                title="Link — select text, then add a web address"
                onClick={() => { saveSelection(); setLinkOpen((v) => !v); setEmojiOpen(false); setPaletteOpen(false); }}
              />
              {linkOpen ? (
                <div role="dialog" aria-label="Add link" className="absolute left-0 top-full z-30 mt-1 w-[280px] rounded-xl border border-gray-200 bg-white p-2.5 shadow-lg">
                  <label className="mb-1 block text-[11px] font-medium text-gray-600" htmlFor="manual-link-url">Web address (https://…)</label>
                  <input
                    id="manual-link-url"
                    type="url"
                    value={linkUrl}
                    placeholder="https://example.com/page"
                    onChange={(e) => setLinkUrl(e.target.value)}
                    onMouseDown={(e) => e.stopPropagation()}
                    onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); insertLink(linkUrl); } }}
                    className="w-full rounded border border-gray-300 px-2 py-1.5 text-sm"
                  />
                  <div className="mt-2 flex items-center justify-between">
                    <button type="button" onMouseDown={(e) => e.preventDefault()} onClick={removeLink} className="rounded px-2 py-1 text-xs text-gray-600 hover:bg-gray-100">Remove link</button>
                    <div className="flex gap-1">
                      <button type="button" onMouseDown={(e) => e.preventDefault()} onClick={() => setLinkOpen(false)} className="rounded px-2 py-1 text-xs text-gray-600 hover:bg-gray-100">Cancel</button>
                      <button type="button" onMouseDown={(e) => e.preventDefault()} onClick={() => insertLink(linkUrl)} className="rounded bg-blue-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-blue-700">Add link</button>
                    </div>
                  </div>
                  <p className="mt-1.5 text-[11px] leading-tight text-gray-400">Tip: select text first — it becomes the link. No selection? The address becomes the link.</p>
                </div>
              ) : null}
            </div>
            ) : null}
            {emoji ? (
            <div className="relative" onMouseDown={(e) => e.stopPropagation()}>
              <ToolBtn
                label="😀"
                title="Emoji — click to insert at the caret"
                onClick={() => { saveSelection(); setEmojiOpen((v) => !v); setLinkOpen(false); setPaletteOpen(false); }}
              />
              {emojiOpen ? (
                <div role="dialog" aria-label="Emoji" className="absolute left-0 top-full z-30 mt-1 w-[300px] rounded-xl border border-gray-200 bg-white p-2.5 shadow-lg">
                  <input
                    type="search"
                    aria-label="Search emoji"
                    placeholder="🔍 Search emoji — e.g. money, ကား, link"
                    value={emojiQuery}
                    onChange={(e) => setEmojiQuery(e.target.value)}
                    onMouseDown={(e) => e.stopPropagation()}
                    onKeyDown={(e) => e.stopPropagation()}
                    className="mb-2 w-full rounded border border-gray-300 px-2 py-1.5 text-sm"
                  />
                  <div className="max-h-[240px] overflow-y-auto">
                    {(() => {
                      const q = emojiQuery.trim().toLowerCase();
                      const hits = q ? EMOJIS.filter((e) => `${e.ch} ${e.name} ${e.kw}`.toLowerCase().includes(q)) : EMOJIS;
                      if (!hits.length) return <p className="px-1 py-3 text-center text-xs text-gray-400">No emoji found for “{emojiQuery}” — try English or Myanmar words.</p>;
                      return (
                        <div className="grid grid-cols-8 gap-1">
                          {hits.map((e) => (
                            <button
                              key={e.ch + e.name}
                              type="button"
                              title={e.name}
                              aria-label={`Insert ${e.name}`}
                              onMouseDown={(e2) => e2.preventDefault()}
                              onClick={() => insertEmoji(e.ch)}
                              className="rounded px-1 py-1 text-lg leading-none hover:bg-gray-100"
                            >{e.ch}</button>
                          ))}
                        </div>
                      );
                    })()}
                  </div>
                  <p className="mt-1.5 px-0.5 text-[11px] leading-tight text-gray-400">
                    {emojiQuery.trim() ? `${EMOJIS.filter((e) => `${e.ch} ${e.name} ${e.kw}`.toLowerCase().includes(emojiQuery.trim().toLowerCase())).length} found` : `${EMOJIS.length} emoji — click to insert at the caret.`}
                  </p>
                </div>
              ) : null}
            </div>
            ) : null}
          </>
        ) : null}
        {fonts || colors || fontSizes ? (
          <>
            <span className="w-px h-5 bg-gray-200 mx-1" />
            {fonts ? (
            <select
              aria-label="Font"
              title="အရင် စာကို ရွေးပါ — ရွေးထားသော စာပိုက်၏ Font ကို ပြောင်းရန်"
              defaultValue=""
              className="rounded border border-gray-300 px-1 py-1 text-sm bg-white text-gray-700"
              onMouseDown={(e) => e.stopPropagation()}
              onChange={(e) => {
                if (e.target.value) applyFont(e.target.value);
                e.target.value = '';
              }}
            >
              <option value="">Aa Font…</option>
              {MANUAL_FONTS.map((f) => (
                <option key={f.value} value={f.value} style={{ fontFamily: f.value }}>
                  {f.label}
                </option>
              ))}
            </select>
            ) : null}
            {fontSizes ? (
            <select
              aria-label="Font size"
              title="Select text first, then pick a font size"
              defaultValue=""
              className="rounded border border-gray-300 px-1 py-1 text-sm bg-white text-gray-700"
              onMouseDown={(e) => e.stopPropagation()}
              onChange={(e) => {
                if (e.target.value) applyFontSize(e.target.value);
                e.target.value = '';
              }}
            >
              <option value="">A Size…</option>
              {FONT_SIZES.map((s) => (
                <option key={s.value} value={s.value}>
                  {s.label}
                </option>
              ))}
            </select>
            ) : null}
            {colors ? (
            <div className="relative" onMouseDown={(e) => e.stopPropagation()}>
              <button
                type="button"
                aria-label="Color"
                aria-haspopup="true"
                aria-expanded={paletteOpen}
                title="Color — select text first, then pick a color"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => { saveSelection(); setPaletteOpen((v) => !v); }}
                className="flex items-center gap-1.5 rounded border border-gray-300 bg-white px-2 py-1 text-sm text-gray-700 hover:bg-gray-50 active:bg-gray-100"
              >
                <span
                  aria-hidden="true"
                  className="inline-block h-3.5 w-3.5 rounded-full ring-1 ring-black/15"
                  style={{ backgroundColor: activeColor }}
                />
                <span className="font-medium">Color</span>
                <span aria-hidden="true" className="text-[10px] text-gray-400">▼</span>
              </button>
              {paletteOpen ? (
                <div
                  role="dialog"
                  aria-label="Color palette"
                  className="absolute left-0 top-full z-30 mt-1 w-[220px] rounded-xl border border-gray-200 bg-white p-2.5 shadow-lg"
                >
                  <p className="mb-2 px-0.5 text-[11px] leading-tight text-gray-500">
                    Select text first, then pick a color.
                  </p>
                  <div className="grid grid-cols-7 gap-1.5">
                    {FONT_COLORS.map((c) => {
                      const active = c.value === activeColor;
                      return (
                        <button
                          key={c.value}
                          type="button"
                          title={`${c.label} · ${c.value}`}
                          aria-label={`${c.label} ${c.value}${active ? ' (active)' : ''}`}
                          aria-pressed={active}
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => {
                            applyColor(c.value);
                            setPaletteOpen(false);
                          }}
                          className={
                            'h-6 w-6 rounded-full ring-1 ring-black/10 transition hover:scale-110 hover:ring-2 hover:ring-blue-500 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 ' +
                            (active ? 'ring-2 ring-blue-600 ring-offset-1' : '')
                          }
                          style={{ backgroundColor: c.value }}
                        />
                      );
                    })}
                  </div>
                  <div className="mt-2 flex items-center justify-between border-t border-gray-100 pt-2">
                    <span className="flex items-center gap-1.5 text-xs text-gray-600">
                      <span
                        aria-hidden="true"
                        className="inline-block h-3.5 w-3.5 rounded-full ring-1 ring-black/15"
                        style={{ backgroundColor: activeColor }}
                      />
                      <span className="tabular-nums">{activeColor}</span>
                    </span>
                    <button
                      type="button"
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => {
                        applyColor('#374151');
                        setPaletteOpen(false);
                      }}
                      className="rounded px-2 py-1 text-xs text-gray-600 hover:bg-gray-100"
                    >
                      Clear
                    </button>
                  </div>
                </div>
              ) : null}
            </div>
            ) : null}
          </>
        ) : null}
        <span className="w-px h-5 bg-gray-200 mx-1" />
        <ToolBtn label="•—" title="Bullet list" onClick={() => cmd('insertUnorderedList')} />
        <ToolBtn label="1—" title="Numbered list" onClick={() => cmd('insertOrderedList')} />
        <span className="w-px h-5 bg-gray-200 mx-1" />
        <ToolBtn label="⇤" title="Align left" onClick={() => cmd('justifyLeft')} />
        <ToolBtn label="⇆" title="Align center" onClick={() => cmd('justifyCenter')} />
        <ToolBtn label="⇥" title="Align right" onClick={() => cmd('justifyRight')} />
        <ToolBtn label="☰" title="Justify" onClick={() => cmd('justifyFull')} />
        {insertImage && onImageFile ? (
          <>
            <span className="w-px h-5 bg-gray-200 mx-1" />
            <input
              ref={imageInputRef}
              type="file"
              accept="image/png,image/jpeg,image/gif,image/webp"
              className="hidden"
              aria-label="Insert image file"
              onChange={(e) => {
                const f = e.target.files?.[0];
                e.target.value = '';
                if (f) queueImageFiles([f]);
              }}
            />
            <ToolBtn label="🖼" title="Insert image" onClick={openImagePicker} />
          </>
        ) : null}
        <span className="w-px h-5 bg-gray-200 mx-1" />
        <ToolBtn label="↺" title="Undo" onClick={() => cmd('undo')} />
        <ToolBtn label="↻" title="Redo" onClick={() => cmd('redo')} />
        {tables ? (
          <>
            <span className="w-px h-5 bg-gray-200 mx-1" />
            <div className="relative" onMouseDown={(e) => e.stopPropagation()}>
              <ToolBtn
                label="▦ Table"
                title="Insert a table at the caret (with header rows and merges)"
                onClick={() => { saveSelection(); setTableOpen((v) => !v); setLinkOpen(false); setEmojiOpen(false); setPaletteOpen(false); }}
              />
              {tableOpen ? (
                <div role="dialog" aria-label="Insert table" className="absolute right-0 top-full z-30 mt-1 w-[300px] rounded-xl border border-gray-200 bg-white p-2.5 shadow-lg">
                  <div className="grid grid-cols-3 gap-2">
                    <label className="block">
                      <span className="mb-1 block text-[11px] font-medium text-gray-600">Rows</span>
                      <input
                        id="manual-table-rows"
                        type="number"
                        min={1}
                        max={20}
                        value={tableRows}
                        onChange={(e) => setTableSize(Number(e.target.value), tableCols)}
                        onMouseDown={(e) => e.stopPropagation()}
                        className="w-full rounded border border-gray-300 px-2 py-1.5 text-sm"
                      />
                    </label>
                    <label className="block">
                      <span className="mb-1 block text-[11px] font-medium text-gray-600">Columns</span>
                      <input
                        id="manual-table-cols"
                        type="number"
                        min={1}
                        max={10}
                        value={tableCols}
                        onChange={(e) => setTableSize(tableRows, Number(e.target.value))}
                        onMouseDown={(e) => e.stopPropagation()}
                        className="w-full rounded border border-gray-300 px-2 py-1.5 text-sm"
                      />
                    </label>
                    <label className="block">
                      <span className="mb-1 block text-[11px] font-medium text-gray-600">Header rows</span>
                      <input
                        id="manual-table-header-rows"
                        type="number"
                        min={0}
                        max={tableRows}
                        value={tableHeaderRows}
                        onChange={(e) => setTableHeaderRows(clampInt(Number(e.target.value), 0, tableRows))}
                        onMouseDown={(e) => e.stopPropagation()}
                        className="w-full rounded border border-gray-300 px-2 py-1.5 text-sm"
                      />
                    </label>
                  </div>
                  <div className="mt-2">
                    <div className="mb-1 flex items-center justify-between gap-1">
                      <span className="text-[11px] font-medium text-gray-600">Merge header/cells — click first, then last</span>
                      <button
                        type="button"
                        disabled={tableMerges.length === 0}
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => { setTableMerges([]); setTableAnchor(null); setTableFocus(null); }}
                        className="text-[11px] text-blue-600 hover:underline disabled:opacity-40"
                      >
                        Reset
                      </button>
                    </div>
                    <div className="max-h-40 overflow-auto rounded-lg border border-gray-200 p-1">
                      <table className="border-collapse">
                        <tbody>
                          {Array.from({ length: tableRows }, (_, r) => (
                            <tr key={r}>
                              {Array.from({ length: tableCols }, (_, c) => {
                                const m = mergeAt(r, c);
                                if (m && (m.r1 !== r || m.c1 !== c)) return null;
                                const cs = m ? m.c2 - m.c1 + 1 : 1;
                                const rs = m ? m.r2 - m.r1 + 1 : 1;
                                const inSel = !!tableRect && r >= tableRect.r1 && r <= tableRect.r2 && c >= tableRect.c1 && c <= tableRect.c2;
                                const isHeader = r < tableHeaderRows;
                                return (
                                  <td key={c} colSpan={cs} rowSpan={rs} className="p-0">
                                    <button
                                      type="button"
                                      disabled={!!m}
                                      title={m ? 'Merged cell' : `Row ${r + 1}, Column ${c + 1}`}
                                      onMouseDown={(e) => e.preventDefault()}
                                      onClick={() => pickTableCell(r, c)}
                                      className={`h-5 w-6 border text-[10px] ${inSel ? 'border-blue-600 bg-blue-600 text-white' : isHeader ? 'border-gray-300 bg-gray-100 text-gray-500' : 'border-gray-200 bg-white text-gray-400 hover:bg-blue-50'}`}
                                    >
                                      {m ? '▦' : ''}
                                    </button>
                                  </td>
                                );
                              })}
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                    <div className="mt-1.5 flex items-center justify-between gap-2">
                      <span className="text-[11px] text-gray-500">
                        {tableMerges.length ? `${tableMerges.length} merged` : 'No merge'}
                      </span>
                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          disabled={tableMerges.length === 0}
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => { setTableMerges((prev) => prev.slice(0, -1)); setTableAnchor(null); setTableFocus(null); }}
                          className="rounded px-2 py-1 text-xs text-gray-600 hover:bg-gray-100 disabled:opacity-40"
                        >
                          Undo
                        </button>
                        <button
                          type="button"
                          disabled={!canMergeTable}
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={mergeSelectedCells}
                          className="rounded bg-gray-900 px-2 py-1 text-xs font-medium text-white disabled:opacity-40"
                        >
                          Merge selected
                        </button>
                      </div>
                    </div>
                  </div>
                  <div className="mt-2 flex items-center justify-end gap-1">
                    <button type="button" onMouseDown={(e) => e.preventDefault()} onClick={() => setTableOpen(false)} className="rounded px-2 py-1 text-xs text-gray-600 hover:bg-gray-100">Cancel</button>
                    <button type="button" onMouseDown={(e) => e.preventDefault()} onClick={insertTable} className="rounded bg-blue-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-blue-700">Insert</button>
                  </div>
                </div>
              ) : null}
            </div>
          </>
        ) : null}
      </div>
      {tables && activeCell ? (
        <div className="border-b border-emerald-100 bg-emerald-50 px-2 py-1.5 text-xs text-gray-700 max-sm:sticky max-sm:top-0 max-sm:z-20" aria-label="Table tools">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="shrink-0 font-medium text-emerald-800">▦ Table</span>
            <ToolBtn label="+ Row ↑" title="ဒီအတန်း အပေါ် အတန်းအသစ် ထည့်ရန်" onClick={() => addTableRow('above')} />
            <ToolBtn label="+ Row ↓" title="ဒီအတန်း အောက် အတန်းအသစ် ထည့်ရန်" onClick={() => addTableRow('below')} />
            <ToolBtn label="+ Col ←" title="ဒီကော်လံ ဘယ်ဘက် ကော်လံအသစ် ထည့်ရန်" onClick={() => addTableColumn('left')} />
            <ToolBtn label="+ Col →" title="ဒီကော်လံ ညာဘက် ကော်လံအသစ် ထည့်ရန်" onClick={() => addTableColumn('right')} />
            <span className="text-[11px] text-emerald-900/70">Cell ကို နှိပ်ပြီး row / column တိုးပါ · ရွေးထားတဲ့ cell ရဲ့ ↔ မျဉ်း / ↕ မျဉ်းကို ဆွဲပြီး Column အကျယ် / Row အမြင့် ပြောင်းပါ</span>
          </div>
        </div>
      ) : null}
      {selectedImg ? (
        <div className="border-b border-blue-100 bg-blue-50 px-3 py-2.5 text-xs text-gray-700 max-sm:sticky max-sm:top-0 max-sm:z-20" aria-label="ပုံ ကိရိယာများ">
          <div className="rounded-lg border border-blue-200 bg-white p-2.5 shadow-sm">
            <div className="flex items-center gap-2">
              <span className="inline-flex shrink-0 items-center gap-1 rounded-md bg-blue-50 px-2 py-1 font-semibold text-blue-800 ring-1 ring-blue-200">🖼 ပုံ</span>
              <input
                key={selectedImg.dataset.srcPath ?? selectedImg.src}
                type="text"
                defaultValue={selectedImg.alt || selectedImg.closest('figure')?.querySelector('figcaption')?.textContent || ''}
                placeholder="ပုံအောက် Caption စာ (ဥပမာ: QR Code)"
                aria-label="Caption"
                className="min-w-0 flex-1 rounded-md border border-gray-300 bg-white px-2.5 py-1.5 text-sm text-gray-800 placeholder:text-gray-400 focus:border-blue-400 focus:outline-none focus:ring-2 focus:ring-blue-100"
                onMouseDown={(e) => e.stopPropagation()}
                onChange={(e) => setCaption(e.target.value)}
              />
              <button
                type="button"
                title="ပုံ ရွေးချယ်မှုကို ပိတ်ရန် (Escape လည်း ရသည်)"
                aria-label="ပုံ ရွေးချယ်မှု ပိတ်ရန်"
                className="shrink-0 rounded-md p-1.5 text-gray-400 transition-colors hover:bg-gray-100 hover:text-gray-700"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => selectImage(null)}
              >
                ✕
              </button>
            </div>
            <div className="mt-2.5 flex flex-wrap items-center gap-x-3 gap-y-2 border-t border-blue-100 pt-2.5">
              <div className="flex items-center gap-1.5">
                <span className="shrink-0 font-medium text-gray-600">ပုံနေရာ</span>
                <div className="inline-flex overflow-hidden rounded-md border border-blue-200 bg-white" role="group" aria-label="ပုံ တည်နေရာ">
                  {([
                    { key: 'left' as const, label: '⬅ ဘယ်', title: 'ပုံကို ဘယ်ဘက်မှာ ထားပြီး စာကို ပုံဘေးမှာ ရိုက်ရန်' },
                    { key: 'center' as const, label: '⬌ အလယ်', title: 'ပုံကို အလယ်မှာ ထားရန်' },
                    { key: 'right' as const, label: 'ညာ ➡', title: 'ပုံကို ညာဘက်မှာ ထားပြီး စာကို ပုံဘေးမှာ ရိုက်ရန်' },
                  ]).map((b) => (
                    <button
                      key={b.key}
                      type="button"
                      aria-pressed={selectedFloat === b.key}
                      title={b.title}
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => (b.key === 'center' ? setFloat(null) : setFloat(b.key))}
                      className={`border-r border-blue-200 px-2.5 py-1.5 text-xs font-medium transition-colors last:border-r-0 ${selectedFloat === b.key ? 'bg-blue-600 text-white shadow-sm' : 'bg-white text-blue-800 hover:bg-blue-50'}`}
                    >
                      {b.label}
                    </button>
                  ))}
                </div>
              </div>
              <span className="hidden h-5 w-px bg-blue-100 sm:inline-block" />
              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  title="ပုံဘေးမှာ စာရိုက်ရန် စာပိုဒ်ကို ဖွင့်ပြီး စာရိုက်နိုင်အောင် လုပ်ရန်"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={startBesideText}
                  className="inline-flex items-center gap-1.5 rounded-md bg-blue-600 px-2.5 py-1.5 text-xs font-semibold text-white shadow-sm transition-colors hover:bg-blue-700 active:bg-blue-800"
                >
                  ✍ ပုံဘေးမှာ စာရိုက်ရန်
                </button>
                <button
                  type="button"
                  title="ပုံအောက်၌ စာအသစ် ပြန်စရန် — ပုံဘေးတွင် ပတ်နေသော စာကို ပုံအောက်သို့ ဆင်းစေရန်"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={restartTextBelow}
                  className="inline-flex items-center gap-1 rounded-md border border-blue-200 bg-white px-2.5 py-1.5 text-xs font-medium text-blue-800 transition-colors hover:bg-blue-50"
                >
                  ⏎ ပုံအောက် စာရိုက်ရန်
                </button>
              </div>
            </div>
            <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-2">
              <div className="flex items-center gap-2">
                <span className="shrink-0 font-medium text-gray-600">အကျယ်</span>
                <input
                  type="range"
                  min={10}
                  max={100}
                  step={5}
                  value={currentWidth()}
                  aria-label="Image width percent"
                  className="w-28 accent-blue-600 sm:w-36"
                  onMouseDown={(e) => e.stopPropagation()}
                  onChange={(e) => setWidth(Number(e.target.value))}
                />
                <span className="w-11 rounded-md bg-blue-50 px-1.5 py-1 text-center font-semibold tabular-nums text-blue-800 ring-1 ring-blue-200">{currentWidth()}%</span>
                <button
                  type="button"
                  title="အပြည့် အကျယ် 100% ပြန်ထားရန်"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => setWidth(100)}
                  className="rounded-md border border-blue-200 bg-white px-2 py-1 text-xs font-medium text-blue-800 transition-colors hover:bg-blue-50"
                >
                  အပြည့်
                </button>
              </div>
              <span className="hidden h-5 w-px bg-blue-100 sm:inline-block" />
              <button
                type="button"
                title="ပုံကို ဖျက်ရန်"
                onMouseDown={(e) => e.preventDefault()}
                onClick={deleteImage}
                className="ml-auto inline-flex items-center gap-1 rounded-md border border-red-200 bg-white px-2.5 py-1.5 text-xs font-medium text-red-600 transition-colors hover:bg-red-50"
              >
                🗑 ဖျက်ရန်
              </button>
            </div>
            <p className="mt-2 hidden items-start gap-1.5 text-[11px] leading-relaxed text-gray-500 sm:flex">
              <span aria-hidden="true">💡</span>
              <span><b className="font-medium text-blue-800">✍ ပုံဘေးမှာ စာရိုက်ရန်</b> ကို နှိပ်ရင် caret ကို ပုံဘေးမှာ ထားပေးမည်။ <b className="font-medium text-blue-800">⏎ ပုံအောက်</b> ကို နှိပ်ရင် စာက ပုံအောက်မှာ ဆင်းမည်။</span>
            </p>
          </div>
        </div>
      ) : null}
      <div
        ref={ref}
        contentEditable
        suppressContentEditableWarning
        role="textbox"
        aria-multiline="true"
        className="px-3 py-2 rich-content text-[15px] leading-7 text-gray-800 outline-none [&_img]:my-3 [&_figure_img]:my-0 [&_img]:max-w-full [&_img]:rounded-lg [&_img]:ring-1 [&_img]:ring-gray-200 [overflow-wrap:anywhere]"
        style={{ minHeight, maxHeight: '60vh', overflowY: 'auto' }}
        onPaste={(e) => {
          if (!onImageFile) return;
          const files = imageFilesFrom(e.clipboardData);
          if (!files.length) return;
          e.preventDefault();
          queueImageFiles(files);
        }}
        onDragOver={(e) => { if (onImageFile) e.preventDefault(); }}
        onDrop={(e) => {
          if (!onImageFile) return;
          const files = imageFilesFrom(e.dataTransfer);
          if (!files.length) return;
          e.preventDefault();
          // A dropped picture belongs where the pointer is, not at the old caret.
          const doc = document as Document & { caretRangeFromPoint?: (x: number, y: number) => Range | null };
          const range = doc.caretRangeFromPoint?.(e.clientX, e.clientY) ?? null;
          if (range && ref.current?.contains(range.startContainer)) {
            const sel = window.getSelection();
            sel?.removeAllRanges();
            sel?.addRange(range);
          }
          queueImageFiles(files);
        }}
        onScroll={() => placeTableBox(activeCell)}
        onInput={() => {
          const root = ref.current;
          if (root) {
            for (const p of Array.from(root.querySelectorAll('p[data-below-hint], p[data-beside-hint]'))) {
              if (p.textContent?.trim()) {
                p.removeAttribute('data-below-hint');
                p.removeAttribute('data-beside-hint');
              }
            }
          }
          placeTableBox(activeCell);
          saveSelection();
          emit();
        }}
        onBlur={emit}
        onMouseUp={saveSelection}
        onKeyUp={saveSelection}
        onClick={(e) => {
          const img = (e.target as HTMLElement).closest('img') as HTMLImageElement | null;
          selectImage(img);
        }}
        onKeyDown={onImgKeyDown}
      />
      {tables && activeCell && tableBox ? (
        <>
          <div
            role="separator"
            aria-label="Resize column"
            title="ဆွဲပြီး Column အကျယ် ပြောင်းပါ"
            onPointerDown={startTableColResize}
            onMouseDown={(e) => e.preventDefault()}
            className="group absolute z-[9] w-3 -translate-x-1/2 cursor-col-resize touch-none"
            style={{ left: tableBox.left + tableBox.width, top: tableBox.top, height: tableBox.height }}
          >
            <span className="pointer-events-none absolute inset-y-0 left-1/2 w-[3px] -translate-x-1/2 rounded-full bg-blue-400/60 transition-colors group-hover:bg-blue-600 group-active:bg-blue-700" />
            <span className="pointer-events-none absolute left-1/2 top-1/2 flex h-4 w-4 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full border border-blue-500 bg-white text-[9px] font-bold text-blue-600 shadow-sm">↔</span>
          </div>
          <div
            role="separator"
            aria-label="Resize row"
            title="ဆွဲပြီး Row အမြင့် ပြောင်းပါ"
            onPointerDown={startTableRowResize}
            onMouseDown={(e) => e.preventDefault()}
            className="group absolute z-[9] h-3 -translate-y-1/2 cursor-row-resize touch-none"
            style={{ left: tableBox.left, top: tableBox.top + tableBox.height, width: tableBox.width }}
          >
            <span className="pointer-events-none absolute inset-x-0 top-1/2 h-[3px] -translate-y-1/2 rounded-full bg-blue-400/60 transition-colors group-hover:bg-blue-600 group-active:bg-blue-700" />
            <span className="pointer-events-none absolute left-1/2 top-1/2 flex h-4 w-4 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full border border-blue-500 bg-white text-[9px] font-bold text-blue-600 shadow-sm">↕</span>
          </div>
        </>
      ) : null}
    </div>
  );
}
