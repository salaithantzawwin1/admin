-- §11 acceptance: the comparison decision may reference one real paper
-- (supportingAttachmentId). The file must belong to the recommended
-- quotation or to the RFQ — enforced in ProcurementService.createComparison.
-- Free-text supportingDocument stays as an optional note.
ALTER TABLE "quotation_comparisons" ADD COLUMN "supportingAttachmentId" UUID;

ALTER TABLE "quotation_comparisons" ADD CONSTRAINT "quotation_comparisons_supportingAttachmentId_fkey"
  FOREIGN KEY ("supportingAttachmentId") REFERENCES "attachments"("id") ON DELETE SET NULL ON UPDATE CASCADE;

CREATE INDEX "quotation_comparisons_supportingAttachmentId_idx" ON "quotation_comparisons"("supportingAttachmentId");
