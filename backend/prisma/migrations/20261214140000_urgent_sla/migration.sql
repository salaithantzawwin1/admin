-- P2-2: Urgent-only calendar-hour SLA. One notice per level entry.
ALTER TABLE "request_documents"
  ADD COLUMN "slaEscalatedLevel" INTEGER;
