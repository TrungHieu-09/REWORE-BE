import { Router, Request, Response, NextFunction } from "express";
import bcrypt from "bcryptjs";
import { randomInt } from "crypto";
import { z } from "zod";
import {
  OrderStatus,
  PaymentStatus,
  PlatformFeedbackAuthorType,
  PlatformFeedbackStatus,
  Prisma,
  ProductStatus,
  ReportResolutionAction,
  ReportStatus,
  ReportTargetType,
  SellerSubscriptionPlan,
  SellerSubscriptionRequestStatus,
  SellerProfileStatus,
} from ".prisma/client";
import { authenticate, requireRole } from "../middleware/auth.middleware";
import {
  buildWithdrawalQrUrl,
  completeWithdrawal,
  creditTopup,
  findAdminUserConversationId,
  refundListingFee,
  rejectWithdrawal,
} from "../lib/wallet";
import { bankCodeFromName, vietQrUrl } from "../lib/banks";
import { notify } from "../lib/notifications";
import { createAdminActionLog } from "../lib/admin-action-log";
import { FREE_MONTHLY_PRODUCT_LIMIT } from "../lib/auction-eligibility";
import {
  HOLD_DURATION_MINUTES,
  HOLD_MAX_ACTIVE,
  HOLD_MIN_REPUTATION,
} from "../lib/product-hold";
import { sendSellerReviewResultEmail } from "../lib/email";
import { prisma } from "../lib/prisma";
import {
  activateSubscriptionRequest,
  appendAdminSellerMessage,
  buildSubscriptionTransferContent,
  PLATFORM_BANK_ACCOUNT,
  PREMIUM_MONTHLY_PRICE,
} from "../lib/seller-subscription";
import { createSupabaseSignedUrl } from "../lib/supabase-storage";
import {
  INITIAL_REPUTATION,
  MAX_REPUTATION,
  MIN_REPUTATION_TO_BUY,
  MIN_REPUTATION_TO_SELL,
  REPUTATION_RULES,
  SHIP_DEADLINE_DAYS,
  UNPAID_ORDER_HOURS,
  adjustUserReputation,
  syncAllUsersReputation,
} from "../lib/reputation";

const router = Router();

router.use(authenticate, requireRole("ADMIN"));

const reasonSchema = z.object({
  reason: z.string().trim().min(2, "Reason is required"),
});

const resolveReportSchema = z.object({
  action: z.enum(["warn", "suspend", "dismiss"]),
  note: z.string().trim().optional(),
});

const sellerSubscriptionSchema = z.object({
  plan: z.enum(["FREE", "PREMIUM"]),
  expiresAt: z.string().datetime().nullable().optional(),
  note: z.string().trim().optional(),
});

const approveSubscriptionRequestSchema = z.object({
  expiresAt: z.string().datetime().optional(),
  note: z.string().trim().optional(),
});

const listSchema = z.object({
  page: z.coerce.number().int().positive().optional().default(1),
  limit: z.coerce.number().int().positive().max(100).optional().default(20),
  sortBy: z.string().optional().default("createdAt"),
  sortOrder: z.enum(["asc", "desc"]).optional().default("desc"),
});

const getListQuery = (req: Request, res: Response, allowedSortBy: string[]) => {
  const parsed = listSchema.safeParse(req.query);
  if (!parsed.success) {
    res.status(400).json({ success: false, message: "Validation error", errors: parsed.error.flatten().fieldErrors });
    return null;
  }

  if (!allowedSortBy.includes(parsed.data.sortBy)) {
    res.status(400).json({
      success: false,
      message: "Invalid sortBy",
      allowedSortBy,
    });
    return null;
  }

  return parsed.data;
};

const meta = (total: number, page: number, limit: number) => ({
  total,
  page,
  limit,
  totalPages: Math.ceil(total / limit),
});

const orderBy = (sortBy: string, sortOrder: "asc" | "desc") => ({ [sortBy]: sortOrder });

const mapSellerStatus = (value?: unknown): SellerProfileStatus | undefined => {
  if (!value) return undefined;
  const normalized = String(value).trim().toUpperCase();
  const map: Record<string, SellerProfileStatus> = {
    PENDING: "PENDING",
    PENDING_VERIFICATION: "PENDING",
    APPROVED: "APPROVED",
    REJECTED: "REJECTED",
    SUSPENDED: "SUSPENDED",
  };
  return map[normalized];
};

const mapProductStatus = (value?: unknown): ProductStatus | undefined => {
  if (!value) return undefined;
  const normalized = String(value).trim().toUpperCase();
  return Object.values(ProductStatus).includes(normalized as ProductStatus)
    ? (normalized as ProductStatus)
    : undefined;
};

const mapOrderStatus = (value?: unknown): OrderStatus | undefined => {
  if (!value) return undefined;
  const normalized = String(value).trim().toUpperCase();
  return Object.values(OrderStatus).includes(normalized as OrderStatus)
    ? (normalized as OrderStatus)
    : undefined;
};

const mapPaymentStatus = (value?: unknown): PaymentStatus | undefined => {
  if (!value) return undefined;
  const normalized = String(value).trim().toUpperCase();
  return Object.values(PaymentStatus).includes(normalized as PaymentStatus)
    ? (normalized as PaymentStatus)
    : undefined;
};

const mapReportStatus = (value?: unknown): ReportStatus | undefined => {
  if (!value) return undefined;
  const normalized = String(value).trim().toUpperCase();
  return Object.values(ReportStatus).includes(normalized as ReportStatus)
    ? (normalized as ReportStatus)
    : undefined;
};

const mapSubscriptionRequestStatus = (value?: unknown): SellerSubscriptionRequestStatus | undefined => {
  if (!value) return undefined;
  const normalized = String(value).trim().toUpperCase();
  return Object.values(SellerSubscriptionRequestStatus).includes(normalized as SellerSubscriptionRequestStatus)
    ? (normalized as SellerSubscriptionRequestStatus)
    : undefined;
};

const withSignedSellerIdentityUrls = async <T extends {
  idCardFrontUrl: string;
  idCardBackUrl: string;
  selfieUrl: string | null;
}>(seller: T) => {
  const [idCardFrontUrl, idCardBackUrl, selfieUrl] = await Promise.all([
    createSupabaseSignedUrl("id-cards", seller.idCardFrontUrl, 300),
    createSupabaseSignedUrl("id-cards", seller.idCardBackUrl, 300),
    createSupabaseSignedUrl("id-cards", seller.selfieUrl, 300),
  ]);

  return {
    ...seller,
    idCardFrontUrl: idCardFrontUrl ?? seller.idCardFrontUrl,
    idCardBackUrl: idCardBackUrl ?? seller.idCardBackUrl,
    selfieUrl: selfieUrl ?? seller.selfieUrl,
  };
};

const sellerProfileInclude = {
  user: {
    select: {
      id: true,
      email: true,
      name: true,
      phone: true,
      address: true,
      role: true,
      isVerified: true,
      isBanned: true,
      createdAt: true,
    },
  },
  reviewedByAdmin: {
    select: { id: true, email: true, name: true },
  },
  statusHistory: {
    orderBy: { createdAt: "desc" as const },
    include: {
      actor: { select: { id: true, email: true, name: true } },
    },
  },
};

const orderInclude = {
  buyer: { select: { id: true, email: true, name: true, phone: true } },
  seller: { select: { id: true, email: true, name: true, phone: true } },
  product: { select: { id: true, title: true, category: true, price: true, status: true } },
  auction: { select: { id: true, currentBid: true, status: true } },
};

const reportInclude = {
  reporter: { select: { id: true, email: true, name: true } },
  resolvedByAdmin: { select: { id: true, email: true, name: true } },
};

const subscriptionRequestInclude = {
  sellerProfile: {
    include: {
      user: { select: { id: true, email: true, name: true, phone: true, role: true, isBanned: true } },
    },
  },
  reviewedByAdmin: { select: { id: true, email: true, name: true } },
};

const getSellerUserIdFromReportTarget = async (report: {
  targetType: ReportTargetType;
  targetId: string;
}): Promise<string | null> => {
  if (report.targetType === "USER") return report.targetId;

  if (report.targetType === "PRODUCT") {
    const product = await prisma.product.findUnique({
      where: { id: report.targetId },
      select: { sellerId: true },
    });
    return product?.sellerId ?? null;
  }

  const order = await prisma.order.findUnique({
    where: { id: report.targetId },
    select: { sellerId: true },
  });
  return order?.sellerId ?? null;
};

const activeOrderStatuses: OrderStatus[] = ["PENDING", "CONFIRMED", "PAID", "SHIPPED"];

const hasActiveProductOrder = (productId: string) =>
  prisma.order.findFirst({
    where: {
      productId,
      status: { in: activeOrderStatuses },
    },
    select: { id: true, status: true },
  });

router.get("/sellers", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const listQuery = getListQuery(req, res, ["createdAt", "reviewedAt", "shopName", "status"]);
    if (!listQuery) return;
    const { page, limit, sortBy, sortOrder } = listQuery;
    const status = mapSellerStatus(req.query.status);
    const where: Prisma.SellerProfileWhereInput = status ? { status } : {};

    const [data, total] = await Promise.all([
      prisma.sellerProfile.findMany({
        where,
        include: sellerProfileInclude,
        skip: (page - 1) * limit,
        take: limit,
        orderBy: orderBy(sortBy, sortOrder) as Prisma.SellerProfileOrderByWithRelationInput,
      }),
      prisma.sellerProfile.count({ where }),
    ]);

    res.json({ success: true, data, meta: meta(total, page, limit) });
  } catch (err) {
    next(err);
  }
});

router.get("/sellers/:id", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const seller = await prisma.sellerProfile.findUnique({
      where: { id: String(req.params.id) },
      include: sellerProfileInclude,
    });

    if (!seller) {
      res.status(404).json({ success: false, message: "Seller profile not found" });
      return;
    }

    res.json({ success: true, data: await withSignedSellerIdentityUrls(seller) });
  } catch (err) {
    next(err);
  }
});

const updateSellerSchema = z.object({
  shopName: z.string().trim().min(2, "Tên shop tối thiểu 2 ký tự").optional(),
  bankName: z.string().trim().max(120).optional(),
  bankAccountNumber: z.string().trim().max(50).optional(),
  bankAccountName: z.string().trim().max(120).optional(),
  pickupAddress: z.string().trim().max(300).optional(),
});

router.patch("/sellers/:id", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const parsed = updateSellerSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        success: false,
        message: "Dữ liệu cập nhật shop không hợp lệ",
        errors: parsed.error.flatten().fieldErrors,
      });
      return;
    }

    const sellerId = String(req.params.id);
    const existing = await prisma.sellerProfile.findUnique({ where: { id: sellerId } });
    if (!existing) {
      res.status(404).json({ success: false, message: "Không tìm thấy thông tin shop" });
      return;
    }

    const { shopName, bankName, bankAccountNumber, bankAccountName, pickupAddress } = parsed.data;
    const updated = await prisma.$transaction(async (tx) => {
      const nextSeller = await tx.sellerProfile.update({
        where: { id: sellerId },
        data: {
          ...(shopName !== undefined ? { shopName } : {}),
          ...(bankName !== undefined ? { bankName } : {}),
          ...(bankAccountNumber !== undefined ? { bankAccountNumber } : {}),
          ...(bankAccountName !== undefined ? { bankAccountName } : {}),
          ...(pickupAddress !== undefined ? { pickupAddress } : {}),
        },
        include: sellerProfileInclude,
      });

      await createAdminActionLog(tx, {
        adminId: req.user!.userId,
        actionType: "SELLER_UPDATE",
        targetType: "SELLER_PROFILE",
        targetId: sellerId,
        note: `Updated shop profile ${nextSeller.shopName}`,
      });

      return nextSeller;
    });

    res.json({ success: true, message: "Đã cập nhật thông tin shop", data: updated });
  } catch (err) {
    next(err);
  }
});

