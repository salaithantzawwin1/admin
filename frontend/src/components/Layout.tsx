import { Suspense, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Link, Outlet, useNavigate, useLocation } from 'react-router-dom';
import { api, getUser, hasPermission, hasRole, clearSession, AuthUser } from '../api';
import { NotificationBell } from './NotificationBell';
import { TopbarServerStats } from './TopbarServerStats';
import { PageLoader } from './ui';
import { ChangePasswordModal } from './ChangePasswordModal';
import { ToastHost } from './Toast';
import { NavGlyph, type NavIconName } from './NavIcons';

type NavItemDef = { to: string; label: string; icon: NavIconName; show: () => boolean };

/**
 * Sidebar groups, in display order. Each item keeps the same permission gate
 * it had in the flat list — a group whose items are ALL hidden disappears
 * entirely (empty-group auto-hide, applied in visibleGroups below).
 */
const navGroups: Array<{ title: string; items: NavItemDef[] }> = [
  {
    title: 'General',
    items: [
      { to: '/', label: 'Dashboard', icon: 'dashboard', show: () => true },
      { to: '/requests', label: 'My Requests', icon: 'fileText', show: () => hasPermission('requests.read.own') },
      { to: '/approvals', label: 'Pending Approvals', icon: 'checkCircle', show: () => hasPermission('approvals.act') },
      { to: '/delegations', label: 'Delegations', icon: 'transfer', show: () => hasPermission('approvals.act') },
      { to: '/announcements', label: 'Announcements', icon: 'megaphone', show: () => hasPermission('announcements.read') },
      // the subscriber inbox — reading it is its own permission, not a notice one
      { to: '/messages', label: 'Messages', icon: 'chat', show: () => hasPermission('messages.read') },
      // User Manual — read by every signed-in user, no permission needed
      { to: '/manual', label: 'User Manual', icon: 'fileText', show: () => true },
    ],
  },
  {
    title: 'Office',
    items: [
      // Car Requests is the fleet dispatch desk — list/queue need cars.assign
      // (backend cars.controller.ts); creating one just needs requests.create.
      { to: '/car-requests', label: 'Car Requests', icon: 'car', show: () => hasPermission('cars.assign') || hasPermission('requests.create') },
      { to: '/meeting-rooms', label: 'Meeting Rooms', icon: 'door', show: () => hasPermission('requests.create') || hasPermission('meeting-rooms.assign') },
      // company licence register (scans live on the license card)
      { to: '/licenses', label: 'Import/Export Licenses', icon: 'idCard', show: () => hasPermission('licenses.read') },
    ],
  },
  {
    title: 'Procurement',
    items: [
      { to: '/suppliers', label: 'Suppliers', icon: 'truck', show: () => hasPermission('suppliers.read') },
      // Procurement list is gated by procurement.read/manage in the backend
      // (procurement.controller.ts) — requests.create alone is not the real gate.
      { to: '/procurement', label: 'Procurement', icon: 'cart', show: () => hasPermission('procurement.read') || hasPermission('procurement.manage') || hasPermission('requests.create') },
      { to: '/purchase-orders', label: 'Purchase Orders', icon: 'clipboard', show: () => hasPermission('procurement.manage') || hasPermission('procurement.read') },
      { to: '/rfqs', label: 'RFQ / Quotations', icon: 'mail', show: () => hasPermission('procurement.manage') || hasPermission('procurement.read') },
      // mirrors the backend gate on GET /invoices (procurement.*, or the
      // read-only invoices.read whose API projection hides the supplier) —
      // inventory.read must not reveal the AP ledger (supplier names + amounts)
      { to: '/invoices', label: 'Invoices', icon: 'receipt', show: () => hasPermission('procurement.manage') || hasPermission('procurement.read') || hasPermission('invoices.read') },
      { to: '/purchase-reports', label: 'Purchase Reports', icon: 'barChart', show: () => hasPermission('procurement.read') },
    ],
  },
  {
    title: 'Finance',
    items: [
      { to: '/petty-cash', label: 'Petty Cash', icon: 'cash', show: () => hasPermission('pettycash.read') },
      // one form for money out: petty cash, the asset it was for, the service
      // it paid for and any stock it consumed — mirrors POST /spending/entries
      { to: '/spend', label: 'Spend Entry', icon: 'wallet', show: () => hasPermission('pettycash.manage') || hasPermission('assets.manage') },
      { to: '/payments', label: 'Payments', icon: 'bank', show: () => hasPermission('payments.read') },
    ],
  },
  {
    title: 'Resources',
    items: [
      { to: '/inventory', label: 'Inventory', icon: 'box', show: () => hasPermission('inventory.read') },
      // NOTE: route must NOT be '/assets' — that path is Vite's static chunk
      // directory; nginx 301s it into /assets/ (403) and the page never loads.
      { to: '/asset-register', label: 'Assets', icon: 'tag', show: () => hasPermission('assets.read') },
      { to: '/asset-reports', label: 'Asset Reports', icon: 'barChart', show: () => hasPermission('assets.read') },
      { to: '/maintenance', label: 'Maintenance', icon: 'wrench', show: () => hasPermission('maintenance.read') },
      { to: '/fleet', label: 'Fleet', icon: 'bus', show: () => hasPermission('fleet.read') },
      // A day normally has two runs (morning pick-up, evening drop-off) and the
      // desk checks this list several times a day — the digest links here too.
      { to: '/fleet?tab=ferry', label: 'Ferry Trips', icon: 'ship', show: () => hasPermission('ferry.manage') },
    ],
  },
  {
    title: 'Administration',
    items: [
      { to: '/users', label: 'Users', icon: 'users', show: () => hasPermission('users.read') },
      { to: '/departments', label: 'Departments', icon: 'building', show: () => hasPermission('departments.read') },
      { to: '/employees', label: 'Employees', icon: 'user', show: () => hasPermission('employees.read') },
      { to: '/rbac', label: 'Permissions', icon: 'lock', show: () => hasPermission('users.manage') },
      { to: '/settings', label: 'Settings', icon: 'gear', show: () => hasPermission('users.manage') || hasRole(getUser(), 'ADMINISTRATION') },
      // User Manual content editing (the read page has its own General entry)
      { to: '/manual/manage', label: 'Manual Pages', icon: 'fileText', show: () => hasPermission('manual.manage') },
      { to: '/audit-logs', label: 'Audit Logs', icon: 'history', show: () => hasPermission('audit.read') },
    ],
  },
  {
    title: 'System',
    items: [
      { to: '/backup-nas', label: 'Backup & NAS', icon: 'backup', show: () => hasRole(getUser(), 'SYSTEM_ADMIN') },
    ],
  },
];

