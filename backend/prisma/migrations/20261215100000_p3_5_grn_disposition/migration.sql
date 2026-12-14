-- P3-5 (Req 12): per-GRN-line disposition + Do-Not-Add reason.
-- Additive only — one new enum, two new columns on goods_receipt_items.
-- Existing rows take the ASSET default, which matches how their accepted
-- units were handled at the time on plain lines; stock lines recorded
-- before this migration keep posting history untouched (the ledger rows
-- already exist). Date-range/receipt guards are unchanged.
CREATE TYPE "GrnItemDisposition" AS ENUM ('ASSET', 'INVENTORY', 'SERVICE', 'DO_NOT_ADD');

ALTER TABLE "goods_receipt_items"
  ADD COLUMN "disposition" "GrnItemDisposition" NOT NULL DEFAULT 'ASSET',
  ADD COLUMN "dispositionReason" TEXT;
