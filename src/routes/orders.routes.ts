import { Router, Request, Response, NextFunction } from "express";
import { z } from "zod";
import { authenticate } from "../middleware/auth.middleware";
import { prisma } from "../lib/prisma";
import { uploadToSupabase } from "../lib/supabase-storage";
import { getPaymentProofUploadFile, PaymentProofUploadFiles, uploadPaymentProofImage } from "../middleware/upload.middleware";
import { getSellerAccessContext } from "../lib/seller-staff";
import { PLATFORM_BANK_ACCOUNT } from "../lib/seller-subscription";
import { calculateOrderFees } from "../lib/order-fees";

const router = Router();

// ─── Schemas ──────────────────────────────────────────────────────────────────

const updateStatusSchema = z.object({
  status: z.enum(["CONFIRMED", "SHIPPED", "DELIVERED", "COMPLETED", "CANCELLED"]),
  reason: z.string().trim().max(500).optional(),
});

const createOrderSchema = z.object({
  productId: z.string().min(1, "productId là bắt buộc"),
  receiverName: z.string().trim().min(2, "Tên người nhận là bắt buộc"),
  receiverPhone: z.string().trim().min(8, "Số điện thoại người nhận là bắt buộc"),
  shippingAddress: z.string().trim().min(5, "Địa chỉ nhận hàng là bắt buộc"),
  note: z.string().trim().optional(),
});

const orderInclude = {
  buyer: { select: { id: true, name: true, avatar: true, email: true, phone: true } },
  seller: { select: { id: true, name: true, avatar: true, email: true, phone: true } },
  product: { select: { id: true, title: true, images: true, category: true, price: true, status: true, availabilityStatus: true } },
  auction: { select: { id: true, currentBid: true, endTime: true } },
};

const releaseExpiredHoldForProduct = async (productId: string) => {
  const now = new Date();
  const expired = await prisma.productHold.findMany({
    where: { productId, status: "ACTIVE", expiresAt: { lte: now } },
    select: { id: true },
  });
  if (expired.length === 0) return;

  await prisma.$transaction([
    prisma.productHold.updateMany({
      where: { id: { in: expired.map((h) => h.id) } },
      data: { status: "EXPIRED" },
    }),
    prisma.product.updateMany({
      where: { id: productId, status: "ACTIVE", availabilityStatus: "held" },
      data: { availabilityStatus: "available" },
    }),
  ]);
};

const productIsBuyable = (
  product: { status: string; availabilityStatus: string },
  heldByCurrentUser = false
) =>
  product.status === "ACTIVE" &&
  (product.availabilityStatus === "available" ||
    (product.availabilityStatus === "held" && heldByCurrentUser));

const buildShippingSnapshot = (payload: z.infer<typeof createOrderSchema>) =>
  [
    `Người nhận: ${payload.receiverName}`,
    `SĐT: ${payload.receiverPhone}`,
    `Địa chỉ: ${payload.shippingAddress}`,
  ].join("\n");

const canTransitionOrder = (
  order: { buyerId: string; sellerId: string; status: string; paymentStatus: string },
  user: { userId: string; role: string; sellerId?: string },
  nextStatus: string
) => {
  if (user.role === "ADMIN") return true;
  if (order.sellerId === (user.sellerId ?? user.userId)) {
    return (
      (nextStatus === "CONFIRMED" && order.status === "PENDING") ||
      (nextStatus === "SHIPPED" && ["CONFIRMED", "PAID"].includes(order.status)) ||
      (nextStatus === "CANCELLED" && order.status === "PENDING" && order.paymentStatus !== "PAID")
    );
  }
  if (order.buyerId === user.userId) {
    return (
      (nextStatus === "CANCELLED" && order.status === "PENDING" && order.paymentStatus === "UNPAID") ||
      (nextStatus === "DELIVERED" && order.status === "SHIPPED") ||
      (nextStatus === "COMPLETED" && (order.status === "DELIVERED" || order.status === "SHIPPED"))
    );
  }
  return false;
};

