import { Badge, BadgeColor } from './ui';

/** Friendly labels — raw codes (DEPARTMENT_HEAD) read like error dumps in a chip. */
export const ROLE_LABELS: Record<string, string> = {
  SYSTEM_ADMIN: 'System Admin',
  ADMINISTRATION: 'Administration',
  DEPARTMENT_HEAD: 'Dept Head',
  BRANCH_HEAD: 'Branch Head',
  PURCHASING: 'Purchasing',
  FINANCE: 'Finance',
  MANAGEMENT: 'Management',
  MAINTENANCE_COORDINATOR: 'Maintenance',
  EMPLOYEE: 'Employee',
};
export const roleLabel = (r: string) => ROLE_LABELS[r] ?? r;

/** Stable badge order (power first, Employee last) so every row reads the same way.
 *  The API returns roles in unpredictable insertion order. */
const ROLE_ORDER = ['SYSTEM_ADMIN', 'ADMINISTRATION', 'DEPARTMENT_HEAD', 'BRANCH_HEAD', 'MANAGEMENT', 'FINANCE', 'PURCHASING', 'MAINTENANCE_COORDINATOR', 'EMPLOYEE'];
export const sortedRoles = (roles: string[]) =>
  [...roles].sort((a, b) => (ROLE_ORDER.indexOf(a) + 1 || 99) - (ROLE_ORDER.indexOf(b) + 1 || 99) || a.localeCompare(b));

/** One hue per meaning: yellow = superuser, blue = admin office, green = leadership,
 *  gray = regular roles. (red stays reserved for Disable/Delete/status badges.) */
export const ROLE_COLORS: Record<string, BadgeColor> = {
  SYSTEM_ADMIN: 'yellow',
  ADMINISTRATION: 'blue',
  DEPARTMENT_HEAD: 'green',
};

/**
 * Role chips for one table row: two badges plus a "+N" count, so a user with
 * many roles cannot make the row (or the whole table) wide on a small screen.
 * Hovering shows the full list.
 */
export function RoleChips({ roles, colors }: { roles: string[]; colors?: Record<string, BadgeColor> }) {
  const list = sortedRoles(roles);
  if (list.length === 0) return <span className="text-gray-400">—</span>;
  const full = list.map(roleLabel).join(', ');
  return (
    <div className="flex flex-nowrap items-center gap-1" title={full}>
      {list.slice(0, 2).map((r) => (
        <Badge key={r} color={colors?.[r] ?? 'blue'} title={r}>{roleLabel(r)}</Badge>
      ))}
      {list.length > 2 && <Badge color="gray" title={full}>+{list.length - 2}</Badge>}
    </div>
  );
}
