import { Router, Request, Response, NextFunction } from "express";
import { z } from "zod";
import { authenticate } from "../middleware/auth.middleware";
import { prisma } from "../lib/prisma";
import { getActiveSellerStaffAccess, getSellerAccessContext } from "../lib/seller-staff";
import { resolvePrimaryAdminId } from "../lib/seller-subscription";
import { buildWithdrawalQrUrl } from "../lib/wallet";

const router = Router();
router.use(authenticate);

const startSchema = z
  .object({
    sellerId: z.string().min(1).optional(),
    buyerId: z.string().min(1).optional(),
    productId: z.string().min(1).optional(),
  })
  .refine((data) => Boolean(data.sellerId || data.buyerId || data.productId), {
    message: "Thiếu thông tin người nhận hội thoại",
  });

const messageSchema = z.object({
  body: z.string().trim().min(1).max(2000),
});

const conversationInclude = {
  buyer: { select: { id: true, name: true, avatar: true, role: true } },
  seller: {
    select: {
      id: true,
      name: true,
      avatar: true,
      role: true,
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
} as const;

type ActorContext = {
  userId: string;
  shopSellerId: string | null;
  isAdmin: boolean;
  adminIds: string[];
};

/** Resolve direct identity, active shop-staff ownership, and shared Admin inbox visibility. */
async function getConversationActorContext(userId: string): Promise<ActorContext> {
  const [staffAccess, userRecord] = await Promise.all([
    getActiveSellerStaffAccess(userId),
    prisma.user.findUnique({ where: { id: userId }, select: { role: true } }),
  ]);

  const isAdmin = userRecord?.role === "ADMIN";
  const adminIds = isAdmin
    ? (await prisma.user.findMany({ where: { role: "ADMIN" }, select: { id: true } })).map((u) => u.id)
    : [];

  return {
    userId,
    shopSellerId: staffAccess?.sellerId ?? null,
    isAdmin,
    adminIds,
  };
}

function conversationParticipantWhere(ctx: ActorContext) {
  return {
    OR: [
      { buyerId: ctx.userId },
      { sellerId: ctx.userId },
      ...(ctx.shopSellerId ? [{ sellerId: ctx.shopSellerId }] : []),
      ...(ctx.isAdmin && ctx.adminIds.length > 0
        ? [{ buyerId: { in: ctx.adminIds }, productId: null }]
        : []),
    ],
  };
}

function isSellerSideActor(conv: { sellerId: string }, ctx: ActorContext) {
  return conv.sellerId === ctx.userId || Boolean(ctx.shopSellerId && conv.sellerId === ctx.shopSellerId);
}

function isBuyerSideActor(
  conv: { buyerId: string; productId: string | null },
  ctx: ActorContext
) {
  if (conv.buyerId === ctx.userId) return true;
  return ctx.isAdmin && conv.productId === null && ctx.adminIds.includes(conv.buyerId);
}

function formatPartnerForRole(
  conv: {
    buyer: { id: string; name: string; avatar: string | null; role?: string };
    seller: {
      id: string;
      name: string;
      avatar: string | null;
      role?: string;
      sellerProfile?: { shopName: string } | null;
    };
  },
  isBuyer: boolean
) {
  return isBuyer
    ? {
        id: conv.seller.id,
        name: conv.seller.sellerProfile?.shopName || conv.seller.name,
        avatar: conv.seller.avatar,
        role: conv.seller.role,
      }
    : {
        id: conv.buyer.id,
        name: conv.buyer.role === "ADMIN" ? "Admin REWORE" : conv.buyer.name,
        avatar: conv.buyer.avatar,
        role: conv.buyer.role,
      };
}

async function resolveSellerUserByIdOrProfile(rawSellerId: string) {
  const userSelect = {
    id: true,
    role: true,
    isBanned: true,
    sellerProfile: { select: { status: true } },
  } as const;

  let sellerUser = await prisma.user.findUnique({ where: { id: rawSellerId }, select: userSelect });
  if (!sellerUser) {
    const profile = await prisma.sellerProfile.findUnique({
      where: { id: rawSellerId },
      select: { userId: true },
    });
    if (profile) {
      sellerUser = await prisma.user.findUnique({ where: { id: profile.userId }, select: userSelect });
    }
  }
  return sellerUser;
}

type ParticipantResolution =
  | { ok: true; buyerId: string; sellerId: string; productId: string | null }
  | { ok: false; status: number; message: string };

/** Normalize and validate User <-> Seller conversation creation from either buyer or seller side. */
async function resolveConversationParticipants(
  actorUserId: string,
  payload: z.infer<typeof startSchema>
): Promise<ParticipantResolution> {
  if (payload.buyerId) {
    const sellerAccess =
      (await getSellerAccessContext(actorUserId, "MANAGE_ORDERS")) ??
      (await getSellerAccessContext(actorUserId, "MANAGE_PRODUCTS")) ??
      (await getSellerAccessContext(actorUserId, "VIEW_DASHBOARD"));

    if (!sellerAccess) {
      return { ok: false, status: 403, message: "Chỉ tài khoản cửa hàng mới có thể mở hội thoại với người mua" };
    }

    const sellerId = sellerAccess.isAdmin && payload.sellerId ? payload.sellerId : sellerAccess.sellerId;
    if (payload.sellerId && payload.sellerId !== sellerId && !sellerAccess.isAdmin) {
      return { ok: false, status: 403, message: "Không khớp tài khoản cửa hàng" };
    }

    if (payload.buyerId === sellerId || payload.buyerId === actorUserId) {
      return { ok: false, status: 400, message: "Không thể tự nhắn tin cho chính mình" };
    }

    const buyer = await prisma.user.findUnique({
      where: { id: payload.buyerId },
      select: { id: true, isBanned: true },
    });
    if (!buyer || buyer.isBanned) {
      return { ok: false, status: 404, message: "Không tìm thấy người mua" };
    }

    if (payload.productId) {
      const product = await prisma.product.findUnique({
        where: { id: payload.productId },
        select: { id: true, sellerId: true },
      });
      if (!product) {
        return { ok: false, status: 404, message: "Không tìm thấy sản phẩm" };
      }
      if (!sellerAccess.isAdmin && product.sellerId !== sellerId) {
        return { ok: false, status: 400, message: "Sản phẩm không thuộc cửa hàng này" };
      }
    }

    return { ok: true, buyerId: buyer.id, sellerId, productId: payload.productId ?? null };
  }

  const product = payload.productId
    ? await prisma.product.findUnique({
        where: { id: payload.productId },
        select: { id: true, sellerId: true },
      })
    : null;
  if (payload.productId && !product) {
    return { ok: false, status: 404, message: "Không tìm thấy sản phẩm" };
  }

  const rawSellerId = payload.sellerId || product?.sellerId;
  if (!rawSellerId) {
    return { ok: false, status: 400, message: "Thiếu sellerId" };
  }

  const sellerUser = await resolveSellerUserByIdOrProfile(rawSellerId);
  if (!sellerUser || sellerUser.isBanned) {
    return { ok: false, status: 404, message: "Không tìm thấy cửa hàng" };
  }

  const isSellerAccount =
    sellerUser.role === "SELLER" ||
    sellerUser.role === "ADMIN" ||
    sellerUser.sellerProfile?.status === "APPROVED";
  if (!isSellerAccount) {
    return { ok: false, status: 400, message: "Tài khoản nhận tin nhắn chưa mở cửa hàng" };
  }

  if (product && product.sellerId !== sellerUser.id) {
    return { ok: false, status: 400, message: "Sản phẩm không thuộc cửa hàng này" };
  }

  if (sellerUser.id === actorUserId) {
    return { ok: false, status: 400, message: "Không thể tự nhắn tin cho chính mình" };
  }

  return { ok: true, buyerId: actorUserId, sellerId: sellerUser.id, productId: product?.id ?? null };
}

router.post("/", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const parsed = startSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, message: parsed.error.issues[0]?.message || "Thiếu sellerId" });
      return;
    }

    const resolution = await resolveConversationParticipants(req.user!.userId, parsed.data);
    if (!resolution.ok) {
      res.status(resolution.status).json({ success: false, message: resolution.message });
      return;
    }

    const { buyerId, sellerId, productId } = resolution;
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
        productId,
      },
    });

    res.status(201).json({ success: true, data: { id: created.id } });
  } catch (err) {
    next(err);
  }
});

