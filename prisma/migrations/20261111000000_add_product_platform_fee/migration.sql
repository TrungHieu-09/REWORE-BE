-- Phí sàn thu một lần lúc đăng bán (không backfill cho sản phẩm cũ).
ALTER TABLE "products"
  ADD COLUMN "platformFeeRate" DOUBLE PRECISION,
  ADD COLUMN "platformFeeAmount" DOUBLE PRECISION;
