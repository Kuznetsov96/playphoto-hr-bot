-- AlterTable
ALTER TABLE "SupportMessageLink" ADD COLUMN     "mediaFileId" TEXT,
ADD COLUMN     "mediaKind" TEXT,
ADD COLUMN     "text" TEXT;

-- CreateTable
CREATE TABLE "SupportAiDraft" (
    "id" TEXT NOT NULL,
    "threadId" TEXT NOT NULL,
    "mode" TEXT NOT NULL,
    "triggerTopicMessageIds" INTEGER[],
    "category" TEXT,
    "urgency" TEXT,
    "sensitive" BOOLEAN NOT NULL DEFAULT false,
    "confidence" TEXT,
    "needsHuman" BOOLEAN NOT NULL DEFAULT true,
    "reply" TEXT,
    "hint" TEXT,
    "topicMessageId" INTEGER,
    "outcome" TEXT NOT NULL,
    "humanReplyText" TEXT,
    "model" TEXT NOT NULL,
    "inputTokens" INTEGER,
    "outputTokens" INTEGER,
    "cacheReadTokens" INTEGER,
    "latencyMs" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "resolvedAt" TIMESTAMP(3),

    CONSTRAINT "SupportAiDraft_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "SupportAiDraft_threadId_createdAt_idx" ON "SupportAiDraft"("threadId", "createdAt");

-- CreateIndex
CREATE INDEX "SupportAiDraft_outcome_createdAt_idx" ON "SupportAiDraft"("outcome", "createdAt");

