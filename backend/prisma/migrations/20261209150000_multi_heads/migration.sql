-- Up to three heads per department and per branch, in priority order.
--
-- The existing single head stays in departments.headEmployeeId /
-- branches.headEmployeeId as the primary head, so old data keeps working.
-- These tables hold the backups (priority 2, 3, …).
CREATE TABLE "department_heads" (
    "id" UUID NOT NULL,
    "departmentId" UUID NOT NULL,
    "employeeId" UUID NOT NULL,
    "priority" INTEGER NOT NULL DEFAULT 2,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "department_heads_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "branch_heads" (
    "id" UUID NOT NULL,
    "branchId" UUID NOT NULL,
    "employeeId" UUID NOT NULL,
    "priority" INTEGER NOT NULL DEFAULT 2,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "branch_heads_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "department_heads_departmentId_employeeId_key" ON "department_heads"("departmentId", "employeeId");
CREATE INDEX "department_heads_departmentId_priority_idx" ON "department_heads"("departmentId", "priority");
CREATE UNIQUE INDEX "branch_heads_branchId_employeeId_key" ON "branch_heads"("branchId", "employeeId");
CREATE INDEX "branch_heads_branchId_priority_idx" ON "branch_heads"("branchId", "priority");

ALTER TABLE "department_heads" ADD CONSTRAINT "department_heads_departmentId_fkey"
  FOREIGN KEY ("departmentId") REFERENCES "departments"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "department_heads" ADD CONSTRAINT "department_heads_employeeId_fkey"
  FOREIGN KEY ("employeeId") REFERENCES "employees"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "branch_heads" ADD CONSTRAINT "branch_heads_branchId_fkey"
  FOREIGN KEY ("branchId") REFERENCES "branches"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "branch_heads" ADD CONSTRAINT "branch_heads_employeeId_fkey"
  FOREIGN KEY ("employeeId") REFERENCES "employees"("id") ON DELETE CASCADE ON UPDATE CASCADE;
