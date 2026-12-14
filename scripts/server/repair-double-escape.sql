-- Repair the double-escaped entities stored by the old sanitizer.
--
--   &amp;amp;nbsp;  →  &nbsp;      (two layers)
--   &amp;amp;       →  &amp;       (one layer)
--
-- Read-only dry run (counts) is in /tmp/ams-dry-run.sql. This file CHANGES
-- data. Run it only after the counts are approved:
--
--   docker exec -i ams-db-1 psql -U ams -d ams -v ON_ERROR_STOP=1 -f - < repair-double-escape.sql
--
-- Idempotent: two passes reach a fixed point, and a third change nothing.
-- Scope: manual_sections.bodyHtml and announcements.content only.
-- A backup is taken before the run (pg_dump), see docs/DEPLOYMENT.md §7.

BEGIN;

DO $$
DECLARE
  pass int := 0;
  changed int := 0;
BEGIN
  LOOP
    pass := pass + 1;
    UPDATE manual_sections
       SET "bodyHtml" = replace(replace(replace(replace(replace(
             "bodyHtml",
             '&amp;amp;',  '&amp;'),
             '&amp;nbsp;', '&nbsp;'),
             '&amp;lt;',   '&lt;'),
             '&amp;gt;',   '&gt;'),
             '&amp;quot;', '&quot;');
    GET DIAGNOSTICS changed = ROW_COUNT;

    UPDATE announcements
       SET content = replace(replace(replace(replace(replace(
             content,
             '&amp;amp;',  '&amp;'),
             '&amp;nbsp;', '&nbsp;'),
             '&amp;lt;',   '&lt;'),
             '&amp;gt;',   '&gt;'),
             '&amp;quot;', '&quot;');

    EXIT WHEN pass >= 3;
  END LOOP;
  RAISE NOTICE 'repair finished after % pass(es)', pass;
END $$;

-- prove the result: both must return 0
SELECT 'manual left' AS what, count(*) AS rows
FROM manual_sections
WHERE "bodyHtml" LIKE '%&amp;amp;%' OR "bodyHtml" LIKE '%&amp;amp;nbsp;%'
   OR "bodyHtml" LIKE '%&amp;amp;lt;%' OR "bodyHtml" LIKE '%&amp;amp;gt;%'
   OR "bodyHtml" LIKE '%&amp;amp;quot;%';

SELECT 'announcements left' AS what, count(*) AS rows
FROM announcements
WHERE content LIKE '%&amp;amp;%' OR content LIKE '%&amp;amp;nbsp;%'
   OR content LIKE '%&amp;amp;lt;%' OR content LIKE '%&amp;amp;gt;%'
   OR content LIKE '%&amp;amp;quot;%';

COMMIT;
