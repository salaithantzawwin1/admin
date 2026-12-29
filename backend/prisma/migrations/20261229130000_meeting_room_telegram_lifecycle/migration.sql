-- Meeting room Telegram lifecycle:
--  • endReminderFor: endTime for which the 15-minute reminder was already sent
--  • rsvp / rsvpAt: invited participant's Join / Busy response from Telegram
ALTER TABLE "meeting_room_requests" ADD COLUMN IF NOT EXISTS "endReminderFor" TIMESTAMP(3);
ALTER TABLE "meeting_participants" ADD COLUMN IF NOT EXISTS "rsvp" TEXT;
ALTER TABLE "meeting_participants" ADD COLUMN IF NOT EXISTS "rsvpAt" TIMESTAMP(3);
