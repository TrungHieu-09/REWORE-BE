import { Prisma } from ".prisma/client";
import { prisma } from "./prisma";
import { calculateOrderFees } from "./order-fees";
import { notify } from "./notifications";
import { paidOrderFields, settleAuctionPayment } from "./wallet";

type Settled = { buyerId: string; sellerId: string; amount: number; title: string; orderId: string; paid: boolean };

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
    ? `🎉 Chúc mừng! Bạn đã thắng phiên đấu giá "${input.title}" với giá ${input.amount.toLocaleString("vi-VN")} ₫. Tiền đã được trừ từ ví, shop sẽ gửi hàng sớm. Hãy trao đổi địa chỉ giao hàng tại đây nhé!`
    : `🎉 Chúc mừng! Bạn đã thắng phiên đấu giá "${input.title}" với giá ${input.amount.toLocaleString("vi-VN")} ₫. Hãy trao đổi và xác nhận giao hàng tại đây nhé!`;
  await tx.message.create({ data: { conversationId: conv.id, senderId: input.sellerId, body } });
  await tx.conversation.update({ where: { id: conv.id }, data: { lastMessageAt: new Date() } });
};

/**
 * Kết thúc phiên đã hết giờ: không ai ra giá thì món về lại cửa hàng; có người thắng thì
 * chuyển tiền ra giá (đang giữ trong ví) sang ví người bán, tạo đơn đã thanh toán và mở chat.
 */
export const finalizeAuction = async (auctionId: string) => {
  let settled: Settled | null = null;
  const result = await prisma.$transaction(async (tx) => {
    const auction = await tx.auction.findUnique({ where: { id: auctionId }, include: { product: true } });

    if (!auction) return null;
    if (auction.status === "ENDED" || auction.status === "CANCELLED") return auction;
    if (auction.endTime > new Date()) return auction;

    const winningBid = await tx.bid.findFirst({ where: { auctionId, isWinning: true }, orderBy: { amount: "desc" } });

    if (!winningBid) {
      await tx.product.update({ where: { id: auction.productId }, data: { status: "ACTIVE", availabilityStatus: "available" } });
      return tx.auction.update({ where: { id: auctionId }, data: { status: "ENDED", winnerId: null } });
    }

    await tx.product.update({ where: { id: auction.productId }, data: { status: "SOLD", availabilityStatus: "sold" } });

    const title = auction.product?.title ?? "sản phẩm";
    const existingOrder = await tx.order.findUnique({ where: { auctionId }, select: { id: true } });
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
    // Báo cho cả hai bên kể cả khi chưa trừ được tiền (người thắng cần vào đơn để thanh toán).
    if (!existingOrder) settled = { buyerId: winningBid.bidderId, sellerId: auction.sellerId, amount: winningBid.amount, title, orderId: order.id, paid };

    await openWinnerConversation(tx, { buyerId: winningBid.bidderId, sellerId: auction.sellerId, productId: auction.productId, title, amount: winningBid.amount, paid });

    return tx.auction.update({ where: { id: auctionId }, data: { status: "ENDED", winnerId: winningBid.bidderId } });
  });

  if (settled) {
    const info = settled as Settled;
    const price = `${info.amount.toLocaleString("vi-VN")} ₫`;
    void notify({
      userId: info.buyerId,
      type: "AUCTION_WON",
      title: "Bạn đã thắng đấu giá",
      body: info.paid ? `"${info.title}" · ${price} đã trừ từ ví. Người bán sẽ gửi hàng.` : `"${info.title}" · ${price}. Vui lòng thanh toán đơn hàng để shop gửi hàng.`,
      link: `/orders/${info.orderId}`,
    });
    void notify({
      userId: info.sellerId,
      type: "AUCTION_SOLD",
      title: info.paid ? "Phiên đấu giá đã bán được" : "Phiên đấu giá đã có người thắng",
      body: info.paid ? `+${price} vào ví. Hãy gửi hàng cho người thắng.` : `"${info.title}" · ${price}. Đang chờ người thắng thanh toán.`,
      link: "/seller/orders",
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
