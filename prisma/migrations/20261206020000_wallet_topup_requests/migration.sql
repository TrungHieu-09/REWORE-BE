-- Yêu cầu nạp ví thủ công (User quét QR chuyển khoản -> Admin kiểm tra & duyệt).
-- Viết dạng idempotent IF NOT EXISTS để chạy an toàn trên mọi database.

DO $$ BEGIN
  CREATE TYPE "WalletTopupStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE TABLE IF NOT EXISTS "wallet_topup_requests" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "amount" DOUBLE PRECISION NOT NULL,
  "transfer_code" TEXT NOT NULL,
  "status" "WalletTopupStatus" NOT NULL DEFAULT 'PENDING',
  "note" TEXT,
  "reviewed_by" TEXT,
  "reviewed_at" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "wallet_topup_requests_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "wallet_topup_requests_userId_createdAt_idx" ON "wallet_topup_requests"("userId", "createdAt");
CREATE INDEX IF NOT EXISTS "wallet_topup_requests_status_idx" ON "wallet_topup_requests"("status");

DO $$ BEGIN
  ALTER TABLE "wallet_topup_requests" ADD CONSTRAINT "wallet_topup_requests_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
