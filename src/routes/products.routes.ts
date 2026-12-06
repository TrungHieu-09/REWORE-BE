import { Router, Request, Response, NextFunction } from "express";
import { chargeListingFee, getWalletSummary, listingFeeFor } from "../lib/wallet";
import { PLATFORM_FEE_PERCENT } from "../lib/platform-fee";
import { z } from "zod";
import { authenticate, optionalAuthenticate } from "../middleware/auth.middleware";
import { prisma } from "../lib/prisma";
import { Prisma } from ".prisma/client";
import { removeSupabaseObjects, uploadToSupabase } from "../lib/supabase-storage";
import { getProductImageUploadFiles, ProductImageUploadFiles, uploadProductImages } from "../middleware/upload.middleware";
import { formatProductSeller, publicSellerSelect } from "../lib/public-seller";
import { countMonthlyProducts, FREE_MONTHLY_PRODUCT_LIMIT, hasPremiumForAuction } from "../lib/subscription";
import { ensureSellerForListing, getSellerAccessContext } from "../lib/seller-access";

class InsufficientWalletError extends Error {}

const router = Router();

const parseOptionalStringArray = (value: unknown) => {
  if (value === undefined) return undefined;
  if (Array.isArray(value)) return value;
  if (typeof value !== "string") return value;

  const trimmed = value.trim();
  if (!trimmed) return [];

  try {
    const parsed = JSON.parse(trimmed);
    return Array.isArray(parsed) ? parsed : [trimmed];
  } catch {
    return trimmed.split(",").map((item) => item.trim()).filter(Boolean);
  }
};

const createProductSchema = z.object({
  title: z.string().min(3, "Tên sản phẩm tối thiểu 3 ký tự"),
  description: z.string().trim().default(""),
  price: z.coerce.number().positive("Giá phải là số dương"),
  category: z.string().min(1),
  condition: z.enum(["NEW", "LIKE_NEW", "GOOD", "FAIR", "POOR"]),
  quantity: z.coerce.number().int().refine((value) => value === 1, "Quantity must be 1 for second-hand products").optional().default(1),
  images: z.preprocess(parseOptionalStringArray, z.array(z.string()).optional().default([])),
  brand: z.string().optional(),
  size: z.string().optional(),
  color: z.string().optional(),
  tags: z.preprocess(parseOptionalStringArray, z.array(z.string()).optional().default([])),
});

const updateProductSchema = createProductSchema.omit({ quantity: true }).partial();

const productInclude = {
  seller: {
    select: publicSellerSelect,
  },
  _count: { select: { wishlistItems: true } },
};

/**
 * @openapi
 * /api/products:
 *   get:
 *     tags: [Products]
 *     summary: Lấy danh sách sản phẩm (có filter và phân trang)
 *     parameters:
 *       - in: query
 *         name: page
 *         schema: { type: integer, default: 1 }
 *       - in: query
 *         name: limit
 *         schema: { type: integer, default: 12 }
 *       - in: query
 *         name: category
 *         schema: { type: string }
 *       - in: query
 *         name: condition
 *         schema: { type: string, enum: [NEW, LIKE_NEW, GOOD, FAIR, POOR] }
 *       - in: query
 *         name: minPrice
 *         schema: { type: number }
 *       - in: query
 *         name: maxPrice
 *         schema: { type: number }
 *       - in: query
 *         name: search
 *         schema: { type: string }
 *       - in: query
 *         name: sellerId
 *         schema: { type: string }
 *       - in: query
 *         name: sortBy
 *         schema: { type: string, enum: [price_asc, price_desc, newest, popular] }
 *     responses:
 *       200:
 *         description: Danh sách sản phẩm
 */
