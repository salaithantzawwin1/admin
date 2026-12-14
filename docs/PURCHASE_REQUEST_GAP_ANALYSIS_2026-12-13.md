# AMS Purchase Request — Existing System Audit & Workflow Gap Analysis

Date: 2026-12-13 (Yangon)
Audited commit: `5aa4daa`
System URL audited: `http://192.168.100.117` (Production stack, port 80)
Method: read-only inspection of the actual codebase at `/opt/admin` plus read-only
`SELECT` counts on the Production database. No code, schema, configuration, or
production data was changed.

> **Stack correction:** The brief assumes Laravel. The live system is **NestJS +
> Prisma + PostgreSQL + React** (`backend/package.json`, `backend/prisma/schema.prisma`,
> `frontend/src`). There are no Laravel controllers, policies, or gates. Every
> "Laravel" item below is mapped to its actual equivalent (NestJS controller/service,
> `JwtAuthGuard`, `RequirePermissions`, Prisma models).

---

## 1. Executive Summary

The Purchase Request (PR) module already exists and is **not a stub**. It is a
two-entity design: the approval side lives on the shared workflow engine
(`RequestDocument`, `docType = PURCHASE_REQUEST`, doc number `PR-…`), and the
procurement fields live on `PurchaseRequest` / `PurchaseRequestItem`. Downstream,
Purchase Orders, Goods Receipts (GRN), RFQs/Quotations, Invoices, Payments, the
Asset Register, and Inventory Stock-In are all implemented and connected.

Of the 18 required capabilities:

| Classification | Count | Requirements |
|---|---|---|
| Fully Implemented | 8 | 6, 8, 9, 13, 15, 18 and (with note) 2 — see §7 |
| Partially Implemented | 6 | 3, 7, 10, 11, 12, 17 |
| Implemented but Requires Modification | 2 | 1, 4 |
| Not Implemented | 2 | 5 (IT review), 14 (requester-default custodian part) |
| Requires Business Decision | 0 blocking; 6 decisions listed in §12 | — |

The single largest gap is **Requirement 5 (conditional IT technical review)**:
there is no IT-head role, no technical-review step type, and no IT-specific
routing anywhere in the codebase. The second tier of gaps is precision/hardening:
approval-history role snapshots (Req 10), per-level step-duration/SLA reporting
(Req 11), custodian default/change-history completeness (Req 14/16), email
notifications (Req 17), and making Purpose and the Urgent required-date mandatory
(Req 2 — the fields exist but are optional today).

**No rewrite is needed.** Every requirement can be met by extending the existing
workflow engine, `ProcurementService`, `PurchaseOrdersService`, `AssetsService`,
and `InventoryService`. The recommended order and effort are in §11.

Live Production data at audit time (read-only counts): 2 PR documents
(1 APPROVED, 1 CANCELLED), 0 purchase orders, 0 RFQs, 0 GRNs, 3 assets,
10 inventory items. The procurement chain is built and tested but barely used in
Production yet — which makes this the safest moment to tighten it.

---

## 2. Existing System Architecture

| Layer | Technology / evidence |
|---|---|
| Backend | NestJS modules under `backend/src/*` (`procurement`, `workflow`, `assets`, `inventory`, `notifications`, `settings`, `auth`, `org`, `audit`, `telegram`, …) |
| ORM / DB | Prisma (`backend/prisma/schema.prisma`, ~2,400 lines) on PostgreSQL; migrations in `backend/prisma/migrations/` |
| Frontend | React + TypeScript in `frontend/src/pages` (`Procurement.tsx` 660 lines, `PurchaseOrders.tsx` 1220, `Rfqs.tsx` 1051, `Assets.tsx` 1592, `Inventory.tsx` 2394, `Settings.tsx` 2463) |
| Auth | `JwtAuthGuard` (`backend/src/auth/jwt-auth.guard.ts`) + custom RBAC: `RequirePermissions` decorator + `PermissionsGuard` (`backend/src/auth/permissions.guard.ts`),Permission catalog `backend/src/auth/permissions.ts`, default grants `backend/src/auth/permissions-seed.ts` |
| Notifications | In-app `Notification` rows + SSE push (`EventsService`) + best-effort Telegram mirror (`TelegramService.mirrorToUser`). **No email, no job queue** (no `nodemailer`/SMTP, no Bull — verified by grep of `backend/src` and `backend/package.json`) |
| Scheduling | NestJS `@Cron` hourly/daily jobs in-process (workflow escalation, head handoff, low-stock, …) |

### Key PR-related files

| Area | Files |
|---|---|
| PR + RFQ API | `backend/src/procurement/procurement.controller.ts` (386), `procurement.service.ts` (1278), `purchase-types.ts` (35) |
| Workflow engine | `backend/src/workflow/workflow.service.ts` (1441), `workflow.controller.ts` (219), `workflow-admin.service.ts` (192), `delegations.service.ts` |
| PO + GRN | `backend/src/procurement/purchase-orders.controller.ts` (114), `purchase-orders.service.ts` (559) |
| Invoices / Payments | `invoices.service.ts` (512), `payments.service.ts` (350), `ap-visibility.ts` |
| Assets | `backend/src/assets/assets.service.ts` (1188), `assets.controller.ts` (325) |
| Inventory | `backend/src/inventory/inventory.service.ts` (1603), `inventory.controller.ts` (393) |
| Org / heads | `backend/src/org/org.service.ts`, `department-heads.service.ts` |
| Frontend PR | `frontend/src/pages/Procurement.tsx`, `frontend/src/components/PurchaseRequestPanel.tsx` (124), `RequestDetail.tsx`, `Approvals.tsx` |
| Tests | `backend/test/procurement-pr.test.ts`, `procurement-pr-pricing.test.ts`, `procurement-visibility.test.ts`, `purchase-types.test.ts`, `purchase-orders.test.ts`, `rfq-recorded.test.ts`, `rfq-quotation-edit.test.ts`, `workflow-amount-routing.test.ts`, `assets.test.ts`, `inventory-asset-issue.test.ts` |

---

## 3. Current Purchase Request Workflow Diagram

```
Employee (Requester)
  │  POST /procurement/requests            (ProcurementService.create)
  │  • lines need estimatedUnitPrice > 0, OR askForPricing=true (blank = Admin prices)
  │  • purchaseType NORMAL/EMERGENCY/DIRECT/PETTY_CASH (EMERGENCY/DIRECT need reason)
  ▼
RequestDocument (DRAFT, docType=PURCHASE_REQUEST, PR-…)
  │
  ├─ if prices blank ──► Administration pricing queue
  │     PATCH /procurement/requests/:id/pricing  (procurement.manage)
  │     fills estimates ──► WorkflowService.submit(onBehalf) ──► PENDING_APPROVAL
  │
  └─ POST /requests/:id/submit  (WorkflowService.submit)
       • PR total must be > 0, else 400
       • §9 monthly-budget check per Account → 409 BUDGET_EXCEEDED
       • workflowFor(PURCHASE_REQUEST, estimatedTotal) picks the amount band
       ▼
PENDING_APPROVAL  ── level 1..N, one approver-role step at a time
  │  DEPARTMENT_HEAD step: only the head "on turn" of the requester's
  │  department (parent-dept then branch-head fallback; Administration may
  │  sign on the head's behalf). Handoff to next head after 24h (env).
  │  L1 stale >72h (env) ──► auto-escalate to next level (ESCALATION_AFTER_HOURS)
  ├─ APPROVE ──► next level … ──► APPROVED  (final approve hook fires)
  ├─ REJECT (comment required) ──► REJECTED  (terminal)
  ├─ RETURN (comment optional) ──► back to DRAFT (requester edits + resubmits)
  └─ CANCEL by requester (DRAFT/PENDING/SUBMITTED only) ──► CANCELLED
       ▼
APPROVED PR
  │  POST /purchase-orders  (Control 1: PR must be APPROVED)
  ▼
Purchase Order (DRAFT → APPROVED → PARTIALLY_RECEIVED → FULLY_RECEIVED → CLOSED)
  │  POST /purchase-orders/:id/grn   (Goods Receipt, per line qty)
  ├─ consumable line (inventoryItemId) ──► Stock-IN PURCHASE into StockTransaction ledger
  ├─ asset line + registerAsset ──► one Asset per accepted unit (registerFromGrnLine)
  └─ service line ──► recorded only, no stock/asset
       ▼
Invoice (3-way match PR/PO/GRN) ──► Payment
```

### Routes (evidence)

PR (base controller `procurement`, `JwtAuthGuard` on the whole controller):

| Method | Path | Guard in code |
|---|---|---|
| GET | `/procurement/requests` | login; own-only unless `procurement.read` (all) or `procurement.manage` (approved-all) |
| GET | `/procurement/requests/:requestId` | login + owner / `procurement.read` / approver (`workflow.canView`) |
| GET | `/procurement/pricing/count` | `procurement.manage` |
| POST | `/procurement/requests/:requestId/request-pricing` | login + owner (service check) |
| PATCH | `/procurement/requests/:requestId/pricing` | `procurement.manage` |
| POST | `/procurement/requests` | login (any authenticated user creates own PR) |
| PATCH | `/procurement/requests/:requestId` | login + owner + `status = DRAFT` (service checks) |
| GET | `/procurement/requests/:requestId/quoted-suppliers` | `procurement.read` |

Workflow (base controller ``, `JwtAuthGuard`):

| Method | Path | Notes |
|---|---|---|
| GET/POST | `/requests`, `/requests/inbox`, `/requests/inbox/count` | list / create generic doc / approver inbox |
| GET/PATCH | `/requests/:id` | detail / edit (module edit rules, e.g. PR owner+DRAFT) |
| POST | `/requests/:id/submit` | requester only (or `onBehalf` for pricing flow) |
| POST | `/requests/:id/approve` | current-step approver (role / head-on-turn / delegation / SYSTEM_ADMIN) |
| POST | `/requests/:id/reject` | same authority; **comment required in service** |
| POST | `/requests/:id/return` | same authority; back to DRAFT |
| DELETE | `/requests/:id` | cancel (requester, DRAFT/PENDING_APPROVAL/SUBMITTED) |
| POST | `/requests/:id/cancel-approved` | requester cancel of APPROVED/IN_PROGRESS via module hook |
| GET/POST/PATCH | `/delegations`, `/delegations/:id/end` | approval delegation CRUD |
| GET/POST/PATCH | `/workflows`, `/workflows/modules`, `/workflows/:id` | admin config, `users.manage` only |

PO/GRN: `GET/POST /purchase-orders`, `GET /purchase-orders/:id`,
`POST /purchase-orders/:id/approve|close|cancel|grn` (`purchase-orders.controller.ts`).
RFQ: `GET/POST/PATCH/DELETE /procurement/rfqs…` plus vendors/quotations/comparison
routes in `procurement.controller.ts`.
Assets: `@Controller('assets')` — CRUD, `POST /assets/:id/transfer`, costs,
components, QR, photo, and `POST /assets/register-from-po/:poItemId`.

### Statuses

- Document (`WorkflowStatus` enum): `DRAFT, SUBMITTED, PENDING_APPROVAL, APPROVED,
  REJECTED, CANCELLED, ON_HOLD, IN_PROGRESS, COMPLETED, CLOSED`. PRs in practice
  use DRAFT → PENDING_APPROVAL → APPROVED / REJECTED / CANCELLED (+ RETURN→DRAFT).
- PO status is a free `String` with a server-side transition table
  (`PO_TRANSITIONS`): `DRAFT→APPROVED→PARTIALLY_RECEIVED→FULLY_RECEIVED→CLOSED (+CANCELLED)`.
- Approval actions (`ApprovalActionType`): `SUBMIT, APPROVE, REJECT, RETURN, FINAL_APPROVE`.
- PR priority (`PurchasePriority`): `NORMAL, URGENT`. Purchase type (`String`,
  validated in code): `NORMAL / EMERGENCY / DIRECT / PETTY_CASH`.

### Validation (DTO in `procurement.controller.ts`, service in `procurement.service.ts`)

`CreatePurchaseRequestDto`: `title?`, `justification?` (≤2000, optional),
`requiredDate?` (string ≤32 — **not** `@IsISO8601`), `priority? ∈ {NORMAL,URGENT}`,
`budgetCode?` (≤64), `purchaseType?`, `purchaseReason?` (service-mandatory for
EMERGENCY/DIRECT), `sourceSupplyRequestId?`, `askForPricing?`, `items[]` (≥1;
`description` 1–200, `quantity ≥1`, optional `unit`, optional `estimatedUnitPrice`,
optional `accountId`/`assetId`).
Service `normalizeItems()`: price must be `> 0` unless `askForPricing`; description
and quantity ≥1 mandatory. `update()` re-validates the same way and requires
owner + DRAFT. **Purpose (`justification`) is optional at DTO, service, and UI
(label literally says "(optional)")** — see Req 2.

---

## 4. Existing Database Schema Summary

Relevant migrations (in order): `00000000000002_phase2_workflow` (workflow tables),
`00000000000044_procurement_foundation` (PR/PO base), `00000000000045_workflow_amount_bands`,
`00000000000054_assets_pettycash`, `00000000000056_purchase_types`,
`00000000000057_asset_setup_custodians`, `00000000000060_asset_spec_fields`,
`00000000000061_asset_costs`, `00000000000063_stock_asset_link`,
`00000000000064_stock_purchase_account`, `00000000000065_asset_installations`,
`00000000000089_rfq_needs_no_approval`, `20261209120000_department_tree_branch_head`,
`20261209150000_multi_heads`.

| Table (model) | Key fields | Notes |
|---|---|---|
| `request_documents` (`RequestDocument`) | `docNumber` unique, `docType`, `status`, `requesterId`, `departmentId?`, `currentLevel`, `totalLevels`, `escalated`, `headTurnUserId?`, `headTurnAt?`, `submittedAt?`, `archivedAt?` | Shared workflow document; PR approval state lives here |
| `purchase_requests` (`PurchaseRequest`) | `requestId` unique FK, `requiredDate?`, `priority`, `justification?`, `budgetCode?`, `purchaseType`, `purchaseReason?`, `sourceSupplyRequestId?` | No `purpose` column name — `justification` is the Purpose field |
| `purchase_request_items` | `description`, `quantity`, `unit?`, `estimatedUnitPrice?` (Decimal 12,2), `accountId?`, `assetId?` | **No category field on the line** (see Req 4) |
| `approval_workflows` / `approval_steps` | `module`, `name`, `active`, `minAmount?`, `maxAmount?`; step `level`, `roleName`, `minApprovals` | Amount bands already modelled |
| `approval_actions` | `requestId`, `level`, `approverId`, `action`, `comment?`, `previousStatus`, `newStatus`, `createdAt` | **No role snapshot, no on-behalf fields** (see Req 10) |
| `approval_delegations` | `fromUserId`, `toUserId`, `startAt`, `endAt`, `status`, `reason?` | Fallback via delegation exists |
| `purchase_orders` / `purchase_order_items` | `poNumber` unique, `purchaseRequestId?`, `supplierId`, `status` (String), `unitPrice`, `accountId?`, `assetId?`, `inventoryItemId?` | Actual price is PO-line `unitPrice` |
| `goods_receipts` / `goods_receipt_items` | `grnNumber` unique, `receivedById`, `locationId?`; per line `orderedQty/receivedQty/acceptedQty/rejectedQty` | Partial receiving is per-line |
| `quotation_requests` (+`rfq_vendors`, `quotations`, `quotation_items`, `quotation_comparisons`) | `docNumber` unique `RFQ-…`, `status OPEN/CLOSED/CANCELLED`, `purchaseRequestId?`, `notes?`, `specification?`, `dueDate?` | RFQ is its own record, not a workflow doc |
| `assets` / `asset_categories` / `locations` / `custodians` | `assetCode` unique, `categoryId?`, `serialNumber?`, **`custodian` free-text `String?`**, `locationId?`, `status`, `specs` Json, `purchaseCost` | Custodian is a snapshot string, not a user FK |
| `asset_movements` | `type` (REGISTER/TRANSFER/DISPOSE/…), `fromLocationId?`, `toLocationId?`, `note?` | **No custodian from/to columns** |
| `asset_costs` | `kind`, `amount`, `accountId?`, `supplierId?`, `sourceType` (MANUAL/INVOICE/ASSET_INSTALL), `@@unique([sourceType, sourceId])` | Cost ledger; purchase price stays on `Asset.purchaseCost` |
| `inventory_items` | `code` unique, `category` enum, `balance` (Int, only via transactions), `minStock`, `reorderLevel?`, `lastUnitPrice?` | **No warehouse table** — single stock pool |
| `stock_transactions` | `type PURCHASE/ISSUE/RETURN/ADJUSTMENT`, `quantity` signed, `balanceAfter`, `unitPrice?`, `supplierId?`, `accountId?`, `requestId?`, `assetId?`, `purpose?` | Immutable ledger; balanceAfter is the audit trail |
| `notifications` | `userId`, `type` enum, `title`, `body?`, `link?`, `requestId?`, `dedupeKey?` unique | In-app only; Telegram is a mirror |
| `audit_logs` (`AuditLog`) | `userId?`, `username?`, `action`, `module`, `recordId?`, `oldValue/newValue` Json, `ipAddress?`, `userAgent?`, `severity` | Append-only by convention (no update/delete code paths found for approvals) |
| `system_settings` | `key` unique, `value` String | Key-value settings store (telegram, holidays, timetable, ldap) |
| `users` / `roles` / `user_roles` / `permissions` / `role_permissions` / `role_permissions_denied` | RBAC tables | Role is an enum `RoleName` (below) |
| `departments` / `branches` / `employees` / `department_heads` / `branch_heads` | `headEmployeeId?` + priority backup lists (`headList`), `parentId` dept tree | Head resolution chain already built |

---

## 5. Existing Roles and Permissions

`RoleName` enum (8 values): `SYSTEM_ADMIN, ADMINISTRATION, DEPARTMENT_HEAD,
PURCHASING, FINANCE, MANAGEMENT, MAINTENANCE_COORDINATOR, EMPLOYEE`.

There is **no `BRANCH_HEAD` role** and **no IT role**. Branch heads exist as org
data (`Branch.headEmployeeId` + `BranchHead` backups), not as an approver role.

| Required role | Exists? | Evidence |
|---|---|---|
| Employee / Requester | Yes — `EMPLOYEE` | Any authenticated user can create a PR (`POST /procurement/requests` has no permission decorator; service stamps `requesterId = actor`); own-only visibility without `procurement.read` |
| IT Department Head | **No** | Zero hits for an IT-head role/permission in `backend/src`, `frontend/src`, schema. "IT Department" appears only as an example department name (`Departments.tsx` placeholder). A department *named* IT can exist as org data, and its head can be a `DEPARTMENT_HEAD` step holder for that department — but there is no IT-specific step or rule |
| Administration | Yes — `ADMINISTRATION` + `procurement.manage` | Default grants: `procurement.read/manage`, `inventory.*`, `assets.*`, `suppliers.*` (`permissions-seed.ts`). Administration also: prices PRs (`priceAndSubmit`), signs Department-Head steps on behalf, auto-signs its own department's steps |
| Department Head / Manager | Yes — `DEPARTMENT_HEAD` role **and** org heads | Head-step authority comes from org resolution (`DepartmentHeadService.headUserIds`: configured head → backups → `DEPARTMENT_HEAD` role holders in dept → parent dept → branch heads), *not* from holding the role alone |
| Branch Head / Manager | Org data only | `Branch.headEmployeeId` + `BranchHead` priority list; used as the fallback when a department (and parents) have no head (`department-heads.service.ts` `resolve()`). Cannot be a workflow step role today |
| System Administrator | Yes — `SYSTEM_ADMIN` | Superuser bypass in `approve()`/`assertApproverForStep()`; every permission granted dynamically; workflow config requires `users.manage` |

Authorization model: **custom RBAC, not Laravel Policies/Gates.** Three layers:
(1) route permission codes via `@RequirePermissions(...)` + `PermissionsGuard`;
(2) role-based step authority inside `WorkflowService.approve/reject/return`
(server-side transition validation, separation of duties: requester can never act
on own request; optimistic-claim transaction so only one approver wins);
(3) record visibility in services (owner / `procurement.read` / approver).

