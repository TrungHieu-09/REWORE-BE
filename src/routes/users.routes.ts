import { Router, Request, Response, NextFunction } from "express";
import { z } from "zod";
import { authenticate } from "../middleware/auth.middleware";
import { prisma } from "../lib/prisma";
import { isPremiumSellerSubscriptionActive } from "../lib/auction-eligibility";
import { uploadToSupabase } from "../lib/supabase-storage";
import { AvatarMediaUploadFiles, getAvatarUploadFile, uploadAvatarImage } from "../middleware/upload.middleware";

const router = Router();

const updateUserSchema = z.object({
  name: z.string().trim().min(2, "Tên tối thiểu 2 ký tự").max(80).optional(),
  // null hoặc chuỗi rỗng = xoá thông tin đó
  bio: z.string().trim().max(300, "Giới thiệu tối đa 300 ký tự").nullable().optional(),
  phone: z.string().trim().max(20, "Số điện thoại quá dài").nullable().optional(),
  address: z.string().trim().max(300, "Địa chỉ quá dài").nullable().optional(),
  avatar: z.string().trim().nullable().optional(),
});

const userSelect = {
  id: true, email: true, name: true, avatar: true, bio: true,
  phone: true, address: true, role: true, reputation: true,
  totalSales: true, totalBids: true, isVerified: true, createdAt: true,
  sellerProfile: {
    select: {
      shopName: true,
      status: true,
      subscriptionPlan: true,
      subscriptionExpiresAt: true,
    },
  },
};

const formatPublicUser = <
  T extends {
    name: string;
    sellerProfile?: {
      shopName: string;
      status: string;
      subscriptionPlan: string;
      subscriptionExpiresAt: Date | null;
    } | null;
  }
>(
  user: T
) => {
  const sp = user.sellerProfile;
  const isApproved = sp?.status === "APPROVED";
  const isPremium = Boolean(isApproved && sp && isPremiumSellerSubscriptionActive(sp));
  return {
    ...user,
    shopName: isApproved ? sp!.shopName : null,
    isPremium,
  };
};

/**
 * @openapi
 * /api/users:
 *   get:
 *     tags: [Users]
 *     summary: Lấy danh sách người dùng
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: page
 *         schema: { type: integer, default: 1 }
 *       - in: query
 *         name: limit
 *         schema: { type: integer, default: 10 }
 *       - in: query
 *         name: search
 *         schema: { type: string }
 *         description: Tìm theo tên hoặc email
 *     responses:
 *       200:
 *         description: Danh sách users
 */
router.get("/", authenticate, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const page = Math.max(1, parseInt(String(req.query.page || 1)));
    const limit = Math.min(50, parseInt(String(req.query.limit || 10)));
    const search = req.query.search as string | undefined;

    const where = search
      ? { OR: [{ name: { contains: search, mode: "insensitive" as const } }, { email: { contains: search, mode: "insensitive" as const } }] }
      : {};

    const [data, total] = await Promise.all([
      prisma.user.findMany({ where, select: userSelect, skip: (page - 1) * limit, take: limit, orderBy: { createdAt: "desc" } }),
      prisma.user.count({ where }),
    ]);

    res.json({ success: true, data, meta: { total, page, limit, totalPages: Math.ceil(total / limit) } });
  } catch (err) { next(err); }
});

/**
 * @openapi
 * /api/users/{id}:
 *   get:
 *     tags: [Users]
 *     summary: Lấy thông tin profile của một user
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: User profile
 *       404:
 *         description: User không tìm thấy
 */
router.post("/me/avatar", authenticate, uploadAvatarImage, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const file = getAvatarUploadFile(req.files as AvatarMediaUploadFiles | undefined);
    if (!file) {
      res.status(400).json({ success: false, message: "Vui lòng chọn ảnh avatar" });
      return;
    }
    const uploaded = await uploadToSupabase(file, "product-images", `avatars/${req.user!.userId}`);
    const user = await prisma.user.update({
      where: { id: req.user!.userId },
      data: { avatar: uploaded.publicUrl },
      select: userSelect,
    });
    res.json({ success: true, message: "Đã cập nhật ảnh đại diện", data: formatPublicUser(user) });
  } catch (err) {
    next(err);
  }
});

router.delete("/me/avatar", authenticate, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const user = await prisma.user.update({
      where: { id: req.user!.userId },
      data: { avatar: null },
      select: userSelect,
    });
    res.json({ success: true, message: "Đã gỡ ảnh đại diện", data: formatPublicUser(user) });
  } catch (err) {
    next(err);
  }
});

