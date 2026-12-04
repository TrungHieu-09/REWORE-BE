import { Router, Request, Response, NextFunction } from "express";
import { z } from "zod";
import { prisma } from "../lib/prisma";
import {
  FREE_MONTHLY_PRODUCT_LIMIT,
  PREMIUM_MONTHLY_AUCTION_LIMIT,
  getAuctionEligibility,
  isPremiumSellerSubscriptionActive,
  startOfCurrentMonth,
} from "../lib/auction-eligibility";
import { canSell, getSellingUser, sellerBlockedResponse } from "../lib/seller-permissions";
import {
  formatSellerStaffMember,
  getSellerAccessContext,
  getSellerOwnerContext,
  normalizeStaffEmail,
  SELLER_STAFF_PERMISSIONS,
} from "../lib/seller-staff";
import { removeSupabaseObjects, uploadToSupabase } from "../lib/supabase-storage";
import {
  PLATFORM_BANK_ACCOUNT,
  PREMIUM_MONTHLY_PRICE,
  activateSubscriptionRequest,
  appendAdminSellerMessage,
  buildPremiumPaymentInstruction,
  buildSubscriptionTransferContent,
  extractSubscriptionTransferCode,
  formatSubscriptionPackageLabel,
  generateSubscriptionTransferCode,
  getConfiguredBankProvider,
  isBankVerificationConfigured,
  normalizeTransferText,
  verifyBankTransferViaGateway,
} from "../lib/seller-subscription";
import { authenticate } from "../middleware/auth.middleware";
import {
  getSellerIdentityUploadFiles,
  SellerIdentityUploadFiles,
  uploadSellerIdentityImages,
} from "../middleware/upload.middleware";

const router = Router();

const sellerApplicationSchema = z.object({
  shopName: z.string().trim().min(2, "Shop name is required"),
  legalName: z.string().trim().min(2, "Legal name is required"),
  phone: z.string().trim().min(6, "Phone is required"),
  pickupAddress: z.string().trim().min(10, "Pickup address for courier pickup is required"),
  bankName: z.string().trim().optional(),
  bankAccountNumber: z.string().trim().min(4, "Bank account number is required"),
  bankAccountHolder: z.string().trim().min(2, "Bank account holder is required"),
  vietQr: z.string().trim().optional(),
  sellingDescription: z.string().trim().optional(),
  acceptedSellerTerms: z.preprocess((value) => value === true || value === "true", z.literal(true)),
});

const normalizeApplicationBody = (body: Record<string, unknown>) => ({
  shopName: body.shopName ?? body.shop_name,
  legalName: body.legalName ?? body.legal_name,
  phone: body.phone,
  pickupAddress: body.pickupAddress ?? body.pickup_address,
  bankName: body.bankName ?? body.bank_name,
  bankAccountNumber: body.bankAccountNumber ?? body.bank_account_number,
  bankAccountHolder: body.bankAccountHolder ?? body.bank_account_holder,
  vietQr: body.vietQr ?? body.viet_qr,
  sellingDescription: body.sellingDescription ?? body.selling_description,
  acceptedSellerTerms: body.acceptedSellerTerms ?? body.accepted_seller_terms,
});

const normalizeName = (value: string) =>
  value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();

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
      createdAt: true,
    },
  },
  reviewedByAdmin: {
    select: { id: true, email: true, name: true },
  },
};

const subscriptionRequestSchema = z.object({
  plan: z.enum(["PREMIUM"]).optional().default("PREMIUM"),
  durationMonths: z.coerce.number().int().min(1).max(12).optional().default(1),
  paymentReference: z.string().trim().max(120).optional(),
  note: z.string().trim().max(500).optional(),
});

const confirmSubscriptionPaymentSchema = z.object({
  paymentReference: z.string().trim().max(120).optional(),
  note: z.string().trim().max(500).optional(),
});

const subscriptionRequestInclude = {
  sellerProfile: {
    select: {
      id: true,
      shopName: true,
      status: true,
      subscriptionPlan: true,
      subscriptionExpiresAt: true,
    },
  },
  reviewedByAdmin: {
    select: { id: true, email: true, name: true },
  },
};

const staffPermissionsSchema = z.array(z.enum(SELLER_STAFF_PERMISSIONS)).min(1, "At least one permission is required");

const grantStaffSchema = z.object({
  email: z.string().email("Email không hợp lệ"),
  permissions: staffPermissionsSchema,
});

const extractWebhookSecret = (req: Request) => {
  const authHeader = String(req.headers.authorization || "").trim();
  if (authHeader.toLowerCase().startsWith("apikey ")) {
    return authHeader.slice(7).trim();
  }
  if (authHeader.toLowerCase().startsWith("bearer ")) {
    return authHeader.slice(7).trim();
  }
  return String(req.headers["x-webhook-secret"] || "").trim();
};

