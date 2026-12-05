import { Router, Request, Response, NextFunction } from "express";
import { z } from "zod";
import { authenticate } from "../middleware/auth.middleware";
import { prisma } from "../lib/prisma";
import { uploadToSupabase } from "../lib/supabase-storage";
import { getPaymentProofUploadFile, PaymentProofUploadFiles, uploadPaymentProofImage } from "../middleware/upload.middleware";
import { getSellerAccessContext } from "../lib/seller-staff";
import { PLATFORM_BANK_ACCOUNT } from "../lib/seller-subscription";
import { calculateOrderFees } from "../lib/order-fees";
import { HOLD_PURCHASE_BONUS, releaseExpiredHolds } from "../lib/product-hold";
import {
  MIN_REPUTATION_TO_BUY,
  REPUTATION_RULES,
  SHIP_DEADLINE_DAYS,
  UNPAID_ORDER_HOURS,
  adjustUserReputation,
} from "../lib/reputation";

const router = Router();

const BUYER_MARKED_PAID_PREFIX = "BUYER_MARKED_PAID:";

const VIETQR_BANK_CODES: Record<string, string> = {
  vietcombank: "VCB",
  vcb: "VCB",
  techcombank: "TCB",
  tcb: "TCB",
  "mb bank": "MB",
  mbbank: "MB",
  mb: "MB",
  acb: "ACB",
  vpbank: "VPB",
  vpb: "VPB",
  bidv: "BIDV",
  vietinbank: "ICB",
  icb: "ICB",
  tpbank: "TPB",
  tpb: "TPB",
  sacombank: "STB",
  stb: "STB",
  agribank: "VBA",
  vba: "VBA",
  hdbank: "HDB",
  hdb: "HDB",
  shb: "SHB",
  vib: "VIB",
  ocb: "OCB",
  msb: "MSB",
  scb: "SCB",
  eximbank: "EIB",
  eib: "EIB",
  seabank: "SEAB",
  seab: "SEAB",
  lpbank: "LPB",
  lienvietpostbank: "LPB",
  lpb: "LPB",
  "nam a bank": "NAB",
  nab: "NAB",
  abbank: "ABB",
  abb: "ABB",
  "bac a bank": "BAB",
  bab: "BAB",
  vietabank: "VAB",
  vab: "VAB",
  pvcombank: "PVCB",
  pvcb: "PVCB",
  ncb: "NCB",
  kienlongbank: "KLB",
  klb: "KLB",
  "viet capital bank": "BVB",
  bvbank: "BVB",
  bvb: "BVB",
  cake: "CAKE",
  ubank: "Ubank",
  timo: "TIMO",
};

const resolveBankCode = (bankName?: string | null, bankBin?: string | null): string => {
  const normalized = (bankName ?? "").trim().toLowerCase();
  return VIETQR_BANK_CODES[normalized] || (bankBin ?? "").trim();
};

const extractBuyerMarkedPaidAt = (paymentMethod?: string | null): string | null =>
  paymentMethod?.startsWith(BUYER_MARKED_PAID_PREFIX)
    ? paymentMethod.slice(BUYER_MARKED_PAID_PREFIX.length) || null
    : null;

const formatOrderResponse = <T extends { paymentMethod?: string | null }>(order: T) => ({
  ...order,
  buyerMarkedPaidAt: extractBuyerMarkedPaidAt(order.paymentMethod),
});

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

    res.json({
      success: true,
      data: data.map(formatOrderResponse),
      meta: { total, page, limit, totalPages: Math.ceil(total / limit) },
    });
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

    await releaseExpiredHolds(parsed.data.productId);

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

    const buyer = await prisma.user.findUnique({
      where: { id: req.user!.userId },
      select: { reputation: true },
    });
    if (!buyer || buyer.reputation <= 0) {
      res.status(403).json({
        success: false,
        message: "Tài khoản đang bị hạn chế do điểm uy tín về 0",
      });
      return;
    }
    if (buyer.reputation < MIN_REPUTATION_TO_BUY) {
      const pendingUnpaid = await prisma.order.count({
        where: {
          buyerId: req.user!.userId,
          status: "PENDING",
          paymentStatus: "UNPAID",
        },
      });
      if (pendingUnpaid >= 1) {
        res.status(409).json({
          success: false,
          message: `Điểm uy tín dưới ${MIN_REPUTATION_TO_BUY}: chỉ được có tối đa 1 đơn chờ thanh toán cùng lúc`,
        });
        return;
      }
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

      if (activeUserHold) {
        await adjustUserReputation(tx, {
          userId: req.user!.userId,
          delta: HOLD_PURCHASE_BONUS,
          reason: "HOLD_CONVERTED",
          orderId: created.id,
          note: "Mua sản phẩm đang giữ trong vòng 1 giờ",
        });
      }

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
      message: "Đã tạo đơn hàng. Vui lòng chuyển khoản và xác nhận thanh toán.",
      data: formatOrderResponse(order),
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
    res.json({ success: true, data: formatOrderResponse(order) });
  } catch (err) { next(err); }
});

