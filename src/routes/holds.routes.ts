import { Router, Request, Response, NextFunction } from "express";
import { z } from "zod";
import { authenticate, blockSellerBuying } from "../middleware/auth.middleware";
import { prisma } from "../lib/prisma";
import { expireHolds, HOLD_CONFIG } from "../lib/holds";
import { getBuyBlockMessage } from "../lib/reputation";

const router = Router();
router.use(authenticate);

const createHoldSchema = z.object({ productId: z.string().min(1, "productId là bắt buộc") });

const holdInclude = {
  product: {
    select: {
      id: true,
      title: true,
      images: true,
      price: true,
      brand: true,
      size: true,
      status: true,
      availabilityStatus: true,
      sellerId: true,
      seller: { select: { id: true, name: true, sellerProfile: { select: { shopName: true } } } },
    },
  },
};

const formatHold = (hold: { id: string; productId: string; expiresAt: Date; createdAt: Date; status: string; product: any }) => ({
  id: hold.id,
  productId: hold.productId,
  status: hold.status,
  expiresAt: hold.expiresAt,
  createdAt: hold.createdAt,
  product: hold.product
    ? {
        id: hold.product.id,
        title: hold.product.title,
        images: hold.product.images,
        price: hold.product.price,
        brand: hold.product.brand,
        size: hold.product.size,
        sellerId: hold.product.sellerId,
        shopName: hold.product.seller?.sellerProfile?.shopName ?? hold.product.seller?.name ?? null,
      }
    : null,
});

// Giữ hàng một sản phẩm trong HOLD_DURATION_MINUTES phút.
router.post("/", blockSellerBuying, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const parsed = createHoldSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, message: "Validation error", errors: parsed.error.flatten().fieldErrors });
      return;
    }

    await expireHolds();

    const userId = req.user!.userId;
    const blockMessage = await getBuyBlockMessage(userId, "hold");
    if (blockMessage) {
      res.status(403).json({ success: false, message: blockMessage });
      return;
    }

    const me = await prisma.user.findUnique({ where: { id: userId }, select: { reputation: true, role: true } });
    if (me && me.role !== "ADMIN" && me.reputation < HOLD_CONFIG.minReputation) {
      res.status(403).json({
        success: false,
        reason: "LOW_REPUTATION",
        message: `Điểm uy tín của bạn (${me.reputation}) thấp hơn mức tối thiểu ${HOLD_CONFIG.minReputation} để giữ hàng.`,
      });
      return;
    }

    const product = await prisma.product.findUnique({
      where: { id: parsed.data.productId },
      select: { id: true, sellerId: true, status: true, availabilityStatus: true },
    });
    if (!product) {
      res.status(404).json({ success: false, message: "Sản phẩm không tìm thấy" });
      return;
    }
    if (product.sellerId === userId) {
      res.status(400).json({ success: false, message: "Không thể giữ sản phẩm của chính bạn" });
      return;
    }

    const alreadyMine = await prisma.productHold.findFirst({
      where: { productId: product.id, userId, status: "ACTIVE" },
      select: { id: true },
    });
    if (alreadyMine) {
      res.status(409).json({ success: false, reason: "ALREADY_HELD", message: "Bạn đang giữ sản phẩm này rồi" });
      return;
    }

    if (product.availabilityStatus === "held") {
      res.status(409).json({ success: false, reason: "HELD_BY_OTHER", message: "Sản phẩm này đang được người khác giữ" });
      return;
    }
    if (product.status !== "ACTIVE" || product.availabilityStatus !== "available") {
      res.status(409).json({ success: false, message: "Sản phẩm không còn khả dụng để giữ" });
      return;
    }

    const activeCount = await prisma.productHold.count({ where: { userId, status: "ACTIVE" } });
    if (activeCount >= HOLD_CONFIG.maxActive) {
      res.status(409).json({
        success: false,
        reason: "LIMIT_EXCEEDED",
        message: `Bạn đang giữ tối đa ${HOLD_CONFIG.maxActive} món. Hãy hoàn tất mua hoặc huỷ giữ trước khi giữ món mới.`,
      });
      return;
    }

    const hold = await prisma.$transaction(async (tx) => {
      const locked = await tx.product.updateMany({
        where: { id: product.id, status: "ACTIVE", availabilityStatus: "available" },
        data: { availabilityStatus: "held" },
      });
      if (locked.count !== 1) return null;

      return tx.productHold.create({
        data: {
          productId: product.id,
          userId,
          expiresAt: new Date(Date.now() + HOLD_CONFIG.durationMinutes * 60 * 1000),
        },
        include: holdInclude,
      });
    });

    if (!hold) {
      res.status(409).json({ success: false, reason: "HELD_BY_OTHER", message: "Sản phẩm vừa được người khác giữ hoặc mua" });
      return;
    }

    res.status(201).json({
      success: true,
      message: `Đã giữ hàng. Bạn có ${HOLD_CONFIG.durationMinutes} phút để thanh toán, quá hạn sẽ bị trừ 5 điểm uy tín và món được mở lại cho người khác.`,
      data: formatHold(hold),
    });
  } catch (err) {
    next(err);
  }
});

