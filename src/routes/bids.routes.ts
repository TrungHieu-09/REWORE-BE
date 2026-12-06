import { Router, Request, Response, NextFunction } from "express";
import { z } from "zod";
import { AUCTION_ESCROW, depositFor, DEPOSIT_PERCENT, getLockedDeposit, recordWalletDelta } from "../lib/wallet";
import { authenticate, blockSellerBuying } from "../middleware/auth.middleware";
import { prisma } from "../lib/prisma";
import { notify } from "../lib/notifications";
import { getBuyBlockMessage } from "../lib/reputation";

const router = Router();

const placeBidSchema = z.object({
  auctionId: z.string().min(1),
  amount: z.number().positive("Số tiền bid phải là số dương"),
});

class BidRejectedError extends Error {
  status: number;
  payload: Record<string, unknown>;
  constructor(status: number, payload: Record<string, unknown>) {
    super(String(payload.message ?? "Bid rejected"));
    this.status = status;
    this.payload = payload;
  }
}

/**
 * @openapi
 * /api/bids:
 *   post:
 *     tags: [Bids]
 *     summary: Đặt bid cho một phiên đấu giá
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/PlaceBidBody'
 *     responses:
 *       201:
 *         description: Bid thành công
 *       400:
 *         description: Bid không hợp lệ
 */
