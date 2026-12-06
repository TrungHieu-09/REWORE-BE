import { Router, Request, Response, NextFunction } from "express";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { randomInt } from "crypto";
import { z } from "zod";
import { authenticate } from "../middleware/auth.middleware";
import { prisma } from "../lib/prisma";
import { sendOtpEmail } from "../lib/email";
import { REPUTATION_CONFIG } from "../lib/reputation";
import { getEffectivePlan } from "../lib/subscription";
import { cleanupExpiredPendingRegistrations } from "../lib/pending-registration-cleanup";
import {
  FREE_MONTHLY_PRODUCT_LIMIT,
  isPremiumSellerSubscriptionActive,
} from "../lib/auction-eligibility";
import { appendSellerStaffAccess } from "../lib/seller-staff";
import {
  INITIAL_REPUTATION,
  MIN_REPUTATION_TO_BUY,
  MIN_REPUTATION_TO_SELL,
  REPUTATION_RULES,
} from "../lib/reputation";

const router = Router();
const JWT_SECRET = process.env.JWT_SECRET || "rewore_secret_key_change_in_prod";
const JWT_EXPIRES_IN = process.env.JWT_EXPIRES_IN || "7d";
const OTP_EXPIRES_IN_MINUTES = 5;
const OTP_RESEND_COOLDOWN_SECONDS = 60;
const OTP_MAX_ATTEMPTS = 5;

// ─── Validation Schemas ────────────────────────────────────────────────────────
const registerSchema = z.object({
  email: z.string().email("Email không hợp lệ"),
  password: z.string().min(6, "Mật khẩu tối thiểu 6 ký tự"),
  name: z.string().min(2, "Tên tối thiểu 2 ký tự"),
});

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

const verifyOtpSchema = z.object({
  email: z.string().email("Email không hợp lệ"),
  otp: z.string().regex(/^\d{6}$/, "OTP phải gồm 6 chữ số"),
});

const resendOtpSchema = z.object({
  email: z.string().email("Email không hợp lệ"),
});

const forgotPasswordSchema = z.object({
  email: z.string().email("Email không hợp lệ"),
});

const resetPasswordSchema = z.object({
  token: z.string().min(1, "Reset token là bắt buộc"),
  password: z.string().min(8, "Mật khẩu tối thiểu 8 ký tự"),
});

const userSelect = {
  id: true,
  email: true,
  name: true,
  avatar: true,
  bio: true,
  phone: true,
  address: true,
  role: true,
  reputation: true,
  totalSales: true,
  totalBids: true,
  isVerified: true,
  createdAt: true,
  updatedAt: true,
};

const buildAuthUserPayload = async (userId: string) => {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      email: true,
      name: true,
      avatar: true,
      bio: true,
      phone: true,
      address: true,
      role: true,
      reputation: true,
      totalSales: true,
      totalBids: true,
      isVerified: true,
      createdAt: true,
      sellerProfile: {
        select: {
          shopName: true,
          status: true,
          subscriptionPlan: true,
          subscriptionExpiresAt: true,
          reviewedAt: true,
          rejectedReason: true,
        },
      },
    },
  });

  if (!user) return null;

  const { sellerProfile, ...userWithoutSellerProfile } = user;
  const isEffectivePremium = Boolean(
    sellerProfile?.status === "APPROVED" &&
      isPremiumSellerSubscriptionActive(sellerProfile)
  );
  const isExpired = Boolean(
    sellerProfile?.subscriptionPlan === "PREMIUM" &&
      sellerProfile.subscriptionExpiresAt &&
      sellerProfile.subscriptionExpiresAt <= new Date()
  );

  const authUser = {
    ...userWithoutSellerProfile,
    sellerStatus: sellerProfile?.status ?? "NONE",
    sellerShopName: sellerProfile?.status === "APPROVED" ? sellerProfile.shopName : null,
    sellerSubscriptionPlan: isEffectivePremium ? ("PREMIUM" as const) : ("FREE" as const),
    sellerRawSubscriptionPlan: sellerProfile?.subscriptionPlan ?? "FREE",
    sellerSubscriptionExpiresAt: sellerProfile?.subscriptionExpiresAt ?? null,
    sellerSubscriptionIsExpired: isExpired,
    sellerApprovedAt: sellerProfile?.status === "APPROVED" ? sellerProfile.reviewedAt : null,
    sellerSuspendedReason: sellerProfile?.status === "SUSPENDED" ? sellerProfile.rejectedReason : null,
  };

  return appendSellerStaffAccess(authUser);
};

