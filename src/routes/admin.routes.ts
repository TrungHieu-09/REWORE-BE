import { Router, Request, Response, NextFunction } from "express";
import { notify } from "../lib/notifications";
import { bankCodeFromName, vietQrUrl } from "../lib/banks";
import { completeWithdrawal, creditTopup, refundListingFee, rejectWithdrawal } from "../lib/wallet";
import { z } from "zod";
import bcrypt from "bcryptjs";
import {
  OrderStatus,
  PaymentStatus,
  Prisma,
  ProductStatus,
  ReportResolutionAction,
  ReportStatus,
  ReportTargetType,
  SellerProfileStatus,
} from ".prisma/client";
import { authenticate, requireRole } from "../middleware/auth.middleware";
import { createAdminActionLog } from "../lib/admin-action-log";
import { prisma } from "../lib/prisma";
import { calculateOrderSettlement, PLATFORM_FEE_PERCENT } from "../lib/platform-fee";
import { applyReputation, REPUTATION_CONFIG, REPUTATION_RULES } from "../lib/reputation";
import { HOLD_CONFIG } from "../lib/holds";
import { activateSubscription } from "../lib/subscription";
import { createSupabaseSignedUrl } from "../lib/supabase-storage";

const router = Router();

router.use(authenticate, requireRole("ADMIN"));

const createUserSchema = z.object({
  email: z.string().trim().email("Email không hợp lệ"),
  name: z.string().trim().min(2, "Tên là bắt buộc"),
  password: z.string().min(8, "Mật khẩu tối thiểu 8 ký tự"),
  phone: z.string().trim().min(6).optional(),
  address: z.string().trim().optional(),
  role: z.enum(["BUYER", "SELLER"]).default("BUYER"),
  shopName: z.string().trim().min(2).optional(),
});

const updateUserSchema = z.object({
  name: z.string().trim().min(2, "Tên là bắt buộc").optional(),
  email: z.string().trim().email("Email không hợp lệ").optional(),
  phone: z.string().trim().max(20).optional(),
  address: z.string().trim().max(300).optional(),
  password: z.string().min(8, "Mật khẩu tối thiểu 8 ký tự").optional(),
});

const updateSellerSchema = z.object({
  shopName: z.string().trim().min(2, "Tên shop tối thiểu 2 ký tự").optional(),
  bankName: z.string().trim().max(60).optional(),
  bankAccountNumber: z.string().trim().max(30).optional(),
  bankAccountName: z.string().trim().max(80).optional(),
  pickupAddress: z.string().trim().max(300).optional(),
});

const adjustReputationSchema = z.object({
  delta: z.number().int().min(-100).max(100).refine((value) => value !== 0, "Điểm thay đổi phải khác 0"),
  reason: z.string().trim().min(2, "Cần ghi lý do"),
});

const changeRoleSchema = z.object({
  role: z.enum(["BUYER", "SELLER"]),
  shopName: z.string().trim().min(2).optional(),
});

const reasonSchema = z.object({
  reason: z.string().trim().min(2, "Reason is required"),
});

const resolveReportSchema = z.object({
  action: z.enum(["warn", "suspend", "dismiss"]),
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

const addMonths = (value: Date, months: number) => {
  const date = new Date(value);
  date.setMonth(date.getMonth() + months);
  return date;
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
  product: { select: { id: true, title: true, price: true, status: true } },
  auction: { select: { id: true, currentBid: true, status: true } },
};

const reportInclude = {
  reporter: { select: { id: true, email: true, name: true } },
  resolvedByAdmin: { select: { id: true, email: true, name: true } },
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
      pickupAddress: true,
      bankName: true,
      bankAccountName: true,
      createdAt: true,
    },
  },
  createdAt: true,
} satisfies Prisma.UserSelect;