Note: `POST /procurement/requests` and `POST …/request-pricing` carry **no**
permission code — any logged-in user can raise a PR. That matches "Employee /
Requester" but means there is no way to restrict PR creation to specific roles
without adding a code (see §11, task P2-3).

### Live workflow configuration (Production DB, read-only)

Four active `PURCHASE_REQUEST` bands already configured:

| Band (MMK) | Steps |
|---|---|
| up to 500,000 | L1 DEPARTMENT_HEAD |
| 500,001 – 2,000,000 | L1 DEPARTMENT_HEAD → L2 ADMINISTRATION |
| 2,000,001 – 10,000,000 | L1 DEPARTMENT_HEAD → L2 ADMINISTRATION → L3 FINANCE |
| above 10,000,000 | L1 DEPARTMENT_HEAD → L2 ADMINISTRATION → L3 FINANCE → L4 MANAGEMENT |

GENERIC_REQUEST fallback: L1 DEPARTMENT_HEAD → L2 MANAGEMENT.
`workflow-admin.service.ts` enforces: ≥1 active workflow per module, ≤1 unbounded
default, non-overlapping bands, and **steps become immutable once the module has
any approval action** (protects in-flight chains).

---

## 6. Existing Asset / Inventory Integration

### Asset Register (`/assets`, UI `/asset-register`)

- Models: `Asset`, `AssetCategory` (with per-category `specFields` Json),
  `Location`, `Custodian` (master picker list), `AssetMovement`, `AssetCost`,
  `AssetInstallation`.
- Tag/code: `Asset.assetCode` unique (e.g. `AST-COP-001`). Auto-generated by
  `AssetsService.nextAutoCode(categoryName)` via `NumberingService.nextAssetCode(prefix)`,
  retrying up to 10 allocations on collision; manual codes are duplicate-checked
  in `create()`/`update()` with `ConflictException`. DB unique constraint is the backstop.
- Custodian: free-text snapshot `Asset.custodian` (deliberate design comment:
  "history never rewrites itself when this list is renamed"). Settable at create,
  update, register-from-PO, and transfer. **Not** defaulted to the requester.
- Lifecycle/history: `REGISTER` movement on create; `update()` writes
  DISPOSE/RESTORE/MAINTENANCE/TRANSFER movements; `transfer()` writes a TRANSFER
  movement + `ASSET_TRANSFERRED` audit with old/new location **and custodian**.
  `AssetCost` ledger records later spend; `@@unique([sourceType, sourceId])`
  prevents double-posting an invoice line.
- PR integration: `PurchaseRequestItem.assetId?` (optional link to an existing
  asset) and `PurchaseOrderItem.assetId?` (provenance back-reference).

### Inventory

