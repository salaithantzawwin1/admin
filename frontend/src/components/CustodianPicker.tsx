import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Input } from './ui';

export interface DirectoryUser {
  id: string;
  fullName: string;
  username: string;
}

interface MasterCustodian {
  id: string;
  name: string;
}

export interface DirectoryDepartment {
  id: string;
  name: string;
}

interface Option {
  name: string;
  username?: string;
  userId?: string;
  source: 'user' | 'master' | 'department';
}

/**
 * Searchable custodian field: pick an active AMS employee account (type a
 * name or username), an active department, or a Custodian master-list entry.
 * The stored value stays the plain name string, so existing assets, reports
 * and CSV export do not change.
 */
export function CustodianPicker({
  id,
  users,
  custodians,
  departments = [],
  value,
  valueUserId,
  onChange,
  placeholder = 'Search employee, department or custodian…',
  allowNone = true,
  noneLabel = '— none —',
  error,
  describe,
}: {
  id?: string;
  users: DirectoryUser[];
  custodians: MasterCustodian[];
  departments?: DirectoryDepartment[];
  value: string;
  valueUserId?: string | null;
  onChange: (name: string, userId: string | null) => void;
  placeholder?: string;
  allowNone?: boolean;
  noneLabel?: string;
  error?: string;
  describe?: string;
}) {
  const listId = useId();
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const [dropUp, setDropUp] = useState(false);

  const options = useMemo(() => {
    const byKey = new Map<string, Option>();
    const userNames = new Set<string>();
    // keep every employee account, even when two people share a fullName
    for (const u of users) {
      const name = u.fullName.trim();
      const k = name.toLowerCase();
      if (!k) continue;
      userNames.add(k);
      byKey.set(`user:${u.id}`, { name, username: u.username, userId: u.id, source: 'user' });
    }
    // employee accounts win on a name clash — they carry the username hint
    for (const c of custodians) {
      const name = c.name.trim();
      const k = name.toLowerCase();
      if (!k || userNames.has(k)) continue;
      byKey.set(`master:${k}`, { name, source: 'master' });
    }
    // official departments are selectable too — e.g. a meeting-room TV can be
    // owned by a department instead of one employee
    const taken = new Set([...byKey.values()].map((o) => o.name.toLowerCase()));
    for (const d of departments) {
      const name = d.name.trim();
      const k = name.toLowerCase();
      if (!k || taken.has(k)) continue;
      taken.add(k);
      byKey.set(`department:${d.id}`, { name, source: 'department' });
    }
    // a stored value that is no longer in any list stays selectable
    const cur = value.trim();
    if (cur && ![...byKey.values()].some((o) => o.name.toLowerCase() === cur.toLowerCase())) {
      byKey.set(`legacy:${cur.toLowerCase()}`, { name: cur, source: 'master' });
    }
    return [...byKey.values()].sort(
      (a, b) => a.name.localeCompare(b.name) || (a.username ?? '').localeCompare(b.username ?? ''),
    );
  }, [users, custodians, departments, value]);

  const needle = q.trim().toLowerCase();
  const shown = needle
    ? options.filter((o) => o.name.toLowerCase().includes(needle) || (o.username ?? '').toLowerCase().includes(needle))
    : options;
  const isSelected = (o: Option) =>
    o.userId ? o.userId === (valueUserId ?? '') : !valueUserId && o.name === value;

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!wrapRef.current?.contains(e.target as Node)) {
        setOpen(false);
        setQ('');
      }
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [open]);

  const pick = (name: string, userId: string | null = null) => {
    onChange(name, userId);
    setQ('');
    setOpen(false);
  };

  return (
    <div ref={wrapRef} className="relative">
      <Input
        id={id}
        value={open ? q : value}
        placeholder={placeholder}
        autoComplete="off"
        role="combobox"
        aria-expanded={open}
        aria-autocomplete="list"
        aria-controls={listId}
        onFocus={() => {
          const rect = wrapRef.current?.getBoundingClientRect();
          setDropUp(!!rect && window.innerHeight - rect.bottom < 260 && rect.top > 260);
          setQ('');
          setOpen(true);
        }}
        onBlur={(e) => {
          if (!wrapRef.current?.contains(e.relatedTarget as Node)) {
            setOpen(false);
            setQ('');
          }
        }}
        onChange={(e) => {
          setOpen(true);
          setQ(e.target.value);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            setOpen(false);
            setQ('');
          } else if (e.key === 'Enter' && open && needle) {
            e.preventDefault();
            if (shown[0]) pick(shown[0].name, shown[0].userId ?? null);
          }
        }}
        error={error}
        describe={describe}
      />
      {open && (
        <div
          id={listId}
          role="listbox"
          className={`absolute left-0 right-0 z-40 max-h-56 overflow-y-auto rounded-lg border border-gray-200 bg-white py-1 shadow-lg ${dropUp ? 'bottom-full mb-1' : 'mt-1'}`}
        >
          {allowNone && (
            <button
              type="button"
              role="option"
              aria-selected={!value}
              className="flex w-full items-center px-3 py-2 text-left text-sm text-gray-500 hover:bg-gray-50"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => pick('', null)}
            >
              {noneLabel}
            </button>
          )}
          {shown.length === 0 && (
            <div className="px-3 py-3 text-xs text-gray-400">No employee, department or custodian matches “{q}”.</div>
          )}
          {shown.map((o) => (
            <button
              key={`${o.source}:${o.userId ?? o.name}`}
              type="button"
              role="option"
              aria-selected={isSelected(o)}
              className={`flex w-full items-center gap-2 px-3 py-2 text-left text-sm hover:bg-gray-50 ${isSelected(o) ? 'bg-amber-50' : ''}`}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => pick(o.name, o.userId ?? null)}
            >
              <span className="min-w-0 truncate text-gray-800">{o.name}</span>
              {o.username ? (
                <span className="ml-auto shrink-0 font-mono text-[11px] text-gray-400">{o.username}</span>
              ) : (
                <span className="ml-auto shrink-0 text-[10px] text-gray-400">{o.source === 'department' ? 'department' : 'master list'}</span>
              )}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
