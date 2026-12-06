import { Router, Request, Response, NextFunction } from "express";
import { z } from "zod";
const AUCTION_MAX_HOURS = Number(process.env.AUCTION_MAX_HOURS) > 0 ? Number(process.env.AUCTION_MAX_HOURS) : 3;
import { authenticate } from "../middleware/auth.middleware";
import { prisma } from "../lib/prisma";
import { formatProductSeller, formatPublicSeller, publicSellerSelect } from "../lib/public-seller";
import { ensureSellerForListing, getSellerAccessContext } from "../lib/seller-access";
import { notify } from "../lib/notifications";
import { paidOrderFields, settleAuctionPayment } from "../lib/wallet";
import { countMonthlyAuctions, hasPremiumForAuction, PREMIUM_MONTHLY_AUCTION_LIMIT, PREMIUM_REQUIRED_MESSAGE } from "../lib/subscription";

const router = Router();

const createAuctionSchema = z.object({
  productId: z.string().min(1),
  startPrice: z.number().positive("Giá khởi điểm phải là số dương"),
  minIncrement: z.number().positive().optional().default(10000),
  startTime: z.string().datetime("Thời gian không hợp lệ"),
  endTime: z.string().datetime("Thời gian không hợp lệ"),
});

const auctionInclude = {
  product: { include: { seller: { select: publicSellerSelect } } },
  seller: { select: publicSellerSelect },
  _count: { select: { bids: true } },
};

const formatAuctionSeller = <T extends { product?: Parameters<typeof formatProductSeller>[0] | null; seller?: Parameters<typeof formatPublicSeller>[0] }>(auction: T) => ({
  ...auction,
  product: auction.product ? formatProductSeller(auction.product) : auction.product,
  seller: formatPublicSeller(auction.seller),
});

const finalizeAuction = async (auctionId: string) => {
  let settled: { buyerId: string; sellerId: string; amount: number; title: string } | null = null;
  const result = await prisma.$transaction(async (tx) => {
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

    // Tiền ra giá nằm sẵn trong ví người thắng: chuyển luôn sang ví người bán, đơn ở trạng thái đã thanh toán.
    const existingOrder = await tx.order.findUnique({ where: { auctionId }, select: { id: true } });
    const paid = existingOrder
      ? false
      : await settleAuctionPayment(tx, { buyerId: winningBid.bidderId, sellerId: auction.sellerId, auctionId, amount: winningBid.amount, title: auction.product?.title ?? "sản phẩm" });
    if (paid) settled = { buyerId: winningBid.bidderId, sellerId: auction.sellerId, amount: winningBid.amount, title: auction.product?.title ?? "sản phẩm" };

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
        ...(paid ? paidOrderFields(winningBid.amount) : { paymentStatus: "UNPAID" as const, status: "PENDING" as const }),
      },
    });

    return tx.auction.update({
      where: { id: auctionId },
      data: { status: "ENDED", winnerId: winningBid.bidderId },
    });
  });
  if (settled) {
    const info = settled as { buyerId: string; sellerId: string; amount: number; title: string };
    void notify({ userId: info.buyerId, type: "AUCTION_WON", title: "Bạn đã thắng đấu giá", body: `"${info.title}" · ${info.amount.toLocaleString("vi-VN")} ₫ đã trừ từ ví. Người bán sẽ gửi hàng.`, link: "/profile#orders" });
    void notify({ userId: info.sellerId, type: "AUCTION_SOLD", title: "Phiên đấu giá đã bán được", body: `+${info.amount.toLocaleString("vi-VN")} ₫ vào ví. Hãy gửi hàng cho người thắng.`, link: "/seller/orders" });
  }
  return result;
};

