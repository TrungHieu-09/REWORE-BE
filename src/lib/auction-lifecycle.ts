import { Prisma } from ".prisma/client";
import { prisma } from "./prisma";
import { calculateOrderFees } from "./order-fees";
import { notify } from "./notifications";
import { getAuctionHolds, paidOrderFields, refundAuctionEscrow, settleAuctionPayment } from "./wallet";

type WinnerNotification = {
  buyerId: string;
  sellerId: string;
  amount: number;
  title: string;
  orderId: string;
  paid: boolean;
};

// Mở sẵn cuộc trò chuyện người bán - người thắng kèm lời chúc mừng (một lần cho mỗi phiên).
const openWinnerConversation = async (
  tx: Prisma.TransactionClient,
  input: { buyerId: string; sellerId: string; productId: string; title: string; amount: number; paid: boolean }
) => {
  if (input.buyerId === input.sellerId) return;
  const existing = await tx.conversation.findFirst({
    where: { buyerId: input.buyerId, sellerId: input.sellerId, productId: input.productId },
    orderBy: { lastMessageAt: "desc" },
  });
  const conv = existing ?? (await tx.conversation.create({ data: { buyerId: input.buyerId, sellerId: input.sellerId, productId: input.productId } }));
  const msgCount = await tx.message.count({ where: { conversationId: conv.id } });
  if (msgCount > 0) return;
  const body = input.paid
    ? `🎉 Chúc mừng! Bạn đã thắng phiên đấu giá "${input.title}" với giá ${input.amount.toLocaleString("vi-VN")} ₫. Tiền đã được trừ từ ví, hãy nhập địa chỉ nhận hàng tại trang thanh toán đơn hàng để shop gửi hàng sớm nhé!`
    : `🎉 Chúc mừng! Bạn đã thắng phiên đấu giá "${input.title}" với giá ${input.amount.toLocaleString("vi-VN")} ₫. Vui lòng nhập địa chỉ nhận hàng và thanh toán đơn hàng để shop giao hàng cho bạn nhé!`;
  await tx.message.create({ data: { conversationId: conv.id, senderId: input.sellerId, body } });
  await tx.conversation.update({ where: { id: conv.id }, data: { lastMessageAt: new Date() } });
};

/**
 * Kết thúc phiên đã hết giờ: không ai ra giá thì món về lại cửa hàng; có người thắng thì
 * chuyển tiền ra giá (nếu giữ tiền trong ví) hoặc tạo đơn chờ thanh toán giống flow giữ hàng.
 */
