-- AlterTable
ALTER TABLE "Parcel" ADD COLUMN "proxySupportMessageId" INTEGER;
ALTER TABLE "Parcel" ADD COLUMN "proxyReminderSentAt" TIMESTAMP(3);
ALTER TABLE "Parcel" ADD COLUMN "proxyUrgentSentAt" TIMESTAMP(3);
ALTER TABLE "Parcel" ADD COLUMN "proxyStaffNudgedAt" TIMESTAMP(3);
ALTER TABLE "Parcel" ADD COLUMN "proxyConfirmedAt" TIMESTAMP(3);
