-- CreateEnum
CREATE TYPE "SundaySchoolPaymentMethod" AS ENUM ('CARD', 'BANK_TRANSFER');

-- CreateEnum
CREATE TYPE "SundaySchoolPaymentStatus" AS ENUM ('UNPAID', 'PAID');

-- AlterTable
ALTER TABLE "SundaySchoolRegistration" ADD COLUMN "paymentMethod" "SundaySchoolPaymentMethod",
ADD COLUMN "paymentStatus" "SundaySchoolPaymentStatus" NOT NULL DEFAULT 'UNPAID',
ADD COLUMN "feeCents" INTEGER,
ADD COLUMN "stripeSessionId" TEXT,
ADD COLUMN "paymentRef" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "SundaySchoolRegistration_stripeSessionId_key" ON "SundaySchoolRegistration"("stripeSessionId");

-- CreateIndex
CREATE UNIQUE INDEX "SundaySchoolRegistration_paymentRef_key" ON "SundaySchoolRegistration"("paymentRef");
