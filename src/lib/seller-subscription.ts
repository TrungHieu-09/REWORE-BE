import { Prisma } from ".prisma/client";

export const PREMIUM_MONTHLY_PRICE = Number(process.env.PREMIUM_MONTHLY_PRICE || 75000);

export const PLATFORM_BANK_ACCOUNT = {
  bankCode: process.env.PLATFORM_BANK_CODE || "VCB",
  bankName: process.env.PLATFORM_BANK_NAME || "Vietcombank",
  accountNumber: process.env.PLATFORM_BANK_ACCOUNT_NUMBER || "1036093070",
  accountName: process.env.PLATFORM_BANK_ACCOUNT_NAME || "TO THANH DAT",
  branch: process.env.PLATFORM_BANK_BRANCH || "CN Tân Định",
};

export const getConfiguredBankProvider = (): "SEPAY" | "CASSO" | "WEBHOOK" | null => {
  if (process.env.SEPAY_API_TOKEN) return "SEPAY";
  if (process.env.CASSO_API_KEY) return "CASSO";
  if (process.env.BANK_WEBHOOK_SECRET || process.env.SEPAY_API_KEY) return "WEBHOOK";
  return null;
};

export const isBankVerificationConfigured = () => getConfiguredBankProvider() !== null;

export const addMonths = (value: Date, months: number) => {
  const date = new Date(value);
  const originalDay = date.getDate();
  date.setMonth(date.getMonth() + months);
  if (date.getDate() !== originalDay) {
    date.setDate(0);
  }
  return date;
};

export const generateSubscriptionTransferCode = (
  sellerProfileId: string,
  durationMonths: number
) => {
  const shopSuffix = sellerProfileId.slice(-4).toUpperCase();
  const timeSuffix = Date.now().toString(36).slice(-4).toUpperCase();
  return `RWPREM${shopSuffix}${durationMonths}M${timeSuffix}`;
};

export const formatSubscriptionPackageLabel = (durationMonths: number) =>
  `Premium ${durationMonths} thang`;

export const extractSubscriptionTransferCode = (value: string) =>
  value.trim().split(/\s+-\s+/)[0]?.trim() || value.trim();

export const buildSubscriptionTransferContent = (
  paymentReference: string,
  durationMonths?: number
) => {
  if (durationMonths && durationMonths > 0) {
    return formatSubscriptionPackageLabel(durationMonths);
  }
  const trimmed = paymentReference.trim();
  const parts = trimmed.split(/\s+-\s+/);
  return parts.length > 1 ? parts.slice(1).join(" - ").trim() : trimmed;
};

export const buildPremiumQrUrl = (amount: number, transferContent: string) =>
  `https://img.vietqr.io/image/${encodeURIComponent(PLATFORM_BANK_ACCOUNT.bankCode)}-${encodeURIComponent(
    PLATFORM_BANK_ACCOUNT.accountNumber
  )}-compact2.png?amount=${Math.round(amount)}&addInfo=${encodeURIComponent(
    transferContent
  )}&accountName=${encodeURIComponent(PLATFORM_BANK_ACCOUNT.accountName)}`;

export const buildPremiumPaymentInstruction = (
  amount: number,
  transferCodeOrContent: string,
  durationMonths?: number
) => {
  const packageLabel =
    durationMonths && durationMonths > 0 ? formatSubscriptionPackageLabel(durationMonths) : undefined;
  const transferContent = buildSubscriptionTransferContent(transferCodeOrContent, durationMonths);
  return {
    ...PLATFORM_BANK_ACCOUNT,
    amount,
    transferCode: packageLabel ?? transferContent,
    packageLabel: packageLabel ?? transferContent,
    transferContent,
    qrUrl: buildPremiumQrUrl(amount, transferContent),
  };
};

export interface VerifiedBankMatch {
  matched: boolean;
  provider: "SEPAY" | "CASSO" | null;
  bankTxId?: string;
  referenceNumber?: string;
  amountIn?: number;
  content?: string;
  reason?: string;
  requiresSetup?: boolean;
}

export const normalizeTransferText = (value: string) =>
  value.toUpperCase().replace(/[^A-Z0-9]/g, "");