router.get("/", optionalAuthenticate, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const page = Math.max(1, parseInt(String(req.query.page || 1)));
    const limit = Math.min(100, parseInt(String(req.query.limit || 12)));
    const { category, condition, minPrice, maxPrice, search, sellerId, sortBy } = req.query;
    const requestedSellerId = sellerId ? String(sellerId) : undefined;
    const sellerAccess = req.user && requestedSellerId
      ? (await getSellerAccessContext(req.user.userId)) ??
        (await getSellerAccessContext(req.user.userId))
      : null;
    const canViewSellerInventory = Boolean(
      requestedSellerId &&
      sellerAccess &&
      (sellerAccess.isAdmin || sellerAccess.sellerId === requestedSellerId)
    );

    const where: Prisma.ProductWhereInput = {
      ...(canViewSellerInventory ? {} : { status: { in: ["ACTIVE", "AUCTION"] } }),
      ...(category && { category: category as string }),
      ...(condition && { condition: condition as Prisma.EnumProductConditionFilter }),
      ...(requestedSellerId && { sellerId: requestedSellerId }),
      ...(minPrice || maxPrice ? { price: { ...(minPrice && { gte: Number(minPrice) }), ...(maxPrice && { lte: Number(maxPrice) }) } } : {}),
      ...(search && {
        OR: [
          { title: { contains: search as string, mode: "insensitive" } },
          { description: { contains: search as string, mode: "insensitive" } },
          { brand: { contains: search as string, mode: "insensitive" } },
        ],
      }),
    };

    const orderBy: Prisma.ProductOrderByWithRelationInput =
      sortBy === "price_asc" ? { price: "asc" }
      : sortBy === "price_desc" ? { price: "desc" }
      : sortBy === "popular" ? { viewCount: "desc" }
      : { createdAt: "desc" };

    const [data, total] = await Promise.all([
      prisma.product.findMany({ where, include: productInclude, skip: (page - 1) * limit, take: limit, orderBy }),
      prisma.product.count({ where }),
    ]);

    res.json({ success: true, data: data.map(formatProductSeller), meta: { total, page, limit, totalPages: Math.ceil(total / limit) } });
  } catch (err) { next(err); }
});

/**
 * @openapi
 * /api/products/{id}:
 *   get:
 *     tags: [Products]
 *     summary: Lấy chi tiết một sản phẩm
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: Chi tiết sản phẩm
 *       404:
 *         description: Không tìm thấy
 */
router.get("/:id", optionalAuthenticate, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const productId = String(req.params.id);
    const product = await prisma.product.findUnique({
      where: { id: productId },
      include: { ...productInclude, auction: true },
    });
    if (!product) { res.status(404).json({ success: false, message: "Sản phẩm không tìm thấy" }); return; }

    // Món chưa được duyệt, bị từ chối, bị ẩn... chỉ chủ shop và admin xem được.
    if (!["ACTIVE", "AUCTION", "SOLD"].includes(product.status)) {
      const isOwner = req.user?.userId === product.sellerId;
      if (!isOwner && req.user?.role !== "ADMIN") {
        res.status(404).json({ success: false, message: "Sản phẩm không tìm thấy" });
        return;
      }
    }

    // Tăng view count
    await prisma.product.update({ where: { id: productId }, data: { viewCount: { increment: 1 } } });

    const activeHold =
      product.availabilityStatus === "held"
        ? await prisma.productHold.findFirst({
            where: { productId, status: "ACTIVE", expiresAt: { gt: new Date() } },
            select: { userId: true, expiresAt: true },
          })
        : null;

    res.json({
      success: true,
      data: {
        ...formatProductSeller(product),
        hold: activeHold ? { expiresAt: activeHold.expiresAt, heldByMe: activeHold.userId === req.user?.userId } : null,
      },
    });
  } catch (err) { next(err); }
});

/**
 * @openapi
 * /api/products:
 *   post:
 *     tags: [Products]
 *     summary: Tạo sản phẩm mới
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/CreateProductBody'
 *     responses:
 *       201:
 *         description: Tạo thành công
 *       400:
 *         description: Validation error
 */