/**
 * @openapi
 * /api/orders:
 *   get:
 *     tags: [Orders]
 *     summary: Lấy danh sách đơn hàng của user hiện tại
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: role
 *         schema: { type: string, enum: [buyer, seller], default: buyer }
 *       - in: query
 *         name: status
 *         schema: { type: string, enum: [PENDING, CONFIRMED, PAID, SHIPPED, DELIVERED, COMPLETED, CANCELLED, REFUNDED] }
 *       - in: query
 *         name: page
 *         schema: { type: integer, default: 1 }
 *       - in: query
 *         name: limit
 *         schema: { type: integer, default: 10 }
 *     responses:
 *       200:

 *         description: Danh sách đơn hàng
 */
router.get("/", authenticate, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const page = Math.max(1, parseInt(String(req.query.page || 1)));
    const limit = Math.min(50, parseInt(String(req.query.limit || 10)));
    const role = req.query.role || "buyer";
    const status = req.query.status as string | undefined;
    const sellerAccess = role === "seller" ? await getSellerAccessContext(req.user!.userId, "MANAGE_ORDERS") : null;

    if (role === "seller" && !sellerAccess) {
      res.status(403).json({ success: false, message: "Không có quyền quản lý đơn hàng" });
      return;
    }

    const where = {
      ...(role === "seller" ? { sellerId: sellerAccess!.sellerId } : { buyerId: req.user!.userId }),
      ...(status && { status: status as "PENDING" | "CONFIRMED" | "PAID" | "SHIPPED" | "DELIVERED" | "COMPLETED" | "CANCELLED" | "REFUNDED" }),
    };

    const [data, total] = await Promise.all([
      prisma.order.findMany({ where, include: orderInclude, skip: (page - 1) * limit, take: limit, orderBy: { createdAt: "desc" } }),
      prisma.order.count({ where }),
    ]);

    res.json({ success: true, data, meta: { total, page, limit, totalPages: Math.ceil(total / limit) } });
  } catch (err) { next(err); }
});

/**
 * @openapi
 * /api/orders:
 *   post:
 *     tags: [Orders]
 *     summary: Buyer mua ngay một sản phẩm 2hand
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [productId, receiverName, receiverPhone, shippingAddress]
 *             properties:
 *               productId:
 *                 type: string
 *               receiverName:
 *                 type: string
 *                 example: Nguyễn Văn A
 *               receiverPhone:
 *                 type: string
 *                 example: "0901234567"
 *               shippingAddress:
 *                 type: string
 *                 example: 12 Nguyễn Huệ, Quận 1, TP.HCM
 *               note:
 *                 type: string
 *                 nullable: true
 *                 example: Giao giờ hành chính
 */
