-- Cọc đấu giá: người thắng không thanh toán sẽ mất tiền cọc, người bán được bồi thường.
ALTER TYPE "WalletTransactionType" ADD VALUE IF NOT EXISTS 'AUCTION_FORFEIT';
ALTER TYPE "WalletTransactionType" ADD VALUE IF NOT EXISTS 'AUCTION_COMPENSATION';
