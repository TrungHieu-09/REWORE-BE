import { Router, Request, Response, NextFunction } from "express";
import { z } from "zod";
import { PlatformFeedbackAuthorType } from ".prisma/client";
import { authenticate } from "../middleware/auth.middleware";
import { prisma } from "../lib/prisma";

const router = Router();

const createFeedbackSchema = z.object({
  rating: z.number().int().min(1, "Đánh giá tối thiểu 1 sao").max(5, "Đánh giá tối đa 5 sao"),
  comment: z
    .string()
    .trim()
    .min(10, "Nhận xét tối thiểu 10 ký tự")
    .max(1000, "Nhận xét tối đa 1000 ký tự"),
  authorName: z.string().trim().min(2).max(120).optional(),
  authorLabel: z.string().trim().min(2).max(120).optional(),
});

router.get("/public", async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const [items, allRatings] = await Promise.all([
      prisma.platformFeedback.findMany({
        where: { OR: [{ isPinned: true }, { status: "FEATURED" }] },
        orderBy: [{ isPinned: "desc" }, { createdAt: "desc" }],
        take: 20,
      }),
      prisma.platformFeedback.findMany({
        select: { rating: true, authorType: true },
      }),
    ]);

    const total = allRatings.length;
    const avgRating =
      total > 0 ? Number((allRatings.reduce((sum, x) => sum + x.rating, 0) / total).toFixed(1)) : 0;

    res.json({
      success: true,
      data: items,
      summary: {
        total,
        averageRating: avgRating,
        buyerCount: allRatings.filter((x) => x.authorType === "BUYER").length,
        sellerCount: allRatings.filter((x) => x.authorType === "SELLER").length,
      },
    });
  } catch (err) {
    next(err);
  }
});

router.use(authenticate);

router.get("/my", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const data = await prisma.platformFeedback.findMany({
      where: { userId: req.user!.userId },
      orderBy: { createdAt: "desc" },
      take: 20,
    });
    res.json({ success: true, data });
  } catch (err) {
    next(err);
  }
});

router.post("/", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const parsed = createFeedbackSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        success: false,
        message: "Dữ liệu đánh giá chưa hợp lệ",
        errors: parsed.error.flatten().fieldErrors,
      });
      return;
    }

    const user = await prisma.user.findUnique({
      where: { id: req.user!.userId },
      select: {
        id: true,
        name: true,
        role: true,
        address: true,
        sellerProfile: { select: { shopName: true, status: true, subscriptionPlan: true } },
      },
    });

    if (!user) {
      res.status(404).json({ success: false, message: "Không tìm thấy tài khoản" });
      return;
    }

    const isSeller = user.role === "SELLER" || Boolean(user.sellerProfile?.status === "APPROVED");
    const authorType: PlatformFeedbackAuthorType = isSeller ? "SELLER" : "BUYER";
    const shopName = isSeller ? user.sellerProfile?.shopName || user.name : null;

    const resolvedName =
      parsed.data.authorName ||
      (isSeller ? `Chủ shop ${shopName}` : user.name);

    const resolvedLabel =
      parsed.data.authorLabel ||
      (isSeller
        ? `Chủ shop ${shopName}`
        : user.address?.trim() || "Khách mua 2hand");

    const created = await prisma.platformFeedback.create({
      data: {
        userId: user.id,
        authorType,
        authorName: resolvedName,
        authorLabel: resolvedLabel,
        shopName,
        rating: parsed.data.rating,
        comment: parsed.data.comment,
        status: "NEW",
        isPinned: false,
      },
    });

    res.status(201).json({
      success: true,
      message: "Cảm ơn bạn đã gửi đánh giá cho dự án REWORE!",
      data: created,
    });
  } catch (err) {
    next(err);
  }
});

export default router;
