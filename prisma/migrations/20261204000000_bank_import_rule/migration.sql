-- CreateTable
CREATE TABLE "BankImportRule" (
    "id" SERIAL NOT NULL,
    "keyHash" TEXT NOT NULL,
    "type" "TransactionType" NOT NULL,
    "accountId" INTEGER NOT NULL,
    "familyId" INTEGER,
    "personId" INTEGER,
    "hits" INTEGER NOT NULL DEFAULT 1,
    "lastUsedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BankImportRule_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "BankImportRule_keyHash_key" ON "BankImportRule"("keyHash");