router.post("/", authenticate, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const parsed = createOrderSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, message: "Validation error", errors: parsed.error.flatten().fieldErrors });
      return;
    }

    await releaseExpiredHoldForProduct(parsed.data.productId);

    const product = await prisma.product.findUnique({
      where: { id: parsed.data.productId },
      select: {
        id: true,
        sellerId: true,
        price: true,
        status: true,
        availabilityStatus: true,
      },
    });

    if (!product) {
      res.status(404).json({ success: false, message: "Sản phẩm không tìm thấy" });
      return;
    }

    if (product.sellerId === req.user!.userId) {
      res.status(400).json({ success: false, message: "Không thể mua sản phẩm của chính bạn" });
      return;
    }

    const activeUserHold =
      product.availabilityStatus === "held"
        ? await prisma.productHold.findFirst({
            where: {
              productId: product.id,
              userId: req.user!.userId,
              status: "ACTIVE",
              expiresAt: { gt: new Date() },
            },
            select: { id: true },
          })
        : null;

    if (!productIsBuyable(product, Boolean(activeUserHold))) {
      res.status(409).json({
        success: false,
        message: "Sản phẩm đã hết hàng hoặc không còn khả dụng",
        productStatus: product.status,
        availabilityStatus: product.availabilityStatus,
      });
      return;
    }

    const fees = calculateOrderFees(product.price);
    const order = await prisma.$transaction(async (tx) => {
      if (activeUserHold) {
        const convertedHold = await tx.productHold.updateMany({
          where: {
            id: activeUserHold.id,
            productId: product.id,
            userId: req.user!.userId,
            status: "ACTIVE",
            expiresAt: { gt: new Date() },
          },
          data: { status: "CONVERTED" },
        });
        if (convertedHold.count !== 1) return null;
      }

      const lockedProduct = await tx.product.updateMany({
        where: {
          id: product.id,
          status: "ACTIVE",
          availabilityStatus: activeUserHold ? "held" : "available",
        },
        data: {
          status: "SOLD",
          availabilityStatus: "sold",
        },
      });

      if (lockedProduct.count !== 1) return null;

      const created = await tx.order.create({
        data: {
          buyerId: req.user!.userId,
          sellerId: product.sellerId,
          productId: product.id,
          totalPrice: product.price,
          shippingFee: 0,
          ...fees,
          paymentStatus: "UNPAID",
          status: "PENDING",
          shippingAddress: buildShippingSnapshot(parsed.data),
          note: parsed.data.note,
        },
        include: orderInclude,
      });

      await tx.cartItem.deleteMany({
        where: {
          userId: req.user!.userId,
          productId: product.id,
        },
      });

      return created;
    });

    if (!order) {
      res.status(409).json({
        success: false,
        message: "Sản phẩm đã được người khác mua mất",
        availabilityStatus: "sold",
      });
      return;
    }

    res.status(201).json({
      success: true,
      message: "Đã tạo đơn hàng. Vui lòng chuyển khoản để admin xác nhận thanh toán.",
      data: order,
    });
  } catch (err) { next(err); }
});

/**
 * @openapi
 * /api/orders/{id}:
 *   get:
 *     tags: [Orders]
 *     summary: Lấy chi tiết đơn hàng
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: Chi tiết đơn hàng
 *       403:
 *         description: Không có quyền xem
 *       404:
 *         description: Không tìm thấy
 */
router.get("/payment-info", authenticate, (_req: Request, res: Response) => {
  res.json({
    success: true,
    data: {
      configured: Boolean(PLATFORM_BANK_ACCOUNT.accountNumber),
      bankName: PLATFORM_BANK_ACCOUNT.bankName,
      bankCode: PLATFORM_BANK_ACCOUNT.bankCode,
      accountNumber: PLATFORM_BANK_ACCOUNT.accountNumber,
      accountName: PLATFORM_BANK_ACCOUNT.accountName,
      memoPrefix: "RW",
    },
  });
});

router.get("/:id", authenticate, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const orderId = String(req.params.id);
    const order = await prisma.order.findUnique({ where: { id: orderId }, include: orderInclude });
    if (!order) { res.status(404).json({ success: false, message: "Đơn hàng không tìm thấy" }); return; }
    const sellerAccess = await getSellerAccessContext(req.user!.userId, "MANAGE_ORDERS");
    const canViewAsSeller = Boolean(sellerAccess && order.sellerId === sellerAccess.sellerId);
    if (order.buyerId !== req.user!.userId && !canViewAsSeller && req.user!.role !== "ADMIN") {
      res.status(403).json({ success: false, message: "Không có quyền xem đơn hàng này" }); return;
    }
    res.json({ success: true, data: order });
  } catch (err) { next(err); }
});

router.post("/:id/payment-proof", authenticate, uploadPaymentProofImage, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const orderId = String(req.params.id);
    const order = await prisma.order.findUnique({ where: { id: orderId } });
    if (!order) { res.status(404).json({ success: false, message: "Đơn hàng không tìm thấy" }); return; }
    if (order.buyerId !== req.user!.userId) {
      res.status(403).json({ success: false, message: "Chỉ buyer của đơn hàng mới được gửi chứng từ thanh toán" });
      return;
    }
    if (order.paymentStatus !== "UNPAID" || order.status !== "PENDING") {
      res.status(409).json({ success: false, message: "Đơn hàng này không còn chờ thanh toán" });
      return;
    }

    const proofFile = getPaymentProofUploadFile(req.files as PaymentProofUploadFiles | undefined);
    if (!proofFile) {
      res.status(400).json({ success: false, message: "Payment proof image is required" });
      return;
    }

    const proof = await uploadToSupabase(proofFile, "product-images", "payment-proofs");
    const updated = await prisma.order.update({
      where: { id: orderId },
      data: { qrCodeRef: proof.publicUrl || proof.path },
      include: orderInclude,
    });

    res.json({
      success: true,
      message: "Đã gửi chứng từ thanh toán. Admin sẽ xác nhận sau khi kiểm tra.",
      data: updated,
    });
  } catch (err) { next(err); }
});

