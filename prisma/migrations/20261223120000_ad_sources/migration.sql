-- CreateEnum
CREATE TYPE "HrDialogStarter" AS ENUM ('IN', 'OUT');

-- CreateTable
CREATE TABLE "AdTouchOutbox" (
    "id" SERIAL NOT NULL,
    "key" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "badCards" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "sentAt" TIMESTAMP(3),
    "stoppedAt" TIMESTAMP(3),
    "lastError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AdTouchOutbox_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "HrDialog" (
    "telegramId" BIGINT NOT NULL,
    "startedAt" TIMESTAMP(3) NOT NULL,
    "startedBy" "HrDialogStarter" NOT NULL,
    "incomingCount" INTEGER NOT NULL DEFAULT 0,
    "lastAt" TIMESTAMP(3) NOT NULL,
    "resolvedAt" TIMESTAMP(3),
    "enquiryPublicId" TEXT,
    "cardMessageId" INTEGER,
    "cardReservedAt" TIMESTAMP(3),
    "cardAttempts" INTEGER NOT NULL DEFAULT 0,
    "cardTouchKey" TEXT,

    CONSTRAINT "HrDialog_pkey" PRIMARY KEY ("telegramId")
);

-- CreateIndex
CREATE UNIQUE INDEX "AdTouchOutbox_key_key" ON "AdTouchOutbox"("key");

-- CreateIndex
CREATE INDEX "AdTouchOutbox_sentAt_stoppedAt_nextAttemptAt_idx" ON "AdTouchOutbox"("sentAt", "stoppedAt", "nextAttemptAt");