router.post("/", authenticate, uploadProductImages, async (req: Request, res: Response, next: NextFunction) => {
  const productImageFiles = getProductImageUploadFiles(req.files as ProductImageUploadFiles | undefined);
  const uploadedProductPaths: string[] = [];

  try {
    const sellerAccess = await ensureSellerForListing(req.user!.userId);
    if (!sellerAccess.ok) {
      res.status(sellerAccess.status).json({ success: false, message: sellerAccess.message, reputation: sellerAccess.reputation });
      return;
    }

    const parsed = createProductSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, message: "Validation error", errors: parsed.error.flatten().fieldErrors }); return;
    }

    if (!sellerAccess.isAdmin) {
      const bank = await prisma.sellerProfile.findUnique({
        where: { userId: sellerAccess.sellerId },
        select: { bankName: true, bankAccountNumber: true, bankAccountName: true },
      });
      if (!bank?.bankName?.trim() || !bank.bankAccountNumber?.trim() || !bank.bankAccountName?.trim()) {
        res.status(400).json({
          success: false,
          code: "BANK_INFO_REQUIRED",
          message: "Bạn cần cập nhật tài khoản ngân hàng nhận tiền trước khi đăng bán để người mua chuyển khoản trực tiếp cho bạn.",
        });
        return;
      }
      if (!(await hasPremiumForAuction(sellerAccess.sellerId))) {
        const usedThisMonth = await countMonthlyProducts(sellerAccess.sellerId);
        if (usedThisMonth >= FREE_MONTHLY_PRODUCT_LIMIT) {
          res.status(403).json({
            success: false,
            code: "FREE_LIMIT_REACHED",
            message: `Gói FREE được đăng tối đa ${FREE_MONTHLY_PRODUCT_LIMIT} sản phẩm mỗi tháng. Nâng cấp Premium để đăng không giới hạn.`,
            monthlyUsed: usedThisMonth,
            monthlyLimit: FREE_MONTHLY_PRODUCT_LIMIT,
          });
          return;
        }
      }
    }

    const uploadedImages = await Promise.all(
      productImageFiles.map(async (file) => {
        const uploaded = await uploadToSupabase(file, "product-images", "products");
        uploadedProductPaths.push(uploaded.path);
        return uploaded.publicUrl;
      })
    );

    const images = [
      ...parsed.data.images,
      ...uploadedImages.filter((url): url is string => Boolean(url)),
    ];

    // Người dùng thường (role BUYER) đăng bán thì chờ admin duyệt; seller do admin cấp và admin đăng thẳng lên cửa hàng.
    const needsReview = req.user!.role === "BUYER";
    // Phí sàn trừ vào ví lúc đăng; ví không đủ thì không đăng được. Admin đăng hộ thì không mất phí.
    const fee = sellerAccess.isAdmin ? 0 : listingFeeFor(parsed.data.price);
    const created = await prisma.$transaction(async (tx) => {
      const product = await tx.product.create({
        data: { ...parsed.data, images, sellerId: sellerAccess.sellerId, status: needsReview ? "PENDING_REVIEW" : "ACTIVE" },
        include: productInclude,
      });
      const charged = await chargeListingFee(tx, sellerAccess.sellerId, product.id, fee, product.title);
      if (!charged) throw new InsufficientWalletError();
      return product;
    }).catch((err) => {
      if (err instanceof InsufficientWalletError) return null;
      throw err;
    });
    if (!created) {
      await removeSupabaseObjects("product-images", uploadedProductPaths);
      const summary = await getWalletSummary(sellerAccess.sellerId, 0);
      res.status(402).json({
        success: false,
        code: "WALLET_INSUFFICIENT",
        message: `Ví không đủ để trả phí sàn ${PLATFORM_FEE_PERCENT}% (${fee.toLocaleString("vi-VN")}₫). Hãy nạp thêm tiền vào ví.`,
        fee,
        balance: summary.balance,
      });
      return;
    }
    res.status(201).json({ success: true, data: formatProductSeller(created), fee });
  } catch (err) {
    await removeSupabaseObjects("product-images", uploadedProductPaths);
    next(err);
  }
});

