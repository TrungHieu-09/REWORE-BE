import { Router, Request, Response, NextFunction } from "express";
import { z } from "zod";
import { authenticate, optionalAuthenticate } from "../middleware/auth.middleware";
import { prisma } from "../lib/prisma";
import { Prisma } from ".prisma/client";
import { removeSupabaseObjects, uploadToSupabase } from "../lib/supabase-storage";
import { getProductImageUploadFiles, ProductImageUploadFiles, uploadProductImages } from "../middleware/upload.middleware";
import { formatProductSeller, publicSellerSelect } from "../lib/public-seller";
import {
  FREE_MONTHLY_PRODUCT_LIMIT,
  isPremiumSellerSubscriptionActive,
  startOfCurrentMonth,
} from "../lib/auction-eligibility";
import { releaseExpiredHolds } from "../lib/product-hold";
import { MIN_REPUTATION_TO_SELL } from "../lib/reputation";
import { getSellerAccessContext } from "../lib/seller-staff";

const router = Router();

const CATEGORY_ALIASES: Record<string, string[]> = {
  jackets: ["Jackets", "Áo khoác"],
  "áo khoác": ["Jackets", "Áo khoác"],
  shirts: ["Shirts", "Áo"],
  áo: ["Shirts", "Áo"],
  dresses: ["Dresses", "Váy"],
  váy: ["Dresses", "Váy"],
  denim: ["Denim", "Quần"],
  quần: ["Denim", "Quần"],
  hoodies: ["Hoodies"],
  bags: ["Bags", "Túi"],
  túi: ["Bags", "Túi"],
  accessories: ["Accessories", "Giày", "Phụ kiện", "Vintage"],
  "phụ kiện": ["Accessories", "Giày", "Phụ kiện"],
  giày: ["Accessories", "Giày"],
};

const buildCategoryFilter = (rawCategory: string): Prisma.ProductWhereInput => {
  const trimmed = rawCategory.trim();
  const aliases = CATEGORY_ALIASES[trimmed.toLowerCase()];
  if (aliases) {
    return {
      OR: aliases.map((label) => ({
        category: { equals: label, mode: "insensitive" as const },
      })),
    };
  }
  return { category: { equals: trimmed, mode: "insensitive" } };
};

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

const MAX_PRODUCT_IMAGES = 10;

const resolveOrderedImages = (
  existingUrls: string[] | undefined,
  uploadedUrls: string[],
  imageOrder: string[] | undefined
): string[] => {
  if (imageOrder && imageOrder.length > 0) {
    const resolved: string[] = [];
    for (const token of imageOrder) {
      if (token.startsWith("url:")) {
        const url = token.slice(4).trim();
        if (url) resolved.push(url);
      } else if (token.startsWith("file:")) {
        const fileIndex = Number(token.slice(5));
        const url = Number.isInteger(fileIndex) ? uploadedUrls[fileIndex] : undefined;
        if (url) resolved.push(url);
      }
      if (resolved.length >= MAX_PRODUCT_IMAGES) break;
    }
    return resolved;
  }

  return [...(existingUrls ?? []), ...uploadedUrls].slice(0, MAX_PRODUCT_IMAGES);
};

const createProductSchema = z.object({
  title: z.string().min(3, "Tên sản phẩm tối thiểu 3 ký tự"),
  description: z.string().min(10, "Mô tả tối thiểu 10 ký tự"),
  price: z.coerce.number().positive("Giá phải là số dương"),
  category: z.string().min(1),
  condition: z.enum(["NEW", "LIKE_NEW", "GOOD", "FAIR", "POOR"]),
  quantity: z.coerce.number().int().refine((value) => value === 1, "Quantity must be 1 for second-hand products").optional().default(1),
  images: z.preprocess(parseOptionalStringArray, z.array(z.string()).optional().default([])),
  imageOrder: z.preprocess(parseOptionalStringArray, z.array(z.string()).optional()),
  brand: z.string().optional(),
  size: z.string().optional(),
  color: z.string().optional(),
  availabilityStatus: z.enum(["available", "upcoming_drop"]).optional().default("available"),
  tags: z.preprocess(parseOptionalStringArray, z.array(z.string()).optional().default([])),
});

const updateProductSchema = createProductSchema
  .omit({ quantity: true })
  .partial()
  .extend({
    status: z.enum(["ACTIVE", "INACTIVE"]).optional(),
  });

