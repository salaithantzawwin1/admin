-- AlterTable
ALTER TABLE "car_expenses" ADD COLUMN     "pettyCashId" UUID;

-- CreateIndex
CREATE INDEX "car_expenses_pettyCashId_idx" ON "car_expenses"("pettyCashId");

-- AddForeignKey
ALTER TABLE "car_expenses" ADD CONSTRAINT "car_expenses_pettyCashId_fkey" FOREIGN KEY ("pettyCashId") REFERENCES "petty_cash_transactions"("id") ON DELETE SET NULL ON UPDATE CASCADE;