const normalizeEmail = (email: string): string => email.trim().toLowerCase();

const createJwtToken = (user: { id: string; email: string; role: string }): string =>
  jwt.sign(
    { userId: user.id, email: user.email, role: user.role },
    JWT_SECRET,
    { expiresIn: JWT_EXPIRES_IN } as jwt.SignOptions
  );

const generateOtp = (): string => randomInt(0, 1_000_000).toString().padStart(6, "0");

const getOtpRetryAfter = async (userId: string): Promise<number> => {
  const latestOtp = await prisma.emailOtp.findFirst({
    where: { userId, usedAt: null },
    orderBy: { lastSentAt: "desc" },
    select: { lastSentAt: true },
  });

  if (!latestOtp) return 0;

  const elapsedSeconds = Math.floor((Date.now() - latestOtp.lastSentAt.getTime()) / 1000);
  return Math.max(0, OTP_RESEND_COOLDOWN_SECONDS - elapsedSeconds);
};

const createEmailOtp = async (userId: string, email: string): Promise<{ otp: string; otpId: string }> => {
  const otp = generateOtp();
  const otpHash = await bcrypt.hash(otp, 12);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + OTP_EXPIRES_IN_MINUTES * 60 * 1000);

  const emailOtp = await prisma.emailOtp.create({
    data: {
      userId,
      email,
      otpHash,
      expiresAt,
      lastSentAt: now,
    },
    select: { id: true },
  });

  return { otp, otpId: emailOtp.id };
};

const sendRegistrationOtp = async (user: { id: string; email: string; name: string }): Promise<void> => {
  const { otp, otpId } = await createEmailOtp(user.id, user.email);

  try {
    await sendOtpEmail({ to: user.email, name: user.name, otp });
  } catch (err) {
    await prisma.emailOtp.delete({ where: { id: otpId } }).catch((deleteErr) => {
      console.error("[EMAIL OTP CLEANUP ERROR]", deleteErr);
    });
    throw err;
  }

  await prisma.emailOtp.updateMany({
    where: {
      userId: user.id,
      usedAt: null,
      id: { not: otpId },
    },
    data: { usedAt: new Date() },
  });
};

// ─── Routes ───────────────────────────────────────────────────────────────────

/**
 * @openapi
 * /api/auth/register:
 *   post:
 *     tags: [Auth]
 *     summary: Đăng ký tài khoản mới
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/RegisterBody'
 *     responses:
 *       201:
 *         description: Tạo tài khoản chưa verify và gửi OTP
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/OtpRequiredResponse'
 *       400:
 *         description: Validation error hoặc email đã tồn tại
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       429:
 *         description: Gửi OTP quá thường xuyên
 */
router.post("/register", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const parsed = registerSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        success: false,
        message: "Validation error",
        errors: parsed.error.flatten().fieldErrors,
      });
      return;
    }

    const email = normalizeEmail(parsed.data.email);
    const { password, name } = parsed.data;

    await cleanupExpiredPendingRegistrations(email);

    const existing = await prisma.user.findUnique({ where: { email } });
    if (existing) {
      if (existing.isVerified) {
        res.status(400).json({ success: false, message: "Email đã được sử dụng" });
        return;
      }

      const retryAfter = await getOtpRetryAfter(existing.id);
      if (retryAfter > 0) {
        res.status(429).json({
          success: false,
          message: "Please wait before requesting another OTP",
          retryAfter,
          requiresOtp: true,
          email,
        });
        return;
      }

      const hashedPassword = await bcrypt.hash(password, 12);
      const user = await prisma.user.update({
        where: { id: existing.id },
        data: { password: hashedPassword, name },
        select: { id: true, email: true, name: true },
      });

      await sendRegistrationOtp(user);
      res.status(201).json({
        success: true,
        message: "OTP sent to email",
        email: user.email,
        requiresOtp: true,
      });
      return;
    }

    const hashedPassword = await bcrypt.hash(password, 12);

    const user = await prisma.user.create({
      data: { email, password: hashedPassword, name, isVerified: false, reputation: INITIAL_REPUTATION },
      select: { id: true, email: true, name: true },
    });

    try {
      await sendRegistrationOtp(user);
    } catch (err) {
      await prisma.user.delete({ where: { id: user.id } }).catch((deleteErr) => {
        console.error("[PENDING USER CLEANUP ERROR]", deleteErr);
      });
      throw err;
    }

    res.status(201).json({
      success: true,
      message: "OTP sent to email",
      email: user.email,
      requiresOtp: true,
    });
  } catch (err) {
    next(err);
  }
});

