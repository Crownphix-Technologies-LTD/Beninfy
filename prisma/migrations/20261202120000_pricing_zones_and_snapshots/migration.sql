-- Database-backed Lagos locality-to-zone management and authoritative booking pricing snapshots.
-- Additive only. Existing Booking rows are untouched (pricingSnapshot stays NULL) and are never
-- backfilled by this migration, so historical receipts keep their recorded totals.

CREATE TABLE "PricingZone" (
  "code" TEXT NOT NULL,
  "label" TEXT NOT NULL,
  "labelFr" TEXT,
  "sortOrder" INTEGER NOT NULL DEFAULT 0,
  "active" BOOLEAN NOT NULL DEFAULT true,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "PricingZone_pkey" PRIMARY KEY ("code")
);

CREATE INDEX "PricingZone_active_sortOrder_idx" ON "PricingZone"("active", "sortOrder");

CREATE TABLE "PricingLocality" (
  "id" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "normalized" TEXT NOT NULL,
  "zoneCode" TEXT NOT NULL,
  "active" BOOLEAN NOT NULL DEFAULT true,
  "notes" TEXT,
  "boundary" JSONB,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "PricingLocality_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "PricingLocality_normalized_key" ON "PricingLocality"("normalized");
CREATE INDEX "PricingLocality_zoneCode_active_idx" ON "PricingLocality"("zoneCode", "active");

CREATE TABLE "PricingLocalityAlias" (
  "id" TEXT NOT NULL,
  "localityId" TEXT NOT NULL,
  "alias" TEXT NOT NULL,
  "normalized" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "PricingLocalityAlias_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "PricingLocalityAlias_normalized_key" ON "PricingLocalityAlias"("normalized");
CREATE INDEX "PricingLocalityAlias_localityId_idx" ON "PricingLocalityAlias"("localityId");

ALTER TABLE "PricingLocality"
  ADD CONSTRAINT "PricingLocality_zoneCode_fkey"
  FOREIGN KEY ("zoneCode") REFERENCES "PricingZone"("code") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "PricingLocalityAlias"
  ADD CONSTRAINT "PricingLocalityAlias_localityId_fkey"
  FOREIGN KEY ("localityId") REFERENCES "PricingLocality"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "Booking" ADD COLUMN "pricingSnapshot" JSONB;
