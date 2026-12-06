-- Đấu giá giữ tiền trong ví: kết thúc phiên thì tiền của người thắng chuyển sang ví người bán.
ALTER TYPE "WalletTransactionType" ADD VALUE IF NOT EXISTS 'AUCTION_PAYMENT';
ALTER TYPE "WalletTransactionType" ADD VALUE IF NOT EXISTS 'AUCTION_SALE';
