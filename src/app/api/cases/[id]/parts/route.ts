import { NextRequest } from "next/server";
import type { CaseStatus, Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { canAccessOwner, isWriteForbiddenScope, requireWriteAuth, unauthorizedResponse, writeForbiddenResponse } from "@/lib/auth";
import { recalcTotals } from "@/lib/recalc";
import { apiError } from "@/lib/api-error";
import { canEditCaseDetails } from "@/lib/case-rules";
import { changeCompletedConsumption, changeReservation, reserveInventory } from "@/lib/inventory";
import { auditData, getAuditActor } from "@/lib/audit";
import { syncCompletedInvoice } from "@/lib/invoice-record";

type EditableCase = { clerk_user_id: string; status: CaseStatus };

async function editParts(
  id: string,
  userId: string,
  edit: (tx: Prisma.TransactionClient, repair: EditableCase) => Promise<Response>,
) {
  try {
    return await prisma.$transaction(async (tx) => {
      // Lock in the same order as completion/cancellation: case, then stock.
      const [repair] = await tx.$queryRaw<EditableCase[]>
        `SELECT clerk_user_id, status FROM "Case" WHERE id = ${id} FOR UPDATE`;
      if (!repair || !canAccessOwner(userId, repair.clerk_user_id)) return apiError("CASE_NOT_FOUND", "维修单不存在", 404);
      if (!canEditCaseDetails(repair.status)) return apiError("CASE_READ_ONLY", "当前状态不能修改维修单", 409);
      return edit(tx, repair);
    });
  } catch (error) {
    if (error instanceof Error && error.message === "INVENTORY_ITEM_NOT_FOUND") return apiError("INVENTORY_ITEM_NOT_FOUND", "库存商品不存在或已停用", 404);
    if (error instanceof Error && error.message === "INSUFFICIENT_INVENTORY") return apiError("INSUFFICIENT_INVENTORY", "可用库存不足，请重新选择配件", 409);
    throw error;
  }
}

const createSchema = z.object({
  unit_price_cents: z.number().int().min(0).optional(),
  qty: z.number().int().min(1),
  inventory_item_id: z.string().uuid(),
});
const updateSchema = z.object({
  unit_price_cents: z.number().int().min(0).optional(),
  qty: z.number().int().min(1).optional(),
});

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const userId = await requireWriteAuth();
  if (!userId) return unauthorizedResponse();
  if (isWriteForbiddenScope(userId)) return writeForbiddenResponse();
  const { id } = await params;
  const body = await req.json();
  const parsed = createSchema.safeParse({
    ...body,
    unit_price_cents: body.unit_price_cents != null ? Number(body.unit_price_cents) : undefined,
    qty: body.qty != null ? Number(body.qty) : undefined,
  });
  if (!parsed.success) return apiError("VALIDATION_ERROR", "配件信息格式不正确", 400, parsed.error.flatten());
  const { unit_price_cents, qty, inventory_item_id } = parsed.data;
  const actor = await getAuditActor(userId);
  return editParts(id, userId, async (tx, repair) => {
    await tx.$queryRaw`SELECT id FROM "InventoryItem" WHERE id = ${inventory_item_id} FOR UPDATE`;
    const inventoryItem = await tx.inventoryItem.findUnique({ where: { id: inventory_item_id, is_active: true } });
    if (!inventoryItem) throw new Error("INVENTORY_ITEM_NOT_FOUND");
    const resolvedUnitPrice = unit_price_cents ?? inventoryItem.default_sale_price_cents;
    const created = await tx.casePart.create({
      data: {
        case_id: id,
        name: inventoryItem.name,
        unit_price_cents: resolvedUnitPrice,
        qty,
        line_total_cents: resolvedUnitPrice * qty,
        inventory_item_id: inventoryItem.id,
        unit_cost_snapshot_cents: inventoryItem.avg_cost_cents,
        cost_total_cents: inventoryItem.avg_cost_cents * qty,
        reservation_active: repair.status === "IN_PROGRESS",
      },
    });
    if (repair.status === "COMPLETED") {
      await changeCompletedConsumption(tx, { itemId: inventoryItem.id, delta: qty, userId: repair.clerk_user_id, casePartId: created.id, unitCostCents: inventoryItem.avg_cost_cents });
    } else {
      await reserveInventory(tx, { itemId: inventoryItem.id, qty, userId: repair.clerk_user_id, casePartId: created.id, note: `维修单 ${id}` });
    }
    await recalcTotals(id, tx);
    if (repair.status === "COMPLETED") await syncCompletedInvoice(id, tx);
    await tx.auditLog.create({ data: auditData(actor, { action: "CASE_PART_ADDED", entityType: "CASE", entityId: id, entityLabel: inventoryItem.name, details: { qty, unit_price_cents: resolvedUnitPrice } }) });
    return Response.json(created);
  });
}

