-- Phí sàn chuyển từ sản phẩm sang đơn hàng: sàn trừ phí vào tiền thanh toán cho seller khi đơn hoàn tất.
ALTER TABLE "products"
  DROP COLUMN "platformFeeRate",
  DROP COLUMN "platformFeeAmount";

ALTER TABLE "orders"
  ADD COLUMN "platformFeeRate" DOUBLE PRECISION,
  ADD COLUMN "platformFeeAmount" DOUBLE PRECISION,
  ADD COLUMN "sellerPayoutAmount" DOUBLE PRECISION,
  ADD COLUMN "payoutPaidAt" TIMESTAMP(3);
