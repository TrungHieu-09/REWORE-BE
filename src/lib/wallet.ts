import { Prisma } from "@prisma/client";
import { prisma } from "./prisma";
import { PLATFORM_FEE_PERCENT } from "./platform-fee";
import { bankCodeFromName, vietQrUrl } from "./banks";
import { PLATFORM_BANK_ACCOUNT } from "./seller-subscription";
import { notify } from "./notifications";

// Ví REWORE: nạp/rút thủ công bằng mã VietQR & Admin xác nhận (không phụ thuộc webhook/env bắt buộc).
export const TOPUP_MEMO_PREFIX = "RWTOP-";
export const MIN_TOPUP = 10000;
export const MIN_WITHDRAW = 50000;
export const topupMemo = (userId: string) => `${TOPUP_MEMO_PREFIX}${userId.slice(-8).toUpperCase()}`;

export const PLATFORM_WALLET_BANK = {
  bankCode: process.env.PLATFORM_BANK_CODE?.trim() || PLATFORM_BANK_ACCOUNT.bankCode,
  bankName: process.env.PLATFORM_BANK_NAME?.trim() || PLATFORM_BANK_ACCOUNT.bankName,
  accountNumber: process.env.PLATFORM_BANK_ACCOUNT_NUMBER?.trim() || PLATFORM_BANK_ACCOUNT.accountNumber,
  accountName: process.env.PLATFORM_BANK_ACCOUNT_NAME?.trim() || PLATFORM_BANK_ACCOUNT.accountName,
};

export const buildWalletTopupQrUrl = (amount: number, transferContent: string) => {
  const code = PLATFORM_WALLET_BANK.bankCode || bankCodeFromName(PLATFORM_WALLET_BANK.bankName);
  return vietQrUrl(
    code,
    PLATFORM_WALLET_BANK.accountNumber,
    PLATFORM_WALLET_BANK.accountName,
    amount,
    transferContent
  );
};

export const buildWithdrawalQrUrl = (bankName: string, accountNumber: string, accountName: string, amount: number, withdrawalId: string) => {
  const memo = `RUT RW${withdrawalId.slice(-8).toUpperCase()}`;
  const bankCode = bankCodeFromName(bankName);
  return {
    transferMemo: memo,
    bankCode,
    qrUrl: vietQrUrl(bankCode, accountNumber, accountName, amount, memo),
  };
};

export const findAdminUserConversationId = async (userId: string, client: Tx | typeof prisma = prisma) => {
  const conv = await client.conversation.findFirst({
    where: {
      sellerId: userId,
      productId: null,
      buyer: { role: "ADMIN" },
    },
    orderBy: { lastMessageAt: "desc" },
    select: { id: true },
  });
  return conv?.id ?? null;
};

export const notifyActiveAdmins = async (input: {
  type: string;
  title: string;
  body: string;
  link?: string;
}) => {
  const admins = await prisma.user.findMany({
    where: { role: "ADMIN", isBanned: false },
    select: { id: true },
  });
  await Promise.all(
    admins.map((admin) =>
      notify({
        userId: admin.id,
        type: input.type,
        title: input.title,
        body: input.body,
        link: input.link,
      })
    )
  );
};

export const listingFeeFor = (price: number) => Math.round((price * PLATFORM_FEE_PERCENT) / 100);

type Tx = Prisma.TransactionClient;

const record = async (
  tx: Tx,
  userId: string,
  type:
    | "TOPUP"
    | "LISTING_FEE"
    | "LISTING_REFUND"
    | "WITHDRAWAL"
    | "WITHDRAWAL_REFUND"
    | "AUCTION_FORFEIT"
    | "AUCTION_COMPENSATION"
    | "AUCTION_HOLD"
    | "AUCTION_REFUND"
    | "AUCTION_PAYMENT"
    | "AUCTION_SALE",
  delta: number,
  extra: { refId?: string; externalRef?: string; note?: string }
) => {
  const user = await tx.user.update({ where: { id: userId }, data: { walletBalance: { increment: delta } }, select: { walletBalance: true } });
  return tx.walletTransaction.create({
    data: { userId, type, amount: delta, balanceAfter: user.walletBalance, ...extra },
  });
};

export const recordWalletDelta = record;

export const creditTopup = (tx: Tx, userId: string, amount: number, externalRef: string | undefined, note: string) =>
  record(tx, userId, "TOPUP", amount, { externalRef, note });

