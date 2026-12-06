import { Router, Request, Response, NextFunction } from "express";
import { timingSafeEqual } from "crypto";
import { activateUpcomingAuctions, closeEndedAuctions } from "../lib/auction-closer";
import { cancelUnpaidOrders, penalizeLateShipments } from "../lib/order-maintenance";
import { expireHolds } from "../lib/holds";
import { cleanupExpiredPendingRegistrations } from "../lib/pending-registration-cleanup";

const router = Router();

const safeEqual = (a: string, b: string) => {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
};

/**
 * Chạy các việc định kỳ (thay cho setInterval khi deploy serverless như Vercel):
 * mở/đóng phiên đấu giá, hết hạn giữ hàng, huỷ đơn quá hạn, phạt giao trễ, dọn đăng ký chờ OTP.
 * Gọi bằng header "Authorization: Bearer <CRON_SECRET>" (Vercel Cron tự gửi header này khi có biến CRON_SECRET).
 */
router.get("/tick", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const secret = process.env.CRON_SECRET?.trim();
    const header = String(req.headers.authorization ?? "");
    if (!secret || !safeEqual(header, `Bearer ${secret}`)) {
      res.status(401).json({ success: false, message: "Unauthorized" });
      return;
    }

    const started = Date.now();
    await activateUpcomingAuctions();
    await closeEndedAuctions();
    const expiredHolds = await expireHolds();
    await cancelUnpaidOrders();
    await penalizeLateShipments();
    const cleaned = await cleanupExpiredPendingRegistrations();

    res.json({ success: true, expiredHolds, cleanedRegistrations: cleaned, ms: Date.now() - started });
  } catch (err) {
    next(err);
  }
});

export default router;