// Seller do admin cấp: chỉ cần account + role. SellerProfile được tạo/kích hoạt mặc định
// (không KYC/ngân hàng) vì quyền đăng bán và đối soát tiền dựa trên bảng này.
const grantSellerRole = async (
  tx: Prisma.TransactionClient,
  user: { id: string; name: string; address: string | null },
  adminId: string,
  shopName?: string
) => {
  const existing = await tx.sellerProfile.findUnique({ where: { userId: user.id } });

  await tx.user.update({ where: { id: user.id }, data: { role: "SELLER" } });

  if (existing) {
    if (existing.status !== "APPROVED") {
      await tx.sellerProfile.update({
        where: { id: existing.id },
        data: { status: "APPROVED", rejectedReason: null, reviewedBy: adminId, reviewedAt: new Date() },
      });
      await tx.sellerStatusHistory.create({
        data: {
          sellerProfileId: existing.id,
          fromStatus: existing.status,
          toStatus: "APPROVED",
          actorId: adminId,
          reason: "Admin granted seller role",
        },
      });
    }
    return existing.id;
  }

  const profile = await tx.sellerProfile.create({
    data: {
      userId: user.id,
      shopName: shopName ?? user.name,
      idCardFrontUrl: "",
      idCardBackUrl: "",
      bankAccountName: user.name,
      bankAccountNumber: "",
      bankName: "",
      pickupAddress: user.address ?? "",
      status: "APPROVED",
      reviewedBy: adminId,
      reviewedAt: new Date(),
    },
  });

  await tx.sellerStatusHistory.create({
    data: {
      sellerProfileId: profile.id,
      fromStatus: null,
      toStatus: "APPROVED",
      actorId: adminId,
      reason: "Admin granted seller role",
    },
  });

  return profile.id;
};

// Admin thêm người dùng mới kèm role (BUYER hoặc SELLER). Email đã có tài khoản thì dùng PATCH /users/:id/role.
router.post("/users", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const parsed = createUserSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, message: "Validation error", errors: parsed.error.flatten().fieldErrors });
      return;
    }

    const data = parsed.data;
    const email = data.email.toLowerCase();
    const adminId = req.user!.userId;

    const existing = await prisma.user.findUnique({ where: { email }, select: { id: true } });
    if (existing) {
      res.status(409).json({
        success: false,
        message: "Email này đã có tài khoản. Hãy đổi role cho tài khoản đó ở danh sách người dùng.",
        userId: existing.id,
      });
      return;
    }

    const created = await prisma.$transaction(async (tx) => {
      const user = await tx.user.create({
        data: {
          email,
          password: await bcrypt.hash(data.password, 12),
          name: data.name,
          phone: data.phone,
          address: data.address,
          role: "BUYER",
          isVerified: true,
        },
      });

      if (data.role === "SELLER") {
        await grantSellerRole(tx, user, adminId, data.shopName);
      }

      await createAdminActionLog(tx, {
        adminId,
        actionType: "USER_CREATE",
        targetType: "USER",
        targetId: user.id,
        note: `Created ${data.role} account for ${email}`,
      });

      return tx.user.findUniqueOrThrow({ where: { id: user.id }, select: adminUserSelect });
    });

    res.status(201).json({ success: true, message: "User created", data: created });
  } catch (err) {
    next(err);
  }
});

// Sửa thông tin người dùng (tên, email, SĐT, địa chỉ, đặt lại mật khẩu).
router.patch("/users/:id", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const parsed = updateUserSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, message: "Validation error", errors: parsed.error.flatten().fieldErrors });
      return;
    }
    const userId = String(req.params.id);
    const data = parsed.data;
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { id: true, email: true } });
    if (!user) {
      res.status(404).json({ success: false, message: "User not found" });
      return;
    }
    const email = data.email?.toLowerCase();
    if (email && email !== user.email) {
      const taken = await prisma.user.findUnique({ where: { email }, select: { id: true } });
      if (taken) {
        res.status(409).json({ success: false, message: "Email này đã có tài khoản khác dùng." });
        return;
      }
    }
    const updated = await prisma.$transaction(async (tx) => {
      await tx.user.update({
        where: { id: userId },
        data: {
          ...(data.name !== undefined && { name: data.name }),
          ...(email !== undefined && { email }),
          ...(data.phone !== undefined && { phone: data.phone || null }),
          ...(data.address !== undefined && { address: data.address || null }),
          ...(data.password && { password: await bcrypt.hash(data.password, 12) }),
        },
      });
      await createAdminActionLog(tx, {
        adminId: req.user!.userId,
        actionType: "USER_UPDATE",
        targetType: "USER",
        targetId: userId,
        note: `Updated profile${data.password ? " + reset password" : ""}`,
      });
      return tx.user.findUniqueOrThrow({ where: { id: userId }, select: adminUserSelect });
    });
    res.json({ success: true, message: "User updated", data: updated });
  } catch (err) {
    next(err);
  }
});