export async function verifyBankTransferViaGateway(params: {
  transferContent: string;
  expectedAmount: number;
}): Promise<VerifiedBankMatch> {
  const expectedCode = normalizeTransferText(
    extractSubscriptionTransferCode(params.transferContent)
  );
  if (expectedCode.length < 6) {
    return { matched: false, provider: null, reason: "Mã nội dung chuyển khoản không hợp lệ." };
  }

  const sepayToken = process.env.SEPAY_API_TOKEN?.trim();
  if (sepayToken) {
    try {
      const url = `https://my.sepay.vn/userapi/transactions/list?account_number=${encodeURIComponent(
        PLATFORM_BANK_ACCOUNT.accountNumber
      )}&limit=30`;
      const response = await fetch(url, {
        headers: {
          Authorization: `Bearer ${sepayToken}`,
          "Content-Type": "application/json",
        },
        signal: AbortSignal.timeout(8000),
      });

      if (!response.ok) {
        return {
          matched: false,
          provider: "SEPAY",
          reason: `Không kết nối được SePay API (HTTP ${response.status}).`,
        };
      }

      const payload = (await response.json()) as {
        transactions?: Array<{
          id?: string | number;
          amount_in?: string | number;
          transaction_content?: string;
          reference_number?: string;
          account_number?: string;
        }>;
      };

      const rows = payload.transactions || [];
      const found = rows.find((tx) => {
        const amountIn = Number(tx.amount_in || 0);
        const content = normalizeTransferText(String(tx.transaction_content || ""));
        const acc = String(tx.account_number || "").trim();
        const accountMatches = !acc || acc === PLATFORM_BANK_ACCOUNT.accountNumber;
        return accountMatches && amountIn >= params.expectedAmount && content.includes(expectedCode);
      });

      if (!found) {
        return {
          matched: false,
          provider: "SEPAY",
          reason: `Chưa thấy giao dịch ${params.expectedAmount.toLocaleString("vi-VN")} đ với nội dung ${params.transferContent} trên ${PLATFORM_BANK_ACCOUNT.bankName} ${PLATFORM_BANK_ACCOUNT.accountNumber}.`,
        };
      }

      return {
        matched: true,
        provider: "SEPAY",
        bankTxId: `SEPAY:${String(found.id ?? found.reference_number ?? expectedCode)}`,
        referenceNumber: String(found.reference_number || found.id || ""),
        amountIn: Number(found.amount_in || 0),
        content: String(found.transaction_content || ""),
      };
    } catch {
      return {
        matched: false,
        provider: "SEPAY",
        reason: "Không thể kết nối tới SePay để kiểm tra giao dịch lúc này.",
      };
    }
  }

  const cassoKey = process.env.CASSO_API_KEY?.trim();
  if (cassoKey) {
    try {
      const response = await fetch("https://oauth.casso.vn/v2/transactions?pageSize=30&sort=DESC", {
        headers: {
          Authorization: `Apikey ${cassoKey}`,
          "Content-Type": "application/json",
        },
        signal: AbortSignal.timeout(8000),
      });

      if (!response.ok) {
        return {
          matched: false,
          provider: "CASSO",
          reason: `Không kết nối được Casso API (HTTP ${response.status}).`,
        };
      }

      const payload = (await response.json()) as {
        data?: {
          records?: Array<{
            id?: string | number;
            tid?: string;
            description?: string;
            amount?: number;
            bankSubAccId?: string;
          }>;
        };
      };

      const records = payload.data?.records || [];
      const found = records.find((rec) => {
        const amount = Number(rec.amount || 0);
        const content = normalizeTransferText(String(rec.description || ""));
        return amount >= params.expectedAmount && content.includes(expectedCode);
      });

      if (!found) {
        return {
          matched: false,
          provider: "CASSO",
          reason: `Chưa thấy giao dịch ${params.expectedAmount.toLocaleString("vi-VN")} đ với nội dung ${params.transferContent} trên ${PLATFORM_BANK_ACCOUNT.bankName} ${PLATFORM_BANK_ACCOUNT.accountNumber}.`,
        };
      }

      return {
        matched: true,
        provider: "CASSO",
        bankTxId: `CASSO:${String(found.tid ?? found.id ?? expectedCode)}`,
        referenceNumber: String(found.tid || found.id || ""),
        amountIn: Number(found.amount || 0),
        content: String(found.description || ""),
      };
    } catch {
      return {
        matched: false,
        provider: "CASSO",
        reason: "Không thể kết nối tới Casso để kiểm tra giao dịch lúc này.",
      };
    }
  }

  return {
    matched: false,
    provider: null,
    requiresSetup: true,
    reason: `Chưa cấu hình API đối soát ngân hàng (SEPAY_API_TOKEN hoặc CASSO_API_KEY trong BE .env), nên hệ thống chưa thể tự xác nhận chuyển khoản tới ${PLATFORM_BANK_ACCOUNT.bankName} ${PLATFORM_BANK_ACCOUNT.accountNumber}. Gói Premium chưa được kích hoạt.`,
  };
}

