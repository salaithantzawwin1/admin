import { useState } from 'react';
import { Input } from './ui';

export function EmployeePicker({
  users,
  value,
  onChange,
}: {
  users: { id: string; fullName: string; username: string }[];
  value: string[];
  onChange: (ids: string[]) => void;
}) {
  const [q, setQ] = useState('');
  const needle = q.trim().toLowerCase();
  const shown = needle
    ? users.filter((u) => (u.fullName + ' ' + u.username).toLowerCase().includes(needle))
    : users;
  const toggle = (id: string) =>
    onChange(value.includes(id) ? value.filter((x) => x !== id) : [...value, id]);
  const chosen = users.filter((u) => value.includes(u.id));

  return (
    <div className="rounded-xl border border-gray-200 bg-white">
      <div className="flex items-center justify-between gap-2 border-b border-gray-100 px-2.5 py-2">
        <span className="text-xs font-medium text-gray-700">
          Employees{value.length > 0 && <span className="text-gray-400"> · {value.length} selected</span>}
        </span>
        <div className="flex items-center gap-1.5">
          {shown.length > 0 && (
            <button
              type="button"
              className="rounded px-1.5 py-0.5 text-[11px] font-medium text-blue-600 hover:bg-blue-50"
              onClick={() => onChange([...new Set([...value, ...shown.map((u) => u.id)])])}
            >
              Select all{needle ? ' shown' : ''}
            </button>
          )}
          {value.length > 0 && (
            <button
              type="button"
              className="rounded px-1.5 py-0.5 text-[11px] font-medium text-gray-500 hover:bg-gray-100"
              onClick={() => onChange([])}
            >
              Clear
            </button>
          )}
        </div>
      </div>

      <div className="px-2.5 py-2">
        <Input
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="Search name or username…"
          aria-label="Search employees"
          className="text-xs py-1.5"
        />
      </div>

      <div className="max-h-52 overflow-y-auto border-t border-gray-100 px-1 py-1">
        {shown.length === 0 && <div className="px-2 py-3 text-xs text-gray-400">No employee matches</div>}
        {shown.map((u) => (
          <label
            key={u.id}
            className="flex cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-sm hover:bg-gray-50"
          >
            <input
              type="checkbox"
              className="h-4 w-4 shrink-0 rounded border-gray-300 text-blue-600 focus:ring-blue-500"
              checked={value.includes(u.id)}
              onChange={() => toggle(u.id)}
            />
            <span className="min-w-0 truncate text-gray-800">{u.fullName}</span>
            <span className="ml-auto shrink-0 font-mono text-[11px] text-gray-400">{u.username}</span>
          </label>
        ))}
      </div>

      {chosen.length > 0 && (
        <div className="flex flex-wrap gap-1 border-t border-gray-100 px-2.5 py-2">
          {chosen.map((u) => (
            <span
              key={u.id}
              className="inline-flex items-center gap-1 rounded-full bg-blue-50 px-2 py-0.5 text-[11px] font-medium text-blue-700"
            >
              {u.fullName}
              <button
                type="button"
                onClick={() => toggle(u.id)}
                className="text-blue-400 hover:text-blue-700"
                aria-label={'Remove ' + u.fullName}
              >
                ×
              </button>
            </span>
          ))}
        </div>
      )}
    </div>
  );
}
