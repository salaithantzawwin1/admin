-- Old Administration-edit rows were sent as RETURNED (undo arrow in the bell).
-- Relabel them CAR_ADMIN_EDITED (pencil). Real workflow returns keep RETURNED.
-- Idempotent: after the first run no matching rows remain.

UPDATE "notifications" SET "type"='CAR_ADMIN_EDITED'
 WHERE "type"='RETURNED'
   AND ("title" LIKE '%updated by Administration'
     OR "title" LIKE '%time changed by Administration'
     OR "title" LIKE '%cancelled by Administration');
