-- P1-4: record the routing fallback used at submit (spec §7.6)
ALTER TABLE "request_documents" ADD COLUMN "fallbackReason" TEXT;
