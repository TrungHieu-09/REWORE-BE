import { Router, Request, Response, NextFunction } from "express";
import { z } from "zod";
import { prisma } from "../lib/prisma";
import { getSellerAccessContext, getSellerOwnerContext } from "../lib/seller-access";
import { calculateOrderSettlement, PLATFORM_FEE_PERCENT } from "../lib/platform-fee";
import { authenticate } from "../middleware/auth.middleware";
import {
  durationPricing,
  getEffectivePlan,
  getMonthlyQuota,
  PREMIUM_DURATIONS,
  PREMIUM_MONTHLY_PRICE,
  subscriptionMemo,
} from "../lib/subscription";
const router = Router();

router.use(authenticate);

const updateShopProfileSchema = z.object({
  shopName: z.string().trim().min(2, "Tên shop tối thiểu 2 ký tự").max(80).optional(),
  bio: z.string().trim().max(300, "Giới thiệu tối đa 300 ký tự").nullable().optional(),
  pickupAddress: z.string().trim().max(255).optional(),
  bankName: z.string().trim().max(80).optional(),
  bankAccountName: z.string().trim().max(120).optional(),
  bankAccountNumber: z.string().trim().max(40).optional(),
});

const shopProfileSelect = {
  id: true,
  shopName: true,
  pickupAddress: true,
  bankName: true,
  bankAccountName: true,
  bankAccountNumber: true,
  status: true,
  user: { select: { id: true, name: true, avatar: true, bio: true } },
} as const;

router.get("/profile", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const sellerAccess = await getSellerAccessContext(req.user!.userId);
    if (!sellerAccess || !sellerAccess.sellerProfile) {
      res.status(403).json({ success: false, message: "Không có quyền xem cửa hàng" });
      return;
    }

    const profile = await prisma.sellerProfile.findUnique({
      where: { id: sellerAccess.sellerProfile.id },
      select: shopProfileSelect,
    });

    res.json({
      success: true,
      data: { ...profile, canEdit: sellerAccess.isOwner },
    });
  } catch (err) {
    next(err);
  }
});

router.put("/profile", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const owner = await getSellerOwnerContext(req.user!.userId);
    if (!owner) {
      res.status(403).json({ success: false, message: "Chỉ chủ shop mới được sửa thông tin cửa hàng" });
      return;
    }

    const parsed = updateShopProfileSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, message: "Validation error", errors: parsed.error.flatten().fieldErrors });
      return;
    }

    const { bio, ...profileData } = parsed.data;
    const updated = await prisma.$transaction(async (tx) => {
      if (bio !== undefined) {
        await tx.user.update({ where: { id: owner.sellerId }, data: { bio: bio || null } });
      }
      return tx.sellerProfile.update({
        where: { id: owner.sellerProfile.id },
        data: profileData,
        select: shopProfileSelect,
      });
    });

    res.json({ success: true, message: "Đã lưu cài đặt cửa hàng", data: { ...updated, canEdit: true } });
  } catch (err) {
    next(err);
  }
});

