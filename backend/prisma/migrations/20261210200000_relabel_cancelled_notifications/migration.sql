-- The relabel bundled "cancelled by Administration" in with the admin edits.
-- Those are cancellations, not edits: they belong to CANCELLED (ban glyph).
-- Idempotent: after the first run no CAR_ADMIN_EDITED cancelled rows remain.

UPDATE "notifications" SET "type"='CANCELLED'
 WHERE "type"='CAR_ADMIN_EDITED'
   AND "title" LIKE '%cancelled by Administration';
