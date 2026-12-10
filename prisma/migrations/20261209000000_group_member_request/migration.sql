-- #3312: group leaders request member adds; staff approve. Additive new table.
CREATE TABLE "GroupMemberRequest" (
    "id" SERIAL NOT NULL,
    "groupId" INTEGER NOT NULL,
    "personId" INTEGER NOT NULL,
    "requestedById" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "GroupMemberRequest_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "GroupMemberRequest_groupId_personId_key" ON "GroupMemberRequest"("groupId", "personId");
CREATE INDEX "GroupMemberRequest_personId_idx" ON "GroupMemberRequest"("personId");
CREATE INDEX "GroupMemberRequest_requestedById_idx" ON "GroupMemberRequest"("requestedById");
ALTER TABLE "GroupMemberRequest" ADD CONSTRAINT "GroupMemberRequest_groupId_fkey" FOREIGN KEY ("groupId") REFERENCES "Group"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "GroupMemberRequest" ADD CONSTRAINT "GroupMemberRequest_personId_fkey" FOREIGN KEY ("personId") REFERENCES "Person"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "GroupMemberRequest" ADD CONSTRAINT "GroupMemberRequest_requestedById_fkey" FOREIGN KEY ("requestedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