router.get("/:id/payment-info", authenticate, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const orderId = String(req.params.id);
    const order = await prisma.order.findUnique({
      where: { id: orderId },
      select: {
        id: true,
        buyerId: true,
        sellerId: true,
        totalPrice: true,
        shippingFee: true,
        seller: {
          select: {
            name: true,
            sellerProfile: {
              select: {
                shopName: true,
                bankName: true,
                bankBin: true,
                bankAccountName: true,
                bankAccountNumber: true,
              },
            },
          },
        },
      },
    });
    if (!order) {
      res.status(404).json({ success: false, message: "Đơn hàng không tìm thấy" });
      return;
    }

    const sellerAccess = await getSellerAccessContext(req.user!.userId, "MANAGE_ORDERS");
    const canViewAsSeller = Boolean(sellerAccess && order.sellerId === sellerAccess.sellerId);
    if (order.buyerId !== req.user!.userId && !canViewAsSeller && req.user!.role !== "ADMIN") {
      res.status(403).json({ success: false, message: "Không có quyền xem thông tin thanh toán" });
      return;
    }

    const sp = order.seller.sellerProfile;
    const bankName = sp?.bankName?.trim() || "";
    const accountNumber = sp?.bankAccountNumber?.trim() || "";
    const accountName = sp?.bankAccountName?.trim() || "";
    const bankCode = resolveBankCode(bankName, sp?.bankBin);
    const configured = Boolean(accountNumber && accountName && bankName && bankName !== "Not provided");
    const amount = Math.round(order.totalPrice + (order.shippingFee ?? 0));
    const transferContent = `RW-${order.id.slice(-8).toUpperCase()}`;
    const qrUrl =
      configured && bankCode
        ? `https://img.vietqr.io/image/${encodeURIComponent(bankCode)}-${encodeURIComponent(
            accountNumber
          )}-compact2.png?amount=${amount}&addInfo=${encodeURIComponent(
            transferContent
          )}&accountName=${encodeURIComponent(accountName)}`
        : "";

    res.json({
      success: true,
      data: {
        configured,
        payeeType: "SELLER" as const,
        shopName: sp?.shopName || order.seller.name,
        bankName,
        bankCode,
        accountNumber,
        accountName,
        memoPrefix: "RW-",
        amount,
        transferContent,
        qrUrl,
      },
    });
  } catch (err) {
    next(err);
  }
});

router.post("/:id/buyer-paid", authenticate, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const orderId = String(req.params.id);
    const order = await prisma.order.findUnique({ where: { id: orderId } });
    if (!order) {
      res.status(404).json({ success: false, message: "Đơn hàng không tìm thấy" });
      return;
    }
    if (order.buyerId !== req.user!.userId && req.user!.role !== "ADMIN") {
      res.status(403).json({ success: false, message: "Chỉ người mua của đơn hàng mới được báo đã chuyển khoản" });
      return;
    }
    if (order.paymentStatus === "PAID") {
      res.status(409).json({ success: false, message: "Đơn hàng này đã được xác nhận thanh toán" });
      return;
    }
    if (order.status !== "PENDING") {
      res.status(409).json({ success: false, message: "Đơn hàng không còn ở trạng thái chờ thanh toán" });
      return;
    }

    const updated = await prisma.order.update({
      where: { id: orderId },
      data: {
        paymentMethod: `${BUYER_MARKED_PAID_PREFIX}${new Date().toISOString()}`,
      },
      include: orderInclude,
    });

    res.json({
      success: true,
      message: "Đã thông báo cho người bán kiểm tra chuyển khoản.",
      data: formatOrderResponse(updated),
    });
  } catch (err) {
    next(err);
  }
});