// Trừ phí đăng bán; trả false nếu ví không đủ (không trừ gì).
export const chargeListingFee = async (tx: Tx, userId: string, productId: string, fee: number, title: string) => {
  if (fee <= 0) return true;
  const result = await tx.user.updateMany({ where: { id: userId, walletBalance: { gte: fee } }, data: { walletBalance: { decrement: fee } } });
  if (result.count !== 1) return false;
  const user = await tx.user.findUniqueOrThrow({ where: { id: userId }, select: { walletBalance: true } });
  await tx.walletTransaction.create({
    data: { userId, type: "LISTING_FEE", amount: -fee, balanceAfter: user.walletBalance, refId: productId, note: `Phí sàn ${PLATFORM_FEE_PERCENT}% đăng "${title}"` },
  });
  return true;
};

// Hoàn phí khi món bị từ chối; chỉ hoàn một lần cho mỗi món.
export const refundListingFee = async (tx: Tx, productId: string, title: string) => {
  const fee = await tx.walletTransaction.findFirst({ where: { refId: productId, type: "LISTING_FEE" } });
  if (!fee) return 0;
  const refunded = await tx.walletTransaction.findFirst({ where: { refId: productId, type: "LISTING_REFUND" } });
  if (refunded) return 0;
  const amount = Math.abs(fee.amount);
  await record(tx, fee.userId, "LISTING_REFUND", amount, { refId: productId, note: `Hoàn phí sàn vì "${title}" bị từ chối` });
  return amount;
};

// Cọc đấu giá: muốn ra giá phải có sẵn trong ví ít nhất DEPOSIT_PERCENT % giá đó. Thắng mà không thanh toán thì mất cọc.
// Chế độ giữ tiền (mặc định bật): ra giá là trừ ví và giữ trong phiên; ra giá tiếp chỉ nộp thêm phần chênh. Hết phiên: thắng chuyển cho người bán, thua hoàn lại.
// Tắt bằng AUCTION_ESCROW=false; khi đó dùng cọc AUCTION_DEPOSIT_PERCENT % (0 = không cọc).
export const AUCTION_ESCROW = process.env.AUCTION_ESCROW !== "false";
export const DEPOSIT_PERCENT = AUCTION_ESCROW ? 100 : Number(process.env.AUCTION_DEPOSIT_PERCENT) > 0 ? Number(process.env.AUCTION_DEPOSIT_PERCENT) : 0;
export const MIN_DEPOSIT = 10000;
export const depositFor = (amount: number) => (AUCTION_ESCROW ? Math.round(amount) : DEPOSIT_PERCENT > 0 ? Math.max(MIN_DEPOSIT, Math.round((amount * DEPOSIT_PERCENT) / 100)) : 0);

// Tiền cọc đang bị giữ theo cơ chế cũ (khi chưa trừ trực tiếp qua escrowAmount) + đơn đấu giá thắng chưa thanh toán.
export const getLockedDeposit = async (userId: string, excludeAuctionId?: string, client: Tx | typeof prisma = prisma) => {
  const [leading, unpaid] = await Promise.all([
    client.bid.findMany({
      where: {
        bidderId: userId,
        isWinning: true,
        auction: {
          status: "LIVE",
          escrowAmount: { lte: 0 },
          ...(excludeAuctionId ? { id: { not: excludeAuctionId } } : {}),
        },
      },
      select: { amount: true },
    }),
    client.order.findMany({
      where: { buyerId: userId, auctionId: { not: null }, status: "PENDING", paymentStatus: "UNPAID" },
      select: { totalPrice: true },
    }),
  ]);
  return leading.reduce((sum, bid) => sum + depositFor(bid.amount), 0) + unpaid.reduce((sum, order) => sum + depositFor(order.totalPrice), 0);
};

// Tiền cược giữ theo từng người trong một phiên = tổng AUCTION_HOLD (âm) trừ AUCTION_REFUND đã hoàn, tính từ sổ giao dịch ví.
// Bị vượt giá vẫn giữ nguyên số đã đặt, muốn ra giá tiếp chỉ cần nộp thêm phần chênh; hết phiên mới hoàn cho người thua.
const HOLD_TYPES = ["AUCTION_HOLD", "AUCTION_REFUND"] as const;

export const getAuctionHolds = async (client: Tx | typeof prisma, auctionId: string) => {
  const rows = await client.walletTransaction.groupBy({
    by: ["userId"],
    where: { refId: auctionId, type: { in: [...HOLD_TYPES] } },
    _sum: { amount: true },
  });
  const holds = new Map<string, number>();
  for (const row of rows) {
    const held = -(row._sum.amount ?? 0);
    if (held > 0) holds.set(row.userId, held);
  }
  return holds;
};

