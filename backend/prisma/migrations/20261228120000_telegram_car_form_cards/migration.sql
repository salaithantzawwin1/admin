-- CreateTable
CREATE TABLE "telegram_car_form_cards" (
    "id" UUID NOT NULL,
    "chatId" TEXT NOT NULL,
    "messageId" INTEGER NOT NULL,
    "flowType" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'OPEN',
    "expiresAt" TIMESTAMP(3),
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "lastError" TEXT,
    "cleanedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "telegram_car_form_cards_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "telegram_car_form_cards_chatId_messageId_key" ON "telegram_car_form_cards"("chatId", "messageId");

-- CreateIndex
CREATE INDEX "telegram_car_form_cards_status_expiresAt_idx" ON "telegram_car_form_cards"("status", "expiresAt");
