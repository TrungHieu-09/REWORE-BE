import { Router, Request, Response, NextFunction } from "express";
import { z } from "zod";
import { authenticate } from "../middleware/auth.middleware";
import { prisma } from "../lib/prisma";

const router = Router();
router.use(authenticate);

const MESSAGE_MAX_LENGTH = 1000;
const MESSAGE_BURST_LIMIT = 8; // tối đa 8 tin trong 10 giây để chặn spam

const createConversationSchema = z.object({
  sellerId: z.string().min(1, "sellerId là bắt buộc"),
  productId: z.string().min(1).optional(),
});

const sendMessageSchema = z.object({
  body: z.string().trim().min(1, "Tin nhắn không được để trống").max(MESSAGE_MAX_LENGTH, `Tin nhắn tối đa ${MESSAGE_MAX_LENGTH} ký tự`),
});

const userBrief = {
  select: { id: true, name: true, avatar: true, role: true, sellerProfile: { select: { shopName: true } } },
} as const;

const productBrief = {
  select: { id: true, title: true, images: true, price: true, status: true, availabilityStatus: true },
} as const;

type UserBrief = { id: string; name: string; avatar: string | null; sellerProfile: { shopName: string } | null };

const formatUser = (user: UserBrief) => ({
  id: user.id,
  name: user.sellerProfile?.shopName ?? user.name,
  avatar: user.avatar,
});

const getParticipantConversation = async (conversationId: string, userId: string) => {
  const conversation = await prisma.conversation.findUnique({
    where: { id: conversationId },
    include: { buyer: userBrief, seller: userBrief, product: productBrief },
  });
  if (!conversation) return null;
  if (conversation.buyerId !== userId && conversation.sellerId !== userId) return null;
  return conversation;
};

const countUnread = (conversation: { id: string; buyerId: string; buyerReadAt: Date; sellerReadAt: Date }, userId: string) =>
  prisma.message.count({
    where: {
      conversationId: conversation.id,
      senderId: { not: userId },
      createdAt: { gt: conversation.buyerId === userId ? conversation.buyerReadAt : conversation.sellerReadAt },
    },
  });

// Bắt đầu (hoặc mở lại) cuộc trò chuyện giữa người mua và shop, có thể gắn với một sản phẩm.
router.post("/", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const parsed = createConversationSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, message: "Validation error", errors: parsed.error.flatten().fieldErrors });
      return;
    }

    const buyerId = req.user!.userId;
    const { sellerId, productId } = parsed.data;

    if (sellerId === buyerId) {
      res.status(400).json({ success: false, message: "Không thể nhắn tin cho chính mình" });
      return;
    }

    const seller = await prisma.user.findUnique({ where: { id: sellerId }, select: { id: true, isBanned: true } });
    if (!seller || seller.isBanned) {
      res.status(404).json({ success: false, message: "Người bán không tồn tại" });
      return;
    }

    if (productId) {
      const product = await prisma.product.findUnique({ where: { id: productId }, select: { sellerId: true } });
      if (!product || product.sellerId !== sellerId) {
        res.status(400).json({ success: false, message: "Sản phẩm không thuộc người bán này" });
        return;
      }
    }

    const existing = await prisma.conversation.findFirst({
      where: { buyerId, sellerId, productId: productId ?? null },
      select: { id: true },
    });
    const conversationId =
      existing?.id ??
      (await prisma.conversation.create({ data: { buyerId, sellerId, productId: productId ?? null }, select: { id: true } })).id;

    res.status(existing ? 200 : 201).json({ success: true, data: { id: conversationId } });
  } catch (err) {
    next(err);
  }
});

// Danh sách cuộc trò chuyện của tôi (mới nhất trước) kèm tin cuối và số tin chưa đọc.
router.get("/", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const userId = req.user!.userId;
    const conversations = await prisma.conversation.findMany({
      where: { OR: [{ buyerId: userId }, { sellerId: userId }] },
      orderBy: { lastMessageAt: "desc" },
      take: 50,
      include: {
        buyer: userBrief,
        seller: userBrief,
        product: productBrief,
        messages: { orderBy: { createdAt: "desc" }, take: 1, select: { body: true, createdAt: true, senderId: true } },
      },
    });

    const data = await Promise.all(
      conversations.map(async (conversation) => {
        const iAmBuyer = conversation.buyerId === userId;
        return {
          id: conversation.id,
          role: iAmBuyer ? "buyer" : "seller",
          otherUser: formatUser(iAmBuyer ? conversation.seller : conversation.buyer),
          product: conversation.product,
          lastMessage: conversation.messages[0] ?? null,
          lastMessageAt: conversation.lastMessageAt,
          unread: await countUnread(conversation, userId),
        };
      })
    );

    res.json({ success: true, data });
  } catch (err) {
    next(err);
  }
});

