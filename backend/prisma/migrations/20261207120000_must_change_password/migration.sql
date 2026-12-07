-- An administrator-issued password must be replaced by its owner at the next
-- sign-in. Existing accounts keep working: they were not handed out.
ALTER TABLE "users" ADD COLUMN "mustChangePassword" BOOLEAN NOT NULL DEFAULT false;
