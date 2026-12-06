import { prisma } from "./prisma";
import { finalizeAuction } from "./auction-lifecycle";

let auctionCloserTimer: ReturnType<typeof setInterval> | null = null;

/**
 * Đóng tất cả các phiên đấu giá đã hết thời gian.
 * - Cập nhật status LIVE → ENDED
 * - Nếu có winning bid → tạo Order cho winner
 * - Nếu không có bid nào → trả product về ACTIVE
 */
export async function closeEndedAuctions(): Promise<void> {
  // Dùng chung logic kết thúc phiên (lib/auction-lifecycle): chuyển tiền giữ trong ví, tạo đơn, mở chat với người thắng.
  const expired = await prisma.auction.findMany({
    where: { status: "LIVE", endTime: { lte: new Date() } },
    select: { id: true },
    take: 50,
  });
  if (expired.length === 0) return;
  console.log(`[AUCTION CLOSER] Found ${expired.length} expired auction(s) to close.`);
  for (const auction of expired) {
    try {
      await finalizeAuction(auction.id);
    } catch (err) {
      console.error(`[AUCTION CLOSER] Failed to close auction ${auction.id}:`, err);
    }
  }
}

/**
 * Đồng thời chuyển các phiên UPCOMING đã tới giờ bắt đầu sang LIVE.
 */
export async function activateUpcomingAuctions(): Promise<void> {
  const now = new Date();

  const result = await prisma.auction.updateMany({
    where: { status: "UPCOMING", startTime: { lte: now } },
    data: { status: "LIVE" },
  });

  if (result.count > 0) {
    console.log(`[AUCTION CLOSER] Activated ${result.count} auction(s) from UPCOMING → LIVE.`);
  }
}

/**
 * Khởi động cron job chạy mỗi phút để:
 * 1. Kích hoạt phiên UPCOMING → LIVE
 * 2. Đóng phiên LIVE đã hết giờ
 */
export function startAuctionCloserJob(): void {
  if (auctionCloserTimer) return; // Tránh khởi động 2 lần

  const runTick = async () => {
    try {
      await activateUpcomingAuctions();
      await closeEndedAuctions();
    } catch (err) {
      console.error("[AUCTION CLOSER] Tick error:", err);
    }
  };

  // Chạy ngay khi khởi động
  runTick();

  // Sau đó mỗi 60 giây
  auctionCloserTimer = setInterval(runTick, 60_000);
  console.log("[AUCTION CLOSER] Started — running every 60s.");
}

export function stopAuctionCloserJob(): void {
  if (auctionCloserTimer) {
    clearInterval(auctionCloserTimer);
    auctionCloserTimer = null;
    console.log("[AUCTION CLOSER] Stopped.");
  }
}
