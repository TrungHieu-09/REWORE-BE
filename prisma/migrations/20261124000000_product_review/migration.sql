-- Món đồ do người dùng thường đăng phải được admin duyệt trước khi lên cửa hàng.
ALTER TYPE "ProductStatus" ADD VALUE IF NOT EXISTS 'PENDING_REVIEW';
ALTER TYPE "ProductStatus" ADD VALUE IF NOT EXISTS 'REJECTED';

ALTER TABLE "products" ADD COLUMN IF NOT EXISTS "review_note" TEXT;
ALTER TABLE "products" ADD COLUMN IF NOT EXISTS "reviewed_at" TIMESTAMP(3);
