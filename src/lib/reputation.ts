import { Prisma } from ".prisma/client";
import { prisma } from "./prisma";

// Điểm uy tín: mọi tài khoản bắt đầu từ 100 điểm, tăng giảm theo hành vi và được ghi lại ở reputation_events.
// 0 điểm = khoá tài khoản; dưới mức tối thiểu để mua = mua hạn chế.
export const INITIAL_REPUTATION = 100;
export const MAX_REPUTATION = 100;
export const MIN_REPUTATION_TO_SELL = Number(process.env.MIN_REPUTATION_TO_SELL || process.env.REPUTATION_MIN_TO_SELL || 60);
export const MIN_REPUTATION_TO_BUY = Number(process.env.MIN_REPUTATION_TO_BUY || process.env.REPUTATION_MIN_TO_BUY || 50);
export const UNPAID_ORDER_HOURS = Number(process.env.UNPAID_ORDER_HOURS || 24);
export const SHIP_DEADLINE_DAYS = Number(process.env.SHIP_DEADLINE_DAYS || 3);

export const REPUTATION_CONFIG = {
  initial: INITIAL_REPUTATION,
  max: MAX_REPUTATION,
  minToSell: MIN_REPUTATION_TO_SELL,
  minToBuy: MIN_REPUTATION_TO_BUY,
  newSellerListingLimit: 0, // không còn giới hạn người bán mới (giữ trường để API cũ không lỗi)
  unpaidOrderHours: UNPAID_ORDER_HOURS,
  shipDeadlineDays: SHIP_DEADLINE_DAYS,
};

export const REPUTATION_RULES = {
  COMPLETED_ORDER: 5, // đơn hoàn tất (cả người mua lẫn người bán)
  PAID_ON_TIME: 2, // người mua thanh toán đúng hạn
  CANCELLED_UNPAID: -10, // người mua không thanh toán, đơn bị huỷ
  AUCTION_UNPAID: -15, // người thắng đấu giá không thanh toán
  SELLER_CANCEL_PAID: -10, // người bán huỷ đơn đã được thanh toán
  LATE_SHIPMENT: -5, // người bán giao hàng trễ hạn
  HOLD_EXPIRED: -5, // giữ hàng nhưng hết giờ mà không mua
  HOLD_CONVERTED: 5, // giữ hàng rồi mua thành công
} as const;

// Tên lý do cũ vẫn dùng được, quy về tên mới để giao diện hiện đúng nhãn.
const LEGACY_REASONS = {
  UNPAID_ORDER: "CANCELLED_UNPAID",
  ORDER_COMPLETED: "COMPLETED_ORDER",
  SHIP_OVERDUE: "LATE_SHIPMENT",
} as const;

export type ReputationReason = keyof typeof REPUTATION_RULES | keyof typeof LEGACY_REASONS | "ADMIN_ADJUST";

type Db = Prisma.TransactionClient | typeof prisma;

type AdjustReputationInput = {
  userId: string;
  delta: number;
  reason: string;
  note?: string;
  orderId?: string;
};

/** Cộng/trừ điểm (giới hạn 0..100), ghi một ReputationEvent. Mỗi (người dùng, đơn, lý do) chỉ tính một lần. */
export const adjustUserReputation = async (db: Db, { userId, delta, reason, note, orderId }: AdjustReputationInput) => {
  const user = await db.user.findUnique({ where: { id: userId }, select: { id: true, reputation: true } });
  if (!user) return null;

  if (orderId) {
    const existing = await db.reputationEvent.findFirst({ where: { userId, orderId, reason }, select: { id: true } });
    if (existing) return null;
  }

  const roundedDelta = Math.round(delta);
  if (!roundedDelta) return null;
  const nextReputation = Math.max(0, Math.min(MAX_REPUTATION, Math.round(user.reputation + roundedDelta)));

  await db.user.update({
    where: { id: userId },
    data: {
      reputation: nextReputation,
      ...(nextReputation <= 0 && { isBanned: true, bannedReason: "Tài khoản bị khoá do điểm uy tín về 0", bannedAt: new Date() }),
    },
  });
  await db.reputationEvent.create({ data: { userId, delta: roundedDelta, reason, note, orderId } });
  return nextReputation;
};

/** Cách gọi theo lý do: điểm lấy từ REPUTATION_RULES (ADMIN_ADJUST phải truyền delta). Trả true nếu có ghi điểm. */
export const applyReputation = async (
  db: Db,
  input: { userId: string; reason: ReputationReason; delta?: number; orderId?: string | null; note?: string }
) => {
  const reason = (LEGACY_REASONS as Record<string, string>)[input.reason] ?? input.reason;
  const delta = input.delta ?? (reason === "ADMIN_ADJUST" ? 0 : REPUTATION_RULES[reason as keyof typeof REPUTATION_RULES] ?? 0);
  const result = await adjustUserReputation(db, { userId: input.userId, delta, reason, note: input.note, orderId: input.orderId ?? undefined });
  return result !== null;
};

/** Tính lại điểm mọi tài khoản = clamp(0, 100, 100 + tổng delta). */
export const syncAllUsersReputation = async (tx: Prisma.TransactionClient) => {
  const [users, sums] = await Promise.all([
    tx.user.findMany({ select: { id: true, reputation: true } }),
    tx.reputationEvent.groupBy({ by: ["userId"], _sum: { delta: true } }),
  ]);

  const deltaByUser = new Map(sums.map((row) => [row.userId, row._sum.delta ?? 0]));
  let updated = 0;

  for (const user of users) {
    const totalDelta = deltaByUser.get(user.id) ?? 0;
    const expected = Math.max(0, Math.min(MAX_REPUTATION, Math.round(INITIAL_REPUTATION + totalDelta)));
    if (user.reputation !== expected) {
      await tx.user.update({ where: { id: user.id }, data: { reputation: expected } });
      updated += 1;
    }
  }

  return { total: users.length, updated };
};

export const REPUTATION_LOCKED_MESSAGE =
  "Tài khoản của bạn đã bị khoá vì điểm uy tín về 0. Vui lòng liên hệ admin để được xem xét mở lại.";

// 0 điểm = khoá; dưới mức tối thiểu = mua hạn chế (không giữ hàng, không đặt giá, chỉ một đơn chờ thanh toán).
export const getBuyBlockMessage = async (userId: string, kind: "order" | "bid" | "hold" = "order") => {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { reputation: true, role: true } });
  if (!user || user.role === "ADMIN") return null;
  if (user.reputation <= 0) return REPUTATION_LOCKED_MESSAGE;
  if (user.reputation >= MIN_REPUTATION_TO_BUY) return null;

  if (kind === "bid") {
    return `Điểm uy tín của bạn (${user.reputation}) thấp hơn ${MIN_REPUTATION_TO_BUY} nên chưa thể đặt giá đấu giá.`;
  }
  if (kind === "hold") {
    return `Điểm uy tín của bạn (${user.reputation}) thấp hơn ${MIN_REPUTATION_TO_BUY} nên chưa thể giữ hàng.`;
  }

  const pending = await prisma.order.count({ where: { buyerId: userId, status: "PENDING", paymentStatus: "UNPAID" } });
  if (pending > 0) {
    return `Điểm uy tín của bạn (${user.reputation}) thấp hơn ${MIN_REPUTATION_TO_BUY} nên chỉ được có một đơn chờ thanh toán. Hãy thanh toán hoặc huỷ đơn đang chờ.`;
  }
  return null;
};