// Tổng số tin chưa đọc (hiển thị trên biểu tượng tin nhắn).
router.get("/unread-count", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const userId = req.user!.userId;
    const conversations = await prisma.conversation.findMany({
      where: { OR: [{ buyerId: userId }, { sellerId: userId }] },
      select: { id: true, buyerId: true, buyerReadAt: true, sellerReadAt: true },
      take: 100,
    });
    const counts = await Promise.all(conversations.map((conversation) => countUnread(conversation, userId)));
    res.json({ success: true, data: { unread: counts.reduce((sum, value) => sum + value, 0) } });
  } catch (err) {
    next(err);
  }
});

// Tin nhắn của một cuộc trò chuyện (cũ → mới). Mở cuộc trò chuyện coi như đã đọc. Dùng ?after=<ISO> để chỉ lấy tin mới.
router.get("/:id/messages", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const userId = req.user!.userId;
    const conversation = await getParticipantConversation(String(req.params.id), userId);
    if (!conversation) {
      res.status(404).json({ success: false, message: "Không tìm thấy cuộc trò chuyện" });
      return;
    }

    const after = req.query.after ? new Date(String(req.query.after)) : null;
    const messages = await prisma.message.findMany({
      where: { conversationId: conversation.id, ...(after && !Number.isNaN(after.getTime()) ? { createdAt: { gt: after } } : {}) },
      orderBy: { createdAt: "asc" },
      take: 200,
      select: { id: true, senderId: true, body: true, createdAt: true },
    });

    const iAmBuyer = conversation.buyerId === userId;
    await prisma.conversation.update({
      where: { id: conversation.id },
      data: iAmBuyer ? { buyerReadAt: new Date() } : { sellerReadAt: new Date() },
    });

    res.json({
      success: true,
      data: {
        conversation: {
          id: conversation.id,
          role: iAmBuyer ? "buyer" : "seller",
          otherUser: formatUser(iAmBuyer ? conversation.seller : conversation.buyer),
          product: conversation.product,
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
    const parsed = sendMessageSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, message: "Validation error", errors: parsed.error.flatten().fieldErrors });
      return;
    }

    const userId = req.user!.userId;
    const conversation = await getParticipantConversation(String(req.params.id), userId);
    if (!conversation) {
      res.status(404).json({ success: false, message: "Không tìm thấy cuộc trò chuyện" });
      return;
    }

    const iAmBuyer = conversation.buyerId === userId;
    const other = iAmBuyer ? conversation.seller : conversation.buyer;
    const otherUser = await prisma.user.findUnique({ where: { id: other.id }, select: { isBanned: true } });
    if (!otherUser || otherUser.isBanned) {
      res.status(403).json({ success: false, message: "Không thể nhắn tin cho tài khoản này" });
      return;
    }

    const recent = await prisma.message.count({
      where: { senderId: userId, createdAt: { gt: new Date(Date.now() - 10_000) } },
    });
    if (recent >= MESSAGE_BURST_LIMIT) {
      res.status(429).json({ success: false, message: "Bạn gửi tin quá nhanh, vui lòng chờ vài giây" });
      return;
    }

    const now = new Date();
    const [message] = await prisma.$transaction([
      prisma.message.create({
        data: { conversationId: conversation.id, senderId: userId, body: parsed.data.body },
        select: { id: true, senderId: true, body: true, createdAt: true },
      }),
      prisma.conversation.update({
        where: { id: conversation.id },
        data: { lastMessageAt: now, ...(iAmBuyer ? { buyerReadAt: now } : { sellerReadAt: now }) },
      }),
    ]);

    res.status(201).json({ success: true, data: message });
  } catch (err) {
    next(err);
  }
});

export default router;