// Public bank-transfer webhook (SePay / Casso compatible) to auto-activate Premium when funds arrive.
router.post("/subscription-webhook", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const expectedSecret = process.env.BANK_WEBHOOK_SECRET || process.env.SEPAY_API_KEY;
    if (!expectedSecret) {
      res.status(503).json({
        success: false,
        message: "Bank webhook secret is not configured",
      });
      return;
    }

    if (extractWebhookSecret(req) !== expectedSecret) {
      res.status(401).json({ success: false, message: "Invalid webhook credentials" });
      return;
    }

    const body = (req.body || {}) as Record<string, unknown>;
    const transferType = String(body.transferType || "in").toLowerCase();
    if (transferType !== "in") {
      res.json({ success: true, ignored: true, reason: "Outgoing transfer ignored" });
      return;
    }

    const amount = Number(body.transferAmount ?? body.amount ?? 0);
    const contentText = String(
      body.content ?? body.description ?? body.transferContent ?? body.addInfo ?? ""
    )
      .trim()
      .toUpperCase();

    if (!contentText || !Number.isFinite(amount) || amount <= 0) {
      res.status(400).json({ success: false, message: "Invalid transfer webhook payload" });
      return;
    }

    const pendingRequests = await prisma.sellerSubscriptionRequest.findMany({
      where: {
        status: "PENDING",
        paymentReference: { not: null },
      },
      include: { sellerProfile: true },
      orderBy: { createdAt: "desc" },
      take: 100,
    });

    const normalizedContent = normalizeTransferText(contentText);
    const matched = pendingRequests.find((item) => {
      const ref = normalizeTransferText(
        extractSubscriptionTransferCode(item.paymentReference || "")
      );
      return ref.length >= 6 && normalizedContent.includes(ref) && amount >= Number(item.amount || 0);
    });

    if (!matched) {
      res.json({ success: true, matched: false, message: "No matching pending subscription found" });
      return;
    }

    const referenceCode = body.referenceCode ? ` [BankTx:WEBHOOK:${String(body.referenceCode)}]` : "";
    const result = await prisma.$transaction(async (tx) => {
      const fresh = await tx.sellerSubscriptionRequest.findUnique({
        where: { id: matched.id },
        include: { sellerProfile: true },
      });
      if (!fresh || fresh.status !== "PENDING") {
        return {
          alreadyActivated: true,
          updated: fresh,
          subscriptionExpiresAt: matched.sellerProfile.subscriptionExpiresAt,
        };
      }

      if (referenceCode) {
        const replayed = await tx.sellerSubscriptionRequest.findFirst({
          where: { status: "APPROVED", note: { contains: referenceCode.trim() } },
          select: { id: true },
        });
        if (replayed) {
          throw Object.assign(new Error("Giao dịch ngân hàng này đã được sử dụng."), { status: 409 });
        }
      }

      const { subscriptionExpiresAt } = await activateSubscriptionRequest(tx, {
        requestId: fresh.id,
        sellerProfileId: fresh.sellerProfileId,
        currentExpiresAt: fresh.sellerProfile.subscriptionExpiresAt,
        durationMonths: fresh.durationMonths,
        note: `Auto-activated via VietQR bank webhook${referenceCode}`,
      });

      const updated = await tx.sellerSubscriptionRequest.findUniqueOrThrow({
        where: { id: fresh.id },
        include: subscriptionRequestInclude,
      });

      return { alreadyActivated: false, updated, subscriptionExpiresAt };
    });

    res.json({
      success: true,
      matched: true,
      message: "Subscription auto-activated via bank webhook",
      data: result.updated,
      subscriptionExpiresAt: result.subscriptionExpiresAt,
    });
  } catch (err) {
    next(err);
  }
});

router.use(authenticate);

const requireSellerOwner = async (req: Request, res: Response) => {
  const owner = await getSellerOwnerContext(req.user!.userId);
  if (!owner) {
    res.status(403).json({ success: false, message: "Only shop owner can manage staff" });
    return null;
  }
  return owner;
};

router.get("/staff", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const owner = await requireSellerOwner(req, res);
    if (!owner) return;

    const staff = await prisma.sellerStaff.findMany({
      where: { sellerId: owner.sellerId },
      include: {
        sellerProfile: {
          select: {
            id: true,
            shopName: true,
            status: true,
            subscriptionPlan: true,
            subscriptionExpiresAt: true,
          },
        },
        user: { select: { id: true, email: true, name: true, avatar: true } },
      },
      orderBy: { createdAt: "desc" },
    });

    res.json({ success: true, data: staff.map(formatSellerStaffMember) });
  } catch (err) {
    next(err);
  }
});

router.post("/staff", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const owner = await requireSellerOwner(req, res);
    if (!owner) return;

    const parsed = grantStaffSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        success: false,
        message: parsed.error.flatten().fieldErrors.permissions ? "Invalid staff permission" : "Validation error",
        errors: parsed.error.flatten().fieldErrors,
      });
      return;
    }

    const email = normalizeStaffEmail(parsed.data.email);
    const permissions = [...new Set(parsed.data.permissions)];
    const staffUser = await prisma.user.findUnique({
      where: { email },
      select: { id: true, email: true, name: true, avatar: true, role: true },
    });

    if (!staffUser) {
      res.status(404).json({ success: false, message: "User with this email not found" });
      return;
    }

    if (staffUser.id === owner.sellerId) {
      res.status(400).json({ success: false, message: "Cannot add yourself as staff" });
      return;
    }

    if (staffUser.role === "ADMIN") {
      res.status(400).json({ success: false, message: "Cannot add admin as staff" });
      return;
    }

    const staff = await prisma.sellerStaff.upsert({
      where: {
        sellerId_userId: {
          sellerId: owner.sellerId,
          userId: staffUser.id,
        },
      },
      create: {
        sellerId: owner.sellerId,
        sellerProfileId: owner.sellerProfile.id,
        userId: staffUser.id,
        email: staffUser.email,
        permissions,
        status: "ACTIVE",
      },
      update: {
        email: staffUser.email,
        permissions,
        status: "ACTIVE",
      },
      include: {
        sellerProfile: {
          select: {
            id: true,
            shopName: true,
            status: true,
            subscriptionPlan: true,
            subscriptionExpiresAt: true,
          },
        },
        user: { select: { id: true, email: true, name: true, avatar: true } },
      },
    });

    res.status(201).json({
      success: true,
      message: "Staff access granted",
      data: formatSellerStaffMember(staff),
    });
  } catch (err) {
    next(err);
  }
});

router.delete("/staff/:id", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const owner = await requireSellerOwner(req, res);
    if (!owner) return;

    const staffId = String(req.params.id);
    const result = await prisma.sellerStaff.updateMany({
      where: {
        id: staffId,
        sellerId: owner.sellerId,
      },
      data: { status: "REVOKED" },
    });

    if (result.count === 0) {
      res.status(404).json({ success: false, message: "Staff access not found" });
      return;
    }

    res.json({ success: true, message: "Staff access revoked" });
  } catch (err) {
    next(err);
  }
});

router.get("/auction-eligibility", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const sellerAccess = await getSellerAccessContext(req.user!.userId, "MANAGE_AUCTIONS");
    if (!sellerAccess) {
      res.status(403).json({ success: false, message: "Không có quyền quản lý đấu giá" });
      return;
    }

    res.json({
      success: true,
      ...getAuctionEligibility(sellerAccess.sellerProfile, sellerAccess.isAdmin ? "ADMIN" : req.user!.role),
    });
  } catch (err) {
    next(err);
  }
});

router.get("/application", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const application = await prisma.sellerProfile.findUnique({
      where: { userId: req.user!.userId },
      include: sellerProfileInclude,
    });

    if (!application) {
      res.status(404).json({ success: false, message: "Seller application not found" });
      return;
    }

    res.json({ success: true, application, sellerStatus: application.status });
  } catch (err) {
    next(err);
  }
});