router.post("/", authenticate, blockSellerBuying, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const parsed = placeBidSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, message: "Validation error", errors: parsed.error.flatten().fieldErrors });
      return;
    }

    const { auctionId, amount } = parsed.data;
    const userId = req.user!.userId;

    const blockMessage = await getBuyBlockMessage(userId, "bid");
    if (blockMessage) {
      res.status(403).json({ success: false, message: blockMessage });
      return;
    }

    const result = await prisma.$transaction(async (tx) => {
      const lockedRows = await tx.$queryRaw<
        Array<{
          id: string;
          productId: string;
          sellerId: string;
          startPrice: number;
          currentBid: number;
          minIncrement: number;
          endTime: Date;
          status: string;
          escrowUserId: string | null;
          escrowAmount: number;
        }>
      >`
        SELECT
          id,
          "productId",
          "sellerId",
          "startPrice",
          "currentBid",
          "minIncrement",
          "endTime",
          status::text AS status,
          escrow_user_id AS "escrowUserId",
          escrow_amount AS "escrowAmount"
        FROM auctions
        WHERE id = ${auctionId}
        FOR UPDATE
      `;

      const auction = lockedRows[0];
      if (!auction) {
        throw new BidRejectedError(404, { success: false, message: "Phiên đấu giá không tìm thấy" });
      }
      if (auction.status !== "LIVE") {
        throw new BidRejectedError(400, { success: false, message: "Phiên đấu giá không đang diễn ra" });
      }
      if (auction.sellerId === userId) {
        throw new BidRejectedError(400, { success: false, message: "Không thể bid phiên đấu giá của chính mình" });
      }
      if (new Date() > auction.endTime) {
        throw new BidRejectedError(400, { success: false, message: "Phiên đấu giá đã hết thời gian" });
      }

      const [hasBid, product] = await Promise.all([
        tx.bid.findFirst({ where: { auctionId }, select: { id: true } }),
        tx.product.findUnique({ where: { id: auction.productId }, select: { title: true } }),
      ]);
      const title = product?.title ?? "sản phẩm";

      const minRequired = hasBid ? auction.currentBid + auction.minIncrement : auction.startPrice;
      if (amount < minRequired) {
        throw new BidRejectedError(400, {
          success: false,
          message: hasBid
            ? `Giá tối thiểu là ${minRequired.toLocaleString("vi-VN")}₫ (giá hiện tại ${auction.currentBid.toLocaleString("vi-VN")}₫ + bước giá ${auction.minIncrement.toLocaleString("vi-VN")}₫).`
            : `Giá đầu tiên tối thiểu bằng giá khởi điểm ${minRequired.toLocaleString("vi-VN")}₫.`,
        });
      }

      // Tiền cược: trừ phần chênh từ ví nếu đang dẫn đầu phiên này (vd đã giữ 500k, nâng 550k chỉ trừ thêm 50k).
      // Nếu người khác vượt giá, hệ thống hoàn trả ngay toàn bộ tiền đã giữ của người trước về ví.
      const targetDeposit = depositFor(amount);
      const alreadyHeld =
        auction.escrowUserId === userId ? Math.max(0, Math.round(Number(auction.escrowAmount || 0))) : 0;
      const extraToHold = Math.max(0, targetDeposit - alreadyHeld);

      const [wallet, legacyLockedElsewhere] = await Promise.all([
        tx.user.findUniqueOrThrow({ where: { id: userId }, select: { walletBalance: true } }),
        getLockedDeposit(userId, auctionId, tx),
      ]);
      const available = Math.max(0, wallet.walletBalance - legacyLockedElsewhere);

      if (extraToHold > 0 && available < extraToHold) {
        const shortfall = extraToHold - available;
        const message =
          alreadyHeld > 0
            ? `Bạn đã đặt giữ ${alreadyHeld.toLocaleString("vi-VN")}₫ trong phiên này. Để nâng lên ${amount.toLocaleString("vi-VN")}₫ cần trừ thêm ${extraToHold.toLocaleString("vi-VN")}₫ từ ví (khả dụng: ${available.toLocaleString("vi-VN")}₫, còn thiếu: ${shortfall.toLocaleString("vi-VN")}₫).`
            : AUCTION_ESCROW
            ? `Cần có đủ ${extraToHold.toLocaleString("vi-VN")}₫ trong Ví của tôi để ra giá này (tiền được tạm giữ từ ví đến khi có người vượt giá hoặc phiên kết thúc). Số dư khả dụng của bạn: ${available.toLocaleString("vi-VN")}₫.`
            : `Cần có sẵn tiền cọc ${DEPOSIT_PERCENT}% (${extraToHold.toLocaleString("vi-VN")}₫) trong Ví của tôi để ra giá này. Số dư khả dụng của bạn: ${available.toLocaleString("vi-VN")}₫.`;

        throw new BidRejectedError(402, {
          success: false,
          code: "AUCTION_DEPOSIT_REQUIRED",
          message,
          required: extraToHold,
          available,
          shortfall,
          alreadyHeld,
          totalRequired: targetDeposit,
        });
      }

      if (extraToHold > 0) {
        const debited = await tx.user.updateMany({
          where: { id: userId, walletBalance: { gte: extraToHold } },
          data: { walletBalance: { decrement: extraToHold } },
        });
        if (debited.count !== 1) {
          throw new BidRejectedError(402, {
            success: false,
            code: "AUCTION_DEPOSIT_REQUIRED",
            message: `Số dư ví không đủ để trừ thêm ${extraToHold.toLocaleString("vi-VN")}₫.`,
            required: extraToHold,
            available,
            shortfall: Math.max(0, extraToHold - available),
            alreadyHeld,
            totalRequired: targetDeposit,
          });
        }
        const after = await tx.user.findUniqueOrThrow({ where: { id: userId }, select: { walletBalance: true } });
        await tx.walletTransaction.create({
          data: {
            userId,
            type: "AUCTION_HOLD",
            amount: -extraToHold,
            balanceAfter: after.walletBalance,
            refId: auctionId,
            note:
              alreadyHeld > 0
                ? `Nâng giá đấu giá "${title}" (+${extraToHold.toLocaleString("vi-VN")}₫, tổng giữ ${targetDeposit.toLocaleString("vi-VN")}₫)`
                : `Giữ tiền cược đấu giá "${title}"`,
          },
        });
      }

      let outbidRefund: { userId: string; amount: number; title: string } | null = null;
      const previousEscrowAmount = Math.max(0, Math.round(Number(auction.escrowAmount || 0)));
      if (auction.escrowUserId && auction.escrowUserId !== userId && previousEscrowAmount > 0) {
        await recordWalletDelta(tx, auction.escrowUserId, "AUCTION_REFUND", previousEscrowAmount, {
          refId: auctionId,
          note: `Hoàn tiền cược do có người trả giá cao hơn ở "${title}"`,
        });
        outbidRefund = { userId: auction.escrowUserId, amount: previousEscrowAmount, title };
      }

      // Đánh dấu mọi bid dẫn đầu trước đó (của người khác lẫn của chính mình) thành false.
      await tx.bid.updateMany({ where: { auctionId, isWinning: true }, data: { isWinning: false } });

      const bid = await tx.bid.create({
        data: { auctionId, bidderId: userId, amount, isWinning: true },
        include: { bidder: { select: { id: true, name: true, avatar: true } } },
      });

      await tx.auction.update({
        where: { id: auctionId },
        data: {
          currentBid: amount,
          ...(targetDeposit > 0
            ? { escrowUserId: userId, escrowAmount: targetDeposit }
            : { escrowUserId: null, escrowAmount: 0 }),
        },
      });

      await tx.user.update({ where: { id: userId }, data: { totalBids: { increment: 1 } } });

      return { bid, extraHeld: extraToHold, totalHeld: targetDeposit, outbidRefund };
    });

    if (result.outbidRefund) {
      const refunded = result.outbidRefund;
      void notify({
        userId: refunded.userId,
        type: "AUCTION_OUTBID_REFUND",
        title: "Bạn đã bị vượt giá — Tiền cược đã hoàn về ví",
        body: `Có người vừa trả giá cao hơn ở "${refunded.title}". Hệ thống đã hoàn lại ${refunded.amount.toLocaleString("vi-VN")} ₫ vào ví của bạn.`,
        link: `/auctions/live?id=${encodeURIComponent(auctionId)}`,
      });
    }

    res.status(201).json({
      success: true,
      data: result.bid,
      extraHeld: result.extraHeld,
      totalHeld: result.totalHeld,
    });
  } catch (err) {
    if (err instanceof BidRejectedError) {
      res.status(err.status).json(err.payload);
      return;
    }
    next(err);
  }
});

