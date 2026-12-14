-- Plan top-ups (app database, DATABASE_URL): extra sessions, clients and AI
-- reports a therapist can buy when they reach their plan's limit.
--
-- Apply with:  npx prisma db execute --schema prisma/app/schema.prisma --file scripts/maintenance/app-db-top-ups.sql
--
-- Run it BEFORE deploying the top-up code: every limit check reads "TopUp",
-- so creating sessions and clients fails until the table exists.
-- Do NOT use `prisma db push` on the app database (see app-db-plan-approval.sql).
-- These statements only add: two enums, two tables, nullable Payment columns,
-- indexes and a foreign key. Safe to run once; re-running fails on the
-- existing objects.

-- CreateEnum
CREATE TYPE "TopUpKind" AS ENUM ('SESSIONS', 'CLIENTS', 'AI_REPORTS');

-- CreateEnum
CREATE TYPE "TopUpStatus" AS ENUM ('PENDING', 'AWAITING_PAYMENT', 'ACTIVE', 'REJECTED', 'CANCELLED');

-- AlterTable
ALTER TABLE "Payment" ADD COLUMN     "topUpAmount" INTEGER,
ADD COLUMN     "topUpId" TEXT,
ADD COLUMN     "topUpKind" "TopUpKind",
ADD COLUMN     "topUpPackId" TEXT,
ADD COLUMN     "topUpRequestId" TEXT;

-- CreateTable
CREATE TABLE "TopUpPack" (
    "id" TEXT NOT NULL,
    "kind" "TopUpKind" NOT NULL,
    "amount" INTEGER NOT NULL,
    "price" INTEGER NOT NULL,
    "name" TEXT,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "TopUpPack_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "TopUp" (
    "id" TEXT NOT NULL,
    "therapistId" TEXT NOT NULL,
    "packId" TEXT,
    "kind" "TopUpKind" NOT NULL,
    "amount" INTEGER NOT NULL,
    "price" INTEGER NOT NULL,
    "status" "TopUpStatus" NOT NULL DEFAULT 'PENDING',
    "note" TEXT,
    "activatedAt" TIMESTAMP(3),
    "expiresAt" TIMESTAMP(3),
    "reviewedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "TopUp_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "TopUpPack_kind_isActive_idx" ON "TopUpPack"("kind", "isActive");

-- CreateIndex
CREATE INDEX "TopUp_therapistId_status_expiresAt_idx" ON "TopUp"("therapistId", "status", "expiresAt");

-- CreateIndex
CREATE INDEX "TopUp_status_idx" ON "TopUp"("status");

-- CreateIndex
CREATE UNIQUE INDEX "Payment_topUpId_key" ON "Payment"("topUpId");

-- CreateIndex
CREATE INDEX "Payment_topUpRequestId_idx" ON "Payment"("topUpRequestId");

-- AddForeignKey
ALTER TABLE "TopUp" ADD CONSTRAINT "TopUp_therapistId_fkey" FOREIGN KEY ("therapistId") REFERENCES "ProfileTherapist"("id") ON DELETE CASCADE ON UPDATE CASCADE;