router.get("/overview", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const sellerAccess =
      (await getSellerAccessContext(req.user!.userId, "VIEW_DASHBOARD")) ??
      (await getSellerAccessContext(req.user!.userId, "MANAGE_PRODUCTS")) ??
      (await getSellerAccessContext(req.user!.userId, "MANAGE_ORDERS")) ??
      (await getSellerAccessContext(req.user!.userId, "MANAGE_AUCTIONS"));

    if (!sellerAccess) {
      res.status(403).json({ success: false, message: "Không có quyền truy cập Seller Studio" });
      return;
    }

    const sellerId = sellerAccess.sellerId;
    const monthlyLimit = FREE_MONTHLY_PRODUCT_LIMIT;
    const monthStart = startOfCurrentMonth();

    const [shopOwner, products, orders, auctions, monthlyUsedCount] = await Promise.all([
      prisma.user.findUnique({
        where: { id: sellerId },
        select: {
          id: true,
          name: true,
          bio: true,
          reputation: true,
          totalSales: true,
          isVerified: true,
        },
      }),
      prisma.product.findMany({
        where: { sellerId },
        select: {
          id: true,
          price: true,
          status: true,
          availabilityStatus: true,
          viewCount: true,
        },
      }),
      prisma.order.findMany({
        where: { sellerId },
        select: {
          id: true,
          totalPrice: true,
          status: true,
          paymentStatus: true,
        },
      }),
      prisma.auction.findMany({
        where: { sellerId },
        select: {
          id: true,
          status: true,
          currentBid: true,
        },
      }),
      prisma.product.count({
        where: {
          sellerId,
          createdAt: { gte: monthStart },
        },
      }),
    ]);

    const sellerProfile = sellerAccess.sellerProfile;
    const isEffectivePremium = Boolean(
      sellerAccess.isAdmin || isPremiumSellerSubscriptionActive(sellerProfile ?? null)
    );
    const isExpired = Boolean(
      sellerProfile?.subscriptionPlan === "PREMIUM" &&
        sellerProfile.subscriptionExpiresAt &&
        sellerProfile.subscriptionExpiresAt <= new Date()
    );
    const eligibility = getAuctionEligibility(
      sellerProfile ?? null,
      sellerAccess.isAdmin ? "ADMIN" : req.user!.role
    );

    const activeAvailable = products.filter(
      (p) => p.status === "ACTIVE" && p.availabilityStatus === "available"
    ).length;
    const upcomingDrops = products.filter(
      (p) => p.status === "ACTIVE" && p.availabilityStatus === "upcoming_drop"
    ).length;
    const inAuction = products.filter((p) => p.status === "AUCTION").length;
    const heldProducts = products.filter((p) => p.availabilityStatus === "held").length;
    const soldProducts = products.filter((p) => p.status === "SOLD").length;
    const inactiveProducts = products.filter(
      (p) => p.status === "INACTIVE" || p.status === "HIDDEN"
    ).length;

    const activeCatalogValue = products
      .filter((p) => p.status === "ACTIVE" || p.status === "AUCTION")
      .reduce((sum, p) => sum + Number(p.price || 0), 0);
    const totalViews = products.reduce((sum, p) => sum + Number(p.viewCount || 0), 0);

    const pendingOrders = orders.filter((o) => o.status === "PENDING").length;
    const toShipOrders = orders.filter((o) =>
      ["PENDING", "CONFIRMED", "PAID"].includes(o.status)
    ).length;
    const shippedOrders = orders.filter((o) => o.status === "SHIPPED").length;
    const completedOrders = orders.filter((o) =>
      ["DELIVERED", "COMPLETED"].includes(o.status)
    ).length;
    const cancelledOrders = orders.filter((o) => o.status === "CANCELLED").length;

    const paidRevenue = orders
      .filter((o) => o.paymentStatus === "PAID" && o.status !== "CANCELLED" && o.status !== "REFUNDED")
      .reduce((sum, o) => sum + Number(o.totalPrice || 0), 0);
    const netPayoutEligible = orders
      .filter(
        (o) =>
          o.paymentStatus === "PAID" && (o.status === "DELIVERED" || o.status === "COMPLETED")
      )
      .reduce((sum, o) => sum + Number(o.totalPrice || 0), 0);
    const awaitingPaymentVolume = orders
      .filter((o) => o.paymentStatus === "UNPAID" && o.status !== "CANCELLED")
      .reduce((sum, o) => sum + Number(o.totalPrice || 0), 0);
    const refundedVolume = orders
      .filter((o) => o.paymentStatus === "REFUNDED")
      .reduce((sum, o) => sum + Number(o.totalPrice || 0), 0);

    const liveAuctions = auctions.filter((a) => a.status === "LIVE").length;
    const upcomingAuctions = auctions.filter((a) => a.status === "UPCOMING").length;
    const endedAuctions = auctions.filter((a) => a.status === "ENDED").length;

    res.json({
      success: true,
      data: {
        shop: {
          sellerId,
          shopName: sellerProfile?.shopName || shopOwner?.name || "My Store",
          status: sellerProfile?.status || (sellerAccess.isAdmin ? "APPROVED" : "NONE"),
          bio: shopOwner?.bio ?? null,
          reputation: shopOwner?.reputation ?? 0,
          totalSales: shopOwner?.totalSales ?? 0,
          isVerified: shopOwner?.isVerified ?? false,
        },
        subscription: {
          plan: sellerProfile?.subscriptionPlan || "FREE",
          effectivePlan: isEffectivePremium ? "PREMIUM" : "FREE",
          isEffectivePremium,
          isExpired,
          subscriptionExpiresAt: sellerProfile?.subscriptionExpiresAt ?? null,
          monthlyFreeProductLimit: monthlyLimit,
          monthlyUsedCount,
          monthlyRemaining: isEffectivePremium ? null : Math.max(0, monthlyLimit - monthlyUsedCount),
          auctionEligible: eligibility.eligible,
          premiumMonthlyPrice: PREMIUM_MONTHLY_PRICE,
        },
        counts: {
          totalProducts: products.length,
          activeListings: products.filter((p) => p.status === "ACTIVE").length,
          activeAvailable,
          upcomingDrops,
          inAuction,
          heldProducts,
          soldProducts,
          inactiveProducts,
          totalOrders: orders.length,
          pendingOrders,
          toShipOrders,
          shippedOrders,
          completedOrders,
          cancelledOrders,
          liveAuctions,
          upcomingAuctions,
          endedAuctions,
        },
        metrics: {
          paidRevenue,
          netPayoutEligible,
          awaitingPaymentVolume,
          refundedVolume,
          activeCatalogValue,
          totalViews,
        },
      },
    });
  } catch (err) {
    next(err);
  }
});

