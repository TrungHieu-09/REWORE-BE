import { Router, Request, Response, NextFunction } from "express";
import { authenticate } from "../middleware/auth.middleware";
import { PLATFORM_FEE_PERCENT } from "../lib/platform-fee";
import { z } from "zod";
import { prisma } from "../lib/prisma";
import { bankCodeFromName } from "../lib/banks";
import { notify } from "../lib/notifications";
import { createWithdrawal, DEPOSIT_PERCENT, getWalletSummary, MIN_TOPUP, MIN_WITHDRAW, topupMemo } from "../lib/wallet";

const router = Router();
router.use(authenticate);

// Dữ liệu seed cũ ghi "Not provided" vào tên ngân hàng: coi như chưa khai báo.
const profileBankName = (name?: string | null) => {
  const value = name?.trim() ?? "";
  return value && value !== "Not provided" ? value : "";
};

const notifyAdmins = async (input: { type: string; title: string; body: string; link?: string }) => {
  const admins = await prisma.user.findMany({ where: { role: "ADMIN", isBanned: false }, select: { id: true } });
  await Promise.all(admins.map((admin) => notify({ userId: admin.id, ...input })));
};

const platformBank = () => ({
  bankCode: process.env.PLATFORM_BANK_CODE?.trim() || "",
  bankName: process.env.PLATFORM_BANK_NAME?.trim() || "",
  accountNumber: process.env.PLATFORM_BANK_ACCOUNT_NUMBER?.trim() || "",
  accountName: process.env.PLATFORM_BANK_ACCOUNT_NAME?.trim() || "",
});

// Số dư ví + lịch sử + thông tin nạp tiền (chuyển khoản vào tài khoản sàn, nội dung RWTOP-xxxxxxxx).
router.get("/", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const summary = await getWalletSummary(req.user!.userId);
    const profile = await prisma.sellerProfile.findUnique({
      where: { userId: req.user!.userId },
      select: { bankName: true, bankAccountNumber: true, bankAccountName: true },
    });
    const withdrawals = await prisma.walletWithdrawal.findMany({ where: { userId: req.user!.userId }, orderBy: { createdAt: "desc" }, take: 20 });
    // Người dùng thường chưa có hồ sơ shop: dùng tài khoản ngân hàng của lần rút gần nhất.
    const lastBank = withdrawals[0];
    const bank = platformBank();
    const amountParam = Number(req.query.amount);
    const amount = Number.isFinite(amountParam) && amountParam >= MIN_TOPUP ? Math.round(amountParam) : 0;
    const memo = topupMemo(req.user!.userId);
    res.json({
      success: true,
      data: {
        balance: summary.balance,
        locked: summary.locked,
        available: summary.available,
        depositPercent: DEPOSIT_PERCENT,
        feePercent: PLATFORM_FEE_PERCENT,
        minTopup: MIN_TOPUP,
        minWithdraw: MIN_WITHDRAW,
        withdrawBank: {
          configured: Boolean((profileBankName(profile?.bankName) && profile?.bankAccountNumber?.trim() && profile?.bankAccountName?.trim()) || lastBank),
          bankName: profileBankName(profile?.bankName) || lastBank?.bankName || "",
          accountNumber: profile?.bankAccountNumber?.trim() || lastBank?.accountNumber || "",
          accountName: profile?.bankAccountName?.trim() || lastBank?.accountName || "",
        },
        withdrawals,
        transactions: summary.transactions,
        topup: {
          configured: Boolean(bank.bankName && bank.accountNumber && bank.accountName),
          ...bank,
          transferContent: memo,
          amount,
          // QR của SePay: quét bằng app ngân hàng, số tiền và nội dung đã điền sẵn.
          // Tham số bank phải là mã/tên ngắn (vd "MB", "VCB"); tên đầy đủ như "MB Bank" sẽ trả về lỗi thay vì ảnh QR.
          qrUrl: amount > 0 && bank.accountNumber
            ? `https://qr.sepay.vn/img?${new URLSearchParams({ acc: bank.accountNumber, bank: bank.bankCode || bankCodeFromName(bank.bankName) || bank.bankName, amount: String(amount), des: memo })}`
            : "",
          autoDetect: Boolean(process.env.SEPAY_API_KEY?.trim()),
        },
      },
    });
  } catch (err) {
    next(err);
  }
});