router.post("/admin-support", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const userId = req.user!.userId;
    const existing = await prisma.conversation.findFirst({
      where: {
        sellerId: userId,
        productId: null,
        buyer: { role: "ADMIN" },
      },
      orderBy: { lastMessageAt: "desc" },
      select: { id: true },
    });
    if (existing) {
      res.json({ success: true, data: { id: existing.id } });
      return;
    }

    const adminId = await prisma.$transaction((tx) => resolvePrimaryAdminId(tx));
    if (!adminId || adminId === userId) {
      res.status(400).json({ success: false, message: "Hiện chưa có Admin để tạo hội thoại hỗ trợ" });
      return;
    }

    const now = new Date();
    const created = await prisma.conversation.create({
      data: {
        buyerId: adminId,
        sellerId: userId,
        productId: null,
        lastMessageAt: now,
        buyerReadAt: new Date(0),
        sellerReadAt: now,
      },
      select: { id: true },
    });

    res.status(201).json({ success: true, data: { id: created.id } });
  } catch (err) {
    next(err);
  }
});

router.get("/unread-count", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const ctx = await getConversationActorContext(req.user!.userId);
    const convs = await prisma.conversation.findMany({
      where: conversationParticipantWhere(ctx),
      include: {
        messages: {
          orderBy: { createdAt: "desc" },
          take: 1,
          select: { senderId: true, createdAt: true, sender: { select: { role: true } } },
        },
      },
    });

    let unread = 0;
    for (const c of convs) {
      const last = c.messages[0];
      if (!last) continue;
      const isBuyer = isBuyerSideActor(c, ctx);
      const isAdminSender = c.productId === null && last.sender.role === "ADMIN";
      const fromBuyerSide = last.senderId === c.buyerId || isAdminSender;
      const fromOtherSide = isBuyer ? !fromBuyerSide : fromBuyerSide;
      if (!fromOtherSide) continue;
      const myRead = isBuyer ? c.buyerReadAt : c.sellerReadAt;
      if (last.createdAt > myRead) unread += 1;
    }

    res.json({ success: true, data: { unread } });
  } catch (err) {
    next(err);
  }
});

