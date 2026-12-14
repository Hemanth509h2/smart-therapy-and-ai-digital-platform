-- Sale offers: automatic discounts (no code) on plans, custom plans and
-- top-ups, managed at /admin/offers. Adds the Offer table and records which
-- offer priced a plan request, a payment or a top-up.
--
-- Run BEFORE deploying the backend that has offers: Prisma reads every column,
-- so plan requests, payments and top-ups fail until these columns exist.
-- Safe to run more than once.
--
--   npx prisma db execute --file scripts/maintenance/app-db-offers.sql --schema prisma/app/schema.prisma

CREATE TABLE IF NOT EXISTS "Offer" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "type" "CouponType" NOT NULL DEFAULT 'PERCENT',
    "discountValue" INTEGER NOT NULL,
    "appliesToPlans" BOOLEAN NOT NULL DEFAULT true,
    "planIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "appliesToCustomPlans" BOOLEAN NOT NULL DEFAULT false,
    "topUpKinds" "TopUpKind"[] DEFAULT ARRAY[]::"TopUpKind"[],
    "startsAt" TIMESTAMP(3),
    "endsAt" TIMESTAMP(3),
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdBy" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "Offer_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "Offer_isActive_idx" ON "Offer"("isActive");

ALTER TABLE "SubscriptionRequest" ADD COLUMN IF NOT EXISTS "offerId" TEXT;
ALTER TABLE "SubscriptionRequest" ADD COLUMN IF NOT EXISTS "offerName" TEXT;
ALTER TABLE "Payment" ADD COLUMN IF NOT EXISTS "offerId" TEXT;
ALTER TABLE "Payment" ADD COLUMN IF NOT EXISTS "offerName" TEXT;
ALTER TABLE "TopUp" ADD COLUMN IF NOT EXISTS "listPrice" INTEGER;
ALTER TABLE "TopUp" ADD COLUMN IF NOT EXISTS "offerId" TEXT;
ALTER TABLE "TopUp" ADD COLUMN IF NOT EXISTS "offerName" TEXT;
