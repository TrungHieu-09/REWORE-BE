import { Router, Request, Response, NextFunction } from "express";
import { bankCodeFromName, vietQrUrl } from "../lib/banks";
import { z } from "zod";
import { authenticate, blockSellerBuying } from "../middleware/auth.middleware";
import { notify } from "../lib/notifications";
import { prisma } from "../lib/prisma";
import { uploadToSupabase } from "../lib/supabase-storage";
import { getPaymentProofUploadFile, PaymentProofUploadFiles, uploadPaymentProofImage } from "../middleware/upload.middleware";
import { getSellerAccessContext } from "../lib/seller-access";

import { expireHolds } from "../lib/holds";
import { applyReputation, getBuyBlockMessage } from "../lib/reputation";

const router = Router();

// ─── Schemas ──────────────────────────────────────────────────────────────────

const updateStatusSchema = z.object({
  status: z.enum(["CONFIRMED", "SHIPPED", "DELIVERED", "COMPLETED", "CANCELLED"]),
});

const shippingFieldsSchema = z.object({
  receiverName: z.string().trim().min(2, "Tên người nhận là bắt buộc"),
  receiverPhone: z.string().trim().min(8, "Số điện thoại người nhận là bắt buộc"),
  shippingAddress: z.string().trim().min(1, "Địa chỉ nhận hàng là bắt buộc"),
  note: z.string().trim().optional(),
});

const createOrderSchema = shippingFieldsSchema.extend({
  productId: z.string().min(1, "productId là bắt buộc"),
});

const orderInclude = {
  buyer: { select: { id: true, name: true, avatar: true, email: true, phone: true } },
  seller: {
    select: {
      id: true,
      name: true,
      avatar: true,
      email: true,
      phone: true,
      sellerProfile: { select: { shopName: true } },
    },
  },
  product: {
    select: {
      id: true,
      title: true,
      images: true,
      category: true,
      price: true,
      brand: true,
      size: true,
      status: true,
      availabilityStatus: true,
    },
  },
  auction: { select: { id: true, currentBid: true, endTime: true } },
};

const productIsBuyable = (product: { status: string; availabilityStatus: string }) =>
  product.status === "ACTIVE" && product.availabilityStatus === "available";