// Xoá hẳn tài khoản. Tài khoản đã phát sinh đơn hàng/đấu giá thì chỉ nên khoá để giữ lịch sử.
router.delete("/users/:id", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const userId = String(req.params.id);
    if (userId === req.user!.userId) {
      res.status(400).json({ success: false, message: "Không thể tự xoá tài khoản admin của mình" });
      return;
    }
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { id: true, email: true, role: true } });
    if (!user) {
      res.status(404).json({ success: false, message: "User not found" });
      return;
    }
    if (user.role === "ADMIN") {
      res.status(409).json({ success: false, message: "Không thể xoá tài khoản admin" });
      return;
    }
    const [orders, auctions] = await Promise.all([
      prisma.order.count({ where: { OR: [{ buyerId: userId }, { sellerId: userId }] } }),
      prisma.auction.count({ where: { sellerId: userId } }),
    ]);
    if (orders > 0 || auctions > 0) {
      res.status(409).json({
        success: false,
        message: `Tài khoản đã có ${orders} đơn hàng và ${auctions} phiên đấu giá nên không thể xoá. Hãy khoá tài khoản để giữ lịch sử.`,
      });
      return;
    }
    try {
      await prisma.$transaction(async (tx) => {
        await tx.user.delete({ where: { id: userId } });
        await createAdminActionLog(tx, {
          adminId: req.user!.userId,
          actionType: "USER_DELETE",
          targetType: "USER",
          targetId: userId,
          note: `Deleted account ${user.email}`,
        });
      });
    } catch (err) {
      if ((err as { code?: string }).code === "P2003") {
        res.status(409).json({ success: false, message: "Tài khoản còn dữ liệu liên quan nên không thể xoá. Hãy khoá tài khoản." });
        return;
      }
      throw err;
    }
    res.json({ success: true, message: "User deleted" });
  } catch (err) {
    next(err);
  }
});

// Sửa thông tin shop (tên shop, ngân hàng nhận tiền, địa chỉ lấy hàng).
router.patch("/sellers/:id", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const parsed = updateSellerSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, message: "Validation error", errors: parsed.error.flatten().fieldErrors });
      return;
    }
    const id = String(req.params.id);
    const profile = await prisma.sellerProfile.findUnique({ where: { id }, select: { id: true } });
    if (!profile) {
      res.status(404).json({ success: false, message: "Seller profile not found" });
      return;
    }
    const data = parsed.data;
    const updated = await prisma.$transaction(async (tx) => {
      const row = await tx.sellerProfile.update({ where: { id }, data });
      await createAdminActionLog(tx, {
        adminId: req.user!.userId,
        actionType: "SELLER_UPDATE",
        targetType: "SELLER",
        targetId: id,
        note: `Updated shop ${row.shopName}`,
      });
      return row;
    });
    res.json({ success: true, message: "Seller updated", data: updated });
  } catch (err) {
    next(err);
  }
});

