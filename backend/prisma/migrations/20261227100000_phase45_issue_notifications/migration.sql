-- Phase 5: notification types for issue reported, replacement assigned, incomplete close.
ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'CAR_ISSUE_REPORTED';
ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'CAR_REPLACEMENT_ASSIGNED';
ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'CAR_REQUEST_INCOMPLETE';