/**
 * @openapi
 * /api/products/{id}:
 *   put:
 *     tags: [Products]
 *     summary: Cập nhật sản phẩm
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
 *             $ref: '#/components/schemas/CreateProductBody'
 *     responses:
 *       200:
 *         description: Cập nhật thành công
 *       403:
 *         description: Không phải chủ sản phẩm
 */
router.put("/:id", authenticate, uploadProductImages, async (req: Request, res: Response, next: NextFunction) => {
  const productImageFiles = getProductImageUploadFiles(req.files as ProductImageUploadFiles | undefined);
  const uploadedProductPaths: string[] = [];

  try {
    const productId = String(req.params.id);
    const sellerAccess = await getSellerAccessContext(req.user!.userId);
    if (!sellerAccess) {
      res.status(403).json({ success: false, message: "Không có quyền quản lý sản phẩm" });
      return;
    }

    const existing = await prisma.product.findUnique({ where: { id: productId } });
    if (!existing) { res.status(404).json({ success: false, message: "Sản phẩm không tìm thấy" }); return; }
    if (!sellerAccess.isAdmin && existing.sellerId !== sellerAccess.sellerId) {
      res.status(403).json({ success: false, message: "Không có quyền sửa sản phẩm này" }); return;
    }
    const parsed = updateProductSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, message: "Validation error", errors: parsed.error.flatten().fieldErrors }); return;
    }

    const uploadedImages = await Promise.all(
      productImageFiles.map(async (file) => {
        const uploaded = await uploadToSupabase(file, "product-images", "products");
        uploadedProductPaths.push(uploaded.path);
        return uploaded.publicUrl;
      })
    );

    const imageUrls = uploadedImages.filter((url): url is string => Boolean(url));
    const data = {
      ...parsed.data,
      ...(imageUrls.length ? { images: [...(parsed.data.images ?? []), ...imageUrls] } : {}),
    };

    // Người bán thường sửa nội dung món đồ (không phải chỉ đổi giá) thì phải được duyệt lại.
    const onlyPrice = Object.keys(parsed.data).every((key) => key === "price") && imageUrls.length === 0;
    const reReview =
      req.user!.role === "BUYER" && !sellerAccess.isAdmin && !onlyPrice && ["ACTIVE", "REJECTED"].includes(existing.status);
    const product = await prisma.product.update({
      where: { id: productId },
      data: reReview ? { ...data, status: "PENDING_REVIEW", reviewNote: null } : data,
      include: productInclude,
    });
    res.json({ success: true, data: formatProductSeller(product) });
  } catch (err) {
    await removeSupabaseObjects("product-images", uploadedProductPaths);
    next(err);
  }
});

/**
 * @openapi
 * /api/products/{id}:
 *   delete:
 *     tags: [Products]
 *     summary: Xóa sản phẩm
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
 */
router.delete("/:id", authenticate, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const productId = String(req.params.id);
    const sellerAccess = await getSellerAccessContext(req.user!.userId);
    if (!sellerAccess) {
      res.status(403).json({ success: false, message: "Không có quyền quản lý sản phẩm" });
      return;
    }

    const existing = await prisma.product.findUnique({ where: { id: productId } });
    if (!existing) { res.status(404).json({ success: false, message: "Sản phẩm không tìm thấy" }); return; }
    if (!sellerAccess.isAdmin && existing.sellerId !== sellerAccess.sellerId) {
      res.status(403).json({ success: false, message: "Không có quyền xóa sản phẩm này" }); return;
    }
    await prisma.product.delete({ where: { id: productId } });
    res.json({ success: true, message: "Sản phẩm đã được xóa" });
  } catch (err) { next(err); }
});

export default router;
