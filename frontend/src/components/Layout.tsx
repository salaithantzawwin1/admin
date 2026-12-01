import { Suspense, useEffect, useRef, useState } from 'react';
import { NavLink, Outlet, useNavigate, useLocation } from 'react-router-dom';
import { api, getUser, hasPermission, clearSession, AuthUser } from '../api';
import { NotificationBell } from './NotificationBell';
import { PageLoader } from './ui';
import { ChangePasswordModal } from './ChangePasswordModal';
import { ToastHost } from './Toast';

/**
 * Sidebar groups, in display order. Each item keeps the same permission gate
 * it had in the flat list — a group whose items are ALL hidden disappears
 * entirely (empty-group auto-hide, applied in visibleGroups below).
 */
const navGroups = [
  {
    title: 'General',
    items: [
      { to: '/', label: 'Dashboard', icon: '🏠', show: () => true },
      { to: '/requests', label: 'My Requests', icon: '📄', show: () => hasPermission('requests.read.own') },
      { to: '/approvals', label: 'Pending Approvals', icon: '✅', show: () => hasPermission('approvals.act') },
      { to: '/delegations', label: 'Delegations', icon: '🤝', show: () => hasPermission('approvals.act') },
      { to: '/announcements', label: 'Announcements', icon: '📢', show: () => hasPermission('announcements.read') },
      // the subscriber inbox — reading it is its own permission, not a notice one
      { to: '/messages', label: 'Messages', icon: '💬', show: () => hasPermission('messages.read') },
    ],
  },
  {
    title: 'Office',
    items: [
      // Car Requests is the fleet dispatch desk — list/queue need cars.assign
      // (backend cars.controller.ts); creating one just needs requests.create.
      { to: '/car-requests', label: 'Car Requests', icon: '🚗', show: () => hasPermission('cars.assign') || hasPermission('requests.create') },
      { to: '/meeting-rooms', label: 'Meeting Rooms', icon: '🏢', show: () => hasPermission('requests.create') || hasPermission('meeting-rooms.assign') },
      // company licence register (scans live on the license card)
      { to: '/licenses', label: 'Import/Export Licenses', icon: '🛂', show: () => hasPermission('licenses.read') },
    ],
  },
  {
    title: 'Procurement',
    items: [
      { to: '/suppliers', label: 'Suppliers', icon: '🚛', show: () => hasPermission('suppliers.read') },
      // Procurement list is gated by procurement.read/manage in the backend
      // (procurement.controller.ts) — requests.create alone is not the real gate.
      { to: '/procurement', label: 'Procurement', icon: '🛒', show: () => hasPermission('procurement.read') || hasPermission('procurement.manage') || hasPermission('requests.create') },
      { to: '/purchase-orders', label: 'Purchase Orders', icon: '🧾', show: () => hasPermission('procurement.manage') || hasPermission('procurement.read') },
      { to: '/rfqs', label: 'RFQ / Quotations', icon: '📨', show: () => hasPermission('procurement.manage') || hasPermission('procurement.read') },
      // mirrors the backend gate on GET /invoices (procurement.*, or the
      // read-only invoices.read whose API projection hides the supplier) —
      // inventory.read must not reveal the AP ledger (supplier names + amounts)
      { to: '/invoices', label: 'Invoices', icon: '🧮', show: () => hasPermission('procurement.manage') || hasPermission('procurement.read') || hasPermission('invoices.read') },
      { to: '/purchase-reports', label: 'Purchase Reports', icon: '📊', show: () => hasPermission('procurement.read') },
    ],
  },
  {
    title: 'Finance',
    items: [
      { to: '/petty-cash', label: 'Petty Cash', icon: '💵', show: () => hasPermission('pettycash.read') },
      // one form for money out: petty cash, the asset it was for, the service
      // it paid for and any stock it consumed — mirrors POST /spending/entries
      { to: '/spend', label: 'Spend Entry', icon: '🧮', show: () => hasPermission('pettycash.manage') || hasPermission('assets.manage') },
      { to: '/payments', label: 'Payments', icon: '🏦', show: () => hasPermission('payments.read') },
    ],
  },
  {
    title: 'Resources',
    items: [
      { to: '/inventory', label: 'Inventory', icon: '📦', show: () => hasPermission('inventory.read') },
      // NOTE: route must NOT be '/assets' — that path is Vite's static chunk
      // directory; nginx 301s it into /assets/ (403) and the page never loads.
      { to: '/asset-register', label: 'Assets', icon: '🏷️', show: () => hasPermission('assets.read') },
      { to: '/maintenance', label: 'Maintenance', icon: '🛠️', show: () => hasPermission('maintenance.read') },
      { to: '/fleet', label: 'Fleet', icon: '🚐', show: () => hasPermission('fleet.read') },
      // A day normally has two runs (morning pick-up, evening drop-off) and the
      // desk checks this list several times a day — the digest links here too.
      { to: '/fleet?tab=ferry', label: 'Ferry Trips', icon: '⛴️', show: () => hasPermission('ferry.manage') },
    ],
  },
  {
    title: 'Administration',
    items: [
      { to: '/users', label: 'Users', icon: '👥', show: () => hasPermission('users.read') },
      { to: '/departments', label: 'Departments', icon: '🏢', show: () => hasPermission('departments.read') },
      { to: '/employees', label: 'Employees', icon: '🧑‍💼', show: () => hasPermission('employees.read') },
      { to: '/rbac', label: 'Permissions', icon: '🔐', show: () => hasPermission('users.manage') },
      { to: '/settings', label: 'Settings', icon: '⚙️', show: () => hasPermission('users.manage') },
      { to: '/audit-logs', label: 'Audit Logs', icon: '📋', show: () => hasPermission('audit.read') },
    ],
  },
];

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
  const canSeeSettings = hasPermission('users.manage');
  const canPrice = hasPermission('procurement.manage');
  const canApprove = hasPermission('approvals.act');
  const location = useLocation();

  /**
   * Ferry Trips has its own entry but lives on the Fleet route (`/fleet?tab=ferry`),
   * so a plain NavLink match would light up both rows. On that tab the ferry entry
   * wins; every other fleet tab stays with Fleet.
   */
  const navActive = (to: string, isActive: boolean) => {
    if (!to.startsWith('/fleet')) return isActive;
    const tab = new URLSearchParams(to.split('?')[1] ?? '').get('tab');
    const current = new URLSearchParams(location.search).get('tab');
    return tab === 'ferry' ? isActive && current === 'ferry' : isActive && current !== 'ferry';
  };
  const activePath = location.pathname;
  /** Count badge for a nav item — 0 hides it. */
  const navCount = (to: string) =>
    to === '/procurement'
      ? pricingQueue
      : to === '/approvals'
        ? approvalsQueue
        : to === '/settings'
          ? pendingJoins
          : 0;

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

  // navigating always closes the drawer
  useEffect(() => {
    setMobileNav(false);
  }, [location.pathname]);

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
    isCollapsed: collapsedGroups.includes(g.title) && !g.items.some((i) => activePath === i.to),
  }));

  return (
    <div className="min-h-screen bg-gray-50">
      <header className="bg-white border-b border-gray-200 sticky top-0 z-30">
        <div className="flex items-center justify-between px-3 sm:px-6 py-3">
          <div className="flex items-center gap-2 sm:gap-3 min-w-0">
            <button
              onClick={() => setMobileNav(true)}
              className="md:hidden shrink-0 w-9 h-9 -ml-1 flex items-center justify-center rounded-lg border border-gray-200 text-gray-600 hover:bg-gray-50"
              title="Open menu"
              aria-label="Open menu"
              aria-expanded={mobileNav}
            >
              ☰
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
                    className="w-full text-left px-3 py-2 text-sm text-gray-700 hover:bg-gray-50"
                  >
                    🔑 Change password
                  </button>
                  <button
                    onClick={logout}
                    className="w-full text-left px-3 py-2 text-sm text-red-600 hover:bg-red-50"
                  >
                    ⏻ Logout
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
          <div className="absolute left-0 top-0 h-full w-72 max-w-[85vw] bg-white border-r border-gray-200 shadow-xl overflow-y-auto px-3 py-3">
            <div className="flex items-center justify-between mb-2">
              <span className="text-xs font-semibold uppercase tracking-wide text-gray-400">Menu</span>
              <button
                onClick={() => setMobileNav(false)}
                className="w-8 h-8 rounded-lg border border-gray-200 text-gray-500 hover:bg-gray-50"
                aria-label="Close menu"
              >
                ×
              </button>
            </div>
            <nav className="space-y-1">
              {groups.map((group) => (
                <div key={group.title} className="pt-2">
                  <div className="px-3 pb-1 text-[10px] font-semibold uppercase tracking-wide text-gray-400">{group.title}</div>
                  <div className="space-y-1">
                    {group.items.map((item) => (
                      <NavLink
                        key={item.to}
                        to={item.to}
                        end={item.to === '/'}
                        onClick={() => setMobileNav(false)}
                        className={({ isActive }) =>
                          `flex items-center gap-2.5 px-3 py-2 rounded-lg text-sm transition-colors ${
                            navActive(item.to, isActive) ? 'bg-gold/10 text-gold-dark font-medium ring-1 ring-inset ring-gold/30' : 'text-gray-600 hover:bg-gray-50'
                          }`
                        }
                      >
                        <span className="leading-none text-center text-base w-5">{item.icon}</span>
                        <span>{item.label}</span>
                        {navCount(item.to) > 0 && (
                          <span className="ml-auto inline-flex items-center justify-center rounded-full bg-red-500 text-white text-[10px] font-bold min-w-[18px] h-[18px] px-1">
                            {navCount(item.to)}
                          </span>
                        )}
                      </NavLink>
                    ))}
                  </div>
                </div>
              ))}
            </nav>
            <div className="mt-4 pt-3 border-t border-gray-100 space-y-1">
              <div className="px-3 text-xs text-gray-500 truncate">
                {user?.fullName} · {user?.username}
              </div>
              <button
                onClick={() => { setMobileNav(false); setPwOpen(true); }}
                className="w-full text-left px-3 py-2 text-sm text-gray-700 hover:bg-gray-50 rounded-lg"
              >
                🔑 Change password
              </button>
              <button
                onClick={logout}
                className="w-full text-left px-3 py-2 text-sm text-red-600 hover:bg-red-50 rounded-lg"
              >
                ⏻ Logout
              </button>
            </div>
          </div>
        </div>
      )}

      <div className="flex">
        <aside
          className={`hidden md:flex ${collapsed ? 'w-16' : 'w-60'} transition-all duration-200 sticky top-[57px] self-start max-h-[calc(100vh-57px)] overflow-y-auto bg-white border-r border-gray-200 py-3 flex-col shrink-0`}
        >
          <button
            onClick={() => setCollapsed(!collapsed)}
            title={collapsed ? 'Expand menu' : 'Collapse menu'}
            aria-label={collapsed ? 'Expand menu' : 'Collapse menu'}
            className="self-end mr-2 mb-2 w-7 h-7 flex items-center justify-center rounded-lg border border-gray-200 text-gray-500 hover:bg-gray-50 hover:text-gray-700 text-sm transition-colors"
          >
            {collapsed ? '»' : '«'}
          </button>

          <nav className={`space-y-1 ${collapsed ? 'px-2' : 'px-3'}`}>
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
                    className={`w-full flex items-center justify-between gap-1 px-3 pb-1 text-[10px] font-semibold uppercase tracking-wide text-gray-400 hover:text-gray-600 transition-colors ${gi > 0 ? 'pt-3' : 'pt-1'}`}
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
                <div className="space-y-1">
                  {group.items.map((item) => (
                    <NavLink
                      key={item.to}
                      to={item.to}
                      end={item.to === '/'}
                      title={collapsed ? item.label : undefined}
                      className={({ isActive }) =>
                        `${collapsed ? 'flex justify-center px-2 py-2.5' : 'flex items-center gap-2.5 px-3 py-2'} rounded-lg text-sm transition-colors ${
                          isActive
                            ? 'bg-gold/10 text-gold-dark font-medium ring-1 ring-inset ring-gold/30'
                            : 'text-gray-600 hover:bg-gray-50'
                        }`
                      }
                    >
                      {/* collapsed rail: the icon is the only identifier — make it larger */}
                      <span className={`leading-none text-center ${collapsed ? 'text-xl w-6' : 'text-base w-5'}`}>{item.icon}</span>
                      {!collapsed && <span>{item.label}</span>}
                      {navCount(item.to) > 0 && (
                        <span
                          className={`ml-auto inline-flex items-center justify-center rounded-full bg-red-500 text-white text-[10px] font-bold ${collapsed ? 'absolute translate-x-3 -translate-y-3' : 'min-w-[18px] h-[18px] px-1'}`}
                          title={
                            item.to === '/procurement'
                              ? `${navCount(item.to)} purchase request(s) awaiting price`
                              : item.to === '/approvals'
                                ? `${navCount(item.to)} request(s) awaiting your approval`
                                : `${navCount(item.to)} pending Telegram join request(s)`
                          }
                        >
                          {navCount(item.to)}
                        </span>
                      )}
                    </NavLink>
                  ))}
                </div>
                )}
              </div>
            ))}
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
