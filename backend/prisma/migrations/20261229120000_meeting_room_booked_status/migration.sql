-- Meeting room status: BOOKED (assigned, meeting has not started yet)
-- before IN_USE (meeting start reached). Additive enum value only.
ALTER TYPE "MeetingRoomStatus" ADD VALUE IF NOT EXISTS 'BOOKED';