// Báo cáo doanh thu cho seller: tính trên các đơn đã hoàn tất, nhóm theo tháng đặt hàng.
router.get("/reports", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const sellerAccess = await getSellerAccessContext(req.user!.userId);
    if (!sellerAccess) {
      res.status(403).json({ success: false, message: "Không có quyền xem báo cáo" });
      return;
    }

    const sellerId = sellerAccess.sellerId;
    const months = Math.min(12, Math.max(1, Number(req.query.months) || 6));
    const now = new Date();
    const start = new Date(now.getFullYear(), now.getMonth() - (months - 1), 1);

    const orders = await prisma.order.findMany({
      where: { sellerId, status: "COMPLETED", createdAt: { gte: start } },
      orderBy: { createdAt: "desc" },
      select: {
        id: true,
        totalPrice: true,
        platformFeeRate: true,
        platformFeeAmount: true,
        sellerPayoutAmount: true,
        payoutPaidAt: true,
        createdAt: true,
        product: { select: { id: true, title: true, images: true } },
      },
    });

    const monthKey = (date: Date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`;
    const monthly = Array.from({ length: months }, (_, index) => {
      const date = new Date(now.getFullYear(), now.getMonth() - (months - 1 - index), 1);
      return { month: monthKey(date), orders: 0, gross: 0, fee: 0, net: 0 };
    });
    const monthIndex = new Map(monthly.map((item, index) => [item.month, index]));

    const totals = { orders: 0, gross: 0, fee: 0, net: 0, paidOut: 0, pendingPayout: 0 };
    const productTotals = new Map<string, { productId: string; title: string; orders: number; gross: number }>();

    for (const order of orders) {
      // Đơn tạo trước khi có phí sàn: tính bù theo tỷ lệ hiện hành để báo cáo không bị thiếu.
      const settlement = order.sellerPayoutAmount === null ? calculateOrderSettlement(order.totalPrice) : null;
      const fee = order.platformFeeAmount ?? settlement?.platformFeeAmount ?? 0;
      const net = order.sellerPayoutAmount ?? settlement?.sellerPayoutAmount ?? order.totalPrice;

      const row = monthly[monthIndex.get(monthKey(order.createdAt)) ?? -1];
      if (row) {
        row.orders += 1;
        row.gross += order.totalPrice;
        row.fee += fee;
        row.net += net;
      }

      totals.orders += 1;
      totals.gross += order.totalPrice;
      totals.fee += fee;
      totals.net += net;
      if (order.payoutPaidAt) totals.paidOut += net;
      else totals.pendingPayout += net;

      if (order.product) {
        const current = productTotals.get(order.product.id) ?? {
          productId: order.product.id,
          title: order.product.title,
          orders: 0,
          gross: 0,
        };
        current.orders += 1;
        current.gross += order.totalPrice;
        productTotals.set(order.product.id, current);
      }
    }

    res.json({
      success: true,
      data: {
        months,
        feeRate: PLATFORM_FEE_PERCENT,
        totals,
        monthly,
        topProducts: [...productTotals.values()].sort((a, b) => b.gross - a.gross).slice(0, 5),
        recentSettled: orders.slice(0, 20).map((order) => ({
          id: order.id,
          title: order.product?.title ?? "Đơn hàng",
          createdAt: order.createdAt,
          totalPrice: order.totalPrice,
          platformFeeAmount: order.platformFeeAmount ?? calculateOrderSettlement(order.totalPrice).platformFeeAmount,
          sellerPayoutAmount: order.sellerPayoutAmount ?? calculateOrderSettlement(order.totalPrice).sellerPayoutAmount,
          payoutPaidAt: order.payoutPaidAt,
        })),
      },
    });
  } catch (err) {
    next(err);
  }
});

router.get("/stats", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const sellerAccess = await getSellerAccessContext(req.user!.userId);
    if (!sellerAccess) {
      res.status(403).json({ success: false, message: "Không có quyền xem dashboard" });
      return;
    }

    const sellerId = sellerAccess.sellerId;
    const monthStart = new Date();
    monthStart.setDate(1);
    monthStart.setHours(0, 0, 0, 0);
    const revenueStatuses = ["PAID", "SHIPPED", "DELIVERED", "COMPLETED"] as const;

    const [productGroups, orderGroups, totalRevenue, monthRevenue, liveAuctions, recentOrders, settled, pendingPayout, listingFees, wallet] = await Promise.all([
      prisma.product.groupBy({ by: ["status"], where: { sellerId }, _count: { _all: true } }),
      prisma.order.groupBy({ by: ["status"], where: { sellerId }, _count: { _all: true } }),
      prisma.order.aggregate({
        where: { sellerId, status: { in: [...revenueStatuses] } },
        _sum: { totalPrice: true },
      }),
      prisma.order.aggregate({
        where: { sellerId, status: { in: [...revenueStatuses] }, createdAt: { gte: monthStart } },
        _sum: { totalPrice: true },
      }),
      prisma.auction.count({ where: { sellerId, status: "LIVE" } }),
      prisma.order.findMany({
        where: { sellerId },
        orderBy: { createdAt: "desc" },
        take: 5,
        select: {
          id: true,
          status: true,
          paymentStatus: true,
          totalPrice: true,
          createdAt: true,
          buyer: { select: { id: true, name: true, avatar: true } },
          product: { select: { id: true, title: true, images: true } },
        },
      }),
      prisma.order.aggregate({
        where: { sellerId, status: "COMPLETED" },
        _sum: { platformFeeAmount: true, sellerPayoutAmount: true },
      }),
      prisma.order.aggregate({
        where: { sellerId, status: "COMPLETED", payoutPaidAt: null },
        _sum: { sellerPayoutAmount: true },
      }),
      prisma.walletTransaction.aggregate({
        where: { userId: sellerId, type: { in: ["LISTING_FEE", "LISTING_REFUND"] } },
        _sum: { amount: true },
      }),
      prisma.user.findUnique({ where: { id: sellerId }, select: { walletBalance: true } }),
    ]);

    const productsByStatus = Object.fromEntries(productGroups.map((g) => [g.status, g._count._all]));
    const ordersByStatus = Object.fromEntries(orderGroups.map((g) => [g.status, g._count._all]));

    res.json({
      success: true,
      data: {
        products: {
          total: productGroups.reduce((sum, g) => sum + g._count._all, 0),
          byStatus: productsByStatus,
        },
        orders: {
          total: orderGroups.reduce((sum, g) => sum + g._count._all, 0),
          byStatus: ordersByStatus,
        },
        revenue: {
          total: totalRevenue._sum.totalPrice ?? 0,
          thisMonth: monthRevenue._sum.totalPrice ?? 0,
        },
        platformFees: {
          rate: PLATFORM_FEE_PERCENT,
          // Phí sàn nay thu lúc đăng bán (trừ từ ví), đã trừ phần hoàn lại.
          total: -(listingFees._sum.amount ?? 0),
          walletBalance: wallet?.walletBalance ?? 0,
        },
        payout: {
          net: settled._sum.sellerPayoutAmount ?? 0,
          pending: pendingPayout._sum.sellerPayoutAmount ?? 0,
        },
        liveAuctions,
        recentOrders,
      },
    });
  } catch (err) {
    next(err);
  }
});

// ─── Gói Premium (cần để mở đấu giá) ───

const platformBank = () => ({
  bankCode: process.env.PLATFORM_BANK_CODE?.trim() || "",
  bankName: process.env.PLATFORM_BANK_NAME?.trim() || "",
  accountNumber: process.env.PLATFORM_BANK_ACCOUNT_NUMBER?.trim() || "",
  accountName: process.env.PLATFORM_BANK_ACCOUNT_NAME?.trim() || "",
});

const paymentInstruction = (request: { id: string; amount: number | null }) => {
  const bank = platformBank();
  const amount = request.amount ?? 0;
  const transferContent = subscriptionMemo(request.id);
  const qrUrl = bank.bankCode
    ? `https://img.vietqr.io/image/${encodeURIComponent(bank.bankCode)}-${encodeURIComponent(bank.accountNumber)}-compact2.png?${new URLSearchParams({
        amount: String(amount),
        addInfo: transferContent,
        accountName: bank.accountName,
      })}`
    : "";
  return { qrUrl, amount, transferContent, ...bank };
};

const historySelect = {
  id: true,
  plan: true,
  durationMonths: true,
  amount: true,
  paymentReference: true,
  note: true,
  status: true,
  rejectedReason: true,
  createdAt: true,
} as const;

router.get("/subscription", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const owner = await getSellerOwnerContext(req.user!.userId);
    if (!owner) {
      res.status(403).json({ success: false, message: "Chỉ chủ shop mới xem được gói dịch vụ" });
      return;
    }
    const profile = await prisma.sellerProfile.findUniqueOrThrow({
      where: { id: owner.sellerProfile.id },
      select: { subscriptionPlan: true, subscriptionExpiresAt: true },
    });
    const plan = getEffectivePlan(profile);
    const [quota, history, pending] = await Promise.all([
      getMonthlyQuota(owner.sellerId),
      prisma.sellerSubscriptionRequest.findMany({ where: { sellerProfileId: owner.sellerProfile.id }, orderBy: { createdAt: "desc" }, take: 10, select: historySelect }),
      prisma.sellerSubscriptionRequest.findFirst({ where: { sellerProfileId: owner.sellerProfile.id, status: "PENDING" }, orderBy: { createdAt: "desc" }, select: historySelect }),
    ]);
    const bank = platformBank();

    res.json({
      success: true,
      data: {
        plan: plan.effectivePlan,
        rawPlan: plan.rawPlan,
        effectivePlan: plan.effectivePlan,
        isEffectivePremium: plan.effectivePlan === "PREMIUM",
        isExpired: plan.isExpired,
        expiresAt: plan.expiresAt,
        subscriptionExpiresAt: plan.expiresAt,
        active: plan.effectivePlan === "PREMIUM",
        premiumMonthlyPrice: PREMIUM_MONTHLY_PRICE,
        monthlyPriceVnd: PREMIUM_MONTHLY_PRICE,
        durationPricing: durationPricing(),
        ...quota,
        bankAccount: { ...bank, branch: "" },
        autoActivateEnabled: Boolean(process.env.SEPAY_API_KEY?.trim()),
        pendingRequest: pending,
        pendingPaymentInstruction: pending ? paymentInstruction(pending) : null,
      },
      history,
    });
  } catch (err) {
    next(err);
  }
});

router.post("/subscription-requests", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const owner = await getSellerOwnerContext(req.user!.userId);
    if (!owner) {
      res.status(403).json({ success: false, message: "Chỉ chủ shop mới mua được gói" });
      return;
    }
    const parsed = z.object({ durationMonths: z.coerce.number().int() }).safeParse(req.body);
    if (!parsed.success || !(PREMIUM_DURATIONS as readonly number[]).includes(parsed.data.durationMonths)) {
      res.status(400).json({ success: false, message: "Thời hạn gói không hợp lệ (1, 3, 6 hoặc 12 tháng)" });
      return;
    }
    const bank = platformBank();
    if (!bank.accountNumber || !bank.accountName) {
      res.status(503).json({ success: false, message: "Sàn chưa cấu hình tài khoản nhận tiền. Vui lòng liên hệ admin." });
      return;
    }

    const months = parsed.data.durationMonths;
    const amount = PREMIUM_MONTHLY_PRICE * months;
    // Mỗi shop chỉ giữ một yêu cầu đang chờ: dùng lại nếu cùng thời hạn, ngược lại thay bằng yêu cầu mới.
    const existing = await prisma.sellerSubscriptionRequest.findFirst({
      where: { sellerProfileId: owner.sellerProfile.id, status: "PENDING" },
      orderBy: { createdAt: "desc" },
    });
    let request = existing && existing.durationMonths === months ? existing : null;
    if (!request) {
      await prisma.sellerSubscriptionRequest.updateMany({
        where: { sellerProfileId: owner.sellerProfile.id, status: "PENDING" },
        data: { status: "REJECTED", rejectedReason: "Thay bằng yêu cầu mới", reviewedAt: new Date() },
      });
      const created = await prisma.sellerSubscriptionRequest.create({
        data: { sellerProfileId: owner.sellerProfile.id, plan: "PREMIUM", durationMonths: months, amount },
      });
      request = await prisma.sellerSubscriptionRequest.update({
        where: { id: created.id },
        data: { paymentReference: subscriptionMemo(created.id) },
      });
    }

    res.status(201).json({
      success: true,
      data: {
        id: request.id,
        plan: request.plan,
        durationMonths: request.durationMonths,
        amount: request.amount,
        paymentReference: request.paymentReference,
        note: request.note,
        status: request.status,
        rejectedReason: request.rejectedReason,
        createdAt: request.createdAt,
      },
      paymentInstruction: paymentInstruction(request),
    });
  } catch (err) {
    next(err);
  }
});

// Người bán bấm "Tôi đã chuyển khoản": gói chỉ được kích hoạt khi sàn nhận được tiền (webhook SePay) hoặc admin xác nhận.
router.post("/subscription-requests/:id/confirm-payment", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const owner = await getSellerOwnerContext(req.user!.userId);
    if (!owner) {
      res.status(403).json({ success: false, message: "Chỉ chủ shop mới xác minh được thanh toán" });
      return;
    }
    const request = await prisma.sellerSubscriptionRequest.findFirst({
      where: { id: String(req.params.id), sellerProfileId: owner.sellerProfile.id },
    });
    if (!request) {
      res.status(404).json({ success: false, message: "Không tìm thấy yêu cầu" });
      return;
    }
    if (request.status === "APPROVED") {
      const profile = await prisma.sellerProfile.findUniqueOrThrow({ where: { id: owner.sellerProfile.id }, select: { subscriptionExpiresAt: true } });
      res.json({ success: true, verified: true, alreadyActivated: true, message: "Gói Premium đã được kích hoạt.", subscriptionExpiresAt: profile.subscriptionExpiresAt });
      return;
    }
    if (request.status === "REJECTED") {
      res.json({ success: true, verified: false, message: "Yêu cầu này đã bị đóng. Hãy tạo yêu cầu mới." });
      return;
    }
    res.json({
      success: true,
      verified: false,
      message: "Chưa nhận được chuyển khoản. Nếu bạn vừa chuyển, chờ ít phút để ngân hàng báo về, hoặc liên hệ admin kèm nội dung chuyển khoản.",
    });
  } catch (err) {
    next(err);
  }
});

router.post("/subscription/cancel", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const owner = await getSellerOwnerContext(req.user!.userId);
    if (!owner) {
      res.status(403).json({ success: false, message: "Chỉ chủ shop mới huỷ được gói" });
      return;
    }
    await prisma.sellerProfile.update({ where: { id: owner.sellerProfile.id }, data: { subscriptionPlan: "FREE", subscriptionExpiresAt: null } });
    res.json({ success: true, message: "Đã chuyển về gói FREE. Các phiên đấu giá đang chạy vẫn diễn ra bình thường." });
  } catch (err) {
    next(err);
  }
});

export default router;
