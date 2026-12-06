import { Router, Request, Response, NextFunction } from "express";
import { prisma } from "../lib/prisma";
import { authenticate } from "../middleware/auth.middleware";

const router = Router();

// Danh sách thông báo mới nhất + số chưa đọc.
router.get("/", authenticate, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const userId = req.user!.userId;
    const [data, unread] = await Promise.all([
      prisma.notification.findMany({ where: { userId }, orderBy: { createdAt: "desc" }, take: 30 }),
      prisma.notification.count({ where: { userId, readAt: null } }),
    ]);
    res.json({ success: true, data, unread });
  } catch (err) {
    next(err);
  }
});

router.post("/read-all", authenticate, async (req: Request, res: Response, next: NextFunction) => {
  try {
    await prisma.notification.updateMany({ where: { userId: req.user!.userId, readAt: null }, data: { readAt: new Date() } });
    res.json({ success: true });
  } catch (err) {
    next(err);
  }
});

router.patch("/:id/read", authenticate, async (req: Request, res: Response, next: NextFunction) => {
  try {
    await prisma.notification.updateMany({ where: { id: String(req.params.id), userId: req.user!.userId, readAt: null }, data: { readAt: new Date() } });
    res.json({ success: true });
  } catch (err) {
    next(err);
  }
});

export default router;
