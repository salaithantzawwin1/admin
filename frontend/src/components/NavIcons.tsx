import type { ReactNode } from 'react';

/**
 * The menu glyphs, as inline SVG.
 *
 * They used to be emoji, which made the rail depend on whatever the machine's
 * emoji font happened to draw: 🧑‍💼 (person + ZWJ + briefcase) is one compound
 * glyph on macOS, two overlapping figures on Segoe UI Emoji, and a tofu box on a
 * Linux box without colour emoji at all — and none of them line up the same way.
 * A 24×24 stroke icon is 24×24 everywhere, inherits the row's colour and needs
 * no font.
 *
 * Every glyph is drawn on the same grid: 24×24 box, no fill, 1.7 stroke, round
 * caps, and nothing outside a 3px margin, so the rail reads as one set.
 */
export type NavIconName =
  | 'dashboard'
  | 'fileText'
  | 'checkCircle'
  | 'transfer'
  | 'megaphone'
  | 'chat'
  | 'car'
  | 'door'
  | 'idCard'
  | 'truck'
  | 'cart'
  | 'clipboard'
  | 'mail'
  | 'receipt'
  | 'barChart'
  | 'cash'
  | 'wallet'
  | 'bank'
  | 'box'
  | 'tag'
  | 'wrench'
  | 'bus'
  | 'ship'
  | 'users'
  | 'building'
  | 'user'
  | 'lock'
  | 'gear'
  | 'history'
  | 'menu'
  | 'key'
  | 'power'
  | 'calendar'
  | 'download'
  | 'camera'
  | 'clock'
  | 'ban'
  | 'alert'
  | 'plus';