/**
 * @openapi
 * /api/auth/login:
 *   post:
 *     tags: [Auth]
 *     summary: Đăng nhập và nhận JWT token
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/LoginBody'
 *     responses:
 *       200:
 *         description: Đăng nhập thành công
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/AuthResponse'
 *       401:
 *         description: Sai email hoặc mật khẩu
 *       403:
 *         description: Email chưa được xác thực OTP
 */
router.post("/login", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const parsed = loginSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, message: "Validation error" });
      return;
    }

    const email = normalizeEmail(parsed.data.email);
    const { password } = parsed.data;

    const user = await prisma.user.findUnique({ where: { email } });
    if (!user) {
      res.status(401).json({ success: false, message: "Email hoặc mật khẩu không đúng" });
      return;
    }

    if (user.isBanned) {
      res.status(403).json({ success: false, message: "Account is banned" });
      return;
    }

    const isValid = await bcrypt.compare(password, user.password);
    if (!isValid) {
      res.status(401).json({ success: false, message: "Email hoặc mật khẩu không đúng" });
      return;
    }

    if (!user.isVerified) {
      res.status(403).json({
        success: false,
        message: "Please verify your email before logging in",
        requiresOtp: true,
        email: user.email,
      });
      return;
    }

    const token = createJwtToken(user);

    const authUser = await buildAuthUserPayload(user.id);
    res.json({ success: true, token, user: authUser });
  } catch (err) {
    next(err);
  }
});

/**
 * @openapi
 * /api/auth/verify-otp:
 *   post:
 *     tags: [Auth]
 *     summary: Xác thực OTP email sau đăng ký
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/VerifyOtpBody'
 *     responses:
 *       200:
 *         description: Xác thực thành công, trả JWT token
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/AuthResponse'
 *       400:
 *         description: OTP sai, hết hạn hoặc quá số lần thử
 */
router.post("/verify-otp", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const parsed = verifyOtpSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        success: false,
        message: "Validation error",
        errors: parsed.error.flatten().fieldErrors,
      });
      return;
    }

    const email = normalizeEmail(parsed.data.email);
    const { otp } = parsed.data;

    const user = await prisma.user.findUnique({ where: { email } });
    if (!user) {
      res.status(400).json({ success: false, message: "Invalid or expired OTP" });
      return;
    }

    if (user.isVerified) {
      res.status(400).json({ success: false, message: "Email already verified" });
      return;
    }

    const emailOtp = await prisma.emailOtp.findFirst({
      where: { userId: user.id, usedAt: null },
      orderBy: { createdAt: "desc" },
    });

    if (!emailOtp || emailOtp.expiresAt <= new Date() || emailOtp.attempts >= OTP_MAX_ATTEMPTS) {
      res.status(400).json({ success: false, message: "Invalid or expired OTP" });
      return;
    }

    const isValidOtp = await bcrypt.compare(otp, emailOtp.otpHash);
    if (!isValidOtp) {
      const nextAttempts = emailOtp.attempts + 1;

      await prisma.emailOtp.update({
        where: { id: emailOtp.id },
        data: {
          attempts: { increment: 1 },
          ...(nextAttempts >= OTP_MAX_ATTEMPTS && { usedAt: new Date() }),
        },
      });

      res.status(400).json({ success: false, message: "Invalid or expired OTP" });
      return;
    }

    const [verifiedUser] = await prisma.$transaction([
      prisma.user.update({
        where: { id: user.id },
        data: { isVerified: true },
        select: userSelect,
      }),
      prisma.emailOtp.updateMany({
        where: { userId: user.id, usedAt: null },
        data: { usedAt: new Date() },
      }),
    ]);

    const token = createJwtToken(verifiedUser);

    const authUser = await buildAuthUserPayload(verifiedUser.id);
    res.json({ success: true, token, user: authUser });
  } catch (err) {
    next(err);
  }
});

