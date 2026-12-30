import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { PrismaClient } from "@prisma/client";
import {
  changeCompletedConsumption, changeReservation, checkNewSkus,
  consumeReservation, DuplicateSkuError, reserveInventory,
} from "../src/lib/inventory";

test("different accounts reserve, release, consume and return the same physical stock", {
  skip: process.env.SHARED_INVENTORY_DB_TEST !== "1",
}, async () => {
  const db = new PrismaClient();
  const rollback = new Error("ROLLBACK_SHARED_INVENTORY_TEST");
  try {
    await assert.rejects(db.$transaction(async (tx) => {
      const owner = randomUUID();
      const item = await tx.inventoryItem.create({ data: {
        clerk_user_id: owner, sku: `Part ${randomUUID()}`, name: "Shared part",
        on_hand_qty: 3, avg_cost_cents: 1200,
      } });
      await assert.rejects(checkNewSkus(tx, [item.sku.toUpperCase().replace(" ", "  ")]), DuplicateSkuError);
      const a = { itemId: item.id, userId: owner, casePartId: randomUUID() };
      const b = { itemId: item.id, userId: randomUUID(), casePartId: randomUUID() };
      const stock = () => tx.inventoryItem.findUniqueOrThrow({
        where: { id: item.id }, select: { on_hand_qty: true, reserved_qty: true },
      });
      await reserveInventory(tx, { ...a, qty: 1 });
      await reserveInventory(tx, { ...b, qty: 2 });
      assert.deepEqual(await stock(), { on_hand_qty: 3, reserved_qty: 3 });
      await assert.rejects(changeReservation(tx, { ...a, delta: 1 }), /INSUFFICIENT_INVENTORY/);
      await changeReservation(tx, { ...a, delta: -1 });
      assert.equal(await consumeReservation(tx, { ...b, qty: 2 }), 1200);
      assert.deepEqual(await stock(), { on_hand_qty: 1, reserved_qty: 0 });
      await changeCompletedConsumption(tx, { ...b, delta: 1 });
      assert.deepEqual(await stock(), { on_hand_qty: 0, reserved_qty: 0 });
      await tx.inventoryItem.update({ where: { id: item.id }, data: { is_active: false } });
      await assert.rejects(reserveInventory(tx, { ...b, qty: 1 }), /INVENTORY_ITEM_NOT_FOUND/);
      await changeCompletedConsumption(tx, { ...b, delta: -3, unitCostCents: 1200 });
      assert.deepEqual(await stock(), { on_hand_qty: 3, reserved_qty: 0 });
      assert.equal(await tx.stockMovement.count({ where: { inventory_item_id: item.id, clerk_user_id: b.userId } }), 4);
      throw rollback;
    }), (error) => error === rollback);
  } finally {
    await db.$disconnect();
  }
});