// Xoá shop: gỡ hồ sơ seller, tài khoản về BUYER và ẩn các sản phẩm đang bán. Tài khoản vẫn được giữ.
router.delete("/sellers/:id", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const id = String(req.params.id);
    const profile = await prisma.sellerProfile.findUnique({ where: { id }, select: { id: true, userId: true, shopName: true } });
    if (!profile) {
      res.status(404).json({ success: false, message: "Seller profile not found" });
      return;
    }
    const openOrders = await prisma.order.count({
      where: { sellerId: profile.userId, status: { in: ["PENDING", "CONFIRMED", "PAID", "SHIPPED"] } },
    });
    if (openOrders > 0) {
      res.status(409).json({ success: false, message: `Shop còn ${openOrders} đơn đang xử lý, hãy hoàn tất hoặc huỷ trước khi xoá.` });
      return;
    }
    try {
      await prisma.$transaction(async (tx) => {
        await tx.product.updateMany({ where: { sellerId: profile.userId, status: "ACTIVE" }, data: { status: "HIDDEN" } });
        await tx.user.update({ where: { id: profile.userId }, data: { role: "BUYER" } });
        await tx.sellerProfile.delete({ where: { id } });
        await createAdminActionLog(tx, {
          adminId: req.user!.userId,
          actionType: "SELLER_DELETE",
          targetType: "SELLER",
          targetId: id,
          note: `Deleted shop ${profile.shopName}`,
        });
      });
    } catch (err) {
      if ((err as { code?: string }).code === "P2003") {
        res.status(409).json({ success: false, message: "Shop còn dữ liệu liên quan nên không thể xoá. Hãy thu hồi quyền bán thay vì xoá." });
        return;
      }
      throw err;
    }
    res.json({ success: true, message: "Seller deleted" });
  } catch (err) {
    next(err);
  }
});

// Cấp hoặc thu hồi role seller cho tài khoản có sẵn.
router.patch("/users/:id/role", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const parsed = changeRoleSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, message: "Validation error", errors: parsed.error.flatten().fieldErrors });
      return;
    }

    const userId = String(req.params.id);
    const adminId = req.user!.userId;
    if (userId === adminId) {
      res.status(400).json({ success: false, message: "Admin cannot change own role" });
      return;
    }

    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, name: true, address: true, role: true },
    });
    if (!user) {
      res.status(404).json({ success: false, message: "User not found" });
      return;
    }
    if (user.role === "ADMIN") {
      res.status(409).json({ success: false, message: "Không thể đổi role của tài khoản admin" });
      return;
    }

    const { role, shopName } = parsed.data;
    if (user.role === role) {
      // Người bán thường (role BUYER) vẫn có thể bị khoá quyền bán nếu shop đang hoạt động.
      const casualProfile =
        role === "BUYER" ? await prisma.sellerProfile.findUnique({ where: { userId }, select: { status: true } }) : null;
      if (!casualProfile || casualProfile.status === "SUSPENDED") {
        res.status(409).json({ success: false, message: `Tài khoản đã có role ${role}` });
        return;
      }
    }

    const updated = await prisma.$transaction(async (tx) => {
      if (role === "SELLER") {
        await grantSellerRole(tx, user, adminId, shopName);
      } else {
        await tx.user.update({ where: { id: userId }, data: { role: "BUYER" } });
        const profile = await tx.sellerProfile.findUnique({ where: { userId } });
        if (profile && profile.status !== "SUSPENDED") {
          await tx.sellerProfile.update({
            where: { id: profile.id },
            data: { status: "SUSPENDED", rejectedReason: "Admin revoked seller role", reviewedBy: adminId, reviewedAt: new Date() },
          });
          await tx.sellerStatusHistory.create({
            data: {
              sellerProfileId: profile.id,
              fromStatus: profile.status,
              toStatus: "SUSPENDED",
              actorId: adminId,
              reason: "Admin revoked seller role",
            },
          });
        }
      }

      await createAdminActionLog(tx, {
        adminId,
        actionType: role === "SELLER" ? "USER_GRANT_SELLER" : "USER_REVOKE_SELLER",
        targetType: "USER",
        targetId: userId,
        note: `Role ${user.role} -> ${role}`,
      });

      return tx.user.findUniqueOrThrow({ where: { id: userId }, select: adminUserSelect });
    });

    res.json({ success: true, message: role === "SELLER" ? "Seller role granted" : "Seller role revoked", data: updated });
  } catch (err) {
    next(err);
  }
});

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
        select: {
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
              pickupAddress: true,
              bankName: true,
              bankAccountName: true,
              createdAt: true,
            },
          },
          createdAt: true,
        },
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

