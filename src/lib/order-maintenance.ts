import { prisma } from "./prisma";
import { expireHolds } from "./holds";
import { forfeitAuctionDeposit } from "./wallet";
import { notify } from "./notifications";
import { applyReputation, REPUTATION_CONFIG } from "./reputation";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

// Đơn chưa thanh toán quá hạn thì tự huỷ, mở lại sản phẩm và trừ điểm người mua.
// Đơn đã có ảnh bill (đang chờ admin xác nhận) thì không tự huỷ.
export async function cancelUnpaidOrders(): Promise<void> {
  const cutoff = new Date(Date.now() - REPUTATION_CONFIG.unpaidOrderHours * HOUR);

  const overdue = await prisma.order.findMany({
    where: { status: "PENDING", paymentStatus: "UNPAID", qrCodeRef: null, createdAt: { lt: cutoff } },
    select: { id: true, buyerId: true, sellerId: true, totalPrice: true, productId: true, auctionId: true },
    take: 100,
  });

  for (const order of overdue) {
    let forfeited = 0;
    await prisma.$transaction(async (tx) => {
      const cancelled = await tx.order.updateMany({
        where: { id: order.id, status: "PENDING", paymentStatus: "UNPAID", qrCodeRef: null },
        data: { status: "CANCELLED" },
      });
      if (cancelled.count !== 1) return;

      if (order.productId) {
        await tx.product.updateMany({
          where: { id: order.productId, status: { in: ["SOLD", "INACTIVE"] } },
          data: { status: "ACTIVE", availabilityStatus: "available" },
        });
      }

      await applyReputation(tx, {
        userId: order.buyerId,
        reason: order.auctionId ? "AUCTION_UNPAID" : "UNPAID_ORDER",
        orderId: order.id,
        note: "Đơn bị tự huỷ do không thanh toán đúng hạn",
      });

      if (order.auctionId) {
        forfeited = await forfeitAuctionDeposit(tx, { buyerId: order.buyerId, sellerId: order.sellerId, orderId: order.id, price: order.totalPrice });
      }
    });
    if (forfeited > 0) {
      void notify({ userId: order.buyerId, type: "AUCTION_FORFEIT", title: "Bạn mất tiền cọc đấu giá", body: `${forfeited.toLocaleString("vi-VN")} ₫ bị trừ vì thắng đấu giá nhưng không thanh toán.`, link: "/wallet" });
      void notify({ userId: order.sellerId, type: "AUCTION_COMPENSATION", title: "Nhận bồi thường từ đấu giá", body: `+${forfeited.toLocaleString("vi-VN")} ₫ vì người thắng không thanh toán.`, link: "/seller/wallet" });
    }
    console.log(`[ORDER MAINTENANCE] Auto-cancelled unpaid order ${order.id}`);
  }
}

// Đơn đã thanh toán nhưng người bán chưa giao quá hạn thì trừ điểm người bán (mỗi đơn một lần).
export async function penalizeLateShipments(): Promise<void> {
  const cutoff = new Date(Date.now() - REPUTATION_CONFIG.shipDeadlineDays * DAY);

  const late = await prisma.order.findMany({
    where: {
      status: { in: ["CONFIRMED", "PAID"] },
      paymentStatus: "PAID",
      shippedAt: null,
      paidAt: { lt: cutoff },
    },
    select: { id: true, sellerId: true },
    take: 100,
  });

  for (const order of late) {
    const applied = await applyReputation(prisma, {
      userId: order.sellerId,
      reason: "SHIP_OVERDUE",
      orderId: order.id,
      note: `Chưa giao hàng sau ${REPUTATION_CONFIG.shipDeadlineDays} ngày kể từ khi đơn được thanh toán`,
    });
    if (applied) console.log(`[ORDER MAINTENANCE] Penalized seller ${order.sellerId} for late shipment ${order.id}`);
  }
}

let maintenanceTimer: ReturnType<typeof setInterval> | null = null;

export function startOrderMaintenanceJob(): void {
  if (maintenanceTimer) return;

  const runTick = async () => {
    try {
      await expireHolds();
      await cancelUnpaidOrders();
      await penalizeLateShipments();
    } catch (err) {
      console.error("[ORDER MAINTENANCE] Tick error:", err);
    }
  };

  runTick();
  maintenanceTimer = setInterval(runTick, 60_000);
  console.log("[ORDER MAINTENANCE] Started — running every 60s.");
}
