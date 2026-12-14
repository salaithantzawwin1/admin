-- P1-5: custodian handover on the asset timeline (D8)
ALTER TABLE "asset_movements" ADD COLUMN "fromCustodian" TEXT, ADD COLUMN "toCustodian" TEXT;
