import { Router, Request, Response, NextFunction } from "express";
import { z } from "zod";
import { prisma } from "../lib/prisma";
import { activateDueAuctions, finalizeExpiredAuctions } from "../lib/auction-lifecycle";
import { publicSellerSelect, formatPublicSeller } from "../lib/public-seller";
import { getSellerAccessContext } from "../lib/seller-staff";
import { uploadToSupabase } from "../lib/supabase-storage";
import { authenticate, optionalAuthenticate } from "../middleware/auth.middleware";
import {
  getStoryMediaUploadFile,
  StoryMediaUploadFiles,
  uploadStoryImage,
} from "../middleware/upload.middleware";

const router = Router();

const ALLOWED_EMOJIS = ["❤️", "🔥", "👏", "😮", "💎"] as const;
const STORY_DURATION_MS = 24 * 60 * 60 * 1000;

const createStorySchema = z.object({
  storyType: z.enum(["PHOTO", "TEXT", "DROP_PROMO", "AUCTION_PROMO"]).default("PHOTO"),
  caption: z.string().trim().max(300).optional(),
  sublabel: z.string().trim().max(60).optional(),
  mediaUrl: z.string().trim().optional(),
  backgroundStyle: z.string().trim().max(40).optional(),
  productId: z.string().trim().optional(),
  auctionId: z.string().trim().optional(),
  ctaText: z.string().trim().max(60).optional(),
  ctaHref: z.string().trim().max(200).optional(),
});

const reactSchema = z.object({
  emoji: z.enum(ALLOWED_EMOJIS).nullable(),
});

const replySchema = z.object({
  message: z.string().trim().min(1, "Vui lòng nhập nội dung phản hồi").max(400),
});

const storyInclude = (viewerId?: string) => ({
  author: {
    select: {
      ...publicSellerSelect,
    },
  },
  product: {
    select: {
      id: true,
      title: true,
      price: true,
      images: true,
      category: true,
      brand: true,
      size: true,
      condition: true,
      status: true,
      availabilityStatus: true,
      sellerId: true,
    },
  },
  auction: {
    select: {
      id: true,
      status: true,
      startPrice: true,
      currentBid: true,
      minIncrement: true,
      startTime: true,
      endTime: true,
      sellerId: true,
      _count: { select: { bids: true } },
      product: {
        select: {
          id: true,
          title: true,
          price: true,
          images: true,
          category: true,
          sellerId: true,
        },
      },
    },
  },
  _count: {
    select: {
      views: true,
      reactions: true,
      replies: true,
    },
  },
  reactions: {
    select: {
      userId: true,
      emoji: true,
    },
  },
  ...(viewerId
    ? {
        views: {
          where: { viewerId },
          select: { id: true },
        },
      }
    : {}),
});

const formatStory = (story: any, viewerId?: string, viewerSellerId?: string | null) => {
  const author = formatPublicSeller(story.author);
  const reactionCounts: Record<string, number> = {};
  let myReaction: string | null = null;

  for (const r of story.reactions || []) {
    reactionCounts[r.emoji] = (reactionCounts[r.emoji] || 0) + 1;
    if (viewerId && r.userId === viewerId) {
      myReaction = r.emoji;
    }
  }

  const viewedByMe = Boolean(
    viewerId &&
      (story.authorId === viewerId ||
        (viewerSellerId && story.authorId === viewerSellerId) ||
        (Array.isArray(story.views) && story.views.length > 0))
  );

  const canManage = Boolean(
    viewerId &&
      (story.authorId === viewerId || (viewerSellerId && story.authorId === viewerSellerId))
  );

  return {
    id: story.id,
    authorId: story.authorId,
    storyType: story.storyType,
    caption: story.caption,
    sublabel: story.sublabel,
    mediaUrl: story.mediaUrl,
    backgroundStyle: story.backgroundStyle,
    productId: story.productId,
    auctionId: story.auctionId,
    ctaText: story.ctaText,
    ctaHref: story.ctaHref,
    expiresAt: story.expiresAt,
    createdAt: story.createdAt,
    author,
    product: story.product || null,
    auction: story.auction || null,
    viewsCount: story._count?.views ?? 0,
    reactionsCount: story._count?.reactions ?? 0,
    repliesCount: story._count?.replies ?? 0,
    reactionCounts,
    myReaction,
    viewedByMe,
    canManage,
  };
};

