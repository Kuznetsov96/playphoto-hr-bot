-- AlterTable
ALTER TABLE "SupportAiDraft" ADD COLUMN     "flags" TEXT[] DEFAULT ARRAY[]::TEXT[];