router.delete("/sellers/:id", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const sellerId = String(req.params.id);
    const existing = await prisma.sellerProfile.findUnique({
      where: { id: sellerId },
      include: { user: { select: { id: true, email: true, role: true } } },
    });

    if (!existing) {
      res.status(404).json({ success: false, message: "Không tìm thấy thông tin shop" });
      return;
    }

    await prisma.$transaction(async (tx) => {
      await tx.product.updateMany({
        where: {
          sellerId: existing.userId,
          status: { in: ["ACTIVE", "PENDING_REVIEW"] },
        },
        data: { status: "HIDDEN" },
      });

      if (existing.user.role === "SELLER") {
        await tx.user.update({
          where: { id: existing.userId },
          data: { role: "BUYER" },
        });
      }

      await tx.sellerProfile.delete({ where: { id: sellerId } });

      await createAdminActionLog(tx, {
        adminId: req.user!.userId,
        actionType: "SELLER_DELETE",
        targetType: "SELLER_PROFILE",
        targetId: sellerId,
        note: `Deleted shop ${existing.shopName} (${existing.user.email})`,
      });
    });

    res.json({ success: true, message: `Đã xoá shop ${existing.shopName}` });
  } catch (err) {
    next(err);
  }
});

router.post("/sellers/:id/approve", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const sellerId = String(req.params.id);
    const existing = await prisma.sellerProfile.findUnique({
      where: { id: sellerId },
      include: { user: { select: { id: true, email: true, name: true } } },
    });

    if (!existing) {
      res.status(404).json({ success: false, message: "Seller profile not found" });
      return;
    }

    if (existing.status !== "PENDING" && existing.status !== "REJECTED") {
      res.status(409).json({ success: false, message: "Seller profile is not approvable" });
      return;
    }

    const now = new Date();
    const seller = await prisma.$transaction(async (tx) => {
      const updated = await tx.sellerProfile.update({
        where: { id: sellerId },
        data: {
          status: "APPROVED",
          rejectedReason: null,
          reviewedBy: req.user!.userId,
          reviewedAt: now,
        },
        include: sellerProfileInclude,
      });

      await tx.user.update({
        where: { id: existing.userId },
        data: { role: "SELLER" },
      });

      await tx.sellerStatusHistory.create({
        data: {
          sellerProfileId: sellerId,
          fromStatus: existing.status,
          toStatus: "APPROVED",
          actorId: req.user!.userId,
          reason: "Approved by admin",
        },
      });

      await createAdminActionLog(tx, {
        adminId: req.user!.userId,
        actionType: "SELLER_APPROVE",
        targetType: "SELLER_PROFILE",
        targetId: sellerId,
        note: "Approved seller profile",
      });

      return updated;
    });

    await sendSellerReviewResultEmail({
      to: existing.user.email,
      name: existing.user.name,
      shopName: existing.shopName,
      approved: true,
    });

    res.json({ success: true, message: "Seller approved", data: seller });
  } catch (err) {
    next(err);
  }
});

router.post("/sellers/:id/reject", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const parsed = reasonSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, message: "Validation error", errors: parsed.error.flatten().fieldErrors });
      return;
    }

    const sellerId = String(req.params.id);
    const existing = await prisma.sellerProfile.findUnique({
      where: { id: sellerId },
      include: { user: { select: { id: true, email: true, name: true } } },
    });

    if (!existing) {
      res.status(404).json({ success: false, message: "Seller profile not found" });
      return;
    }

    if (existing.status !== "PENDING") {
      res.status(409).json({ success: false, message: "Only pending seller profiles can be rejected" });
      return;
    }

    const now = new Date();
    const seller = await prisma.$transaction(async (tx) => {
      const updated = await tx.sellerProfile.update({
        where: { id: sellerId },
        data: {
          status: "REJECTED",
          rejectedReason: parsed.data.reason,
          reviewedBy: req.user!.userId,
          reviewedAt: now,
        },
        include: sellerProfileInclude,
      });

      await tx.user.update({
        where: { id: existing.userId },
        data: { role: "BUYER" },
      });

      await tx.sellerStatusHistory.create({
        data: {
          sellerProfileId: sellerId,
          fromStatus: existing.status,
          toStatus: "REJECTED",
          actorId: req.user!.userId,
          reason: parsed.data.reason,
        },
      });

      await createAdminActionLog(tx, {
        adminId: req.user!.userId,
        actionType: "SELLER_REJECT",
        targetType: "SELLER_PROFILE",
        targetId: sellerId,
        note: parsed.data.reason,
      });

      return updated;
    });

    await sendSellerReviewResultEmail({
      to: existing.user.email,
      name: existing.user.name,
      shopName: existing.shopName,
      approved: false,
      reason: parsed.data.reason,
    });

    res.json({ success: true, message: "Seller rejected", data: seller });
  } catch (err) {
    next(err);
  }
});

router.patch("/sellers/:id/subscription", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const parsed = sellerSubscriptionSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, message: "Validation error", errors: parsed.error.flatten().fieldErrors });
      return;
    }

    const sellerId = String(req.params.id);
    const existing = await prisma.sellerProfile.findUnique({ where: { id: sellerId } });
    if (!existing) {
      res.status(404).json({ success: false, message: "Seller profile not found" });
      return;
    }

    const subscriptionPlan = parsed.data.plan as SellerSubscriptionPlan;
    const subscriptionExpiresAt = subscriptionPlan === "FREE"
      ? null
      : parsed.data.expiresAt
        ? new Date(parsed.data.expiresAt)
        : null;

    const seller = await prisma.$transaction(async (tx) => {
      const updated = await tx.sellerProfile.update({
        where: { id: sellerId },
        data: {
          subscriptionPlan,
          subscriptionExpiresAt,
        },
        include: sellerProfileInclude,
      });

      await createAdminActionLog(tx, {
        adminId: req.user!.userId,
        actionType: "SELLER_SUBSCRIPTION_UPDATE",
        targetType: "SELLER_PROFILE",
        targetId: sellerId,
        note: parsed.data.note || `Set seller subscription to ${subscriptionPlan}`,
      });

      if (subscriptionPlan === "PREMIUM") {
        const expiresLabel = subscriptionExpiresAt
          ? subscriptionExpiresAt.toLocaleDateString("vi-VN")
          : "Không giới hạn";
        await appendAdminSellerMessage(tx, {
          sellerUserId: existing.userId,
          senderId: req.user!.userId,
          senderRole: "ADMIN",
          body: [
            `[Đã kích hoạt gói Seller Premium]`,
            `Shop: ${existing.shopName}`,
            `Admin đã kích hoạt gói Premium cho shop. Hiệu lực đến: ${expiresLabel}.`,
          ].join("\n"),
        });
      }

      return updated;
    });

    res.json({ success: true, message: "Seller subscription updated", data: seller });
  } catch (err) {
    next(err);
  }
});

router.get("/subscription-requests", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const listQuery = getListQuery(req, res, ["createdAt", "reviewedAt", "status", "amount", "durationMonths"]);
    if (!listQuery) return;
    const { page, limit, sortBy, sortOrder } = listQuery;
    const rawStatus = req.query.status ? String(req.query.status).trim().toUpperCase() : undefined;
    const status = rawStatus === "ALL" ? undefined : mapSubscriptionRequestStatus(rawStatus) || "PENDING";
    const where: Prisma.SellerSubscriptionRequestWhereInput = status ? { status } : {};

    const [data, total] = await Promise.all([
      prisma.sellerSubscriptionRequest.findMany({
        where,
        include: subscriptionRequestInclude,
        skip: (page - 1) * limit,
        take: limit,
        orderBy: orderBy(sortBy, sortOrder) as Prisma.SellerSubscriptionRequestOrderByWithRelationInput,
      }),
      prisma.sellerSubscriptionRequest.count({ where }),
    ]);

    res.json({ success: true, data, meta: meta(total, page, limit) });
  } catch (err) {
    next(err);
  }
});

router.post("/subscription-requests/:id/approve", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const parsed = approveSubscriptionRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, message: "Validation error", errors: parsed.error.flatten().fieldErrors });
      return;
    }

    const requestId = String(req.params.id);
    const existing = await prisma.sellerSubscriptionRequest.findUnique({
      where: { id: requestId },
      include: { sellerProfile: true },
    });

    if (!existing) {
      res.status(404).json({ success: false, message: "Subscription request not found" });
      return;
    }

    if (existing.status !== "PENDING") {
      res.status(409).json({ success: false, message: "Subscription request is not pending" });
      return;
    }

    const customExpiresAt = parsed.data.expiresAt
      ? new Date(parsed.data.expiresAt)
      : undefined;

    const { updated: request, subscriptionExpiresAt, wasStacked, previousExpiresAt } = await prisma.$transaction(async (tx) => {
      const {
        subscriptionExpiresAt: nextExpiresAt,
        wasStacked: stacked,
        previousExpiresAt: prevExpiresAt,
      } = await activateSubscriptionRequest(tx, {
        requestId,
        sellerProfileId: existing.sellerProfileId,
        currentPlan: existing.sellerProfile.subscriptionPlan,
        currentExpiresAt: existing.sellerProfile.subscriptionExpiresAt,
        durationMonths: existing.durationMonths,
        reviewedBy: req.user!.userId,
        customExpiresAt,
      });

      const updated = await tx.sellerSubscriptionRequest.findUniqueOrThrow({
        where: { id: requestId },
        include: subscriptionRequestInclude,
      });

      await createAdminActionLog(tx, {
        adminId: req.user!.userId,
        actionType: "SELLER_SUBSCRIPTION_REQUEST_APPROVE",
        targetType: "SELLER_SUBSCRIPTION_REQUEST",
        targetId: requestId,
        note:
          parsed.data.note ||
          `${stacked ? "Extended" : "Approved"} ${existing.plan} for ${existing.durationMonths} month(s)`,
      });

      const memoText = buildSubscriptionTransferContent(
        existing.paymentReference || existing.id,
        existing.durationMonths
      );
      const statusDetail =
        stacked && prevExpiresAt
          ? `Admin đã kiểm tra chuyển khoản và cộng dồn thêm ${existing.durationMonths} tháng gói Premium (từ ${prevExpiresAt.toLocaleDateString("vi-VN")} đến ${nextExpiresAt.toLocaleDateString("vi-VN")}).`
          : `Admin đã kiểm tra chuyển khoản và kích hoạt thành công gói Premium ${existing.durationMonths} tháng. Hiệu lực đến: ${nextExpiresAt.toLocaleDateString("vi-VN")}.`;

      await appendAdminSellerMessage(tx, {
        sellerUserId: existing.sellerProfile.userId,
        senderId: req.user!.userId,
        senderRole: "ADMIN",
        body: [
          `[Đã kích hoạt gói Seller Premium ${existing.durationMonths} tháng]`,
          `Shop: ${existing.sellerProfile.shopName}`,
          `Nội dung CK: ${memoText}`,
          statusDetail,
        ].join("\n"),
      });

      return { updated, subscriptionExpiresAt: nextExpiresAt, wasStacked: stacked, previousExpiresAt: prevExpiresAt };
    });

    res.json({
      success: true,
      message: wasStacked
        ? `Đã cộng dồn +${existing.durationMonths} tháng gói Premium`
        : "Seller Premium request approved",
      data: request,
      subscriptionExpiresAt,
      wasStacked,
      previousExpiresAt,
    });
  } catch (err) {
    next(err);
  }
});

