import { Router, Request, Response, NextFunction } from "express";
import { z } from "zod";
import { Prisma } from "@prisma/client";
import { authenticate, optionalAuthenticate } from "../middleware/auth.middleware";
import { getStoryImageFile, uploadStoryImage } from "../middleware/upload.middleware";
import { prisma } from "../lib/prisma";
import { removeSupabaseObjects, uploadToSupabase } from "../lib/supabase-storage";

const router = Router();

const STORY_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_ACTIVE_STORIES_PER_USER = 20;
const REACTION_EMOJIS = ["❤️", "🔥", "👏", "😮", "💎"];

const createStorySchema = z.object({
  storyType: z.enum(["PHOTO", "TEXT", "DROP_PROMO", "AUCTION_PROMO"]),
  caption: z.string().trim().max(500, "Nội dung tối đa 500 ký tự").optional(),
  sublabel: z.string().trim().max(120, "Phụ đề tối đa 120 ký tự").optional(),
  mediaUrl: z.string().trim().max(1000).optional(),
  backgroundStyle: z.string().trim().max(40).optional(),
  productId: z.string().trim().min(1).optional(),
  auctionId: z.string().trim().min(1).optional(),
  ctaText: z.string().trim().max(40, "Chữ nút tối đa 40 ký tự").optional(),
});

const storyInclude = (viewerId?: string) =>
  ({
    author: { select: { id: true, name: true, avatar: true, isVerified: true, sellerProfile: { select: { shopName: true } } } },
    product: {
      select: { id: true, title: true, price: true, images: true, category: true, brand: true, size: true, condition: true, status: true, availabilityStatus: true, sellerId: true },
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
        product: { select: { id: true, title: true, price: true, images: true, category: true, sellerId: true } },
      },
    },
    reactions: { select: { emoji: true, userId: true } },
    views: viewerId ? { where: { viewerId }, select: { id: true } } : { take: 0, select: { id: true } },
    _count: { select: { views: true, reactions: true, replies: true } },
  }) satisfies Prisma.StoryInclude;

type StoryRow = Prisma.StoryGetPayload<{ include: ReturnType<typeof storyInclude> }>;

const formatStory = (story: StoryRow, viewer?: { id: string; role: string }) => {
  const reactionCounts: Record<string, number> = {};
  for (const reaction of story.reactions) reactionCounts[reaction.emoji] = (reactionCounts[reaction.emoji] ?? 0) + 1;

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
    author: {
      id: story.author.id,
      name: story.author.name,
      shopName: story.author.sellerProfile?.shopName ?? null,
      avatar: story.author.avatar,
      isVerified: false,
      isPremium: false,
    },
    product: story.product,
    auction: story.auction,
    viewsCount: story._count.views,
    reactionsCount: story._count.reactions,
    repliesCount: story._count.replies,
    reactionCounts,
    myReaction: viewer ? story.reactions.find((reaction) => reaction.userId === viewer.id)?.emoji ?? null : null,
    viewedByMe: viewer ? story.views.length > 0 : false,
    canManage: Boolean(viewer && (viewer.id === story.authorId || viewer.role === "ADMIN")),
  };
};

const findActiveStory = (id: string) =>
  prisma.story.findFirst({ where: { id, expiresAt: { gt: new Date() } } });

// Danh sách tin còn hạn, gom theo người đăng. Nhóm của chính mình lên đầu, rồi nhóm có tin chưa xem, rồi mới nhất.
router.get("/", optionalAuthenticate, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const viewer = req.user ? { id: req.user.userId, role: req.user.role } : undefined;
    const stories = await prisma.story.findMany({
      where: { expiresAt: { gt: new Date() }, author: { isBanned: false } },
      include: storyInclude(viewer?.id),
      orderBy: { createdAt: "asc" },
      take: 300,
    });

    const groups = new Map<string, ReturnType<typeof formatStory>[]>();
    for (const story of stories) {
      const list = groups.get(story.authorId) ?? [];
      list.push(formatStory(story, viewer));
      groups.set(story.authorId, list);
    }

    const result = [...groups.entries()].map(([authorId, items]) => ({
      authorId,
      author: items[0].author,
      isOwnGroup: viewer?.id === authorId,
      hasUnviewed: items.some((item) => !item.viewedByMe),
      hasLiveAuction: items.some((item) => item.auction?.status === "LIVE"),
      hasDropPromo: items.some((item) => item.storyType === "DROP_PROMO"),
      latestAt: items[items.length - 1].createdAt,
      stories: items,
    }));

    result.sort((a, b) => {
      if (a.isOwnGroup !== b.isOwnGroup) return a.isOwnGroup ? -1 : 1;
      if (a.hasUnviewed !== b.hasUnviewed) return a.hasUnviewed ? -1 : 1;
      return new Date(b.latestAt).getTime() - new Date(a.latestAt).getTime();
    });

    res.json({ success: true, data: result });
  } catch (err) {
    next(err);
  }
});