// Gửi yêu cầu rút tiền về tài khoản ngân hàng trong hồ sơ shop; admin chuyển khoản rồi xác nhận.
router.post("/withdrawals", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const parsed = z
      .object({
        amount: z.coerce.number().int().min(MIN_WITHDRAW, `Rút tối thiểu ${MIN_WITHDRAW.toLocaleString("vi-VN")}₫`),
        bankName: z.string().trim().max(60).optional(),
        accountNumber: z.string().trim().max(30).optional(),
        accountName: z.string().trim().max(80).optional(),
      })
      .safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, message: parsed.error.issues[0]?.message ?? "Số tiền không hợp lệ" });
      return;
    }
    const profile = await prisma.sellerProfile.findUnique({
      where: { userId: req.user!.userId },
      select: { bankName: true, bankAccountNumber: true, bankAccountName: true },
    });
    const lastWithdrawal = await prisma.walletWithdrawal.findFirst({ where: { userId: req.user!.userId }, orderBy: { createdAt: "desc" } });
    const bankName = (parsed.data.bankName || profileBankName(profile?.bankName) || lastWithdrawal?.bankName || "").trim();
    const accountNumber = (parsed.data.accountNumber || profile?.bankAccountNumber?.trim() || lastWithdrawal?.accountNumber || "").replace(/\s+/g, "");
    const accountName = (parsed.data.accountName || profile?.bankAccountName?.trim() || lastWithdrawal?.accountName || "").trim().toUpperCase();
    if (!bankName || !accountNumber || !accountName) {
      res.status(400).json({ success: false, code: "BANK_INFO_REQUIRED", message: "Hãy cập nhật tài khoản ngân hàng nhận tiền trước khi rút." });
      return;
    }
    if (!/^[0-9]{6,25}$/.test(accountNumber)) {
      res.status(400).json({ success: false, code: "BANK_INFO_REQUIRED", message: "Số tài khoản ngân hàng không hợp lệ (cần 6–25 chữ số)." });
      return;
    }
    const summary = await getWalletSummary(req.user!.userId, 0);
    if (parsed.data.amount > summary.available) {
      res.status(402).json({
        success: false,
        code: summary.locked > 0 ? "WALLET_LOCKED" : "WALLET_INSUFFICIENT",
        message: summary.locked > 0
          ? `Bạn đang bị giữ cọc đấu giá ${summary.locked.toLocaleString("vi-VN")}₫ nên chỉ rút được tối đa ${summary.available.toLocaleString("vi-VN")}₫.`
          : "Số dư ví không đủ để rút.",
      });
      return;
    }
    const withdrawal = await createWithdrawal(req.user!.userId, parsed.data.amount, { bankName, accountNumber, accountName });
    if (!withdrawal) {
      res.status(402).json({ success: false, code: "WALLET_INSUFFICIENT", message: "Số dư ví không đủ để rút." });
      return;
    }
    void notifyAdmins({
      type: "WALLET_WITHDRAWAL_REQUEST",
      title: "Yêu cầu rút tiền mới",
      body: `Có yêu cầu rút ${withdrawal.amount.toLocaleString("vi-VN")} ₫ về ${bankName}.`,
      link: "/admin/payments",
    });
    res.status(201).json({ success: true, message: "Đã gửi yêu cầu rút tiền. Admin sẽ chuyển khoản cho bạn.", data: withdrawal });
  } catch (err) {
    next(err);
  }
});

// Kiểm tra lại số dư sau khi chuyển khoản (số dư tự cập nhật khi SePay báo tiền về).
router.get("/balance", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const summary = await getWalletSummary(req.user!.userId, 1);
    res.json({ success: true, data: { balance: summary.balance, locked: summary.locked, available: summary.available } });
  } catch (err) {
    next(err);
  }
});

export default router;
