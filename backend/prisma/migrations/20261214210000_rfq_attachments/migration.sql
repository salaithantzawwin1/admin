-- P3-2 (Req 9, design D7): RFQ / quotation attachments. The shared
-- attachments table gains two nullable owners — the RFQ record itself and
-- one vendor quotation — so a vendor's paper can be filed under its quote
-- and the RFQ's own papers under the RFQ. Exactly-one-owner is enforced in
-- AttachmentsService.upload(); existing rows keep their owner untouched.
ALTER TABLE "attachments"
  ADD COLUMN "rfqId" UUID REFERENCES "quotation_requests"("id") ON DELETE CASCADE,
  ADD COLUMN "quotationId" UUID REFERENCES "quotations"("id") ON DELETE CASCADE;

CREATE INDEX "attachments_rfqId_idx" ON "attachments"("rfqId");
CREATE INDEX "attachments_quotationId_idx" ON "attachments"("quotationId");