export const finalizeAuction = async (auctionId: string) => {
  let winnerNotice: WinnerNotification | null = null;
  let loserRefunds: Array<{ userId: string; amount: number; title: string }> = [];
  const result = await prisma.$transaction(async (tx) => {
    const auction = await tx.auction.findUnique({ where: { id: auctionId }, include: { product: true } });

    if (!auction) return null;
    if (auction.status === "ENDED" || auction.status === "CANCELLED") return auction;
    if (auction.endTime > new Date()) return auction;

    // Chiếm phiên trước khi xử lý tiền để hai tiến trình cùng kết thúc một phiên không hoàn tiền hai lần.
    const claimed = await tx.auction.updateMany({ where: { id: auctionId, status: { in: ["LIVE", "UPCOMING"] } }, data: { status: "ENDED" } });
    if (claimed.count !== 1) return auction;

    const winningBid = await tx.bid.findFirst({ where: { auctionId, isWinning: true }, orderBy: { amount: "desc" } });

    if (!winningBid) {
      await refundAuctionEscrow(tx, { auctionId, title: auction.product?.title ?? "sản phẩm" });
      await tx.product.update({ where: { id: auction.productId }, data: { status: "ACTIVE", availabilityStatus: "available" } });
      return tx.auction.update({ where: { id: auctionId }, data: { status: "ENDED", winnerId: null, escrowUserId: null, escrowAmount: 0 } });
    }

    await tx.product.update({ where: { id: auction.productId }, data: { status: "SOLD", availabilityStatus: "sold" } });

    const title = auction.product?.title ?? "sản phẩm";
    const existingOrder = await tx.order.findUnique({ where: { auctionId }, select: { id: true } });
    if (!existingOrder) {
      const holds = await getAuctionHolds(tx, auctionId);
      loserRefunds = [...holds].filter(([userId]) => userId !== winningBid.bidderId).map(([userId, amount]) => ({ userId, amount, title }));
    }
    const paid = existingOrder
      ? false
      : await settleAuctionPayment(tx, { buyerId: winningBid.bidderId, sellerId: auction.sellerId, auctionId, amount: winningBid.amount, title });

    const order = await tx.order.upsert({
      where: { auctionId },
      update: {},
      create: {
        buyerId: winningBid.bidderId,
        sellerId: auction.sellerId,
        productId: auction.productId,
        auctionId,
        totalPrice: winningBid.amount,
        shippingFee: 0,
        ...(paid ? paidOrderFields(winningBid.amount) : { ...calculateOrderFees(winningBid.amount), paymentStatus: "UNPAID" as const, status: "PENDING" as const }),
      },
      select: { id: true },
    });

    if (!existingOrder) {
      winnerNotice = {
        buyerId: winningBid.bidderId,
        sellerId: auction.sellerId,
        amount: winningBid.amount,
        title,
        orderId: order.id,
        paid,
      };
    }

    await openWinnerConversation(tx, { buyerId: winningBid.bidderId, sellerId: auction.sellerId, productId: auction.productId, title, amount: winningBid.amount, paid });

    return tx.auction.update({ where: { id: auctionId }, data: { status: "ENDED", winnerId: winningBid.bidderId } });
  });

  for (const r of loserRefunds) {
    void notify({
      userId: r.userId,
      type: "AUCTION_LOST_REFUND",
      title: "Phiên đấu giá đã kết thúc — Tiền cược đã hoàn về ví",
      body: `Bạn không thắng phiên "${r.title}". Hệ thống đã hoàn lại ${r.amount.toLocaleString("vi-VN")} ₫ vào ví của bạn.`,
      link: "/wallet",
    });
  }

  if (winnerNotice) {
    const info = winnerNotice as WinnerNotification;
    void notify({
      userId: info.buyerId,
      type: "AUCTION_WON",
      title: "Bạn đã thắng đấu giá",
      body: info.paid
        ? `"${info.title}" · ${info.amount.toLocaleString("vi-VN")} ₫ đã trừ từ ví. Nhập địa chỉ nhận hàng để shop gửi hàng.`
        : `"${info.title}" · ${info.amount.toLocaleString("vi-VN")} ₫. Vui lòng nhập địa chỉ và thanh toán đơn hàng.`,
      link: `/checkout?orderId=${encodeURIComponent(info.orderId)}`,
    });
    void notify({
      userId: info.sellerId,
      type: "AUCTION_SOLD",
      title: "Phiên đấu giá đã có người thắng",
      body: info.paid
        ? `+${info.amount.toLocaleString("vi-VN")} ₫ vào ví. Chờ người thắng nhập địa chỉ để bạn gửi hàng.`
        : `"${info.title}" · ${info.amount.toLocaleString("vi-VN")} ₫. Đang chờ người thắng nhập địa chỉ và chuyển khoản.`,
      link: `/seller/orders?orderId=${encodeURIComponent(info.orderId)}`,
    });
  }
  return result;
};

export const activateDueAuctions = async (auctionId?: string) => {
  const now = new Date();
  await prisma.auction.updateMany({
    where: { ...(auctionId ? { id: auctionId } : {}), status: "UPCOMING", startTime: { lte: now }, endTime: { gt: now } },
    data: { status: "LIVE" },
  });
};

export const finalizeExpiredAuctions = async () => {
  const expired = await prisma.auction.findMany({
    where: { status: { in: ["LIVE", "UPCOMING"] }, endTime: { lte: new Date() } },
    select: { id: true },
    take: 25,
  });
  await Promise.all(expired.map((auction) => finalizeAuction(auction.id)));
};