export const getUserAuctionHeld = async (client: Tx | typeof prisma, userId: string, auctionId: string) => {
  const agg = await client.walletTransaction.aggregate({
    where: { userId, refId: auctionId, type: { in: [...HOLD_TYPES] } },
    _sum: { amount: true },
  });
  return Math.max(0, -(agg._sum.amount ?? 0));
};

// Hoàn toàn bộ tiền cược đang giữ của phiên (trừ người được loại ra, vd người thắng) về ví từng người.
export const refundAuctionHolds = async (tx: Tx, input: { auctionId: string; title: string; exceptUserId?: string; reason?: string }) => {
  const holds = await getAuctionHolds(tx, input.auctionId);
  const refunded: Array<{ userId: string; amount: number }> = [];
  for (const [userId, amount] of holds) {
    if (userId === input.exceptUserId) continue;
    await record(tx, userId, "AUCTION_REFUND", amount, {
      refId: input.auctionId,
      note: input.reason ?? `Hoàn tiền cược đấu giá "${input.title}"`,
    });
    refunded.push({ userId, amount });
  }
  return refunded;
};

// Tổng tiền người dùng đang tạm giữ trong các phiên đấu giá LIVE (đã trừ khỏi walletBalance khi ra giá).
export const getActiveEscrowHeld = async (userId: string) => {
  const live = await prisma.auction.findMany({
    where: { status: "LIVE", bids: { some: { bidderId: userId } } },
    select: { id: true },
  });
  if (live.length === 0) return 0;
  const agg = await prisma.walletTransaction.aggregate({
    where: { userId, refId: { in: live.map((a) => a.id) }, type: { in: [...HOLD_TYPES] } },
    _sum: { amount: true },
  });
  return Math.max(0, -(agg._sum.amount ?? 0));
};

export const getWalletSummary = async (userId: string, take = 30) => {
  const [user, transactions, legacyLocked, activeEscrow] = await Promise.all([
    prisma.user.findUnique({ where: { id: userId }, select: { walletBalance: true } }),
    prisma.walletTransaction.findMany({ where: { userId }, orderBy: { createdAt: "desc" }, take }),
    getLockedDeposit(userId),
    getActiveEscrowHeld(userId),
  ]);
  const balance = user?.walletBalance ?? 0;
  return {
    balance,
    locked: legacyLocked,
    heldInAuctions: legacyLocked + activeEscrow,
    available: Math.max(0, balance - legacyLocked),
    transactions,
  };
};

// Hoàn trả tiền cược đang giữ của phiên đấu giá về ví người đặt (khi phiên bị huỷ hoặc kết thúc không hợp lệ).
export const refundAuctionEscrow = async (tx: Tx, input: { auctionId: string; title: string; reason?: string }) => {
  const refunded = await refundAuctionHolds(tx, input);
  await tx.auction.update({ where: { id: input.auctionId }, data: { escrowUserId: null, escrowAmount: 0 } });
  return refunded;
};

// Người thắng đấu giá không thanh toán: trừ cọc từ ví người thắng (tối đa số dư đang có) và bồi thường cho người bán.
export const forfeitAuctionDeposit = async (tx: Tx, input: { buyerId: string; sellerId: string; orderId: string; price: number }) => {
  const deposit = depositFor(input.price);
  const buyer = await tx.user.findUnique({ where: { id: input.buyerId }, select: { walletBalance: true } });
  const taken = Math.min(deposit, Math.max(0, buyer?.walletBalance ?? 0));
  if (taken <= 0) return 0;
  await record(tx, input.buyerId, "AUCTION_FORFEIT", -taken, { refId: input.orderId, note: "Mất cọc vì thắng đấu giá nhưng không thanh toán" });
  await record(tx, input.sellerId, "AUCTION_COMPENSATION", taken, { refId: input.orderId, note: "Bồi thường vì người thắng đấu giá không thanh toán" });
  return taken;
};

// Rút tiền: trừ ví ngay và tạo yêu cầu chờ admin chuyển khoản; trả về null nếu ví không đủ.
export const createWithdrawal = async (
  userId: string,
  amount: number,
  bank: { bankName: string; accountNumber: string; accountName: string }
) =>
  prisma.$transaction(async (tx) => {
    const debited = await tx.user.updateMany({ where: { id: userId, walletBalance: { gte: amount } }, data: { walletBalance: { decrement: amount } } });
    if (debited.count !== 1) return null;
    const withdrawal = await tx.walletWithdrawal.create({ data: { userId, amount, ...bank } });
    const user = await tx.user.findUniqueOrThrow({ where: { id: userId }, select: { walletBalance: true } });
    await tx.walletTransaction.create({
      data: { userId, type: "WITHDRAWAL", amount: -amount, balanceAfter: user.walletBalance, refId: withdrawal.id, note: `Rút về ${bank.bankName} ${bank.accountNumber}` },
    });
    return withdrawal;
  });

