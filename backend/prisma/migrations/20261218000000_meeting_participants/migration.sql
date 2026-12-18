-- Meeting request participants (AMS employees invited to a meeting)
CREATE TABLE meeting_participants (
    id UUID NOT NULL DEFAULT gen_random_uuid(),
    "meetingRoomRequestId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT meeting_participants_pkey PRIMARY KEY (id)
);
CREATE UNIQUE INDEX "meeting_participants_meetingRoomRequestId_userId_key" ON meeting_participants("meetingRoomRequestId", "userId");
CREATE INDEX "meeting_participants_userId_idx" ON meeting_participants("userId");
ALTER TABLE meeting_participants ADD CONSTRAINT "meeting_participants_meetingRoomRequestId_fkey" FOREIGN KEY ("meetingRoomRequestId") REFERENCES meeting_room_requests(id) ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE meeting_participants ADD CONSTRAINT "meeting_participants_userId_fkey" FOREIGN KEY ("userId") REFERENCES users(id) ON DELETE CASCADE ON UPDATE CASCADE;
