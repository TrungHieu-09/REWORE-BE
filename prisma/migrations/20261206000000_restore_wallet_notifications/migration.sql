-- Khôi phục các bảng ví / rút tiền / thông báo và cột buyer_marked_paid_at
-- (database dùng chung từng bị đồng bộ bằng schema thiếu các bảng này nên chúng bị xoá).
-- Viết dạng IF NOT EXISTS để chạy an toàn trên mọi database.

DO $$ BEGIN
  CREATE TYPE "WalletTransactionType" AS ENUM ('TOPUP', 'LISTING_FEE', 'LISTING_REFUND', 'WITHDRAWAL', 'WITHDRAWAL_REFUND', 'AUCTION_FORFEIT', 'AUCTION_COMPENSATION', 'AUCTION_PAYMENT', 'AUCTION_SALE');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
ALTER TYPE "WalletTransactionType" ADD VALUE IF NOT EXISTS 'AUCTION_FORFEIT';
ALTER TYPE "WalletTransactionType" ADD VALUE IF NOT EXISTS 'AUCTION_COMPENSATION';
ALTER TYPE "WalletTransactionType" ADD VALUE IF NOT EXISTS 'AUCTION_PAYMENT';
ALTER TYPE "WalletTransactionType" ADD VALUE IF NOT EXISTS 'AUCTION_SALE';

DO $$ BEGIN
  CREATE TYPE "WalletWithdrawalStatus" AS ENUM ('PENDING', 'COMPLETED', 'REJECTED');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "wallet_balance" DOUBLE PRECISION NOT NULL DEFAULT 0;
ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "buyer_marked_paid_at" TIMESTAMP(3);

CREATE TABLE IF NOT EXISTS "wallet_transactions" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "type" "WalletTransactionType" NOT NULL,
  "amount" DOUBLE PRECISION NOT NULL,
  "balance_after" DOUBLE PRECISION NOT NULL,
  "ref_id" TEXT,
  "external_ref" TEXT,
  "note" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "wallet_transactions_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "wallet_transactions_external_ref_key" ON "wallet_transactions"("external_ref");
CREATE INDEX IF NOT EXISTS "wallet_transactions_userId_createdAt_idx" ON "wallet_transactions"("userId", "createdAt");
CREATE INDEX IF NOT EXISTS "wallet_transactions_ref_id_idx" ON "wallet_transactions"("ref_id");

CREATE TABLE IF NOT EXISTS "wallet_withdrawals" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "amount" DOUBLE PRECISION NOT NULL,
  "bank_name" TEXT NOT NULL,
  "account_number" TEXT NOT NULL,
  "account_name" TEXT NOT NULL,
  "status" "WalletWithdrawalStatus" NOT NULL DEFAULT 'PENDING',
  "note" TEXT,
  "processed_by" TEXT,
  "processed_at" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "wallet_withdrawals_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "wallet_withdrawals_userId_createdAt_idx" ON "wallet_withdrawals"("userId", "createdAt");
CREATE INDEX IF NOT EXISTS "wallet_withdrawals_status_idx" ON "wallet_withdrawals"("status");

CREATE TABLE IF NOT EXISTS "notifications" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "type" TEXT NOT NULL,
  "title" TEXT NOT NULL,
  "body" TEXT NOT NULL DEFAULT '',
  "link" TEXT,
  "read_at" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "notifications_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "notifications_userId_createdAt_idx" ON "notifications"("userId", "createdAt");
CREATE INDEX IF NOT EXISTS "notifications_userId_read_at_idx" ON "notifications"("userId", "read_at");

DO $$ BEGIN
  ALTER TABLE "wallet_transactions" ADD CONSTRAINT "wallet_transactions_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "wallet_withdrawals" ADD CONSTRAINT "wallet_withdrawals_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "notifications" ADD CONSTRAINT "notifications_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
