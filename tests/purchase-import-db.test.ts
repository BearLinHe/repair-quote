import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { saveReviewedPurchase } from "../src/lib/purchase-import-save";
import type { ReviewedInvoice } from "../src/lib/purchase-import";

test("AI review shares the catalog but keeps documents private and never directly changes stock", { skip: process.env.PURCHASE_IMPORT_DB_TEST !== "1" }, async () => {
  const db = new PrismaClient();
  const owner = `test-ai-purchase-${randomUUID()}`;
  const rollback = new Error("ROLLBACK_AI_PURCHASE_TEST");
  const actor = { userId: owner, name: "Test reviewer", email: null };
  const newSku = `Sensor-${randomUUID()}`;
  const review: ReviewedInvoice = {
    supplier: "Test Supplier", invoice_number: "test-invoice", invoice_date: "2026-09-24", currency: "USD", subtotal: "30.00", tax: "3.00", shipping: "2.00", surcharge: "0.00", total: "35.00", notes: "", confirmed: true,
    lines: [
      { item_number: "DDE A1", description: "Sensor", description_zh: "传感器", qty: 2, unit_price: "10.00", line_amount: "20.00", kind: "PART", inventory_item_id: null, new_sku: newSku, unit: "个" },
      { item_number: "DDE A1-CORE", description: "Core", qty: 2, unit_price: "5.00", line_amount: "10.00", kind: "CORE", inventory_item_id: null, new_sku: "", unit: "个" },
    ],
  };
  try {
    await assert.rejects(db.$transaction(async (tx) => {
      const source = await tx.purchaseImport.create({ data: { clerk_user_id: owner, file_hash: "first-file", file_name: "test.jpg", image_data_url: "test-only", model: "test", created_by: owner, status: "READY", extracted: {} } });
      await assert.rejects(saveReviewedPurchase(tx, source.id, `${owner}-other`, actor, review), /不存在/);
      const sharedItem = await tx.inventoryItem.create({ data: { clerk_user_id: `${owner}-other`, sku: randomUUID(), name: "Existing catalog name", unit: "个" } });
      await assert.rejects(saveReviewedPurchase(tx, source.id, owner, actor, {
        ...review, lines: [{ ...review.lines[0], new_sku: sharedItem.sku.toUpperCase() }, review.lines[1]],
      }), /已存在/);
      const order = await saveReviewedPurchase(tx, source.id, owner, actor, review);
      assert.equal(order.status, "DRAFT");
      assert.equal(order.subtotal_cents, 2000);
      assert.equal(order.additional_cost_cents, 1500);
      assert.equal(order.total_cents, 3500);
      const items = await tx.inventoryItem.findMany({ where: { clerk_user_id: owner } });
      assert.equal(items.length, 1); // no CORE stock item
      assert.equal(items[0].sku, newSku);
      assert.equal(items[0].name, "Sensor / 传感器");
      assert.equal(items[0].on_hand_qty, 0);
      assert.equal(items[0].avg_cost_cents, 0);
      assert.equal(await tx.stockMovement.count({ where: { clerk_user_id: owner } }), 0);
      const lines = await tx.purchaseOrderLine.findMany({ where: { purchase_order_id: order.id } });
      assert.equal(lines.length, 1);
      assert.equal(lines[0].qty, 2);
      assert.equal(lines[0].unit_cost_cents, 1000); // ancillary costs not capitalized
      assert.equal(lines[0].name_snapshot, "Sensor / 传感器");
      assert.equal(await tx.supplierPartMapping.count({ where: { clerk_user_id: owner } }), 1);
      const saved = await tx.purchaseImport.findUniqueOrThrow({ where: { id: source.id } });
      assert.equal(saved.status, "SAVED");
      assert.deepEqual(saved.reviewed, review);
      assert.equal((await saveReviewedPurchase(tx, source.id, owner, actor, review)).id, order.id);
      assert.equal(await tx.purchaseOrder.count({ where: { clerk_user_id: owner } }), 1);
      const second = await tx.purchaseImport.create({ data: { clerk_user_id: owner, file_hash: "second-file", file_name: "test2.jpg", image_data_url: "test-only", model: "test", created_by: owner, status: "READY" } });
      await assert.rejects(saveReviewedPurchase(tx, second.id, owner, actor, { ...review, supplier: "test supplier", invoice_number: " TEST-INVOICE " }), /已经建单/);
      assert.equal(await tx.auditLog.count({ where: { actor_user_id: owner } }), 2);
      const reuse = { ...review, invoice_number: "second-invoice", lines: [{ ...review.lines[0], inventory_item_id: sharedItem.id }, review.lines[1]] };
      const reusedOrder = await saveReviewedPurchase(tx, second.id, owner, actor, reuse);
      assert.equal(reusedOrder.clerk_user_id, owner);
      assert.equal((await tx.inventoryItem.findUniqueOrThrow({ where: { id: sharedItem.id } })).name, "Existing catalog name");
      assert.equal((await tx.purchaseOrderLine.findFirstOrThrow({ where: { purchase_order_id: reusedOrder.id } })).inventory_item_id, sharedItem.id);
      assert.equal((await tx.purchaseOrderLine.findFirstOrThrow({ where: { purchase_order_id: reusedOrder.id } })).name_snapshot, "Sensor / 传感器");

      const untranslated = await tx.inventoryItem.create({ data: {
        clerk_user_id: owner, sku: "A3", name: "SENSOR", unit: "件", on_hand_qty: 7,
        reserved_qty: 2, avg_cost_cents: 1234, default_sale_price_cents: 1800, category: "Sensors",
      } });
      const third = await tx.purchaseImport.create({ data: { clerk_user_id: owner, file_hash: "third-file", file_name: "test3.jpg", image_data_url: "test-only", model: "test", created_by: owner, status: "READY" } });
      const repeatedLine = { ...review.lines[0], inventory_item_id: untranslated.id, qty: 1, line_amount: "10.00" };
      const appendReview = { ...review, invoice_number: "third-invoice", lines: [repeatedLine, repeatedLine, review.lines[1]] };
      const appendedOrder = await saveReviewedPurchase(tx, third.id, owner, actor, appendReview);
      const enriched = await tx.inventoryItem.findUniqueOrThrow({ where: { id: untranslated.id } });
      assert.equal(enriched.name, "SENSOR / 传感器");
      assert.deepEqual({ ...enriched, name: untranslated.name, updated_at: untranslated.updated_at }, untranslated);
      const audits = await tx.auditLog.findMany({ where: { actor_user_id: owner, entity_id: untranslated.id, action: "INVENTORY_UPDATED" } });
      assert.equal(audits.length, 1); // repeated lines do not append or audit twice
      assert.deepEqual(audits[0].details, {
        source: "AI_REVIEWED_TRANSLATION", purchase_import_id: third.id, sku: "A3", changed_fields: ["name"],
        before_name: "SENSOR", after_name: "SENSOR / 传感器",
      });
      assert.equal((await saveReviewedPurchase(tx, third.id, owner, actor, appendReview)).id, appendedOrder.id);
      assert.equal(await tx.auditLog.count({ where: { entity_id: untranslated.id, action: "INVENTORY_UPDATED" } }), 1);

      const fourth = await tx.purchaseImport.create({ data: { clerk_user_id: owner, file_hash: "fourth-file", file_name: "test4.jpg", image_data_url: "test-only", model: "test", created_by: owner, status: "READY" } });
      await saveReviewedPurchase(tx, fourth.id, owner, actor, {
        ...review, invoice_number: "fourth-invoice", lines: [{ ...review.lines[0], inventory_item_id: untranslated.id, description_zh: "另一个译名" }, review.lines[1]],
      });
      assert.equal((await tx.inventoryItem.findUniqueOrThrow({ where: { id: untranslated.id } })).name, "SENSOR / 传感器");
      assert.equal(await tx.auditLog.count({ where: { entity_id: untranslated.id, action: "INVENTORY_UPDATED" } }), 1);
      assert.equal(await tx.stockMovement.count({ where: { clerk_user_id: owner } }), 0);
      throw rollback;
    }, { timeout: 60000 }), (error) => error === rollback);
    assert.equal(await db.purchaseImport.count({ where: { clerk_user_id: owner } }), 0);
    assert.equal(await db.inventoryItem.count({ where: { clerk_user_id: { startsWith: owner } } }), 0);
  } finally { await db.$disconnect(); }
});
