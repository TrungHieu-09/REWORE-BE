import { isPremiumSellerSubscriptionActive } from "./auction-eligibility";

export const publicSellerSelect = {
  id: true,
  name: true,
  avatar: true,
  reputation: true,
  isVerified: true,
  sellerProfile: {
    select: {
      shopName: true,
      status: true,
      subscriptionPlan: true,
      subscriptionExpiresAt: true,
    },
  },
} as const;

type SellerWithProfile = {
  name: string;
  sellerProfile?: {
    shopName: string;
    status: string;
    subscriptionPlan?: string;
    subscriptionExpiresAt?: Date | null;
  } | null;
  [key: string]: unknown;
};

export const formatPublicSeller = <T extends SellerWithProfile | null | undefined>(seller: T) => {
  if (!seller) return seller;

  const { sellerProfile, ...sellerData } = seller;
  const isApproved = sellerProfile?.status === "APPROVED";
  const shopName = isApproved ? sellerProfile.shopName : null;
  const isPremium = Boolean(
    isApproved &&
      sellerProfile?.subscriptionPlan &&
      isPremiumSellerSubscriptionActive({
        subscriptionPlan: sellerProfile.subscriptionPlan,
        subscriptionExpiresAt: sellerProfile.subscriptionExpiresAt ?? null,
      })
  );

  return {
    ...sellerData,
    accountName: sellerData.name,
    shopName,
    name: shopName || sellerData.name,
    isPremium,
  };
};

export const formatProductSeller = <T extends { seller?: SellerWithProfile | null }>(product: T) => ({
  ...product,
  seller: formatPublicSeller(product.seller),
});