router.post("/subscription-requests/:id/reject", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const parsed = reasonSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, message: "Validation error", errors: parsed.error.flatten().fieldErrors });
      return;
    }

    const requestId = String(req.params.id);
    const existing = await prisma.sellerSubscriptionRequest.findUnique({
      where: { id: requestId },
      include: { sellerProfile: true },
    });
    if (!existing) {
      res.status(404).json({ success: false, message: "Subscription request not found" });
      return;
    }

    if (existing.status !== "PENDING") {
      res.status(409).json({ success: false, message: "Subscription request is not pending" });
      return;
    }

    const request = await prisma.$transaction(async (tx) => {
      const updated = await tx.sellerSubscriptionRequest.update({
        where: { id: requestId },
        data: {
          status: "REJECTED",
          reviewedBy: req.user!.userId,
          reviewedAt: new Date(),
          rejectedReason: parsed.data.reason,
        },
        include: subscriptionRequestInclude,
      });

      await createAdminActionLog(tx, {
        adminId: req.user!.userId,
        actionType: "SELLER_SUBSCRIPTION_REQUEST_REJECT",
        targetType: "SELLER_SUBSCRIPTION_REQUEST",
        targetId: requestId,
        note: parsed.data.reason,
      });

      await appendAdminSellerMessage(tx, {
        sellerUserId: existing.sellerProfile.userId,
        senderId: req.user!.userId,
        senderRole: "ADMIN",
        body: [
          `[Từ chối kích hoạt gói Seller Premium ${existing.durationMonths} tháng]`,
          `Shop: ${existing.sellerProfile.shopName}`,
          `Lý do: ${parsed.data.reason}`,
        ].join("\n"),
      });

      return updated;
    });

    res.json({
      success: true,
      message: "Seller Premium request rejected",
      data: request,
    });
  } catch (err) {
    next(err);
  }
});

router.delete("/subscription-requests/:id", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const requestId = String(req.params.id);
    const existing = await prisma.sellerSubscriptionRequest.findUnique({
      where: { id: requestId },
      include: { sellerProfile: { select: { shopName: true } } },
    });

    if (!existing) {
      res.status(404).json({ success: false, message: "Không tìm thấy giao dịch kích hoạt gói" });
      return;
    }

    await prisma.$transaction(async (tx) => {
      await tx.sellerSubscriptionRequest.delete({ where: { id: requestId } });
      await createAdminActionLog(tx, {
        adminId: req.user!.userId,
        actionType: "SELLER_SUBSCRIPTION_REQUEST_DELETE",
        targetType: "SELLER_SUBSCRIPTION_REQUEST",
        targetId: requestId,
        note: `Deleted ${existing.plan} (${existing.durationMonths}m) for ${existing.sellerProfile.shopName}${existing.paymentReference ? ` [${existing.paymentReference}]` : ""}`,
      });
    });

    res.json({
      success: true,
      message: "Đã xoá giao dịch kích hoạt gói Premium",
    });
  } catch (err) {
    next(err);
  }
});

const adminUserSelect = {
  id: true,
  email: true,
  name: true,
  avatar: true,
  phone: true,
  address: true,
  role: true,
  reputation: true,
  totalSales: true,
  totalBids: true,
  isVerified: true,
  isBanned: true,
  bannedReason: true,
  bannedAt: true,
  sellerProfile: {
    select: {
      id: true,
      shopName: true,
      status: true,
      subscriptionPlan: true,
      subscriptionExpiresAt: true,
      pickupAddress: true,
      bankName: true,
      bankAccountName: true,
      createdAt: true,
    },
  },
  createdAt: true,
} satisfies Prisma.UserSelect;

router.get("/users", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const listQuery = getListQuery(req, res, ["createdAt", "email", "name", "role"]);
    if (!listQuery) return;
    const { page, limit, sortBy, sortOrder } = listQuery;
    const search = req.query.search ? String(req.query.search).trim() : undefined;
    const status = req.query.status ? String(req.query.status).toLowerCase() : undefined;
    const where: Prisma.UserWhereInput = {
      ...(search && {
        OR: [
          { email: { contains: search, mode: "insensitive" } },
          { name: { contains: search, mode: "insensitive" } },
          { phone: { contains: search, mode: "insensitive" } },
        ],
      }),
      ...(status === "banned" ? { isBanned: true } : {}),
      ...(status === "active" ? { isBanned: false } : {}),
    };

    const [data, total] = await Promise.all([
      prisma.user.findMany({
        where,
        select: adminUserSelect,
        skip: (page - 1) * limit,
        take: limit,
        orderBy: orderBy(sortBy, sortOrder) as Prisma.UserOrderByWithRelationInput,
      }),
      prisma.user.count({ where }),
    ]);

    res.json({ success: true, data, meta: meta(total, page, limit) });
  } catch (err) {
    next(err);
  }
});

router.patch("/users/:id/ban", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const parsed = reasonSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, message: "Validation error", errors: parsed.error.flatten().fieldErrors });
      return;
    }

    const userId = String(req.params.id);
    if (userId === req.user!.userId) {
      res.status(400).json({ success: false, message: "Admin cannot ban self" });
      return;
    }

    const user = await prisma.user.findUnique({ where: { id: userId } });
    if (!user) {
      res.status(404).json({ success: false, message: "User not found" });
      return;
    }

    const updated = await prisma.$transaction(async (tx) => {
      const banned = await tx.user.update({
        where: { id: userId },
        data: { isBanned: true, bannedReason: parsed.data.reason, bannedAt: new Date() },
        select: { id: true, email: true, name: true, role: true, isBanned: true, bannedReason: true, bannedAt: true },
      });

      await createAdminActionLog(tx, {
        adminId: req.user!.userId,
        actionType: "USER_BAN",
        targetType: "USER",
        targetId: userId,
        note: parsed.data.reason,
      });

      return banned;
    });

    res.json({ success: true, message: "User banned", data: updated });
  } catch (err) {
    next(err);
  }
});

router.patch("/users/:id/unban", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const userId = String(req.params.id);
    const user = await prisma.user.findUnique({ where: { id: userId } });
    if (!user) {
      res.status(404).json({ success: false, message: "User not found" });
      return;
    }

    const updated = await prisma.$transaction(async (tx) => {
      const unbanned = await tx.user.update({
        where: { id: userId },
        data: { isBanned: false, bannedReason: null, bannedAt: null },
        select: { id: true, email: true, name: true, role: true, isBanned: true },
      });

      await createAdminActionLog(tx, {
        adminId: req.user!.userId,
        actionType: "USER_UNBAN",
        targetType: "USER",
        targetId: userId,
      });

      return unbanned;
    });

    res.json({ success: true, message: "User unbanned", data: updated });
  } catch (err) {
    next(err);
  }
});

router.get("/products", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const listQuery = getListQuery(req, res, ["createdAt", "price", "title", "status", "viewCount", "availabilityStatus"]);
    if (!listQuery) return;
    const { page, limit, sortBy, sortOrder } = listQuery;
    const status = mapProductStatus(req.query.status);
    const sellerId = req.query.sellerId ? String(req.query.sellerId) : undefined;
    const where: Prisma.ProductWhereInput = {
      ...(status && { status }),
      ...(sellerId && { sellerId }),
    };

    const [data, total] = await Promise.all([
      prisma.product.findMany({
        where,
        include: {
          seller: {
            select: {
              id: true,
              email: true,
              name: true,
              role: true,
              sellerProfile: { select: { shopName: true, status: true, subscriptionPlan: true, subscriptionExpiresAt: true } },
            },
          },
        },
        skip: (page - 1) * limit,
        take: limit,
        orderBy: orderBy(sortBy, sortOrder) as Prisma.ProductOrderByWithRelationInput,
      }),
      prisma.product.count({ where }),
    ]);

    res.json({ success: true, data, meta: meta(total, page, limit) });
  } catch (err) {
    next(err);
  }
});

router.patch("/products/:id/approve", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const productId = String(req.params.id);
    const existing = await prisma.product.findUnique({ where: { id: productId } });
    if (!existing) {
      res.status(404).json({ success: false, message: "Product not found" });
      return;
    }

    const product = await prisma.$transaction(async (tx) => {
      const approved = await tx.product.update({
        where: { id: productId },
        data: {
          status: "ACTIVE",
          reviewNote: null,
          reviewedAt: new Date(),
        },
      });

      await createAdminActionLog(tx, {
        adminId: req.user!.userId,
        actionType: "PRODUCT_APPROVE",
        targetType: "PRODUCT",
        targetId: productId,
        note: "Approved product listing",
      });

      return approved;
    });

    void notify({ userId: existing.sellerId, type: "PRODUCT_APPROVED", title: "Món đồ đã được duyệt", body: `"${existing.title}" đã lên cửa hàng.`, link: "/seller/inventory" });
    res.json({ success: true, message: "Product approved", data: product });
  } catch (err) {
    next(err);
  }
});

router.patch("/products/:id/reject", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const parsed = reasonSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, message: "Validation error", errors: parsed.error.flatten().fieldErrors });
      return;
    }

    const productId = String(req.params.id);
    const existing = await prisma.product.findUnique({ where: { id: productId } });
    if (!existing) {
      res.status(404).json({ success: false, message: "Product not found" });
      return;
    }

    const product = await prisma.$transaction(async (tx) => {
      const rejected = await tx.product.update({
        where: { id: productId },
        data: {
          status: "REJECTED",
          reviewNote: parsed.data.reason,
          reviewedAt: new Date(),
        },
      });

      await createAdminActionLog(tx, {
        adminId: req.user!.userId,
        actionType: "PRODUCT_REJECT",
        targetType: "PRODUCT",
        targetId: productId,
        note: parsed.data.reason,
      });

      // Món bị từ chối thì hoàn lại phí đăng đã trừ trong ví.
      await refundListingFee(tx, productId, existing.title);
      return rejected;
    });

    void notify({ userId: existing.sellerId, type: "PRODUCT_REJECTED", title: "Món đồ bị từ chối", body: `"${existing.title}": ${parsed.data.reason}. Phí đăng đã hoàn vào ví.`, link: "/seller/inventory" });
    res.json({ success: true, message: "Product rejected", data: product });
  } catch (err) {
    next(err);
  }
});