router.post("/", authenticate, uploadStoryImage, async (req: Request, res: Response, next: NextFunction) => {
  const uploadedPaths: string[] = [];
  try {
    const parsed = createStorySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, message: "Validation error", errors: parsed.error.flatten().fieldErrors });
      return;
    }
    const data = parsed.data;
    const userId = req.user!.userId;
    const isAdmin = req.user!.role === "ADMIN";

    const active = await prisma.story.count({ where: { authorId: userId, expiresAt: { gt: new Date() } } });
    if (active >= MAX_ACTIVE_STORIES_PER_USER) {
      res.status(429).json({ success: false, message: `Bạn đang có ${MAX_ACTIVE_STORIES_PER_USER} tin còn hạn. Hãy xoá bớt hoặc chờ tin hết hạn.` });
      return;
    }

    let mediaUrl: string | null = data.mediaUrl || null;
    let ctaHref: string | null = null;
    let productId: string | null = null;
    let auctionId: string | null = null;

    if (data.storyType === "TEXT" && !data.caption) {
      res.status(400).json({ success: false, message: "Vui lòng nhập nội dung tin chữ." });
      return;
    }

    if (data.storyType === "DROP_PROMO") {
      const product = data.productId ? await prisma.product.findUnique({ where: { id: data.productId } }) : null;
      if (!product || (!isAdmin && product.sellerId !== userId)) {
        res.status(403).json({ success: false, message: "Bạn chỉ quảng bá được món đồ của chính mình." });
        return;
      }
      productId = product.id;
      ctaHref = `/products/${product.id}`;
      mediaUrl = mediaUrl || product.images[0] || null;
    }

    if (data.storyType === "AUCTION_PROMO") {
      const auction = data.auctionId ? await prisma.auction.findUnique({ where: { id: data.auctionId }, include: { product: { select: { images: true } } } }) : null;
      if (!auction || (!isAdmin && auction.sellerId !== userId)) {
        res.status(403).json({ success: false, message: "Bạn chỉ quảng bá được phiên đấu giá của chính mình." });
        return;
      }
      auctionId = auction.id;
      ctaHref = `/auctions/live?id=${encodeURIComponent(auction.id)}`;
      mediaUrl = mediaUrl || auction.product?.images?.[0] || null;
    }

    const file = getStoryImageFile(req.files as Partial<Record<"image", Express.Multer.File[]>> | undefined);
    if (file) {
      const uploaded = await uploadToSupabase(file, "product-images", "stories");
      uploadedPaths.push(uploaded.path);
      mediaUrl = uploaded.publicUrl || uploaded.path;
    }

    if (data.storyType === "PHOTO" && !mediaUrl) {
      res.status(400).json({ success: false, message: "Vui lòng chọn ảnh cho tin." });
      return;
    }

    const story = await prisma.story.create({
      data: {
        authorId: userId,
        storyType: data.storyType,
        caption: data.caption || null,
        sublabel: data.sublabel || null,
        mediaUrl,
        backgroundStyle: data.storyType === "TEXT" ? data.backgroundStyle || "terracotta" : null,
        productId,
        auctionId,
        ctaText: data.ctaText || null,
        ctaHref,
        expiresAt: new Date(Date.now() + STORY_TTL_MS),
      },
      include: storyInclude(userId),
    });

    res.status(201).json({ success: true, data: formatStory(story, { id: userId, role: req.user!.role }) });
  } catch (err) {
    await removeSupabaseObjects("product-images", uploadedPaths);
    next(err);
  }
});

// Ghi nhận đã xem (không tính lượt xem của chính chủ).
router.post("/:id/view", authenticate, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const story = await findActiveStory(String(req.params.id));
    if (!story) {
      res.status(404).json({ success: false, message: "Tin không còn hoặc đã hết hạn" });
      return;
    }
    if (story.authorId !== req.user!.userId) {
      await prisma.storyView.upsert({
        where: { storyId_viewerId: { storyId: story.id, viewerId: req.user!.userId } },
        create: { storyId: story.id, viewerId: req.user!.userId },
        update: {},
      });
    }
    res.json({ success: true });
  } catch (err) {
    next(err);
  }
});