router.post("/:id/confirm-payment", authenticate, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const orderId = String(req.params.id);
    const order = await prisma.order.findUnique({ where: { id: orderId } });
    if (!order) {
      res.status(404).json({ success: false, message: "Đơn hàng không tìm thấy" });
      return;
    }

    const sellerAccess = await getSellerAccessContext(req.user!.userId, "MANAGE_ORDERS");
    const isSeller = Boolean(sellerAccess && order.sellerId === sellerAccess.sellerId);
    const isAdmin = req.user!.role === "ADMIN";
    if (!isSeller && !isAdmin) {
      res.status(403).json({ success: false, message: "Chỉ người bán của đơn hàng hoặc Admin mới được xác nhận đã nhận tiền" });
      return;
    }
    if (order.paymentStatus === "PAID") {
      res.status(409).json({ success: false, message: "Đơn hàng này đã được xác nhận thanh toán trước đó" });
      return;
    }
    if (order.status !== "PENDING") {
      res.status(409).json({ success: false, message: "Đơn hàng không còn ở trạng thái chờ thanh toán" });
      return;
    }

    const now = new Date();
    const paidOnTime = now.getTime() - order.createdAt.getTime() <= UNPAID_ORDER_HOURS * 3600 * 1000;
    const paidAmount = Math.round(order.totalPrice + (order.shippingFee ?? 0));

    const updated = await prisma.$transaction(async (tx) => {
      const nextOrder = await tx.order.update({
        where: { id: orderId },
        data: {
          paymentStatus: "PAID",
          paidAt: now,
          paidAmount,
          status: "CONFIRMED",
        },
        include: orderInclude,
      });

      if (paidOnTime) {
        await adjustUserReputation(tx, {
          userId: order.buyerId,
          delta: REPUTATION_RULES.PAID_ON_TIME,
          reason: "PAID_ON_TIME",
          orderId,
          note: "Thanh toán đơn hàng đúng hạn",
        });
      }

      return nextOrder;
    });

    res.json({
      success: true,
      message: "Đã xác nhận nhận tiền. Hãy chuẩn bị và giao hàng.",
      data: formatOrderResponse(updated),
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
      data: formatOrderResponse(updated),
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

    const updated = await prisma.$transaction(async (tx) => {
      const nextOrder = await tx.order.update({
        where: { id: orderId },
        data: {
          status,
          ...timeFields,
          ...(cancelNote !== undefined ? { note: cancelNote } : {}),
        },
        include: orderInclude,
      });

      if ((status === "DELIVERED" || status === "COMPLETED") && order.status !== "DELIVERED" && order.status !== "COMPLETED") {
        await tx.user.update({ where: { id: order.sellerId }, data: { totalSales: { increment: 1 } } });
        if (order.productId) {
          await tx.product.update({ where: { id: order.productId }, data: { status: "SOLD", availabilityStatus: "sold" } });
        }
      }

      if (status === "COMPLETED" && order.status !== "COMPLETED") {
        await adjustUserReputation(tx, {
          userId: order.buyerId,
          delta: REPUTATION_RULES.COMPLETED_ORDER,
          reason: "COMPLETED_ORDER",
          orderId,
          note: "Hoàn tất đơn hàng",
        });
        await adjustUserReputation(tx, {
          userId: order.sellerId,
          delta: REPUTATION_RULES.COMPLETED_ORDER,
          reason: "COMPLETED_ORDER",
          orderId,
          note: "Hoàn tất đơn bán hàng",
        });
      }

      if (status === "SHIPPED" && order.status !== "SHIPPED" && order.paidAt) {
        const shipElapsedMs = now.getTime() - order.paidAt.getTime();
        if (shipElapsedMs > SHIP_DEADLINE_DAYS * 24 * 60 * 60 * 1000) {
          await adjustUserReputation(tx, {
            userId: order.sellerId,
            delta: REPUTATION_RULES.LATE_SHIPMENT,
            reason: "LATE_SHIPMENT",
            orderId,
            note: `Giao hàng trễ quá ${SHIP_DEADLINE_DAYS} ngày`,
          });
        }
      }

      if (status === "CANCELLED" && order.status !== "CANCELLED") {
        if (order.productId) {
          await tx.product.update({
            where: { id: order.productId },
            data: { status: "ACTIVE", availabilityStatus: "available" },
          });
        }
        if (order.paymentStatus === "PAID" && isSeller && !isBuyer) {
          await adjustUserReputation(tx, {
            userId: order.sellerId,
            delta: REPUTATION_RULES.SELLER_CANCEL_PAID,
            reason: "SELLER_CANCEL_PAID",
            orderId,
            note: "Người bán huỷ đơn đã thanh toán",
          });
        } else if (order.paymentStatus === "UNPAID" && isBuyer) {
          await adjustUserReputation(tx, {
            userId: order.buyerId,
            delta: REPUTATION_RULES.CANCELLED_UNPAID,
            reason: "CANCELLED_UNPAID",
            orderId,
            note: "Huỷ đơn chưa thanh toán",
          });
        }
      }

      return nextOrder;
    });

    res.json({ success: true, message: "Cập nhật trạng thái thành công", data: formatOrderResponse(updated) });
  } catch (err) { next(err); }
});

export default router;
