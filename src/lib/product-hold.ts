import { prisma } from "./prisma";
import { adjustUserReputation } from "./reputation";
import { expireHolds } from "./holds";

export const HOLD_DURATION_MINUTES = Number(process.env.HOLD_DURATION_MINUTES || 60);
export const HOLD_MAX_ACTIVE = Number(process.env.HOLD_MAX_ACTIVE || 3);
export const HOLD_MIN_REPUTATION = Number(process.env.HOLD_MIN_REPUTATION || 70);
export const HOLD_EXPIRE_PENALTY = -5;
export const HOLD_PURCHASE_BONUS = 5;

// Dùng chung một luồng hết hạn giữ hàng (lib/holds.ts): huỷ đơn chưa thanh toán của người giữ, mở lại món, trừ điểm.
export const releaseExpiredHolds = async (_productId?: string) => {
  await expireHolds();
};