// Admin cộng/trừ điểm uy tín thủ công (có ghi lý do).
router.post("/users/:id/reputation", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const parsed = adjustReputationSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, message: "Validation error", errors: parsed.error.flatten().fieldErrors });
      return;
    }

    const userId = String(req.params.id);
    const target = await prisma.user.findUnique({ where: { id: userId }, select: { id: true } });
    if (!target) {
      res.status(404).json({ success: false, message: "User not found" });
      return;
    }

    const updated = await prisma.$transaction(async (tx) => {
      await applyReputation(tx, { userId, reason: "ADMIN_ADJUST", delta: parsed.data.delta, note: parsed.data.reason });
      await createAdminActionLog(tx, {
        adminId: req.user!.userId,
        actionType: "USER_REPUTATION_ADJUST",
        targetType: "USER",
        targetId: userId,
        note: `${parsed.data.delta > 0 ? "+" : ""}${parsed.data.delta}: ${parsed.data.reason}`,
      });
      return tx.user.findUniqueOrThrow({ where: { id: userId }, select: adminUserSelect });
    });

    res.json({ success: true, message: "Reputation updated", data: updated });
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

const subscriptionRequestInclude = {
  sellerProfile: {
    select: {
      id: true,
      userId: true,
      shopName: true,
      subscriptionPlan: true,
      subscriptionExpiresAt: true,
      user: { select: { id: true, email: true, name: true, phone: true, role: true, isBanned: true } },
    },
  },
} as const;

router.get("/subscription-requests", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const listQuery = getListQuery(req, res, ["createdAt", "amount", "status"]);
    if (!listQuery) return;
    const { page, limit, sortBy, sortOrder } = listQuery;
    const raw = String(req.query.status ?? "").toUpperCase();
    const status = ["PENDING", "APPROVED", "REJECTED"].includes(raw) ? (raw as "PENDING" | "APPROVED" | "REJECTED") : undefined;
    const where: Prisma.SellerSubscriptionRequestWhereInput = { ...(status && { status }) };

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

// Admin xác nhận đã nhận tiền gói (dùng khi webhook không tự kích hoạt được).
router.patch("/subscription-requests/:id/approve", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const id = String(req.params.id);
    const result = await prisma.$transaction(async (tx) => {
      const activated = await activateSubscription(tx, id, { note: "Admin xác nhận đã nhận tiền", reviewedBy: req.user!.userId });
      if (activated) {
        await createAdminActionLog(tx, { adminId: req.user!.userId, actionType: "SUBSCRIPTION_APPROVE", targetType: "SELLER_PROFILE", targetId: activated.request.sellerProfileId });
      }
      return activated;
    });
    if (!result) {
      res.status(409).json({ success: false, message: "Yêu cầu không còn ở trạng thái chờ" });
      return;
    }
    res.json({ success: true, message: "Đã kích hoạt gói Premium", data: { subscriptionExpiresAt: result.expiresAt } });
  } catch (err) {
    next(err);
  }
});

router.patch("/subscription-requests/:id/reject", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const parsed = reasonSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, message: "Validation error", errors: parsed.error.flatten().fieldErrors });
      return;
    }
    const id = String(req.params.id);
    const existing = await prisma.sellerSubscriptionRequest.findUnique({ where: { id } });
    if (!existing || existing.status !== "PENDING") {
      res.status(409).json({ success: false, message: "Yêu cầu không còn ở trạng thái chờ" });
      return;
    }
    await prisma.sellerSubscriptionRequest.update({
      where: { id },
      data: { status: "REJECTED", rejectedReason: parsed.data.reason, reviewedAt: new Date(), reviewedBy: req.user!.userId },
    });
    res.json({ success: true, message: "Đã từ chối yêu cầu" });
  } catch (err) {
    next(err);
  }
});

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