const finalizeExpiredAuctions = async () => {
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

/**
 * @openapi
 * /api/auctions:
 *   get:
 *     tags: [Auctions]
 *     summary: Lấy danh sách phiên đấu giá
 *     parameters:
 *       - in: query
 *         name: status
 *         schema: { type: string, enum: [UPCOMING, LIVE, ENDED, CANCELLED] }
 *       - in: query
 *         name: page
 *         schema: { type: integer, default: 1 }
 *       - in: query
 *         name: limit
 *         schema: { type: integer, default: 10 }
 *       - in: query
 *         name: category
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: Danh sách auctions
 */
router.get("/", async (req: Request, res: Response, next: NextFunction) => {
  try {
    await finalizeExpiredAuctions();

    const page = Math.max(1, parseInt(String(req.query.page || 1)));
    const limit = Math.min(50, parseInt(String(req.query.limit || 10)));
    const { status, category } = req.query;

    const where = {
      ...(status && { status: status as "UPCOMING" | "LIVE" | "ENDED" | "CANCELLED" }),
      ...(category && { product: { category: category as string } }),
    };

    const [data, total] = await Promise.all([
      prisma.auction.findMany({ where, include: auctionInclude, skip: (page - 1) * limit, take: limit, orderBy: { createdAt: "desc" } }),
      prisma.auction.count({ where }),
    ]);

    res.json({ success: true, data: data.map(formatAuctionSeller), meta: { total, page, limit, totalPages: Math.ceil(total / limit) } });
  } catch (err) { next(err); }
});

/**
 * @openapi
 * /api/auctions/{id}:
 *   get:
 *     tags: [Auctions]
 *     summary: Lấy chi tiết phiên đấu giá
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: Chi tiết auction
 *       404:
 *         description: Không tìm thấy
 */
router.get("/:id", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const auctionId = String(req.params.id);
    await finalizeAuction(auctionId);

    const auction = await prisma.auction.findUnique({
      where: { id: auctionId },
      include: { ...auctionInclude, bids: { include: { bidder: { select: { id: true, name: true, avatar: true } } }, orderBy: { createdAt: "desc" }, take: 10 } },
    });
    if (!auction) { res.status(404).json({ success: false, message: "Phiên đấu giá không tìm thấy" }); return; }
    res.json({ success: true, data: formatAuctionSeller(auction) });
  } catch (err) { next(err); }
});

/**
 * @openapi
 * /api/auctions:
 *   post:
 *     tags: [Auctions]
 *     summary: Tạo phiên đấu giá mới
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/CreateAuctionBody'
 *     responses:
 *       201:
 *         description: Tạo thành công
 *       400:
 *         description: Validation error
 */
router.post("/", authenticate, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const sellerAccess = await ensureSellerForListing(req.user!.userId);
    if (!sellerAccess.ok) {
      res.status(sellerAccess.status).json({ success: false, message: sellerAccess.message, reputation: sellerAccess.reputation });
      return;
    }

    // Mở đấu giá cần gói Premium còn hạn (admin không bị giới hạn).
    if (!sellerAccess.isAdmin && !(await hasPremiumForAuction(sellerAccess.sellerId))) {
      res.status(403).json({ success: false, message: PREMIUM_REQUIRED_MESSAGE, code: "PREMIUM_REQUIRED" });
      return;
    }

    if (!sellerAccess.isAdmin) {
      const usedThisMonth = await countMonthlyAuctions(sellerAccess.sellerId);
      if (usedThisMonth >= PREMIUM_MONTHLY_AUCTION_LIMIT) {
        res.status(403).json({
          success: false,
          code: "AUCTION_LIMIT_REACHED",
          message: `Gói Premium được mở tối đa ${PREMIUM_MONTHLY_AUCTION_LIMIT} phiên đấu giá mỗi tháng. Bạn đã dùng hết lượt tháng này.`,
          monthlyUsed: usedThisMonth,
          monthlyLimit: PREMIUM_MONTHLY_AUCTION_LIMIT,
        });
        return;
      }
    }

    const parsed = createAuctionSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, message: "Validation error", errors: parsed.error.flatten().fieldErrors }); return;
    }
    const { startPrice, startTime, endTime, productId, minIncrement } = parsed.data;

    if (new Date(endTime) <= new Date(startTime)) {
      res.status(400).json({ success: false, message: "Thời gian kết thúc phải sau thời gian bắt đầu" }); return;
    }

    if (!sellerAccess.isAdmin) {
      const hours = (new Date(endTime).getTime() - new Date(startTime).getTime()) / 3600000;
      if (hours < 0.5 || hours > AUCTION_MAX_HOURS) {
        res.status(400).json({ success: false, message: `Một phiên đấu giá kéo dài từ 30 phút đến ${AUCTION_MAX_HOURS} giờ.` });
        return;
      }
    }

    // Verify product belongs to this seller
    const product = await prisma.product.findUnique({ where: { id: productId } });
    if (!product) { res.status(404).json({ success: false, message: "Sản phẩm không tìm thấy" }); return; }
    if (product.sellerId !== sellerAccess.sellerId && !sellerAccess.isAdmin) {
      res.status(403).json({ success: false, message: "Sản phẩm không thuộc về bạn" }); return;
    }
    if (product.status !== "ACTIVE" || product.availabilityStatus !== "available") {
      res.status(409).json({
        success: false,
        message: "Chỉ sản phẩm đang available mới được tạo đấu giá",
        productStatus: product.status,
        availabilityStatus: product.availabilityStatus,
      });
      return;
    }

    const status: "LIVE" | "UPCOMING" = new Date(startTime) <= new Date() ? "LIVE" : "UPCOMING";

    // Mỗi món chỉ gắn với một phiên. Phiên cũ đã huỷ hoặc kết thúc mà không ai mua thì dùng lại để đấu giá lần nữa.
    const previous = await prisma.auction.findUnique({ where: { productId }, select: { id: true, status: true, winnerId: true } });
    if (previous && (previous.status === "LIVE" || previous.status === "UPCOMING")) {
      res.status(409).json({ success: false, message: "Món này đang có phiên đấu giá khác." });
      return;
    }
    if (previous?.winnerId) {
      res.status(409).json({ success: false, message: "Món này đã được bán qua đấu giá." });
      return;
    }

    const data = { productId, sellerId: sellerAccess.sellerId, startPrice, currentBid: startPrice, minIncrement, startTime: new Date(startTime), endTime: new Date(endTime), status };
    const auction = previous
      ? await prisma.$transaction(async (tx) => {
          await tx.bid.deleteMany({ where: { auctionId: previous.id } });
          return tx.auction.update({ where: { id: previous.id }, data: { ...data, winnerId: null, createdAt: new Date() }, include: auctionInclude });
        })
      : await prisma.auction.create({ data, include: auctionInclude });

    // Update product status to AUCTION
    await prisma.product.update({ where: { id: productId }, data: { status: "AUCTION", availabilityStatus: "held" } });

    res.status(201).json({ success: true, data: formatAuctionSeller(auction) });
  } catch (err) { next(err); }
});