// Thả cảm xúc; emoji null là bỏ cảm xúc. Mỗi người một cảm xúc cho mỗi tin.
router.post("/:id/react", authenticate, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const parsed = z.object({ emoji: z.string().nullable() }).safeParse(req.body);
    if (!parsed.success || (parsed.data.emoji !== null && !REACTION_EMOJIS.includes(parsed.data.emoji))) {
      res.status(400).json({ success: false, message: "Cảm xúc không hợp lệ" });
      return;
    }
    const story = await findActiveStory(String(req.params.id));
    if (!story) {
      res.status(404).json({ success: false, message: "Tin không còn hoặc đã hết hạn" });
      return;
    }

    const userId = req.user!.userId;
    const key = { storyId_userId: { storyId: story.id, userId } };
    if (parsed.data.emoji === null) {
      await prisma.storyReaction.deleteMany({ where: { storyId: story.id, userId } });
    } else {
      await prisma.storyReaction.upsert({
        where: key,
        create: { storyId: story.id, userId, emoji: parsed.data.emoji },
        update: { emoji: parsed.data.emoji },
      });
    }

    const reactions = await prisma.storyReaction.findMany({ where: { storyId: story.id }, select: { emoji: true } });
    const reactionCounts: Record<string, number> = {};
    for (const reaction of reactions) reactionCounts[reaction.emoji] = (reactionCounts[reaction.emoji] ?? 0) + 1;

    res.json({ success: true, myReaction: parsed.data.emoji, reactionsCount: reactions.length, reactionCounts });
  } catch (err) {
    next(err);
  }
});

// Trả lời tin: chủ tin xem trong thống kê. Không tự trả lời tin của mình.
router.post("/:id/reply", authenticate, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const parsed = z.object({ message: z.string().trim().min(1, "Nhập nội dung").max(500, "Tối đa 500 ký tự") }).safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, message: "Validation error", errors: parsed.error.flatten().fieldErrors });
      return;
    }
    const story = await findActiveStory(String(req.params.id));
    if (!story) {
      res.status(404).json({ success: false, message: "Tin không còn hoặc đã hết hạn" });
      return;
    }
    if (story.authorId === req.user!.userId) {
      res.status(400).json({ success: false, message: "Bạn không thể trả lời tin của chính mình" });
      return;
    }

    const recent = await prisma.storyReply.count({
      where: { senderId: req.user!.userId, createdAt: { gt: new Date(Date.now() - 60 * 1000) } },
    });
    if (recent >= 10) {
      res.status(429).json({ success: false, message: "Bạn gửi quá nhanh, vui lòng thử lại sau ít phút." });
      return;
    }

    const reply = await prisma.storyReply.create({ data: { storyId: story.id, senderId: req.user!.userId, message: parsed.data.message } });
    res.status(201).json({ success: true, data: { id: reply.id } });
  } catch (err) {
    next(err);
  }
});

// Thống kê cho chủ tin: ai đã xem, cảm xúc của họ, các phản hồi.
router.get("/:id/insights", authenticate, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const story = await prisma.story.findUnique({ where: { id: String(req.params.id) } });
    if (!story) {
      res.status(404).json({ success: false, message: "Tin không tồn tại" });
      return;
    }
    if (story.authorId !== req.user!.userId && req.user!.role !== "ADMIN") {
      res.status(403).json({ success: false, message: "Chỉ chủ tin mới xem được thống kê" });
      return;
    }

    const [views, reactions, replies] = await Promise.all([
      prisma.storyView.findMany({
        where: { storyId: story.id },
        orderBy: { viewedAt: "desc" },
        take: 200,
        include: { viewer: { select: { id: true, name: true, avatar: true } } },
      }),
      prisma.storyReaction.findMany({ where: { storyId: story.id }, select: { userId: true, emoji: true } }),
      prisma.storyReply.findMany({
        where: { storyId: story.id },
        orderBy: { createdAt: "desc" },
        take: 200,
        include: { sender: { select: { id: true, name: true, avatar: true } } },
      }),
    ]);

    const emojiByUser = new Map(reactions.map((reaction) => [reaction.userId, reaction.emoji]));
    res.json({
      success: true,
      data: {
        viewers: views.map((view) => ({
          id: view.viewer.id,
          name: view.viewer.name,
          avatar: view.viewer.avatar,
          viewedAt: view.viewedAt,
          emoji: emojiByUser.get(view.viewer.id) ?? null,
        })),
        replies: replies.map((reply) => ({ id: reply.id, message: reply.message, createdAt: reply.createdAt, sender: reply.sender })),
      },
    });
  } catch (err) {
    next(err);
  }
});

router.delete("/:id", authenticate, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const story = await prisma.story.findUnique({ where: { id: String(req.params.id) } });
    if (!story) {
      res.status(404).json({ success: false, message: "Tin không tồn tại" });
      return;
    }
    if (story.authorId !== req.user!.userId && req.user!.role !== "ADMIN") {
      res.status(403).json({ success: false, message: "Bạn không có quyền xoá tin này" });
      return;
    }
    await prisma.story.delete({ where: { id: story.id } });
    res.json({ success: true, message: "Đã xoá tin" });
  } catch (err) {
    next(err);
  }
});

export default router;
