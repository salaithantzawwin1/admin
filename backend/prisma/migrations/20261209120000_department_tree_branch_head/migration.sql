-- Department tree (Finance → ChanYin, Mining) and a branch head/manager.
--
-- Both columns are optional: an existing flat department list keeps working,
-- and the head resolution falls back to the parent department and then the
-- branch head. References use ON DELETE SET NULL so removing an employee
-- never removes a department or branch — the link is simply cleared.
ALTER TABLE "branches" ADD COLUMN "headEmployeeId" UUID;
ALTER TABLE "departments" ADD COLUMN "parentId" UUID;

ALTER TABLE "branches" ADD CONSTRAINT "branches_headEmployeeId_fkey"
  FOREIGN KEY ("headEmployeeId") REFERENCES "employees"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "departments" ADD CONSTRAINT "departments_parentId_fkey"
  FOREIGN KEY ("parentId") REFERENCES "departments"("id") ON DELETE SET NULL ON UPDATE CASCADE;
