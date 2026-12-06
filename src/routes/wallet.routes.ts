import { Router, Request, Response, NextFunction } from "express";
import { authenticate } from "../middleware/auth.middleware";
import { PLATFORM_FEE_PERCENT } from "../lib/platform-fee";
import { z } from "zod";
import { prisma } from "../lib/prisma";
import { appendAdminSellerMessage } from "../lib/seller-subscription";
import {
  buildWalletTopupQrUrl,
  createWithdrawal,
  DEPOSIT_PERCENT,
  findAdminUserConversationId,
  getWalletSummary,
  MIN_TOPUP,
  MIN_WITHDRAW,
  notifyActiveAdmins,
  PLATFORM_WALLET_BANK,
  topupMemo,
} from "../lib/wallet";

const router = Router();
router.use(authenticate);

// Số dư ví + lịch sử + thông tin nạp tiền VietQR (nội dung RWTOP-xxxxxxxx).
router.get("/", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const userId = req.user!.userId;
    const [summary, profile, withdrawals, topupRequests, adminConversationId] = await Promise.all([
      getWalletSummary(userId),
      prisma.sellerProfile.findUnique({
        where: { userId },
        select: { bankName: true, bankAccountNumber: true, bankAccountName: true },
      }),
      prisma.walletWithdrawal.findMany({ where: { userId }, orderBy: { createdAt: "desc" }, take: 20 }),
      prisma.walletTopupRequest.findMany({ where: { userId }, orderBy: { createdAt: "desc" }, take: 20 }),
      findAdminUserConversationId(userId),
    ]);

    const lastBank = withdrawals[0];
    const bank = PLATFORM_WALLET_BANK;
    const amountParam = Number(req.query.amount);
    const amount = Number.isFinite(amountParam) && amountParam >= MIN_TOPUP ? Math.round(amountParam) : 0;
    const memo = topupMemo(userId);
    res.json({
      success: true,
      data: {
        balance: summary.balance,
        locked: summary.locked,
        heldInAuctions: summary.heldInAuctions,
        available: summary.available,
        depositPercent: DEPOSIT_PERCENT,
        feePercent: PLATFORM_FEE_PERCENT,
        minTopup: MIN_TOPUP,
        minWithdraw: MIN_WITHDRAW,
        adminConversationId,
        withdrawBank: {
          configured: Boolean(
            (profile?.bankName?.trim() &&
              profile.bankName.trim() !== "Not provided" &&
              profile.bankAccountNumber?.trim() &&
              profile.bankAccountName?.trim()) ||
              lastBank
          ),
          bankName:
            (profile?.bankName?.trim() && profile.bankName.trim() !== "Not provided"
              ? profile.bankName.trim()
              : "") ||
            lastBank?.bankName ||
            "",
          accountNumber: profile?.bankAccountNumber?.trim() || lastBank?.accountNumber || "",
          accountName: profile?.bankAccountName?.trim() || lastBank?.accountName || "",
        },
        withdrawals,
        topupRequests,
        transactions: summary.transactions,
        topup: {
          configured: Boolean(bank.bankName && bank.accountNumber && bank.accountName),
          ...bank,
          transferContent: memo,
          amount,
          qrUrl: amount > 0 && bank.accountNumber ? buildWalletTopupQrUrl(amount, memo) : "",
          autoDetect: Boolean(process.env.SEPAY_API_KEY?.trim()),
        },
      },
    });
  } catch (err) {
    next(err);
  }
});

