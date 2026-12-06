-- Rút tiền từ ví người bán về tài khoản ngân hàng.
ALTER TYPE "WalletTransactionType" ADD VALUE IF NOT EXISTS 'WITHDRAWAL';
ALTER TYPE "WalletTransactionType" ADD VALUE IF NOT EXISTS 'WITHDRAWAL_REFUND';

DO $$ BEGIN
  CREATE TYPE "WalletWithdrawalStatus" AS ENUM ('PENDING', 'COMPLETED', 'REJECTED');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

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
DO $$ BEGIN
  ALTER TABLE "wallet_withdrawals" ADD CONSTRAINT "wallet_withdrawals_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