const glyphs: Record<NavIconName, ReactNode> = {
  dashboard: (
    <>
      <path d="M3 11l9-7 9 7" />
      <path d="M6 9.5V20h12V9.5" />
      <path d="M10 20v-5h4v5" />
    </>
  ),
  fileText: (
    <>
      <rect x="5" y="3" width="14" height="18" rx="2" />
      <path d="M9 8h6M9 12h6M9 16h4" />
    </>
  ),
  checkCircle: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="m8.5 12.4 2.4 2.4 4.6-5.2" />
    </>
  ),
  transfer: (
    <>
      <path d="M4 9h12" />
      <path d="m12 5 4 4-4 4" />
      <path d="M20 15H8" />
      <path d="m12 19-4-4 4-4" />
    </>
  ),
  megaphone: (
    <>
      <path d="M4 10v4" />
      <path d="M4 10h3l8-4v12l-8-4H4z" />
      <path d="M18 9a4 4 0 0 1 0 6" />
    </>
  ),
  chat: (
    <>
      <path d="M20 15a2 2 0 0 1-2 2H8l-4 3V6a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2z" />
    </>
  ),
  car: (
    <>
      <path d="M4 15v-2.6L6 8h12l2 4.4V15" />
      <path d="M3 15h18" />
      <circle cx="7.5" cy="17.6" r="1.6" />
      <circle cx="16.5" cy="17.6" r="1.6" />
    </>
  ),
  door: (
    <>
      <path d="M5 20V5a1 1 0 0 1 1-1h8a1 1 0 0 1 1 1v15" />
      <path d="M3 20h18" />
      <circle cx="11.6" cy="12" r=".9" />
    </>
  ),
  idCard: (
    <>
      <rect x="3" y="5" width="18" height="14" rx="2" />
      <circle cx="8.8" cy="11" r="2" />
      <path d="M5.2 16.6c.7-1.6 2-2.5 3.6-2.5s2.9.9 3.6 2.5" />
      <path d="M14.8 10.5h3.6M14.8 13.5h3.6" />
    </>
  ),
  truck: (
    <>
      <path d="M3 7h9v9H3z" />
      <path d="M12 11h4l4 3.4V16h-8" />
      <circle cx="6.5" cy="18" r="1.6" />
      <circle cx="17" cy="18" r="1.6" />
    </>
  ),
  cart: (
    <>
      <circle cx="9.5" cy="19" r="1.6" />
      <circle cx="17.5" cy="19" r="1.6" />
      <path d="M3 4h2.2l2.6 10.5h10" />
      <path d="M6.6 8.5h13.4l-1.6 4.5H8" />
    </>
  ),
  clipboard: (
    <>
      <rect x="5" y="4.5" width="14" height="16.5" rx="2" />
      <path d="M9 4.5v-1h6v1" />
      <path d="M9 10h6M9 13.5h6M9 17h4" />
    </>
  ),
  mail: (
    <>
      <rect x="3" y="5.5" width="18" height="13" rx="2" />
      <path d="m3.6 7 8.4 6 8.4-6" />
    </>
  ),
  receipt: (
    <>
      <path d="M6.5 3.5h11V21l-3-1.7-2.75 1.7L9 19.3 6.5 21z" />
      <path d="M9.5 8h5M9.5 12h5" />
    </>
  ),
  barChart: (
    <>
      <path d="M4 20h16" />
      <rect x="6" y="11" width="3.4" height="6" rx=".8" />
      <rect x="12" y="6" width="3.4" height="11" rx=".8" />
      <rect x="17" y="13.5" width="3.4" height="3.5" rx=".8" />
    </>
  ),
  cash: (
    <>
      <rect x="3" y="7" width="18" height="10" rx="2" />
      <circle cx="12" cy="12" r="2.4" />
      <path d="M6.4 12h.01M17.6 12h.01" />
    </>
  ),
  wallet: (
    <>
      <rect x="3.5" y="6" width="17" height="13" rx="2.5" />
      <path d="M3.5 10.5h17" />
      <circle cx="16" cy="15" r="1.2" />
    </>
  ),
  bank: (
    <>
      <path d="M3 10 12 4l9 6" />
      <path d="M5.5 10.5V18M9.5 10.5V18M14.5 10.5V18M18.5 10.5V18" />
      <path d="M3 21h18" />
    </>
  ),
  box: (
    <>
      <path d="M12 3.5 3.5 8v8L12 20.5 20.5 16V8z" />
      <path d="M3.5 8 12 12.5 20.5 8" />
      <path d="M12 12.5v8" />
    </>
  ),
  tag: (
    <>
      <path d="M3.5 11.5V5A1.5 1.5 0 0 1 5 3.5h6.5L21 13l-8 8z" />
      <circle cx="8" cy="8" r="1.3" />
    </>
  ),
  wrench: (
    <>
      <path d="M14.7 6.3a4 4 0 0 0 5.3 5.1L9.6 21.8a2.9 2.9 0 0 1-4.1-4.1z" />
      <path d="M14.9 6.1 17.9 3" />
    </>
  ),
  bus: (
    <>
      <rect x="3.5" y="4.5" width="17" height="11" rx="2" />
      <path d="M3.5 10.5h17" />
      <circle cx="7.5" cy="18" r="1.6" />
      <circle cx="16.5" cy="18" r="1.6" />
    </>
  ),
  ship: (
    <>
      <path d="M12 3.5v11" />
      <path d="M12 5 6.5 14.5H12" />
      <path d="M12 7.5 17.5 14.5H12" />
      <path d="M3 16.5h18l-2.5 4h-13z" />
    </>
  ),
  users: (
    <>
      <circle cx="9" cy="8.5" r="3.2" />
      <path d="M3.5 20c.8-3 3-4.6 5.5-4.6s4.7 1.6 5.5 4.6" />
      <path d="M16.2 5.8a3.2 3.2 0 0 1 0 5.8" />
      <path d="M17.8 15.8c1.5.7 2.4 2.1 2.8 4.2" />
    </>
  ),
  building: (
    <>
      <rect x="4" y="4" width="11" height="16.5" rx="1.5" />
      <path d="M15 9.5h5V20.5h-5" />
      <path d="M7.5 8h4M7.5 11.5h4M7.5 15h4" />
      <path d="M2.5 20.5h19" />
    </>
  ),
  user: (
    <>
      <circle cx="12" cy="8" r="3.4" />
      <path d="M5 20c.9-3.4 3.7-5.2 7-5.2s6.1 1.8 7 5.2" />
    </>
  ),
  lock: (
    <>
      <rect x="4.5" y="10.5" width="15" height="10" rx="2" />
      <path d="M8 10.5V8a4 4 0 0 1 8 0v2.5" />
      <circle cx="12" cy="15.5" r="1.2" />
    </>
  ),
  gear: (
    <>
      <circle cx="12" cy="12" r="3.2" />
      <path d="M12 2.8v2.8M12 18.4v2.8M2.8 12h2.8M18.4 12h2.8M5.5 5.5l2 2M16.5 16.5l2 2M18.5 5.5l-2 2M7.5 16.5l-2 2" />
    </>
  ),
  history: (
    <>
      <path d="M12 7.5V12l3.4 2" />
      <path d="M3.6 12a8.4 8.4 0 1 0 2.6-6.1" />
      <path d="M3.5 4v4.4H8" />
    </>
  ),
  // the actions outside the rail: the phone drawer's opener and the account
  // menu's two buttons - same grid, so header and rail read as one set
  menu: (
    <>
      <path d="M4 7h16M4 12h16M4 17h16" />
    </>
  ),
  key: (
    <>
      <circle cx="8" cy="12" r="3.2" />
      <path d="M11.2 12H21" />
      <path d="M18 12v3" />
      <path d="M15 12v2.2" />
    </>
  ),
  power: (
    <>
      <path d="M12 3.5V11" />
      <path d="M7.6 6.7a7 7 0 1 0 8.8 0" />
    </>
  ),
  calendar: (
    <>
      <rect x="3.5" y="5" width="17" height="15" rx="2" />
      <path d="M3.5 9.5h17" />
      <path d="M8 3.5V6M16 3.5V6" />
    </>
  ),
  download: (
    <>
      <path d="M12 4v9" />
      <path d="m7.8 9.5 4.2 4.2 4.2-4.2" />
      <path d="M4.5 20h15" />
    </>
  ),
  camera: (
    <>
      <path d="M3.5 9A1.5 1.5 0 0 1 5 7.5h2.4l1.5-2h6.2l1.5 2H19A1.5 1.5 0 0 1 20.5 9v8A1.5 1.5 0 0 1 19 18.5H5A1.5 1.5 0 0 1 3.5 17z" />
      <circle cx="12" cy="13" r="3.2" />
    </>
  ),
  clock: (
    <>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M12 7.5V12l3 1.8" />
    </>
  ),
  ban: (
    <>
      <circle cx="12" cy="12" r="8.5" />
      <path d="m6 18 12-12" />
    </>
  ),
  alert: (
    <>
      <path d="M12 4.2 20.8 19.5H3.2z" />
      <path d="M12 9.6v4.2" />
      <path d="M12 16.8h.01" />
    </>
  ),
  plus: (
    <>
      <path d="M12 5v14M5 12h14" />
    </>
  ),
};

export function NavGlyph({ name, className }: { name: NavIconName; className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.7}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
      className={className}
    >
      {glyphs[name]}
    </svg>
  );
}