// GET /api/stories — Feed stories grouped by author (Facebook pattern)
router.get("/", optionalAuthenticate, async (req: Request, res: Response, next: NextFunction) => {
  try {
    await activateDueAuctions();
    await finalizeExpiredAuctions();

    const viewerId = req.user?.userId;
    const access = viewerId ? await getSellerAccessContext(viewerId) : null;
    const viewerSellerId = access?.sellerId ?? null;

    const rawStories = await prisma.story.findMany({
      where: {
        expiresAt: { gt: new Date() },
      },
      include: storyInclude(viewerId),
      orderBy: { createdAt: "asc" },
      take: 120,
    });

    const formatted = rawStories.map((s) => formatStory(s, viewerId, viewerSellerId));

    const groupMap = new Map<
      string,
      {
        authorId: string;
        author: ReturnType<typeof formatPublicSeller>;
        isOwnGroup: boolean;
        hasUnviewed: boolean;
        hasLiveAuction: boolean;
        hasDropPromo: boolean;
        latestAt: string;
        stories: ReturnType<typeof formatStory>[];
      }
    >();

    for (const st of formatted) {
      const existing = groupMap.get(st.authorId);
      const isLiveAuction =
        st.storyType === "AUCTION_PROMO" && st.auction?.status === "LIVE";
      const isDropPromo = st.storyType === "DROP_PROMO";

      if (!existing) {
        groupMap.set(st.authorId, {
          authorId: st.authorId,
          author: st.author!,
          isOwnGroup: Boolean(
            viewerId &&
              (st.authorId === viewerId ||
                (viewerSellerId && st.authorId === viewerSellerId))
          ),
          hasUnviewed: !st.viewedByMe,
          hasLiveAuction: isLiveAuction,
          hasDropPromo: isDropPromo,
          latestAt: new Date(st.createdAt).toISOString(),
          stories: [st],
        });
      } else {
        existing.stories.push(st);
        if (!st.viewedByMe) existing.hasUnviewed = true;
        if (isLiveAuction) existing.hasLiveAuction = true;
        if (isDropPromo) existing.hasDropPromo = true;
        if (new Date(st.createdAt).getTime() > new Date(existing.latestAt).getTime()) {
          existing.latestAt = new Date(st.createdAt).toISOString();
        }
      }
    }

    const groups = Array.from(groupMap.values()).sort((a, b) => {
      if (a.isOwnGroup !== b.isOwnGroup) return a.isOwnGroup ? -1 : 1;
      if (a.hasUnviewed !== b.hasUnviewed) return a.hasUnviewed ? -1 : 1;
      if (a.hasLiveAuction !== b.hasLiveAuction) return a.hasLiveAuction ? -1 : 1;
      return new Date(b.latestAt).getTime() - new Date(a.latestAt).getTime();
    });

    res.json({ success: true, data: groups, stories: formatted });
  } catch (err) {
    next(err);
  }
});