router.patch("/products/:id/hide", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const parsed = reasonSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, message: "Validation error", errors: parsed.error.flatten().fieldErrors });
      return;
    }

    const productId = String(req.params.id);
    const existing = await prisma.product.findUnique({ where: { id: productId } });
    if (!existing) {
      res.status(404).json({ success: false, message: "Product not found" });
      return;
    }

    const activeOrder = await hasActiveProductOrder(productId);
    if (activeOrder) {
      res.status(409).json({
        success: false,
        message: "Product has an active order and cannot be hidden",
        orderId: activeOrder.id,
        orderStatus: activeOrder.status,
      });
      return;
    }

    const product = await prisma.$transaction(async (tx) => {
      const hidden = await tx.product.update({
        where: { id: productId },
        data: { status: "HIDDEN" },
      });

      await createAdminActionLog(tx, {
        adminId: req.user!.userId,
        actionType: "PRODUCT_HIDE",
        targetType: "PRODUCT",
        targetId: productId,
        note: parsed.data.reason,
      });

      return hidden;
    });

    res.json({ success: true, message: "Product hidden", data: product });
  } catch (err) {
    next(err);
  }
});

router.delete("/products/:id", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const parsed = reasonSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, message: "Validation error", errors: parsed.error.flatten().fieldErrors });
      return;
    }

    const productId = String(req.params.id);
    const existing = await prisma.product.findUnique({ where: { id: productId } });
    if (!existing) {
      res.status(404).json({ success: false, message: "Product not found" });
      return;
    }

    const activeOrder = await hasActiveProductOrder(productId);
    if (activeOrder) {
      res.status(409).json({
        success: false,
        message: "Product has an active order and cannot be removed",
        orderId: activeOrder.id,
        orderStatus: activeOrder.status,
      });
      return;
    }

    const product = await prisma.$transaction(async (tx) => {
      const removed = await tx.product.update({
        where: { id: productId },
        data: { status: "REMOVED" },
      });

      await createAdminActionLog(tx, {
        adminId: req.user!.userId,
        actionType: "PRODUCT_REMOVE",
        targetType: "PRODUCT",
        targetId: productId,
        note: parsed.data.reason,
      });

      return removed;
    });

    res.json({ success: true, message: "Product removed", data: product });
  } catch (err) {
    next(err);
  }
});

router.get("/reports", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const listQuery = getListQuery(req, res, ["createdAt", "status", "resolvedAt"]);
    if (!listQuery) return;
    const { page, limit, sortBy, sortOrder } = listQuery;
    const status = mapReportStatus(req.query.status);
    const where: Prisma.ReportWhereInput = status ? { status } : {};

    const [data, total] = await Promise.all([
      prisma.report.findMany({
        where,
        include: reportInclude,
        skip: (page - 1) * limit,
        take: limit,
        orderBy: orderBy(sortBy, sortOrder) as Prisma.ReportOrderByWithRelationInput,
      }),
      prisma.report.count({ where }),
    ]);

    res.json({ success: true, data, meta: meta(total, page, limit) });
  } catch (err) {
    next(err);
  }
});

router.get("/reports/:id", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const report = await prisma.report.findUnique({
      where: { id: String(req.params.id) },
      include: reportInclude,
    });

    if (!report) {
      res.status(404).json({ success: false, message: "Report not found" });
      return;
    }

    res.json({ success: true, data: report });
  } catch (err) {
    next(err);
  }
});

router.post("/reports/:id/resolve", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const parsed = resolveReportSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, message: "Validation error", errors: parsed.error.flatten().fieldErrors });
      return;
    }

    const reportId = String(req.params.id);
    const existing = await prisma.report.findUnique({ where: { id: reportId } });
    if (!existing) {
      res.status(404).json({ success: false, message: "Report not found" });
      return;
    }

    if (existing.status !== "OPEN") {
      res.status(409).json({ success: false, message: "Report already resolved" });
      return;
    }

    const actionMap: Record<string, ReportResolutionAction> = {
      warn: "WARN",
      suspend: "SUSPEND",
      dismiss: "DISMISS",
    };
    const resolutionAction = actionMap[parsed.data.action];
    const reportStatus: ReportStatus = resolutionAction === "DISMISS" ? "DISMISSED" : "RESOLVED";

    const sellerUserId = resolutionAction === "SUSPEND" ? await getSellerUserIdFromReportTarget(existing) : null;

    const report = await prisma.$transaction(async (tx) => {
      const updated = await tx.report.update({
        where: { id: reportId },
        data: {
          status: reportStatus,
          resolutionAction,
          resolutionNote: parsed.data.note,
          resolvedBy: req.user!.userId,
          resolvedAt: new Date(),
        },
        include: reportInclude,
      });

      if (sellerUserId) {
        const profile = await tx.sellerProfile.findUnique({ where: { userId: sellerUserId } });
        if (profile) {
          await tx.sellerProfile.update({
            where: { id: profile.id },
            data: { status: "SUSPENDED" },
          });
          await tx.user.update({
            where: { id: sellerUserId },
            data: { role: "BUYER" },
          });
          await tx.sellerStatusHistory.create({
            data: {
              sellerProfileId: profile.id,
              fromStatus: profile.status,
              toStatus: "SUSPENDED",
              actorId: req.user!.userId,
              reason: parsed.data.note || "Suspended from report resolution",
            },
          });
        }
      }

      await createAdminActionLog(tx, {
        adminId: req.user!.userId,
        actionType: `REPORT_${resolutionAction}`,
        targetType: "REPORT",
        targetId: reportId,
        note: parsed.data.note,
      });

      return updated;
    });

    res.json({ success: true, message: "Report resolved", data: report });
  } catch (err) {
    next(err);
  }
});

router.get("/orders", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const listQuery = getListQuery(req, res, ["createdAt", "totalPrice", "paymentStatus", "status", "paidAt"]);
    if (!listQuery) return;
    const { page, limit, sortBy, sortOrder } = listQuery;
    const paymentStatus = mapPaymentStatus(req.query.paymentStatus);
    const orderStatus = mapOrderStatus(req.query.orderStatus);
    const where: Prisma.OrderWhereInput = {
      ...(paymentStatus && { paymentStatus }),
      ...(orderStatus && { status: orderStatus }),
    };

    const [data, total] = await Promise.all([
      prisma.order.findMany({
        where,
        include: orderInclude,
        skip: (page - 1) * limit,
        take: limit,
        orderBy: orderBy(sortBy, sortOrder) as Prisma.OrderOrderByWithRelationInput,
      }),
      prisma.order.count({ where }),
    ]);

    res.json({ success: true, data, meta: meta(total, page, limit) });
  } catch (err) {
    next(err);
  }
});

router.patch("/orders/:id/confirm-payment", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const orderId = String(req.params.id);
    const existing = await prisma.order.findUnique({ where: { id: orderId } });
    if (!existing) {
      res.status(404).json({ success: false, message: "Order not found" });
      return;
    }
    if (existing.paymentStatus === "PAID") {
      res.status(409).json({ success: false, message: "Order payment already confirmed" });
      return;
    }

    const now = new Date();
    const paidOnTime = now.getTime() - existing.createdAt.getTime() <= UNPAID_ORDER_HOURS * 3600 * 1000;

    const order = await prisma.$transaction(async (tx) => {
      const updated = await tx.order.update({
        where: { id: orderId },
        data: {
          paymentStatus: "PAID",
          paidAt: now,
          status: existing.status === "PENDING" ? "CONFIRMED" : existing.status,
        },
        include: orderInclude,
      });

      if (paidOnTime) {
        await adjustUserReputation(tx, {
          userId: existing.buyerId,
          delta: REPUTATION_RULES.PAID_ON_TIME,
          reason: "PAID_ON_TIME",
          orderId,
          note: "Thanh toán đơn hàng đúng hạn",
        });
      }

      await createAdminActionLog(tx, {
        adminId: req.user!.userId,
        actionType: "ORDER_CONFIRM_PAYMENT",
        targetType: "ORDER",
        targetId: orderId,
      });

      return updated;
    });

    res.json({ success: true, message: "Payment confirmed", data: order });
  } catch (err) {
    next(err);
  }
});

router.post("/orders/:id/refund", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const parsed = reasonSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, message: "Validation error", errors: parsed.error.flatten().fieldErrors });
      return;
    }

    const orderId = String(req.params.id);
    const existing = await prisma.order.findUnique({ where: { id: orderId } });
    if (!existing) {
      res.status(404).json({ success: false, message: "Order not found" });
      return;
    }
    if (existing.paymentStatus !== "PAID") {
      res.status(409).json({ success: false, message: "Only paid orders can be refunded" });
      return;
    }

    const order = await prisma.$transaction(async (tx) => {
      const updated = await tx.order.update({
        where: { id: orderId },
        data: {
          paymentStatus: "REFUNDED",
          status: "REFUNDED",
        },
        include: orderInclude,
      });

      if (existing.productId) {
        await tx.product.update({
          where: { id: existing.productId },
          data: { status: "ACTIVE", availabilityStatus: "available" },
        });
      }

      await createAdminActionLog(tx, {
        adminId: req.user!.userId,
        actionType: "ORDER_REFUND",
        targetType: "ORDER",
        targetId: orderId,
        note: parsed.data.reason,
      });

      return updated;
    });

    res.json({ success: true, message: "Order refunded", data: order });
  } catch (err) {
    next(err);
  }
});

