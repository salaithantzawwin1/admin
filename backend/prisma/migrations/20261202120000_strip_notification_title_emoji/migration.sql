-- Notification headings used to carry a leading emoji (🛣️ / ⏰ / ⌛ / 📢).
-- The backend no longer writes them, so strip the prefix from rows already stored.
UPDATE "notifications"
SET "title" = regexp_replace("title", '^(🛣️|🛣|⏰|⌛|📢)[[:space:]]*', '')
WHERE "title" ~ '^(🛣️|🛣|⏰|⌛|📢)';
