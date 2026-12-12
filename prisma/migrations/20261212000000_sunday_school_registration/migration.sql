-- CreateEnum
CREATE TYPE "SundaySchoolRegistrationStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED');

-- CreateTable
CREATE TABLE "SundaySchoolRegistration" (
    "id" SERIAL NOT NULL,
    "status" "SundaySchoolRegistrationStatus" NOT NULL DEFAULT 'PENDING',
    "payload" JSONB NOT NULL,
    "parentName" TEXT NOT NULL,
    "childCount" INTEGER NOT NULL,
    "email" TEXT NOT NULL,
    "emailHash" TEXT,
    "mobile" TEXT,
    "mobileHash" TEXT,
    "linkedFamilyId" INTEGER,
    "reviewedById" INTEGER,
    "reviewedAt" TIMESTAMP(3),
    "reviewNote" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "anonymizedAt" TIMESTAMP(3),

    CONSTRAINT "SundaySchoolRegistration_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "SundaySchoolRegistration_status_idx" ON "SundaySchoolRegistration"("status");

-- CreateIndex
CREATE INDEX "SundaySchoolRegistration_emailHash_idx" ON "SundaySchoolRegistration"("emailHash");

-- CreateIndex
CREATE INDEX "SundaySchoolRegistration_mobileHash_idx" ON "SundaySchoolRegistration"("mobileHash");

-- CreateIndex
CREATE INDEX "SundaySchoolRegistration_linkedFamilyId_idx" ON "SundaySchoolRegistration"("linkedFamilyId");

-- AddForeignKey
ALTER TABLE "SundaySchoolRegistration" ADD CONSTRAINT "SundaySchoolRegistration_linkedFamilyId_fkey" FOREIGN KEY ("linkedFamilyId") REFERENCES "Family"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SundaySchoolRegistration" ADD CONSTRAINT "SundaySchoolRegistration_reviewedById_fkey" FOREIGN KEY ("reviewedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