/**
 * @openapi
 * /api/auth/resend-otp:
 *   post:
 *     tags: [Auth]
 *     summary: Gửi lại OTP xác thực email
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/ResendOtpBody'
 *     responses:
 *       200:
 *         description: Gửi lại OTP thành công hoặc trả success chung nếu không cần gửi
 *       400:
 *         description: Validation error
 *       429:
 *         description: Gửi OTP quá thường xuyên
 *       410:
 *         description: Pending registration đã hết hạn, cần đăng ký lại
 */
router.post("/resend-otp", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const parsed = resendOtpSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        success: false,
        message: "Validation error",
        errors: parsed.error.flatten().fieldErrors,
      });
      return;
    }

    const email = normalizeEmail(parsed.data.email);
    const deletedPending = await cleanupExpiredPendingRegistrations(email);

    if (deletedPending > 0) {
      res.status(410).json({
        success: false,
        message: "OTP expired. Please register again",
        requiresRegister: true,
        email,
      });
      return;
    }

    const user = await prisma.user.findUnique({
      where: { email },
      select: { id: true, email: true, name: true, isVerified: true },
    });

    if (!user || user.isVerified) {
      res.json({ success: true, message: "OTP resent" });
      return;
    }

    const retryAfter = await getOtpRetryAfter(user.id);
    if (retryAfter > 0) {
      res.status(429).json({
        success: false,
        message: "Please wait before requesting another OTP",
        retryAfter,
        requiresOtp: true,
        email: user.email,
      });
      return;
    }

    await sendRegistrationOtp(user);

    res.json({ success: true, message: "OTP resent" });
  } catch (err) {
    next(err);
  }
});

/**
 * @openapi
 * /api/auth/me:
 *   get:
 *     tags: [Auth]
 *     summary: Lấy thông tin user hiện tại từ token
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Thông tin user
 *       401:
 *         description: Unauthorized
 */
router.get("/me", authenticate, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const authUser = await buildAuthUserPayload(req.user!.userId);
    if (!authUser) {
      res.status(404).json({ success: false, message: "User not found" });
      return;
    }

    res.json({
      success: true,
      user: authUser,
    });
  } catch (err) {
    next(err);
  }
});

/**
 * @openapi
 * /api/auth/logout:
 *   post:
 *     tags: [Auth]
 *     summary: Đăng xuất (client xóa token)
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Đăng xuất thành công
 */
router.post("/logout", authenticate, (_req: Request, res: Response) => {
  res.json({ success: true, message: "Đăng xuất thành công. Vui lòng xóa token phía client." });
});

router.get("/reputation", authenticate, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const userId = req.user!.userId;
    const [user, events] = await Promise.all([
      prisma.user.findUnique({ where: { id: userId }, select: { reputation: true } }),
      prisma.reputationEvent.findMany({
        where: { userId },
        orderBy: { createdAt: "desc" },
        take: 30,
        select: { id: true, delta: true, reason: true, note: true, orderId: true, createdAt: true },
      }),
    ]);

    res.json({
      success: true,
      data: {
        score: user?.reputation ?? INITIAL_REPUTATION,
        minToSell: MIN_REPUTATION_TO_SELL,
        minToBuy: MIN_REPUTATION_TO_BUY,
        newSellerListingLimit: FREE_MONTHLY_PRODUCT_LIMIT,
        rules: REPUTATION_RULES,
        events,
      },
    });
  } catch (err) {
    next(err);
  }
});

const RESET_TOKEN_EXPIRES_IN = "10m";

const createResetToken = (user: { id: string; email: string; password: string }) =>
  jwt.sign(
    { userId: user.id, email: user.email, purpose: "password_reset" },
    `${JWT_SECRET}:${user.password}`,
    { expiresIn: RESET_TOKEN_EXPIRES_IN } as jwt.SignOptions
  );

