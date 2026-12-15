-- AlterTable
ALTER TABLE "SundaySchoolRegistration" ADD COLUMN "idempotencyKey" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "SundaySchoolRegistration_idempotencyKey_key" ON "SundaySchoolRegistration"("idempotencyKey");