router.post("/drops/publish-all", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const sellerAccess = await getSellerAccessContext(req.user!.userId, "MANAGE_PRODUCTS");
    if (!sellerAccess) {
      res.status(403).json({ success: false, message: "Không có quyền quản lý sản phẩm & Drop" });
      return;
    }

    const updated = await prisma.product.updateMany({
      where: {
        sellerId: sellerAccess.sellerId,
        status: "ACTIVE",
        availabilityStatus: "upcoming_drop",
      },
      data: {
        availabilityStatus: "available",
      },
    });

    res.json({
      success: true,
      publishedCount: updated.count,
      message:
        updated.count > 0
          ? `Đã mở bán live ${updated.count} sản phẩm từ hàng chờ Drop.`
          : "Không có sản phẩm nào trong hàng chờ Drop.",
    });
  } catch (err) {
    next(err);
  }
});

router.get("/subscription", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const sellerAccess =
      (await getSellerAccessContext(req.user!.userId, "VIEW_DASHBOARD")) ??
      (await getSellerAccessContext(req.user!.userId, "MANAGE_PRODUCTS"));
    if (!sellerAccess || !sellerAccess.sellerProfile) {
      res.status(403).json({ success: false, message: "Không có quyền xem thông tin gói seller" });
      return;
    }

    const [pendingRequest, monthlyUsedCount, monthlyAuctionsUsed, history] = await Promise.all([
      prisma.sellerSubscriptionRequest.findFirst({
        where: {
          sellerProfileId: sellerAccess.sellerProfile.id,
          status: "PENDING",
        },
        include: subscriptionRequestInclude,
        orderBy: { createdAt: "desc" },
      }),
      prisma.product.count({
        where: {
          sellerId: sellerAccess.sellerId,
          createdAt: { gte: startOfCurrentMonth() },
        },
      }),
      prisma.auction.count({
        where: {
          sellerId: sellerAccess.sellerId,
          createdAt: { gte: startOfCurrentMonth() },
          status: { not: "CANCELLED" },
        },
      }),
      prisma.sellerSubscriptionRequest.findMany({
        where: { sellerProfileId: sellerAccess.sellerProfile.id },
        include: subscriptionRequestInclude,
        orderBy: { createdAt: "desc" },
        take: 50,
      }),
    ]);

    const monthlyFreeProductLimit = FREE_MONTHLY_PRODUCT_LIMIT;
    const isEffectivePremium = isPremiumSellerSubscriptionActive(sellerAccess.sellerProfile);
    const monthlyAuctionLimit = isEffectivePremium ? PREMIUM_MONTHLY_AUCTION_LIMIT : 0;
    const isExpired = Boolean(
      sellerAccess.sellerProfile.subscriptionPlan === "PREMIUM" &&
      sellerAccess.sellerProfile.subscriptionExpiresAt &&
      sellerAccess.sellerProfile.subscriptionExpiresAt <= new Date()
    );

    res.json({
      success: true,
      history,
      data: {
        plan: sellerAccess.sellerProfile.subscriptionPlan,
        effectivePlan: isEffectivePremium ? "PREMIUM" : "FREE",
        isEffectivePremium,
        isExpired,
        expiresAt: sellerAccess.sellerProfile.subscriptionExpiresAt,
        subscriptionExpiresAt: sellerAccess.sellerProfile.subscriptionExpiresAt,
        monthlyFreeProductLimit,
        monthlyUsedCount,
        monthlyRemaining: isEffectivePremium ? null : Math.max(0, monthlyFreeProductLimit - monthlyUsedCount),
        monthlyAuctionLimit,
        monthlyAuctionsUsed,
        monthlyAuctionRemaining: isEffectivePremium
          ? Math.max(0, PREMIUM_MONTHLY_AUCTION_LIMIT - monthlyAuctionsUsed)
          : 0,
        premiumMonthlyPrice: PREMIUM_MONTHLY_PRICE,
        autoActivateEnabled: isBankVerificationConfigured(),
        bankVerificationConfigured: isBankVerificationConfigured(),
        bankVerificationProvider: getConfiguredBankProvider(),
        paymentAccount: PLATFORM_BANK_ACCOUNT,
        pendingRequest,
        pendingPaymentInstruction: pendingRequest
          ? buildPremiumPaymentInstruction(
              Number(pendingRequest.amount || pendingRequest.durationMonths * PREMIUM_MONTHLY_PRICE),
              pendingRequest.paymentReference ||
                generateSubscriptionTransferCode(
                  sellerAccess.sellerProfile.id,
                  pendingRequest.durationMonths
                ),
              pendingRequest.durationMonths
            )
          : null,
      },
    });
  } catch (err) {
    next(err);
  }
});

router.post("/subscription/cancel", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const seller = await getSellingUser(req.user!.userId);
    if (!canSell(seller)) {
      res.status(403).json(sellerBlockedResponse(seller?.sellerProfile?.status));
      return;
    }

    const sellerProfile = seller!.sellerProfile!;
    if (sellerProfile.subscriptionPlan === "FREE") {
      res.status(409).json({
        success: false,
        message: "Cửa hàng đang ở gói FREE, không có gói Premium để hủy.",
      });
      return;
    }

    const updated = await prisma.sellerProfile.update({
      where: { id: sellerProfile.id },
      data: {
        subscriptionPlan: "FREE",
        subscriptionExpiresAt: null,
      },
      select: {
        id: true,
        shopName: true,
        subscriptionPlan: true,
        subscriptionExpiresAt: true,
      },
    });

    res.json({
      success: true,
      message: "Đã hủy gói Premium. Cửa hàng đã chuyển về gói FREE.",
      data: updated,
    });
  } catch (err) {
    next(err);
  }
});

router.get("/subscription-requests", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const seller = await getSellingUser(req.user!.userId);
    if (!canSell(seller)) {
      res.status(403).json(sellerBlockedResponse(seller?.sellerProfile?.status));
      return;
    }

    const requests = await prisma.sellerSubscriptionRequest.findMany({
      where: { sellerProfileId: seller!.sellerProfile!.id },
      include: subscriptionRequestInclude,
      orderBy: { createdAt: "desc" },
      take: 20,
    });

    res.json({ success: true, data: requests });
  } catch (err) {
    next(err);
  }
});