const productInclude = {
  seller: {
    select: publicSellerSelect,
  },
  auction: {
    select: {
      id: true,
      status: true,
      startPrice: true,
      currentBid: true,
      minIncrement: true,
      startTime: true,
      endTime: true,
      _count: { select: { bids: true } },
    },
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
    await releaseExpiredHolds();
    const page = Math.max(1, parseInt(String(req.query.page || 1)));
    const limit = Math.min(100, parseInt(String(req.query.limit || 12)));
    const { category, condition, minPrice, maxPrice, search, sellerId, sortBy, availabilityStatus } = req.query;
    const requestedSellerId = sellerId ? String(sellerId) : undefined;
    const requestedAvailability = availabilityStatus ? String(availabilityStatus).trim() : undefined;
    const validAvailability = ["available", "upcoming_drop", "held", "sold"].includes(
      requestedAvailability || ""
    )
      ? (requestedAvailability as "available" | "upcoming_drop" | "held" | "sold")
      : undefined;
    const sellerAccess = req.user && requestedSellerId
      ? (await getSellerAccessContext(req.user.userId, "VIEW_DASHBOARD")) ??
        (await getSellerAccessContext(req.user.userId, "MANAGE_PRODUCTS"))
      : null;
    const canViewSellerInventory = Boolean(
      requestedSellerId &&
      sellerAccess &&
      (sellerAccess.isAdmin || sellerAccess.sellerId === requestedSellerId)
    );

    const where: Prisma.ProductWhereInput = {
      ...(canViewSellerInventory ? {} : { status: { in: ["ACTIVE", "AUCTION"] } }),
      ...(category ? buildCategoryFilter(String(category)) : {}),
      ...(condition && { condition: condition as Prisma.EnumProductConditionFilter }),
      ...(validAvailability && { availabilityStatus: validAvailability }),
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

    const heldProductIds = data.filter((p) => p.availabilityStatus === "held").map((p) => p.id);
    const activeHolds = heldProductIds.length
      ? await prisma.productHold.findMany({
          where: {
            productId: { in: heldProductIds },
            status: "ACTIVE",
            expiresAt: { gt: new Date() },
          },
          select: { productId: true, userId: true, expiresAt: true },
        })
      : [];
    const holdByProductId = new Map(activeHolds.map((h) => [h.productId, h]));

    res.json({
      success: true,
      data: data.map((product) => {
        const activeHold = holdByProductId.get(product.id);
        return {
          ...formatProductSeller(product),
          hold: activeHold
            ? {
                expiresAt: activeHold.expiresAt,
                heldByMe: Boolean(req.user && activeHold.userId === req.user.userId),
              }
            : null,
        };
      }),
      meta: { total, page, limit, totalPages: Math.ceil(total / limit) },
    });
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
    await releaseExpiredHolds(productId);
    const product = await prisma.product.findUnique({
      where: { id: productId },
      include: { ...productInclude, auction: true },
    });
    if (!product) { res.status(404).json({ success: false, message: "Sản phẩm không tìm thấy" }); return; }

    // Tăng view count
    await prisma.product.update({ where: { id: productId }, data: { viewCount: { increment: 1 } } });

    const activeHold = await prisma.productHold.findFirst({
      where: { productId, status: "ACTIVE", expiresAt: { gt: new Date() } },
      select: { expiresAt: true, userId: true },
    });

    res.json({
      success: true,
      data: {
        ...formatProductSeller(product),
        hold: activeHold
          ? {
              expiresAt: activeHold.expiresAt,
              heldByMe: Boolean(req.user && activeHold.userId === req.user.userId),
            }
          : null,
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
    const sellerAccess = await getSellerAccessContext(req.user!.userId, "MANAGE_PRODUCTS");
    if (!sellerAccess) {
      res.status(403).json({ success: false, message: "Không có quyền quản lý sản phẩm" });
      return;
    }

    const parsed = createProductSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, message: "Validation error", errors: parsed.error.flatten().fieldErrors }); return;
    }

    if (!sellerAccess.isAdmin) {
      const sellerUser = await prisma.user.findUnique({
        where: { id: sellerAccess.sellerId },
        select: { reputation: true },
      });
      if ((sellerUser?.reputation ?? 0) < MIN_REPUTATION_TO_SELL) {
        res.status(403).json({
          success: false,
          message: `Shop cần từ ${MIN_REPUTATION_TO_SELL} điểm uy tín trở lên mới được đăng bán sản phẩm`,
        });
        return;
      }
    }

    if (!sellerAccess.isAdmin && !isPremiumSellerSubscriptionActive(sellerAccess.sellerProfile ?? null)) {
      const usedThisMonth = await prisma.product.count({
        where: {
          sellerId: sellerAccess.sellerId,
          createdAt: { gte: startOfCurrentMonth() },
        },
      });

      if (usedThisMonth >= FREE_MONTHLY_PRODUCT_LIMIT) {
        res.status(403).json({
          success: false,
          message: `Gói Free được đăng tối đa ${FREE_MONTHLY_PRODUCT_LIMIT} sản phẩm mỗi tháng. Nâng cấp Premium để đăng không giới hạn.`,
          requiresPremium: true,
          currentPlan: sellerAccess.sellerProfile?.subscriptionPlan || "FREE",
          monthlyLimit: FREE_MONTHLY_PRODUCT_LIMIT,
          usedThisMonth,
        });
        return;
      }
    }

    const uploadedImages = (
      await Promise.all(
        productImageFiles.map(async (file) => {
          const uploaded = await uploadToSupabase(file, "product-images", "products");
          uploadedProductPaths.push(uploaded.path);
          return uploaded.publicUrl;
        })
      )
    ).filter((url): url is string => Boolean(url));

    const { imageOrder, images: existingUrls, ...productData } = parsed.data;
    const images = resolveOrderedImages(existingUrls, uploadedImages, imageOrder);

    const product = await prisma.product.create({
      data: { ...productData, images, sellerId: sellerAccess.sellerId },
      include: productInclude,
    });
    res.status(201).json({ success: true, data: formatProductSeller(product) });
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
    const sellerAccess = await getSellerAccessContext(req.user!.userId, "MANAGE_PRODUCTS");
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

    if (parsed.data.status && !["ACTIVE", "INACTIVE"].includes(existing.status)) {
      res.status(409).json({
        success: false,
        message: `Không thể đổi trạng thái sản phẩm đang ở trạng thái ${existing.status}`,
      });
      return;
    }

    if (
      parsed.data.availabilityStatus &&
      ["sold", "held"].includes(existing.availabilityStatus)
    ) {
      res.status(409).json({
        success: false,
        message: `Không thể đổi lịch Drop khi sản phẩm đang ở trạng thái ${existing.availabilityStatus}`,
      });
      return;
    }

    const uploadedImages = await Promise.all(
      productImageFiles.map(async (file) => {
        const uploaded = await uploadToSupabase(file, "product-images", "products");
        uploadedProductPaths.push(uploaded.path);
        return uploaded.publicUrl;
      })
    );

    const imageUrls = uploadedImages.filter((url): url is string => Boolean(url));
    const { imageOrder, images: existingUrls, ...productFields } = parsed.data;
    const nextImages =
      imageOrder?.length || imageUrls.length
        ? resolveOrderedImages(existingUrls, imageUrls, imageOrder)
        : existingUrls;

    const data = {
      ...productFields,
      ...(nextImages !== undefined ? { images: nextImages } : {}),
    };

    const product = await prisma.product.update({ where: { id: productId }, data, include: productInclude });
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
    const sellerAccess = await getSellerAccessContext(req.user!.userId, "MANAGE_PRODUCTS");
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

router.patch("/:id/release-hold", authenticate, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const productId = String(req.params.id);
    const sellerAccess =
      (await getSellerAccessContext(req.user!.userId, "MANAGE_PRODUCTS")) ??
      (await getSellerAccessContext(req.user!.userId, "MANAGE_ORDERS"));

    if (!sellerAccess) {
      res.status(403).json({ success: false, message: "Không có quyền giải phóng giữ chỗ sản phẩm" });
      return;
    }

    const existing = await prisma.product.findUnique({
      where: { id: productId },
      include: {
        auction: { select: { id: true, status: true } },
      },
    });

    if (!existing) {
      res.status(404).json({ success: false, message: "Sản phẩm không tìm thấy" });
      return;
    }

    if (!sellerAccess.isAdmin && existing.sellerId !== sellerAccess.sellerId) {
      res.status(403).json({ success: false, message: "Sản phẩm không thuộc về shop của bạn" });
      return;
    }

    if (existing.auction && ["LIVE", "UPCOMING"].includes(existing.auction.status)) {
      res.status(409).json({
        success: false,
        message: "Sản phẩm đang nằm trong phiên đấu giá hoạt động, hãy hủy đấu giá trước",
      });
      return;
    }

    const activeOrders = await prisma.order.findMany({
      where: {
        productId,
        status: { in: ["PENDING", "CONFIRMED", "PAID", "SHIPPED"] },
      },
      select: { id: true, status: true, paymentStatus: true, createdAt: true },
    });

    const activePaidOrConfirmedOrder = activeOrders.find(
      (o) => o.paymentStatus === "PAID" || o.status !== "PENDING"
    );
    if (activePaidOrConfirmedOrder) {
      res.status(409).json({
        success: false,
        message: "Sản phẩm đang gắn với đơn hàng đã xác nhận hoặc đã thanh toán",
      });
      return;
    }

    const holdThreshold = new Date(Date.now() - 15 * 60 * 1000);
    const activeFreshHold = activeOrders.find(
      (o) => o.status === "PENDING" && o.paymentStatus === "UNPAID" && o.createdAt > holdThreshold
    );
    if (activeFreshHold) {
      res.status(409).json({
        success: false,
        message: "Đơn hàng đang trong thời gian giữ chỗ 15 phút chờ thanh toán",
      });
      return;
    }

    const updated = await prisma.$transaction(async (tx) => {
      if (activeOrders.length > 0) {
        await tx.order.updateMany({
          where: {
            productId,
            status: "PENDING",
            paymentStatus: "UNPAID",
          },
          data: {
            status: "CANCELLED",
            note: "[Hold expired >15m]: Released by seller",
          },
        });
      }

      return tx.product.update({
        where: { id: productId },
        data: {
          status: "ACTIVE",
          availabilityStatus: "available",
        },
        include: productInclude,
      });
    });

    res.json({
      success: true,
      message: "Đã giải phóng giữ chỗ và đưa sản phẩm về ACTIVE",
      data: formatProductSeller(updated),
    });
  } catch (err) {
    next(err);
  }
});

export default router;