// ─── Yêu cầu rút tiền từ ví người bán ───
router.get("/withdrawals", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const raw = String(req.query.status ?? "").toUpperCase();
    const status = ["PENDING", "COMPLETED", "REJECTED"].includes(raw) ? (raw as "PENDING" | "COMPLETED" | "REJECTED") : undefined;
    const data = await prisma.walletWithdrawal.findMany({
      where: status ? { status } : {},
      orderBy: { createdAt: "desc" },
      take: 50,
      include: { user: { select: { id: true, name: true, email: true, sellerProfile: { select: { shopName: true } } } } },
    });
    // Mã VietQR có sẵn số tiền, tài khoản người bán và nội dung để admin quét là chuyển.
    const withQr = data.map((item) => {
      const memo = `RUT RW${item.id.slice(-8)}`;
      const bankCode = bankCodeFromName(item.bankName);
      return { ...item, transferMemo: memo, bankCode, qrUrl: vietQrUrl(bankCode, item.accountNumber, item.accountName, item.amount, memo) };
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
      }
      return result;
    });
    if (!done) {
      res.status(409).json({ success: false, message: "Yêu cầu không còn ở trạng thái chờ" });
      return;
    }
    void notify({ userId: done.userId, type: "WITHDRAW_DONE", title: "Rút tiền thành công", body: `${done.amount.toLocaleString("vi-VN")} ₫ đã được chuyển về ${done.bankName} ${done.accountNumber}.`, link: "/seller/wallet" });
    res.json({ success: true, message: "Đã xác nhận chuyển khoản", data: done });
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
      }
      return result;
    });
    if (!done) {
      res.status(409).json({ success: false, message: "Yêu cầu không còn ở trạng thái chờ" });
      return;
    }
    void notify({ userId: done.userId, type: "WITHDRAW_REJECTED", title: "Yêu cầu rút tiền bị từ chối", body: `Tiền đã hoàn lại vào ví. Lý do: ${parsed.data.reason}`, link: "/seller/wallet" });
    res.json({ success: true, message: "Đã từ chối và hoàn tiền vào ví người bán", data: done });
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
              sellerProfile: { select: { shopName: true, status: true } },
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

// Duyệt món đồ do người dùng thường đăng: chuyển từ chờ duyệt sang đang bán.
router.patch("/products/:id/approve", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const productId = String(req.params.id);
    const existing = await prisma.product.findUnique({ where: { id: productId } });
    if (!existing) {
      res.status(404).json({ success: false, message: "Product not found" });
      return;
    }
    if (existing.status !== "PENDING_REVIEW") {
      res.status(409).json({ success: false, message: "Món này không ở trạng thái chờ duyệt" });
      return;
    }

    const product = await prisma.$transaction(async (tx) => {
      const approved = await tx.product.update({
        where: { id: productId },
        data: { status: "ACTIVE", reviewNote: null, reviewedAt: new Date() },
      });
      await createAdminActionLog(tx, {
        adminId: req.user!.userId,
        actionType: "PRODUCT_APPROVE",
        targetType: "PRODUCT",
        targetId: productId,
      });
      return approved;
    });

    void notify({ userId: existing.sellerId, type: "PRODUCT_APPROVED", title: "Món đồ đã được duyệt", body: `"${existing.title}" đã lên cửa hàng.`, link: "/seller/inventory" });
    res.json({ success: true, message: "Đã duyệt, món đồ đã lên cửa hàng", data: product });
  } catch (err) {
    next(err);
  }
});