const buildShippingSnapshot = (payload: z.infer<typeof shippingFieldsSchema>) =>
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
      (nextStatus === "CANCELLED" && ["PENDING", "CONFIRMED", "PAID"].includes(order.status))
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
    const sellerAccess = role === "seller" ? await getSellerAccessContext(req.user!.userId) : null;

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
router.post("/", authenticate, blockSellerBuying, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const parsed = createOrderSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, message: "Validation error", errors: parsed.error.flatten().fieldErrors });
      return;
    }

    const blockMessage = await getBuyBlockMessage(req.user!.userId);
    if (blockMessage) {
      res.status(403).json({ success: false, message: blockMessage });
      return;
    }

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

    // Người đang giữ hàng được mua món đã giữ; người khác bị chặn vì sản phẩm ở trạng thái "held".
    await expireHolds();
    const myHold = await prisma.productHold.findFirst({
      where: { productId: product.id, userId: req.user!.userId, status: "ACTIVE", expiresAt: { gt: new Date() } },
      select: { id: true },
    });
    const holdPurchase = Boolean(myHold) && product.status === "ACTIVE" && product.availabilityStatus === "held";

    if (!productIsBuyable(product) && !holdPurchase) {
      res.status(409).json({
        success: false,
        message: "Sản phẩm đã hết hàng hoặc không còn khả dụng",
        productStatus: product.status,
        availabilityStatus: product.availabilityStatus,
      });
      return;
    }

    const order = await prisma.$transaction(async (tx) => {
      const lockedProduct = await tx.product.updateMany({
        where: {
          id: product.id,
          status: "ACTIVE",
          availabilityStatus: holdPurchase ? "held" : "available",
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
          // Người mua chuyển tiền thẳng cho seller; sàn không giữ tiền nên không có khoản phí hay chuyển tiền theo đơn.
          platformFeeRate: 0,
          platformFeeAmount: 0,
          sellerPayoutAmount: product.price,
          payoutPaidAt: new Date(),
          shippingFee: 0,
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

    void notify({
      userId: order.sellerId,
      type: "ORDER_NEW",
      title: "Có đơn hàng mới",
      body: `${order.product?.title ?? "Sản phẩm"} · chờ người mua chuyển khoản`,
      link: "/seller/orders",
    });
    res.status(201).json({
      success: true,
      message: "Đã tạo đơn hàng. Vui lòng chuyển khoản cho người bán, người bán sẽ xác nhận khi nhận được tiền.",
      data: order,
    });
  } catch (err) { next(err); }
});

// Thông tin tài khoản nhận tiền của sàn để người mua chuyển khoản. Nội dung chuyển khoản: RW-<8 ký tự cuối mã đơn>.
router.get("/payment-info", authenticate, (_req: Request, res: Response) => {
  const bankName = process.env.PLATFORM_BANK_NAME?.trim() || "";
  const accountNumber = process.env.PLATFORM_BANK_ACCOUNT_NUMBER?.trim() || "";
  const accountName = process.env.PLATFORM_BANK_ACCOUNT_NAME?.trim() || "";
  const bankCode = process.env.PLATFORM_BANK_CODE?.trim() || "";

  res.json({
    success: true,
    data: {
      configured: Boolean(bankName && accountNumber && accountName),
      bankName,
      bankCode,
      accountNumber,
      accountName,
      memoPrefix: "RW-",
    },
  });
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
router.get("/:id", authenticate, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const orderId = String(req.params.id);
    const order = await prisma.order.findUnique({ where: { id: orderId }, include: orderInclude });
    if (!order) { res.status(404).json({ success: false, message: "Đơn hàng không tìm thấy" }); return; }
    const sellerAccess = await getSellerAccessContext(req.user!.userId);
    const canViewAsSeller = Boolean(sellerAccess && order.sellerId === sellerAccess.sellerId);
    if (order.buyerId !== req.user!.userId && !canViewAsSeller && req.user!.role !== "ADMIN") {
      res.status(403).json({ success: false, message: "Không có quyền xem đơn hàng này" }); return;
    }
    res.json({ success: true, data: order });
  } catch (err) { next(err); }
});

const orderMemo = (orderId: string) => `RW-${orderId.slice(-8).toUpperCase()}`;

// Thông tin chuyển khoản cho đơn: tài khoản ngân hàng của chính seller bán món này.
router.get("/:id/payment-info", authenticate, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const order = await prisma.order.findUnique({
      where: { id: String(req.params.id) },
      select: { id: true, buyerId: true, sellerId: true, totalPrice: true, shippingFee: true },
    });
    if (!order) { res.status(404).json({ success: false, message: "Đơn hàng không tìm thấy" }); return; }
    const sellerAccess = await getSellerAccessContext(req.user!.userId);
    const isSeller = Boolean(sellerAccess && sellerAccess.sellerId === order.sellerId);
    if (order.buyerId !== req.user!.userId && !isSeller && req.user!.role !== "ADMIN") {
      res.status(403).json({ success: false, message: "Không có quyền xem đơn hàng này" });
      return;
    }
    const profile = await prisma.sellerProfile.findUnique({
      where: { userId: order.sellerId },
      select: { shopName: true, bankName: true, bankAccountNumber: true, bankAccountName: true },
    });
    const bankName = profile?.bankName?.trim() || "";
    const accountNumber = profile?.bankAccountNumber?.trim() || "";
    const accountName = profile?.bankAccountName?.trim() || "";
    const bankCode = bankCodeFromName(bankName);
    const amount = order.totalPrice + order.shippingFee;
    const memo = orderMemo(order.id);
    res.json({
      success: true,
      data: {
        configured: Boolean(bankName && accountNumber && accountName),
        payeeType: "SELLER",
        shopName: profile?.shopName ?? "",
        bankName,
        bankCode,
        accountNumber,
        accountName,
        memoPrefix: "RW-",
        amount,
        transferContent: memo,
        qrUrl: vietQrUrl(bankCode, accountNumber, accountName, amount, memo),
      },
    });
  } catch (err) { next(err); }
});

