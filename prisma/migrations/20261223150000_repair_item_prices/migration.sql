ALTER TABLE "CaseRepairItem"
  ADD COLUMN "price_cents" INTEGER NOT NULL DEFAULT 0 CHECK ("price_cents" >= 0);

ALTER TABLE "InvoiceRecord"
  ADD COLUMN "repair_revenue_cents" INTEGER NOT NULL DEFAULT 0;