// Từ chối món đồ chờ duyệt kèm lý do để người bán sửa lại hoặc gỡ.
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
    if (existing.status !== "PENDING_REVIEW") {
      res.status(409).json({ success: false, message: "Món này không ở trạng thái chờ duyệt" });
      return;
    }

    const product = await prisma.$transaction(async (tx) => {
      const rejected = await tx.product.update({
        where: { id: productId },
        data: { status: "REJECTED", reviewNote: parsed.data.reason, reviewedAt: new Date() },
      });
      await createAdminActionLog(tx, {
        adminId: req.user!.userId,
        actionType: "PRODUCT_REJECT",
        targetType: "PRODUCT",
        targetId: productId,
        note: parsed.data.reason,
      });
      await refundListingFee(tx, productId, existing.title);
      return rejected;
    });

    void notify({ userId: existing.sellerId, type: "PRODUCT_REJECTED", title: "Món đồ bị từ chối", body: `"${existing.title}": ${parsed.data.reason}. Phí đăng đã hoàn vào ví.`, link: "/seller/inventory" });
    res.json({ success: true, message: "Đã từ chối món đồ, phí sàn đã hoàn lại vào ví người bán", data: product });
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

    const order = await prisma.$transaction(async (tx) => {
      const updated = await tx.order.update({
        where: { id: orderId },
        data: {
          paymentStatus: "PAID",
          paidAt: new Date(),
          status: existing.status === "PENDING" ? "CONFIRMED" : existing.status,
        },
        include: orderInclude,
      });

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

// Admin xác nhận đã chuyển tiền cho seller sau khi trừ phí sàn. Chỉ áp dụng cho đơn đã hoàn tất.
router.post("/orders/:id/payout", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const orderId = String(req.params.id);
    const existing = await prisma.order.findUnique({ where: { id: orderId } });
    if (!existing) {
      res.status(404).json({ success: false, message: "Order not found" });
      return;
    }
    if (existing.paymentStatus !== "PAID" || existing.status !== "COMPLETED") {
      res.status(409).json({ success: false, message: "Chỉ chuyển tiền cho seller khi đơn đã thanh toán và hoàn tất" });
      return;
    }
    if (existing.payoutPaidAt) {
      res.status(409).json({ success: false, message: "Đơn này đã chuyển tiền cho seller" });
      return;
    }

    // Seller phải có tài khoản ngân hàng thì sàn mới chuyển tiền được.
    const sellerBank = await prisma.sellerProfile.findUnique({
      where: { userId: existing.sellerId },
      select: { bankName: true, bankAccountNumber: true, bankAccountName: true },
    });
    if (!sellerBank?.bankName?.trim() || !sellerBank.bankAccountNumber?.trim() || !sellerBank.bankAccountName?.trim()) {
      res.status(409).json({
        success: false,
        message: "Seller chưa cập nhật tài khoản ngân hàng nhận tiền (Store Settings)",
        missingBankInfo: true,
      });
      return;
    }

    // Đơn tạo trước khi có phí sàn chưa có số liệu: tính bù tại thời điểm chuyển tiền.
    const settlement = existing.sellerPayoutAmount === null ? calculateOrderSettlement(existing.totalPrice) : {};

    const order = await prisma.$transaction(async (tx) => {
      const updated = await tx.order.update({
        where: { id: orderId },
        data: { ...settlement, payoutPaidAt: new Date() },
        include: orderInclude,
      });

      await createAdminActionLog(tx, {
        adminId: req.user!.userId,
        actionType: "ORDER_PAYOUT",
        targetType: "ORDER",
        targetId: orderId,
        note: `Payout ${updated.sellerPayoutAmount}đ (fee ${updated.platformFeeAmount}đ)`,
      });

      return updated;
    });

    res.json({ success: true, message: "Payout recorded", data: order });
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
    if (existing.payoutPaidAt) {
      res.status(409).json({ success: false, message: "Đã chuyển tiền cho seller, không thể hoàn tiền" });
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

router.get("/stats/overview", async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const [
      totalUsers,
      totalSellersApproved,
      totalProducts,
      totalOrders,
      gmv,
      pendingSellersCount,
      openReportsCount,
      feesTotal,
      pendingPayouts,
    ] = await Promise.all([
      prisma.user.count(),
      prisma.sellerProfile.count({ where: { status: "APPROVED" } }),
      prisma.product.count({ where: { status: { not: "REMOVED" } } }),
      prisma.order.count(),
      prisma.order.aggregate({ where: { paymentStatus: "PAID" }, _sum: { totalPrice: true } }),
      prisma.sellerProfile.count({ where: { status: "PENDING" } }),
      prisma.report.count({ where: { status: "OPEN" } }),
      prisma.order.aggregate({ where: { status: "COMPLETED" }, _sum: { platformFeeAmount: true } }),
      prisma.order.aggregate({
        where: { status: "COMPLETED", payoutPaidAt: null },
        _sum: { sellerPayoutAmount: true },
      }),
    ]);

    res.json({
      success: true,
      data: {
        total_users: totalUsers,
        total_sellers_approved: totalSellersApproved,
        total_products: totalProducts,
        total_orders: totalOrders,
        gmv_total: gmv._sum.totalPrice || 0,
        pending_sellers_count: pendingSellersCount,
        open_reports_count: openReportsCount,
        platform_fees_total: feesTotal._sum.platformFeeAmount || 0,
        pending_payout_total: pendingPayouts._sum.sellerPayoutAmount || 0,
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
        select: { createdAt: true, totalPrice: true, paymentStatus: true },
      }),
    ]);

    const buckets = new Map<string, { date: string; users_new: number; orders_new: number; gmv: number }>();
    for (let i = 0; i < days; i += 1) {
      const date = new Date(from);
      date.setDate(from.getDate() + i);
      const key = date.toISOString().slice(0, 10);
      buckets.set(key, { date: key, users_new: 0, orders_new: 0, gmv: 0 });
    }

    for (const user of users) {
      const key = user.createdAt.toISOString().slice(0, 10);
      const bucket = buckets.get(key);
      if (bucket) bucket.users_new += 1;
    }

    for (const order of orders) {
      const key = order.createdAt.toISOString().slice(0, 10);
      const bucket = buckets.get(key);
      if (!bucket) continue;
      bucket.orders_new += 1;
      if (order.paymentStatus === "PAID") bucket.gmv += order.totalPrice;
    }

    res.json({ success: true, range, data: Array.from(buckets.values()) });
  } catch (err) {
    next(err);
  }
});

router.get("/stats/top-sellers", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const limit = Math.min(50, Math.max(1, parseInt(String(req.query.limit || 10))));
    const grouped = await prisma.order.groupBy({
      by: ["sellerId"],
      where: { paymentStatus: "PAID" },
      _sum: { totalPrice: true },
      _count: { _all: true },
      orderBy: { _sum: { totalPrice: "desc" } },
      take: limit,
    });

    const sellerIds = grouped.map((item) => item.sellerId);
    const sellers = await prisma.user.findMany({
      where: { id: { in: sellerIds } },
      select: {
        id: true,
        email: true,
        name: true,
        reputation: true,
        sellerProfile: { select: { shopName: true, status: true } },
      },
    });
    const sellerById = new Map(sellers.map((seller) => [seller.id, seller]));

    const data = grouped.map((item) => ({
      seller: sellerById.get(item.sellerId) || { id: item.sellerId },
      total_orders: item._count._all,
      gmv_total: item._sum.totalPrice || 0,
    }));

    res.json({ success: true, data });
  } catch (err) {
    next(err);
  }
});