const formatLocalDateKey = (value: Date) => {
  const year = value.getFullYear();
  const month = String(value.getMonth() + 1).padStart(2, "0");
  const day = String(value.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
};

router.get("/stats/overview", async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const now = new Date();
    const todayStart = new Date(now);
    todayStart.setHours(0, 0, 0, 0);

    const paidValidWhere: Prisma.OrderWhereInput = {
      paymentStatus: "PAID",
      status: { notIn: ["CANCELLED", "REFUNDED"] },
    };

    const [
      totalUsers,
      totalUsersAll,
      totalAccountsAll,
      totalAdmins,
      totalSellersApproved,
      totalSellersAll,
      activePremiumSellersCount,
      totalProducts,
      totalOrders,
      todayOrders,
      cancelledOrdersAggregate,
      pendingSellersCount,
      openReportsCount,
      paidOrders,
      approvedSubscriptions,
      pendingSubscriptions,
    ] = await Promise.all([
      prisma.user.count({ where: { role: "BUYER", isBanned: false } }),
      prisma.user.count({ where: { role: "BUYER" } }),
      prisma.user.count(),
      prisma.user.count({ where: { role: "ADMIN", isBanned: false } }),
      prisma.sellerProfile.count({ where: { status: "APPROVED", user: { isBanned: false } } }),
      prisma.sellerProfile.count({ where: { status: "APPROVED" } }),
      prisma.sellerProfile.count({
        where: {
          status: "APPROVED",
          user: { isBanned: false },
          subscriptionPlan: "PREMIUM",
          OR: [{ subscriptionExpiresAt: null }, { subscriptionExpiresAt: { gt: now } }],
        },
      }),
      prisma.product.count({ where: { status: { not: "REMOVED" } } }),
      prisma.order.count(),
      prisma.order.count({ where: { createdAt: { gte: todayStart } } }),
      prisma.order.aggregate({
        where: { status: { in: ["CANCELLED", "REFUNDED"] } },
        _count: { _all: true },
        _sum: { totalPrice: true },
      }),
      prisma.sellerProfile.count({ where: { status: "PENDING" } }),
      prisma.report.count({ where: { status: "OPEN" } }),
      prisma.order.findMany({
        where: paidValidWhere,
        select: {
          id: true,
          totalPrice: true,
          platformFeeRate: true,
          platformFeeAmount: true,
          sellerPayoutAmount: true,
          payoutPaidAt: true,
        },
      }),
      prisma.sellerSubscriptionRequest.findMany({
        where: { status: "APPROVED" },
        include: {
          sellerProfile: {
            select: {
              id: true,
              shopName: true,
              subscriptionPlan: true,
              subscriptionExpiresAt: true,
            },
          },
        },
        orderBy: [{ reviewedAt: "desc" }, { createdAt: "desc" }],
      }),
      prisma.sellerSubscriptionRequest.findMany({
        where: { status: "PENDING" },
        include: {
          sellerProfile: {
            select: {
              id: true,
              shopName: true,
              subscriptionPlan: true,
              subscriptionExpiresAt: true,
            },
          },
        },
        orderBy: { createdAt: "desc" },
      }),
    ]);

    const feeRate = Number(process.env.PLATFORM_FEE_PERCENT || 5);
    let gmvTotal = 0;
    let platformFeesTotal = 0;
    let theoreticalFeesTotal = 0;
    let sellerNetTotal = 0;
    let paidOutToSellersTotal = 0;
    let pendingPayoutTotal = 0;
    let feeAppliedOrdersCount = 0;
    let zeroFeeOrdersCount = 0;
    let settledOrdersCount = 0;
    let pendingPayoutOrdersCount = 0;

    for (const o of paidOrders) {
      const fee = Math.round(o.platformFeeAmount ?? (o.totalPrice * feeRate) / 100);
      const standardFee = Math.round((o.totalPrice * feeRate) / 100);
      const net = Math.round(o.sellerPayoutAmount ?? o.totalPrice - fee);
      gmvTotal += o.totalPrice;
      platformFeesTotal += fee;
      theoreticalFeesTotal += standardFee;
      sellerNetTotal += net;
      if (fee > 0) feeAppliedOrdersCount += 1;
      else zeroFeeOrdersCount += 1;
      if (o.payoutPaidAt) {
        paidOutToSellersTotal += net;
        settledOrdersCount += 1;
      } else {
        pendingPayoutTotal += net;
        pendingPayoutOrdersCount += 1;
      }
    }

    const premiumRevenueTotal = approvedSubscriptions.reduce(
      (sum, item) => sum + Number(item.amount ?? item.durationMonths * PREMIUM_MONTHLY_PRICE),
      0
    );
    const premiumApprovedMonths = approvedSubscriptions.reduce(
      (sum, item) => sum + item.durationMonths,
      0
    );
    const premiumPendingTotal = pendingSubscriptions.reduce(
      (sum, item) => sum + Number(item.amount ?? item.durationMonths * PREMIUM_MONTHLY_PRICE),
      0
    );
    const totalPlatformRevenue = platformFeesTotal + premiumRevenueTotal;
    const theoreticalPlatformRevenue = theoreticalFeesTotal + premiumRevenueTotal;

    const mapSubItem = (item: (typeof approvedSubscriptions)[number]) => ({
      id: item.id,
      shopName: item.sellerProfile.shopName,
      plan: item.plan,
      durationMonths: item.durationMonths,
      unitMonthlyPrice: PREMIUM_MONTHLY_PRICE,
      amount: Number(item.amount ?? item.durationMonths * PREMIUM_MONTHLY_PRICE),
      paymentReference: item.paymentReference,
      status: item.status,
      reviewedAt: item.reviewedAt,
      createdAt: item.createdAt,
    });

    res.json({
      success: true,
      data: {
        total_users: totalUsers,
        total_users_all: totalUsersAll,
        total_accounts_all: totalAccountsAll,
        total_admins: totalAdmins,
        total_sellers_approved: totalSellersApproved,
        total_sellers_all: totalSellersAll,
        active_premium_sellers_count: activePremiumSellersCount,
        total_products: totalProducts,
        total_orders: totalOrders,
        today_orders: todayOrders,
        paid_orders_count: paidOrders.length,
        cancelled_orders_count: cancelledOrdersAggregate._count._all,
        cancelled_orders_gmv: cancelledOrdersAggregate._sum.totalPrice || 0,
        gmv_total: gmvTotal,
        pending_sellers_count: pendingSellersCount,
        open_reports_count: openReportsCount,
        fee_rate_percent: feeRate,
        platform_fees_total: platformFeesTotal,
        theoretical_fees_total: theoreticalFeesTotal,
        fee_applied_orders_count: feeAppliedOrdersCount,
        zero_fee_orders_count: zeroFeeOrdersCount,
        seller_net_total: sellerNetTotal,
        paid_out_to_sellers_total: paidOutToSellersTotal,
        settled_orders_count: settledOrdersCount,
        pending_payout_total: pendingPayoutTotal,
        pending_payout_orders_count: pendingPayoutOrdersCount,
        premium_monthly_price: PREMIUM_MONTHLY_PRICE,
        premium_revenue_total: premiumRevenueTotal,
        premium_approved_count: approvedSubscriptions.length,
        premium_approved_months: premiumApprovedMonths,
        premium_pending_total: premiumPendingTotal,
        premium_pending_count: pendingSubscriptions.length,
        total_platform_revenue: totalPlatformRevenue,
        theoretical_platform_revenue: theoreticalPlatformRevenue,
        premium_transactions: approvedSubscriptions.map(mapSubItem),
        premium_pending_transactions: pendingSubscriptions.map(mapSubItem),
      },
    });
  } catch (err) {
    next(err);
  }
});

router.get("/stats/growth", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const range = req.query.range === "month" ? "month" : "week";
    const days = range === "month" ? 30 : 7;
    const from = new Date();
    from.setHours(0, 0, 0, 0);
    from.setDate(from.getDate() - (days - 1));

    const [users, orders] = await Promise.all([
      prisma.user.findMany({ where: { createdAt: { gte: from } }, select: { createdAt: true } }),
      prisma.order.findMany({
        where: { createdAt: { gte: from } },
        select: { createdAt: true, totalPrice: true, paymentStatus: true, status: true },
      }),
    ]);

    const buckets = new Map<string, { date: string; users_new: number; orders_new: number; gmv: number }>();
    for (let i = 0; i < days; i += 1) {
      const date = new Date(from);
      date.setDate(from.getDate() + i);
      const key = formatLocalDateKey(date);
      buckets.set(key, { date: key, users_new: 0, orders_new: 0, gmv: 0 });
    }

    for (const user of users) {
      const key = formatLocalDateKey(user.createdAt);
      const bucket = buckets.get(key);
      if (bucket) bucket.users_new += 1;
    }

    for (const order of orders) {
      const key = formatLocalDateKey(order.createdAt);
      const bucket = buckets.get(key);
      if (!bucket) continue;
      bucket.orders_new += 1;
      if (order.paymentStatus === "PAID" && order.status !== "CANCELLED" && order.status !== "REFUNDED") {
        bucket.gmv += order.totalPrice;
      }
    }

    res.json({ success: true, range, data: Array.from(buckets.values()) });
  } catch (err) {
    next(err);
  }
});

router.get("/stats/top-sellers", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const limit = Math.min(50, Math.max(1, parseInt(String(req.query.limit || 10))));
    const feeRate = Number(process.env.PLATFORM_FEE_PERCENT || 5);
    const paidOrders = await prisma.order.findMany({
      where: { paymentStatus: "PAID", status: { notIn: ["CANCELLED", "REFUNDED"] } },
      select: {
        sellerId: true,
        totalPrice: true,
        platformFeeAmount: true,
        sellerPayoutAmount: true,
        payoutPaidAt: true,
      },
    });

    const sellerTotals = new Map<
      string,
      {
        total_orders: number;
        gmv_total: number;
        platform_fee_total: number;
        seller_net_total: number;
        paid_out_total: number;
        pending_payout_total: number;
      }
    >();

    for (const o of paidOrders) {
      const fee = Math.round(o.platformFeeAmount ?? (o.totalPrice * feeRate) / 100);
      const net = Math.round(o.sellerPayoutAmount ?? o.totalPrice - fee);
      const current = sellerTotals.get(o.sellerId) ?? {
        total_orders: 0,
        gmv_total: 0,
        platform_fee_total: 0,
        seller_net_total: 0,
        paid_out_total: 0,
        pending_payout_total: 0,
      };
      current.total_orders += 1;
      current.gmv_total += o.totalPrice;
      current.platform_fee_total += fee;
      current.seller_net_total += net;
      if (o.payoutPaidAt) current.paid_out_total += net;
      else current.pending_payout_total += net;
      sellerTotals.set(o.sellerId, current);
    }

    const sorted = Array.from(sellerTotals.entries())
      .sort((a, b) => b[1].gmv_total - a[1].gmv_total)
      .slice(0, limit);

    const sellerIds = sorted.map(([sellerId]) => sellerId);
    const sellers = await prisma.user.findMany({
      where: { id: { in: sellerIds } },
      select: {
        id: true,
        email: true,
        name: true,
        reputation: true,
        sellerProfile: { select: { shopName: true, status: true, subscriptionPlan: true, subscriptionExpiresAt: true } },
      },
    });
    const sellerById = new Map(sellers.map((seller) => [seller.id, seller]));

    const data = sorted.map(([sellerId, totals]) => ({
      seller: sellerById.get(sellerId) || { id: sellerId },
      ...totals,
    }));

    res.json({ success: true, data });
  } catch (err) {
    next(err);
  }
});

// ─── Extra Admin Management Routes (Users, Role, Reputation, Payout, Settings) ──

const createUserSchema = z.object({
  email: z.string().trim().email("Email không hợp lệ"),
  name: z.string().trim().min(2, "Họ tên tối thiểu 2 ký tự"),
  password: z.string().min(6, "Mật khẩu tối thiểu 6 ký tự"),
  phone: z.string().trim().optional(),
  address: z.string().trim().optional(),
  role: z.enum(["BUYER", "SELLER"]).default("BUYER"),
  shopName: z.string().trim().optional(),
});

