import { prisma } from "./prisma";
import { applyReputation } from "./reputation";

const numberFromEnv = (name: string, fallback: number) => {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
};

// Giữ hàng: người mua giữ một món đồ độc bản trong 1 giờ và phải thanh toán trong thời gian đó.
export const HOLD_CONFIG = {
  durationMinutes: numberFromEnv("HOLD_DURATION_MINUTES", 60),
  maxActive: numberFromEnv("HOLD_MAX_ACTIVE", 3),
  minReputation: numberFromEnv("HOLD_MIN_REPUTATION", 70),
};

// Hết hạn các lượt giữ quá giờ: mở lại sản phẩm và trừ điểm người giữ (mỗi lượt một lần).
export async function expireHolds(): Promise<number> {
  const overdue = await prisma.productHold.findMany({
    where: { status: "ACTIVE", expiresAt: { lte: new Date() } },
    select: { id: true, productId: true, userId: true },
    take: 200,
  });

  let expired = 0;
  for (const hold of overdue) {
    // Người giữ đã đặt đơn: nếu đã báo chuyển khoản thì chờ người bán xác nhận (không phạt); chưa báo thì huỷ đơn.
    const pendingOrder = await prisma.order.findFirst({
      where: { productId: hold.productId, buyerId: hold.userId, status: "PENDING", paymentStatus: "UNPAID" },
      select: { id: true, buyerMarkedPaidAt: true },
    });
    if (pendingOrder?.buyerMarkedPaidAt) continue;

    await prisma.$transaction(async (tx) => {
      const updated = await tx.productHold.updateMany({
        where: { id: hold.id, status: "ACTIVE" },
        data: { status: "EXPIRED" },
      });
      if (updated.count !== 1) return;

      if (pendingOrder) {
        await tx.order.updateMany({ where: { id: pendingOrder.id, status: "PENDING", paymentStatus: "UNPAID" }, data: { status: "CANCELLED" } });
        await tx.product.updateMany({
          where: { id: hold.productId, status: { in: ["SOLD", "ACTIVE"] } },
          data: { status: "ACTIVE", availabilityStatus: "available" },
        });
      } else {
        await tx.product.updateMany({
          where: { id: hold.productId, availabilityStatus: "held" },
          data: { availabilityStatus: "available" },
        });
      }

      // orderId ở đây lưu mã lượt giữ để đảm bảo mỗi lượt chỉ bị trừ điểm một lần.
      await applyReputation(tx, {
        userId: hold.userId,
        reason: "HOLD_EXPIRED",
        orderId: hold.id,
        note: "Giữ hàng nhưng không thanh toán trong thời gian cho phép",
      });
      expired += 1;
    });
  }

  return expired;
}