router.post("/subscription-requests", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const seller = await getSellingUser(req.user!.userId);
    if (!canSell(seller)) {
      res.status(403).json(sellerBlockedResponse(seller?.sellerProfile?.status));
      return;
    }

    const parsed = subscriptionRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, message: "Validation error", errors: parsed.error.flatten().fieldErrors });
      return;
    }

    const sellerProfileId = seller!.sellerProfile!.id;
    const amount = parsed.data.durationMonths * PREMIUM_MONTHLY_PRICE;
    const packageLabel = formatSubscriptionPackageLabel(parsed.data.durationMonths);
    const paymentReference = parsed.data.paymentReference?.trim() || packageLabel;

    // Replace only unreported PENDING drafts so already-reported requests remain queued for Admin.
    const request = await prisma.$transaction(async (tx) => {
      await tx.sellerSubscriptionRequest.deleteMany({
        where: {
          sellerProfileId,
          status: "PENDING",
          note: null,
        },
      });

      return tx.sellerSubscriptionRequest.create({
        data: {
          sellerProfileId,
          plan: "PREMIUM",
          durationMonths: parsed.data.durationMonths,
          amount,
          paymentReference,
          note: parsed.data.note,
        },
        include: subscriptionRequestInclude,
      });
    });

    res.status(201).json({
      success: true,
      message: `Đã tạo mã VietQR cho gói ${packageLabel}`,
      data: request,
      paymentInstruction: buildPremiumPaymentInstruction(
        amount,
        paymentReference,
        parsed.data.durationMonths
      ),
    });
  } catch (err) {
    next(err);
  }
});

router.post(
  "/subscription-requests/:id/report-payment",
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const seller = await getSellingUser(req.user!.userId);
      if (!canSell(seller)) {
        res.status(403).json(sellerBlockedResponse(seller?.sellerProfile?.status));
        return;
      }

      const parsed = confirmSubscriptionPaymentSchema.safeParse(req.body || {});
      if (!parsed.success) {
        res.status(400).json({
          success: false,
          message: "Validation error",
          errors: parsed.error.flatten().fieldErrors,
        });
        return;
      }

      const requestId = String(req.params.id);
      const sellerProfile = seller!.sellerProfile!;
      const existing = await prisma.sellerSubscriptionRequest.findFirst({
        where: {
          id: requestId,
          sellerProfileId: sellerProfile.id,
        },
        include: subscriptionRequestInclude,
      });

      if (!existing) {
        res.status(404).json({ success: false, message: "Không tìm thấy yêu cầu nâng cấp gói Premium" });
        return;
      }

      if (existing.status === "APPROVED") {
        res.json({
          success: true,
          alreadyActivated: true,
          message: "Gói Premium này đã được Admin duyệt trước đó.",
          data: existing,
        });
        return;
      }

      if (existing.status !== "PENDING") {
        res.status(409).json({
          success: false,
          message: "Yêu cầu này không còn ở trạng thái chờ duyệt.",
        });
        return;
      }

      const customNote = parsed.data.note?.trim();
      const noteText =
        customNote || "Seller đã báo cáo chuyển khoản, chờ Admin duyệt thủ công.";
      const memoText = buildSubscriptionTransferContent(
        existing.paymentReference || existing.id,
        existing.durationMonths
      );
      const amountText = `${Math.round(
        Number(existing.amount || existing.durationMonths * PREMIUM_MONTHLY_PRICE)
      ).toLocaleString("vi-VN")} đ`;
      const reportChatBody = [
        `[Báo cáo chuyển khoản - Gói Seller Premium ${existing.durationMonths} tháng]`,
        `Shop: ${sellerProfile.shopName}`,
        `Số tiền: ${amountText}`,
        `Nội dung CK: ${memoText}`,
        ...(customNote ? [`Ghi chú từ shop: ${customNote}`] : []),
        `Vui lòng Admin kiểm tra và kích hoạt gói Premium cho shop.`,
      ].join("\n");

      const { updated, chatInfo } = await prisma.$transaction(async (tx) => {
        const nextReq = await tx.sellerSubscriptionRequest.update({
          where: { id: existing.id },
          data: {
            note: noteText,
          },
          include: subscriptionRequestInclude,
        });

        const chat = await appendAdminSellerMessage(tx, {
          sellerUserId: seller!.id,
          senderId: req.user!.userId,
          senderRole: "SELLER",
          body: reportChatBody,
        });

        return { updated: nextReq, chatInfo: chat };
      });

      res.json({
        success: true,
        reported: true,
        message: "Đã báo cáo chuyển khoản cho Admin và cập nhật vào hộp thư trao đổi với Admin.",
        data: updated,
        conversationId: chatInfo?.conversationId ?? null,
      });
    } catch (err) {
      next(err);
    }
  }
);

