import { prisma } from "./prisma";
import { adjustUserReputation } from "./reputation";

export const HOLD_DURATION_MINUTES = Number(process.env.HOLD_DURATION_MINUTES || 60);
export const HOLD_MAX_ACTIVE = Number(process.env.HOLD_MAX_ACTIVE || 3);
export const HOLD_MIN_REPUTATION = Number(process.env.HOLD_MIN_REPUTATION || 70);
export const HOLD_EXPIRE_PENALTY = -5;
export const HOLD_PURCHASE_BONUS = 5;

export const releaseExpiredHolds = async (productId?: string) => {
  const now = new Date();
  const expired = await prisma.productHold.findMany({
    where: {
      status: "ACTIVE",
      expiresAt: { lte: now },
      ...(productId ? { productId } : {}),
    },
    select: { id: true, userId: true, productId: true },
    ...(productId ? {} : { take: 50 }),
  });
  if (expired.length === 0) return;

  await prisma.$transaction(async (tx) => {
    const releasedProductIds: string[] = [];

    for (const h of expired) {
      // Claim transition atomically so concurrent requests never double-penalize the same hold.
      const claimed = await tx.productHold.updateMany({
        where: { id: h.id, status: "ACTIVE" },
        data: { status: "EXPIRED" },
      });
      if (claimed.count !== 1) continue;

      releasedProductIds.push(h.productId);
      await adjustUserReputation(tx, {
        userId: h.userId,
        delta: HOLD_EXPIRE_PENALTY,
        reason: "HOLD_EXPIRED",
        note: "Giữ hàng quá 1 giờ nhưng không mua",
      });
    }

    if (releasedProductIds.length > 0) {
      await tx.product.updateMany({
        where: {
          id: { in: releasedProductIds },
          availabilityStatus: "held",
          status: "ACTIVE",
        },
        data: { availabilityStatus: "available" },
      });
    }
  });
};