// POST /api/stories — Create PHOTO, TEXT, DROP_PROMO, or AUCTION_PROMO story
router.post(
  "/",
  authenticate,
  uploadStoryImage,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = createStorySchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          success: false,
          message: "Dữ liệu story không hợp lệ",
          errors: parsed.error.flatten().fieldErrors,
        });
        return;
      }

      const actorId = req.user!.userId;
      const access = await getSellerAccessContext(actorId);
      const data = parsed.data;
      const uploadFile = getStoryMediaUploadFile(req.files as StoryMediaUploadFiles | undefined);

      let uploadedUrl: string | undefined;
      if (uploadFile) {
        const up = await uploadToSupabase(uploadFile, "product-images", `stories/${actorId}`);
        if (up.publicUrl) uploadedUrl = up.publicUrl;
      }

      let authorId = actorId;
      let mediaUrl = uploadedUrl || data.mediaUrl || null;
      let caption = data.caption || null;
      let sublabel = data.sublabel || null;
      let backgroundStyle = data.backgroundStyle || null;
      let productId: string | null = null;
      let auctionId: string | null = null;
      let ctaText = data.ctaText || null;
      let ctaHref = data.ctaHref || null;

      if (data.storyType === "DROP_PROMO") {
        if (!data.productId) {
          res.status(400).json({ success: false, message: "Vui lòng chọn sản phẩm hoặc phiên Drop để quảng bá" });
          return;
        }
        const product = await prisma.product.findUnique({ where: { id: data.productId } });
        if (!product) {
          res.status(404).json({ success: false, message: "Không tìm thấy sản phẩm để quảng bá" });
          return;
        }
        const canPromote =
          req.user!.role === "ADMIN" ||
          product.sellerId === actorId ||
          Boolean(
            access?.sellerId === product.sellerId &&
              (access.isOwner || access.staffAccess?.permissions.includes("MANAGE_PRODUCTS"))
          );
        if (!canPromote) {
          res.status(403).json({ success: false, message: "Bạn không có quyền quảng bá sản phẩm của shop này" });
          return;
        }
        if (product.status === "REMOVED" || product.status === "SOLD") {
          res.status(400).json({ success: false, message: "Sản phẩm đã bán hoặc bị gỡ, không thể quảng bá" });
          return;
        }
        authorId = product.sellerId;
        productId = product.id;
        mediaUrl = mediaUrl || product.images[0] || null;
        caption = caption || product.title;
        sublabel =
          sublabel ||
          (product.availabilityStatus === "upcoming_drop" ? "UPCOMING DROP" : "DROP NOW");
        ctaText =
          ctaText ||
          (product.availabilityStatus === "upcoming_drop" ? "Xem Drop & Giữ chỗ" : "Xem & Giữ món ngay");
        ctaHref = ctaHref || `/shop?sellerId=${encodeURIComponent(product.sellerId)}`;
      } else if (data.storyType === "AUCTION_PROMO") {
        if (!data.auctionId) {
          res.status(400).json({ success: false, message: "Vui lòng chọn phiên đấu giá để quảng bá" });
          return;
        }
        const auction = await prisma.auction.findUnique({
          where: { id: data.auctionId },
          include: { product: true },
        });
        if (!auction) {
          res.status(404).json({ success: false, message: "Không tìm thấy phiên đấu giá" });
          return;
        }
        const canPromote =
          req.user!.role === "ADMIN" ||
          auction.sellerId === actorId ||
          Boolean(
            access?.sellerId === auction.sellerId &&
              (access.isOwner || access.staffAccess?.permissions.includes("MANAGE_AUCTIONS"))
          );
        if (!canPromote) {
          res.status(403).json({ success: false, message: "Bạn không có quyền quảng bá phiên đấu giá này" });
          return;
        }
        if (auction.status === "ENDED" || auction.status === "CANCELLED") {
          res.status(400).json({ success: false, message: "Chỉ có thể quảng bá phiên đấu giá LIVE hoặc UPCOMING" });
          return;
        }
        authorId = auction.sellerId;
        auctionId = auction.id;
        productId = auction.productId;
        mediaUrl = mediaUrl || auction.product?.images?.[0] || null;
        caption = caption || auction.product?.title || "Phiên đấu giá độc bản";
        sublabel = sublabel || (auction.status === "LIVE" ? "LIVE AUCTION" : "UPCOMING AUCTION");
        ctaText = ctaText || "Vào phòng đấu giá";
        ctaHref = ctaHref || `/auctions/live?id=${encodeURIComponent(auction.id)}`;
      } else if (data.storyType === "TEXT") {
        if (!caption) {
          res.status(400).json({ success: false, message: "Vui lòng nhập nội dung cho tin chữ" });
          return;
        }
        backgroundStyle = backgroundStyle || "terracotta";
        if (access?.isOwner) {
          authorId = access.sellerId;
        }
      } else {
        if (!mediaUrl) {
          res.status(400).json({ success: false, message: "Vui lòng tải ảnh lên hoặc chọn URL ảnh cho tin" });
          return;
        }
        if (access?.isOwner) {
          authorId = access.sellerId;
        }
      }

      const created = await prisma.story.create({
        data: {
          authorId,
          storyType: data.storyType,
          caption,
          sublabel,
          mediaUrl,
          backgroundStyle,
          productId,
          auctionId,
          ctaText,
          ctaHref,
          expiresAt: new Date(Date.now() + STORY_DURATION_MS),
        },
        include: storyInclude(actorId),
      });

      res.status(201).json({
        success: true,
        data: formatStory(created, actorId, access?.sellerId ?? null),
      });
    } catch (err) {
      next(err);
    }
  }
);

// POST /api/stories/:id/view — Mark story viewed
router.post("/:id/view", authenticate, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const storyId = String(req.params.id);
    const viewerId = req.user!.userId;

    const story = await prisma.story.findUnique({ where: { id: storyId }, select: { id: true } });
    if (!story) {
      res.status(404).json({ success: false, message: "Story không tồn tại" });
      return;
    }

    await prisma.storyView.upsert({
      where: { storyId_viewerId: { storyId, viewerId } },
      create: { storyId, viewerId },
      update: { viewedAt: new Date() },
    });

    const viewsCount = await prisma.storyView.count({ where: { storyId } });
    res.json({ success: true, viewsCount });
  } catch (err) {
    next(err);
  }
});