router.post(
  "/subscription-requests/:id/confirm-payment",
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const seller = await getSellingUser(req.user!.userId);
      if (!canSell(seller)) {
        res.status(403).json(sellerBlockedResponse(seller?.sellerProfile?.status));
        return;
      }

      const parsed = confirmSubscriptionPaymentSchema.safeParse(req.body || {});
      if (!parsed.success) {
        res.status(400).json({
          success: false,
          message: "Validation error",
          errors: parsed.error.flatten().fieldErrors,
        });
        return;
      }

      const requestId = String(req.params.id);
      const sellerProfile = seller!.sellerProfile!;
      const existing = await prisma.sellerSubscriptionRequest.findFirst({
        where: {
          id: requestId,
          sellerProfileId: sellerProfile.id,
        },
        include: subscriptionRequestInclude,
      });

      if (!existing) {
        res.status(404).json({ success: false, message: "Không tìm thấy phiên thanh toán gói Premium" });
        return;
      }

      if (existing.status === "APPROVED") {
        res.json({
          success: true,
          verified: true,
          alreadyActivated: true,
          message: "Gói Premium đã được kích hoạt cho cửa hàng.",
          data: existing,
          subscriptionExpiresAt: sellerProfile.subscriptionExpiresAt,
        });
        return;
      }

      if (existing.status !== "PENDING") {
        res.status(409).json({
          success: false,
          verified: false,
          message: "Phiên thanh toán này không còn ở trạng thái chờ.",
        });
        return;
      }

      const expectedAmount = Number(
        existing.amount || existing.durationMonths * PREMIUM_MONTHLY_PRICE
      );
      const transferCode = extractSubscriptionTransferCode(
        (existing.paymentReference || parsed.data.paymentReference || "").trim()
      );
      const transferContent = buildSubscriptionTransferContent(
        transferCode,
        existing.durationMonths
      );

      const verification = await verifyBankTransferViaGateway({
        transferContent,
        expectedAmount,
      });

      if (!verification.matched) {
        res.status(402).json({
          success: false,
          verified: false,
          requiresSetup: Boolean(verification.requiresSetup),
          provider: verification.provider,
          message:
            verification.reason ||
            "Chưa tìm thấy giao dịch chuyển khoản hợp lệ. Gói Premium chưa được kích hoạt.",
        });
        return;
      }

      const bankTxMarker = verification.bankTxId ? `[BankTx:${verification.bankTxId}]` : "";
      const result = await prisma.$transaction(async (tx) => {
        const fresh = await tx.sellerSubscriptionRequest.findUnique({
          where: { id: existing.id },
          include: { sellerProfile: true },
        });
        if (!fresh) {
          throw Object.assign(new Error("Phiên thanh toán không tồn tại"), { status: 404 });
        }
        if (fresh.status === "APPROVED") {
          return {
            alreadyActivated: true,
            updated: await tx.sellerSubscriptionRequest.findUniqueOrThrow({
              where: { id: existing.id },
              include: subscriptionRequestInclude,
            }),
            subscriptionExpiresAt: fresh.sellerProfile.subscriptionExpiresAt,
          };
        }

        if (bankTxMarker) {
          const replayed = await tx.sellerSubscriptionRequest.findFirst({
            where: {
              status: "APPROVED",
              note: { contains: bankTxMarker },
            },
            select: { id: true },
          });
          if (replayed) {
            throw Object.assign(
              new Error("Giao dịch ngân hàng này đã được dùng để kích hoạt một gói khác."),
              { status: 409 }
            );
          }
        }

        const verifiedNote = [
          `Đã đối soát ${verification.provider || "BANK"}`,
          bankTxMarker,
          verification.amountIn ? `(${Math.round(verification.amountIn).toLocaleString("vi-VN")} đ)` : "",
        ]
          .filter(Boolean)
          .join(" ");

        const { subscriptionExpiresAt } = await activateSubscriptionRequest(tx, {
          requestId: existing.id,
          sellerProfileId: sellerProfile.id,
          currentExpiresAt: fresh.sellerProfile.subscriptionExpiresAt,
          durationMonths: existing.durationMonths,
          note: verifiedNote,
          paymentReference: existing.paymentReference || transferContent || undefined,
        });

        const updated = await tx.sellerSubscriptionRequest.findUniqueOrThrow({
          where: { id: existing.id },
          include: subscriptionRequestInclude,
        });

        return { alreadyActivated: false, updated, subscriptionExpiresAt };
      });

      res.json({
        success: true,
        verified: true,
        alreadyActivated: result.alreadyActivated,
        provider: verification.provider,
        message: `Đã xác nhận tiền vào qua ${verification.provider}! Gói Premium (${existing.durationMonths} tháng) đã được tự động kích hoạt.`,
        data: result.updated,
        subscriptionExpiresAt: result.subscriptionExpiresAt,
      });
    } catch (err) {
      next(err);
    }
  }
);

router.delete("/subscription-requests/:id", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const seller = await getSellingUser(req.user!.userId);
    if (!canSell(seller)) {
      res.status(403).json(sellerBlockedResponse(seller?.sellerProfile?.status));
      return;
    }

    const deleted = await prisma.sellerSubscriptionRequest.deleteMany({
      where: {
        id: String(req.params.id),
        sellerProfileId: seller!.sellerProfile!.id,
        status: "PENDING",
      },
    });

    if (deleted.count === 0) {
      res.status(404).json({
        success: false,
        message: "Không tìm thấy phiên thanh toán đang chờ để hủy",
      });
      return;
    }

    res.json({ success: true, message: "Đã hủy phiên thanh toán chờ" });
  } catch (err) {
    next(err);
  }
});