// Các lượt giữ đang hiệu lực của tôi.
router.get("/my", async (req: Request, res: Response, next: NextFunction) => {
  try {
    await expireHolds();

    const holds = await prisma.productHold.findMany({
      where: { userId: req.user!.userId, status: "ACTIVE" },
      orderBy: { expiresAt: "asc" },
      include: holdInclude,
    });

    const pendingOrders = holds.length
      ? await prisma.order.findMany({
          where: { buyerId: req.user!.userId, productId: { in: holds.map((hold) => hold.productId) }, status: "PENDING" },
          select: { id: true, productId: true, buyerMarkedPaidAt: true },
        })
      : [];
    res.json({
      success: true,
      data: holds.map((hold) => {
        const order = pendingOrders.find((item) => item.productId === hold.productId);
        return { ...formatHold(hold), orderId: order?.id ?? null, buyerMarkedPaid: Boolean(order?.buyerMarkedPaidAt) };
      }),
      meta: { maxActive: HOLD_CONFIG.maxActive, durationMinutes: HOLD_CONFIG.durationMinutes, minReputation: HOLD_CONFIG.minReputation },
    });
  } catch (err) {
    next(err);
  }
});

// Huỷ giữ: mở lại sản phẩm, không bị trừ điểm.
router.delete("/:id", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const holdId = String(req.params.id);
    const hold = await prisma.productHold.findUnique({ where: { id: holdId } });
    if (!hold || hold.userId !== req.user!.userId) {
      res.status(404).json({ success: false, message: "Không tìm thấy lượt giữ hàng" });
      return;
    }
    if (hold.status !== "ACTIVE") {
      res.status(409).json({ success: false, message: "Lượt giữ này không còn hiệu lực" });
      return;
    }

    const pendingOrder = await prisma.order.findFirst({ where: { productId: hold.productId, buyerId: hold.userId, status: "PENDING" }, select: { id: true } });
    if (pendingOrder) {
      res.status(409).json({ success: false, message: "Bạn đã đặt đơn cho món này. Hãy huỷ đơn ở mục Đơn mua của tôi." });
      return;
    }

    await prisma.$transaction(async (tx) => {
      const released = await tx.productHold.updateMany({ where: { id: holdId, status: "ACTIVE" }, data: { status: "RELEASED" } });
      if (released.count !== 1) return;
      await tx.product.updateMany({
        where: { id: hold.productId, availabilityStatus: "held" },
        data: { availabilityStatus: "available" },
      });
    });

    res.json({ success: true, message: "Đã huỷ giữ hàng, bạn không bị trừ điểm." });
  } catch (err) {
    next(err);
  }
});

export default router;
