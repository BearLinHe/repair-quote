import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { PrismaClient } from "@prisma/client";
import { syncCompletedInvoice } from "../src/lib/invoice-record";
import { recalcTotals } from "../src/lib/recalc";

test("repair prices persist separately from parts and labor on completion, repricing and deletion", {
  skip: process.env.REPAIR_PRICE_DB_TEST !== "1",
}, async () => {
  const db = new PrismaClient();
  const rollback = new Error("ROLLBACK_REPAIR_PRICE_TEST");
  try {
    await assert.rejects(db.$transaction(async (tx) => {
      const { id } = await tx.case.create({ data: {
        clerk_user_id: randomUUID(), invoice_number: randomUUID(), status: "IN_PROGRESS",
        apply_cleaning: false, apply_tax: false,
        parts: { create: { name: "Door", qty: 1, unit_price_cents: 10000, line_total_cents: 10000 } },
        labor: { create: { name: "Service", hours: 2, rate_cents: 5000, line_total_cents: 10000 } },
      } });
      const free = await tx.caseRepairItem.create({ data: { case_id: id, name: "检查" } });
      assert.equal(free.price_cents, 0);
      const charged = await tx.caseRepairItem.create({ data: {
        case_id: id, name: "装门", price_cents: 7950, sort_order: 1,
      } });
      await recalcTotals(id, tx);
      await tx.case.update({ where: { id }, data: { status: "COMPLETED" } });
      const sync = async () => {
        await syncCompletedInvoice(id, tx);
        return tx.invoiceRecord.findUniqueOrThrow({ where: { case_id: id } });
      };
      const invoice = await sync();
      assert.equal(invoice.parts_revenue_cents, 10000);
      assert.equal(invoice.labor_revenue_cents, 10000);
      assert.equal(invoice.repair_revenue_cents, 7950);
      assert.equal(invoice.grand_total_cents, 27950);
      await tx.caseRepairItem.update({ where: { id: charged.id }, data: { price_cents: 12125 } });
      await recalcTotals(id, tx);
      const updated = await sync();
      assert.equal(updated.id, invoice.id);
      assert.equal(updated.repair_revenue_cents, 12125);
      assert.equal(updated.grand_total_cents, 32125);
      const snapshot = updated.snapshot as { repair_items: { price_cents: number }[]; totals: { repair_subtotal_cents: number } };
      assert.deepEqual(snapshot.repair_items.map((item) => item.price_cents), [0, 12125]);
      assert.equal(snapshot.totals.repair_subtotal_cents, 12125);
      await tx.caseRepairItem.delete({ where: { id: charged.id } });
      await recalcTotals(id, tx);
      const afterDelete = await sync();
      assert.equal(afterDelete.repair_revenue_cents, 0);
      assert.equal(afterDelete.grand_total_cents, 20000);
      throw rollback;
    }), (err) => err === rollback);
  } finally {
    await db.$disconnect();
  }
});
