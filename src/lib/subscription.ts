import { Prisma } from "@prisma/client";
import { prisma } from "./prisma";

// Gói Premium của người bán: cần có gói còn hạn mới được mở phiên đấu giá.
export const PREMIUM_MONTHLY_PRICE = Number(process.env.PREMIUM_MONTHLY_PRICE) > 0 ? Number(process.env.PREMIUM_MONTHLY_PRICE) : 75000;
export const PREMIUM_DURATIONS = [1, 3, 6, 12] as const;
export const SUBSCRIPTION_MEMO_PREFIX = "RWPRO-";

export const durationPricing = () =>
  PREMIUM_DURATIONS.map((months) => ({ months, amount: PREMIUM_MONTHLY_PRICE * months, label: `${months} tháng` }));

type PlanFields = { subscriptionPlan: "FREE" | "PREMIUM"; subscriptionExpiresAt: Date | null };

// Gói đang có hiệu lực: PREMIUM và chưa hết hạn (không có ngày hết hạn thì coi là không giới hạn).
export const getEffectivePlan = (profile?: PlanFields | null) => {
  const rawPlan = profile?.subscriptionPlan ?? "FREE";
  const expiresAt = profile?.subscriptionExpiresAt ?? null;
  const isExpired = rawPlan === "PREMIUM" && expiresAt !== null && expiresAt.getTime() <= Date.now();
  const effectivePlan: "FREE" | "PREMIUM" = rawPlan === "PREMIUM" && !isExpired ? "PREMIUM" : "FREE";
  return { rawPlan, effectivePlan, isExpired, expiresAt };
};

export const PREMIUM_REQUIRED_MESSAGE = "Cần gói Premium còn hạn để mở phiên đấu giá. Vào Cài đặt shop để nâng cấp.";

export const hasPremiumForAuction = async (userId: string) => {
  const profile = await prisma.sellerProfile.findUnique({
    where: { userId },
    select: { subscriptionPlan: true, subscriptionExpiresAt: true },
  });
  return getEffectivePlan(profile).effectivePlan === "PREMIUM";
};

// Hạn mức theo tháng: gói FREE đăng tối đa N món, gói PREMIUM mở tối đa M phiên đấu giá.
export const FREE_MONTHLY_PRODUCT_LIMIT = Number(process.env.FREE_MONTHLY_PRODUCT_LIMIT) > 0 ? Number(process.env.FREE_MONTHLY_PRODUCT_LIMIT) : 25;
export const PREMIUM_MONTHLY_AUCTION_LIMIT = Number(process.env.PREMIUM_MONTHLY_AUCTION_LIMIT) > 0 ? Number(process.env.PREMIUM_MONTHLY_AUCTION_LIMIT) : 4;

const monthStart = () => {
  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth(), 1);
};

export const countMonthlyProducts = (sellerId: string) =>
  prisma.product.count({ where: { sellerId, createdAt: { gte: monthStart() }, status: { not: "REJECTED" } } });

export const countMonthlyAuctions = (sellerId: string) =>
  prisma.auction.count({ where: { sellerId, createdAt: { gte: monthStart() } } });

export const getMonthlyQuota = async (sellerId: string) => {
  const [products, auctions] = await Promise.all([countMonthlyProducts(sellerId), countMonthlyAuctions(sellerId)]);
  return {
    monthlyFreeProductLimit: FREE_MONTHLY_PRODUCT_LIMIT,
    monthlyUsedCount: products,
    monthlyRemaining: Math.max(0, FREE_MONTHLY_PRODUCT_LIMIT - products),
    monthlyAuctionLimit: PREMIUM_MONTHLY_AUCTION_LIMIT,
    monthlyAuctionsUsed: auctions,
    monthlyAuctionRemaining: Math.max(0, PREMIUM_MONTHLY_AUCTION_LIMIT - auctions),
  };
};

export const subscriptionMemo = (requestId: string) => `${SUBSCRIPTION_MEMO_PREFIX}${requestId.slice(-8).toUpperCase()}`;

const addMonths = (from: Date, months: number) => {
  const next = new Date(from);
  next.setMonth(next.getMonth() + months);
  return next;
};

// Kích hoạt (hoặc gia hạn) Premium cho một yêu cầu đang chờ. Gia hạn thì cộng thêm vào ngày hết hạn hiện tại.
export const activateSubscription = async (
  tx: Prisma.TransactionClient,
  requestId: string,
  options: { note: string; reviewedBy?: string }
) => {
  const request = await tx.sellerSubscriptionRequest.findUnique({ where: { id: requestId }, include: { sellerProfile: true } });
  if (!request || request.status !== "PENDING") return null;

  const current = getEffectivePlan(request.sellerProfile);
  const base = current.effectivePlan === "PREMIUM" && current.expiresAt ? current.expiresAt : new Date();
  const expiresAt = addMonths(base, request.durationMonths);

  await tx.sellerSubscriptionRequest.update({
    where: { id: request.id },
    data: { status: "APPROVED", note: options.note, reviewedAt: new Date(), reviewedBy: options.reviewedBy ?? null },
  });
  const profile = await tx.sellerProfile.update({
    where: { id: request.sellerProfileId },
    data: { subscriptionPlan: "PREMIUM", subscriptionExpiresAt: expiresAt },
  });
  return { request, profile, expiresAt };
};