// Bước 1: kiểm tra email đã đăng ký chưa, nếu có thì gửi mã OTP 6 số về email.
// Email chưa đăng ký sẽ nhận 404 kèm requiresRegister để giao diện hướng người dùng sang trang đăng ký.
router.post("/forgot-password", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const parsed = forgotPasswordSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        success: false,
        message: "Validation error",
        errors: parsed.error.flatten().fieldErrors,
      });
      return;
    }

    const email = normalizeEmail(parsed.data.email);
    const successResponse = {
      success: true,
      message: "Verification code has been sent to your email.",
      expiresInMinutes: OTP_EXPIRES_IN_MINUTES,
      resendCooldownSeconds: OTP_RESEND_COOLDOWN_SECONDS,
    };

    const user = await prisma.user.findUnique({
      where: { email },
      select: { id: true, email: true, name: true, isVerified: true, isBanned: true },
    });

    if (!user || !user.isVerified) {
      res.status(404).json({
        success: false,
        message: "Email này chưa đăng ký tài khoản. Vui lòng đăng ký trước.",
        requiresRegister: true,
        email,
      });
      return;
    }

    if (user.isBanned) {
      res.status(403).json({
        success: false,
        message: "Tài khoản này đang bị khoá. Vui lòng liên hệ admin để được hỗ trợ.",
      });
      return;
    }

    const retryAfter = await getOtpRetryAfter(user.id);
    if (retryAfter > 0) {
      res.status(429).json({
        success: false,
        message: "Please wait before requesting another code",
        retryAfter,
      });
      return;
    }

    const { otp, otpId } = await createEmailOtp(user.id, user.email);

    try {
      await sendOtpEmail({ to: user.email, name: user.name, otp, purpose: "reset" });
    } catch (err) {
      await prisma.emailOtp.delete({ where: { id: otpId } }).catch(() => undefined);
      throw err;
    }

    await prisma.emailOtp.updateMany({
      where: { userId: user.id, usedAt: null, id: { not: otpId } },
      data: { usedAt: new Date() },
    });

    res.json(successResponse);
  } catch (err) {
    next(err);
  }
});

// Bước 2: nhập đúng mã OTP thì nhận resetToken (10 phút) để sang bước đặt mật khẩu mới.
router.post("/verify-reset-otp", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const parsed = verifyOtpSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        success: false,
        message: "Validation error",
        errors: parsed.error.flatten().fieldErrors,
      });
      return;
    }

    const email = normalizeEmail(parsed.data.email);
    const invalid = () => res.status(400).json({ success: false, message: "Invalid or expired code" });

    const user = await prisma.user.findUnique({
      where: { email },
      select: { id: true, email: true, password: true, isVerified: true, isBanned: true },
    });

    if (!user || !user.isVerified || user.isBanned) {
      invalid();
      return;
    }

    const emailOtp = await prisma.emailOtp.findFirst({
      where: { userId: user.id, usedAt: null },
      orderBy: { createdAt: "desc" },
    });

    if (!emailOtp || emailOtp.expiresAt <= new Date() || emailOtp.attempts >= OTP_MAX_ATTEMPTS) {
      invalid();
      return;
    }

    const isValidOtp = await bcrypt.compare(parsed.data.otp, emailOtp.otpHash);
    if (!isValidOtp) {
      const nextAttempts = emailOtp.attempts + 1;
      await prisma.emailOtp.update({
        where: { id: emailOtp.id },
        data: {
          attempts: { increment: 1 },
          ...(nextAttempts >= OTP_MAX_ATTEMPTS && { usedAt: new Date() }),
        },
      });
      invalid();
      return;
    }

    await prisma.emailOtp.updateMany({
      where: { userId: user.id, usedAt: null },
      data: { usedAt: new Date() },
    });

    res.json({ success: true, resetToken: createResetToken(user) });
  } catch (err) {
    next(err);
  }
});

// Bước 3: đặt mật khẩu mới bằng resetToken. Token ký bằng hash mật khẩu cũ nên chỉ dùng được một lần.
router.post("/reset-password", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const parsed = resetPasswordSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        success: false,
        message: "Validation error",
        errors: parsed.error.flatten().fieldErrors,
      });
      return;
    }

    const { password, token } = parsed.data;
    const expired = () =>
      res.status(400).json({ success: false, message: "Reset session has expired. Please start again." });

    const decoded = jwt.decode(token) as { userId?: string } | null;
    if (!decoded?.userId) {
      expired();
      return;
    }

    const user = await prisma.user.findUnique({
      where: { id: decoded.userId },
      select: { id: true, email: true, password: true, isBanned: true },
    });

    if (!user || user.isBanned) {
      expired();
      return;
    }

    try {
      const verified = jwt.verify(token, `${JWT_SECRET}:${user.password}`) as {
        userId: string;
        purpose?: string;
      };
      if (verified.purpose !== "password_reset" || verified.userId !== user.id) {
        expired();
        return;
      }
    } catch {
      expired();
      return;
    }

    await prisma.user.update({
      where: { id: user.id },
      data: { password: await bcrypt.hash(password, 12) },
    });

    res.json({ success: true, message: "Password updated successfully" });
  } catch (err) {
    next(err);
  }
});

export default router;