export async function activateSubscriptionRequest(
  tx: Prisma.TransactionClient,
  params: {
    requestId: string;
    sellerProfileId: string;
    currentPlan?: string | null;
    currentExpiresAt: Date | null;
    durationMonths: number;
    reviewedBy?: string | null;
    customExpiresAt?: Date;
    note?: string;
    paymentReference?: string;
  }
) {
  const now = new Date();
  const hasActiveTimedExpiry = Boolean(
    (params.currentPlan ?? "PREMIUM") === "PREMIUM" &&
      params.currentExpiresAt &&
      params.currentExpiresAt > now
  );
  const previousExpiresAt = hasActiveTimedExpiry ? params.currentExpiresAt : null;
  const baseDate = previousExpiresAt ?? now;
  const subscriptionExpiresAt =
    params.customExpiresAt ?? addMonths(baseDate, params.durationMonths);

  await tx.sellerProfile.update({
    where: { id: params.sellerProfileId },
    data: {
      subscriptionPlan: "PREMIUM",
      subscriptionExpiresAt,
    },
  });

  await tx.sellerSubscriptionRequest.update({
    where: { id: params.requestId },
    data: {
      status: "APPROVED",
      reviewedBy: params.reviewedBy ?? null,
      reviewedAt: now,
      ...(params.note !== undefined ? { note: params.note } : {}),
      ...(params.paymentReference !== undefined
        ? { paymentReference: params.paymentReference }
        : {}),
    },
  });

  return {
    subscriptionExpiresAt,
    wasStacked: hasActiveTimedExpiry,
    previousExpiresAt,
  };
}

export async function resolvePrimaryAdminId(tx: Prisma.TransactionClient) {
  const preferred = await tx.user.findFirst({
    where: { role: "ADMIN", isBanned: false, email: "admin@rewore.vn" },
    select: { id: true },
  });
  if (preferred) return preferred.id;

  const fallback = await tx.user.findFirst({
    where: { role: "ADMIN", isBanned: false },
    orderBy: { createdAt: "asc" },
    select: { id: true },
  });
  return fallback?.id ?? null;
}

export async function appendAdminSellerMessage(
  tx: Prisma.TransactionClient,
  params: {
    sellerUserId: string;
    senderId: string;
    senderRole: "SELLER" | "ADMIN";
    body: string;
  }
) {
  let conversation = await tx.conversation.findFirst({
    where: {
      sellerId: params.sellerUserId,
      productId: null,
      buyer: { role: "ADMIN" },
    },
    orderBy: { lastMessageAt: "desc" },
  });

  const now = new Date();
  if (!conversation) {
    const adminId =
      params.senderRole === "ADMIN" ? params.senderId : await resolvePrimaryAdminId(tx);
    if (!adminId || adminId === params.sellerUserId) return null;

    conversation = await tx.conversation.create({
      data: {
        buyerId: adminId,
        sellerId: params.sellerUserId,
        productId: null,
        lastMessageAt: now,
        buyerReadAt: params.senderRole === "ADMIN" ? now : new Date(0),
        sellerReadAt: params.senderRole === "SELLER" ? now : new Date(0),
      },
    });
  } else {
    await tx.conversation.update({
      where: { id: conversation.id },
      data: {
        lastMessageAt: now,
        ...(params.senderRole === "ADMIN" ? { buyerReadAt: now } : { sellerReadAt: now }),
      },
    });
  }

  const message = await tx.message.create({
    data: {
      conversationId: conversation.id,
      senderId: params.senderId,
      body: params.body,
    },
    select: { id: true, conversationId: true, createdAt: true },
  });

  return { conversationId: conversation.id, messageId: message.id };
}