router.post("/users", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const parsed = createUserSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, message: "Dữ liệu tạo tài khoản không hợp lệ", errors: parsed.error.flatten().fieldErrors });
      return;
    }
    const { email, name, password, phone, address, role, shopName } = parsed.data;
    const normalizedEmail = email.toLowerCase();
    const existing = await prisma.user.findUnique({ where: { email: normalizedEmail } });
    if (existing) {
      res.status(409).json({ success: false, message: "Email đã tồn tại" });
      return;
    }

    const passwordHash = await bcrypt.hash(password, 12);
    const created = await prisma.$transaction(async (tx) => {
      const user = await tx.user.create({
        data: {
          email: normalizedEmail,
          name,
          password: passwordHash,
          phone: phone || null,
          address: address || null,
          role,
          isVerified: true,
          reputation: INITIAL_REPUTATION,
        },
        select: { id: true },
      });
      if (role === "SELLER") {
        await tx.sellerProfile.create({
          data: {
            userId: user.id,
            shopName: shopName || name,
            idCardFrontUrl: "admin-verified",
            idCardBackUrl: "admin-verified",
            bankAccountName: name,
            bankAccountNumber: "0000000000",
            bankName: "Techcombank",
            pickupAddress: address || "Admin created",
            status: "APPROVED",
            reviewedBy: req.user!.userId,
            reviewedAt: new Date(),
          },
        });
      }
      await createAdminActionLog(tx, {
        adminId: req.user!.userId,
        actionType: "USER_CREATE",
        targetType: "USER",
        targetId: user.id,
        note: `Created ${role} ${normalizedEmail}`,
      });
      return tx.user.findUniqueOrThrow({ where: { id: user.id }, select: adminUserSelect });
    });

    res.status(201).json({ success: true, message: "Đã tạo người dùng mới", data: created });
  } catch (err) {
    next(err);
  }
});

const updateUserSchema = z.object({
  name: z.string().trim().min(2, "Họ tên tối thiểu 2 ký tự").optional(),
  email: z.string().trim().email("Email không hợp lệ").optional(),
  phone: z.string().trim().max(30, "Số điện thoại tối đa 30 ký tự").optional(),
  address: z.string().trim().max(300, "Địa chỉ tối đa 300 ký tự").optional(),
  password: z.union([z.literal(""), z.string().min(6, "Mật khẩu mới tối thiểu 6 ký tự")]).optional(),
});

router.patch("/users/:id", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const userId = String(req.params.id);
    const parsed = updateUserSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        success: false,
        message: "Dữ liệu cập nhật tài khoản không hợp lệ",
        errors: parsed.error.flatten().fieldErrors,
      });
      return;
    }

    const existing = await prisma.user.findUnique({ where: { id: userId } });
    if (!existing) {
      res.status(404).json({ success: false, message: "Không tìm thấy người dùng" });
      return;
    }

    const { name, email, phone, address, password } = parsed.data;
    const normalizedEmail = email ? email.toLowerCase() : undefined;
    if (normalizedEmail && normalizedEmail !== existing.email) {
      const conflict = await prisma.user.findUnique({ where: { email: normalizedEmail } });
      if (conflict) {
        res.status(409).json({ success: false, message: "Email đã được sử dụng bởi tài khoản khác" });
        return;
      }
    }

    const passwordHash = password && password.length > 0 ? await bcrypt.hash(password, 12) : undefined;
    const updated = await prisma.$transaction(async (tx) => {
      const nextUser = await tx.user.update({
        where: { id: userId },
        data: {
          ...(name !== undefined ? { name } : {}),
          ...(normalizedEmail !== undefined ? { email: normalizedEmail } : {}),
          ...(phone !== undefined ? { phone: phone || null } : {}),
          ...(address !== undefined ? { address: address || null } : {}),
          ...(passwordHash !== undefined ? { password: passwordHash } : {}),
        },
        select: adminUserSelect,
      });
      await createAdminActionLog(tx, {
        adminId: req.user!.userId,
        actionType: "USER_UPDATE",
        targetType: "USER",
        targetId: userId,
        note: `Updated profile${passwordHash ? " & password" : ""} for ${nextUser.email}`,
      });
      return nextUser;
    });

    res.json({ success: true, message: "Đã cập nhật thông tin thành viên", data: updated });
  } catch (err) {
    next(err);
  }
});

router.delete("/users/:id", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const userId = String(req.params.id);
    if (userId === req.user!.userId) {
      res.status(400).json({ success: false, message: "Không thể tự xoá tài khoản đang đăng nhập" });
      return;
    }

    const target = await prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, email: true, role: true },
    });
    if (!target) {
      res.status(404).json({ success: false, message: "Không tìm thấy người dùng" });
      return;
    }
    if (target.role === "ADMIN") {
      res.status(403).json({ success: false, message: "Không thể xoá tài khoản Admin" });
      return;
    }

    const [ordersAsBuyer, ordersAsSeller, productOrders, auctions, payoutsReceived, adminLogs, statusActors, payoutsPaid] =
      await Promise.all([
        prisma.order.count({ where: { buyerId: userId } }),
        prisma.order.count({ where: { sellerId: userId } }),
        prisma.order.count({ where: { product: { sellerId: userId } } }),
        prisma.auction.count({ where: { sellerId: userId } }),
        prisma.payout.count({ where: { sellerId: userId } }),
        prisma.adminActionLog.count({ where: { adminId: userId } }),
        prisma.sellerStatusHistory.count({ where: { actorId: userId } }),
        prisma.payout.count({ where: { paidBy: userId } }),
      ]);

    if (ordersAsBuyer + ordersAsSeller + productOrders + auctions + payoutsReceived > 0) {
      res.status(409).json({
        success: false,
        message: "Không thể xoá thành viên đã phát sinh đơn hàng, đấu giá hoặc thanh toán. Hãy dùng chức năng Khoá tài khoản để bảo toàn dữ liệu.",
      });
      return;
    }

    if (adminLogs + statusActors + payoutsPaid > 0) {
      res.status(409).json({
        success: false,
        message: "Không thể xoá tài khoản có lịch sử thao tác quản trị. Hãy dùng chức năng Khoá tài khoản.",
      });
      return;
    }

    await prisma.$transaction(async (tx) => {
      await tx.sellerProfile.updateMany({ where: { reviewedBy: userId }, data: { reviewedBy: null } });
      await tx.sellerSubscriptionRequest.updateMany({ where: { reviewedBy: userId }, data: { reviewedBy: null } });
      await tx.report.updateMany({ where: { resolvedBy: userId }, data: { resolvedBy: null } });
      await tx.user.delete({ where: { id: userId } });
      await createAdminActionLog(tx, {
        adminId: req.user!.userId,
        actionType: "USER_DELETE",
        targetType: "USER",
        targetId: userId,
        note: `Deleted ${target.email}`,
      });
    });

    res.json({ success: true, message: `Đã xoá thành viên ${target.email}` });
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2003") {
      res.status(409).json({
        success: false,
        message: "Tài khoản còn dữ liệu giao dịch liên kết nên không thể xoá vĩnh viễn. Hãy dùng Khoá tài khoản.",
      });
      return;
    }
    next(err);
  }
});

const resetUserPasswordSchema = z.object({
  password: z
    .string()
    .trim()
    .min(6, "Mật khẩu tối thiểu 6 ký tự")
    .max(100)
    .optional(),
});

const generateTempPassword = () => {
  const charset = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789";
  let suffix = "";
  for (let i = 0; i < 8; i += 1) {
    suffix += charset[randomInt(charset.length)];
  }
  return `Rw@${suffix}`;
};

router.patch("/users/:id/reset-password", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const parsed = resetUserPasswordSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({
        success: false,
        message: parsed.error.issues[0]?.message || "Mật khẩu không hợp lệ",
        errors: parsed.error.flatten().fieldErrors,
      });
      return;
    }

    const userId = String(req.params.id);
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, email: true, role: true },
    });
    if (!user) {
      res.status(404).json({ success: false, message: "Không tìm thấy người dùng" });
      return;
    }
    if (user.role === "ADMIN") {
      res.status(403).json({
        success: false,
        message: "Không thể đặt lại mật khẩu tài khoản ADMIN tại đây.",
      });
      return;
    }

    const nextPassword = parsed.data.password || generateTempPassword();
    const passwordHash = await bcrypt.hash(nextPassword, 12);

    await prisma.$transaction(async (tx) => {
      await tx.user.update({
        where: { id: userId },
        data: { password: passwordHash },
      });

      await createAdminActionLog(tx, {
        adminId: req.user!.userId,
        actionType: "USER_PASSWORD_RESET",
        targetType: "USER",
        targetId: userId,
        note: `Admin reset password for ${user.email}`,
      });
    });

    res.json({
      success: true,
      message: `Đã đặt lại mật khẩu mới cho ${user.email}`,
      data: {
        userId: user.id,
        email: user.email,
        temporaryPassword: nextPassword,
      },
    });
  } catch (err) {
    next(err);
  }
});

router.patch("/users/:id/role", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const userId = String(req.params.id);
    const role = req.body?.role === "SELLER" ? "SELLER" : req.body?.role === "BUYER" ? "BUYER" : null;
    if (!role) {
      res.status(400).json({ success: false, message: "Role không hợp lệ" });
      return;
    }
    const user = await prisma.user.findUnique({ where: { id: userId }, include: { sellerProfile: true } });
    if (!user) {
      res.status(404).json({ success: false, message: "Không tìm thấy người dùng" });
      return;
    }
    const updated = await prisma.$transaction(async (tx) => {
      const u = await tx.user.update({ where: { id: userId }, data: { role } });
      if (role === "SELLER") {
        if (user.sellerProfile) {
          await tx.sellerProfile.update({
            where: { id: user.sellerProfile.id },
            data: { status: "APPROVED", reviewedBy: req.user!.userId, reviewedAt: new Date() },
          });
        } else {
          await tx.sellerProfile.create({
            data: {
              userId,
              shopName: String(req.body?.shopName || user.name),
              idCardFrontUrl: "admin-approved",
              idCardBackUrl: "admin-approved",
              bankAccountName: user.name,
              bankAccountNumber: "0000000000",
              bankName: "Techcombank",
              pickupAddress: user.address || "Chưa cập nhật",
              status: "APPROVED",
              reviewedBy: req.user!.userId,
              reviewedAt: new Date(),
            },
          });
        }
      }
      return u;
    });
    res.json({ success: true, message: `Đã cập nhật vai trò sang ${role}`, data: updated });
  } catch (err) {
    next(err);
  }
});

router.post("/users/:id/reputation", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const userId = String(req.params.id);
    const delta = Number(req.body?.delta || 0);
    const reason = String(req.body?.reason || "ADMIN_ADJUSTMENT").trim();
    if (!Number.isFinite(delta) || delta === 0) {
      res.status(400).json({ success: false, message: "Delta uy tín phải khác 0" });
      return;
    }

    const user = await prisma.user.findUnique({ where: { id: userId }, select: { id: true, reputation: true } });
    if (!user) {
      res.status(404).json({ success: false, message: "Không tìm thấy người dùng" });
      return;
    }

    const nextRep = Math.max(0, Math.min(MAX_REPUTATION, Math.round(user.reputation + delta)));
    const [updated] = await prisma.$transaction([
      prisma.user.update({
        where: { id: userId },
        data: {
          reputation: nextRep,
          ...(nextRep <= 0 && {
            isBanned: true,
            bannedReason: "Tài khoản bị khoá do điểm uy tín về 0",
            bannedAt: new Date(),
          }),
        },
      }),
      prisma.reputationEvent.create({
        data: { userId, delta: Math.round(delta), reason: `ADMIN:${reason.slice(0, 60)}`, note: reason },
      }),
    ]);

    res.json({ success: true, data: updated });
  } catch (err) {
    next(err);
  }
});

router.post("/reputation/sync", async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const result = await prisma.$transaction((tx) => syncAllUsersReputation(tx));
    res.json({
      success: true,
      message: `Đã đồng bộ điểm uy tín (${result.updated}/${result.total} tài khoản cập nhật theo mốc khởi tạo ${INITIAL_REPUTATION})`,
      data: result,
    });
  } catch (err) {
    next(err);
  }
});