/**
 * @openapi
 * /api/bids/auction/{auctionId}:
 *   get:
 *     tags: [Bids]
 *     summary: Lấy lịch sử bid của một phiên đấu giá
 *     parameters:
 *       - in: path
 *         name: auctionId
 *         required: true
 *         schema: { type: string }
 *       - in: query
 *         name: page
 *         schema: { type: integer, default: 1 }
 *       - in: query
 *         name: limit
 *         schema: { type: integer, default: 20 }
 *     responses:
 *       200:
 *         description: Lịch sử bid
 */
router.get("/auction/:auctionId", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const auctionId = String(req.params.auctionId);
    const page = Math.max(1, parseInt(String(req.query.page || 1)));
    const limit = Math.min(50, parseInt(String(req.query.limit || 20)));

    const [data, total] = await Promise.all([
      prisma.bid.findMany({
        where: { auctionId },
        include: { bidder: { select: { id: true, name: true, avatar: true } } },
        orderBy: { createdAt: "desc" },
        skip: (page - 1) * limit,
        take: limit,
      }),
      prisma.bid.count({ where: { auctionId } }),
    ]);

    res.json({ success: true, data, meta: { total, page, limit, totalPages: Math.ceil(total / limit) } });
  } catch (err) { next(err); }
});

/**
 * @openapi
 * /api/bids/my-bids:
 *   get:
 *     tags: [Bids]
 *     summary: Lấy lịch sử bid của user hiện tại
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: page
 *         schema: { type: integer, default: 1 }
 *       - in: query
 *         name: limit
 *         schema: { type: integer, default: 10 }
 *     responses:
 *       200:
 *         description: Lịch sử bid của tôi
 */
router.get("/my-bids", authenticate, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const page = Math.max(1, parseInt(String(req.query.page || 1)));
    const limit = Math.min(50, parseInt(String(req.query.limit || 10)));

    const [data, total] = await Promise.all([
      prisma.bid.findMany({
        where: { bidderId: req.user!.userId },
        include: {
          auction: {
            include: {
              product: { select: { id: true, title: true, images: true, category: true } },
              order: { select: { id: true, status: true, paymentStatus: true, shippingAddress: true } },
            },
          },
        },
        orderBy: { createdAt: "desc" },
        skip: (page - 1) * limit,
        take: limit,
      }),
      prisma.bid.count({ where: { bidderId: req.user!.userId } }),
    ]);

    res.json({ success: true, data, meta: { total, page, limit, totalPages: Math.ceil(total / limit) } });
  } catch (err) { next(err); }
});

export default router;