router.get("/", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const ctx = await getConversationActorContext(req.user!.userId);
    const convs = await prisma.conversation.findMany({
      where: conversationParticipantWhere(ctx),
      include: {
        ...conversationInclude,
        messages: {
          orderBy: { createdAt: "desc" },
          take: 1,
          select: { body: true, createdAt: true, senderId: true, sender: { select: { role: true } } },
        },
      },
      orderBy: { lastMessageAt: "desc" },
    });

    const data = convs.map((c) => {
      const isBuyer = isBuyerSideActor(c, ctx);
      const other = formatPartnerForRole(c, isBuyer);
      const last = c.messages[0] || null;
      const myRead = isBuyer ? c.buyerReadAt : c.sellerReadAt;
      const fromBuyerSide = last
        ? last.senderId === c.buyerId || (c.productId === null && last.sender.role === "ADMIN")
        : false;
      const fromOtherSide = last ? (isBuyer ? !fromBuyerSide : fromBuyerSide) : false;
      const unread = fromOtherSide && last && last.createdAt > myRead ? 1 : 0;

      return {
        id: c.id,
        role: isBuyer ? ("buyer" as const) : ("seller" as const),
        otherUser: other,
        product: c.product,
        lastMessage: last
          ? {
              body: last.body,
              createdAt: last.createdAt,
              senderId: last.senderId,
              senderType: fromBuyerSide ? ("buyer" as const) : ("seller" as const),
            }
          : null,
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
    const ctx = await getConversationActorContext(req.user!.userId);
    const after = req.query.after ? new Date(String(req.query.after)) : null;

    const conv = await prisma.conversation.findUnique({
      where: { id },
      include: conversationInclude,
    });

    if (!conv) {
      res.status(404).json({ success: false, message: "Không tìm thấy hội thoại" });
      return;
    }

    const isBuyer = isBuyerSideActor(conv, ctx);
    const isSeller = !isBuyer && isSellerSideActor(conv, ctx);
    if (!isBuyer && !isSeller) {
      res.status(403).json({ success: false, message: "Không có quyền truy cập hội thoại" });
      return;
    }

    await prisma.conversation.update({
      where: { id },
      data: isBuyer ? { buyerReadAt: new Date() } : { sellerReadAt: new Date() },
    });

    const rawMessages = await prisma.message.findMany({
      where: {
        conversationId: id,
        ...(after && !Number.isNaN(after.getTime()) ? { createdAt: { gt: after } } : {}),
      },
      select: { id: true, senderId: true, body: true, createdAt: true, sender: { select: { role: true } } },
      orderBy: { createdAt: "asc" },
    });

    const messages = rawMessages.map((m) => ({
      id: m.id,
      senderId: m.senderId,
      body: m.body,
      createdAt: m.createdAt,
      senderType:
        m.senderId === conv.buyerId || (conv.productId === null && m.sender.role === "ADMIN")
          ? ("buyer" as const)
          : ("seller" as const),
    }));

    const isAdminConversation = conv.productId === null && conv.buyer.role === "ADMIN";
    const walletRequests = isAdminConversation
      ? await Promise.all([
          prisma.walletTopupRequest.findMany({
            where: { userId: conv.sellerId },
            orderBy: { createdAt: "desc" },
            take: 25,
          }),
          prisma.walletWithdrawal.findMany({
            where: { userId: conv.sellerId },
            orderBy: { createdAt: "desc" },
            take: 25,
          }),
        ]).then(([topups, withdrawals]) => ({
          topups,
          withdrawals: withdrawals.map((item) => ({
            ...item,
            ...buildWithdrawalQrUrl(item.bankName, item.accountNumber, item.accountName, item.amount, item.id),
          })),
        }))
      : null;

    res.json({
      success: true,
      data: {
        conversation: {
          id: conv.id,
          role: isBuyer ? "buyer" : "seller",
          otherUser: formatPartnerForRole(conv, isBuyer),
          product: conv.product,
        },
        messages,
        walletRequests,
      },
    });
  } catch (err) {
    next(err);
  }
});

router.post("/:id/messages", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const id = String(req.params.id);
    const ctx = await getConversationActorContext(req.user!.userId);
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

    const isBuyer = isBuyerSideActor(conv, ctx);
    const isSeller = !isBuyer && isSellerSideActor(conv, ctx);
    if (!isBuyer && !isSeller) {
      res.status(403).json({ success: false, message: "Không có quyền gửi tin nhắn" });
      return;
    }

    const now = new Date();
    const [msg] = await prisma.$transaction([
      prisma.message.create({
        data: { conversationId: id, senderId: ctx.userId, body: parsed.data.body },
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

    res.status(201).json({
      success: true,
      data: {
        ...msg,
        senderType: isBuyer ? ("buyer" as const) : ("seller" as const),
      },
    });
  } catch (err) {
    next(err);
  }
});

export default router;
