import { Router, Request, Response, NextFunction } from "express";
import { z } from "zod";
import { AUCTION_ESCROW, depositFor, DEPOSIT_PERCENT, getLockedDeposit } from "../lib/wallet";
import { authenticate, blockSellerBuying } from "../middleware/auth.middleware";
import { prisma } from "../lib/prisma";
import { getBuyBlockMessage } from "../lib/reputation";

const router = Router();

const placeBidSchema = z.object({
  auctionId: z.string().min(1),
  amount: z.number().positive("Số tiền bid phải là số dương"),
});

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
      res.status(400).json({ success: false, message: "Validation error", errors: parsed.error.flatten().fieldErrors }); return;
    }

    const { auctionId, amount } = parsed.data;

    const blockMessage = await getBuyBlockMessage(req.user!.userId, "bid");
    if (blockMessage) {
      res.status(403).json({ success: false, message: blockMessage });
      return;
    }

    const auction = await prisma.auction.findUnique({ where: { id: auctionId } });
    if (!auction) { res.status(404).json({ success: false, message: "Phiên đấu giá không tìm thấy" }); return; }
    if (auction.status !== "LIVE") { res.status(400).json({ success: false, message: "Phiên đấu giá không đang diễn ra" }); return; }
    if (auction.sellerId === req.user!.userId) { res.status(400).json({ success: false, message: "Không thể bid phiên đấu giá của chính mình" }); return; }
    if (new Date() > auction.endTime) { res.status(400).json({ success: false, message: "Phiên đấu giá đã hết thời gian" }); return; }

    const hasBid = await prisma.bid.findFirst({ where: { auctionId }, select: { id: true } });
    const minRequired = hasBid ? auction.currentBid + auction.minIncrement : auction.startPrice;
    if (amount < minRequired) {
      res.status(400).json({
        success: false,
        message: hasBid
          ? `Giá tối thiểu là ${minRequired.toLocaleString("vi-VN")}₫ (giá hiện tại ${auction.currentBid.toLocaleString("vi-VN")}₫ + bước giá ${auction.minIncrement.toLocaleString("vi-VN")}₫).`
          : `Giá đầu tiên tối thiểu bằng giá khởi điểm ${minRequired.toLocaleString("vi-VN")}₫.`,
      }); return;
    }

    // Phải có sẵn tiền cọc trong ví mới được ra giá (tránh thắng rồi bỏ không thanh toán).
    const required = depositFor(amount);
    const [wallet, lockedElsewhere] = await Promise.all([
      prisma.user.findUnique({ where: { id: req.user!.userId }, select: { walletBalance: true } }),
      getLockedDeposit(req.user!.userId, auctionId),
    ]);
    const available = Math.max(0, (wallet?.walletBalance ?? 0) - lockedElsewhere);
    if (required > 0 && available < required) {
      res.status(402).json({
        success: false,
        code: "AUCTION_DEPOSIT_REQUIRED",
        message: AUCTION_ESCROW
          ? `Cần có đủ ${required.toLocaleString("vi-VN")}₫ trong Ví của tôi để ra giá này (tiền được giữ tới khi phiên kết thúc). Số dư khả dụng của bạn: ${available.toLocaleString("vi-VN")}₫.`
          : `Cần có sẵn tiền cọc ${DEPOSIT_PERCENT}% (${required.toLocaleString("vi-VN")}₫) trong Ví của tôi để ra giá này. Số dư khả dụng của bạn: ${available.toLocaleString("vi-VN")}₫.`,
        required,
        available,
      });
      return;
    }

    // Transaction: tạo bid + cập nhật current bid + đánh dấu bid cũ không winning
    const [bid] = await prisma.$transaction([
      prisma.bid.create({
        data: { auctionId, bidderId: req.user!.userId, amount, isWinning: true },
        include: { bidder: { select: { id: true, name: true, avatar: true } } },
      }),
      prisma.bid.updateMany({ where: { auctionId, bidderId: { not: req.user!.userId }, isWinning: true }, data: { isWinning: false } }),
      prisma.auction.update({ where: { id: auctionId }, data: { currentBid: amount } }),
      prisma.user.update({ where: { id: req.user!.userId }, data: { totalBids: { increment: 1 } } }),
    ]);

    res.status(201).json({ success: true, data: bid });
  } catch (err) { next(err); }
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
