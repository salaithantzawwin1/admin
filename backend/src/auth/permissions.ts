// RBAC fine-grained permission catalog (Plan §4/§5).
// Codes must match backend/prisma/migrations/*_rbac_permissions/migration.sql seeds.
export const PERMISSIONS = {
  USERS_READ: 'users.read',
  USERS_MANAGE: 'users.manage',
  ORG_READ: 'org.read',
  ORG_MANAGE: 'org.manage',
  DEPARTMENTS_READ: 'departments.read',
  DEPARTMENTS_MANAGE: 'departments.manage',
  EMPLOYEES_READ: 'employees.read',
  EMPLOYEES_MANAGE: 'employees.manage',
  REQUESTS_READ_OWN: 'requests.read.own',
  REQUESTS_READ_ALL: 'requests.read.all',
  REQUESTS_CREATE: 'requests.create',
  APPROVALS_ACT: 'approvals.act',
  WORKFLOW_MANAGE: 'workflow.manage',
  FLEET_READ: 'fleet.read',
  FLEET_MANAGE: 'fleet.manage',
  CARS_ASSIGN: 'cars.assign',
  // The FYI acknowledgement a department manager/head gives on a car request.
  // Separate from approvals.act (that decides) and from the org-tree scope the
  // service already applies: this code is the manual escape hatch for a manager
  // who is not linked to an Employee row or a department.
  CARS_MANAGER_ACK: 'cars.manager-ack',
  // driver-initiated ferry trips (Telegram `/ferry`). There is deliberately no
  // `ferry.use`: a driver is a Driver row with no User account, so RBAC cannot
  // grant him anything — the Telegram chat binding is his authorisation.
  FERRY_MANAGE: 'ferry.manage',
  MEETING_ROOMS_ASSIGN: 'meeting-rooms.assign',
  FLEET_TYPES_MANAGE: 'fleet.types.manage',
  MEETING_ROOMS_FACILITIES_MANAGE: 'meeting-rooms.facilities.manage',
  INVENTORY_READ: 'inventory.read',
  INVENTORY_MANAGE: 'inventory.manage',
  SUPPLIERS_READ: 'suppliers.read',
  SUPPLIERS_MANAGE: 'suppliers.manage',
  LICENSES_READ: 'licenses.read',
  LICENSES_MANAGE: 'licenses.manage',
  PROCUREMENT_READ: 'procurement.read',
  PROCUREMENT_MANAGE: 'procurement.manage',
  // P2-3: raising a purchase request. Granted to every role that can create
  // today by default, so restricting it in the matrix never strands a
  // requester who already raises PRs (deny-memory protects revocations).
  PROCUREMENT_CREATE: 'procurement.create',
  // read-only AP visibility: vendor bills & the three-way match, WITHOUT the
  // supplier identity (masked server-side) and without approve/post (those
  // stay behind procurement.manage). See invoices.controller.ts.
  INVOICES_READ: 'invoices.read',
  ASSETS_READ: 'assets.read',
  ASSETS_MANAGE: 'assets.manage',
  MAINTENANCE_READ: 'maintenance.read',
  MAINTENANCE_MANAGE: 'maintenance.manage',
  PETTYCASH_READ: 'pettycash.read',
  PETTYCASH_MANAGE: 'pettycash.manage',
  PAYMENTS_READ: 'payments.read',
  PAYMENTS_MANAGE: 'payments.manage',
  ANNOUNCEMENTS_READ: 'announcements.read',
  ANNOUNCEMENTS_MANAGE: 'announcements.manage',
  MESSAGES_READ: 'messages.read',
  MESSAGES_REPLY: 'messages.reply',
  // User Manual pages: everyone reads (session only), IT / System Admin edits
  MANUAL_MANAGE: 'manual.manage',
  AUDIT_READ: 'audit.read',
  ATTACHMENTS_USE: 'attachments.use',
} as const;

export type PermissionCode = (typeof PERMISSIONS)[keyof typeof PERMISSIONS];

export const ALL_PERMISSION_CODES: PermissionCode[] = Object.values(PERMISSIONS);