- Models: `InventoryItem` (`balance` Int — "never edited directly — only via
  transactions"), `StockTransaction` ledger with `balanceAfter`.
- `InventoryService.applyTransaction()` row-locks the item (`SELECT … FOR UPDATE`),
  rejects negative balances, updates balance, writes the ledger row — atomically.
  `postStockIn()` (PURCHASE), `restock()`, `issueToAsset()`, ISSUE/RETURN/ADJUSTMENT.
- **Warehouses: none.** There is no warehouse model; stock is one pool per item.
  GRN has an optional `locationId` (receiving location) but stock posting does not
  split by warehouse.
- Duplicate prevention: PO/GRN is the Stock-In path (over-receiving guard);
  manual `restock()` has no idempotency key (double-click = two ledger rows).

### PO / GRN / receiving (the PR→Asset/Inventory bridge)

- `PurchaseOrdersService.create()`: Control 1 — linked PR must be `APPROVED`;
  PO also allowed without a PR (ad-hoc) but then approval is an explicit act.
  Account per line is required and existence-checked; §9 budget check at PO stage.
- `transition('approve')`: re-checks Control 1; PO total >110% of PR estimate
  (`PO_ESTIMATE_TOLERANCE = 0.1`) requires a second explicit confirm
  (`ESTIMATE_EXCEEDED` 409). Estimated vs actual separation is real (see Req 13).
- `createGrn()`: per-line `received = accepted + rejected` enforced; cumulative
  accepted across GRNs can never exceed ordered (partial receiving supported);
  consumable lines (`inventoryItemId`) post Stock-IN via `postStockIn()` inside the
  GRN transaction; non-stock accepted lines with `registerAsset !== false` create
  **one Asset per accepted unit** via `registerFromGrnLine()` (cost = PO line unit
  price, date = GRN date, description carries PO/GRN provenance). Asset-creation
  failure does **not** roll back the receipt — it is reported as a warning to
  register by hand. Requester is notified on receipt.

---

## 7. Requirement-by-Requirement Gap Analysis

Classification key: **Fully Implemented** · **Partially Implemented** ·
**Implemented but Requires Modification** · **Not Implemented** ·
**Requires Business Decision**. Every row cites code evidence; "no hits" means a
grep over `backend/src`, `frontend/src`, and `schema.prisma` returned nothing.

### Req 1 — Global requester pricing ON/OFF and per-line Administration estimation
**Implemented but Requires Modification.**
Per-line Administration estimation exists and is well built:
`CreatePrInput.askForPricing`, `normalizeItems(..., requirePrice=false)` allows
blank `estimatedUnitPrice`; `POST …/request-pricing` + `notifyPricingNeeded()`
(buyers = holders of `procurement.manage`, 24h dedupe); pricing queue
`GET /procurement/pricing/count`; `priceAndSubmit()` fills estimates and submits
into approval on the requester's behalf, then notifies the requester.
`WorkflowService.submit()` refuses a PR whose total is 0, so unpriced lines can
never enter approval.
Gap: there is **no global ON/OFF switch**. Requesters can always choose
"ask Administration to price" per PR (`askForPricing=false` default in UI).
A global gate needs a new `SystemSetting` key (e.g. `procurement.requester_pricing`)
checked in `create()/update()` + DTO validation + UI field disable. Default at
migration must be ON (current behaviour) to preserve compatibility.

### Req 2 — Mandatory Purpose and conditional Urgent Required Date
**Partially Implemented.**
`PurchaseRequest.justification` exists (schema, DTO ≤2000, UI textarea) and
`requiredDate` + `priority` (NORMAL/URGENT) exist — but all are optional:
DTO marks them `@IsOptional`, service stores `undefined` when blank, UI labels
Purpose "(optional)" (`Procurement.tsx:643`) and the date has no urgent rule.
Required changes are small and explicit: make `justification` mandatory in DTO +
`normalizeItems`-style service check (with a grandfather rule: only enforced on
create/edit of DRAFTs, never retroactively on existing rows); add conditional
rule "if `priority = URGENT` then `requiredDate` mandatory (and arguably ≥ today)"
in service + DTO + UI. Also tighten `requiredDate` from free string to
`@IsISO8601` date validation. Existing APPROVED/CANCELLED rows are untouched
because enforcement is at write time only.

### Req 3 — Configurable Purchase Type and Budget Code visibility
**Partially Implemented.**
Purchase Type is a fixed code list (`PURCHASE_TYPES` in `purchase-types.ts`:
NORMAL/EMERGENCY/DIRECT/PETTY_CASH, stored as `String` on PR and PO, with the
mandatory-reason rule for EMERGENCY/DIRECT). It is **not** settings-driven:
no `SystemSetting` key, no enable/disable per type, no custom types. Budget Code
is a free-text optional `budgetCode` on the PR, always shown in
`PurchaseRequestPanel`. There is no visibility toggle for either field.
To implement: add settings keys (e.g. `procurement.purchase_type_enabled`,
`procurement.budget_code_visible`) + a validation branch in
`normalizePurchaseType()` callers + UI show/hide. The stored values stay as-is,
so old PRs render identically when the toggle is ON (the default).

### Req 4 — Administration-owned Category confirmation and correction audit
**Implemented but Requires Modification** (in fact: mostly *different* today).
There is **no category field on `PurchaseRequestItem`** at all — lines carry only
`description`, `unit`, `estimatedUnitPrice`, `accountId?`, `assetId?`. The closest
existing concepts: (a) PO-line `accountId` (chart of accounts, assigned at PO
stage, "the PR form no longer asks requesters for it" — `purchase-orders.service.ts`
comment), existence-checked at PO create; (b) `AssetCategory` on assets.
So "Administration confirms/corrects the line category" cannot be audited today
because the requester never supplies a category and Administration never confirms
one. Options (business decision, §12): map "Category" to `accountId` and add a
confirm/correct step at pricing/PO time with before/after audit
(`PURCHASE_REQUEST_PRICED` already audits totals; extend `oldValue/newValue`
per-line), **or** add a real `category` on `PurchaseRequestItem` (nullable,
backfilled NULL) confirmed at `priceAndSubmit()`. Either way the audit trail must
record old → new + actor; `AuditLog` already supports it.

### Req 5 — Conditional IT technical review with mandatory comments and revision loop
**Not Implemented.**
Evidence of absence: no IT role in `RoleName`, no `technical-review` step type,
no conditional-step concept in `ApprovalStep` (only `level/roleName/minApprovals`),
no IT-routing code in `workflow.service.ts`, no UI. The generic machinery a
review loop would need *does* exist and should be reused: `RETURN` action sends a
document back to DRAFT with a comment (`returnToRequester`), `REJECT` requires a
comment, and steps are role-based — so a fixed "L0.5 IT review" step is just a
workflow-configuration change **if** an IT approver role exists. Options:
(a) add `IT_HEAD` to the `RoleName` enum + a department-scoped head resolution
mirroring `DEPARTMENT_HEAD` (head-of-IT-department only, for IT-subject PRs);
(b) reuse `DEPARTMENT_HEAD` of the department named "IT" via configuration.
Conditional insertion (only when category/type matches) is **not** supported by
`workflowFor()` today — it resolves one band workflow per docType+amount.
Mandatory review comments: `reject()` already mandates a comment; `return()`
does not (comment optional) — the revision loop would need `return` to require a
comment when the current step is the IT step. This is the largest build item.

### Req 6 — Estimation completeness gating
**Fully Implemented.**
Three independent gates: (1) create/update — `normalizeItems()` rejects
blank/zero prices unless `askForPricing` (then the PR is DRAFT-only and cannot be
submitted); (2) `WorkflowService.submit()` — PR total 0 → 400 "Every purchase
request line needs an estimated unit price"; (3) `priceAndSubmit()` — refuses to
submit while any line lacks a price, listing the offending lines. The pricing
queue count (`pricingQueueCount()`) is exactly "DRAFT PRs with a blank line".

### Req 7 — Department Head and Branch Head approval routing
**Partially Implemented.**
Department Head: fully implemented and strong — org-based resolution
(configured head → backups in priority → `DEPARTMENT_HEAD` role holders →
parent department → branch heads), sequential "on-turn" holder with 24h handoff
(`advanceHeadTurns`, `HEAD_HANDOFF_AFTER_HOURS`), department scoping enforced in
`approve()`/`assertApproverForStep()`, Administration-on-behalf signing.
Branch Head: exists **only as fallback** inside head resolution (when no
department/parent head is found) — there is no `BRANCH_HEAD` role and a workflow
step cannot require "the branch head" specifically. All four live PR bands start
with a DEPARTMENT_HEAD step, so in practice branch heads only ever act through
the fallback. If the business wants an explicit Branch Head step (e.g. for
multi-branch orgs), it needs: a `BRANCH_HEAD` step role handled like
`DEPARTMENT_HEAD` in `approve()`/`approverUserIds()`, resolved from
`Branch.headEmployeeId`/`BranchHead`. Deadlock note: a requester with no
department (or a department chain with no head anywhere) has **no eligible
approver** — only Administration-on-behalf or SYSTEM_ADMIN can unblock it; see §8 risks.

### Req 8 — Global amount threshold with future Department-level overrides
**Fully Implemented** (global part), with the override seam present.
`ApprovalWorkflow.minAmount/maxAmount` + `workflowFor(docType, amount)` +
`amountFor()` (PR estimated total) implement amount bands; `workflow-admin.service.ts`
guarantees disjoint bands and one unbounded default; Settings UI tab
`/settings?tab=workflows` edits them (`users.manage` only). Live bands are listed
in §5. Department-level override is **not** built — but the seam is obvious:
`amountFor()` already knows `request.departmentId` is available on the document,
so a future `departmentId` column on `approval_workflows` (nullable = global)
plus a department-first lookup in `workflowFor()` adds it without touching callers.

### Req 9 — RFQ record-only functionality with attachments and notes
**Partially Implemented.**
Record-only: implemented well beyond the requirement — `QuotationRequest`
(`RFQ-…`, OPEN/CLOSED/CANCELLED, optional link to an approved PR), vendors
(`RfqVendor`, unique per RFQ+supplier), quotations with per-line
price/tax/discount/delivery/warranty, one comparison/decision per RFQ with a
mandatory `selectionReason`, PO supplier defaulting from the winning quote.
Notes: `notes`, `specification`, per-quote `note`, contact reasons exist.
Attachments: **no** — RFQ/quotation rows have no attachment relation;
`QuotationComparison.supportingDocument` is a free-text reference only. The
generic `Attachment` table supports `requestId`/`invoiceId`/`announcementId`
owners but has **no `rfqId`/quotation owner**, and no PR/RFQ upload UI calls it.
Fix is additive: nullable `rfqId` (+ maybe `quotationId`) on `Attachment`,
guarded upload/download routes, UI on the RFQ page.

### Req 10 — Immutable Approval History with role snapshots and comment visibility
**Partially Implemented.**
Immutable: in practice yes — approval history is append-only `ApprovalAction`
rows; a grep found **no** `approvalAction.update/delete` anywhere in `backend/src`,
and `AuditLog` is likewise write-only. Every transition (submit/approve/reject/
return/final/auto-sign/escalate) writes an action with `previousStatus/newStatus`
and an accompanying `AuditLog`.
Role snapshots: **missing** — `ApprovalAction` stores `approverId` and `level`
only; it does not snapshot the approver's role at decision time, the workflow
band/step definition used, or on-behalf identity (Administration signing for a
head is encoded only by appending text to `comment`; delegation crediting exists
in `resolveDelegation()` but the delegated-from user is not persisted on the row).
Comment visibility: comments are stored and shown to requester/approvers
(`RequestDetail`/history UI), but there is no visibility *rule* (e.g. internal vs
requester-visible) — `comment` is a single field visible to every viewer.
Additive fix: nullable snapshot columns on `approval_actions`
(`roleName`, `workflowId`, `actingForId?`) written at decision time; old rows stay
NULL and render from `approverId` as today.

### Req 11 — Step duration tracking and SLA escalation
**Partially Implemented.**
Tracking substrate exists: `RequestDocument.submittedAt`, `headTurnAt` (step
handoff clock), `ApprovalAction.createdAt` per level — so per-step durations are
*derivable*, but there is no duration field/report and no per-step SLA config.
Escalation exists in two narrow forms: (a) hourly cron escalates **Level-1**
requests pending > `ESCALATION_AFTER_HOURS` (default 72, env var) to the next
level, writing a RETURN-typed action + ESCALATED notifications; (b) head-step
handoff after `HEAD_HANDOFF_AFTER_HOURS` (default 24). Gaps: escalation only
fires at level 1 (a request stuck at L2/L3 forever never escalates); thresholds
are env vars, not settings/UI; no SLA breach report. Minimal build: generalise
the cron to "any level older than N hours since `levelEnteredAt`" — needs a new
`levelEnteredAt` stamp (set on submit/approve/return) — plus an optional
per-workflow `slaHours` settings key. Duration reporting can then be computed
from `ApprovalAction.createdAt` differences without new history tables.

### Req 12 — Partial receiving and per-line Asset/Inventory disposition
**Fully Implemented** at the GRN layer (with one modelling caveat).
`createGrn()` supports multiple GRNs per PO (partial deliveries), per-line
`ordered/received/accepted/rejected` with `accepted + rejected = received`
enforced and a cumulative over-receiving guard. Disposition per line is decided
by the PO line shape: `inventoryItemId` set → Stock-IN; non-stock line →
`registerAsset` flag chooses service (record only) vs one Asset per accepted
unit. Caveat: disposition is a property of the **PO line**, not a free choice at
receiving time for the same line (a line is either consumable or asset/service),
and the asset back-reference `PurchaseOrderItem.assetId` stores only the *first*
unit (multi-unit provenance lives in `Asset.description` + audit). If the business
needs mixed disposition of one received line (part stock, part asset), that is a
small GRN-line extension (`disposition` per GRN line). See §12 decision Q4.

### Req 13 — Actual purchase price separation from estimated price
**Fully Implemented.**
Estimated: `PurchaseRequestItem.estimatedUnitPrice` (nullable = pending pricing).
Actual: `PurchaseOrderItem.unitPrice` (required, Decimal), flowing into
`StockTransaction.unitPrice` for stock and `Asset.purchaseCost` for assets.
The two are never overwritten into each other; PO approval compares actual vs
estimate with the 10% tolerance + explicit confirm (§6). `InventoryItem.lastUnitPrice`
tracks the latest actual purchase price separately as a display fallback.

### Req 14 — Asset creation with duplicate checking and Requester-default Custodian
**Partially Implemented.**
Duplicate checking: yes — unique `assetCode` (DB) + service pre-checks +
auto-code collision retries; PO-line registration refuses a second registration
on the same line (`item.assetId` guard) and refuses stock lines; GRN auto-register
is idempotent per line via the same guard. Serial-number duplicates are **not**
checked (serial is free text, no unique index) — if serial uniqueness is a
business rule it must be added (nullable-unique needs care in Postgres/Prisma).
Requester-default custodian: **no**. `registerFromGrnLine()` creates assets with
no custodian; `registerFromPoLine()` takes an optional custodian from the form.
The PR requester is available in neither path today (GRN knows the PO→PR→requester
chain — it already notifies the requester — so defaulting
`custodian = requester.fullName` is a few lines, but it is a business decision:
the system deliberately treats custodian as a free-text snapshot, and
`AssetsService.incomplete()` already lists assets with blank custodian for
follow-up).

### Req 15 — Inventory Stock In integration and stock movement auditing
**Fully Implemented.**
GRN consumable acceptance posts PURCHASE transactions through the existing
`InventoryService.postStockIn()`/`applyTransaction()` into the same
`StockTransaction` ledger used by manual restock/issue — no parallel stock
system, row-locked, negative-balance guarded, `balanceAfter` recorded, with
`unitPrice`, `supplierId`, reference (GRN number), and creator. Manual Stock-In
(`restock()`) requires `inventory.manage`. Audit: every movement is a ledger row
plus `GRN_CREATED` audit entries.

### Req 16 — Custodian change history
**Partially Implemented.**
Present: `transfer()` writes a `TRANSFER` `AssetMovement` and an
`ASSET_TRANSFERRED` audit with old/new custodian; `update()` writes an audit row
but — evidence gap — its `oldValue/newValue` capture status/location/name/code/specs
and **not custodian**, so a custodian-only edit via `update()` leaves a movement
gap (audit still fires, but without the custodian delta and without a movement row).
`AssetMovement` itself has no custodian columns. Minimal fix: add custodian to the
`update()` audit delta (and optionally `fromCustodian/toCustodian` columns on
`asset_movements`, nullable, for reporting). History is never rewritten because
`Asset.custodian` is a snapshot string — good for immutability, bad for
"who held this asset" queries by user (no user FK).

### Req 17 — Notification coverage for every workflow transition
**Partially Implemented.**
In-app coverage is broad: SUBMITTED/REJECTED/RETURNED/FINAL_APPROVED/CANCELLED/
ESCALATED/DELEGATED types exist and are fired on submit (approvers), approve
(next step or final), reject/return (requester, with comment), cancel (current
approvers), escalation (approvers + requester), head handoff (next head),
pricing-needed (buyers, deduped 24h), priced-and-submitted (requester),
GRN received (requester + OSR requester), PO created/approved (audit; in-app
notify is thinner here). Telegram mirrors every in-app notification to bound
users, and workflow has Telegram approve/reject cards for the current approvers.
Gaps: (1) **no email at all** — no SMTP/nodemailer anywhere; (2) no queue —
notifications are synchronous DB writes + fire-and-forget Telegram (a failed
Telegram mirror is logged and lost, by design comment "must never fail the flow");
(3) some transitions notify only one side (e.g. intermediate APPROVE notifies the
next approvers but not the requester — arguably correct, but it is not "every
transition → every party"); (4) PO approval/receipt notifications exist for GRN
but PO-create/approve do not notify the PR requester.

### Req 18 — Backward compatibility with existing Purchase Requests
**Fully Implemented** (by design, and the pattern to continue).
The codebase consistently uses additive, nullable evolution: `purchaseType`
defaults `NORMAL`, `estimatedUnitPrice`/`accountId`/`assetId` nullable with
comments "the column stays nullable so lines created before this phase remain
valid", `headTurnUserId` NULL means "not routed yet" (old rows behave as before),
workflow steps freeze once actions exist, `SENT_TO_VENDOR` legacy PO status is
still accepted by transitions/GRN, and the `Custodian` free-text snapshot keeps
history stable. Any new column from §11 must follow the same rule: nullable, no
backfill that rewrites history, enforcement only on new writes.

---

## 8. Identified Bugs and Workflow Risks

1. **Deadlock — headless department chain (HIGH).** `headUserIds()` returns `[]`
   when a department, its parents, and its branch have no active head. A
   DEPARTMENT_HEAD step then has no eligible approver; only Administration-on-behalf
   or SYSTEM_ADMIN can sign. Nothing warns at submit time. Mitigation: pre-submit
   check in `submit()` — if the resolved first step is DEPARTMENT_HEAD and
   `headHolder()` is null, refuse with a clear message (or auto-route to
   Administration). Same risk if the requester's employee row has no department
   (`departmentId` resolved from employee record at PR create; null → head steps
   can never resolve).
2. **Escalation only at Level 1 (MEDIUM).** `escalateStaleRequests()` filters
   `currentLevel = 1`. A PR stuck at FINANCE/MANAGEMENT never escalates. As bands
   gain levels this becomes the common case.
3. **Auto-sign Administration steps (MEDIUM, by design but surprising).** When the
   *requester* holds ADMINISTRATION, their own ADMINISTRATION steps are
   auto-signed at submit/approve-time (recorded as APPROVE actions by the
   requester). Separation of duties is preserved for other roles, but reports
   counting "Administration approvals" will include self-signatures. Ensure Req 10
   snapshots capture `autoApproved` (audit log already flags it; the action row does not).
4. **Custodian-delta gap on asset update (LOW).** `assets.update()` audit omits
   custodian old/new; custodian-only edits are not movement-tracked (Req 16).
5. **Serial numbers not unique (LOW).** Two assets can share a serial; duplicate
   prevention covers `assetCode` only.
6. **Manual restock has no idempotency (LOW).** Double-submit of `restock()` posts
   twice. GRN path is protected by the over-receiving guard + transaction.
7. **`requiredDate` is a free string (LOW).** DTO allows any ≤32-char string;
   service parses to Date and 400s on garbage, but there is no ISO/format contract
   and no past-date rule.
8. **Notification loss is silent (LOW).** Telegram mirror failures are logged
   only; there is no retry/outbox. In-app rows are authoritative, so impact is
   limited to Telegram-only users.
9. **Amount-band routing uses live estimates (MEDIUM).** `workflowFor()` is
   re-resolved on every approve/reject/notify from *current* line prices. Prices
   cannot change after submit today (PR edit is DRAFT-only), so this is safe now —
   but `priceAndSubmit()` shows the pattern to keep: any future post-submit price
   edit must freeze the resolved workflow on the document.
10. **`minApprovals` on steps is stored but the engine advances on first approval
    (LOW / verify).** `ApprovalStep.minApprovals` defaults 1; `approve()` advances
    the level on a single signature (the conditional-update claim ensures one
    winner). Multi-signature steps (2-of-n) are **not** enforced by the engine —
    do not promise them in workflow design until implemented.

## 9. Recommended Architecture

Extend, do not parallel-build. Concretely:

- **Settings:** keep the `SystemSetting` key-value pattern for global toggles
  (Req 1, 3, 11 thresholds). Keys are namespaced (`procurement.*`), read through
  small typed helpers next to the consuming service, written only from
  `SettingsController` (`users.manage`), exactly like `telegram.*`/`holidays.*`.
- **Workflow config:** keep `ApprovalWorkflow` bands; add nullable
  `departmentId` for future Req 8 overrides; resolve department-band → global-band
  → GENERIC in `workflowFor()`. Freeze the resolved `workflowId` + step role on
  `RequestDocument` at submit (new nullable columns) so history and routing can
  never drift — this also delivers most of Req 10's snapshot need.
- **IT review (Req 5):** prefer the reuse path first — a dedicated `IT_HEAD`
  step role resolved like `DEPARTMENT_HEAD` but scoped to the IT department's
  head chain, inserted only when a cheap trigger matches (new nullable
  `PurchaseRequest.reviewCategory`/line category from Req 4, or purchaseType).
  Conditional step insertion belongs in `submit()` (build the effective step list
  once, freeze it), not in `approve()`. Reuse RETURN for the revision loop and
  make `return()` require a comment for review steps.
- **Category (Req 4):** decide the mapping (§12 Q2) before schema work. If
  Category = Account, no new column is needed: confirm at pricing/PO time with
  per-line before/after audit. If Category is a true asset/item category, add
  nullable `category` text (or FK to a small master list) on
  `PurchaseRequestItem`.
- **History (Req 10/16):** additive nullable snapshot columns only;
  `ApprovalAction.roleName/workflowId/actingForId`, `AssetMovement.from/toCustodian`.
  Never backfill history.
- **Receiving (Req 12/14):** keep GRN as the single receiving event; add optional
  per-GRN-line `disposition` only if mixed disposition is required (§12 Q4);
  default GRN-created asset custodian from the PR requester behind a setting
  (§12 Q5) so current behaviour is preserved until the business confirms.
- **Notifications (Req 17):** keep in-app as system of record. Add an outbox-style
  retry for the Telegram mirror only if Telegram-only users are a requirement;
  email needs a new provider decision (§12 Q6) — do not build SMTP by hand.
- **Compatibility rule for every migration:** nullable column or new table,
  safe default, no `NOT NULL` without default on populated tables, enforcement in
  service code on new writes only.

## 10. Proposed Database Changes (for approval — none applied)

| # | Change | Table | Type | Backward-compatible? |
|---|---|---|---|---|
| D1 | `requesterPricingEnabled` behaviour via setting key `procurement.requester_pricing` | `system_settings` | row insert at deploy (default `'on'`) | Yes |
| D2 | `procurement.purchase_type_enabled`, `procurement.budget_code_visible` setting keys | `system_settings` | rows, default on/visible | Yes |
| D3 | Snapshot enrich: `roleName`, `workflowId`, `actingForId` nullable | `approval_actions` | 3 nullable columns | Yes (old rows NULL) |
| D4 | Freeze routing: `workflowId`, `levelEnteredAt` nullable | `request_documents` | 2 nullable columns; backfill `levelEnteredAt = submittedAt` for PENDING only | Yes |
| D5 | Department override seam: `departmentId` nullable FK | `approval_workflows` | nullable column | Yes (NULL = global) |
| D6 | Line category (only if §12 Q2 chooses a real category): `category` nullable | `purchase_request_items` | nullable column | Yes |
| D7 | RFQ attachments: `rfqId` nullable FK (+ optional `quotationId`) | `attachments` | nullable columns + indexes | Yes |
| D8 | Custodian history: `fromCustodian`, `toCustodian` nullable | `asset_movements` | 2 nullable columns | Yes |
| D9 | IT role: add `IT_HEAD` to `RoleName` enum | Postgres enum | `ALTER TYPE … ADD VALUE` (additive) | Yes |
| D10 | (Optional, if Q4=yes) `disposition` per GRN line | `goods_receipt_items` | nullable column, default from PO line shape | Yes |
| D11 | (Optional, if serial uniqueness is a rule) partial unique index on `assets.serialNumber WHERE serialNumber IS NOT NULL` | `assets` | index only after duplicate clean-up check | Index only |

Explicitly **not** proposed: new workflow engine, new stock/asset tables,
renames of existing columns, `NOT NULL` on `justification` (enforce in service).

## 11. Prioritized Implementation Plan

Effort key: S ≤1 day · M 2–4 days · L ~1 week (backend+frontend+tests, one
developer, excluding business-decision wait time). Risk: impact on existing
records/flows if done wrong.

### P0 — Decisions first (no code)
- **Q1–Q6 (§12)** answered, especially Q2 (Category meaning) and Q5 (custodian
  default). Req 4/5/14 cannot be built correctly without them.

### P1 — Small, safe hardening (do first)
| Task | Req | Existing | Change | Files | DB | Risk | Effort | Acceptance criteria | Regression tests |
|---|---|---|---|---|---|---|---|---|---|
| P1-1 Mandatory Purpose + Urgent date rule | 2 | `justification?`, `requiredDate?` optional | DTO+service mandatory on create/update(DRAFT); URGENT⇒date required & ≥today; `@IsISO8601` | `procurement.controller.ts` DTO, `procurement.service.ts`, `Procurement.tsx` | None | Low (write-time only) | S | Create without purpose →400; URGENT without date →400; old DRAFT PR opens and can be saved only after filling purpose | Extend `procurement-pr.test.ts`: purpose/urgent cases; existing PR suites green |
| P1-2 Global requester-pricing toggle | 1 | Per-PR `askForPricing` | `SystemSetting procurement.requester_pricing`; when off, `normalizeItems(requirePrice=true)` forced + UI hides the checkbox | `procurement.service.ts`, `settings` (read helper), `Procurement.tsx` | D1 | Low | S | Toggle off → blank-price create rejected even with `askForPricing`; toggle on → current behaviour | `procurement-pr-pricing.test.ts` + toggle-off case |
| P1-3 PurchaseType/BudgetCode visibility toggles | 3 | Fixed list, always-visible fields | Setting keys; UI show/hide; service ignores (stores NULL) when hidden | `purchase-types.ts` callers, `Procurement.tsx`, `PurchaseRequestPanel.tsx` | D2 | Low | S | Hidden → fields absent in UI and not required; types still validate when shown | `purchase-types.test.ts` + UI smoke on Testing |
| P1-4 Headless-chain submit guard | 7/11 | No check at submit | In `submit()`: if first step is DEPARTMENT_HEAD and no holder resolves → 400 with actionable message | `workflow.service.ts` | None (uses D4 optionally) | Low | S | PR for dept with no head anywhere → clear 400; normal dept unaffected | `workflow-inbox.test.ts` + new case |
| P1-5 Custodian delta in asset update audit | 16 | Audit omits custodian | Add custodian to `update()` old/new audit; optional D8 columns | `assets.service.ts` | D8 (optional) | Low | S | Custodian-only edit shows before/after in audit + asset timeline | `assets.test.ts` transfer/update cases |

### P2 — History, SLA, routing precision
| Task | Req | Existing | Change | Files | DB | Risk | Effort | Acceptance criteria | Regression tests |
|---|---|---|---|---|---|---|---|---|---|
| P2-1 Approval snapshots + frozen workflow | 10 (+8 seam) | `ApprovalAction` lean; workflow re-resolved live | Write `roleName/workflowId/actingForId` on every action; freeze `workflowId` on document at submit; `departmentId` on workflow (unused until configured) | `workflow.service.ts`, `workflow-admin.service.ts`, schema | D3, D4, D5 | Medium (touch every transition) | M | History shows role + band per action incl. auto-sign/delegation/on-behalf; in-flight PRs keep their chain after a band edit | `workflow-amount-routing.test.ts`, `workflow-inbox.test.ts`, full gate |
| P2-2 Generalised SLA escalation | 11 | L1-only cron, env thresholds | `levelEnteredAt` stamp; cron escalates any level > N·slaHours (setting, default 72); keep head-handoff | `workflow.service.ts`, settings helper | D4 | Medium | M | Stuck L2/L3 PR escalates once (idempotent flag per level entry); notifications to next approvers + requester | New workflow SLA test with fake clock pattern (`run-hours` style) |
| P2-3 Restrict PR creation by permission (optional) | 3/§5 | Any login can create | Add `procurement.create` code, grant EMPLOYEE+heads by default; guard POST | `permissions.ts`, `permissions-seed.ts`, controller | Permission rows (seeded) | Medium (grant mistakes lock people out) | S | Role without code →403 on create; defaults preserve today's access | `procurement-visibility.test.ts` |
| P2-4 Category confirmation + audit | 4 | No line category; PO-stage account | Per Q2: confirm/correct at `priceAndSubmit()` (and/or PO create), per-line before/after in audit `oldValue/newValue` | `procurement.service.ts`, `purchase-orders.service.ts`, `Procurement.tsx`/`PurchaseOrders.tsx` | D6 if real category | Medium | M | Admin can correct category pre-approval; correction is visible in PR history with actor+old+new; requester-supplied value never silently overwritten without audit | `procurement-pr-pricing.test.ts` extension |

### P3 — Bigger capabilities
| Task | Req | Existing | Change | Files | DB | Risk | Effort | Acceptance criteria | Regression tests |
|---|---|---|---|---|---|---|---|---|---|
| P3-1 IT technical review step | 5 | No IT role/step | `IT_HEAD` enum; dept-scoped resolution mirroring DEPARTMENT_HEAD; conditional insertion at submit when trigger matches (Q3); RETURN requires comment on review steps; requester revision loop via DRAFT edit | `schema.prisma`, `department-heads.service.ts` (pattern), `workflow.service.ts`, `Procurement.tsx`, Settings workflow UI | D9 (+trigger field per Q3) | **High** (new approver class; deadlock if IT head unstaffed → reuse P1-4 guard) | L | Matching PRs route …→IT review (comment mandatory to return)→revise→resubmit; non-matching PRs unchanged; IT head absence warns at submit, never silently skips | New `workflow-it-review.test.ts` (happy/return/no-head/delegate cases) + amount-routing suite |
| P3-2 RFQ attachments | 9 | Text `supportingDocument` only | `Attachment.rfqId` owner; guarded upload/list/download; UI on RFQ page | `attachments` module (existing), `procurement.controller.ts`, `Rfqs.tsx` | D7 | Low | M | Attach PDF/photo to RFQ and quotation; permission-scoped download; comparison can reference the attachment | Extend `rfq-recorded.test.ts` |
| P3-3 GRN asset custodian default + serial dup check (per Q5) | 14 | Blank custodian; serial free-text | `registerFromGrnLine` custodian = PR requester (behind setting, default off until Q5); serial duplicate warning/unique per Q5 | `assets.service.ts`, `purchase-orders.service.ts` | D11 if unique | Medium (data quality: existing dup serials) | S–M | New GRN assets carry requester custodian when enabled; duplicate serial blocked/warned per decision; old assets untouched | `assets.test.ts`, `purchase-orders.test.ts` |
| P3-4 Notification completeness + delivery hardening | 17 | In-app+Telegram, no email/queue | Notify requester on intermediate approvals (configurable) and PO approve; Telegram retry/outbox if required (Q6); email only via chosen provider | `workflow.service.ts`, `purchase-orders.service.ts`, `notifications.service.ts` | None (outbox table only if chosen) | Low | M | Every transition produces the agreed party notifications; failed Telegram mirror retries or is visibly reported | Notification assertions in workflow/PO suites |
| P3-5 Mixed GRN disposition (only if Q4=yes) | 12 | Disposition fixed by PO line | Per-GRN-line `disposition` (stock/asset/service) overriding line default with audit | `purchase-orders.service.ts`, `PurchaseOrders.tsx` | D10 | Medium | M | One received line can split stock/asset; guards (over-receive) still hold per disposition | `purchase-orders.test.ts` partial/mixed cases |

**Ship order:** P1 (all S, independent) → P2-1 before P2-2/P3-1 (snapshots make
IT-review history correct from day one) → P3 by business priority (Q-list).
Each task lands as its own commit behind the night gate
(`scripts/server/night-gate.sh`), deployed to Testing first per existing process.

## 12. Questions Requiring Business Decisions

1. **Q1 — Purpose/Urgent strictness (Req 2):** Is Purpose mandatory for *all*
   PRs or only above an amount/type? Must `requiredDate` for URGENT be ≥ today,
   and how far ahead may a NORMAL required date be? (Recommendation: mandatory
   for all; URGENT date ≥ today.)
2. **Q2 — What is "Category" on a PR line (Req 4)?** (a) The chart-of-accounts
   `Account` (already assigned at PO stage), (b) the Asset Category, (c) a new
   free/master category per line? Who may correct it (Purchasing only, or any
   `procurement.manage` holder), and must the requester see the correction?
3. **Q3 — IT review trigger (Req 5):** Which PRs need IT review — by line
   category (which?), by department (requester in IT?), by purchase type, or
   above an amount? Who is the IT approver when the IT department has no named
   head (fallback: Administration? SYSTEM_ADMIN?-block)?
4. **Q4 — Mixed disposition (Req 12):** Must one received line be splittable
   (part to stock, part as assets), or is per-PO-line disposition sufficient?
5. **Q5 — Custodian default (Req 14/16):** Should GRN-created assets default
   custodian to the PR *requester*, the *receiver*, or stay blank for the asset
   team? Are duplicate serial numbers a hard block or a warning?
6. **Q6 — Email (Req 17):** Is email notification actually required (new SMTP/
   provider + queue), or are in-app + Telegram sufficient? If email: which
   provider/relay, and must delivery be retried/audited?
7. **Q7 — Branch Head step (Req 7):** Should any PR band gain an explicit
   Branch-Head step, or is today's fallback behaviour the intended design?
8. **Q8 — Multi-signature steps (§8 risk 10):** Is `minApprovals > 1` (2-of-n)
   a real requirement anywhere? Today the engine advances on the first signature.

---

## Appendix A — Evidence index (exact sources)

- PR schema: `backend/prisma/schema.prisma` — `PurchaseRequest` (~2088),
  `PurchaseRequestItem`, `PurchaseOrder`, `PurchaseOrderItem`, `GoodsReceipt(Item)`,
  `QuotationRequest/RfqVendor/Quotation/QuotationItem/QuotationComparison` (~441–575),
  `ApprovalWorkflow/ApprovalStep/RequestDocument/ApprovalAction/ApprovalDelegation` (~588–695),
  `Asset/AssetCategory/AssetMovement/AssetCost/AssetInstallation` (~1816–2000),
  `InventoryItem` (~1206), `StockTransaction` (~1311), `User/Role/UserRole/Permission`
  (~47–170), `Branch/BranchHead/Department/DepartmentHead/Employee` (~170–275),
  `AuditLog` (~311), `SystemSetting` (~284), enums `RoleName` (17), `WorkflowStatus`
  (341), `ApprovalActionType` (354), `NotificationType` (368), `RequestDocType` (419),
  `StockTxType` (1192), `PurchasePriority` (1780).
- PR logic: `procurement.service.ts` — `create` (396), `update` (467),
  `normalizeItems` (1208), `requestPricing` (303), `notifyPricingNeeded` (327),
  `priceAndSubmit` (355), `list`/`byRequest` visibility (197/251), RFQ methods
  (565–1278); `purchase-types.ts` (`normalizePurchaseType`, reason rule);
  DTOs in `procurement.controller.ts` (lines 12–47).
- Workflow: `workflow.service.ts` — `amountFor`/`workflowFor` (~195–235),
  `submit` (638), `autoSignAdministration`, `approve` (800), `assertApproverForStep`
  (944), `reject` (994, comment required), `returnToRequester` (1033),
  `cancel` (1071), `cancelApproved` (1131), `escalateStaleRequests` (1318),
  `advanceHeadTurns` (~1360); `workflow-admin.service.ts` band/step rules;
  `department-heads.service.ts` head resolution (dept → parent → branch).
- PO/GRN: `purchase-orders.service.ts` — `PO_TRANSITIONS`, `create` (147,
  Control 1 + budget), `transition` (228, estimate tolerance 10%),
  `createGrn` (326, over-receiving guard, stock posting, `registerFromGrnLine` call).
- Assets: `assets.service.ts` — `create` (241, duplicate code check),
  `nextAutoCode` (1079), `transfer` (367), `registerFromPoLine` (753),
  `registerFromGrnLine` (~815, one asset per accepted unit).
- Inventory: `inventory.service.ts` — `postStockIn` (249), `applyTransaction`
  (277, row lock + ledger), `restock` (987).
- Notifications/RBAC/settings: `notifications.service.ts` (DB + Telegram mirror +
  SSE, no email/queue); `permissions.ts` catalog; `permissions-seed.ts` default
  grants + FINANCE deny-memory; `settings.controller.ts` (`users.manage` on
  workflow/telegram/ad endpoints); Settings UI workflows tab
  (`frontend/src/pages/Settings.tsx`, `GET/POST/PATCH /workflows`).
- Live DB (read-only, Production): 4 active PURCHASE_REQUEST bands
  (≤500k / 500k–2M / 2M–10M / >10M MMK with the step chains in §5);
  counts PR=1 (+1 cancelled doc), PO=0, RFQ=0, GRN=0, Asset=3, Item=10.

## Appendix B — Audit limits

- Frontend behaviour was verified from source (`Procurement.tsx`,
  `PurchaseRequestPanel.tsx`, `Settings.tsx` workflows tab), not by clicking the
  live UI. Endpoint behaviour for authenticated flows was verified from service
  code and the existing test suites, not by creating Production documents.
- One Production *unauthenticated* probe was not needed: health/build endpoints
  were used only as liveness signals in prior rounds; no audit command wrote data.
- `minApprovals > 1` enforcement (§8 #10) is reported as "not enforced" from
  `approve()` advancing on first signature; if a queued multi-signature feature
  exists behind a flag it is not visible in the audited commit `5aa4daa`.
---

## 13. REVISION — Delta Against the Final Workflow Specification (added 2026-12-13)

This section compares the report above (§1–§12, written against the original
18 requirements) line-by-line with the document **"AMS – Final Purchase Request
Approval Workflow Specification"** (§1–§22) supplied by the business.
**Where §13 and §1–§12 disagree, §13 wins**, because the specification is the
later and more precise business decision. No code was changed for this revision;
evidence was re-inspected read-only at commit `5aa4daa`.

### 13.1 What the specification changes or settles (previously open questions)

| Spec point | Effect on earlier sections |
|---|---|
| §5/§6.1 Category is **submitted by the Requester**, confirmed/corrected **only by Administration**, with a mandatory correction reason, notification, and immutable before/after history | **Q2 (§12) is settled.** Category is a real PR-line field, not the PO `accountId` and not the Asset Category. §7 Req 4 and task P2-4/D6 are rewritten in §13.4 below |
| §6.1 IT review trigger = a separate **"IT Review Required" flag / technical classification**; Category alone must not be the sole determinant | The Req 5 trigger question (Q3) is answered in kind, not in detail: still needs the classification rule (§13.6, ND-1) |
| §6.5 Estimation and IT review run **in parallel** after Category confirmation; approval routing waits for all gates | Supersedes the §9 "insert an L0.5 IT step" idea. IT review is a **parallel pre-approval gate**, not a sequential approval level (§13.4) |
| §7.2–§7.4 Two routes only: ≤ threshold → Department Head; > threshold → Department Head → Branch Head. Equal-to-threshold = Department Head only | §7 Req 7/8 must be re-read against this single-threshold rule (§13.3). The live 4-band Finance/Management config does not match the spec chain — business must choose (§13.6, ND-2) |
| §14 Cancellation **requires a reason**; after Department Head approval or purchasing start, cancellation needs **Administration authorisation** | New requirement. Current code has no cancel reason at all (§13.3, row C) |
| §16 Disposition is **per received quantity**, with PR-item tracking of ordered / received / disposed / remaining and a disposition type | Upgrades Req 12 from "caveat" to a definite build item. Mixed disposition of one line is now in scope (§13.4) |
| §13 Notification list (21 events) — "email **and/or** in-app", queued with retry | Email alone is **not** mandatory if in-app covers the event; queue+retry handling is. Refines Q6 (§13.6, ND-5) |
| §22 Last paragraph: do **not** introduce automatic PO generation, supplier master, or advanced RFQ comparison **in this phase** | The existing system already has all three (manual PO, Supplier master, RFQ comparison). Per §1/§22 "preserve existing modules", **nothing is removed**; the sentence only scopes new work. Recorded here so nobody deletes working features by mistake |
| §2 System Administrator "does not automatically gain unrestricted business approval authority merely by having technical administrator privileges" | Directly conflicts with today's `SYSTEM_ADMIN` superuser bypass. Becomes a decision + task (§13.3 row S, §13.5) |

### 13.2 Status mapping — spec §9 vs existing `WorkflowStatus`

The spec's state names do not exist in the code. Existing enum
(`schema.prisma:341`): `DRAFT, SUBMITTED, PENDING_APPROVAL, APPROVED, REJECTED,
CANCELLED, ON_HOLD, IN_PROGRESS, COMPLETED, CLOSED`. PRs today move
`DRAFT → PENDING_APPROVAL → APPROVED/REJECTED/CANCELLED`, with RETURN → `DRAFT`.
**No PR code path ever sets `COMPLETED`** (grep: `COMPLETED` is only *read* for
office-supply docs in `inventory.service.ts:748`).

| Spec status (§9) | Today | Verdict |
|---|---|---|
| `draft` | `DRAFT` | Match |
| `submitted` | No PR step: submit goes straight to `PENDING_APPROVAL`. The `SUBMITTED` enum value exists but PR flow does not rest in it | Missing stage (or map spec "submitted" = transient before Admin review) |
| `category_confirmed` | Does not exist; no category field, no gate | **Not implemented** |
| `it_reviewed` | Does not exist | **Not implemented** |
| `pending_estimation` | PR sits in `DRAFT` with blank prices; UI banner "Awaiting Administration pricing" (`PurchaseRequestPanel.tsx`). No status, but the *queue* (`pricingQueueCount`) exists | Stage exists as behaviour, not as a status |
| `estimated` | Does not exist; estimated-complete is only checked inside `submit()`/`priceAndSubmit()` | **Not implemented** as a state/gate object |
| `dept_approved` | Does not exist; after Dept Head signs, status stays `PENDING_APPROVAL`, only `currentLevel` advances | **Not implemented** as a state (level cursor is the substitute) |
| `branch_approved` | Does not exist; no Branch Head step | **Not implemented** |
| `purchasing` | PR document stays `APPROVED`; purchasing work is visible only via PO rows (`PO DRAFT…`) | **Not implemented** on the PR (PO is the de-facto purchasing record) |
| `partially_received` | Exists on the **PO** (`PARTIALLY_RECEIVED`), not on the PR | Partial (wrong document) |
| `revision_required` | RETURN sets `DRAFT` (`workflow.service.ts` `returnToRequester`). No revision state, no origin-stage preservation | Partial — behaviour yes, state no |
| `rejected` | `REJECTED` terminal | Match |
| `cancelled` | `CANCELLED` | Match |
| `completed` | Never set for PRs | **Not implemented** (see §13.4, completion task) |
| `rejected_by_it` (legacy/reporting only, §9) | Does not exist | Spec itself says keep only for history; nothing to build now |

**Design consequence:** do not rename the enum values used by every module
(cars, rooms, supplies share `RequestDocument`). Recommended: keep the enum,
add the PR *stage* as data on the PR side (e.g. nullable `stage` on
`purchase_requests`, or derive stage from gate columns in §13.4), and expose
spec names in UI/API mapping. Adding enum values is possible later
(`ALTER TYPE … ADD VALUE` is additive) but touches all modules' status mirrors.

### 13.3 New or sharpened gaps found against spec §3, §7, §8, §14, §15, §16, §18, §19, §20

Each row: spec rule → code evidence → severity for the build.

**S-3.1 Unit is mandatory (spec §3).** Today `unit` is `@IsOptional()` in both
PR DTOs (`procurement.controller.ts:15,93`) and stored as-is. *Small fix, add to P1-1.*

**S-3.2 Currency must be explicitly defined (spec §3.4, §19).** Grep for
`currency` across `schema.prisma`, `procurement/`, `workflow/` → **zero hits**.
All money is implicitly MMK (UI formats with no currency code). *Decision ND-4:*
single-currency setting (`procurement.currency`, default `MMK`) satisfies §3/§4.2
without a second currency ever existing; a per-document currency column is only
needed if multi-currency is real.

**S-3.3 Required Date must not be earlier than submission date (spec §3.6)** —
for any supplied date, not only Urgent. Today: free string ≤32 chars, parsed in
service, no past-date rule (see §8 risk 7). *Add to P1-1.*

**S-7.1 Route chain mismatch (spec §7.2/§7.3 vs live config).** Spec:
≤threshold Dept Head only; >threshold Dept Head → Branch Head → then
Administration Purchasing. Live Production bands (§5): ≤500k Dept only;
500k–2M Dept→Administration; 2M–10M Dept→Administration→Finance; >10M
+Management. Two conflicts: (a) no Branch Head step at any amount; (b) spec's
"Administration Purchasing" appears as a *stage after approval* (§9 `purchasing`),
while live config uses ADMINISTRATION as an *approval level*. Unresolved —
ND-2 (§13.6). Note the boundary arithmetic itself is safe: bands are
`500001/2000001/10000001` starts, matching spec §7.4's "equal = lower route"
for integer MMK; decimal amounts (e.g. 500000.50) fall between bands and rely
on band-validation rules — verify under ND-2 whatever shape is chosen.

**S-7.2 Frozen routing (spec §7.5).** Partly protected today:
`workflow-admin.service.ts` freezes *steps* once any approval action exists,
and every workflow create/update writes an `AuditLog` (lines 104, 184) —
configuration-change audit: **satisfied**. But `workflowFor()` is re-resolved
from live prices on every approve/reject/notify (§8 risk 9), and band
`min/maxAmount` edits are not frozen the same way. Spec test 28 therefore
only half-passes today. *Fix = P2-1 (freeze `workflowId` on the document);
raise P2-1 priority.*

**S-7.3 Fallback recording (spec §7.6).** Branch-head fallback exists inside
head resolution, delegation exists (`ApprovalDelegation`: from/to/start/end/
reason — §8's delegation record is almost fully present), and Administration
can sign on behalf. **Missing:** fallback *reason* recorded on the request,
fallback notifications to Admin + Requester, and an explicit "Administration
reassignment" path when a head exists but is inactive with no delegate
(today: Administration signs on behalf — workable, but it is a signature,
not a reassignment, and nothing records which case occurred). *Add to P1-4.*

**S-8.1 Self-approval (spec §8, test 15).** Requester-approve is hard-blocked
(`workflow.service.ts:804-805`, also `:946`) — **satisfied for the literal
rule**. But two spec sentences are not met: (a) "request routed to an
**alternate** authorised approver" — for a Department-Head step where the
requester *is* the department head, the turn holder is the requester, every
sign attempt is rejected, and the backup head only gets the turn after the
24h handoff clock; nothing reroutes immediately or warns at submit.
(b) Administration **auto-sign**: when the requester holds ADMINISTRATION,
their own ADMINISTRATION steps are auto-signed by the requester themselves
(§8 risk 3). Against spec §8's self-approval rule this is a defect to remove
or explicitly exempt by business decision (ND-3).

**S-8.2 SYSTEM_ADMIN bypass (spec §2).** `approve()`/`assertApproverForStep()`
treat `SYSTEM_ADMIN` as superuser who can sign **any** step (`:821`, `:955`;
inbox `:1147`; view `:592`). This squarely contradicts spec §2's last role
paragraph. *Decision ND-3: keep bypass for non-PR modules, remove for
PURCHASE_REQUEST, or keep + snapshot acting role + mandatory reason.* Until
decided, P2-1 snapshots should at minimum record it.

**S-14.1 Cancellation reason (spec §14).** `WorkflowService.cancel(id, actor)`
takes **no reason** (`workflow.controller.ts:168-170` passes only id+actor);
no reason column is written. **Not implemented.**

**S-14.2 Post-approval cancellation (spec §14).** `cancelApproved()` allows
the **requester** to cancel `APPROVED`/`IN_PROGRESS` docs. For PRs there is
**no registered cancel hook** (hooks exist only for cars, meeting rooms,
office supplies — `cars.module.ts:82`, `meeting-rooms.module.ts:25`,
`inventory.module.ts:32`), so the generic path just flips the document to
`CANCELLED`: no Administration authorisation, no purchase-commitment check
(POs/GRNs/stock already created are not consulted), no impact record.
Spec requires Admin authorisation + commitment impact + never silently
reverse stock/assets. **Not implemented; treat as a defect** (current code
permits a requester to cancel a PR whose PO/GRN already posted stock).

**S-15.1 Variance policy configurable (spec §15).** Tolerance is a hard-coded
constant `PO_ESTIMATE_TOLERANCE = 0.1` (`purchase-orders.service.ts:57`), and
exceeding it asks the **same PO approver to confirm again** — spec asks for
*approval review* (a different, authorised act) before commitment/receipt
finalisation when variance exceeds the configured tolerance. Half-met:
separation exists, configured policy + reapproval route do not. *Move the
constant to a setting in P2; reapproval step is part of ND-2.*

**S-16.1 Asset required fields (spec §16).** `Asset` model checked field by
field: Name ✓, Asset Category (`categoryId` **nullable**), Purchase Date ✓
(GRN date), Actual Price ✓ (`purchaseCost`), **Supplier ✗ (no column;
provenance is free text in `description`)**, Serial Number (optional, not
unique), Location (optional), Custodian (optional, no default), **Useful
Life ✗, Depreciation Method ✗** (zero grep hits in schema). GRN auto-register
intentionally creates minimal assets. *Decision ND-6:* require-at-receipt vs
require-before-completion (via the existing `incomplete()` follow-up list).
Columns are additive/nullable either way (D12).

**S-16.2 Warehouse (spec §16 Inventory "Warehouse" required).**
No warehouse model or column anywhere (grep: zero hits). Stock is one pool
per item; GRN `locationId` is a receiving location, not a warehouse split.
*Decision ND-6:* single-store declaration (setting naming the one store,
satisfying the field) vs real warehouse table. Do not build warehouses
silently — this is the only proposed **new table** in this revision and it
needs explicit approval (D13, optional).

**S-16.3 "Do Not Add" reason (spec §16).** Service lines (`registerAsset =
false`) record no reason. *Small: one nullable reason field on the GRN line
or reuse of existing `condition` text — confirm in ND-6.*

**S-18.1 History completeness (spec §18).** `ApprovalAction` today:
`id, requestId, level, approverId, action, comment?, previousStatus,
newStatus, createdAt` — verified verbatim in schema. Against spec's list:
Timestamp ✓ · Actor full name (join only, not snapshot) ~ · Login username
✗ (audit log has it; action row does not) · Acting role ✗ · Stage (level
only) ~ · Action ✓ · Previous/new status ✓ · Comment ✓ · **Visibility ✗**
(single `comment` field, no public/internal flag — spec §18/test 17) ·
**Stage duration ✗** (derivable later from `levelEnteredAt`, P2-2) ·
Metadata ~ (audit rows carry JSON extras). Immutability itself holds:
no `approvalAction.update/delete` anywhere (§7 Req 10) — **test 18 passes
by code inspection; test 16/17 fail today.**

**S-19.1 Settings inventory (spec §19) vs today.** Present: workflow bands +
steps (Settings → workflows tab, `users.manage`), delegation CRUD.
Missing as settings: requester pricing toggle, purchase-type/budget-code
visibility, urgent SLA duration, global threshold as a *single named*
setting (bands exist instead), currency, category master, IT-review
classification, category→asset-category mapping, default disposition,
escalation config (env vars today), variance policy (constant today).
All are `SystemSetting` keys under the existing pattern except the
category/IT-classification data, which needs storage decided in ND-1/ND-2.

**S-20.1 Exceptions audit (spec §20).** Covered today: no estimated price
(gates, Req 6) · partial receipt (GRN) · duplicate PO-line asset (guard) ·
duplicate inventory receipt (over-receiving guard + transaction) ·
missing Department Head (branch fallback exists; recording/notification
missing, S-7.3) · notification failure (in-app row is authoritative;
Telegram loss is logged, workflow unaffected — spec-compliant in effect).
Not covered: missing Branch Head (no such step yet) · inactive approver
with no delegate (Admin signs on behalf; no reassignment state) · approver
on leave (manual delegation only; no leave calendar integration — correct
to leave manual) · requester-is-approver alternate routing (S-8.1) ·
IT review not required (no IT review at all yet) · category unmapped
(no mapping yet) · threshold changed mid-flight (S-7.2) ·
cancellation during procurement (S-14.2) · disposition failure (GRN
returns `assetErrors`; audit records them; **no persistent resolution
queue** — the warning lives in the GRN response + audit JSON only).

### 13.4 Revised architecture for the spec (supersedes §9 bullets)

1. **Pre-approval gates on the PR, not new workflow levels.** Add gate data
   to `PurchaseRequest`: submitted category (master list), category
   confirmation (by/at), correction reason (in audit + latest-value fields),
   `itReviewRequired` flag + IT review status (pending/approved/returned),
   pricing completeness (already derivable from lines). Approval routing
   (`workflowFor`) runs only when all required gates pass — this is spec
   §6.5/§7.1 read literally, and it keeps the shared engine untouched for
   other document types. Estimation and IT review proceed in parallel
   because both are independent queues against the same PR, exactly like
   today's pricing queue.
2. **IT review without Category power.** IT step authority is a new
   permission/role scope (ND-1 decides `IT_HEAD` role vs scoped
   `DEPARTMENT_HEAD`-of-IT-department). IT actions write approval actions
   with mandatory comment; IT "reject" maps to **RETURN** (`revision_required`
   behaviour), never terminal REJECT, per spec §6.4. Category fields are
   read-only for IT by DTO/service construction, satisfying test 3 by design.
3. **Revision with memory (spec §11).** Today's `update()` **deletes all
   lines and recreates them**, auditing only old/new *counts*
   (`procurement.service.ts` `update()`, `previousItemCount`). Spec requires
   preserved prior values, changed-field listing, revision number, and
   selective invalidation. Minimal compliant build: before replacing lines,
   snapshot old lines+fields into the audit `oldValue` (full JSON, actor,
   timestamp already exist on `AuditLog`); add `revisionNo` counter on
   `PurchaseRequest` incremented on each RETURN-edit cycle; implement
   invalidation mapping (spec/quantity/price/category change → re-run the
   named gate(s); purpose-only → none). No new history table needed.
   **RETURN comment becomes mandatory for every step** (spec §8/§11),
   not only IT — `returnToRequester()` currently accepts `comment:
   string | undefined`.
4. **Branch Head step (spec §7.3)** needs the `BRANCH_HEAD` handling
   described in §7 Req 7, resolved from `Branch.headEmployeeId`/`BranchHead`
   (+ backups), with the same on-turn/delegation machinery as department
   heads. Its trigger is the ND-2 threshold choice.
5. **Completion (spec §17).** New PR terminal transition: when every PO
   line is received-or-formally-closed **and** every received quantity has
   a disposition record **and** no `assetErrors`/pending registration
   remains, set PR `COMPLETED` (enum value exists) and notify the requester
   with the §17 summary (tags + links — GRN already returns `assetsCreated`
   codes to the caller; persist them into the completion notification).
   Close-with-outstanding = PO `CLOSED`/`CANCELLED` remainder with the
   existing audit reason fields; preserve original ordered quantities
   (already true — GRN/PO rows are never rewritten).
6. **Disposition per received quantity (spec §16).** Extend the GRN line
   with `disposition` (ASSET / INVENTORY / NONE + reason) defaulted from
   the PO-line shape/category mapping, overridable by Administration.
   Duplicate safety already exists (over-receiving guard, PO-line asset
   guard, row-locked stock posting); the disposition value is what makes
   "disposed once" auditable per quantity.

### 13.5 Changes to the §10/§11 plan caused by the spec

New/changed database proposals (additive only, on top of D1–D11):

| # | Change | Table | Notes |
|---|---|---|---|
| D12 | `supplierId?`, `usefulLifeYears?`, `depreciationMethod?` nullable | `assets` | Satisfies S-16.1 when ND-6 says required; backfill none |
| D13 | (Optional, ND-6) new `warehouses` table + nullable FK | `inventory_items`, `stock_transactions`, `goods_receipt_items` | Only new table in the whole plan; skip if single-store declared |
| D14 | Category data: `categoryId?` (FK to new small master or reuse an existing list — ND-1), `categoryConfirmedById?`, `categoryConfirmedAt?`, `categoryCorrectionReason?` | `purchase_request_items` (per line) or `purchase_requests` (per PR — decide ND-1) | Original submitted value preserved in audit oldValue (see D15) |
| D15 | Revision snapshot in existing audit JSON + `revisionNo` Int default 0 | `audit_logs` (no change), `purchase_requests` | No new history table |
| D16 | Gates: `itReviewRequired` Boolean default false, `itReviewStatus` String default `NOT_REQUIRED`, `stageEnteredAt` | `purchase_requests` | Stage naming per §13.2 mapping decision |
| D17 | `commentVisibility` (`PUBLIC`/`INTERNAL`) nullable, default PUBLIC for new rows | `approval_actions` | Old rows NULL ⇒ render as today |
| D18 | `cancelReason?`, `cancelAuthorisedById?` (required by service when post-approval) | `request_documents` | Write-time enforcement only |
| D19 | Setting keys: `procurement.currency` (default `MMK`), `procurement.variance_tolerance_percent` (default `10`), `procurement.branch_threshold` (only if ND-2 keeps single-threshold), `procurement.urgent_sla_hours` | `system_settings` | Defaults preserve today's behaviour |

Task changes: **P1-1** += mandatory Unit, date ≥ submission date, currency
display (S-3.1/3.3). **P1-4** += record fallback reason + notify Admin/
Requester + requester-is-head warning (S-7.3, S-8.1a). **New P1-6:**
cancel reason + Admin authorisation for post-approval PR cancel + PO/GRN
commitment check in `cancelApproved` for `PURCHASE_REQUEST` (S-14.1/14.2,
S defect — do before any PR purchasing goes live). **P2-1 priority raised**
(spec test 28 depends on it). **P2-2** amended: escalation must notify +
keep tracking the original stage (spec §12) — today's level-skip cron
does the opposite; redesign, don't just generalise (see §8 risk 2 note:
this changes existing generic behaviour, so gate it to PRs first).
**P3-1 rewritten** as parallel gates (13.4.1–13.4.3), effort stays L but
risk drops (no engine surgery). **New P3-6:** PR completion transition +
summary notification (13.4.5). **New P3-7:** disposition enum per GRN line
+ Do-Not-Add reason (13.4.6, S-16.3). **P3-3** += D12 fields per ND-6.
**P3-4** narrowed: in-app coverage of the 21 spec events matters; email
only if ND-5 says so.

### 13.6 Decisions now required (supersedes §12 where overlapping)

- **ND-1 (Category + IT trigger):** Category master list shape (per-line or
  per-PR?), and the IT-review-required classification rule that is *not*
  Category alone (e.g. per-category flag on the master list — spec §19
  "IT Review Required classification" supports a flag on the category
  record itself, with Category remaining one input among others).
- **ND-2 (Route shape):** Keep today's 4 amount bands (Dept/Admin/Finance/
  Management) and add Branch Head when > threshold? Or replace with spec's
  two routes (Dept only / Dept→Branch)? The spec chain and the live config
  cannot both be authoritative. Finance/Management steps exist in
  Production config today — removing them is a business decision, not a
  refactor to do silently.
- **ND-3 (Bypasses):** Remove/keep `SYSTEM_ADMIN` approval bypass for PRs
  (spec §2), and remove/keep Administration auto-sign of own-department
  steps + Admin signing Department-Head steps on behalf (spec §7/§8
  alternate-approver rule). Each kept bypass needs the P2-1 snapshot.
- **ND-4 (Currency):** Single configured currency (recommended) vs
  per-document currency with exchange policy (§4.2 forbids mixing without one).
- **ND-5 (Notifications):** In-app-only confirmation, or email via a chosen
  provider + queue? (§13 allows "and/or"; queue/retry still required for
  whichever channels are chosen.)
- **ND-6 (Receiving fields):** Asset supplier/useful-life/depreciation —
  required at GRN auto-register or before PR completion? Warehouse: real
  table (D13) or single named store? Do-Not-Add reason: mandatory always
  or only for non-service lines?
- **ND-7 (SLA clock):** Calendar hours (today's cron basis) vs business
  hours, and Urgent-only vs all priorities (§12 leaves this open; current
  escalation ignores priority entirely).
- **ND-8 (Status names):** UI/API mapping of spec stage names onto existing
  enum + PR gate fields (recommended §13.2), or additive enum values —
  decide once, since reports will use these names.

### 13.7 Acceptance-test mapping (spec §21, tests 1–28)

Status key: **Pass** = re-run live against the current Testing build on 2026-12-14 (API probes against :8030 backend build `6a4f070`, DB reads, plus the suites named) · **Partial** = behaviour exists but a named piece is missing · **Absent** = not built. The P1–P3-8 rows in §13.9 are the build record; this table is the spec-side re-check.

| # | Scenario | Today | Evidence / missing piece |
|---|---|---|---|
| 1 | Non-IT request skips IT review | Pass | P3-1 (`2d043e2`). Live re-run 2026-12-14: PR-202612-0080 (Office Equipment) `submit()` → 201 `PENDING_APPROVAL`, no IT gate. |
| 2 | IT request requires technical review | Pass | Live re-run: PR-202612-0081 (IT Equipment) `submit()` → 400 'IT technical review is pending — approval starts once IT approves it'. Gate data on the PR (`itReviewRequired`/`itReviewStatus`, D16). |
| 3 | IT cannot change Category | Pass | By construction: the IT decision DTO carries only `comment` (`ItReviewDecisionDto`); `signItReview` writes no category. Live: employee (non-IT head) signs IT gate → 403; admin-on-behalf return left the line category `IT Equipment`. Note: category is free text (no master list — D14 partial, see test 10). |
| 4 | Admin corrects Category with reason + audit | Pass | P2-4 (`e3cb036`). Live re-run: `PATCH .../category` with reason → 200, stored `Office Supplies`; without reason → 400 'A category correction needs a reason'; audit `PURCHASE_REQUEST_CATEGORY_CORRECTED` carries old/new values. |
| 5 | Requester notified of Category correction | Pass | Same live run: `SUBMITTED` notice to the requester, title 'Category corrected — PR-202612-0086', body names old → new + reason. |
| 6 | IT rejection returns for revision | Pass | `POST .../it-review/return` (comment mandatory) → `itReviewStatus=RETURNED`, PR stays DRAFT, never terminal REJECT. Live: admin-on-behalf return → 201, status RETURNED. (The workflow RETURN comment is also mandatory since P1-6.) |
| 7 | Requester revises and resubmits | Pass | Fix `27e0d37`: a draft edit now keeps each line's identity — a line that returns its line id is updated in place writing only the fields that changed, a new line is created, a dropped line is deleted; the update audit (`PURCHASE_REQUEST_UPDATED`) records `changedFields` per line (updated fields / added / removed) alongside the full prior snapshot. Live proof 2026-12-14: PR-202612-0095 edited (quantity 2 -> 3 on the kept line, one line dropped, one added) -> kept line id unchanged, dropped line gone, audit lists `quantity` + added `Proof Keyboard` + removed line. Suites `procurement-pr` 32/32 (2 new test-7 cases), `workflow-it-review` 17/17. |
| 8 | Changed specs trigger IT re-review | Pass | Fix `c77d78f`: `itGate` now compares the reviewed content (category + description/spec multiset), not the category set alone. Live re-run 2026-12-14: PR-202612-0090 IT-approved (`APPROVED`), then a description-only edit (same category, new spec text) → gate `PENDING` and `submit()` refuses 400 until IT re-approves. Price/quantity-only edits keep APPROVED (description is equal on both sides in the pricing path); an identical re-edit is a no-op. Suite `workflow-it-review` 17/17.
| 9 | Missing price blocks approval routing | Pass | Live: create without price → 400 'estimated unit price is required …'; `submit()` also 400s on a zero total. |
| 10 | Missing Category confirmation blocks routing | Pass | Fix `0b23a33` (D14 gate): each line carries `categoryConfirmedById`/`categoryConfirmedAt` (migration `20261215160000`); the pricing and confirm-categories paths stamp every line they send a category for (same value = confirm, changed = correct with reason). `WorkflowService.submit` refuses any PR with a line whose category is NULL or unstamped: 'Administration must confirm or set the category for every line before submission'. Live proof 2026-12-14: PR-202612-0096 (line with no category) -> price-without-category 400 + submit 400; after Administration sets the category (stamp recorded) -> submit 201. Suites: `workflow-amount-routing` 14/14 (3 new test-10 cases), `workflow-it-review` 17/17, `procurement-pr-pricing` 25/25. |
| 11 | Below threshold → Department Head | Pass | Live: 400,000 MMK → `totalLevels=1` (Dept-only band ≤500k). |
| 12 | Equal to threshold → Department Head only | Pass | Live: exactly 500,000 MMK → `totalLevels=1` (band starts at 500001). |
| 13 | Above threshold → Dept Head → Branch Head | Pass | ND-2 confirmed + P2-5 (`2066e9a`). Live DB chain above 10M: `DEPARTMENT_HEAD → BRANCH_HEAD → ADMINISTRATION → FINANCE → MANAGEMENT`, `totalLevels=5`. Spec's single threshold maps to the 10M boundary; the live 4 bands are kept by ND-2. |
| 14 | Missing Department Head uses defined fallback | Pass | P1-4 (`43290e8`): fallback recorded on the document (`fallbackReason`), audited (`REQUEST_ROUTED_FALLBACK`), notified to Admin + requester. Live DB: `PR-202612-0084` — 'No Branch Head is set for this branch — Administration signs the Branch Head step on the branch head's behalf'. Only 'no department' / 'no head at all' block submit. |
| 15 | Requester cannot approve own request | Pass | Live: employee approve own PR → 403 'You cannot act on your own request'. ND-3 keeps the SYSTEM_ADMIN bypass + Administration auto-sign by business decision, with P2-1 snapshots recording them. |
| 16 | Comments + role snapshots preserved | Pass | P2-1 (`c1274f3`): every action row writes `roleName`/`workflowId`/`actingForId`. Live DB: SUBMIT row carries `roleName=DEPARTMENT_HEAD`. Comments preserved; INTERNAL rows are withheld from the requester only (D17/P3-8). |
| 17 | Internal comments hidden from Requester | Pass | P3-8 (`33d0726` + leak fix `d63b464` + UI `2f5d481`/`6a4f070`). Live: PR-202612-0078 employee detail shows only the PUBLIC SUBMIT row; PR-202612-0079 INTERNAL reject → requester notice body is the general line, secret absent from every notice row (DB-verified). Test suite `workflow-comment-visibility.test.ts` 9/9. |
| 18 | Approval logs cannot be edited/deleted | Pass | Append-only by convention: grep finds no `approvalAction.update/delete/upsert` anywhere in `backend/src`; only `create`/`findMany`. No DB-level guard (no trigger/permission split) — convention only. |
| 19 | Urgent SLA escalation without auto-approval | Pass | P2-2 (`c402c0c`, ND-7 Urgent-only calendar hours): escalation notifies approvers + requester, never moves the level, never auto-approves; `slaEscalatedLevel` gives one notice per level entry. Legacy L1 cron excludes PURCHASE_REQUEST (defect fix `ade8b86`). Suite `workflow-urgent-sla`. |
| 20 | Partial receipt does not prematurely complete PR | Pass | P3-6 (`da79fb8` + multi-unit fix `b5b8566`): flip requires every PO FULLY_RECEIVED/CLOSED/CANCELLED, every ordered qty accounted, no registration failure, and supplier + useful life + depreciation filled on **all** units (DISPOSED units excluded). A partial GRN leaves the PR APPROVED. Live proofs PR-202612-0073 / -0077. |
| 21 | Duplicate Asset creation blocked | Pass | Fixes `7c29606` + `44ce46d`: the serial rule is now enforced by the database. Migration `20261215150000` backfills `assets.serialNumberNormalized` = upper(trim(serialNumber)) and creates the partial unique index `assets_serial_key_idx` (non-null keys only, so blank serials stay allowed). The service writes the normalized key on create / update / register-from-PO-line and translates a P2002 on the serial index into the same 409 as the up-front check. Live re-run 2026-12-14: two parallel creates with the same serial → exactly one 201 and one 409 (loser message: 'Serial number "..." already exists'); a lower-case variant gives 409; a blank serial gives 201; exactly one row holds the key. Suite `assets` 37/37 (new race case).
| 22 | Inventory movement updates balance correctly | Pass | Row-locked `applyTransaction` writes `balanceAfter` on every transaction row; suite `inventory-asset-issue` green in the 101/101 gate. |
| 23 | Asset custodian changes audited | Pass | P1-5 (`df0bf53`): custodian-only edit writes a CUSTODY movement (`fromCustodian`/`toCustodian`, D8); a location move carries the custody delta; audit old/new include custodian. Suite `assets` 36/36. |
| 24 | Actual price used for Asset/Inventory | Pass | PO `unitPrice` → asset `purchaseCost` / stock `unitPrice`; P3-5 disposition paths keep actuals per GRN line. Suites `purchase-orders` + `inventory-asset-issue` green. |
| 25 | Completion notification with tags/links | Pass | P3-6: the APPROVED→COMPLETED flip sends one `PR_COMPLETED` notice with asset tags and the `/requests/<id>` link; conditional `updateMany where status='APPROVED'` makes it fire once. Live: PR-202612-0077 → COMPLETED, exactly one notice. |
| 26 | Existing PR records remain accessible/valid | Pass | All schema changes additive/nullable (D-item migrations); old action rows (NULL visibility) render as before; pre-existing Testing PRs still readable (all 101 gate suites + live probes above ran against old and new rows alike). |
| 27 | Notification failure does not corrupt state | Pass | In-app DB write is authoritative; Telegram mirror is `.catch()`-logged best-effort (`notifications.service.ts` — mirror failures warn, never throw into the transition). |
| 28 | Threshold change does not silently reroute | Pass | P2-1: `workflowId` frozen on the document at submit + `levelEnteredAt` stamped; live detail returns the frozen chain name/band (`Purchase Request — up to 500,000 MMK`) and re-reads show no drift. Band **config** edits are audited by workflow-admin. Note: a not-yet-submitted DRAFT still resolves its band live at submit time (by design). |

**Revised counts against the specification (re-run 2026-12-14, Testing build `0b23a33`):** of 28 acceptance tests — Pass 28 (1–28), Partial 0, Absent 0. 28 + 0 + 0 = 28. Test 8 moved Partial → Pass with fix `c77d78f` (spec-edit re-review); test 21 moved Partial → Pass with fixes `7c29606` + `44ce46d` (serial unique index); test 7 moved Partial → Pass with fix `27e0d37` (line identity + changed-fields audit); test 10 moved Absent → Pass with fix `0b23a33` (category-confirmation gate: per-line confirmed-by/at stamp, submit blocked until Administration confirms or sets every line). Build record: §13.9 (P1-1 … P3-8 all DONE-TESTING, gate 101/101). **Still stop-before-production:** no task deploys to Production :80 until the business approves (§13.9 rule 6).
(Supersedes the 2026-12-13 audit counts: Pass* 9 / Partial 9 / Fail 3 / Absent 7.)

### 13.8 Decision log (business answers, 2026-12-13)

| ID | Decision | Status |
|---|---|---|
| ND-1 | Category is **per PR line**. If all lines use the same Category, the Requester selects it once and it applies to all lines. A Category named / flagged as **IT Category Purchase requires IT review**. Category confirmation and correction remain Administration-only with a mandatory reason and audit (spec §5) | **Decided** |
| ND-2 | Approval route shape | **Confirmed 2026-12-13** — see below |
| ND-3 | Keep the `SYSTEM_ADMIN` bypass and Administration auto-sign as they are today. P2-1 role snapshots must record every bypass/auto-sign so history stays honest (spec §2/§8 conflict is accepted by the business) | **Decided** |
| ND-4 | Currency is **MMK only**. One configured currency for the whole system; no per-PR currency field and no exchange-rate policy | **Decided** |
| ND-5 | In-app notifications are used for now. **Email support must also be built** (provider configuration + queued delivery + retry), so email can be switched on per event without new code later. The concrete SMTP/provider choice is made at build time | **Decided** |
| ND-6 | Asset supplier/useful life/depreciation timing and Warehouse | **Confirmed 2026-12-13** — see below |
| ND-7 | SLA uses **calendar hours** (not business hours). Reading: Urgent requests only, per spec §12 — correct this if all priorities were meant | **Decided (scope to confirm)** |
| ND-8 | Status naming approach | **Confirmed 2026-12-13** — see below |

**Confirmed ND-2 (route): keep the live 4 bands and insert Branch Head
only in the top band.** ≤500k: Dept Head. 500,001–2M: Dept → Administration.
2M–10M: Dept → Administration → Finance. Above 10M: Dept → **Branch Head** →
Administration → Finance → Management. Rationale: spec §22 says preserve
 existing behaviour; Finance/Management controls in Production config are not
dropped silently; the single spec threshold (§7.4) maps to the existing
10,000,001 boundary, so spec tests 11–13 pass at that boundary. If the
business wants Branch Head lower down, move the boundary — the config
supports it without code change.

**Confirmed ND-6 (receiving): required before PR completion, single named
store.** GRN auto-register creates the asset with name/category/date/actual
price/tag as today. Supplier, useful life, and depreciation method must be
filled **before the PR can complete** (tracked through the existing
`incomplete()` follow-up list), because useful life/depreciation is an
accounting decision, not a receiving decision — the receiver should not be
blocked at the dock. Warehouse: one store for now, named in settings
(single-store declaration); build the warehouse table (D13) only when a
second real store exists. Do-Not-Add reason: mandatory for non-service lines.

**Confirmed ND-8 (status names): keep the existing `WorkflowStatus` enum, add a stage field on `PurchaseRequest`, show spec names in UI/API. (Built `770f4cd` as a pure derivation `prStageOf` — no stored column, consistent with the 'derives from the gate fields' wording below; `stage` rides the list/detail API and the UI shows the spec labels.)**
enum, add a stage field on `PurchaseRequest`, show spec names in UI/API.**
The enum is shared by cars, meeting rooms, and office supplies, so renaming
or adding values risks every module's status mirror. A PR-only stage
(`submitted → category_confirmed → it_reviewed/pending_estimation → estimated
→ dept_approved → branch_approved → purchasing → partially_received →
completed`, plus `revision_required`) derives from the gate fields in §13.4
and maps 1:1 to spec §9 names in the UI. Existing records keep their current
status values untouched.

**ND-7 clarification (2026-12-13): Urgent only.** SLA applies to **URGENT**
Purchase Requests only. NORMAL requests do not get an SLA clock or an
escalation timer. The existing generic escalation cron (Level 1, all document
types, env-var hours) is a separate mechanism and is not changed by this
decision; P2-2 applies the Urgent-only calendar-hour SLA to PRs. If the
business later wants NORMAL requests covered, that is a settings change,
not a redesign: one setting scopes the SLA by priority.

### 13.9 Implementation process (Testing first, production second)

**Rule for every task in §11/§13.5:**

1. One task = one commit. Do not mix tasks in one commit.
2. Run the night gate (`scripts/server/night-gate.sh`) before deploy.
   The gate must be green.
3. Deploy to **Testing first: `http://192.168.100.117:8030`**. Verify the
   build number on `/api/build` and `/api/health`.
4. Test the task on Testing. Record the result in the table below.
5. Mark the task **DONE-TESTING** only after the Testing check passes.
6. Deploy to **Production (`:80`) only after the Testing check passes**
   and the business approves. Mark **DONE-PRODUCTION** after the
   Production check passes.
7. Update this record table in the same commit or immediately after
   each step. Never leave a deployed task unrecorded.
8. Work in order P1 → P2 → P3. Do not skip a priority level without
   explicit approval.

**Status values:** `NOT STARTED` · `IN PROGRESS` · `DONE-TESTING` ·
`DONE-PRODUCTION` · `BLOCKED`

**Re-check at record creation (2026-12-13):** server HEAD `5aa4daa`;
Testing `:8030` build `266739b`, health ok; Production `:80` build
`266739b`; only this report file is untracked. No implementation has
started. All tasks below are `NOT STARTED`.

**Update (2026-12-13 evening):** P1-1 and P1-6 are implemented and
verified on Testing `:8030` (build `03a2b8b`, health ok, night gate
96/96 green). Production `:80` is unchanged (`266739b`) — do not
deploy until the business approves.

| Task | Requirement | Status | Commit | Gate result | Testing :8030 verified | Production :80 deployed | Notes |
|---|---|---|---|---|---|---|---|
| P1-1 | Req 2 + §13 S-3.1/S-3.3 — Mandatory Purpose, Urgent required date ≥ submission date, Unit mandatory | DONE-TESTING | d481486 (+test fix 8e67467) | GREEN — night gate 96/96 suites at 03:00 Yangon (first run red on a stale test case, fixed; re-run green) | YES — :8030 build 03a2b8b, health ok. Smoke: no-Purpose 400, no-Unit 400, URGENT-no-date 400, past-date 400, valid URGENT 201 | NO — Testing only, production stays 266739b | DTO+service (validatePrHeader helper, Unit in normalizeItems) + frontend. Supplier bridge refuses unit-less catalog lines with a clear 400. |
| P1-2 | Req 1 — Global requester-pricing ON/OFF setting | DONE-TESTING | f32f575 | GREEN — night gate 96/96 suites at 03:00 Yangon (one red run first: inverted `requirePrice` flag, fixed and re-run green) | YES — :8030 build f32f575. Smoke: no token 401; employee reads ON; employee PUT 403; admin OFF 200 (row written); priced create 400; unpriced create 201 with null price; admin ON 200; priced create 201 with 8000 stored | NO — Testing only, production stays 266739b | Stored as one JSON object under `system_settings` key `procurement.ui` (`requesterPricing`, default true) instead of the plan's flat key. GET is open to any session (the PR form reads it); PUT needs users.manage or procurement.manage. Vendor PO drafts keep their prices (supplier bridge passes `trustedPricing`). |
| P1-3 | Req 3 — Purchase Type / Budget Code visibility settings | DONE-TESTING | d6aa174 | GREEN — night gate 96/96 suites at 03:00 Yangon | YES — :8030 build d6aa174. Smoke: settings return 3 flags; both OFF 200 (row written); hidden EMERGENCY with no reason and a budget code creates 201 stored NORMAL / null; both ON 200; EMERGENCY with no reason 400; EMERGENCY with reason + code 201 stored EMERGENCY / B-SMOKE | NO — Testing only, production stays 266739b | Two more booleans in the same `procurement.ui` object, default true. A hidden field is ignored by the API (type forced NORMAL, reason dropped, budget code stored empty), so it never becomes data. Settings → Procurement has one toggle per field. |
| P1-4 | Req 7 + §13 S-7.3/S-8.1 — Submit guard for headless chain; record fallback reason; notify Admin + Requester | DONE-TESTING | 43290e8 | GREEN — night gate 96/96 suites at 03:00 Yangon (first run red: workflow-amount-routing fixtures had no department/head, fixtures updated and re-run green) | YES — :8030 build 43290e8. Smoke: user with no department → 400; department with no head anywhere → 400 and the PR stays DRAFT; requester is the only head → submit OK, `fallbackReason` set, audit REQUEST_ROUTED_FALLBACK with code REQUESTER_IS_HEAD, 3 notifications; IT department (has head) → submit OK, no fallback | NO — Testing only, production stays 266739b | New nullable `request_documents.fallbackReason` (migration 20261214100000) and `DepartmentHeadsService.headSource()`. Parent / branch fallbacks and the self-head case are recorded, audited and announced; only "no department" and "no head at all" block. Guard covers PURCHASE_REQUEST only, so car/meeting/supply flows are unchanged. Detail page shows the reason. |
| P1-5 | Req 16 — Custodian delta in asset update audit | DONE-TESTING | df0bf53 | GREEN — night gate 96/96 suites at 03:00 Yangon | YES — :8030 build df0bf53, health ok. Smoke: create 201; custodian edit 200; detail shows a CUSTODY movement (— → U Aung); ASSET_UPDATED audit old custodian null → new “U Aung”; test asset deleted, 0 rows left | NO — Testing only, production stays 266739b | New nullable `asset_movements.fromCustodian/toCustodian` (migration 20261214120000, D8). A custodian-only edit writes a CUSTODY movement (no location change → no TRANSFER); a location move carries the custody delta on its TRANSFER row. Audit old/new now include custodian. Movement history shows “custodian: A → B”. |
| P1-6 | Spec §14 + §13 S-14.1/S-14.2 — Cancel reason; Admin authorisation for post-approval cancel; commitment check | DONE-TESTING | c9590ce (+fix 03a2b8b) | GREEN — same gate runs as P1-1 | YES — :8030 build 03a2b8b. Smoke: cancel-no-reason 400, cancel-with-reason 200 + reason stored, requester cancel-approved 403, admin-no-reason 400, admin-with-reason 200 + reason stored | NO — Testing only, production stays 266739b | CancelReasonDto (+optional DTO for DELETE ?reason=); RequestDocument.cancelReason migration 20261213200000 applied on Testing. APPROVED PR cancel = ADMINISTRATION/SYSTEM_ADMIN only, blocked while a live PO/GRN exists (409). Defect fix. Do before PR purchasing goes live. |
| P2-1 | Req 10 + §13 S-7.2 — Approval role snapshots; frozen workflow on document | DONE-TESTING | c1274f3 | GREEN — night gate 96/96 suites at 03:00 Yangon, no rerun needed | YES — :8030 build c1274f3, health ok. Smoke: PR create 201; submit 201 freezes `workflowId` on the document (the ≤500K band workflow) and stamps `levelEnteredAt`; detail returns the chain name + band; SUBMIT action roleName DEPARTMENT_HEAD + the same workflowId; head1 approve 201 → APPROVED with FINAL_APPROVE roleName DEPARTMENT_HEAD + the same workflowId; DB rows match; smoke PR deleted, 0 rows left | NO — Testing only, production stays 266739b | D3 `approval_actions.roleName/workflowId/actingForId`; D4 `request_documents.workflowId/levelEnteredAt` (in-flight PENDING rows backfilled from `submittedAt`); D5 `approval_workflows.departmentId` seam — routing still reads global rows only. One `workflowForRequest()` resolves the frozen chain for approve / reject / return / detail / inbox / notify / escalation / head handoff; history tab shows the chain and each action’s role, plus “(on behalf)” when a signature acts for someone. Migration 20261214130000. |
| P2-2 | Req 11 (ND-7) — Urgent-only calendar-hour SLA; notify + keep tracking original stage | DONE-TESTING | c402c0c | GREEN — night gate 97/97 suites at 03:00 Yangon (the new workflow-urgent-sla suite was added to run-all) | YES — :8030 build c402c0c. Smoke: settings 72 → PUT 1 → 1 → restored 72; URGENT PR (3,000,000 → 3-level chain) submitted; level aged 2h; real cron run gave SENT=1 then SENT_AGAIN=0; request stayed PENDING_APPROVAL at level 1 with slaEscalatedLevel=1; ESCALATED notification reached the requester and the L2 Administration approvers; audit REQUEST_URGENT_SLA_ESCALATED (nextLevel 2); smoke PR deleted, 0 rows left | NO — Testing only, production stays 266739b | New `urgentSlaHours` in the `procurement.ui` setting (default 72, 1–720, calendar hours) with one shared parser; Settings → Procurement has the hours box. `request_documents.slaEscalatedLevel` (migration 20261214140000) gives one notice per level entry and is cleared on submit/return. Escalation never moves the level, so no stage is skipped and nothing is auto-approved — the original stage keeps tracking. NORMAL PRs are unchanged (ND-7). Defect fix 2026-12-14 (`ade8b86`): the legacy Level-1 cron no longer selects a PURCHASE_REQUEST (and skips one defensively), so it can no longer skip a level on a PR and contradict the Urgent SLA; a test in `workflow-urgent-sla.test.ts` locks the query, and a live run on Testing left the PR at level 1 with no auto-escalated action. |
| P2-3 | §5 note — Add `procurement.create` permission (optional) | DONE-TESTING | 4a46e42 | GREEN — night gate 98/98 suites at 03:00 Yangon | YES — :8030 build 4a46e42 (deploy gate 98/98 + health ok; the script's final SSE smoke step reported FAIL on a container-rename race during restart — token signing and GET /api/events verified manually after, HTTP 200 with event stream; code is live). Race fixed in 53b0a83 (verify-sse.sh resolves the backend container by compose service + retries); clean re-deploy EXIT=0, gate 98/98, SSE PASS, :8030 build 53b0a83. Live: `procurement.create` row present; default grants applied to all 8 roles (EMPLOYEE, DEPARTMENT_HEAD, BRANCH_HEAD, MANAGEMENT, MAINTENANCE_COORDINATOR, ADMINISTRATION, PURCHASING, FINANCE); employee1 create → 201; EMPLOYEE grant temporarily revoked → 403 "You do not have permission to perform this action", then restored; smoke PR deleted, 0 rows left | NO — Testing only, production stays 266739b | New `procurement.create` catalog code (startup sync creates the row; deny-memory protects matrix revocations). `@RequirePermissions(PROCUREMENT_CREATE)` guards POST create, PATCH update and POST request-pricing. Defaults preserve today's access — every role that could raise a PR still can; SYSTEM_ADMIN holds it dynamically as superuser. The procurement page hides "New Purchase Request" without the code; RBAC matrix labels it. Tests extend `procurement-visibility.test.ts` (4 new cases). |
| P2-4 | Req 4 (ND-1) — Per-line Category; Admin-only confirm/correct with reason + audit + notification | DONE-TESTING | e3cb036 | GREEN — night gate 97/97 suites at 03:00 Yangon | YES — :8030 build e3cb036. Smoke: PR created with category “  IT Equipment  ” → stored trimmed “IT Equipment”; pricing correction to “IT Hardware” with no reason → 400 and the line unchanged; with a reason → 200 (corrections=1), line now “IT Hardware”, audit PURCHASE_REQUEST_CATEGORY_CORRECTED old “IT Equipment” → new “IT Hardware”, reason + actor admin1, requester notification “Category corrected — PR-202612-0018”; smoke PR deleted | NO — Testing only, production stays 266739b | D6: nullable `purchase_request_items.category` (migration 20261214150000), trimmed on write, blank = NULL, kept by create/update. `priceAndSubmit()` takes a Category per line: same value = confirmation, different value = correction, which needs `categoryReason` (400, nothing written). An omitted line keeps its stored category, so nothing is ever overwritten silently. New-PR form has one Category box for all lines; the pricing dialog shows each line’s category and demands the reason when one changed. Tests extend `procurement-pr-pricing.test.ts` (5 new cases). |
| P2-5 | ND-2 — Branch Head step in top band (> MMK 10,000,000) | DONE-TESTING | 2066e9a | GREEN — night gate 98/98 suites at 03:00 Yangon | YES — :8030 build 2066e9a. Live DB chain above 10M: DEPARTMENT_HEAD → BRANCH_HEAD → ADMINISTRATION → FINANCE → MANAGEMENT (5 levels). Smoke: PR 12,000,000 submitted → 201, `totalLevels`=5, audit REQUEST_ROUTED_FALLBACK code BRANCH_HEAD_MISSING (Head Office has no branch head set, so Administration signs on behalf — recorded, not blocked); head1 approved L1 DEPARTMENT_HEAD → level 2; head1 try L2 → 403 "Requires role BRANCH_HEAD"; admin1 approved L2 → level 3, action roleName BRANCH_HEAD; smoke PR deleted, 0 rows left. Real-branch-head proof (2026-12-14): Head Office `Branch.headEmployeeId` temporarily set to head1's employee row; PR 12,000,000 (PR-202612-0022) submitted → fallbackReason null, NO REQUEST_ROUTED_FALLBACK audit; head1 approved L1 DEPARTMENT_HEAD → level 2; head1 approved L2 as the real branch head → level 3, action roleName BRANCH_HEAD with actingForId null (signed himself — he holds no BRANCH_HEAD role); branch head reset to NULL and smoke PR deleted, 0 rows left | NO — Testing only, production stays 266739b | `RoleName.BRANCH_HEAD` added in its own migration 20261214160000 (Postgres cannot use a new enum value in the transaction that adds it); data migration 20261214170000 inserts level 2 and shifts 4→5, 3→4, 2→3, skipping a chain that still has a pending document so in-flight levels never move. `DepartmentHeadsService` resolves the branch heads of the requester's department (`Branch.headEmployeeId` + `BranchHead` backups) — a chosen branch head signs without holding the role. `isOrgHeadStep` / `headUserIdsForStep` / `isOrgHeadOf` now drive approve, delegation, on-behalf, notifications, inbox scope, cancel notice, turn handoff and backfill for DEPARTMENT_HEAD and BRANCH_HEAD alike; a branch with no head falls back to Administration-on-behalf with a recorded reason. Tests: `workflow-branch-head.test.ts` (5 cases). |
| P3-1 | Req 5 + ND-1 — Parallel IT review gate for IT Category Purchase; mandatory comment; revision loop | DONE-TESTING | 2d043e2 | GREEN — night gate 99/99 suites at 03:00 Yangon (first run 95/99: four pre-existing suites broke on the new code paths — a department-name read the mocks did not provide, an items read the wholesale-replace mock did not provide, and a pricing mock missing `purchaseRequest.update`; fixed in-commit, re-deploy EXIT=0) | YES — :8030 build 2d043e2. Live smoke on Testing: IT Category PR created → `itReviewRequired`=true, `itReviewStatus`=PENDING; submit → 400 "IT technical review is pending"; IT return without a comment → 400 (DTO); Administration IT-return with comment → 201 RETURNED (audit `PURCHASE_REQUEST_IT_REVIEW_RETURNED`, actingForId = the IT department head, onBehalfOfDepartment=IT); requester revise → HTTP 200, gate re-PENDING, revisionNo 0→1, PURCHASE_REQUEST_UPDATED audit carries the full prior lines snapshot; Administration IT-approve with comment → 201 APPROVED; submit now → 201 PENDING_APPROVAL. Non-IT control PR: gate NOT_REQUIRED, submit → 201 unchanged. Both smoke PRs deleted, 0 rows left | NO — Testing only, production stays 266739b | Parallel gate per §13.4 (D16 fields on `PurchaseRequest`, never a workflow level): trigger = an IT word in any line Category (ND-1), recomputed on create/edit/pricing-submit/category correction; `workflow.submit` refuses while PENDING/RETURNED. Endpoints `GET /procurement/it-review/queue`, `POST .../it-review/approve`, `POST .../it-review/return` (comment mandatory both ways; IT "reject" is RETURN). Authority mirrors DEPARTMENT_HEAD scoped to the IT department (name starts with "IT"): the IT head chain (own/parent/branch) + IT_HEAD role holders based there, resolved by `DepartmentHeadsService.itHeadUserIds()`; Administration/SYSTEM_ADMIN sign on behalf with `actingForId` recorded, and a missing IT head is audited as `IT_HEAD_MISSING` fallback — never a silent skip. `RoleName.IT_HEAD` in its own migration 20261214180000; data migration 20261214190000 adds the fields + role row (existing rows default NOT_REQUIRED). Revision loop: `update()` snapshots the old lines (full JSON) into the audit oldValue and bumps `revisionNo` after a RETURN; the approval-chain RETURN now requires a comment for every step (§13.4 point 3). Frontend: IT review queue card + row action on /procurement with a mandatory-comment decision modal. Queue-visibility fix (4d9cca7): the card now loads `GET /procurement/it-review/queue` itself instead of filtering the requests list — the list only carries rows the user may read, so an IT head without `procurement.read` (the user who must sign) never saw pending reviews; the endpoint checks authority server-side (IT head chain / IT_HEAD / Administration / SYSTEM_ADMIN) and the per-row Review action shows only for queue members. Live smoke on Testing (4d9cca7): head1 (IT department head) queue contains the pending IT PR while his requests list excludes it; employee1 queue is empty; admin1 queue contains it; smoke PR deleted, 0 rows left. IT-head self-sign proof (2026-12-14): head1 is the IT department's `headEmployeeId` and holds no IT_HEAD role (DEPARTMENT_HEAD/EMPLOYEE only) — he RETURNed an IT Category PR (PR-202612-0027) with a comment → 201 RETURNED, employee1 revised (revisionNo 1, gate re-PENDING) → head1 APPROVEd it himself → 201 APPROVED → submit 201 PENDING_APPROVAL. DB proof: both approval_actions (RETURN, APPROVE) carry approverId=head1, roleName IT_HEAD, actingForId NULL; both audit rows carry no fallback and no onBehalfOfDepartment — a self-signature, not Administration on-behalf; smoke PR deleted, 0 rows left. Gate-reset fix (2026-12-14, commit 94288f3): priceAndSubmit/confirmCategories/update now run one `itGateAfter` rule — an unchanged Category set keeps the gate (APPROVED/RETURNED survive pricing and edits), a changed set re-runs the trigger; before the fix, pricing reset APPROVED to PENDING and submit 400'd until IT re-approved. Live proof: head1 approved the gate on an unpriced IT PR (PR-202612-0028), admin pricing with the same category passed (850000, 0 corrections) and the PR entered PENDING_APPROVAL with the gate still APPROVED; smoke PR deleted, 0 rows left. Tests: `workflow-it-review.test.ts` (14 cases, 3 new regression). Authority-scope fix (2026-12-14, commit 26428a0): the queue and gate checks dropped their unscoped `IT_HEAD` role OR — `itHeads()` alone decides (IT department chain + IT_HEAD holders based in the IT department); an IT_HEAD holder in another department sees an empty queue and gets 403 on sign. Live proof: fin1 (Finance) granted IT_HEAD temporarily → queue `[]`, approve 403; head1 (IT department head, no IT_HEAD role) signed 201. Role grant reverted, smoke PR deleted, 0 rows left. Tests: `workflow-it-review.test.ts` (15 cases). Race fix (2026-12-14, commit f59fef8): approve/return now claim the gate with `updateMany { itReviewStatus: 'PENDING' }` + count check inside the transaction (ConflictException rolls the loser back — no action/audit row). Live proof: head1 and admin1 (on-behalf) approved the same PR concurrently (PR-202612-0031) → head1 201, admin1 409 "Another reviewer already acted"; DB holds exactly 1 IT_HEAD action, gate APPROVED; smoke PR deleted, 0 rows left. Tests: `workflow-it-review.test.ts` (17 cases, 2 new race cases). Simplify refactor (2026-12-14, commit 25ca857, behaviour unchanged): one gate rule `itGate(before|null, after, current?)` serves create (before=null), pricing, category confirm and draft edit; one `signItReview(decision)` path backs approve/return (same messages, audit and notification payloads, same conditional-claim race guard); dead `requesterPricingEnabled()` shorthand removed. Live proof (PR-202612-0032): create → head1 RETURN 201 → revise (revisionNo 1, gate re-PENDING) → head1 APPROVE 201 → submit 201 PENDING_APPROVAL; audit RETURNED+APPROVED, actions RETURN+APPROVE both IT_HEAD with actingForId NULL; smoke PR deleted, 0 rows left. Trigger regex simplify (commit 870e125): the two-pattern trigger (`/^it\b/i` OR `/\bIT\b/`, which disagreed on lowercase mid-phrase "it") is now the single `/\bit\b/i` — any case, anywhere; Hospitality still never matches. Live proof: category `office it supplies` pended the gate (true/PENDING), head1 self-approved, submit 201; control `Hospitality` stayed NOT_REQUIRED and submitted directly; both smoke PRs deleted, 0 rows left. Frontend alignment (commit 7f0d0b3): the IT queue card's IT-line count still ran the old pattern pair, so a PENDING `office it supplies` PR showed 0 IT lines; it now counts with `/\bit\b/i` alone. Live proof: all three casings re-checked on Testing (Office it supplies true/PENDING, Office IT supplies true/PENDING, Hospitality false/NOT_REQUIRED); the served Procurement chunk carries `/\bit\b/i` once and neither old pattern; smoke PRs deleted, 0 rows left. RETURNED trap fix (commit 6654fa9): itGate kept RETURNED on an unchanged Category set, but submit refuses everything but APPROVED, the queue shows only PENDING and sign accepts only PENDING — a quantity-only edit after a return trapped the PR forever. itGate now keeps only APPROVED on an unchanged set; RETURNED re-runs the trigger (still IT -> PENDING, out of scope -> NOT_REQUIRED). Live proof (PR-202612-0044): create -> head1 RETURN 201 -> quantity-only revise 200 (gate PENDING, revisionNo 1) -> back in head1 queue -> APPROVE 201 -> submit 201 PENDING_APPROVAL; smoke PR deleted, 0 rows left. Gate-compare edge decisions (commit 244bbd7): (1) case-only category changes keep APPROVED — the compare lowercases (free-text categories, case-insensitive trigger); the correction checks stay case-sensitive, so the edit is still a recorded correction with reason. (2) a same-category NEW line re-pends APPROVED — the compare is a multiset with line count; IT approved the lines in front of it, an added line was never reviewed. (3) confirmCategories writes item and gate updates in ONE transaction (both land or neither), matching priceAndSubmit. Live proof (PR-202612-0049): APPROVE -> admin case-only confirm 200 corrections=1, gate stayed APPROVED with correction audit row -> requester adds a same-category line, gate PENDING -> APPROVE again 201 -> submit 201; smoke PR deleted, 0 rows left. Atomic correction follow-up (commit 52615ab): confirmCategories now lands line, gate, correction-audit rows and the requester notification in ONE transaction (the SSE push fires after the commit; the Telegram mirror stays out by design), and skips the gate write when the gate value is unchanged. Night gate at first deploy was 98/99 (procurement-pr-pricing mock lacked the new delegates) — mock fixed in-commit, 17/17 workflow-it-review and 25/25 pricing, re-deploy EXIT=0, gate 99/99. Live proof (PR-202612-0053): APPROVE -> case-only confirm 200, gate APPROVED kept with category/audit=1/notice=1 in the same commit -> changed-set confirm 200, gate PENDING with audit=2/notice=2 -> APPROVE again 201 -> submit 201; smoke PR deleted, 0 rows left: approve/return/comment-mandatory/authority/self-review/on-behalf/no-head fallback/trigger/submit-block/chain-RETURN/already-reviewed) + amount-routing & branch-head regression. Telegram mirror restore (commit 18a3334): 52615ab had dropped the mirror with the notify() call; fresh-eyes review found no reason to drop it — the mirror runs post-commit, so atomicity is untouched, and it goes to the requester only. publishCorrection now carries the committed title/body/link/type and, after the transaction, mirrors to Telegram best-effort (warn only) before the SSE push, matching notify() order; the DB row stays inside the correction transaction, so a rolled-back correction still sends nothing. Deploy EXIT=0, night gate 99/99 at 03:00 Yangon, SSE smoke passed. Live proof (PR-202612-0055): two category corrections -> 200/200, audit=2/notice=2 in the same commits, backend log shows two real sends (telegram mirror sent user=employee1 type=SUBMITTED messageId=210/211); smoke PRs (0054/0055) deleted, notifications/audit rows cleaned, 0 rows left. Trigger keywords are code, not a setting — re-tune `itReviewTrigger` when the category vocabulary changes. |
| P3-2 | Req 9 — RFQ attachments | DONE-TESTING | 7a990fe + 626edd8 + 0e937d2 | GREEN — night gate 99/99 suites at 03:00 Yangon (first deploy 98/99: unrelated dirty-tree edits to announcements/manual/security suites broke the manual suite — stashed, redeployed EXIT=0 99/99 at 79e58ee; controller fix 7a990fe restored a dropped download-route decorator, gate 99/99 again, EXIT=0) | YES — :8030 build 0e937d2 (follow-ups; originally 7a990fe). Live proof on Testing (RFQ-202612-0005): SYSTEM_ADMIN uploaded a PDF to the RFQ (201, rfqId set) and a PNG to one quotation (201, quotationId only, never filed under the RFQ); GET /attachments/rfq/:id and /quotation/:id listed each correctly; download as procurement reader 200 with the exact PDF bytes, as employee1 (no procurement.read) 403; upload as employee1 (no attachments.use) 403; both papers deleted (200, audited ATTACHMENT_DELETED); smoke RFQ/quote/attachments/supplier deleted, 0 rows left, audit rows 4 uploaded / 2 deleted kept as proof | NO — Testing only, production stays 266739b | Two nullable owners on the shared attachments table (migration 20261214210000_rfq_attachments): rfqId on the RFQ record, quotationId on one vendor's quotation — exactly one owner per file, like request/announcement/invoice. Upload POST /attachments/upload?rfqId= / ?quotationId= follows the invoice bill-paper rule: the route requires attachments.use and the service re-checks it and that the owner exists. GET /attachments/rfq/:rfqId and /attachments/quotation/:quotationId list under procurement read/manage; the shared GET /attachments/:id/download applies the same check; any attachments.use holder may remove an RFQ paper (shared procurement record, audited — never uploader-only, and no POSTED-freeze like invoices: RFQ papers are working records). Frontend Rfqs.tsx: papers panel on the RFQ detail (whole round) and on each quotation card; upload gated to procurement.manage in the UI (quotation panel only while RFQ OPEN with no decision), API authoritative; accept image/jpeg|png|webp + application/pdf; download via the blob path with the bearer token. Comparison can reference a quotation attachment by id (the supportingDocument field stays free text — no new reference column in this task). Tests: new rfq-attachments.test.ts 12/12 (owner separation, one-owner refusal, unknown RFQ/quotation, permission split for attach/list/download, audited removal by another user); invoice-attachments still 9/9; rfq-recorded untouched. Note: attachments.use is held only by SYSTEM_ADMIN in the seed data — procurement users who must file RFQ papers need that grant (role edit) before prod rollout.  Follow-up 626edd8 (Testing :8030 browser check): the comparison table now has a Papers column — each row lists that quotation's attached files and downloads them through the blob path (downloadAttachment helper shared with the papers panels), so the decision can reference the paper behind a quote. Browser proof on RFQ-202612-0006: RFQ attachments panel and per-quotation papers panel render their files, and the comparison row shows p33-quote.pdf under Papers. PURCHASING default-grants now include attachments.use (boot log line and DB row verified) — proof with admin1 temporarily given PURCHASING: upload 403 before, 201 after with valid PDF bytes (a fake-bytes attempt correctly got 400 content mismatch); the temporary role was removed again after the proof. Gate 99/99 at 626edd8; the deploy script EXIT=1 was only a frontend recreate race after both containers were rebuilt and came up. Smoke RFQ-202612-0006 was closed (delete correctly refused because quotations are recorded), so 1 closed RFQ and 1 quotation remain on Testing as proof records.  Formal decision reference 0e937d2: the comparison decision now stores supportingAttachmentId — one real paper of the recommended quotation, or an RFQ-level paper of that RFQ (migration 20261214220000, FK SetNull). createComparison refuses a paper from another quotation, another RFQ, or an unknown id (400, nothing written); the free-text supportingDocument stays optional. Audit COMPARISON_CREATED carries the paper id + filename. rfq-decision-paper.test.ts (7 cases) covers the stored reference, both ownership paths, the three refusals, the no-paper path, and findComparison/byRfq returning the paper. Live proof (RFQ-202612-0007): other-quotation paper 400, unknown paper 400, correct paper 201, GET decision + byRfq return p34-quote1.pdf, download 200 with PDF bytes; browser decision box shows 'Referenced paper: p34-quote1.pdf'. Gate 99/99 at 0e937d2 (deploy EXIT=1 was again only the frontend recreate name conflict; stack came up on both images). Smoke RFQ-202612-0007 closed with its decision as a proof record.  PURCHASING grant re-verified with a real purchasing user: the 626edd8 default grant was already live on Testing (DB row present, no deny row). A throwaway user with only the PURCHASING role logged in through the normal login flow — /auth/me shows attachments.use and procurement.manage — and uploaded a PDF to the RFQ (201) and to a quotation (201), downloaded and listed (200), then removed both papers (200) and closed the RFQ. The throwaway user was deleted afterwards (0 rows left; 0 p35- attachments left). No code change was needed on this pass — the grant from 626edd8 is the fix.  Review fixes 3a015e0: schema now declares the attachments rfqId/quotationId indexes (matches migration 20261214210000, no drift — historical migration untouched); the service-level attachments.use re-checks on invoice/RFQ/quotation upload are gone so the upload route guard is the one permission check (tests updated to assert the service stores while the guard owns the permission); quotation papers now freeze in the API exactly like the UI promises — a closed RFQ or a recorded decision refuses quotation-paper upload and removal (409). Live proof on Testing (RFQ-202612-0010): sysadmin upload to an OPEN quotation 201, decision recorded 201, upload after decision 409, remove frozen paper 409, list still returns the paper; admin1 without attachments.use gets 403 at the route guard. Gate 99/99 at 3a015e0; rfq-attachments 15/15, invoice-attachments 9/9. |
| P3-3 | Req 14 + ND-6 — Supplier/useful life/depreciation required before PR completion; serial duplicate rule | DONE-TESTING | eea95ed + 97829b0 | GREEN — night gate 99/99 suites at 03:00 Yangon at eea95ed and again at 97829b0 (deploy EXIT=0 both times) | YES — :8030 build 857094b (gate 99/99 EXIT=0; supersedes 97829b0 build note). Live proof on Testing: asset create with supplier/useful-life/depreciation echoes all three fields (201); duplicate serial refused with 409 on create (case/space-insensitive) and on update; blank serials still allowed (201); usefulLifeYears 0 refused 400; malformed supplier id refused 400 (97829b0 — previously a Prisma 500, fixed with DTO @IsUUID + service shape check) and unknown-UUID supplier refused 400; GET /assets/incomplete tracks supplier/usefulLife/depreciationMethod in missing[] (a fully-filled row shows only category/custodian); procurement settings grnCustodianDefault defaults false and flips via PUT /procurement/settings (200, restored to false after proof). Proof assets deleted (200 x3); proof RFQs closed; proof supplier left inactive-referenced (409 on delete, expected). GRN custodian live proof (2026-12-14, build 857094b, gate 99/99 EXIT=0): employee1 (Employee (Demo), IT Department) PR -> submit -> approve -> PO (P37 Proof Supplier) -> approve -> GRN. Setting OFF: asset AST-2612-0005 custodian=null, supplierId copied from PO. Setting ON: asset AST-2612-0006 custodian='Employee (Demo)' (the PR requester's fullName), supplierId copied from PO. Setting restored OFF after proof. Cleanup: both POs CLOSED, both assets DISPOSED (delete refused 409 — procurement reference, correct), PRs left APPROVED with GRN received as Testing proof records. PR-completion enforcement of the three fields stays P3-6 scope, so nothing new blocks receiving here. | NO — Testing only, production untouched | Asset gains nullable supplierId (FK SetNull, indexed), usefulLifeYears and depreciationMethod (migration 20261214230000_p3_3_asset_fields; no DB unique on serial — the rule is service-level). GRN auto-register copies the PO supplier into supplierId and leaves the accounting fields blank for the register follow-up; it passes the PR requester's full name as custodian only when the procurement grnCustodianDefault setting is on (default off — Q5 decision still pending, so historic blank custodian is preserved). Serial rule: a non-blank serial must be unique (trim, case-insensitive) across create/update/registerFromPoLine; blanks allowed. Validation: supplier must exist, useful life a whole 1–100 years, depreciation method max 60 chars. GET /assets/incomplete now also reports supplier/usefulLife/depreciationMethod. Frontend Assets form + detail carry the three fields (supplier picker from /suppliers). Tests: assets 35/35 (serial findFirst spy added), purchase-orders 18/18, procurement-finance-review 9/9 (settings dependency stubbed); TSC + prisma validate/generate green; frontend build green. |
| P3-4 | Req 17 (ND-5) — Notification coverage; email support built (provider + queue + retry), in-app first | DONE-TESTING | b3ed1cc (+540efcc lockfile) | GREEN — night gate 100/100 suites at 03:00 Yangon (new notifications-email suite) | YES — Testing :8030 build 540efcc, deploy EXIT=0, gate 100/100, health ok, SSE PASS. Live proof (2026-12-14): email config default off/masked (enabled=false, passwordSet=false); sysadmin turned email on with a dead SMTP host (permission users.manage — admin1 without it gets 403, correct); employee1 PR-202612-0060 approved -> PO-202612-0003 create+approve -> employee notifications carry PO_CREATED and PO_APPROVED (both in-app, titles+bodies+links correct). Employee user had no email address, so the outbox correctly queued 0 rows; with a proof address set, PO-202612-0004 create+approve queued exactly 2 PENDING email rows (PO_CREATED + PO_APPROVED, recipient/subject/body/link correct, counts pending=2) and no real send was attempted against the dead host before cleanup. Intermediate: flag on + 1.5M PR-202612-0061 (2-level band) L1 approve -> employee holds APPROVED_INTERMEDIATE; flag restored off. Cleanup: email disabled again (host/user/from left as saved proof values, password masked, enabled=false), employee email cleared to null, both proof deliveries deleted, PO-202612-0003/0004 set CANCELLED in Testing DB, proof PRs left as Testing records (PR-202612-0060 APPROVED, PR-202612-0061 PENDING_APPROVAL at L2) | NO — Testing only, production untouched | In-app Notification rows stay the system of record. New notification_deliveries outbox table (migration 20261215000000_p3_4_notification_outbox; PO_CREATED/PO_APPROVED/APPROVED_INTERMEDIATE enum values) queues the email mirror only when Notifications -> Email settings enable SMTP (off by default; password masked like the Telegram token; per-type allowlist, empty = all types). A per-minute cron worker drains due rows with backoff 1m/5m/15m/1h and marks FAILED after 5 attempts with the last error kept — an SMTP failure never touches the in-app row or the caller flow. nodemailer added (lazy dynamic import in EmailTransportService, so the app and tests run without the package; settings test-send endpoint proves host/credentials). Coverage: intermediate workflow approvals can notify the requester (notifyRequesterOnIntermediate setting, default off — historic next-approvers-only behaviour preserved), and PR requesters are told on PO create and PO approve. Settings API (users.manage only): GET/PATCH /settings/email, POST /settings/email/test, GET /settings/email/deliveries + /counts. Tests: notifications-email 27/27 (defaults off, type gate, backoff, enqueue rules, drain sent/retry/failed); workflow-it-review 17/17, purchase-orders 18/18, notification-title-emoji-guard 4/4; TSC + prisma validate/generate clean. Email Settings UI (2026-12-14, commit ff23a9e): Settings -> Email tab added (host/port/secure/user/password/from/per-type checkboxes/notifyRequesterOnIntermediate, masked password with keep-if-blank save, port-range check, test-send box) plus an outbox view with Pending/Sent/Failed counts, recipient/subject/status/tries/queued/sent table and expandable body/next-try/last-error detail. Deploy on Testing :8030 EXIT=0, night gate 100/100, build provenance ff23a9e, health ok, SSE PASS; frontend TSC clean; sysadmin token verified against GET /settings/email, /deliveries, /deliveries/counts and the built Settings chunk carries the email tab + outbox. Production :80 untouched. Fresh-eyes review of b3ed1cc/540efcc/50dfaf5 (commit `8f72780`): WorkflowService no longer hand-parses the `notifications.email` JSON for `notifyRequesterOnIntermediate` — it uses the one `parseEmailConfig`/`EMAIL_CONFIG_KEY` like every other reader, so the stored value cannot mean two things; `notifyMany` with `skipTelegram` no longer drops the email mirror (the skip now only skips the plain Telegram mirror, so announcements keep their email copy); dropped the dead config pass-through params in `queueEmail`/`enqueueFor`/`send` and the unused import; `notifyPrRequester` now logs the notify failure reason instead of swallowing it silently. Fire-and-forget enqueue kept by design — email is secondary, the outbox row is the record, cron retry covers delivery. Tested: TSC clean, `notifications-email` 27/27, `workflow-it-review` 17/17, `purchase-orders` 18/18, `announcement-escalation` 16/16; Testing deploy gate 100/100, stamps `8f72780`, SSE PASS. |

| P3-5 | Req 12 — Per-GRN-line disposition (Asset / Inventory / Do Not Add) | DONE-TESTING | a2bfd0e | GREEN — night gate 100/100 suites at 03:00 Yangon | YES — Testing :8030 build a2bfd0e, deploy EXIT=0, gate 100/100, health ok, SSE PASS. Live proof (2026-12-14): PR-202612-0065 (4 plain monitors) -> PO-202612-0008 approved -> GRN-202612-0003 ASSET x2 created AST-2612-0007 + AST-2612-0008 (ACTIVE in register); DO_NOT_ADD without reason rejected 400; GRN-202612-0004 DO_NOT_ADD x1 with reason 'held at supplier warehouse (proof)' stored on the line, no asset, no stock; GRN-202612-0005 SERVICE x1 -> FULLY_RECEIVED; PO history carries all three dispositions. Leftover DRAFT proof POs (PO-202612-0005/0006/0007) cancelled; proof PO/PR left as Testing records | NO — Testing only, production untouched | Each GRN line now carries its own disposition (ASSET / INVENTORY / SERVICE / DO_NOT_ADD) instead of being fixed by the PO line shape; the receiver picks per receipt. Defaults reproduce today's behaviour exactly (stock line -> INVENTORY posts to the ledger, plain line -> ASSET registers, legacy registerAsset=false still resolves to SERVICE so old clients keep working). DO_NOT_ADD requires a reason (service-validated + client check), stored on the line, and posts nothing to store or register. Stock posting, asset registration and the requester collectable count follow the disposition; the over-receive guard is unchanged (accepted qty counts across dispositions); GRN audit gains a per-disposition accepted breakdown. Migration 20261215100000_p3_5_grn_disposition is additive (new GrnItemDisposition enum + disposition/dispositionReason columns; pre-existing rows take the ASSET default). GRN modal gains a per-line disposition select (Inventory only for stock lines) + Do-Not-Add reason box; PO GRN history shows disposition per line. Tests: purchase-orders 25/25 (7 new P3-5 cases incl. one line split stock-then-asset across two GRNs); backend + frontend TSC clean, prisma validate clean. Browser click-through of the GRN modal was not done. |
| P3-6 | Spec §17 — PR completion transition + summary notification with Asset Tags and links | DONE-TESTING | da79fb8 (+visibility test fix 863ad80) | GREEN — night gate 100/100 suites at 03:00 Yangon (first run red 99/100: procurement-visibility still expected the old APPROVED-only OR filter, updated to APPROVED+COMPLETED; re-run green) | YES — Testing :8030 build 863ad80, deploy EXIT=0, health ok, SSE PASS. Live proof (2026-12-14): PR-202612-0071 (1 plain laptop) -> PO-202612-0012 approved -> GRN-202612-0008 full receive created AST-2612-0011 (supplier set, useful life/depreciation blank) -> PR stayed APPROVED, no PR_COMPLETED notice (ND-6 block); asset PATCH filled usefulLifeYears=5 + depreciationMethod=STRAIGHT_LINE; PO close with reason 'P3-6 proof: fully received, closing' -> PR flipped COMPLETED and exactly one PR_COMPLETED notice reached the requester (title 'Your request is complete — PR-202612-0071', link /requests/<id>, body carries GRN-202612-0008, PO-202612-0012 and 'Asset tag(s): AST-2612-0011'); second close attempt sent nothing more. Proof asset DISPOSED; PR/PO left as Testing records | NO — Testing only, production untouched | The PR flips APPROVED -> COMPLETED only when every PO is settled (FULLY_RECEIVED / CLOSED / CANCELLED), every accepted unit carries a disposition record (P3-5), no GRN asset registration is still failing (durable ASSET_REGISTRATION_FAILED audit rows block until the line is registered by hand), and every asset registered for the PR has supplier + useful life + depreciation method (ND-6: at completion, not at the dock). The flip stamps purchase_requests.completedAt, audits PR_COMPLETED (asset tags, GRN + PO numbers, ordered/accepted/disposed counts) and sends ONE PR_COMPLETED notice to the requester with the GRN/PO numbers, asset tags and a /requests/:id link (frontend bell meta + Settings email-type option added). Re-check triggers: end of GRN create and PO close/cancel (reason now recorded on the PO_CLOSE/PO_CANCEL audit via an optional DTO field); a PO approve from a COMPLETED PR still passes (second-PO race), while PO create still refuses non-APPROVED PRs. Additive migration 20261215110000_p3_6_pr_completion (NotificationType.PR_COMPLETED + nullable completedAt). Tests: purchase-orders 31/31 (6 new P3-6 cases: flip+notice, ND-6 block, pending-failure block, idempotency, close-with-reason flip, no-PO no-op); procurement-visibility 14/14 (COMPLETED visible to manage-only); backend + frontend TSC clean, prisma validate clean. Browser click-through of the completed PR was not done. Review follow-up (2026-12-14, commits b5b8566 + 8e2f81d): multi-unit lines now check EVERY registered unit before completion — assets stamp `purchaseOrderItemId` provenance at GRN/manual registration (migration 20261215130000), pre-link units heal from the ASSET_REGISTERED_ON_RECEIPT audit trail (codes + poItemId) and asset PATCH re-triggers via the link too; dead `/assets/:id` links replaced by `/asset-register?q=<tag>`. Inventory pickup notices no longer cache the store name for the process lifetime — a rename shows in the next notice. Tests: `purchase-orders.test.ts` 37/37 (3 new multi-unit cases) + store-freshness case in `inventory-asset-issue.test.ts` 5/5. Live proof (:8030, build 8e2f81d): PR-202612-0074 ×2 ASSET (AST-2612-0013/0014) → unit-1 PATCH only → still APPROVED → unit-2 PATCH → COMPLETED, one notice listing both tags; proof assets DISPOSED, storeName reset to blank. Gate 100/100 GREEN. Review follow-up 2 (2026-12-14, commits 3622c78 + 1429c9b): the heal audit query now reads ONLY this PR's rows — one scoped read by the loaded/back-referenced first-unit ids (recordId in healIds), new-era rows matched in memory by poItemId to this PR's lines, old-era rows via the line->first-unit map; no full-table audit scan and a foreign PR's row can never heal this one. Inventory pickup reminder batch reads the store name ONCE per cron run (renames still apply from the next notice). Tests: purchase-orders 39/39 (2 new heal-scope cases) + inventory-asset-issue 6/6 (batch single-read case). Live proof (:8030, build 1429c9b): PR-202612-0076 ×2 ASSET (AST-2612-0017/0018) — API rejects link edits, so the dead-link unit was simulated; unit-1 PATCH → APPROVED, unit-2 link healed, unit-2 PATCH → COMPLETED with one notice listing both tags; proof assets DISPOSED. Standard path also re-proven live: PR-202612-0075 (0015/0016) → COMPLETED, one notice. Gate 100/100 GREEN. Correction + re-proof (2026-12-14): the dead-link claim above used a simulated clear that did not actually clear the link (its raw update errored) — superseded by a true link-clear re-run: unit-2 link set to null by a direct Prisma update and verified null via GET /assets/:id, then unit-1 PATCH kept PR-202612-0077 APPROVED while the heal stamped the link back (verified via API), unit-2 PATCH → COMPLETED, one notice listing AST-2612-0019/0020; proof assets DISPOSED. Gate for this build was 100/100 GREEN (1429c9b). Fresh-eyes review of b5b8566/8e2f81d/3622c78/1429c9b (2026-12-14, commit f0e3778): (F1) the completion check now ignores DISPOSED units — a disposed unit with blank fields no longer blocks completion and its tag stays out of the summary; (F2) a settings-read failure during GRN receipt no longer fails the receipt — the pickup notice falls back to the default store name and the custodian default to off; (F3) registerFromPoLine now stamps the PO supplier (it already links the unit), a hand-registered unit cannot block completion on supplierId. Tests: purchase-orders 42/42 (+F1, +F2, +F3 contract cases), inventory-asset-issue 6/6, assets 35/35, TSC clean. Gate 100/100 GREEN (build f0e3778). No live proof re-run needed beyond the gate — behaviour changes are covered by the new unit cases. F3 test correction (2026-12-14, commit e7c4355): the F3 source-contract case is replaced by a behavioural case in assets.test.ts — registerFromPoLine now proves the created asset row itself carries the PO supplierId (and the PO-line link). assets 36/36, purchase-orders 41/41, gate 100/100 GREEN (build e7c4355). |
| P3-7 | ND-6 — Single named store setting (warehouse table only if a second store becomes real) | DONE-TESTING | aad81bd (+ review fix a6ea9e4) | GREEN — night gate 100/100 at 2026-12-14 03:00 Yangon (first deploy attempt aborted by the red gate: a pre-existing manual-suite failure from commit a905fee, unrelated to this change; the gate passed on re-run, EXIT=0) | YES — :8030 build aad81bd | NO — Testing only, production stays 266739b | `storeName` added to the procurement UI settings (`procurement.ui` JSON, no new table and no migration): `parseProcurementSettings` trims/caps it at 120 chars and a non-string falls back to blank; blank means the historic "Administration store" text. The name is what pickup notices point to — GRN `SUPPLY_READY_FOR_PICKUP` (purchase-orders), stock-in `READY_FOR_PICKUP` and the stale-pickup reminder (inventory) now read it via `storeNameOrDefault()`; a second real store still gets the D13 warehouse table later. Settings → Procurement tab gains a Store name field (blank = default). Fresh-eyes review of P3-6 (same run, commit a6ea9e4): (1) asset edits re-run the PR completion check, so filling the accounting fields after the PO is already settled completes the PR immediately instead of waiting for another GRN/PO act; (2) the durable `ASSET_REGISTRATION_FAILED` row is keyed by PO line id always (it stored an asset id after a partial register, hiding the failure from `maybeCompletePr`). Tests: `purchase-orders.test.ts` 34/34 (3 new P3-7 cases: configured name in the GRN notice, blank falls back, trim/cap/default parser). Live proof on Testing (:8030, build aad81bd): settings PUT/GET round-trip storeName; PR-202612-0073 → PO-202612-0013 → GRN-202612-0009 ASSET ×1 (AST-2612-0012, accounting fields absent) → PR stayed APPROVED and the pickup notice read "Collect them from the Yangon Main Store." → asset PATCH (usefulLifeYears=5, STRAIGHT_LINE) → PR flipped COMPLETED with exactly one `PR_COMPLETED` notice (tag AST-2612-0012, link `/requests/<id>`) — the P3-6 review fix working live with no PO close. Proof records left as Testing history (PR-202612-0072 abandoned at DRAFT from the first proof attempt, PR-202612-0073, PO-202612-0013, GRN-202612-0009, asset AST-2612-0012 now DISPOSED); storeName reset to blank (default). Production :80 untouched |
| P3-8 | Req 10 / §18 test 17 + §13.5 D17 — Approval comment visibility (PUBLIC/INTERNAL); internal comments hidden from the requester | DONE-TESTING | 33d0726 + leak fix d63b464 + UI 2f5d481 + UI review 6a4f070 | GREEN — night gate 101/101 suites at 03:00 Yangon, deploy EXIT=0 | YES — :8030 build 6a4f070. Live proof (2026-12-14): PR-202612-0078 submitted → admin approve with `commentVisibility=INTERNAL` → DB row FINAL_APPROVE/INTERNAL with the secret comment; employee (requester) detail shows only the PUBLIC SUBMIT row — internal row and text both absent. Tests: `workflow-comment-visibility.test.ts` 9/9 (INTERNAL store, PUBLIC default, junk → PUBLIC, reject stores caller visibility, INTERNAL reject notice never carries the internal text, PUBLIC reject notice keeps the exact reason, RETURN+INTERNAL refused, RETURN stores PUBLIC, detail filter incl. NULL legacy rows). TSC clean. Leak fix (d63b464, live proof PR-202612-0079): an INTERNAL reject stores the text on the action row only; the requester's REJECTED notice body is the general line 'Your request was rejected. Please contact Administration for details.' — verified in the DB and in the employee detail view. | NO — Testing only, production stays 266739b | New task opened after §13.9 reached P3-7 DONE-TESTING with no NOT STARTED row left — this is the next unbuilt §13.5 item (D17, spec test 17 was Fail). Nullable `approval_actions.commentVisibility` (migration 20261215140000); `ApprovalCommentDto.commentVisibility` (`@IsIn PUBLIC/INTERNAL`); service `normalizeCommentVisibility` (anything but INTERNAL → PUBLIC); approve/reject thread the flag, RETURN refuses INTERNAL (the comment is the revision instruction); SUBMIT/auto-sign/escalate write PUBLIC explicitly; `detail()` withholds INTERNAL rows from the requester only (row + text, no redacted placeholder). Admin detail access unchanged (non-owners still need a viewer right). Frontend control (2f5d481, RequestDetail Actions card), simplified by fresh-eyes review (6a4f070): one checkbox 'Internal comment — hide from requester' (unticked = PUBLIC, the server default; ticked sends `commentVisibility: 'INTERNAL'` on approve/reject only, reset after each action). The first version's `Select`, its conditional amber warning (which repeated the label), and the always-sent PUBLIC payload branch were cut as unnecessary. Approval history marks INTERNAL rows with an 'Internal' badge. Verified in the deployed Testing lazy chunk `RequestDetail-*.js` over HTTP on :8030 (checkbox label + field present; old Select/warning absent). |
| TEST-7 | Acceptance test 7 — draft edit keeps line identity + changed-fields list | DONE-TESTING | 27e0d37 | GREEN — night gate 101/101 suites at 03:00 Yangon, deploy EXIT=0 | YES — :8030 build 27e0d37. Live proof (2026-12-14): PR-202612-0095 created with 2 lines; PATCH edit (kept line quantity 2 -> 3, one line dropped, one added) -> kept line keeps its id with the new quantity, dropped line gone, added line present; audit `PURCHASE_REQUEST_UPDATED` carries `changedFields` (`quantity` on the kept line, added `Proof Keyboard`, removed line). Tests: `procurement-pr` 32/32 (2 new test-7 cases: in-place delta update + audit fields; add/drop marks), `workflow-it-review` 17/17. TSC clean. | NO — Testing only, production stays da09476 | `update()` no longer deletes+recreates: a line that carries its id updates in place (only changed fields written), a line without a known id is created, a line missing from the edit is deleted; `PrItemDto.id` optional; `changedFields` written to both audit values. The unchanged-content and no-edit-changes paths write nothing. |
| TEST-10 | Acceptance test 10 — category-confirmation gate (D14) | DONE-TESTING | 0b23a33 | GREEN — night gate 101/101 suites at 03:00 Yangon, deploy EXIT=0 | YES — :8030 build 0b23a33. Live proof (2026-12-14): PR-202612-0096 created with a category-less line; pricing without a category -> 400 'Administration must confirm or set the category for every line before submission: Proof BlankCat'; submit -> same 400; after Administration sets the category (correction audit + stamp) -> stamp recorded, submit 201. Tests: `workflow-amount-routing` 14/14 (3 new test-10 cases: NULL blocks, unstamped blocks, all-stamped passes), `workflow-it-review` 17/17, `procurement-pr-pricing` 25/25. TSC clean. | NO — Testing only, production untouched | New nullable `categoryConfirmedById`/`categoryConfirmedAt` on `purchase_request_items` (migration `20261215160000`); pricing stamps every sent line, confirm-categories stamps every sent line (same value = confirm with audit `PURCHASE_REQUEST_CATEGORY_CONFIRMED`, changed = correction with reason); `WorkflowService.submit` refuses any line with NULL category or NULL stamp before routing. |
| D19 | Currency setting (ND-4) — one configured currency, shown in API + PR UI | DONE-TESTING | a0a84e0 | GREEN — night gate 101/101 suites at 03:00 Yangon, deploy EXIT=0 | YES — :8030 build a0a84e0. Live proof (2026-12-14): `GET /procurement/settings` currency=MMK (default); employee PUT -> 403; admin PUT `usd` -> `USD` stored upper-case; GET shows USD; invalid `US1` -> MMK; restored to MMK. Tests: `purchase-orders` 42/42 (new D19 case: default MMK, upper-casing, trim, blank/short/digit/non-string fall back to MMK). TSC + frontend build clean. | NO — Testing only, production untouched | `currency` added to the shared `procurement.ui` settings object (`normalizeCurrency`: trim + upper-case, three letters only, else MMK); DTO `@MaxLength(3)`; Settings → Procurement box; PR form, pricing dialog, category dialog and the PR detail panel read it and show it next to money (`prCurrencyLabel` in `util/pricing.ts`, MMK fallback). Amounts are unchanged — labels only. |

**Completion rule for a task:** Status = `DONE-PRODUCTION`, gate green,
Testing verified, Production verified, and this row filled with commit
and dates. A task is not done on code alone.

### 13.10 Plan vs code review (re-run 2026-12-14, Testing build `6a4f070`)

Re-checked against code at HEAD `8bf62ea` and the live Testing :8030 build `6a4f070`
(health 200). The 2026-12-13 review below the line is superseded: every §13.9 task
P1-1 … P3-8 is implemented, gate-green (101/101) and live-proven on Testing. New evidence
was gathered by API probes (PR create/submit/approve/reject/IT-return, category correction,
serial duplicate) and direct DB reads; production :80 still runs `266739b` ("unknown" build
string, started 2026-12-14) and was not touched.

| Check | Plan says | Code / live now | Match |
|---|---|---|---|
| P1-1 Purpose/Unit/requiredDate | DTO+service mandatory | `validatePrHeader` + Unit in `normalizeItems`; smoke: no-Purpose/no-Unit/past-date 400 | Yes |
| P1-6 RETURN comment + cancel reason | comment mandatory; post-approval cancel = Admin + reason | `returnToRequester` throws without a comment; `cancelApproved` PR route Admin-only with stored reason | Yes |
| P2-2 Escalation | Urgent-only SLA, no level skip | Legacy cron excludes `PURCHASE_REQUEST` (`docType: { not: 'PURCHASE_REQUEST' }` + defensive skip); Urgent SLA notifies, keeps level | Yes |
| ND-3 SYSTEM_ADMIN bypass kept | Decision: keep | Bypass present and now snapshot-recorded (`roleName`/`actingForId` on every action) | Yes |
| P2-4 Category fields | per-line category, Admin confirm/correct | `PurchaseRequestItem.category` free text (D6); correction requires reason, audits old/new, notifies requester; per-line confirmed-by/at stamp (`0b23a33`) and the submit gate block routing until confirmed. No master list (still free text by ND-1 choice) | Yes |
| P3-3 Asset fields | supplier/usefulLife/depreciation before completion | Present on `assets` (D12); `maybeCompletePr` blocks completion until filled on all units | Yes |
| ND-4/ND-6 Currency/Warehouse | single MMK currency; D13 only if 2nd store | Warehouse: single named store (P3-7), no table — by decision. Currency: one configured currency in the shared `procurement.ui` settings (`a0a84e0`, default MMK, three-letter code normalized upper-case; shown in the settings API and on PR money labels instead of hard-coded Ks). No per-PR currency field, no exchange policy (ND-4) | Yes |
| P2-1 Snapshots | role/workflowId snapshots + frozen routing | Written on every action incl. auto-sign/escalation; `workflowId` frozen at submit | Yes |
| ND-5 Email | provider + queue + retry built | `notifications-email` suite green; config default off/masked; SMTP relay configured at build time by decision | Yes |
| Stage names (ND-8/D16) | PR stage field + UI names | derived `stage` in API (list + detail) + spec labels in UI (`770f4cd`); no stored column (pure derivation per the confirmed ND-8 approach) | Yes |
| IT re-review trigger (test 8) | spec change invalidation mapping | `itGate` compares category + description/spec content (`c77d78f`); live: spec-only edit on an APPROVED gate → PENDING + submit 400 | Yes |
| Serial uniqueness (test 21) | duplicate blocked | partial unique index `assets_serial_key_idx` on upper(trim(serialNumber)) (`7c29606`); loser of a concurrent create gets the same 409 (`44ce46d`); live parallel pair → one 201 + one 409 | Yes |
| Implementation record §13.9 | all NOT STARTED (2026-12-13) | P1-1 … P3-8 all DONE-TESTING, gate 101/101, Testing build `6a4f070`; **zero DONE-PRODUCTION** — production deploy still awaits business approval | Superseded |

**Plan risks re-checked (2026-12-14):**

1. §8 risk 1 — headless chain deadlock: closed by P1-4 (submit guard + recorded fallback).
2. §8 risk 2 — escalation: closed for PRs by P2-2 + the `ade8b86` exclusion; the generic L1 cron still runs for cars/rooms/supplies by design (ND-7 clarification).
3. §13 S-14.2 — cancel APPROVED PR: closed by P1-6 (Admin + reason + commitment check).
4. ~~`update()` deletes and recreates PR lines — line identity lost, no changed-fields list (test 7 Partial).~~ Closed by `27e0d37`: lines keep their ids on edit, only changed fields are written, and `changedFields` is recorded in the update audit.

**Conclusion:** Plan §11 + §13.5 + §13.9 is implemented on Testing; §13.7 now reads 28 Pass / 0 Partial / 0 Absent. The one remaining named item is the business-approved Production deploy, which no task has reached. ND-8 stage names are built (`770f4cd`, derived from the gate fields, shown in API + UI); test 7 line identity + changed-fields list are built (`27e0d37`); the test 10 category-confirmation gate is built (`0b23a33`); the D19 currency setting is built (`a0a84e0`). This review changed no code.

### 13.10 (superseded) Plan vs code review (2026-12-13, read-only)

Re-checked against code at HEAD `5aa4daa`. Testing `:8030` and Production
`:80` both still report build `266739b`. Only this report file is untracked.
**No code has changed since the audit.** Every finding in §7 and §13.3 was
re-verified by grep. Result: plan is accurate, no corrections needed.

| Check | Plan says | Code now | Match |
|---|---|---|---|
| P1-1 Purpose/Unit/requiredDate optional | `@IsOptional()` in DTO | `procurement.controller.ts:15,24,25,93` — still optional | Yes |
| P1-6 / Req 14 RETURN comment | `returnToRequester` comment optional; `reject` requires comment (line 997) | `workflow.service.ts:1033` signature `comment: string \| undefined`; no mandatory check in return | Yes |
| P1-6 Cancel reason | `cancel()` takes no reason | `workflow.service.ts:1071` `cancel(id, actor)` — no reason param | Yes |
| P2-2 Escalation L1 only | `currentLevel: 1`, env hours | `:1323` `currentLevel: 1`; `:1319` `ESCALATION_AFTER_HOURS \|\| 72` | Yes |
| ND-3 SYSTEM_ADMIN bypass kept | Decision: keep | 14 `SYSTEM_ADMIN` hits in `workflow.service.ts` — bypass code present | Yes |
| P2-4 Category fields | No category on PR line | Schema grep: no `category` on `PurchaseRequestItem` | Yes |
| P3-3 Asset fields | No supplier/usefulLife/depreciation on Asset | Schema grep count 0 for those terms | Yes |
| ND-4/ND-6 Currency/Warehouse | No currency column, no warehouse table | Schema grep count 0 | Yes |
| P2-1 Snapshots | `ApprovalAction` has no role snapshot | Model fields: id, requestId, level, approverId, action, comment, previousStatus, newStatus, createdAt only | Yes |
| ND-5 Email | No email code | No `nodemailer`/`sendMail`/`bull` in `package.json` or `notifications/` | Yes |
| Implementation record §13.9 | All tasks `NOT STARTED` | HEAD unchanged since audit; no PR task commits | Yes |

**Plan risks re-confirmed (unchanged):**

1. §8 risk 1 — headless department chain can deadlock a PR at submit.
2. §8 risk 2 — escalation fires at Level 1 only; P2-2 redesign must
   not break the generic cron for cars/rooms/supplies.
3. §13 S-14.2 — requester can still cancel an APPROVED PR with no
   commitment check. Fix in P1-6 before purchasing goes live.
4. `update()` still deletes and recreates PR lines (`:484` `deleteMany`).
   Revision snapshot (D15) is not built yet.

**Conclusion:** Plan §11 + §13.5 + §13.9 remains valid against current code.
No task in the record table can move to `IN PROGRESS` until the business
gives the go-ahead. This review changed no code.