/**
 * One 24px cell for every menu glyph, so the rail reads as one set. The glyph
 * itself is inline SVG (NavIcons.tsx) and is decoration: it is hidden from the
 * accessibility tree, so the link reads as "Employees", not "icon Employees".
 */
function NavIcon({ icon, collapsed }: { icon: NavIconName; collapsed: boolean }) {
  return (
    <span aria-hidden="true" className="flex items-center justify-center shrink-0 w-6 h-6">
      <NavGlyph name={icon} className={collapsed ? 'w-5 h-5' : 'w-[18px] h-[18px]'} />
    </span>
  );
}

/** `/fleet?tab=ferry` — the path without its tab. */
const pathOf = (to: string) => to.split('?')[0];
const tabOf = (to: string) => new URLSearchParams(to.split('?')[1] ?? '').get('tab');
const groupId = (title: string) => 'nav-group-' + title.toLowerCase().replace(/[^a-z0-9]+/g, '-');

/**
 * One menu row. The desktop rail and the phone drawer both render this, because
 * they used to be two copies of the same markup — and drifted: the rail ignored
 * the ferry tab (so Fleet AND Ferry Trips were lit at once on `/fleet?tab=ferry`)
 * while the drawer got it right.
 */
function NavItem({
  item,
  active,
  count,
  countTitle,
  collapsed,
  onNavigate,
}: {
  item: NavItemDef;
  active: boolean;
  count: number;
  countTitle: string;
  collapsed: boolean;
  onNavigate?: () => void;
}) {
  // Collapsed rail: the label is the only thing missing, so a fast tooltip
  // replaces the browser's title bubble (which waited about a second and was
  // clipped by the scrolling rail). It is drawn in a portal so the rail's
  // overflow cannot cut it.
  const [tipTop, setTipTop] = useState<number | null>(null);
  // Any scroll moves the row away from a fixed bubble, so the bubble closes
  // instead of pointing at the wrong item. Capture catches the rail's own
  // scroll as well as the window: the rail scrolls without bubbling to window.
  useEffect(() => {
    if (tipTop === null) return;
    const hide = () => setTipTop(null);
    window.addEventListener('scroll', hide, true);
    return () => window.removeEventListener('scroll', hide, true);
  }, [tipTop]);
  const showTip = (el: HTMLElement) => {
    if (!collapsed) return;
    const r = el.getBoundingClientRect();
    // keep the whole bubble on screen, even for the last row of the rail
    setTipTop(Math.min(Math.max(20, r.top + r.height / 2), window.innerHeight - 20));
  };
  return (
    <Link
      to={item.to}
      onClick={onNavigate}
      aria-current={active ? 'page' : undefined}
      // always the label: the icon is aria-hidden, so this is the link's only name
      aria-label={item.label}
      title={!collapsed ? item.label : undefined}
      onMouseEnter={(e) => showTip(e.currentTarget)}
      onMouseLeave={() => setTipTop(null)}
      onFocus={(e) => showTip(e.currentTarget)}
      onBlur={() => setTipTop(null)}
      className={[
        'relative rounded-lg text-sm transition-colors',
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-gold/60 focus-visible:ring-offset-1',
        collapsed ? 'flex justify-center px-2 py-2.5' : 'flex items-center gap-2.5 px-3 py-2',
        active
          ? 'bg-gold/10 text-gold-dark font-medium ring-1 ring-inset ring-gold/30'
          : 'text-gray-600 hover:bg-gray-50 hover:text-gray-900',
      ].join(' ')}
    >
      {/* the open row gets a bar as well as the tint: the tint alone is hard to
          find when six groups are on screen */}
      {active && !collapsed && (
        <span aria-hidden="true" className="absolute left-0 top-1.5 bottom-1.5 w-[3px] rounded-r bg-gold" />
      )}
      <NavIcon icon={item.icon} collapsed={collapsed} />
      {!collapsed && <span className="truncate">{item.label}</span>}
      {count > 0 && (
        <span
          title={countTitle}
          className={
            collapsed
              ? 'absolute -top-1 -right-1 inline-flex items-center justify-center rounded-full bg-red-500 text-white text-[10px] font-bold min-w-[16px] h-4 px-1 shadow'
              : 'ml-auto shrink-0 inline-flex items-center justify-center rounded-full bg-red-500 text-white text-[10px] font-bold min-w-[18px] h-[18px] px-1'
          }
        >
          {count > 99 ? '99+' : count}
        </span>
      )}
      {collapsed && tipTop !== null && createPortal(
        <div
          role="tooltip"
          style={{ top: tipTop }}
          className="fixed left-[4.25rem] z-[70] -translate-y-1/2 pointer-events-none whitespace-nowrap rounded-md bg-gray-900/95 px-2 py-1 text-xs font-medium text-white shadow-lg"
        >
          {item.label}
          {count > 0 && <span className="ml-1 text-yellow-300">{count > 99 ? '99+' : count}</span>}
        </div>,
        document.body,
      )}
    </Link>
  );
}