router.post("/:id/close", authenticate, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const auctionId = String(req.params.id);
    const auction = await prisma.auction.findUnique({ where: { id: auctionId } });
    if (!auction) { res.status(404).json({ success: false, message: "Phiên đấu giá không tìm thấy" }); return; }
    const sellerAccess = await getSellerAccessContext(req.user!.userId);
    if (!sellerAccess || (auction.sellerId !== sellerAccess.sellerId && !sellerAccess.isAdmin)) {
      res.status(403).json({ success: false, message: "Không có quyền kết thúc phiên đấu giá này" });
      return;
    }
    // Người bán được chốt sớm khi đã có người ra giá (ưng giá rồi thì kết thúc luôn); chưa có ai ra giá thì dùng Huỷ phiên.
    if (auction.endTime > new Date()) {
      if (auction.status !== "LIVE") {
        res.status(409).json({ success: false, message: "Phiên chưa bắt đầu nên chưa thể chốt" });
        return;
      }
      // Có người ra giá: người dẫn đầu thắng. Chưa có ai: phiên kết thúc không người thắng, món về lại cửa hàng.
      await prisma.auction.update({ where: { id: auctionId }, data: { endTime: new Date() } });
    }

    const finalized = await finalizeAuction(auctionId);
    const data = await prisma.auction.findUnique({
      where: { id: finalized?.id ?? auctionId },
      include: auctionInclude,
    });

    res.json({ success: true, message: "Auction finalized", data: data ? formatAuctionSeller(data) : finalized });
  } catch (err) { next(err); }
});

/**
 * @openapi
 * /api/auctions/{id}/cancel:
 *   patch:
 *     tags: [Auctions]
 *     summary: Hủy phiên đấu giá
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: Hủy thành công
 */
router.patch("/:id/cancel", authenticate, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const auctionId = String(req.params.id);
    const sellerAccess = await getSellerAccessContext(req.user!.userId);
    if (!sellerAccess) {
      res.status(403).json({ success: false, message: "Không có quyền quản lý đấu giá" });
      return;
    }

    const auction = await prisma.auction.findUnique({ where: { id: auctionId } });
    if (!auction) { res.status(404).json({ success: false, message: "Phiên đấu giá không tìm thấy" }); return; }
    if (!sellerAccess.isAdmin && auction.sellerId !== sellerAccess.sellerId) {
      res.status(403).json({ success: false, message: "Không có quyền hủy phiên đấu giá này" }); return;
    }
    if (auction.status === "ENDED" || auction.status === "CANCELLED") {
      res.status(400).json({ success: false, message: "Phiên đấu giá đã kết thúc hoặc đã bị hủy" }); return;
    }
    const updated = await prisma.auction.update({ where: { id: auctionId }, data: { status: "CANCELLED" } });
    // Revert product status
    await prisma.product.update({ where: { id: auction.productId }, data: { status: "ACTIVE", availabilityStatus: "available" } });
    res.json({ success: true, message: "Phiên đấu giá đã bị hủy", data: updated });
  } catch (err) { next(err); }
});

export default router;