export async function PUT(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const userId = await requireWriteAuth();
  if (!userId) return unauthorizedResponse();
  if (isWriteForbiddenScope(userId)) return writeForbiddenResponse();
  const { id } = await params;
  const body = await req.json();
  const partId = body.id as string | undefined;
  if (!partId) return apiError("VALIDATION_ERROR", "缺少配件 ID", 400);
  const parsed = updateSchema.safeParse({
    ...body,
    unit_price_cents: body.unit_price_cents != null ? Number(body.unit_price_cents) : undefined,
    qty: body.qty != null ? Number(body.qty) : undefined,
  });
  if (!parsed.success) return apiError("VALIDATION_ERROR", "配件信息格式不正确", 400, parsed.error.flatten());
  const actor = await getAuditActor(userId);
  return editParts(id, userId, async (tx, repair) => {
    const existing = await tx.casePart.findFirst({
      where: { id: partId, case_id: id },
    });
    if (!existing) return apiError("PART_NOT_FOUND", "配件不存在", 404);
    const unit_price_cents = parsed.data.unit_price_cents ?? existing.unit_price_cents;
    const qty = parsed.data.qty ?? existing.qty;
    const line_total_cents = unit_price_cents * qty;
    if (existing.inventory_item_id && existing.reservation_active && qty !== existing.qty) {
      await changeReservation(tx, {
        itemId: existing.inventory_item_id,
        delta: qty - existing.qty,
        userId: repair.clerk_user_id,
        casePartId: existing.id,
      });
    }
    if (repair.status === "COMPLETED" && existing.inventory_item_id && qty !== existing.qty) {
      await changeCompletedConsumption(tx, { itemId: existing.inventory_item_id, delta: qty - existing.qty, userId: repair.clerk_user_id, casePartId: existing.id, unitCostCents: existing.unit_cost_snapshot_cents });
    }
    const updated = await tx.casePart.update({
      where: { id: partId },
      data: {
        unit_price_cents,
        qty,
        line_total_cents,
        cost_total_cents: existing.unit_cost_snapshot_cents * qty,
      },
    });
    await recalcTotals(id, tx);
    if (repair.status === "COMPLETED") await syncCompletedInvoice(id, tx);
    await tx.auditLog.create({ data: auditData(actor, { action: "CASE_PART_UPDATED", entityType: "CASE", entityId: id, entityLabel: existing.name, details: { qty, unit_price_cents } }) });
    return Response.json(updated);
  });
}

export async function DELETE(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const userId = await requireWriteAuth();
  if (!userId) return unauthorizedResponse();
  if (isWriteForbiddenScope(userId)) return writeForbiddenResponse();
  const { id } = await params;
  const { searchParams } = new URL(req.url);
  const partId = searchParams.get("id");
  if (!partId) return apiError("VALIDATION_ERROR", "缺少配件 ID", 400);
  const actor = await getAuditActor(userId);
  return editParts(id, userId, async (tx, repair) => {
    const existing = await tx.casePart.findFirst({
      where: { id: partId, case_id: id },
    });
    if (!existing) return apiError("PART_NOT_FOUND", "配件不存在", 404);
    if (existing.inventory_item_id && existing.reservation_active) {
      await changeReservation(tx, {
        itemId: existing.inventory_item_id,
        delta: -existing.qty,
        userId: repair.clerk_user_id,
        casePartId: existing.id,
      });
    }
    if (repair.status === "COMPLETED" && existing.inventory_item_id) {
      await changeCompletedConsumption(tx, { itemId: existing.inventory_item_id, delta: -existing.qty, userId: repair.clerk_user_id, casePartId: existing.id, unitCostCents: existing.unit_cost_snapshot_cents });
    }
    await tx.casePart.delete({ where: { id: partId } });
    await recalcTotals(id, tx);
    if (repair.status === "COMPLETED") await syncCompletedInvoice(id, tx);
    await tx.auditLog.create({ data: auditData(actor, { action: "CASE_PART_DELETED", entityType: "CASE", entityId: id, entityLabel: existing.name, details: { qty: existing.qty } }) });
    return Response.json({ ok: true });
  });
}
