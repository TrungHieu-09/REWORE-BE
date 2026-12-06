export const PLATFORM_FEE_RATE = Number(process.env.PLATFORM_FEE_PERCENT || 5);

export type OrderFeeBreakdown = {
  platformFeeRate: number;
  platformFeeAmount: number;
  sellerPayoutAmount: number;
};

/** Computes the fixed platform fee and seller net payout for an order total. */
export const calculateOrderFees = (totalPrice: number): OrderFeeBreakdown => {
  const gross = Number(totalPrice || 0);
  const platformFeeAmount = Math.round((gross * PLATFORM_FEE_RATE) / 100);
  const sellerPayoutAmount = Math.max(0, gross - platformFeeAmount);
  return {
    platformFeeRate: PLATFORM_FEE_RATE,
    platformFeeAmount,
    sellerPayoutAmount,
  };
};