router.post("/orders/:id/payout", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const orderId = String(req.params.id);
    const order = await prisma.order.findUnique({
      where: { id: orderId },
      include: { seller: { include: { sellerProfile: true } } },
    });
    if (!order) {
      res.status(404).json({ success: false, message: "Không tìm thấy đơn hàng" });
      return;
    }

    const feeRate = Number(process.env.PLATFORM_FEE_PERCENT || 5);
    const fee = Math.round(order.platformFeeAmount ?? (order.totalPrice * feeRate) / 100);
    const net = Math.round(order.sellerPayoutAmount ?? order.totalPrice - fee);
    const now = new Date();
    const sp = order.seller.sellerProfile;

    const [updated] = await prisma.$transaction([
      prisma.order.update({
        where: { id: orderId },
        data: { platformFeeRate: feeRate, platformFeeAmount: fee, sellerPayoutAmount: net, payoutPaidAt: now },
        include: orderInclude,
      }),
      prisma.payout.upsert({
        where: { orderId },
        create: {
          orderId,
          sellerId: order.sellerId,
          grossAmount: Math.round(order.totalPrice),
          platformFee: fee,
          netAmount: net,
          status: "PAID",
          bankName: sp?.bankName || "N/A",
          bankAccountNumber: sp?.bankAccountNumber || "N/A",
          bankAccountHolder: sp?.bankAccountName || order.seller.name,
          bankBin: sp?.bankBin || null,
          paidAt: now,
          paidBy: req.user!.userId,
        },
        update: { status: "PAID", paidAt: now, paidBy: req.user!.userId },
      }),
    ]);

    res.json({ success: true, data: updated });
  } catch (err) {
    next(err);
  }
});

router.get("/settings", async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const recentLogs = await prisma.adminActionLog.findMany({
      include: { admin: { select: { id: true, name: true, email: true } } },
      orderBy: { createdAt: "desc" },
      take: 20,
    });

    res.json({
      success: true,
      data: {
        platformFeePercent: Number(process.env.PLATFORM_FEE_PERCENT || 5),
        bank: {
          configured: Boolean(PLATFORM_BANK_ACCOUNT.accountNumber),
          bankName: PLATFORM_BANK_ACCOUNT.bankName,
          bankCode: PLATFORM_BANK_ACCOUNT.bankCode,
          accountNumber: PLATFORM_BANK_ACCOUNT.accountNumber,
          accountName: PLATFORM_BANK_ACCOUNT.accountName,
          memoPrefix: "RW",
          sepayConfigured: Boolean(
            process.env.SEPAY_API_TOKEN ||
              process.env.CASSO_API_KEY ||
              process.env.SEPAY_API_KEY ||
              process.env.BANK_WEBHOOK_SECRET
          ),
        },
        reputation: {
          config: {
            initial: INITIAL_REPUTATION,
            max: MAX_REPUTATION,
            minToSell: MIN_REPUTATION_TO_SELL,
            minToBuy: MIN_REPUTATION_TO_BUY,
            newSellerListingLimit: FREE_MONTHLY_PRODUCT_LIMIT,
            unpaidOrderHours: UNPAID_ORDER_HOURS,
            shipDeadlineDays: SHIP_DEADLINE_DAYS,
          },
          rules: REPUTATION_RULES,
        },
        holds: {
          durationMinutes: HOLD_DURATION_MINUTES,
          maxActive: HOLD_MAX_ACTIVE,
          minReputation: HOLD_MIN_REPUTATION,
        },
        integrations: {
          supabaseStorage: Boolean(process.env.SUPABASE_URL && (process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY)),
          sepayWebhook: Boolean(
            process.env.SEPAY_API_TOKEN ||
              process.env.CASSO_API_KEY ||
              process.env.SEPAY_API_KEY ||
              process.env.BANK_WEBHOOK_SECRET
          ),
          emailService: Boolean(process.env.SMTP_HOST || process.env.EMAIL_USER || process.env.RESEND_API_KEY),
        },
        recentLogs,
      },
    });
  } catch (err) {
    next(err);
  }
});

const updateFeedbackSchema = z.object({
  status: z.enum(["NEW", "REVIEWED", "FEATURED"]).optional(),
  isPinned: z.boolean().optional(),
  adminNote: z.string().trim().max(500).optional().nullable(),
});

router.get("/feedback", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const authorType = String(req.query.authorType || "ALL").toUpperCase();
    const status = String(req.query.status || "ALL").toUpperCase();
    const search = String(req.query.search || "").trim();
    const page = Math.max(1, parseInt(String(req.query.page || 1)));
    const limit = Math.min(100, parseInt(String(req.query.limit || 50)));

    const where: Prisma.PlatformFeedbackWhereInput = {};
    if (authorType === "BUYER" || authorType === "SELLER") {
      where.authorType = authorType as PlatformFeedbackAuthorType;
    }
    if (status === "NEW" || status === "REVIEWED" || status === "FEATURED") {
      where.status = status as PlatformFeedbackStatus;
    }
    if (search) {
      where.OR = [
        { authorName: { contains: search, mode: "insensitive" } },
        { authorLabel: { contains: search, mode: "insensitive" } },
        { shopName: { contains: search, mode: "insensitive" } },
        { comment: { contains: search, mode: "insensitive" } },
      ];
    }

    const [items, total, allFeedbacks] = await Promise.all([
      prisma.platformFeedback.findMany({
        where,
        include: {
          user: {
            select: {
              id: true,
              email: true,
              name: true,
              role: true,
              reputation: true,
              avatar: true,
            },
          },
        },
        orderBy: [{ isPinned: "desc" }, { createdAt: "desc" }],
        skip: (page - 1) * limit,
        take: limit,
      }),
      prisma.platformFeedback.count({ where }),
      prisma.platformFeedback.findMany({
        select: { authorType: true, status: true, rating: true, isPinned: true },
      }),
    ]);

    const totalAll = allFeedbacks.length;
    const averageRating =
      totalAll > 0
        ? Number((allFeedbacks.reduce((sum, item) => sum + item.rating, 0) / totalAll).toFixed(1))
        : 0;

    res.json({
      success: true,
      data: items,
      meta: { total, page, limit, totalPages: Math.max(1, Math.ceil(total / limit)) },
      summary: {
        total: totalAll,
        buyerCount: allFeedbacks.filter((x) => x.authorType === "BUYER").length,
        sellerCount: allFeedbacks.filter((x) => x.authorType === "SELLER").length,
        newCount: allFeedbacks.filter((x) => x.status === "NEW").length,
        reviewedCount: allFeedbacks.filter((x) => x.status === "REVIEWED").length,
        featuredCount: allFeedbacks.filter((x) => x.status === "FEATURED" || x.isPinned).length,
        averageRating,
      },
    });
  } catch (err) {
    next(err);
  }
});

router.patch("/feedback/:id", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const id = String(req.params.id);
    const parsed = updateFeedbackSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, message: "Validation error", errors: parsed.error.flatten().fieldErrors });
      return;
    }

    const existing = await prisma.platformFeedback.findUnique({ where: { id } });
    if (!existing) {
      res.status(404).json({ success: false, message: "Không tìm thấy đánh giá" });
      return;
    }

    const nextStatus = parsed.data.status ?? existing.status;
    const nextPinned =
      parsed.data.isPinned !== undefined
        ? parsed.data.isPinned
        : nextStatus === "FEATURED"
        ? true
        : existing.isPinned;

    const updated = await prisma.platformFeedback.update({
      where: { id },
      data: {
        status: nextStatus as PlatformFeedbackStatus,
        isPinned: nextPinned,
        adminNote: parsed.data.adminNote !== undefined ? parsed.data.adminNote : existing.adminNote,
      },
      include: {
        user: {
          select: { id: true, email: true, name: true, role: true, reputation: true, avatar: true },
        },
      },
    });

    await createAdminActionLog(prisma, {
      adminId: req.user!.userId,
      actionType: "UPDATE_PLATFORM_FEEDBACK",
      targetType: "PLATFORM_FEEDBACK",
      targetId: id,
      note: `Status: ${updated.status}, Pinned: ${updated.isPinned}`,
    });

    res.json({ success: true, data: updated });
  } catch (err) {
    next(err);
  }
});

router.delete("/feedback/:id", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const id = String(req.params.id);
    await prisma.platformFeedback.delete({ where: { id } });
    res.json({ success: true, message: "Đã xoá đánh giá" });
  } catch (err) {
    next(err);
  }
});

// ─── Ví: cộng tiền thủ công, yêu cầu rút tiền ─────────────────────────────────
// Cộng tiền thủ công vào ví (ví dụ người bán chuyển khoản sai nội dung nên ví không tự tăng).
router.post("/wallets/credit", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const parsed = z
      .object({
        email: z.string().trim().email("Email không hợp lệ"),
        amount: z.coerce.number().int().min(1000, "Số tiền tối thiểu 1.000₫").max(50_000_000, "Số tiền quá lớn"),
        note: z.string().trim().min(2, "Nhập lý do cộng tiền").max(200),
      })
      .safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, message: parsed.error.issues[0]?.message ?? "Dữ liệu không hợp lệ" });
      return;
    }
    const user = await prisma.user.findFirst({ where: { email: { equals: parsed.data.email, mode: "insensitive" } }, select: { id: true, name: true } });
    if (!user) {
      res.status(404).json({ success: false, message: "Không tìm thấy tài khoản với email này" });
      return;
    }
    const balance = await prisma.$transaction(async (tx) => {
      const entry = await creditTopup(tx, user.id, parsed.data.amount, undefined, `Admin cộng thủ công: ${parsed.data.note}`);
      await createAdminActionLog(tx, { adminId: req.user!.userId, actionType: "WALLET_CREDIT", targetType: "USER", targetId: user.id, note: `+${parsed.data.amount}đ · ${parsed.data.note}` });
      return entry.balanceAfter;
    });
    res.json({ success: true, message: `Đã cộng ${parsed.data.amount.toLocaleString("vi-VN")}₫ vào ví của ${user.name}`, data: { balance } });
  } catch (err) {
    next(err);
  }
});

// ─── Yêu cầu nạp tiền thủ công vào ví (User/Seller quét QR -> Admin duyệt) ───
router.get("/topup-requests", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const raw = String(req.query.status ?? "").toUpperCase();
    const status = ["PENDING", "APPROVED", "REJECTED"].includes(raw)
      ? (raw as "PENDING" | "APPROVED" | "REJECTED")
      : undefined;

    const items = await prisma.walletTopupRequest.findMany({
      where: status ? { status } : {},
      orderBy: { createdAt: "desc" },
      take: 60,
      include: {
        user: {
          select: {
            id: true,
            name: true,
            email: true,
            role: true,
            walletBalance: true,
            sellerProfile: { select: { shopName: true } },
          },
        },
      },
    });

    const userIds = Array.from(new Set(items.map((item) => item.userId)));
    const adminConvs = userIds.length
      ? await prisma.conversation.findMany({
          where: { sellerId: { in: userIds }, productId: null, buyer: { role: "ADMIN" } },
          orderBy: { lastMessageAt: "desc" },
          select: { id: true, sellerId: true },
        })
      : [];
    const convByUser = new Map<string, string>();
    for (const c of adminConvs) {
      if (!convByUser.has(c.sellerId)) convByUser.set(c.sellerId, c.id);
    }

    res.json({
      success: true,
      data: items.map((item) => ({
        ...item,
        conversationId: convByUser.get(item.userId) ?? null,
      })),
    });
  } catch (err) {
    next(err);
  }
});