// User báo đã chuyển khoản nạp ví theo mã VietQR -> tạo yêu cầu & gửi tin nhắn cho Admin duyệt thủ công.
router.post("/topup-requests", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const parsed = z
      .object({
        amount: z.coerce
          .number()
          .int("Số tiền phải là số nguyên")
          .min(MIN_TOPUP, `Nạp tối thiểu ${MIN_TOPUP.toLocaleString("vi-VN")}₫`)
          .max(50_000_000, "Mỗi lần nạp tối đa 50.000.000₫"),
        note: z.string().trim().max(300).optional(),
      })
      .safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, message: parsed.error.issues[0]?.message ?? "Số tiền nạp không hợp lệ" });
      return;
    }

    const userId = req.user!.userId;
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, name: true, email: true, role: true },
    });
    if (!user) {
      res.status(404).json({ success: false, message: "Không tìm thấy tài khoản" });
      return;
    }

    const transferCode = topupMemo(userId);
    const amount = parsed.data.amount;
    const customNote = parsed.data.note?.trim();

    const { request, conversationId } = await prisma.$transaction(async (tx) => {
      const created = await tx.walletTopupRequest.create({
        data: {
          userId,
          amount,
          transferCode,
          status: "PENDING",
          note: customNote || "Người dùng báo đã chuyển khoản nạp ví, chờ Admin kiểm tra.",
        },
      });

      const chatBody = [
        `[TOPUP_REQ:${created.id}]`,
        `[Yêu cầu nạp tiền vào ví]`,
        `Tài khoản: ${user.name} (${user.email})`,
        `Số tiền: ${amount.toLocaleString("vi-VN")} ₫`,
        `Nội dung CK: ${transferCode}`,
        ...(customNote ? [`Ghi chú: ${customNote}`] : []),
        `Tôi đã chuyển khoản, nhờ Admin kiểm tra và cộng tiền vào ví giúp mình.`,
      ].join("\n");

      const chat = await appendAdminSellerMessage(tx, {
        sellerUserId: userId,
        senderId: userId,
        senderRole: "SELLER",
        body: chatBody,
      });

      return { request: created, conversationId: chat?.conversationId ?? null };
    });

    void notifyActiveAdmins({
      type: "WALLET_TOPUP_REQUEST",
      title: "Yêu cầu nạp ví mới",
      body: `${user.name} báo đã chuyển ${amount.toLocaleString("vi-VN")} ₫ (${transferCode}).`,
      link: conversationId ? `/admin/messages?c=${encodeURIComponent(conversationId)}` : "/admin/payments",
    });

    res.status(201).json({
      success: true,
      message: "Đã gửi xác nhận chuyển khoản cho Admin. Ví sẽ được cộng ngay sau khi Admin duyệt.",
      data: request,
      conversationId,
    });
  } catch (err) {
    next(err);
  }
});

