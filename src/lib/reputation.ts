import { Prisma } from ".prisma/client";
import { prisma } from "./prisma";

const numberFromEnv = (name: string, fallback: number) => {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
};

// Mọi tài khoản bắt đầu từ 80 điểm. Điểm tăng giảm theo hành vi (xem REPUTATION_RULES) và được ghi lại ở reputation_events.
export const REPUTATION_CONFIG = {
  initial: 80,
  max: 100,
  minToSell: numberFromEnv("REPUTATION_MIN_TO_SELL", 60),
  minToBuy: numberFromEnv("REPUTATION_MIN_TO_BUY", 40),
  newSellerListingLimit: numberFromEnv("NEW_SELLER_LISTING_LIMIT", 5),
  unpaidOrderHours: numberFromEnv("UNPAID_ORDER_HOURS", 24),
  shipDeadlineDays: numberFromEnv("SHIP_DEADLINE_DAYS", 3),
};

export const REPUTATION_RULES = {
  UNPAID_ORDER: -10, // người mua không thanh toán, đơn bị tự huỷ
  AUCTION_UNPAID: -15, // người thắng đấu giá không thanh toán
  SELLER_CANCEL_PAID: -10, // người bán huỷ đơn đã được thanh toán
  SHIP_OVERDUE: -10, // người bán không giao hàng quá hạn
  HOLD_EXPIRED: -5, // giữ hàng nhưng hết giờ mà không mua
  ORDER_COMPLETED: 2, // đơn hoàn tất thành công (cả người mua lẫn người bán)
} as const;

export type ReputationReason = keyof typeof REPUTATION_RULES | "ADMIN_ADJUST";

type Db = Prisma.TransactionClient | typeof prisma;

// Ghi một sự kiện điểm uy tín. Với sự kiện gắn đơn hàng, mỗi (người dùng, đơn, lý do) chỉ được tính một lần.
export const applyReputation = async (
  db: Db,
  input: { userId: string; reason: ReputationReason; delta?: number; orderId?: string | null; note?: string }
) => {
  const delta = input.delta ?? (input.reason === "ADMIN_ADJUST" ? 0 : REPUTATION_RULES[input.reason]);
  if (!delta) return false;

  if (input.orderId) {
    const existing = await db.reputationEvent.findFirst({
      where: { userId: input.userId, orderId: input.orderId, reason: input.reason },
      select: { id: true },
    });
    if (existing) return false;
  }

  const user = await db.user.findUnique({ where: { id: input.userId }, select: { reputation: true } });
  if (!user) return false;

  const next = Math.min(REPUTATION_CONFIG.max, Math.max(0, user.reputation + delta));

  await db.reputationEvent.create({
    data: {
      userId: input.userId,
      delta,
      reason: input.reason,
      note: input.note,
      orderId: input.orderId ?? null,
    },
  });
  await db.user.update({ where: { id: input.userId }, data: { reputation: next } });
  return true;
};

export const REPUTATION_LOCKED_MESSAGE =
  "Tài khoản của bạn đã bị khoá vì điểm uy tín về 0. Vui lòng liên hệ admin để được xem xét mở lại.";

// Mức điểm: 0 = khoá toàn bộ; dưới mức tối thiểu (mặc định 40) = mua hạn chế; từ mức đó trở lên = mua bình thường.
// Mua hạn chế: không giữ hàng, không đặt giá đấu giá, chỉ có một đơn chờ thanh toán cùng lúc.
export const getBuyBlockMessage = async (userId: string, kind: "order" | "bid" | "hold" = "order") => {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { reputation: true, role: true } });
  if (!user || user.role === "ADMIN") return null;
  if (user.reputation <= 0) return REPUTATION_LOCKED_MESSAGE;
  if (user.reputation >= REPUTATION_CONFIG.minToBuy) return null;

  if (kind === "bid") {
    return `Điểm uy tín của bạn (${user.reputation}) thấp hơn ${REPUTATION_CONFIG.minToBuy} nên chưa thể đặt giá đấu giá. Hãy mua và hoàn tất đơn hàng để lấy lại điểm.`;
  }
  if (kind === "hold") {
    return `Điểm uy tín của bạn (${user.reputation}) thấp hơn ${REPUTATION_CONFIG.minToBuy} nên chưa thể giữ hàng.`;
  }

  const pending = await prisma.order.count({ where: { buyerId: userId, status: "PENDING", paymentStatus: "UNPAID" } });
  if (pending > 0) {
    return `Điểm uy tín của bạn (${user.reputation}) thấp hơn ${REPUTATION_CONFIG.minToBuy} nên chỉ được có một đơn chờ thanh toán. Hãy thanh toán hoặc huỷ đơn hiện tại trước.`;
  }
  return null;
};
