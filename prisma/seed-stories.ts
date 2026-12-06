import "dotenv/config";
import { prisma } from "../src/lib/prisma";

async function seedStories() {
  const existing = await prisma.story.count({ where: { expiresAt: { gt: new Date() } } });
  if (existing > 0) {
    console.log(`Stories already seeded (${existing} active stories).`);
    return;
  }

  const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);

  const [drops, liveAuctions, activeProducts] = await Promise.all([
    prisma.product.findMany({
      where: { status: "ACTIVE", availabilityStatus: "upcoming_drop" },
      include: { seller: { include: { sellerProfile: true } } },
      take: 4,
      orderBy: { createdAt: "desc" },
    }),
    prisma.auction.findMany({
      where: { status: { in: ["LIVE", "UPCOMING"] } },
      include: { product: true, seller: { include: { sellerProfile: true } } },
      take: 4,
      orderBy: { createdAt: "desc" },
    }),
    prisma.product.findMany({
      where: { status: "ACTIVE", availabilityStatus: "available" },
      include: { seller: { include: { sellerProfile: true } } },
      take: 4,
      orderBy: { createdAt: "desc" },
    }),
  ]);

  const toCreate: Parameters<typeof prisma.story.create>[0]["data"][] = [];

  for (const d of drops) {
    if (!d.images[0]) continue;
    toCreate.push({
      authorId: d.sellerId,
      storyType: "DROP_PROMO",
      caption: d.title,
      sublabel: "UPCOMING DROP",
      mediaUrl: d.images[0],
      productId: d.id,
      ctaText: "Xem Drop & Giữ chỗ",
      ctaHref: `/shop?sellerId=${encodeURIComponent(d.sellerId)}`,
      expiresAt,
    });
  }

  for (const a of liveAuctions) {
    if (!a.product?.images?.[0]) continue;
    toCreate.push({
      authorId: a.sellerId,
      storyType: "AUCTION_PROMO",
      caption: a.product.title,
      sublabel: a.status === "LIVE" ? "LIVE AUCTION" : "UPCOMING AUCTION",
      mediaUrl: a.product.images[0],
      productId: a.productId,
      auctionId: a.id,
      ctaText: "Vào phòng đấu giá",
      ctaHref: `/auctions/live?id=${encodeURIComponent(a.id)}`,
      expiresAt,
    });
  }

  for (const p of activeProducts) {
    if (!p.images[0]) continue;
    toCreate.push({
      authorId: p.sellerId,
      storyType: "DROP_PROMO",
      caption: `New Pick: ${p.title}`,
      sublabel: "CURATED PICK",
      mediaUrl: p.images[0],
      productId: p.id,
      ctaText: "Xem & Giữ món",
      ctaHref: `/shop?sellerId=${encodeURIComponent(p.sellerId)}`,
      expiresAt,
    });
  }

  for (const data of toCreate) {
    await prisma.story.create({ data });
  }

  console.log(`Seeded ${toCreate.length} active stories from real DB products & auctions.`);
}

seedStories()
  .catch((err) => {
    console.error("Failed seeding stories:", err);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