router.get("/settings", async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const bankName = process.env.PLATFORM_BANK_NAME?.trim() || "";
    const bankCode = process.env.PLATFORM_BANK_CODE?.trim() || "";
    const accountNumber = process.env.PLATFORM_BANK_ACCOUNT_NUMBER?.trim() || "";
    const accountName = process.env.PLATFORM_BANK_ACCOUNT_NAME?.trim() || "";
    const sepayConfigured = Boolean(process.env.SEPAY_API_KEY?.trim());
    const supabaseConfigured = Boolean(
      process.env.SUPABASE_URL?.trim() &&
        (process.env.SUPABASE_SECRET_KEY?.trim() || process.env.SUPABASE_SERVICE_ROLE_KEY?.trim())
    );
    const emailConfigured = Boolean(
      (process.env.RESEND_API_KEY?.trim() || process.env.SMTP_HOST?.trim() || process.env.EMAIL_USER?.trim())
    );

    const recentLogs = await prisma.adminActionLog.findMany({
      orderBy: { createdAt: "desc" },
      take: 30,
      include: {
        admin: { select: { id: true, name: true, email: true } },
      },
    });

    res.json({
      success: true,
      data: {
        platformFeePercent: PLATFORM_FEE_PERCENT,
        bank: {
          configured: Boolean(bankName && accountNumber && accountName),
          bankName,
          bankCode,
          accountNumber,
          accountName,
          memoPrefix: "RW-",
          sepayConfigured,
        },
        reputation: {
          config: REPUTATION_CONFIG,
          rules: REPUTATION_RULES,
        },
        holds: HOLD_CONFIG,
        integrations: {
          supabaseStorage: supabaseConfigured,
          sepayWebhook: sepayConfigured,
          emailService: emailConfigured,
        },
        recentLogs,
      },
    });
  } catch (err) {
    next(err);
  }
});

export default router;