// Người mua báo đã chuyển khoản để seller kiểm tra và xác nhận.
router.post("/:id/buyer-paid", authenticate, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const order = await prisma.order.findUnique({ where: { id: String(req.params.id) } });
    if (!order) { res.status(404).json({ success: false, message: "Đơn hàng không tìm thấy" }); return; }
    if (order.buyerId !== req.user!.userId) {
      res.status(403).json({ success: false, message: "Chỉ người mua mới báo đã chuyển khoản" });
      return;
    }
    if (order.paymentStatus !== "UNPAID" || order.status !== "PENDING") {
      res.status(409).json({ success: false, message: "Đơn hàng này không còn chờ thanh toán" });
      return;
    }
    const updated = await prisma.order.update({ where: { id: order.id }, data: { buyerMarkedPaidAt: new Date() }, include: orderInclude });
    void notify({
      userId: order.sellerId,
      type: "ORDER_BUYER_PAID",
      title: "Người mua báo đã chuyển khoản",
      body: "Hãy kiểm tra tài khoản ngân hàng rồi bấm Đã nhận tiền.",
      link: "/seller/orders",
    });
    res.json({ success: true, message: "Đã báo cho người bán. Người bán sẽ xác nhận khi nhận được tiền.", data: updated });
  } catch (err) { next(err); }
});

// Seller xác nhận đã nhận được tiền → đơn sang đã thanh toán, có thể giao hàng.
router.post("/:id/confirm-payment", authenticate, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const order = await prisma.order.findUnique({ where: { id: String(req.params.id) } });
    if (!order) { res.status(404).json({ success: false, message: "Đơn hàng không tìm thấy" }); return; }
    const sellerAccess = await getSellerAccessContext(req.user!.userId);
    const isSeller = Boolean(sellerAccess && sellerAccess.sellerId === order.sellerId);
    if (!isSeller && req.user!.role !== "ADMIN") {
      res.status(403).json({ success: false, message: "Chỉ người bán mới xác nhận đã nhận tiền" });
      return;
    }
    if (order.paymentStatus !== "UNPAID" || order.status !== "PENDING") {
      res.status(409).json({ success: false, message: "Đơn hàng này không còn chờ thanh toán" });
      return;
    }
    const updated = await prisma.order.update({
      where: { id: order.id },
      data: { paymentStatus: "PAID", paidAt: new Date(), status: "CONFIRMED" },
      include: orderInclude,
    });
    if (order.productId) {
      await prisma.productHold.updateMany({ where: { productId: order.productId, userId: order.buyerId, status: "ACTIVE" }, data: { status: "CONVERTED" } });
    }
    void notify({
      userId: order.buyerId,
      type: "ORDER_PAID",
      title: "Người bán đã nhận tiền",
      body: "Đơn của bạn đã được xác nhận thanh toán, người bán sẽ gửi hàng.",
      link: `/orders/${order.id}`,
    });
    res.json({ success: true, message: "Đã xác nhận nhận tiền. Bạn có thể giao hàng.", data: updated });
  } catch (err) { next(err); }
});

