type SellerSubscriptionProfile = {
  subscriptionPlan: string;
  subscriptionExpiresAt: Date | null;
} | null;

export const PREMIUM_SELLER_PLAN = "PREMIUM";
export const FREE_MONTHLY_PRODUCT_LIMIT = Number(
  process.env.FREE_MONTHLY_PRODUCT_LIMIT || 25
);
export const PREMIUM_MONTHLY_AUCTION_LIMIT = Number(
  process.env.PREMIUM_MONTHLY_AUCTION_LIMIT || 4
);

export const startOfCurrentMonth = (now = new Date()) => {
  const date = new Date(now);
  date.setDate(1);
  date.setHours(0, 0, 0, 0);
  return date;
};

export const isPremiumSellerSubscriptionActive = (
  sellerProfile: SellerSubscriptionProfile,
  now = new Date()
) =>
  sellerProfile?.subscriptionPlan === PREMIUM_SELLER_PLAN &&
  (!sellerProfile.subscriptionExpiresAt || sellerProfile.subscriptionExpiresAt > now);

export const getAuctionEligibility = (sellerProfile: SellerSubscriptionProfile, role?: string) => {
  const adminBypass = role === "ADMIN";
  const subscriptionActive = isPremiumSellerSubscriptionActive(sellerProfile);
  const eligible = adminBypass || subscriptionActive;

  return {
    eligible,
    requiredPlan: PREMIUM_SELLER_PLAN,
    currentPlan: adminBypass ? PREMIUM_SELLER_PLAN : sellerProfile?.subscriptionPlan || "FREE",
    subscriptionActive: adminBypass ? true : subscriptionActive,
    subscriptionExpiresAt: adminBypass ? null : sellerProfile?.subscriptionExpiresAt || null,
    monthlyAuctionLimit: eligible ? PREMIUM_MONTHLY_AUCTION_LIMIT : 0,
  };
};
