-- Administration tag on the bell: an admin edit of a live trip is its own note
-- (`CAR_ADMIN_EDITED`, pencil in the bell), not a workflow RETURNED.
-- Additive only — existing rows and the RETURNED meaning are untouched.

ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'CAR_ADMIN_EDITED';