/**
 * @openapi
 * /api/orders/{id}/status:
 *   patch:
 *     tags: [Orders]
 *     summary: Cập nhật trạng thái đơn hàng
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
 *             required: [status]
 *             properties:
 *               status:
 *                 type: string
 *                 enum: [CONFIRMED, SHIPPED, DELIVERED, COMPLETED, CANCELLED]
 *     responses:
 *       200:
 *         description: Cập nhật thành công
 */
router.patch("/:id/status", authenticate, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const orderId = String(req.params.id);
    const order = await prisma.order.findUnique({ where: { id: orderId } });
    if (!order) { res.status(404).json({ success: false, message: "Đơn hàng không tìm thấy" }); return; }

    const isBuyer = order.buyerId === req.user!.userId;
    const sellerAccess = await getSellerAccessContext(req.user!.userId, "MANAGE_ORDERS");
    const isSeller = Boolean(sellerAccess && order.sellerId === sellerAccess.sellerId);
    const isAdmin = req.user!.role === "ADMIN";

    if (!isBuyer && !isSeller && !isAdmin) {
      res.status(403).json({ success: false, message: "Không có quyền cập nhật đơn hàng này" }); return;
    }

    const parsed = updateStatusSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, message: "Trạng thái không hợp lệ" }); return;
    }

    const { status, reason } = parsed.data;
    if (!canTransitionOrder(order, { ...req.user!, sellerId: sellerAccess?.sellerId }, status)) {
      res.status(403).json({ success: false, message: "Không được phép chuyển đơn hàng sang trạng thái này" });
      return;
    }

    if (status === "CANCELLED" && isSeller && !isAdmin && (!reason || reason.length < 2)) {
      res.status(400).json({
        success: false,
        message: "Vui lòng nhập lý do hủy đơn hàng",
      });
      return;
    }

    const now = new Date();
    const timeFields = {
      ...(status === "SHIPPED" && { shippedAt: now }),
      ...((status === "DELIVERED" || status === "COMPLETED") && { deliveredAt: now }),
    };

    const cancelNote =
      status === "CANCELLED" && reason
        ? [order.note, `[Cancelled by ${isSeller && !isBuyer ? "seller" : "buyer"}]: ${reason}`]
            .filter(Boolean)
            .join("\n")
        : undefined;

    const updated = await prisma.order.update({
      where: { id: orderId },
      data: {
        status,
        ...timeFields,
        ...(cancelNote !== undefined ? { note: cancelNote } : {}),
      },
      include: orderInclude,
    });

    // Khi buyer xác nhận đã nhận hàng hoặc hoàn tất đơn → tăng totalSales cho seller.
    if ((status === "DELIVERED" || status === "COMPLETED") && order.status !== "DELIVERED" && order.status !== "COMPLETED") {
      await prisma.user.update({ where: { id: order.sellerId }, data: { totalSales: { increment: 1 } } });
      // Cập nhật product status sang SOLD
      if (order.productId) {
        await prisma.product.update({ where: { id: order.productId }, data: { status: "SOLD", availabilityStatus: "sold" } });
      }
    }

    if (status === "CANCELLED" && order.productId) {
      await prisma.product.update({
        where: { id: order.productId },
        data: { status: "ACTIVE", availabilityStatus: "available" },
      });
    }

    res.json({ success: true, message: "Cập nhật trạng thái thành công", data: updated });
  } catch (err) { next(err); }
});

export default router;
