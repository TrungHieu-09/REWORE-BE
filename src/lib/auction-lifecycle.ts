import { prisma } from "./prisma";
import { calculateOrderFees } from "./order-fees";

export const finalizeAuction = async (auctionId: string) =>
  prisma.$transaction(async (tx) => {
    const auction = await tx.auction.findUnique({
      where: { id: auctionId },
      include: { product: true },
    });

    if (!auction) return null;
    if (auction.status === "ENDED" || auction.status === "CANCELLED") return auction;
    if (auction.endTime > new Date()) return auction;

    const winningBid = await tx.bid.findFirst({
      where: { auctionId, isWinning: true },
      orderBy: { amount: "desc" },
    });

    if (!winningBid) {
      await tx.product.update({
        where: { id: auction.productId },
        data: { status: "ACTIVE", availabilityStatus: "available" },
      });
      return tx.auction.update({
        where: { id: auctionId },
        data: { status: "ENDED", winnerId: null },
      });
    }

    await tx.product.update({
      where: { id: auction.productId },
      data: { status: "SOLD", availabilityStatus: "sold" },
    });

    await tx.order.upsert({
      where: { auctionId },
      update: {},
      create: {
        buyerId: winningBid.bidderId,
        sellerId: auction.sellerId,
        productId: auction.productId,
        auctionId,
        totalPrice: winningBid.amount,
        shippingFee: 0,
        ...calculateOrderFees(winningBid.amount),
        paymentStatus: "UNPAID",
        status: "PENDING",
      },
    });

    if (winningBid.bidderId !== auction.sellerId) {
      const existingConv = await tx.conversation.findFirst({
        where: {
          buyerId: winningBid.bidderId,
          sellerId: auction.sellerId,
          productId: auction.productId,
        },
        orderBy: { lastMessageAt: "desc" },
      });
      const conv =
        existingConv ??
        (await tx.conversation.create({
          data: {
            buyerId: winningBid.bidderId,
            sellerId: auction.sellerId,
            productId: auction.productId,
          },
        }));
      const msgCount = await tx.message.count({ where: { conversationId: conv.id } });
      if (msgCount === 0) {
        const winText = `🎉 Chúc mừng! Bạn đã thắng phiên đấu giá "${auction.product.title}" với giá ${winningBid.amount.toLocaleString("vi-VN")} ₫. Hãy trao đổi và xác nhận giao hàng tại đây nhé!`;
        await tx.message.create({
          data: {
            conversationId: conv.id,
            senderId: auction.sellerId,
            body: winText,
          },
        });
        await tx.conversation.update({
          where: { id: conv.id },
          data: { lastMessageAt: new Date() },
        });
      }
    }

    return tx.auction.update({
      where: { id: auctionId },
      data: { status: "ENDED", winnerId: winningBid.bidderId },
    });
  });

export const activateDueAuctions = async (auctionId?: string) => {
  const now = new Date();
  await prisma.auction.updateMany({
    where: {
      ...(auctionId ? { id: auctionId } : {}),
      status: "UPCOMING",
      startTime: { lte: now },
      endTime: { gt: now },
    },
    data: { status: "LIVE" },
  });
};

export const finalizeExpiredAuctions = async () => {
  const expired = await prisma.auction.findMany({
    where: {
      status: { in: ["LIVE", "UPCOMING"] },
      endTime: { lte: new Date() },
    },
    select: { id: true },
    take: 25,
  });

  await Promise.all(expired.map((auction) => finalizeAuction(auction.id)));
};