router.post("/application", uploadSellerIdentityImages, async (req: Request, res: Response, next: NextFunction) => {
  const uploadedFiles = req.files as SellerIdentityUploadFiles | undefined;
  const identityFiles = getSellerIdentityUploadFiles(uploadedFiles);
  const uploadedObjectPaths: string[] = [];

  const fail = async (status: number, payload: Record<string, unknown>) => {
    res.status(status).json(payload);
  };

  try {
    const parsed = sellerApplicationSchema.safeParse(normalizeApplicationBody(req.body));
    if (!parsed.success) {
      await fail(400, {
        success: false,
        message: "Validation error",
        errors: parsed.error.flatten().fieldErrors,
      });
      return;
    }

    if (!identityFiles.idCardFrontFile || !identityFiles.idCardBackFile) {
      await fail(400, {
        success: false,
        message: "Validation error",
        errors: {
          idCardFrontImage: identityFiles.idCardFrontFile ? undefined : ["ID card front image is required"],
          idCardBackImage: identityFiles.idCardBackFile ? undefined : ["ID card back image is required"],
        },
      });
      return;
    }

    const user = await prisma.user.findUnique({
      where: { id: req.user!.userId },
      include: { sellerProfile: true },
    });

    if (!user) {
      await fail(404, { success: false, message: "User not found" });
      return;
    }

    if (!user.isVerified) {
      await fail(403, {
        success: false,
        message: "Please verify your email before applying to become a seller",
        requiresOtp: true,
        email: user.email,
      });
      return;
    }

    if (normalizeName(parsed.data.bankAccountHolder) !== normalizeName(parsed.data.legalName)) {
      await fail(400, {
        success: false,
        message: "Bank account holder must match legal name on ID card",
      });
      return;
    }

    if (user.sellerProfile?.status === "PENDING") {
      await fail(409, {
        success: false,
        message: "Seller application is already pending verification",
        sellerStatus: "PENDING",
      });
      return;
    }

    if (user.sellerProfile?.status === "APPROVED") {
      await fail(409, {
        success: false,
        message: "Seller account already approved",
        sellerStatus: "APPROVED",
      });
      return;
    }

    if (user.sellerProfile?.status === "SUSPENDED") {
      await fail(403, {
        success: false,
        message: "Seller account is suspended",
        sellerStatus: "SUSPENDED",
      });
      return;
    }

    const idCardFrontAsset = await uploadToSupabase(identityFiles.idCardFrontFile, "id-cards", "seller-applications");
    uploadedObjectPaths.push(idCardFrontAsset.path);

    const idCardBackAsset = await uploadToSupabase(identityFiles.idCardBackFile, "id-cards", "seller-applications");
    uploadedObjectPaths.push(idCardBackAsset.path);

    const selfieAsset = identityFiles.selfieFile
      ? await uploadToSupabase(identityFiles.selfieFile, "id-cards", "seller-applications")
      : null;
    if (selfieAsset) uploadedObjectPaths.push(selfieAsset.path);

    const application = await prisma.$transaction(async (tx) => {
      await tx.user.update({
        where: { id: user.id },
        data: {
          name: parsed.data.legalName,
          phone: parsed.data.phone,
          address: parsed.data.pickupAddress,
          role: "BUYER",
        },
      });

      const data = {
        shopName: parsed.data.shopName,
        idCardFrontUrl: idCardFrontAsset.path,
        idCardBackUrl: idCardBackAsset.path,
        selfieUrl: selfieAsset?.path || null,
        bankAccountName: parsed.data.bankAccountHolder,
        bankAccountNumber: parsed.data.bankAccountNumber,
        bankName: parsed.data.bankName || "Not provided",
        pickupAddress: parsed.data.pickupAddress,
        status: "PENDING" as const,
        rejectedReason: null,
        reviewedBy: null,
        reviewedAt: null,
      };

      const saved = user.sellerProfile
        ? await tx.sellerProfile.update({
            where: { userId: user.id },
            data,
            include: sellerProfileInclude,
          })
        : await tx.sellerProfile.create({
            data: { userId: user.id, ...data },
            include: sellerProfileInclude,
          });

      await tx.sellerStatusHistory.create({
        data: {
          sellerProfileId: saved.id,
          fromStatus: user.sellerProfile?.status ?? null,
          toStatus: "PENDING",
          actorId: user.id,
          reason: user.sellerProfile?.status === "REJECTED" ? "Seller resubmitted application" : "Seller submitted application",
        },
      });

      return saved;
    });

    res.status(201).json({
      success: true,
      message: "Seller application submitted and pending verification",
      sellerStatus: "PENDING",
      application,
    });
  } catch (err) {
    await removeSupabaseObjects("id-cards", uploadedObjectPaths);
    next(err);
  }
});

// ─── Compatibility Routes for Shop Console (GET/PUT /profile, /stats, /reports) ──

router.get("/profile", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const access = await getSellerAccessContext(req.user!.userId);
    if (!access || !access.sellerProfile) {
      res.status(404).json({ success: false, message: "Chưa có hồ sơ shop" });
      return;
    }

    const [profile, owner] = await Promise.all([
      prisma.sellerProfile.findUnique({ where: { id: access.sellerProfile.id } }),
      prisma.user.findUnique({
        where: { id: access.sellerId },
        select: { id: true, name: true, avatar: true, bio: true },
      }),
    ]);

    if (!profile || !owner) {
      res.status(404).json({ success: false, message: "Không tìm thấy thông tin shop" });
      return;
    }

    res.json({
      success: true,
      data: {
        id: profile.id,
        shopName: profile.shopName,
        pickupAddress: profile.pickupAddress,
        bankName: profile.bankName,
        bankAccountName: profile.bankAccountName,
        bankAccountNumber: profile.bankAccountNumber,
        status: profile.status,
        subscriptionPlan: profile.subscriptionPlan,
        subscriptionExpiresAt: profile.subscriptionExpiresAt,
        user: owner,
        canEdit: access.isOwner || access.isAdmin,
      },
    });
  } catch (err) {
    next(err);
  }
});

const updateShopProfileSchema = z.object({
  shopName: z.string().trim().min(2).max(80).optional(),
  bio: z.string().trim().max(300).nullable().optional(),
  pickupAddress: z.string().trim().max(300).optional(),
  bankName: z.string().trim().max(120).optional(),
  bankAccountName: z.string().trim().max(120).optional(),
  bankAccountNumber: z.string().trim().max(40).optional(),
});

router.put("/profile", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const access = await getSellerAccessContext(req.user!.userId);
    if (!access || !access.sellerProfile || (!access.isOwner && !access.isAdmin)) {
      res.status(403).json({ success: false, message: "Chỉ chủ shop mới được chỉnh sửa thông tin cửa hàng" });
      return;
    }

    const parsed = updateShopProfileSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        success: false,
        message: "Dữ liệu không hợp lệ",
        errors: parsed.error.flatten().fieldErrors,
      });
      return;
    }

    const { bio, ...profileFields } = parsed.data;
    const [updatedProfile, updatedUser] = await prisma.$transaction([
      prisma.sellerProfile.update({
        where: { id: access.sellerProfile.id },
        data: {
          ...(profileFields.shopName !== undefined && { shopName: profileFields.shopName }),
          ...(profileFields.pickupAddress !== undefined && { pickupAddress: profileFields.pickupAddress }),
          ...(profileFields.bankName !== undefined && { bankName: profileFields.bankName }),
          ...(profileFields.bankAccountName !== undefined && { bankAccountName: profileFields.bankAccountName }),
          ...(profileFields.bankAccountNumber !== undefined && { bankAccountNumber: profileFields.bankAccountNumber }),
        },
      }),
      bio !== undefined
        ? prisma.user.update({
            where: { id: access.sellerId },
            data: { bio },
            select: { id: true, name: true, avatar: true, bio: true },
          })
        : prisma.user.findUniqueOrThrow({
            where: { id: access.sellerId },
            select: { id: true, name: true, avatar: true, bio: true },
          }),
    ]);

    res.json({
      success: true,
      message: "Đã lưu cài đặt cửa hàng.",
      data: {
        id: updatedProfile.id,
        shopName: updatedProfile.shopName,
        pickupAddress: updatedProfile.pickupAddress,
        bankName: updatedProfile.bankName,
        bankAccountName: updatedProfile.bankAccountName,
        bankAccountNumber: updatedProfile.bankAccountNumber,
        status: updatedProfile.status,
        subscriptionPlan: updatedProfile.subscriptionPlan,
        subscriptionExpiresAt: updatedProfile.subscriptionExpiresAt,
        user: updatedUser,
        canEdit: true,
      },
    });
  } catch (err) {
    next(err);
  }
});

