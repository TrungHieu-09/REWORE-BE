// Phí sàn: sàn giữ tiền của người mua, khi đơn hoàn tất thì trừ phí rồi chuyển phần còn lại cho seller.
// Phí tính trên giá hàng (totalPrice), không tính phí vận chuyển, và được chốt (snapshot) lúc tạo đơn.
export const PLATFORM_FEE_PERCENT = (() => {
  const value = Number(process.env.PLATFORM_FEE_PERCENT ?? 5);
  return Number.isFinite(value) && value >= 0 ? value : 5;
})();

export const calculateOrderSettlement = (totalPrice: number) => {
  const platformFeeAmount = Math.round((totalPrice * PLATFORM_FEE_PERCENT) / 100);
  return {
    platformFeeRate: PLATFORM_FEE_PERCENT,
    platformFeeAmount,
    sellerPayoutAmount: Math.max(0, totalPrice - platformFeeAmount),
  };
};