const SIDEBAR_KEY = 'ams_sidebar';
const GROUPS_KEY = 'ams_sidebar_groups';

// Environment badge in the header — injected at build time by the Dockerfiles
// (VITE_ENV_LABEL=Production on the :80 stack, Testing on the :8030 stack).
const ENV_LABEL: string =
  ((import.meta as unknown as { env?: Record<string, string | undefined> }).env?.VITE_ENV_LABEL) ?? 'AMS';

export function Layout() {
  const navigate = useNavigate();
  const [user, setUser] = useState<AuthUser | null>(getUser());
  const [permissions, setPermissions] = useState<string[]>(getUser()?.permissions ?? []);
  const [collapsed, setCollapsed] = useState<boolean>(() => {
    const saved = localStorage.getItem(SIDEBAR_KEY);
    if (saved !== null) return saved === 'collapsed';
    // default: collapse on narrow screens so tables keep their room
    return window.innerWidth < 768;
  });
  const [menuOpen, setMenuOpen] = useState(false);
  // phones: the sidebar is an overlay drawer — a permanent rail on a 360px
  // screen leaves too little room for the tables every page is built around
  const [mobileNav, setMobileNav] = useState(false);
  const [pwOpen, setPwOpen] = useState(false);
  // Build provenance, shown in the header: the frontend image answers
  // /build.txt with the commit it was built from and the API reports its own
  // at /api/build, so a wrong or stale deploy is visible without a shell.
  const [build, setBuild] = useState<{ frontend: string; backend: string }>({
    frontend: '?',
    backend: '?',
  });
  const menuRef = useRef<HTMLDivElement>(null);
  // the rail is sticky directly under the header, so it has to know how tall
  // that header actually is (the old fixed 57px sat 12px too high and clipped
  // the last rows at the bottom of the rail)
  const headerRef = useRef<HTMLElement | null>(null);
  const [headerH, setHeaderH] = useState(69);
  // collapsed group titles → persisted so the layout survives reload
  const [collapsedGroups, setCollapsedGroups] = useState<string[]>(() => {
    try {
      const raw = localStorage.getItem(GROUPS_KEY);
      const parsed: unknown = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
    } catch {
      return [];
    }
  });
  // pending Telegram join requests → badge on the Settings nav item
  const [pendingJoins, setPendingJoins] = useState(0);
  // DRAFT purchase requests waiting for Administration's estimates → badge on
  // the Procurement nav item, so the pricing queue is visible from every page
  const [pricingQueue, setPricingQueue] = useState(0);
  // requests waiting for my approval → badge on Pending Approvals
  const [approvalsQueue, setApprovalsQueue] = useState(0);
  // notices addressed to me that I have not opened yet → badge on Announcements
  const [annUnread, setAnnUnread] = useState(0);
  const canSeeSettings = hasPermission('users.manage') || hasRole(getUser(), 'ADMINISTRATION');
  const canPrice = hasPermission('procurement.manage');
  const canApprove = hasPermission('approvals.act');
  const canAnnounce = hasPermission('announcements.read');
  const location = useLocation();

  /**
   * Which row owns the current URL. Ferry Trips lives on the Fleet route
   * (`/fleet?tab=ferry`), so the plain path match would light up both rows:
   * the tab decides, and on that tab Fleet steps aside.
   */
  const isRouteActive = (to: string) => {
    const path = pathOf(to);
    const here = location.pathname;
    const matches = path === '/' ? here === '/' : here === path || here.startsWith(path + '/');
    if (!matches) return false;
    const wantTab = tabOf(to);
    if (wantTab) return new URLSearchParams(location.search).get('tab') === wantTab;
    if (path === '/fleet') return new URLSearchParams(location.search).get('tab') !== 'ferry';
    return true;
  };
  const activePath = location.pathname;
  /** Count badge for a nav item — 0 hides it. */
  const navCount = (to: string) =>
    to === '/procurement'
      ? pricingQueue
      : to === '/approvals'
        ? approvalsQueue
        : to === '/announcements'
          ? annUnread
          : to === '/settings'
            ? pendingJoins
            : 0;
  const navCountTitle = (to: string) =>
    to === '/procurement'
      ? `${pricingQueue} purchase request(s) awaiting price`
      : to === '/approvals'
        ? `${approvalsQueue} request(s) awaiting your approval`
        : to === '/announcements'
          ? `${annUnread} unread announcement(s)`
          : `${pendingJoins} pending Telegram join request(s)`;

  const toggleGroup = (title: string) => {
    setCollapsedGroups((prev) =>
      prev.includes(title) ? prev.filter((t) => t !== title) : [...prev, title],
    );
  };

  useEffect(() => {
    if (!canSeeSettings) return;
    let alive = true;
    const poll = () => {
      api<{ length: number }>('/settings/telegram/joins')
        .then((r) => alive && setPendingJoins(Array.isArray(r) ? r.length : 0))
        .catch(() => {});
    };
    poll();
    const t = setInterval(poll, 30_000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [canSeeSettings]);

  // Pricing-queue badge: initial + 15s polling, paused when the tab is hidden;
  // refetched on navigation so pricing a request clears the badge quickly.
  useEffect(() => {
    if (!canPrice) return;
    let alive = true;
    const poll = () => {
      api<{ count: number }>('/procurement/pricing/count')
        .then((r) => alive && setPricingQueue(Number(r?.count) || 0))
        .catch(() => {});
    };
    poll();
    const t = setInterval(() => {
      if (!document.hidden) poll();
    }, 15_000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [canPrice, activePath]);

  // Announcements badge: same 15s poll, paused while the tab is hidden.
  // Refetched on navigation so opening a notice clears it without a reload.
  useEffect(() => {
    if (!canAnnounce) return;
    let alive = true;
    const poll = () => {
      api<{ unread: number }>('/announcements/unread-count')
        .then((r) => alive && setAnnUnread(Number(r?.unread) || 0))
        .catch(() => {});
    };
    poll();
    const t = setInterval(() => {
      if (!document.hidden) poll();
    }, 15_000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [canAnnounce, activePath]);

  // Approvals badge: same 15s poll, paused while the tab is hidden.
  useEffect(() => {
    if (!canApprove) return;
    let alive = true;
    const poll = () => {
      api<{ count: number }>('/requests/inbox/count')
        .then((r) => alive && setApprovalsQueue(Number(r?.count) || 0))
        .catch(() => {});
    };
    poll();
    const t = setInterval(() => {
      if (!document.hidden) poll();
    }, 15_000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [canApprove, activePath]);

  // close the user menu when clicking outside
  useEffect(() => {
    const onDoc = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) setMenuOpen(false);
    };
    document.addEventListener('mousedown', onDoc);
    return () => document.removeEventListener('mousedown', onDoc);
  }, []);

  // keep the rail's sticky offset in step with the header (a font change, a
  // longer role list or a narrow screen all move it)
  useEffect(() => {
    const el = headerRef.current;
    if (!el) return;
    const measure = () => setHeaderH(Math.round(el.getBoundingClientRect().height));
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Read both stamps once per page load (no-store: a cached answer would
  // report the build you had before the deploy you are checking).
  useEffect(() => {
    let alive = true;
    fetch('/build.txt', { cache: 'no-store' })
      .then((r) => (r.ok ? r.text() : Promise.reject(new Error(String(r.status)))))
      .then((t) => alive && setBuild((b) => ({ ...b, frontend: t.trim() || 'unknown' })))
      .catch(() => {});
    api<{ backend: string }>('/build')
      .then((r) => alive && setBuild((b) => ({ ...b, backend: r?.backend || 'unknown' })))
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);

  // re-read the session whenever it changes (login/logout/refresh in any tab)
  useEffect(() => {
    const sync = () => {
      const u = getUser();
      setUser(u);
      setPermissions(u?.permissions ?? []);
    };
    window.addEventListener('ams_session', sync);
    window.addEventListener('storage', sync);
    return () => {
      window.removeEventListener('ams_session', sync);
      window.removeEventListener('storage', sync);
    };
  }, []);

  // navigating always closes the drawer — including a switch between two tabs
  // of the same page (`/fleet` ↔ `/fleet?tab=ferry`), which only changes the query
  useEffect(() => {
    setMobileNav(false);
  }, [location.pathname, location.search]);

  // the drawer covers the page: Escape closes it and the page behind must not
  // scroll while it is open
  useEffect(() => {
    if (!mobileNav) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMobileNav(false);
    };
    document.addEventListener('keydown', onKey);
    const previous = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.removeEventListener('keydown', onKey);
      document.body.style.overflow = previous;
    };
  }, [mobileNav]);

  useEffect(() => {
    localStorage.setItem(SIDEBAR_KEY, collapsed ? 'collapsed' : 'open');
  }, [collapsed]);

  useEffect(() => {
    localStorage.setItem(GROUPS_KEY, JSON.stringify(collapsedGroups));
  }, [collapsedGroups]);

  const logout = () => {
    clearSession();
    navigate('/login');
  };

  // permission filter + empty-group auto-hide; recomputed every render so the
  // ams_session / storage listeners above refresh the menu after login/logout
  const visibleGroups = navGroups
    .map((g) => ({ ...g, items: g.items.filter((item) => item.show()) }))
    .filter((g) => g.items.length > 0);

  // A group holding the active route is forced open for visibility, but only
  // for THIS render — the stored collapsedGroups preference is untouched, so
  // navigating away restores the user's own collapse choice.
  const groups = visibleGroups.map((g) => ({
    ...g,
    isCollapsed: collapsedGroups.includes(g.title) && !g.items.some((i) => isRouteActive(i.to)),
  }));

  const emptyMenu = groups.length === 0;

  return (
    // The real header height is handed to the pages that fill the viewport (the
    // Messages inbox): a guessed `7rem` left a white strip under the card.
    <div
      className="min-h-screen bg-gray-50"
      style={{ '--ams-header-h': `${headerH}px` } as React.CSSProperties}
    >
      <header ref={headerRef} className="bg-white border-b border-gray-200 sticky top-0 z-30">
        <div className="flex items-center justify-between px-3 sm:px-6 py-3">
          <div className="flex items-center gap-2 sm:gap-3 min-w-0">
            <button
              onClick={() => setMobileNav(true)}
              className="md:hidden shrink-0 w-9 h-9 -ml-1 flex items-center justify-center rounded-lg border border-gray-200 text-gray-600 hover:bg-gray-50"
              title="Open menu"
              aria-label="Open menu"
              aria-expanded={mobileNav}
            >
              <NavGlyph name="menu" className="w-5 h-5" />
            </button>
            {/* logo on a white rounded tile so its dark lines stay visible against the header */}
            <div className="w-11 h-11 shrink-0 rounded-lg bg-white border border-gray-200 shadow-sm flex items-center justify-center p-1">
              <img src="/GLG.png" alt="GLG logo" className="max-w-full max-h-full object-contain" />
            </div>
            <div className="min-w-0">
              <div className="font-semibold text-gray-900 text-sm sm:text-base truncate">AMS — Administration Management System</div>
              <div
                className="text-xs text-gray-400 truncate"
                title={`frontend build ${build.frontend} · backend build ${build.backend}`}
              >
                {ENV_LABEL} · v0.1.0 · build {build.frontend} / {build.backend}
              </div>
            </div>
          </div>
          <div className="flex items-center gap-2 sm:gap-4 shrink-0">
            <TopbarServerStats />
            <NotificationBell />
            <div className="relative" ref={menuRef}>
              <button
                onClick={() => setMenuOpen(!menuOpen)}
                className="text-right hidden md:block rounded-lg px-2 py-1 hover:bg-gray-50 transition-colors"
                title="Account menu"
              >
                <div className="text-sm font-medium text-gray-800">{user?.fullName}</div>
                <div className="text-xs text-gray-400">{user?.roles.join(', ')}</div>
              </button>
              {menuOpen && (
                <div className="absolute right-0 top-full mt-1 w-44 bg-white rounded-xl border border-gray-200 shadow-lg py-1 z-40">
                  <div className="px-3 py-2 border-b border-gray-100">
                    <div className="text-xs text-gray-400">Signed in as</div>
                    <div className="text-sm text-gray-700 truncate">{user?.username}</div>
                  </div>
                  <button
                    onClick={() => { setMenuOpen(false); setPwOpen(true); }}
                    className="w-full flex items-center gap-2 text-left px-3 py-2 text-sm text-gray-700 hover:bg-gray-50"
                  >
                    <NavGlyph name="key" className="w-4 h-4 shrink-0" /> Change password
                  </button>
                  <button
                    onClick={logout}
                    className="w-full flex items-center gap-2 text-left px-3 py-2 text-sm text-red-600 hover:bg-red-50"
                  >
                    <NavGlyph name="power" className="w-4 h-4 shrink-0" /> Logout
                  </button>
                </div>
              )}
            </div>
            <button
              onClick={logout}
              className="px-3 py-1.5 text-sm rounded-lg border border-gray-300 text-gray-700 hover:bg-gray-50 transition-colors md:hidden"
            >
              Logout
            </button>
          </div>
        </div>
      </header>

      {/* phones: full menu in a drawer (the desktop rail is hidden below md) */}
      {mobileNav && (
        <div className="fixed inset-0 z-50 md:hidden" role="dialog" aria-modal="true" aria-label="Menu">
          <div className="absolute inset-0 bg-black/40" onClick={() => setMobileNav(false)} />
          <div className="nav-scroll absolute left-0 top-0 h-full w-72 max-w-[85vw] bg-white border-r border-gray-200 shadow-xl overflow-y-auto px-3 py-3">
            <div className="flex items-center justify-between mb-2">
              <span className="text-xs font-semibold uppercase tracking-wide text-gray-400">Menu</span>
              <button
                onClick={() => setMobileNav(false)}
                className="w-8 h-8 rounded-lg border border-gray-200 text-gray-500 hover:bg-gray-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-gold/60"
                aria-label="Close menu"
              >
                ×
              </button>
            </div>
            <nav className="space-y-1" aria-label="Menu">
              {groups.map((group) => (
                <div key={group.title} className="pt-2">
                  <div className="px-3 pb-1 text-[10px] font-semibold uppercase tracking-wide text-gray-400">{group.title}</div>
                  <div className="space-y-1">
                    {group.items.map((item) => (
                      <NavItem
                        key={item.to}
                        item={item}
                        active={isRouteActive(item.to)}
                        count={navCount(item.to)}
                        countTitle={navCountTitle(item.to)}
                        collapsed={false}
                        onNavigate={() => setMobileNav(false)}
                      />
                    ))}
                  </div>
                </div>
              ))}
              {emptyMenu && (
                <p className="px-3 py-2 text-sm text-gray-400">No modules are enabled for your role yet.</p>
              )}
            </nav>
            <div className="mt-4 pt-3 border-t border-gray-100 space-y-1">
              <div className="px-3 text-xs text-gray-500 truncate">
                {user?.fullName} · {user?.username}
              </div>
              <button
                onClick={() => { setMobileNav(false); setPwOpen(true); }}
                className="w-full flex items-center gap-2 text-left px-3 py-2 text-sm text-gray-700 hover:bg-gray-50 rounded-lg"
              >
                <NavGlyph name="key" className="w-4 h-4 shrink-0" /> Change password
              </button>
              <button
                onClick={logout}
                className="w-full flex items-center gap-2 text-left px-3 py-2 text-sm text-red-600 hover:bg-red-50 rounded-lg"
              >
                <NavGlyph name="power" className="w-4 h-4 shrink-0" /> Logout
              </button>
            </div>
          </div>
        </div>
      )}

      <div className="flex">
        <aside
          style={{ top: headerH, maxHeight: `calc(100vh - ${headerH}px)` }}
          className={`nav-scroll hidden md:flex ${collapsed ? 'w-16' : 'w-64'} transition-all duration-200 sticky self-start overflow-y-auto bg-white border-r border-gray-200 py-3 flex-col shrink-0`}
        >
          {/* pinned: the rail scrolls (27 rows do not fit on a laptop), and the
              toggle used to scroll away with them */}
          <div className="sticky top-0 z-10 bg-white flex justify-end px-2 pb-2">
            <button
              onClick={() => setCollapsed(!collapsed)}
              title={collapsed ? 'Expand menu' : 'Collapse menu'}
              aria-label={collapsed ? 'Expand menu' : 'Collapse menu'}
              className="w-7 h-7 flex items-center justify-center rounded-lg border border-gray-200 text-gray-500 hover:bg-gray-50 hover:text-gray-700 text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-gold/60"
            >
              {collapsed ? '»' : '«'}
            </button>
          </div>

          <nav className={`space-y-1 ${collapsed ? 'px-2' : 'px-3'}`} aria-label="Main">
            {groups.map((group, gi) => (
              <div key={group.title}>
                {collapsed ? (
                  // collapsed rail: no room for group titles — a divider is enough
                  gi > 0 && <div className="border-t border-gray-100 my-1.5" />
                ) : (
                  <button
                    type="button"
                    onClick={() => toggleGroup(group.title)}
                    aria-expanded={!group.isCollapsed}
                    aria-controls={groupId(group.title)}
                    className={`w-full flex items-center justify-between gap-1 px-3 pb-1 text-[10px] font-semibold uppercase tracking-wide text-gray-400 hover:text-gray-600 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-gold/50 rounded ${gi > 0 ? 'pt-3' : 'pt-1'}`}
                  >
                    <span>{group.title}</span>
                    <span
                      aria-hidden="true"
                      className={`text-[9px] text-gray-300 transition-transform duration-150 ${group.isCollapsed ? '-rotate-90' : ''}`}
                    >
                      ▼
                    </span>
                  </button>
                )}
                {(!collapsed && !group.isCollapsed) && (
                  <div className="space-y-1" id={groupId(group.title)}>
                    {group.items.map((item) => (
                      <NavItem
                        key={item.to}
                        item={item}
                        active={isRouteActive(item.to)}
                        count={navCount(item.to)}
                        countTitle={navCountTitle(item.to)}
                        collapsed={collapsed}
                      />
                    ))}
                  </div>
                )}
                {collapsed && (
                  <div className="space-y-1">
                    {group.items.map((item) => (
                      <NavItem
                        key={item.to}
                        item={item}
                        active={isRouteActive(item.to)}
                        count={navCount(item.to)}
                        countTitle={navCountTitle(item.to)}
                        collapsed
                      />
                    ))}
                  </div>
                )}
              </div>
            ))}
            {emptyMenu && !collapsed && (
              <p className="px-3 py-2 text-xs text-gray-400">No modules are enabled for your role yet.</p>
            )}
          </nav>

          <div className={`mt-auto pt-3 border-t border-gray-100 ${collapsed ? 'px-2 text-center' : 'px-4'}`}>
            <div className={`text-[10px] uppercase tracking-wide text-gray-400 mb-1 ${collapsed ? 'hidden' : ''}`}>
              My permissions
            </div>
            <div
              className={`text-xs text-gray-500 ${collapsed ? 'text-[10px]' : ''}`}
              title={collapsed ? `${permissions.length} permissions granted` : undefined}
            >
              {collapsed ? permissions.length : `${permissions.length} granted`}
            </div>
          </div>
        </aside>

        <main className="flex-1 p-3 sm:p-6 min-w-0">
          <Suspense fallback={<PageLoader />}>
            <Outlet />
          </Suspense>
        </main>
      </div>
      {pwOpen && <ChangePasswordModal onClose={() => setPwOpen(false)} />}
      <ToastHost />
    </div>
  );
}