const PLATFORM_FEE_RATE = Number(process.env.PLATFORM_FEE_PERCENT || 5);

router.get("/stats", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const access =
      (await getSellerAccessContext(req.user!.userId, "VIEW_DASHBOARD")) ??
      (await getSellerAccessContext(req.user!.userId));
    if (!access) {
      res.status(403).json({ success: false, message: "Không có quyền truy cập Seller stats" });
      return;
    }

    const sellerId = access.sellerId;
    const monthStart = new Date();
    monthStart.setDate(1);
    monthStart.setHours(0, 0, 0, 0);

    const [products, orders, liveAuctions] = await Promise.all([
      prisma.product.findMany({
        where: { sellerId, status: { not: "REMOVED" } },
        select: { status: true },
      }),
      prisma.order.findMany({
        where: { sellerId },
        select: {
          status: true,
          paymentStatus: true,
          totalPrice: true,
          platformFeeAmount: true,
          sellerPayoutAmount: true,
          payoutPaidAt: true,
          createdAt: true,
        },
      }),
      prisma.auction.count({ where: { sellerId, status: "LIVE" } }),
    ]);

    const productsByStatus: Record<string, number> = {};
    for (const p of products) {
      productsByStatus[p.status] = (productsByStatus[p.status] || 0) + 1;
    }

    const ordersByStatus: Record<string, number> = {};
    let totalRevenue = 0;
    let monthRevenue = 0;
    let totalFees = 0;
    let netPayout = 0;
    let pendingPayout = 0;

    for (const o of orders) {
      ordersByStatus[o.status] = (ordersByStatus[o.status] || 0) + 1;
      if (o.paymentStatus === "PAID" && o.status !== "CANCELLED" && o.status !== "REFUNDED") {
        const fee = o.platformFeeAmount ?? Math.round((o.totalPrice * PLATFORM_FEE_RATE) / 100);
        const net = o.sellerPayoutAmount ?? o.totalPrice - fee;
        totalRevenue += o.totalPrice;
        totalFees += fee;
        netPayout += net;
        if (!o.payoutPaidAt) pendingPayout += net;
        if (o.createdAt >= monthStart) monthRevenue += o.totalPrice;
      }
    }

    res.json({
      success: true,
      data: {
        products: { total: products.length, byStatus: productsByStatus },
        orders: { total: orders.length, byStatus: ordersByStatus },
        revenue: { total: totalRevenue, thisMonth: monthRevenue },
        platformFees: { rate: PLATFORM_FEE_RATE, total: totalFees },
        payout: { net: netPayout, pending: pendingPayout },
        liveAuctions,
      },
    });
  } catch (err) {
    next(err);
  }
});

router.get("/reports", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const access = await getSellerAccessContext(req.user!.userId);
    if (!access) {
      res.status(403).json({ success: false, message: "Không có quyền xem báo cáo" });
      return;
    }

    const months = Math.min(24, Math.max(1, parseInt(String(req.query.months || 6))));
    const start = new Date();
    start.setDate(1);
    start.setHours(0, 0, 0, 0);
    start.setMonth(start.getMonth() - (months - 1));

    const settledOrders = await prisma.order.findMany({
      where: {
        sellerId: access.sellerId,
        paymentStatus: "PAID",
        status: { not: "CANCELLED" },
        createdAt: { gte: start },
      },
      include: {
        product: { select: { id: true, title: true } },
      },
      orderBy: { createdAt: "desc" },
    });

    const monthMap = new Map<string, { month: string; orders: number; gross: number; fee: number; net: number }>();
    for (let i = 0; i < months; i++) {
      const d = new Date(start);
      d.setMonth(start.getMonth() + i);
      const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
      monthMap.set(key, { month: key, orders: 0, gross: 0, fee: 0, net: 0 });
    }

    let gross = 0;
    let fee = 0;
    let net = 0;
    let paidOut = 0;
    let pendingPayout = 0;

    const topProductMap = new Map<string, { productId: string; title: string; orders: number; gross: number }>();

    for (const o of settledOrders) {
      const orderFee = o.platformFeeAmount ?? Math.round((o.totalPrice * PLATFORM_FEE_RATE) / 100);
      const orderNet = o.sellerPayoutAmount ?? o.totalPrice - orderFee;
      gross += o.totalPrice;
      fee += orderFee;
      net += orderNet;
      if (o.payoutPaidAt) paidOut += orderNet;
      else pendingPayout += orderNet;

      const key = `${o.createdAt.getFullYear()}-${String(o.createdAt.getMonth() + 1).padStart(2, "0")}`;
      const bucket = monthMap.get(key);
      if (bucket) {
        bucket.orders += 1;
        bucket.gross += o.totalPrice;
        bucket.fee += orderFee;
        bucket.net += orderNet;
      }

      if (o.product) {
        const existing = topProductMap.get(o.product.id) || {
          productId: o.product.id,
          title: o.product.title,
          orders: 0,
          gross: 0,
        };
        existing.orders += 1;
        existing.gross += o.totalPrice;
        topProductMap.set(o.product.id, existing);
      }
    }

    res.json({
      success: true,
      data: {
        months,
        feeRate: PLATFORM_FEE_RATE,
        totals: {
          orders: settledOrders.length,
          gross,
          fee,
          net,
          paidOut,
          pendingPayout,
        },
        monthly: Array.from(monthMap.values()),
        topProducts: Array.from(topProductMap.values())
          .sort((a, b) => b.gross - a.gross)
          .slice(0, 8),
        recentSettled: settledOrders.slice(0, 15).map((o) => {
          const orderFee = o.platformFeeAmount ?? Math.round((o.totalPrice * PLATFORM_FEE_RATE) / 100);
          const orderNet = o.sellerPayoutAmount ?? o.totalPrice - orderFee;
          return {
            id: o.id,
            title: o.product?.title || `Đơn #${o.id.slice(-6)}`,
            createdAt: o.createdAt,
            totalPrice: o.totalPrice,
            platformFeeAmount: orderFee,
            sellerPayoutAmount: orderNet,
            payoutPaidAt: o.payoutPaidAt,
          };
        }),
      },
    });
  } catch (err) {
    next(err);
  }
});

export default router;
