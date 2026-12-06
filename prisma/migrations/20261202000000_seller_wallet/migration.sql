-- Ví người bán (nạp tiền, trừ phí sàn khi đăng bán) và đánh dấu người mua đã chuyển khoản.
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "wallet_balance" DOUBLE PRECISION NOT NULL DEFAULT 0;
ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "buyer_marked_paid_at" TIMESTAMP(3);

DO $$ BEGIN
  CREATE TYPE "WalletTransactionType" AS ENUM ('TOPUP', 'LISTING_FEE', 'LISTING_REFUND');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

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
DO $$ BEGIN
  ALTER TABLE "wallet_transactions" ADD CONSTRAINT "wallet_transactions_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
