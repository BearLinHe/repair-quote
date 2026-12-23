import { NextRequest } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { canAccessOwner, isWriteForbiddenScope, requireWriteAuth, unauthorizedResponse, writeForbiddenResponse } from "@/lib/auth";
import { apiError } from "@/lib/api-error";
import { canEditCaseDetails } from "@/lib/case-rules";
import { auditData, getAuditActor } from "@/lib/audit";
import { syncCompletedInvoice } from "@/lib/invoice-record";
import { CaseTotalTooLarge, recalcTotals } from "@/lib/recalc";
import type { CaseStatus } from "@prisma/client";

const itemSchema = z.object({
  name: z.string().trim().min(1),
  price_cents: z.number().int().min(0).max(2147483647).optional(),
  sort_order: z.number().int().optional(),
});

const changeSchema = z.discriminatedUnion("method", [
  z.object({ method: z.literal("POST"), data: itemSchema }),
  z.object({ method: z.literal("PUT"), data: itemSchema.partial().extend({ id: z.string().min(1) }) }),
  z.object({ method: z.literal("DELETE"), data: z.object({ id: z.string().min(1) }) }),
]);

async function changeRepairItem(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const userId = await requireWriteAuth();
  if (!userId) return unauthorizedResponse();
  if (isWriteForbiddenScope(userId)) return writeForbiddenResponse();
  const { id } = await params;
  const data = req.method === "DELETE"
    ? { id: new URL(req.url).searchParams.get("id") }
    : await req.json().catch(() => null);
  const parsed = changeSchema.safeParse({ method: req.method, data });
  if (!parsed.success) return apiError("VALIDATION_ERROR", "请检查维修项目名称和价格", 400, parsed.error.flatten());
  const change = parsed.data;
  const actor = await getAuditActor(userId);

  try {
    return await prisma.$transaction(async (tx) => {
      // Lock before reading the old price so completion and edits share one consistent total.
      const [repairCase] = await tx.$queryRaw<{ clerk_user_id: string; status: CaseStatus }[]>
        `SELECT clerk_user_id, status FROM "Case" WHERE id = ${id} FOR UPDATE`;
      if (!repairCase || !canAccessOwner(userId, repairCase.clerk_user_id)) return apiError("CASE_NOT_FOUND", "维修单不存在", 404);
      if (!canEditCaseDetails(repairCase.status)) return apiError("CASE_READ_ONLY", "当前状态不能修改维修项目", 409);

      let item;
      let previousPrice = 0;
      if (change.method === "POST") {
        const last = await tx.caseRepairItem.findFirst({
          where: { case_id: id },
          orderBy: { sort_order: "desc" },
          select: { sort_order: true },
        });
        item = await tx.caseRepairItem.create({ data: {
          ...change.data,
          case_id: id,
          sort_order: change.data.sort_order ?? (last?.sort_order ?? -1) + 1,
        } });
      } else {
        const where = { id: change.data.id, case_id: id };
        const existing = await tx.caseRepairItem.findUnique({ where });
        if (!existing) return apiError("REPAIR_ITEM_NOT_FOUND", "维修项目不存在", 404);
        previousPrice = existing.price_cents;
        if (change.method === "DELETE") {
          item = await tx.caseRepairItem.delete({ where });
        } else {
          const { name, price_cents, sort_order } = change.data;
          item = await tx.caseRepairItem.update({ where, data: { name, price_cents, sort_order } });
        }
      }

      const price = change.method === "DELETE" ? 0 : item.price_cents;
      if (price !== previousPrice) await recalcTotals(id, tx);
      if (repairCase.status === "COMPLETED") await syncCompletedInvoice(id, tx);
      const action = { POST: "CASE_REPAIR_ITEM_ADDED", PUT: "CASE_REPAIR_ITEM_UPDATED", DELETE: "CASE_REPAIR_ITEM_DELETED" }[change.method];
      await tx.auditLog.create({ data: auditData(actor, {
        action, entityType: "CASE", entityId: id, entityLabel: item.name,
        details: { item_id: item.id, previous_price_cents: previousPrice, price_cents: price },
      }) });
      return Response.json(change.method === "DELETE" ? { ok: true } : item);
    });
  } catch (error) {
    if (error instanceof CaseTotalTooLarge) return apiError("VALIDATION_ERROR", error.message, 400);
    throw error;
  }
}

export { changeRepairItem as POST, changeRepairItem as PUT, changeRepairItem as DELETE };
