-- F/G + Step 2 (ANN code at publish)
--
-- code becomes nullable: a draft or scheduled notice has no ANN number yet.
-- The number is claimed only when the notice is published (atomic updateMany
-- in AnnouncementsService.publish / lifecycleCron), so NULL means "not
-- published yet" and every published row keeps its unique code. Existing
-- codes are NOT changed -- no renumbering after the fact.
--
-- searchText (Step G) is the plain-text mirror of the body used by the admin
-- search. It starts empty here and is filled by the backfill below, then kept
-- in sync by create()/update(). The backfill must agree with htmlToText() in
-- sanitize-html.ts: sanitize first (with the default switches -- images on,
-- fonts/colors off, no attachment allow-list), drop figcaptions with their
-- picture, <br> and block closers become newlines, list items get a bullet,
-- tags are stripped, the known entities decode (&nbsp; -> space last before
-- &amp;), 3+ newlines collapse to 2, and the result is trimmed.
ALTER TABLE "announcements" ALTER COLUMN "code" DROP NOT NULL;

ALTER TABLE "announcements"
  ADD COLUMN "searchText" TEXT NOT NULL DEFAULT '';

CREATE INDEX "announcements_searchText_idx" ON "announcements"("searchText");

WITH cleaned AS (
  SELECT
    id,
    regexp_replace(
      regexp_replace(
        regexp_replace(
          regexp_replace(
            regexp_replace(
              regexp_replace(
                regexp_replace(
                  regexp_replace(
                    regexp_replace(
                      regexp_replace(content,
                        '<figcaption[^>]*>.*?</figcaption>', '', 'gi'),
                      '<br\s*/?>', E'\n', 'gi'),
                    '</(p|div|h2|h3|li|figure|figcaption)>', E'\n', 'gi'),
                  '<li[^>]*>', '• ', 'gi'),
                '<[^>]+>', '', 'g'),
              '&lt;', '<', 'g'),
            '&gt;', '>', 'g'),
          '&quot;', '"', 'g'),
        '&#39;', '''', 'g'),
      '&nbsp;', ' ', 'g') AS decoded_amp
  FROM announcements
), cleaned2 AS (
  SELECT id, replace(decoded_amp, '&amp;', '&') AS decoded FROM cleaned
)
UPDATE announcements a
SET "searchText" = btrim(regexp_replace(c.decoded, E'\n{3,}', E'\n\n', 'g'))
FROM cleaned2 c
WHERE a.id = c.id;
