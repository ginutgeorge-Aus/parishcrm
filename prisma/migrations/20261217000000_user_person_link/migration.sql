-- AUD-5-37: optional link from a login to its Person record (informational; blocks nothing).
-- AlterTable
ALTER TABLE "User" ADD COLUMN "personId" INTEGER;

-- CreateIndex
CREATE INDEX "User_personId_idx" ON "User"("personId");

-- AddForeignKey
ALTER TABLE "User" ADD CONSTRAINT "User_personId_fkey" FOREIGN KEY ("personId") REFERENCES "Person"("id") ON DELETE SET NULL ON UPDATE CASCADE;
