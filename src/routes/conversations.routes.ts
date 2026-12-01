import { Router, Request, Response, NextFunction } from "express";
import { z } from "zod";
import { authenticate } from "../middleware/auth.middleware";
import { prisma } from "../lib/prisma";

const router = Router();
router.use(authenticate);

const startSchema = z.object({
  sellerId: z.string().min(1),
  productId: z.string().optional(),
});

const messageSchema = z.object({
  body: z.string().trim().min(1).max(2000),
});

router.post("/", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const parsed = startSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, message: "Thiếu sellerId" });
      return;
    }

    const buyerId = req.user!.userId;
    const { sellerId, productId } = parsed.data;
    if (sellerId === buyerId) {
      res.status(400).json({ success: false, message: "Không thể tự nhắn tin cho chính mình" });
      return;
    }

    const existing = await prisma.conversation.findFirst({
      where: {
        buyerId,
        sellerId,
        ...(productId ? { productId } : {}),
      },
      orderBy: { lastMessageAt: "desc" },
    });

    if (existing) {
      res.json({ success: true, data: { id: existing.id } });
      return;
    }

    const created = await prisma.conversation.create({
      data: {
        buyerId,
        sellerId,
        productId: productId || null,
      },
    });

    res.status(201).json({ success: true, data: { id: created.id } });
  } catch (err) {
    next(err);
  }
});

router.get("/unread-count", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const userId = req.user!.userId;
    const convs = await prisma.conversation.findMany({
      where: { OR: [{ buyerId: userId }, { sellerId: userId }] },
      include: {
        messages: {
          orderBy: { createdAt: "desc" },
          take: 1,
          select: { senderId: true, createdAt: true },
        },
      },
    });

    let unread = 0;
    for (const c of convs) {
      const last = c.messages[0];
      if (!last || last.senderId === userId) continue;
      const myRead = c.buyerId === userId ? c.buyerReadAt : c.sellerReadAt;
      if (last.createdAt > myRead) unread += 1;
    }

    res.json({ success: true, data: { unread } });
  } catch (err) {
    next(err);
  }
});

router.get("/", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const userId = req.user!.userId;
    const convs = await prisma.conversation.findMany({
      where: { OR: [{ buyerId: userId }, { sellerId: userId }] },
      include: {
        buyer: { select: { id: true, name: true, avatar: true } },
        seller: {
          select: {
            id: true,
            name: true,
            avatar: true,
            sellerProfile: { select: { shopName: true } },
          },
        },
        product: {
          select: {
            id: true,
            title: true,
            images: true,
            price: true,
            status: true,
            availabilityStatus: true,
          },
        },
        messages: {
          orderBy: { createdAt: "desc" },
          take: 1,
          select: { body: true, createdAt: true, senderId: true },
        },
      },
      orderBy: { lastMessageAt: "desc" },
    });

    const data = convs.map((c) => {
      const isBuyer = c.buyerId === userId;
      const other = isBuyer
        ? {
            id: c.seller.id,
            name: c.seller.sellerProfile?.shopName || c.seller.name,
            avatar: c.seller.avatar,
          }
        : c.buyer;
      const last = c.messages[0] || null;
      const myRead = isBuyer ? c.buyerReadAt : c.sellerReadAt;
      const unread = last && last.senderId !== userId && last.createdAt > myRead ? 1 : 0;

      return {
        id: c.id,
        role: isBuyer ? ("buyer" as const) : ("seller" as const),
        otherUser: other,
        product: c.product,
        lastMessage: last,
        lastMessageAt: c.lastMessageAt,
        unread,
      };
    });

    res.json({ success: true, data });
  } catch (err) {
    next(err);
  }
});

router.get("/:id/messages", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const id = String(req.params.id);
    const userId = req.user!.userId;
    const after = req.query.after ? new Date(String(req.query.after)) : null;

    const conv = await prisma.conversation.findUnique({
      where: { id },
      include: {
        buyer: { select: { id: true, name: true, avatar: true } },
        seller: {
          select: {
            id: true,
            name: true,
            avatar: true,
            sellerProfile: { select: { shopName: true } },
          },
        },
        product: {
          select: {
            id: true,
            title: true,
            images: true,
            price: true,
            status: true,
            availabilityStatus: true,
          },
        },
      },
    });

    if (!conv) {
      res.status(404).json({ success: false, message: "Không tìm thấy hội thoại" });
      return;
    }
    if (conv.buyerId !== userId && conv.sellerId !== userId) {
      res.status(403).json({ success: false, message: "Không có quyền truy cập hội thoại" });
      return;
    }

    const isBuyer = conv.buyerId === userId;
    await prisma.conversation.update({
      where: { id },
      data: isBuyer ? { buyerReadAt: new Date() } : { sellerReadAt: new Date() },
    });

    const messages = await prisma.message.findMany({
      where: {
        conversationId: id,
        ...(after && !Number.isNaN(after.getTime()) ? { createdAt: { gt: after } } : {}),
      },
      select: { id: true, senderId: true, body: true, createdAt: true },
      orderBy: { createdAt: "asc" },
    });

    res.json({
      success: true,
      data: {
        conversation: {
          id: conv.id,
          role: isBuyer ? "buyer" : "seller",
          otherUser: isBuyer
            ? {
                id: conv.seller.id,
                name: conv.seller.sellerProfile?.shopName || conv.seller.name,
                avatar: conv.seller.avatar,
              }
            : conv.buyer,
          product: conv.product,
        },
        messages,
      },
    });
  } catch (err) {
    next(err);
  }
});

router.post("/:id/messages", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const id = String(req.params.id);
    const userId = req.user!.userId;
    const parsed = messageSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, message: "Nội dung tin nhắn không hợp lệ" });
      return;
    }

    const conv = await prisma.conversation.findUnique({ where: { id } });
    if (!conv) {
      res.status(404).json({ success: false, message: "Không tìm thấy hội thoại" });
      return;
    }
    if (conv.buyerId !== userId && conv.sellerId !== userId) {
      res.status(403).json({ success: false, message: "Không có quyền gửi tin nhắn" });
      return;
    }

    const now = new Date();
    const isBuyer = conv.buyerId === userId;
    const [msg] = await prisma.$transaction([
      prisma.message.create({
        data: { conversationId: id, senderId: userId, body: parsed.data.body },
        select: { id: true, senderId: true, body: true, createdAt: true },
      }),
      prisma.conversation.update({
        where: { id },
        data: {
          lastMessageAt: now,
          ...(isBuyer ? { buyerReadAt: now } : { sellerReadAt: now }),
        },
      }),
    ]);

    res.status(201).json({ success: true, data: msg });
  } catch (err) {
    next(err);
  }
});

export default router;