export const rejectWithdrawal = async (tx: Tx, id: string, adminId: string, reason: string) => {
  const found = await tx.walletWithdrawal.updateMany({
    where: { id, status: "PENDING" },
    data: { status: "REJECTED", note: reason, processedBy: adminId, processedAt: new Date() },
  });
  if (found.count !== 1) return null;
  const withdrawal = await tx.walletWithdrawal.findUniqueOrThrow({ where: { id } });
  await record(tx, withdrawal.userId, "WITHDRAWAL_REFUND", withdrawal.amount, { refId: id, note: `Hoàn tiền yêu cầu rút bị từ chối: ${reason}` });
  return withdrawal;
};

export const completeWithdrawal = async (tx: Tx, id: string, adminId: string, note?: string) => {
  const found = await tx.walletWithdrawal.updateMany({
    where: { id, status: "PENDING" },
    data: { status: "COMPLETED", note: note ?? null, processedBy: adminId, processedAt: new Date() },
  });
  return found.count === 1 ? tx.walletWithdrawal.findUniqueOrThrow({ where: { id } }) : null;
};

// Kết thúc phiên: dùng tiền đã tạm giữ (hoặc trừ bổ sung nếu thiếu) để thanh toán cho người bán.
export const settleAuctionPayment = async (tx: Tx, input: { buyerId: string; sellerId: string; auctionId: string; amount: number; title: string }) => {
  // Người thua: hoàn lại toàn bộ số đã giữ trong phiên.
  await refundAuctionHolds(tx, {
    auctionId: input.auctionId,
    title: input.title,
    exceptUserId: input.buyerId,
    reason: `Hoàn tiền cược vì không thắng phiên "${input.title}"`,
  });
  await tx.auction.update({ where: { id: input.auctionId }, data: { escrowUserId: null, escrowAmount: 0 } });

  const alreadyEscrowed = await getUserAuctionHeld(tx, input.buyerId, input.auctionId);

  if (!AUCTION_ESCROW || input.amount <= 0) {
    if (alreadyEscrowed > 0) {
      await record(tx, input.buyerId, "AUCTION_REFUND", alreadyEscrowed, {
        refId: input.auctionId,
        note: `Hoàn tiền cọc khi tạo đơn thanh toán đấu giá "${input.title}"`,
      });
    }
    return false;
  }

  const remainingToDebit = Math.max(0, input.amount - alreadyEscrowed);
  const excessToRefund = Math.max(0, alreadyEscrowed - input.amount);

  if (remainingToDebit > 0) {
    const debited = await tx.user.updateMany({
      where: { id: input.buyerId, walletBalance: { gte: remainingToDebit } },
      data: { walletBalance: { decrement: remainingToDebit } },
    });
    if (debited.count !== 1) return false;
    const buyer = await tx.user.findUniqueOrThrow({ where: { id: input.buyerId }, select: { walletBalance: true } });
    await tx.walletTransaction.create({
      data: {
        userId: input.buyerId,
        type: "AUCTION_PAYMENT",
        amount: -remainingToDebit,
        balanceAfter: buyer.walletBalance,
        refId: input.auctionId,
        note: `Thắng đấu giá "${input.title}"`,
      },
    });
  } else if (excessToRefund > 0) {
    await record(tx, input.buyerId, "AUCTION_REFUND", excessToRefund, {
      refId: input.auctionId,
      note: `Hoàn phần dư cược đấu giá "${input.title}"`,
    });
  }

  if (alreadyEscrowed > 0) {
    await tx.auction.update({ where: { id: input.auctionId }, data: { escrowUserId: null, escrowAmount: 0 } });
  }

  await record(tx, input.sellerId, "AUCTION_SALE", input.amount, { refId: input.auctionId, note: `Bán đấu giá "${input.title}"` });
  return true;
};

export const paidOrderFields = (amount: number) => ({
  platformFeeRate: 0,
  platformFeeAmount: 0,
  sellerPayoutAmount: amount,
  payoutPaidAt: new Date(),
  paymentStatus: "PAID" as const,
  status: "CONFIRMED" as const,
  paidAt: new Date(),
});