router.post("/topup-requests/:id/approve", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const id = String(req.params.id);
    const existing = await prisma.walletTopupRequest.findUnique({
      where: { id },
      include: { user: { select: { id: true, name: true, role: true } } },
    });
    if (!existing) {
      res.status(404).json({ success: false, message: "Không tìm thấy yêu cầu nạp ví" });
      return;
    }
    if (existing.status !== "PENDING") {
      res.status(409).json({ success: false, message: "Yêu cầu nạp ví này đã được xử lý trước đó" });
      return;
    }

    const result = await prisma.$transaction(async (tx) => {
      const claimed = await tx.walletTopupRequest.updateMany({
        where: { id, status: "PENDING" },
        data: { status: "APPROVED", reviewedBy: req.user!.userId, reviewedAt: new Date() },
      });
      if (claimed.count !== 1) return null;

      const entry = await creditTopup(
        tx,
        existing.userId,
        existing.amount,
        undefined,
        `Admin xác nhận nạp ví (${existing.transferCode})`
      );
      await createAdminActionLog(tx, {
        adminId: req.user!.userId,
        actionType: "WALLET_TOPUP_APPROVE",
        targetType: "WALLET_TOPUP_REQUEST",
        targetId: id,
        note: `+${existing.amount}đ (${existing.transferCode})`,
      });

      const updated = await tx.walletTopupRequest.findUniqueOrThrow({ where: { id } });

      await appendAdminSellerMessage(tx, {
        sellerUserId: existing.userId,
        senderId: req.user!.userId,
        senderRole: "ADMIN",
        body: [
          `[TOPUP_REQ:${id}]`,
          `[Đã duyệt nạp tiền vào ví]`,
          `Số tiền: +${existing.amount.toLocaleString("vi-VN")} ₫`,
          `Nội dung CK: ${existing.transferCode}`,
          `Số dư ví hiện tại: ${entry.balanceAfter.toLocaleString("vi-VN")} ₫. Bạn có thể tham gia đấu giá ngay!`,
        ].join("\n"),
      });

      return { updated, balanceAfter: entry.balanceAfter };
    });

    if (!result) {
      res.status(409).json({ success: false, message: "Yêu cầu nạp ví này đã được xử lý trước đó" });
      return;
    }

    const walletLink = existing.user.role === "SELLER" ? "/seller/wallet" : "/wallet";
    void notify({
      userId: existing.userId,
      type: "WALLET_TOPUP_APPROVED",
      title: "Nạp ví thành công",
      body: `Admin đã xác nhận +${existing.amount.toLocaleString("vi-VN")} ₫ vào ví của bạn.`,
      link: walletLink,
    });

    res.json({
      success: true,
      message: `Đã xác nhận cộng ${existing.amount.toLocaleString("vi-VN")}₫ vào ví của ${existing.user.name}.`,
      data: { ...result.updated, balanceAfter: result.balanceAfter },
    });
  } catch (err) {
    next(err);
  }
});

router.post("/topup-requests/:id/reject", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const parsed = reasonSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, message: "Vui lòng nhập lý do từ chối" });
      return;
    }

    const id = String(req.params.id);
    const existing = await prisma.walletTopupRequest.findUnique({
      where: { id },
      include: { user: { select: { id: true, name: true, role: true } } },
    });
    if (!existing) {
      res.status(404).json({ success: false, message: "Không tìm thấy yêu cầu nạp ví" });
      return;
    }
    if (existing.status !== "PENDING") {
      res.status(409).json({ success: false, message: "Yêu cầu nạp ví này đã được xử lý trước đó" });
      return;
    }

    const updated = await prisma.$transaction(async (tx) => {
      const claimed = await tx.walletTopupRequest.updateMany({
        where: { id, status: "PENDING" },
        data: {
          status: "REJECTED",
          note: parsed.data.reason,
          reviewedBy: req.user!.userId,
          reviewedAt: new Date(),
        },
      });
      if (claimed.count !== 1) return null;

      await createAdminActionLog(tx, {
        adminId: req.user!.userId,
        actionType: "WALLET_TOPUP_REJECT",
        targetType: "WALLET_TOPUP_REQUEST",
        targetId: id,
        note: parsed.data.reason,
      });

      await appendAdminSellerMessage(tx, {
        sellerUserId: existing.userId,
        senderId: req.user!.userId,
        senderRole: "ADMIN",
        body: [
          `[TOPUP_REQ:${id}]`,
          `[Từ chối yêu cầu nạp ví]`,
          `Số tiền: ${existing.amount.toLocaleString("vi-VN")} ₫ (${existing.transferCode})`,
          `Lý do: ${parsed.data.reason}`,
        ].join("\n"),
      });

      return tx.walletTopupRequest.findUniqueOrThrow({ where: { id } });
    });

    if (!updated) {
      res.status(409).json({ success: false, message: "Yêu cầu nạp ví này đã được xử lý trước đó" });
      return;
    }

    const walletLink = existing.user.role === "SELLER" ? "/seller/wallet" : "/wallet";
    void notify({
      userId: existing.userId,
      type: "WALLET_TOPUP_REJECTED",
      title: "Yêu cầu nạp ví bị từ chối",
      body: `Lý do: ${parsed.data.reason}`,
      link: walletLink,
    });

    res.json({ success: true, message: "Đã từ chối yêu cầu nạp ví.", data: updated });
  } catch (err) {
    next(err);
  }
});

// ─── Yêu cầu rút tiền từ ví (User / Seller) ───
router.get("/withdrawals", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const raw = String(req.query.status ?? "").toUpperCase();
    const status = ["PENDING", "COMPLETED", "REJECTED"].includes(raw) ? (raw as "PENDING" | "COMPLETED" | "REJECTED") : undefined;
    const data = await prisma.walletWithdrawal.findMany({
      where: status ? { status } : {},
      orderBy: { createdAt: "desc" },
      take: 50,
      include: { user: { select: { id: true, name: true, email: true, role: true, sellerProfile: { select: { shopName: true } } } } },
    });

    const userIds = Array.from(new Set(data.map((item) => item.userId)));
    const adminConvs = userIds.length
      ? await prisma.conversation.findMany({
          where: { sellerId: { in: userIds }, productId: null, buyer: { role: "ADMIN" } },
          orderBy: { lastMessageAt: "desc" },
          select: { id: true, sellerId: true },
        })
      : [];
    const convByUser = new Map<string, string>();
    for (const c of adminConvs) {
      if (!convByUser.has(c.sellerId)) convByUser.set(c.sellerId, c.id);
    }

    // Mã VietQR có sẵn số tiền, tài khoản người dùng/shop và nội dung để admin quét chuyển trả.
    const withQr = data.map((item) => {
      const qr = buildWithdrawalQrUrl(item.bankName, item.accountNumber, item.accountName, item.amount, item.id);
      return {
        ...item,
        ...qr,
        conversationId: convByUser.get(item.userId) ?? null,
      };
    });
    res.json({ success: true, data: withQr });
  } catch (err) {
    next(err);
  }
});

router.patch("/withdrawals/:id/complete", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const id = String(req.params.id);
    const done = await prisma.$transaction(async (tx) => {
      const result = await completeWithdrawal(tx, id, req.user!.userId, "Admin đã chuyển khoản");
      if (result) {
        await createAdminActionLog(tx, { adminId: req.user!.userId, actionType: "WITHDRAWAL_COMPLETE", targetType: "WITHDRAWAL", targetId: id, note: `${result.amount}đ` });
        await appendAdminSellerMessage(tx, {
          sellerUserId: result.userId,
          senderId: req.user!.userId,
          senderRole: "ADMIN",
          body: [
            `[WITHDRAW_REQ:${id}]`,
            `[Đã chuyển lại tiền rút ví]`,
            `Số tiền: ${result.amount.toLocaleString("vi-VN")} ₫`,
            `Về tài khoản: ${result.bankName} · ${result.accountNumber} (${result.accountName})`,
            `Admin đã chuyển khoản thành công cho bạn.`,
          ].join("\n"),
        });
      }
      return result;
    });
    if (!done) {
      res.status(409).json({ success: false, message: "Yêu cầu không còn ở trạng thái chờ" });
      return;
    }
    const targetUser = await prisma.user.findUnique({ where: { id: done.userId }, select: { role: true } });
    const walletLink = targetUser?.role === "SELLER" ? "/seller/wallet" : "/wallet";
    void notify({ userId: done.userId, type: "WITHDRAW_DONE", title: "Rút tiền thành công", body: `${done.amount.toLocaleString("vi-VN")} ₫ đã được chuyển về ${done.bankName} ${done.accountNumber}.`, link: walletLink });
    const conversationId = await findAdminUserConversationId(done.userId);
    res.json({ success: true, message: "Đã xác nhận chuyển khoản", data: { ...done, conversationId } });
  } catch (err) {
    next(err);
  }
});

router.patch("/withdrawals/:id/reject", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const parsed = reasonSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, message: "Validation error", errors: parsed.error.flatten().fieldErrors });
      return;
    }
    const id = String(req.params.id);
    const done = await prisma.$transaction(async (tx) => {
      const result = await rejectWithdrawal(tx, id, req.user!.userId, parsed.data.reason);
      if (result) {
        await createAdminActionLog(tx, { adminId: req.user!.userId, actionType: "WITHDRAWAL_REJECT", targetType: "WITHDRAWAL", targetId: id, note: parsed.data.reason });
        await appendAdminSellerMessage(tx, {
          sellerUserId: result.userId,
          senderId: req.user!.userId,
          senderRole: "ADMIN",
          body: [
            `[WITHDRAW_REQ:${id}]`,
            `[Từ chối yêu cầu rút tiền]`,
            `Số tiền: ${result.amount.toLocaleString("vi-VN")} ₫ đã được hoàn lại vào ví của bạn.`,
            `Lý do: ${parsed.data.reason}`,
          ].join("\n"),
        });
      }
      return result;
    });
    if (!done) {
      res.status(409).json({ success: false, message: "Yêu cầu không còn ở trạng thái chờ" });
      return;
    }
    const targetUser = await prisma.user.findUnique({ where: { id: done.userId }, select: { role: true } });
    const walletLink = targetUser?.role === "SELLER" ? "/seller/wallet" : "/wallet";
    void notify({ userId: done.userId, type: "WITHDRAW_REJECTED", title: "Yêu cầu rút tiền bị từ chối", body: `Tiền đã hoàn lại vào ví. Lý do: ${parsed.data.reason}`, link: walletLink });
    const conversationId = await findAdminUserConversationId(done.userId);
    res.json({ success: true, message: "Đã từ chối và hoàn tiền vào ví người dùng", data: { ...done, conversationId } });
  } catch (err) {
    next(err);
  }
});


export default router;