// Gửi yêu cầu rút tiền về tài khoản ngân hàng (bắt buộc đủ ngân hàng, số tài khoản, tên chủ TK và số tiền hợp lệ).
router.post("/withdrawals", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const rawBody = req.body && typeof req.body === "object" ? (req.body as Record<string, unknown>) : {};
    const parsed = z
      .object({
        amount: z.coerce
          .number()
          .int("Số tiền phải là số nguyên")
          .min(MIN_WITHDRAW, `Rút tối thiểu ${MIN_WITHDRAW.toLocaleString("vi-VN")}₫`),
        bankName: z.string().trim().max(60).optional(),
        accountNumber: z.string().trim().max(30).optional(),
        accountName: z.string().trim().max(80).optional(),
      })
      .safeParse(rawBody);
    if (!parsed.success) {
      res.status(400).json({ success: false, message: parsed.error.issues[0]?.message ?? "Số tiền không hợp lệ" });
      return;
    }

    const userId = req.user!.userId;
    const [user, profile, lastWithdrawal] = await Promise.all([
      prisma.user.findUnique({ where: { id: userId }, select: { id: true, name: true, email: true } }),
      prisma.sellerProfile.findUnique({
        where: { userId },
        select: { bankName: true, bankAccountNumber: true, bankAccountName: true },
      }),
      prisma.walletWithdrawal.findFirst({ where: { userId }, orderBy: { createdAt: "desc" } }),
    ]);

    const hasAnyBankInput =
      parsed.data.bankName !== undefined ||
      parsed.data.accountNumber !== undefined ||
      parsed.data.accountName !== undefined;

    const rawBankName = hasAnyBankInput
      ? parsed.data.bankName ?? ""
      : (profile?.bankName?.trim() && profile.bankName.trim() !== "Not provided"
          ? profile.bankName.trim()
          : "") ||
        lastWithdrawal?.bankName ||
        "";
    const rawAccountNumber = hasAnyBankInput
      ? parsed.data.accountNumber ?? ""
      : profile?.bankAccountNumber?.trim() || lastWithdrawal?.accountNumber || "";
    const rawAccountName = hasAnyBankInput
      ? parsed.data.accountName ?? ""
      : profile?.bankAccountName?.trim() || lastWithdrawal?.accountName || "";

    const bankName = rawBankName.trim();
    const accountNumber = rawAccountNumber.replace(/\s+/g, "").trim();
    const accountName = rawAccountName.trim().toUpperCase();

    if (!bankName || bankName.length < 2) {
      res.status(400).json({ success: false, code: "BANK_INFO_REQUIRED", message: "Vui lòng chọn ngân hàng nhận tiền." });
      return;
    }
    if (!/^[0-9]{6,25}$/.test(accountNumber)) {
      res.status(400).json({ success: false, code: "BANK_INFO_REQUIRED", message: "Số tài khoản ngân hàng không hợp lệ (cần 6–25 chữ số)." });
      return;
    }
    if (!accountName || accountName.length < 2) {
      res.status(400).json({ success: false, code: "BANK_INFO_REQUIRED", message: "Vui lòng nhập đầy đủ tên chủ tài khoản." });
      return;
    }

    const summary = await getWalletSummary(userId, 0);
    if (parsed.data.amount > summary.available) {
      res.status(402).json({
        success: false,
        code: summary.locked > 0 ? "WALLET_LOCKED" : "WALLET_INSUFFICIENT",
        message:
          summary.locked > 0
            ? `Bạn đang bị giữ cọc đấu giá ${summary.locked.toLocaleString("vi-VN")}₫ nên chỉ rút được tối đa ${summary.available.toLocaleString("vi-VN")}₫.`
            : "Số dư ví không đủ để rút.",
      });
      return;
    }

    const withdrawal = await createWithdrawal(userId, parsed.data.amount, { bankName, accountNumber, accountName });
    if (!withdrawal) {
      res.status(402).json({ success: false, code: "WALLET_INSUFFICIENT", message: "Số dư ví không đủ để rút." });
      return;
    }

    const chatBody = [
      `[WITHDRAW_REQ:${withdrawal.id}]`,
      `[Yêu cầu rút tiền từ ví]`,
      `Tài khoản: ${user?.name ?? "Người dùng"} (${user?.email ?? ""})`,
      `Số tiền rút: ${withdrawal.amount.toLocaleString("vi-VN")} ₫`,
      `Ngân hàng: ${bankName}`,
      `Số tài khoản: ${accountNumber}`,
      `Chủ tài khoản: ${accountName}`,
      `Vui lòng Admin kiểm tra và chuyển khoản lại giúp mình.`,
    ].join("\n");

    const chatInfo = await prisma.$transaction((tx) =>
      appendAdminSellerMessage(tx, {
        sellerUserId: userId,
        senderId: userId,
        senderRole: "SELLER",
        body: chatBody,
      })
    );

    void notifyActiveAdmins({
      type: "WALLET_WITHDRAWAL_REQUEST",
      title: "Yêu cầu rút tiền mới",
      body: `${user?.name ?? "Người dùng"} yêu cầu rút ${withdrawal.amount.toLocaleString("vi-VN")} ₫ về ${bankName} ${accountNumber}.`,
      link: chatInfo?.conversationId
        ? `/admin/messages?c=${encodeURIComponent(chatInfo.conversationId)}`
        : "/admin/payments",
    });

    res.status(201).json({
      success: true,
      message: "Đã gửi yêu cầu rút tiền. Admin sẽ kiểm tra và chuyển khoản lại cho bạn.",
      data: withdrawal,
      conversationId: chatInfo?.conversationId ?? null,
    });
  } catch (err) {
    next(err);
  }
});

// Kiểm tra lại số dư sau khi Admin xác nhận nạp ví.
router.get("/balance", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const summary = await getWalletSummary(req.user!.userId, 1);
    res.json({
      success: true,
      data: {
        balance: summary.balance,
        locked: summary.locked,
        heldInAuctions: summary.heldInAuctions,
        available: summary.available,
      },
    });
  } catch (err) {
    next(err);
  }
});

export default router;