router.get("/shops/public", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const limit = Math.min(20, Math.max(1, parseInt(String(req.query.limit || 8))));
    const sellers = await prisma.sellerProfile.findMany({
      where: {
        status: "APPROVED",
        user: { isBanned: false },
      },
      select: {
        id: true,
        shopName: true,
        subscriptionPlan: true,
        subscriptionExpiresAt: true,
        user: {
          select: {
            id: true,
            name: true,
            avatar: true,
            bio: true,
            reputation: true,
            totalSales: true,
            isVerified: true,
            products: {
              where: { status: { in: ["ACTIVE", "AUCTION"] } },
              select: { status: true, availabilityStatus: true },
            },
          },
        },
      },
      orderBy: [{ subscriptionPlan: "desc" }, { user: { totalSales: "desc" } }],
      take: limit,
    });

    const data = sellers.map((s) => {
      const activeListingsCount = s.user.products.filter(
        (p) => p.status === "ACTIVE" && p.availabilityStatus === "available"
      ).length;
      const upcomingDropsCount = s.user.products.filter(
        (p) => p.status === "ACTIVE" && p.availabilityStatus === "upcoming_drop"
      ).length;
      const liveAuctionsCount = s.user.products.filter((p) => p.status === "AUCTION").length;

      return {
        id: s.user.id,
        shopName: s.shopName,
        name: s.user.name,
        avatar: s.user.avatar,
        bio: s.user.bio,
        reputation: s.user.reputation,
        totalSales: s.user.totalSales,
        isVerified: s.user.isVerified,
        isPremium: isPremiumSellerSubscriptionActive({
          subscriptionPlan: s.subscriptionPlan,
          subscriptionExpiresAt: s.subscriptionExpiresAt,
        }),
        activeListingsCount,
        upcomingDropsCount,
        liveAuctionsCount,
        totalPublicItems: s.user.products.length,
      };
    });

    res.json({ success: true, data });
  } catch (err) {
    next(err);
  }
});

router.get("/:id", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const userId = String(req.params.id);
    const user = await prisma.user.findUnique({ where: { id: userId }, select: userSelect });
    if (!user) { res.status(404).json({ success: false, message: "User không tìm thấy" }); return; }
    res.json({ success: true, data: formatPublicUser(user) });
  } catch (err) { next(err); }
});

/**
 * @openapi
 * /api/users/{id}:
 *   put:
 *     tags: [Users]
 *     summary: Cập nhật profile của user
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               name: { type: string }
 *               bio: { type: string }
 *               phone: { type: string }
 *               address: { type: string }
 *               avatar: { type: string }
 *     responses:
 *       200:
 *         description: Cập nhật thành công
 *       403:
 *         description: Không có quyền
 */
router.put("/:id", authenticate, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const userId = String(req.params.id);
    if (req.user!.userId !== userId && req.user!.role !== "ADMIN") {
      res.status(403).json({ success: false, message: "Không có quyền cập nhật profile này" }); return;
    }
    const parsed = updateUserSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, message: "Validation error", errors: parsed.error.flatten().fieldErrors }); return;
    }
    const data = Object.fromEntries(
      Object.entries(parsed.data).map(([key, value]) => [key, value === "" ? null : value])
    );
    const user = await prisma.user.update({ where: { id: userId }, data, select: userSelect });
    res.json({ success: true, data: user });
  } catch (err) { next(err); }
});

// Tải ảnh đại diện (JPG/PNG/WEBP, tối đa 5MB) cho chính mình.
router.post("/me/avatar", authenticate, uploadAvatarImage, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const file = getAvatarUploadFile(req.files as Partial<Record<"avatar", Express.Multer.File[]>> | undefined);
    if (!file) {
      res.status(400).json({ success: false, message: "Vui lòng chọn ảnh đại diện" });
      return;
    }
    const uploaded = await uploadToSupabase(file, "product-images", `avatars/${req.user!.userId}`);
    const user = await prisma.user.update({
      where: { id: req.user!.userId },
      data: { avatar: uploaded.publicUrl || uploaded.path },
      select: userSelect,
    });
    res.json({ success: true, message: "Đã cập nhật ảnh đại diện", data: user });
  } catch (err) { next(err); }
});

// Xoá ảnh đại diện, quay về chữ cái đầu của tên.
router.delete("/me/avatar", authenticate, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const user = await prisma.user.update({ where: { id: req.user!.userId }, data: { avatar: null }, select: userSelect });
    res.json({ success: true, message: "Đã xoá ảnh đại diện", data: user });
  } catch (err) { next(err); }
});

/**
 * @openapi
 * /api/users/{id}:
 *   delete:
 *     tags: [Users]
 *     summary: Xóa tài khoản user (Admin only)
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: Xóa thành công
 *       403:
 *         description: Không có quyền
 */
router.delete("/:id", authenticate, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const userId = String(req.params.id);
    if (req.user!.role !== "ADMIN") {
      res.status(403).json({ success: false, message: "Chỉ Admin mới có quyền xóa user" }); return;
    }
    await prisma.user.delete({ where: { id: userId } });
    res.json({ success: true, message: `User ${userId} đã được xóa` });
  } catch (err) { next(err); }
});

export default router;