// Người thắng đấu giá cập nhật địa chỉ nhận hàng trên đơn vừa tạo để thanh toán / giao hàng như flow giữ hàng.
router.patch("/:id/shipping", authenticate, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const orderId = String(req.params.id);
    const parsed = shippingFieldsSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        success: false,
        message: "Validation error",
        errors: parsed.error.flatten().fieldErrors,
      });
      return;
    }

    const order = await prisma.order.findUnique({ where: { id: orderId } });
    if (!order) {
      res.status(404).json({ success: false, message: "Đơn hàng không tìm thấy" });
      return;
    }
    if (order.buyerId !== req.user!.userId && req.user!.role !== "ADMIN") {
      res.status(403).json({ success: false, message: "Chỉ người mua của đơn hàng mới được cập nhật địa chỉ nhận hàng" });
      return;
    }

    const canSetShipping =
      order.status === "PENDING" ||
      (order.status === "CONFIRMED" && !order.shippingAddress?.trim());
    if (!canSetShipping) {
      res.status(409).json({ success: false, message: "Đơn hàng không còn ở trạng thái chờ nhập địa chỉ" });
      return;
    }

    const updated = await prisma.order.update({
      where: { id: orderId },
      data: {
        shippingAddress: buildShippingSnapshot(parsed.data),
        ...(parsed.data.note !== undefined ? { note: parsed.data.note || null } : {}),
      },
      include: orderInclude,
    });

    if (updated.paymentStatus === "PAID") {
      void notify({
        userId: updated.sellerId,
        type: "ORDER_SHIPPING_READY",
        title: "Người thắng đã gửi địa chỉ nhận hàng",
        body: `${updated.product?.title ?? "Đơn đấu giá"} đã có địa chỉ giao hàng, bạn có thể gửi hàng ngay.`,
        link: `/seller/orders?orderId=${encodeURIComponent(updated.id)}`,
      });
    }

    res.json({
      success: true,
      message:
        updated.paymentStatus === "PAID"
          ? "Đã lưu địa chỉ nhận hàng. Người bán sẽ sớm gửi hàng cho bạn."
          : "Đã lưu địa chỉ nhận hàng. Vui lòng quét mã VietQR để thanh toán.",
      data: updated,
    });
  } catch (err) {
    next(err);
  }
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
    const sellerAccess = await getSellerAccessContext(req.user!.userId);
    const isSeller = Boolean(sellerAccess && order.sellerId === sellerAccess.sellerId);
    const isAdmin = req.user!.role === "ADMIN";

    if (!isBuyer && !isSeller && !isAdmin) {
      res.status(403).json({ success: false, message: "Không có quyền cập nhật đơn hàng này" }); return;
    }

    const parsed = updateStatusSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, message: "Trạng thái không hợp lệ" }); return;
    }

    const { status } = parsed.data;
    if (!canTransitionOrder(order, { ...req.user!, sellerId: sellerAccess?.sellerId }, status)) {
      res.status(403).json({ success: false, message: "Không được phép chuyển đơn hàng sang trạng thái này" });
      return;
    }

    const now = new Date();
    const timeFields = {
      ...(status === "SHIPPED" && { shippedAt: now }),
      ...((status === "DELIVERED" || status === "COMPLETED") && { deliveredAt: now }),
    };

    const updated = await prisma.order.update({
      where: { id: orderId },
      data: { status, ...timeFields },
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

    // Điểm uy tín: người bán huỷ đơn đã thanh toán bị trừ; đơn hoàn tất cộng điểm cho cả hai bên.
    if (status === "CANCELLED" && isSeller && !isAdmin && order.paymentStatus === "PAID") {
      await applyReputation(prisma, {
        userId: order.sellerId,
        reason: "SELLER_CANCEL_PAID",
        orderId,
        note: "Người bán huỷ đơn đã được thanh toán",
      });
    }
    if (status === "COMPLETED") {
      await applyReputation(prisma, { userId: order.buyerId, reason: "ORDER_COMPLETED", orderId });
      await applyReputation(prisma, { userId: order.sellerId, reason: "ORDER_COMPLETED", orderId });
    }

    if (status === "CANCELLED" && order.productId) {
      await prisma.productHold.updateMany({ where: { productId: order.productId, userId: order.buyerId, status: "ACTIVE" }, data: { status: "RELEASED" } });
      await prisma.product.update({
        where: { id: order.productId },
        data: { status: "ACTIVE", availabilityStatus: "available" },
      });
    }

    const statusNotice: Partial<Record<string, { to: string; title: string; body: string; link: string }>> = {
      SHIPPED: { to: order.buyerId, title: "Đơn hàng đã được gửi", body: "Người bán đã gửi hàng, nhận được thì bấm Đã nhận hàng.", link: `/orders/${orderId}` },
      CANCELLED: { to: isBuyer ? order.sellerId : order.buyerId, title: "Đơn hàng đã bị huỷ", body: order.paymentStatus === "PAID" ? "Đơn đã thanh toán bị huỷ, người bán cần hoàn tiền trực tiếp." : "Đơn chưa thanh toán đã bị huỷ.", link: isBuyer ? "/seller/orders" : `/orders/${orderId}` },
      DELIVERED: { to: order.sellerId, title: "Người mua đã nhận hàng", body: "Đơn hàng đã được xác nhận giao thành công.", link: "/seller/orders" },
      COMPLETED: { to: order.sellerId, title: "Đơn hàng hoàn tất", body: "Người mua đã xác nhận hoàn tất đơn.", link: "/seller/orders" },
    };
    const notice = statusNotice[status];
    if (notice) void notify({ userId: notice.to, type: `ORDER_${status}`, title: notice.title, body: notice.body, link: notice.link });

    const needsRefund = status === "CANCELLED" && order.paymentStatus === "PAID";
    res.json({
      success: true,
      message: needsRefund ? "Đã huỷ đơn. Người bán cần hoàn tiền trực tiếp cho người mua." : "Cập nhật trạng thái thành công",
      data: updated,
    });
  } catch (err) { next(err); }
});

export default router;
