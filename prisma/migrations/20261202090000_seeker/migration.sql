-- CreateEnum
CREATE TYPE "SeekerChatState" AS ENUM ('PENDING_JOIN', 'JOINED', 'AWAITING_APPROVAL', 'FAILED', 'PENDING_LEAVE', 'LEFT');

-- CreateEnum
CREATE TYPE "SeekerVerdict" AS ENUM ('SEEKER', 'UNCHECKED');

-- CreateEnum
CREATE TYPE "SeekerAuthorStatus" AS ENUM ('NEW', 'CANDIDATE', 'FORMER_STAFF');

-- CreateEnum
CREATE TYPE "SeekerHitStatus" AS ENUM ('NEW', 'CONTACTED', 'REJECTED');

-- CreateTable
CREATE TABLE "SeekerCity" (
    "city" TEXT NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "changedBy" BIGINT,
    "changedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SeekerCity_pkey" PRIMARY KEY ("city")
);

-- CreateTable
CREATE TABLE "SeekerChat" (
    "id" TEXT NOT NULL,
    "tgChatId" BIGINT,
    "username" TEXT,
    "title" TEXT,
    "inviteLink" TEXT NOT NULL,
    "city" TEXT NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "state" "SeekerChatState" NOT NULL DEFAULT 'PENDING_JOIN',
    "stateDetail" TEXT,
    "requestChatId" BIGINT,
    "requestMessageId" INTEGER,
    "addedBy" BIGINT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SeekerChat_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SeekerHit" (
    "id" TEXT NOT NULL,
    "chatId" TEXT NOT NULL,
    "tgMessageId" INTEGER NOT NULL,
    "authorTgId" BIGINT,
    "authorName" TEXT,
    "authorUsername" TEXT,
    "text" TEXT,
    "city" TEXT NOT NULL,
    "verdict" "SeekerVerdict" NOT NULL,
    "authorStatus" "SeekerAuthorStatus" NOT NULL,
    "formerStaffNote" TEXT,
    "status" "SeekerHitStatus" NOT NULL DEFAULT 'NEW',
    "handledBy" BIGINT,
    "handledByName" TEXT,
    "handledAt" TIMESTAMP(3),
    "groupMessageId" INTEGER,
    "repeatChatTitles" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "purgedAt" TIMESTAMP(3),

    CONSTRAINT "SeekerHit_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "SeekerChat_tgChatId_key" ON "SeekerChat"("tgChatId");

-- CreateIndex
CREATE INDEX "SeekerChat_state_idx" ON "SeekerChat"("state");

-- CreateIndex
CREATE INDEX "SeekerHit_authorTgId_createdAt_idx" ON "SeekerHit"("authorTgId", "createdAt");

-- CreateIndex
CREATE INDEX "SeekerHit_createdAt_idx" ON "SeekerHit"("createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "SeekerHit_chatId_tgMessageId_key" ON "SeekerHit"("chatId", "tgMessageId");

-- AddForeignKey
ALTER TABLE "SeekerHit" ADD CONSTRAINT "SeekerHit_chatId_fkey" FOREIGN KEY ("chatId") REFERENCES "SeekerChat"("id") ON DELETE CASCADE ON UPDATE CASCADE;

