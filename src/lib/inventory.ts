import type { Prisma } from "@prisma/client";
import { importKey } from "./purchase-import";

export class DuplicateSkuError extends Error {}

// The legacy database key is (creator, sku). Serialize catalog additions across
// all accounts, including imports, without rewriting old stock or references.
export async function checkNewSkus(db: Prisma.TransactionClient, skus: string[]) {
  if (!skus.length) return;
  await db.$queryRaw`SELECT pg_advisory_xact_lock(hashtext('inventory:catalog'))::text`;
  const requested = new Set(skus.map(importKey));
  const catalog = await db.inventoryItem.findMany({ select: { sku: true } });
  const existing = catalog.find((item) => requested.has(importKey(item.sku)));
  if (existing) throw new DuplicateSkuError(`SKU ${existing.sku} 已存在，请选择已有零件`);
}

export function availableQuantity(onHand: number, reserved: number) {
  return onHand - reserved;
}

export function weightedAverageCost(
  currentQty: number,
  currentAverageCents: number,
  incomingQty: number,
  incomingUnitCostCents: number,
) {
  if (incomingQty <= 0) return currentAverageCents;
  const resultingQty = currentQty + incomingQty;
  if (resultingQty <= 0) return 0;
  return Math.round(
    (currentQty * currentAverageCents + incomingQty * incomingUnitCostCents) /
      resultingQty,
  );
}

async function lockItem(db: Prisma.TransactionClient, itemId: string) {
  await db.$queryRaw`SELECT id FROM "InventoryItem" WHERE id = ${itemId} FOR UPDATE`;
  return db.inventoryItem.findUnique({ where: { id: itemId } });
}

export async function reserveInventory(
  db: Prisma.TransactionClient,
  input: { itemId: string; qty: number; userId: string; casePartId: string; note?: string },
) {
  const item = await lockItem(db, input.itemId);
  if (!item || !item.is_active) {
    throw new Error("INVENTORY_ITEM_NOT_FOUND");
  }
  if (availableQuantity(item.on_hand_qty, item.reserved_qty) < input.qty) {
    throw new Error("INSUFFICIENT_INVENTORY");
  }
  await db.inventoryItem.update({
    where: { id: item.id },
    data: { reserved_qty: { increment: input.qty } },
  });
  await db.stockMovement.create({
    data: {
      clerk_user_id: input.userId,
      inventory_item_id: item.id,
      type: "CASE_RESERVE",
      reserved_change: input.qty,
      unit_cost_cents: item.avg_cost_cents,
      total_cost_cents: item.avg_cost_cents * input.qty,
      reference_type: "CASE_PART",
      reference_id: input.casePartId,
      note: input.note,
    },
  });
  return item;
}

export async function changeReservation(
  db: Prisma.TransactionClient,
  input: { itemId: string; delta: number; userId: string; casePartId: string },
) {
  if (input.delta === 0) return;
  const item = await lockItem(db, input.itemId);
  if (!item || (input.delta > 0 && !item.is_active)) throw new Error("INVENTORY_ITEM_NOT_FOUND");
  if (input.delta > 0 && availableQuantity(item.on_hand_qty, item.reserved_qty) < input.delta) {
    throw new Error("INSUFFICIENT_INVENTORY");
  }
  if (item.reserved_qty + input.delta < 0) throw new Error("INVALID_RESERVATION");
  await db.inventoryItem.update({
    where: { id: item.id },
    data: { reserved_qty: { increment: input.delta } },
  });
  await db.stockMovement.create({
    data: {
      clerk_user_id: input.userId,
      inventory_item_id: item.id,
      type: input.delta > 0 ? "CASE_RESERVE" : "CASE_RELEASE",
      reserved_change: input.delta,
      unit_cost_cents: item.avg_cost_cents,
      total_cost_cents: item.avg_cost_cents * Math.abs(input.delta),
      reference_type: "CASE_PART",
      reference_id: input.casePartId,
    },
  });
}

export async function consumeReservation(
  db: Prisma.TransactionClient,
  input: { itemId: string; qty: number; userId: string; casePartId: string },
) {
  const item = await lockItem(db, input.itemId);
  if (!item) throw new Error("INVENTORY_ITEM_NOT_FOUND");
  if (item.on_hand_qty < input.qty || item.reserved_qty < input.qty) {
    throw new Error("INSUFFICIENT_INVENTORY");
  }
  await db.inventoryItem.update({
    where: { id: item.id },
    data: {
      on_hand_qty: { decrement: input.qty },
      reserved_qty: { decrement: input.qty },
    },
  });
  await db.stockMovement.create({
    data: {
      clerk_user_id: input.userId,
      inventory_item_id: item.id,
      type: "CASE_CONSUMPTION",
      qty_change: -input.qty,
      reserved_change: -input.qty,
      unit_cost_cents: item.avg_cost_cents,
      total_cost_cents: item.avg_cost_cents * input.qty,
      reference_type: "CASE_PART",
      reference_id: input.casePartId,
    },
  });
  return item.avg_cost_cents;
}

export async function changeCompletedConsumption(
  db: Prisma.TransactionClient,
  input: { itemId: string; delta: number; userId: string; casePartId: string; unitCostCents?: number },
) {
  if (input.delta === 0) return input.unitCostCents ?? 0;
  const item = await lockItem(db, input.itemId);
  if (!item || (input.delta > 0 && !item.is_active)) throw new Error("INVENTORY_ITEM_NOT_FOUND");
  if (input.delta > 0 && availableQuantity(item.on_hand_qty, item.reserved_qty) < input.delta) {
    throw new Error("INSUFFICIENT_INVENTORY");
  }
  const unitCost = input.unitCostCents ?? item.avg_cost_cents;
  const returnedQty = input.delta < 0 ? Math.abs(input.delta) : 0;
  const nextAverageCost = returnedQty > 0
    ? weightedAverageCost(item.on_hand_qty, item.avg_cost_cents, returnedQty, unitCost)
    : item.avg_cost_cents;
  await db.inventoryItem.update({
    where: { id: item.id },
    data: { on_hand_qty: { increment: -input.delta }, avg_cost_cents: nextAverageCost },
  });
  await db.stockMovement.create({
    data: {
      clerk_user_id: input.userId,
      inventory_item_id: item.id,
      type: input.delta > 0 ? "CASE_CONSUMPTION" : "CASE_RETURN",
      qty_change: -input.delta,
      unit_cost_cents: unitCost,
      total_cost_cents: unitCost * Math.abs(input.delta),
      reference_type: "CASE_PART",
      reference_id: input.casePartId,
      note: input.delta > 0 ? "已完成维修单追加用量" : "已完成维修单退回库存",
    },
  });
  return unitCost;
}
