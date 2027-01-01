export type EditorIconName =
  | 'moon'
  | 'sun'
  | 'info'
  | 'history'
  | 'camera'
  | 'eye'
  | 'edit'
  | 'reload'
  | 'download'
  | 'more'
  | 'close'
  | 'undo'
  | 'redo'
  | 'bulletList'
  | 'orderedList'
  | 'quote'
  | 'link'
  | 'table'
  | 'image'
  | 'help'
  | 'clearFormat'
  | 'plus'
  | 'chevronDown'
  | 'compact'
  | 'check'
  | 'wrapLeft'
  | 'wrapRight'
  | 'wrapCenter'
  | 'wrapBlock';

/**
 * One small stroke-icon set for the editor top bar and ribbon. Stroke-based
 * 16px icons keep the same weight on every OS and replace emoji glyphs.
 */
export function EditorIcon({ name, size = 16 }: { name: EditorIconName; size?: number }) {
  const common = {
    width: size,
    height: size,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.8,
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
    'aria-hidden': true,
    focusable: 'false' as const,
    style: { flex: 'none', display: 'block' },
  };

  switch (name) {
    case 'moon':
      return (
        <svg {...common}>
          <path d="M20.5 14.5A8.5 8.5 0 0 1 9.5 3.5a7 7 0 1 0 11 11Z" />
        </svg>
      );
    case 'sun':
      return (
        <svg {...common}>
          <circle cx="12" cy="12" r="4" />
          <path d="M12 2.5v2M12 19.5v2M4.6 4.6l1.4 1.4M18 18l1.4 1.4M2.5 12h2M19.5 12h2M4.6 19.4 6 18M18 6l1.4-1.4" />
        </svg>
      );
    case 'info':
      return (
        <svg {...common}>
          <circle cx="12" cy="12" r="9" />
          <path d="M12 11v6" />
          <circle cx="12" cy="7.6" r="0.9" fill="currentColor" stroke="none" />
        </svg>
      );
    case 'history':
      return (
        <svg {...common}>
          <path d="M3.5 12a8.5 8.5 0 1 0 2.6-6.1" />
          <path d="M3.5 4.2v4.4H8" />
          <path d="M12 7.5V12l3 2" />
        </svg>
      );
    case 'camera':
      return (
        <svg {...common}>
          <path d="M4 8h3l1.5-2h7L17 8h3a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V9a1 1 0 0 1 1-1Z" />
          <circle cx="12" cy="13.5" r="3.2" />
        </svg>
      );
    case 'eye':
      return (
        <svg {...common}>
          <path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12Z" />
          <circle cx="12" cy="12" r="2.8" />
        </svg>
      );
    case 'edit':
      return (
        <svg {...common}>
          <path d="M4 20l1-4L16.5 4.5a2.1 2.1 0 0 1 3 3L8 19l-4 1Z" />
          <path d="M14 7l3 3" />
        </svg>
      );
    case 'reload':
      return (
        <svg {...common}>
          <path d="M20 12a8 8 0 1 1-2.4-5.6" />
          <path d="M20 4v5h-5" />
        </svg>
      );
    case 'download':
      return (
        <svg {...common}>
          <path d="M12 3v12" />
          <path d="M7 10l5 5 5-5" />
          <path d="M4 20h16" />
        </svg>
      );
    case 'more':
      return (
        <svg {...common}>
          <circle cx="5" cy="12" r="1.6" fill="currentColor" stroke="none" />
          <circle cx="12" cy="12" r="1.6" fill="currentColor" stroke="none" />
          <circle cx="19" cy="12" r="1.6" fill="currentColor" stroke="none" />
        </svg>
      );
    case 'close':
      return (
        <svg {...common}>
          <path d="M6 6l12 12M18 6 6 18" />
        </svg>
      );
    case 'undo':
      return (
        <svg {...common}>
          <path d="M8 7 3 12l5 5" />
          <path d="M3 12h10a7 7 0 0 1 7 7" />
        </svg>
      );
    case 'redo':
      return (
        <svg {...common}>
          <path d="M16 7l5 5-5 5" />
          <path d="M21 12H11a7 7 0 0 0-7 7" />
        </svg>
      );
    case 'bulletList':
      return (
        <svg {...common}>
          <path d="M9 6h11M9 12h11M9 18h11" />
          <circle cx="4" cy="6" r="1.3" fill="currentColor" stroke="none" />
          <circle cx="4" cy="12" r="1.3" fill="currentColor" stroke="none" />
          <circle cx="4" cy="18" r="1.3" fill="currentColor" stroke="none" />
        </svg>
      );
    case 'orderedList':
      return (
        <svg {...common}>
          <path d="M10 6h10M10 12h10M10 18h10" />
          <path d="M4 4.5h1v4" />
          <path d="M4 10.5h2v1l-2 2h2" />
          <path d="M4 16.5h1.6a1 1 0 0 1 1 1v.1a1 1 0 0 1-1 1H4h1.6a1 1 0 0 1 1 1v.1a1 1 0 0 1-1 1H4" />
        </svg>
      );
    case 'quote':
      return (
        <svg {...common}>
          <path d="M10 11H6a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h3a1 1 0 0 1 1 1v6c0 2-1 3.4-3.4 4" />
          <path d="M19 11h-4a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h3a1 1 0 0 1 1 1v6c0 2-1 3.4-3.4 4" />
        </svg>
      );
    case 'link':
      return (
        <svg {...common}>
          <path d="M10 13a5 5 0 0 0 7.1 0l2-2a5 5 0 0 0-7.1-7.1l-1 1" />
          <path d="M14 11a5 5 0 0 0-7.1 0l-2 2A5 5 0 0 0 12 20.1l1-1" />
        </svg>
      );
    case 'table':
      return (
        <svg {...common}>
          <rect x="3" y="4" width="18" height="16" rx="2" />
          <path d="M3 10h18M3 15h18M9 4v16M15 4v16" />
        </svg>
      );
    case 'image':
      return (
        <svg {...common}>
          <rect x="3" y="4" width="18" height="16" rx="2" />
          <circle cx="8.5" cy="9.5" r="1.5" />
          <path d="M21 16l-5-5-9 9" />
        </svg>
      );
    case 'help':
      return (
        <svg {...common}>
          <circle cx="12" cy="12" r="9" />
          <path d="M9.5 9.2a2.5 2.5 0 1 1 4.3 1.8c-.8.6-1.8 1.1-1.8 2.5" />
          <circle cx="12" cy="17" r="0.9" fill="currentColor" stroke="none" />
        </svg>
      );
    case 'clearFormat':
      return (
        <svg {...common}>
          <path d="M4 16l9-9 5 5-8 8H7l-3-4Z" />
          <path d="M12 20h8" />
        </svg>
      );
    case 'plus':
      return (
        <svg {...common}>
          <path d="M12 5v14M5 12h14" />
        </svg>
      );
    case 'chevronDown':
      return (
        <svg {...common}>
          <path d="M6 9l6 6 6-6" />
        </svg>
      );
    case 'compact':
      return (
        <svg {...common}>
          <path d="M4 4h16M4 20h16" />
          <path d="M9 8l3 3 3-3M9 16l3-3 3 3" />
        </svg>
      );
    case 'check':
      return (
        <svg {...common}>
          <path d="M5 12.5l4.5 4.5L19 7" />
        </svg>
      );
    case 'wrapLeft':
      return (
        <svg {...common}>
          <rect x="3" y="5" width="8" height="8" rx="1.5" />
          <path d="M14 6h7M14 10h7M14 14h7M4 18h16" />
        </svg>
      );
    case 'wrapRight':
      return (
        <svg {...common}>
          <rect x="13" y="5" width="8" height="8" rx="1.5" />
          <path d="M3 6h6M3 10h6M3 14h6M4 18h16" />
        </svg>
      );
    case 'wrapCenter':
      return (
        <svg {...common}>
          <rect x="8" y="3" width="8" height="7" rx="1.5" />
          <path d="M4 14h16M4 18h16" />
        </svg>
      );
    case 'wrapBlock':
      return (
        <svg {...common}>
          <rect x="3" y="3" width="11" height="7" rx="1.5" />
          <path d="M4 14h16M4 18h11" />
        </svg>
      );
  }
}
