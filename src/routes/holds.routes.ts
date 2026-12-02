import { Router, Request, Response, NextFunction } from "express";
import { z } from "zod";
import { authenticate } from "../middleware/auth.middleware";
import { prisma } from "../lib/prisma";
import {
  HOLD_DURATION_MINUTES,
  HOLD_MAX_ACTIVE,
  HOLD_MIN_REPUTATION,
  releaseExpiredHolds,
} from "../lib/product-hold";

const router = Router();

const createHoldSchema = z.object({
  productId: z.string().min(1),
});

router.post("/", authenticate, async (req: Request, res: Response, next: NextFunction) => {
  try {
    await releaseExpiredHolds();
    const parsed = createHoldSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, message: "Thiếu productId" });
      return;
    }

    const userId = req.user!.userId;
    const { productId } = parsed.data;

    const [user, product, activeCount, activeProductHold] = await Promise.all([
      prisma.user.findUnique({ where: { id: userId }, select: { id: true, reputation: true } }),
      prisma.product.findUnique({
        where: { id: productId },
        include: { seller: { include: { sellerProfile: { select: { shopName: true } } } } },
      }),
      prisma.productHold.count({ where: { userId, status: "ACTIVE", expiresAt: { gt: new Date() } } }),
      prisma.productHold.findFirst({
        where: { productId, status: "ACTIVE", expiresAt: { gt: new Date() } },
        select: { id: true, userId: true },
      }),
    ]);

    if (!user || !product) {
      res.status(404).json({ success: false, message: "Không tìm thấy sản phẩm" });
      return;
    }
    if (product.sellerId === userId) {
      res.status(400).json({ success: false, message: "Không thể giữ sản phẩm của chính bạn" });
      return;
    }
    if (user.reputation < HOLD_MIN_REPUTATION) {
      res.status(403).json({
        success: false,
        message: `Cần điểm uy tín tối thiểu ${HOLD_MIN_REPUTATION} để giữ hàng`,
      });
      return;
    }
    if (activeProductHold && activeProductHold.userId === userId) {
      res.status(409).json({ success: false, message: "Bạn đang giữ sản phẩm này rồi" });
      return;
    }
    if (product.availabilityStatus === "held" || activeProductHold) {
      res.status(409).json({
        success: false,
        message: "Sản phẩm này đang được người dùng khác giữ",
      });
      return;
    }
    if (product.status !== "ACTIVE" || product.availabilityStatus !== "available") {
      res.status(409).json({ success: false, message: "Sản phẩm hiện không sẵn sàng để giữ" });
      return;
    }
    if (activeCount >= HOLD_MAX_ACTIVE) {
      res.status(409).json({
        success: false,
        message: `Bạn chỉ được giữ tối đa ${HOLD_MAX_ACTIVE} món cùng lúc`,
      });
      return;
    }

    const now = new Date();
    const expiresAt = new Date(now.getTime() + HOLD_DURATION_MINUTES * 60 * 1000);

    const hold = await prisma.$transaction(async (tx) => {
      const concurrentActive = await tx.productHold.findFirst({
        where: { productId, status: "ACTIVE", expiresAt: { gt: now } },
        select: { id: true },
      });
      if (concurrentActive) return null;

      const locked = await tx.product.updateMany({
        where: { id: productId, status: "ACTIVE", availabilityStatus: "available" },
        data: { availabilityStatus: "held" },
      });
      if (locked.count !== 1) return null;

      const existingHold = await tx.productHold.findFirst({
        where: { productId },
        orderBy: { updatedAt: "desc" },
        select: { id: true },
      });

      const saved = existingHold
        ? await tx.productHold.update({
            where: { id: existingHold.id },
            data: { userId, status: "ACTIVE", expiresAt },
          })
        : await tx.productHold.create({
            data: { productId, userId, status: "ACTIVE", expiresAt },
          });
      return saved;
    });

    if (!hold) {
      res.status(409).json({
        success: false,
        message: "Sản phẩm này đang được người dùng khác giữ",
      });
      return;
    }

    res.status(201).json({
      success: true,
      message:
        HOLD_DURATION_MINUTES === 60
          ? "Đã giữ sản phẩm trong 1 giờ (60 phút)"
          : `Đã giữ sản phẩm trong ${HOLD_DURATION_MINUTES} phút`,
      data: {
        ...hold,
        product: {
          id: product.id,
          title: product.title,
          images: product.images,
          price: product.price,
          brand: product.brand,
          size: product.size,
          sellerId: product.sellerId,
          shopName: product.seller?.sellerProfile?.shopName ?? product.seller?.name ?? null,
        },
      },
    });
  } catch (err) {
    next(err);
  }
});

router.get("/my", authenticate, async (req: Request, res: Response, next: NextFunction) => {
  try {
    await releaseExpiredHolds();
    const holds = await prisma.productHold.findMany({
      where: {
        userId: req.user!.userId,
        status: "ACTIVE",
        expiresAt: { gt: new Date() },
      },
      include: {
        product: {
          select: {
            id: true,
            title: true,
            images: true,
            price: true,
            brand: true,
            size: true,
            sellerId: true,
            seller: {
              select: {
                name: true,
                sellerProfile: { select: { shopName: true } },
              },
            },
          },
        },
      },
      orderBy: { createdAt: "desc" },
    });

    const data = holds.map((h) => ({
      id: h.id,
      productId: h.productId,
      status: h.status,
      expiresAt: h.expiresAt,
      createdAt: h.createdAt,
      product: h.product
        ? {
            id: h.product.id,
            title: h.product.title,
            images: h.product.images,
            price: h.product.price,
            brand: h.product.brand,
            size: h.product.size,
            sellerId: h.product.sellerId,
            shopName: h.product.seller?.sellerProfile?.shopName ?? h.product.seller?.name ?? null,
          }
        : null,
    }));

    res.json({
      success: true,
      data,
      meta: {
        maxActive: HOLD_MAX_ACTIVE,
        durationMinutes: HOLD_DURATION_MINUTES,
        minReputation: HOLD_MIN_REPUTATION,
      },
    });
  } catch (err) {
    next(err);
  }
});

router.delete("/:id", authenticate, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const id = String(req.params.id);
    const hold = await prisma.productHold.findUnique({ where: { id } });
    if (!hold) {
      res.status(404).json({ success: false, message: "Không tìm thấy lượt giữ hàng" });
      return;
    }
    if (hold.userId !== req.user!.userId && req.user!.role !== "ADMIN") {
      res.status(403).json({ success: false, message: "Không có quyền hủy lượt giữ này" });
      return;
    }

    await prisma.$transaction([
      prisma.productHold.update({
        where: { id },
        data: { status: "RELEASED" },
      }),
      prisma.product.updateMany({
        where: { id: hold.productId, availabilityStatus: "held", status: "ACTIVE" },
        data: { availabilityStatus: "available" },
      }),
    ]);

    res.json({ success: true, message: "Đã hủy giữ hàng" });
  } catch (err) {
    next(err);
  }
});

export default router;
