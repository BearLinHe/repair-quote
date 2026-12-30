import { prisma } from "@/lib/db";
import { canAccessOwner, requireAuth, unauthorizedResponse } from "@/lib/auth";
import { apiError } from "@/lib/api-error";

export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const userId = await requireAuth();
  if (!userId) return unauthorizedResponse();
  const { id } = await params;
  const item = await prisma.inventoryItem.findUnique({ where: { id } });
  if (!item) return apiError("INVENTORY_ITEM_NOT_FOUND", "库存商品不存在", 404);
  const movements = await prisma.stockMovement.findMany({
    where: { inventory_item_id: id },
    orderBy: { created_at: "desc" },
    take: 100,
  });
  return Response.json({
    item,
    movements: movements.map((movement) => {
      // Stock deltas are shared; document IDs and notes can identify private cases and orders.
      if (canAccessOwner(userId, movement.clerk_user_id)) return movement;
      const { id, created_at, type, qty_change, reserved_change } = movement;
      return { id, created_at, type, qty_change, reserved_change, note: null };
    }),
  });
}