// POST /api/stories/:id/react — Set/remove emoji reaction
router.post("/:id/react", authenticate, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const storyId = String(req.params.id);
    const userId = req.user!.userId;
    const parsed = reactSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, message: "Emoji cảm xúc không hợp lệ" });
      return;
    }

    const story = await prisma.story.findUnique({ where: { id: storyId }, select: { id: true } });
    if (!story) {
      res.status(404).json({ success: false, message: "Story không tồn tại" });
      return;
    }

    if (parsed.data.emoji === null) {
      await prisma.storyReaction.deleteMany({ where: { storyId, userId } });
    } else {
      await prisma.storyReaction.upsert({
        where: { storyId_userId: { storyId, userId } },
        create: { storyId, userId, emoji: parsed.data.emoji },
        update: { emoji: parsed.data.emoji },
      });
    }

    const reactions = await prisma.storyReaction.findMany({
      where: { storyId },
      select: { emoji: true },
    });
    const reactionCounts: Record<string, number> = {};
    for (const r of reactions) {
      reactionCounts[r.emoji] = (reactionCounts[r.emoji] || 0) + 1;
    }

    res.json({
      success: true,
      myReaction: parsed.data.emoji,
      reactionsCount: reactions.length,
      reactionCounts,
    });
  } catch (err) {
    next(err);
  }
});

// POST /api/stories/:id/reply — Send reply message to story
router.post("/:id/reply", authenticate, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const storyId = String(req.params.id);
    const senderId = req.user!.userId;
    const parsed = replySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, message: parsed.error.issues[0]?.message || "Nội dung không hợp lệ" });
      return;
    }

    const story = await prisma.story.findUnique({ where: { id: storyId }, select: { id: true } });
    if (!story) {
      res.status(404).json({ success: false, message: "Story không tồn tại" });
      return;
    }

    const reply = await prisma.storyReply.create({
      data: {
        storyId,
        senderId,
        message: parsed.data.message,
      },
      include: {
        sender: { select: { id: true, name: true, avatar: true } },
      },
    });

    res.status(201).json({ success: true, data: reply });
  } catch (err) {
    next(err);
  }
});

// GET /api/stories/:id/insights — Viewers, reactions & replies (owner / staff)
router.get("/:id/insights", authenticate, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const storyId = String(req.params.id);
    const actorId = req.user!.userId;
    const access = await getSellerAccessContext(actorId);

    const story = await prisma.story.findUnique({
      where: { id: storyId },
      select: { id: true, authorId: true },
    });
    if (!story) {
      res.status(404).json({ success: false, message: "Story không tồn tại" });
      return;
    }

    const allowed =
      req.user!.role === "ADMIN" ||
      story.authorId === actorId ||
      Boolean(access?.sellerId === story.authorId);
    if (!allowed) {
      res.status(403).json({ success: false, message: "Chỉ chủ tin mới xem được danh sách người xem" });
      return;
    }

    const [views, reactions, replies] = await Promise.all([
      prisma.storyView.findMany({
        where: { storyId },
        include: { viewer: { select: { id: true, name: true, avatar: true } } },
        orderBy: { viewedAt: "desc" },
      }),
      prisma.storyReaction.findMany({
        where: { storyId },
        include: { user: { select: { id: true, name: true, avatar: true } } },
        orderBy: { createdAt: "desc" },
      }),
      prisma.storyReply.findMany({
        where: { storyId },
        include: { sender: { select: { id: true, name: true, avatar: true } } },
        orderBy: { createdAt: "desc" },
      }),
    ]);

    const reactionByUser = new Map(reactions.map((r) => [r.userId, r.emoji]));
    const viewers = views.map((v) => ({
      id: v.viewer.id,
      name: v.viewer.name,
      avatar: v.viewer.avatar,
      viewedAt: v.viewedAt,
      emoji: reactionByUser.get(v.viewer.id) || null,
    }));

    // Also include users who reacted without a recorded view row
    for (const r of reactions) {
      if (!viewers.some((v) => v.id === r.userId)) {
        viewers.push({
          id: r.user.id,
          name: r.user.name,
          avatar: r.user.avatar,
          viewedAt: r.createdAt,
          emoji: r.emoji,
        });
      }
    }

    res.json({
      success: true,
      data: {
        viewsCount: viewers.length,
        viewers,
        replies,
      },
    });
  } catch (err) {
    next(err);
  }
});

// DELETE /api/stories/:id — Delete own story
router.delete("/:id", authenticate, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const storyId = String(req.params.id);
    const actorId = req.user!.userId;
    const access = await getSellerAccessContext(actorId);

    const story = await prisma.story.findUnique({
      where: { id: storyId },
      select: { id: true, authorId: true },
    });
    if (!story) {
      res.status(404).json({ success: false, message: "Story không tồn tại" });
      return;
    }

    const allowed =
      req.user!.role === "ADMIN" ||
      story.authorId === actorId ||
      Boolean(access?.sellerId === story.authorId);
    if (!allowed) {
      res.status(403).json({ success: false, message: "Không có quyền xóa story này" });
      return;
    }

    await prisma.story.delete({ where: { id: storyId } });
    res.json({ success: true, message: "Đã xóa story" });
  } catch (err) {
    next(err);
  }
});

export default router;
