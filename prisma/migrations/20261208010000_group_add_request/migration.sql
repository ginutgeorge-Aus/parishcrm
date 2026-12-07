-- CreateEnum
CREATE TYPE "GroupAddRequestStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED');

-- CreateTable
CREATE TABLE "GroupAddRequest" (
    "id" SERIAL NOT NULL,
    "groupId" INTEGER NOT NULL,
    "personId" INTEGER NOT NULL,
    "requestedById" INTEGER NOT NULL,
    "status" "GroupAddRequestStatus" NOT NULL DEFAULT 'PENDING',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "decidedAt" TIMESTAMP(3),
    "decidedById" INTEGER,

    CONSTRAINT "GroupAddRequest_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "GroupAddRequest_status_createdAt_idx" ON "GroupAddRequest"("status", "createdAt");

-- CreateIndex
CREATE INDEX "GroupAddRequest_requestedById_groupId_idx" ON "GroupAddRequest"("requestedById", "groupId");

-- CreateIndex
CREATE INDEX "GroupAddRequest_groupId_idx" ON "GroupAddRequest"("groupId");

-- CreateIndex
CREATE INDEX "GroupAddRequest_personId_idx" ON "GroupAddRequest"("personId");

-- CreateIndex
CREATE INDEX "GroupAddRequest_decidedById_idx" ON "GroupAddRequest"("decidedById");

-- AddForeignKey
ALTER TABLE "GroupAddRequest" ADD CONSTRAINT "GroupAddRequest_groupId_fkey" FOREIGN KEY ("groupId") REFERENCES "Group"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GroupAddRequest" ADD CONSTRAINT "GroupAddRequest_personId_fkey" FOREIGN KEY ("personId") REFERENCES "Person"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GroupAddRequest" ADD CONSTRAINT "GroupAddRequest_requestedById_fkey" FOREIGN KEY ("requestedById") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GroupAddRequest" ADD CONSTRAINT "GroupAddRequest_decidedById_fkey" FOREIGN KEY ("decidedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;


-- At most one PENDING request per (group, person). Partial index: Prisma cannot express it.
CREATE UNIQUE INDEX "GroupAddRequest_pending_key" ON "GroupAddRequest"("groupId", "personId") WHERE "status" = 'PENDING';
