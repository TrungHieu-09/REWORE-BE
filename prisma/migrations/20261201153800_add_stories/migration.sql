DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'StoryType') THEN
        CREATE TYPE "StoryType" AS ENUM ('PHOTO', 'TEXT', 'DROP_PROMO', 'AUCTION_PROMO');
    END IF;
END
$$;

CREATE TABLE IF NOT EXISTS "stories" (
    "id" TEXT NOT NULL,
    "author_id" TEXT NOT NULL,
    "story_type" "StoryType" NOT NULL DEFAULT 'PHOTO',
    "caption" TEXT,
    "sublabel" TEXT,
    "media_url" TEXT,
    "background_style" TEXT,
    "product_id" TEXT,
    "auction_id" TEXT,
    "cta_text" TEXT,
    "cta_href" TEXT,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "stories_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "story_views" (
    "id" TEXT NOT NULL,
    "story_id" TEXT NOT NULL,
    "viewer_id" TEXT NOT NULL,
    "viewed_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "story_views_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "story_reactions" (
    "id" TEXT NOT NULL,
    "story_id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "emoji" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "story_reactions_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "story_replies" (
    "id" TEXT NOT NULL,
    "story_id" TEXT NOT NULL,
    "sender_id" TEXT NOT NULL,
    "message" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "story_replies_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "stories_author_id_expires_at_idx" ON "stories"("author_id", "expires_at");
CREATE INDEX IF NOT EXISTS "stories_expires_at_idx" ON "stories"("expires_at");
CREATE UNIQUE INDEX IF NOT EXISTS "story_views_story_id_viewer_id_key" ON "story_views"("story_id", "viewer_id");
CREATE INDEX IF NOT EXISTS "story_views_viewer_id_idx" ON "story_views"("viewer_id");
CREATE UNIQUE INDEX IF NOT EXISTS "story_reactions_story_id_user_id_key" ON "story_reactions"("story_id", "user_id");
CREATE INDEX IF NOT EXISTS "story_replies_story_id_idx" ON "story_replies"("story_id");

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'stories_author_id_fkey') THEN
        ALTER TABLE "stories" ADD CONSTRAINT "stories_author_id_fkey" FOREIGN KEY ("author_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'stories_product_id_fkey') THEN
        ALTER TABLE "stories" ADD CONSTRAINT "stories_product_id_fkey" FOREIGN KEY ("product_id") REFERENCES "products"("id") ON DELETE SET NULL ON UPDATE CASCADE;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'stories_auction_id_fkey') THEN
        ALTER TABLE "stories" ADD CONSTRAINT "stories_auction_id_fkey" FOREIGN KEY ("auction_id") REFERENCES "auctions"("id") ON DELETE SET NULL ON UPDATE CASCADE;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'story_views_story_id_fkey') THEN
        ALTER TABLE "story_views" ADD CONSTRAINT "story_views_story_id_fkey" FOREIGN KEY ("story_id") REFERENCES "stories"("id") ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'story_views_viewer_id_fkey') THEN
        ALTER TABLE "story_views" ADD CONSTRAINT "story_views_viewer_id_fkey" FOREIGN KEY ("viewer_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'story_reactions_story_id_fkey') THEN
        ALTER TABLE "story_reactions" ADD CONSTRAINT "story_reactions_story_id_fkey" FOREIGN KEY ("story_id") REFERENCES "stories"("id") ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'story_reactions_user_id_fkey') THEN
        ALTER TABLE "story_reactions" ADD CONSTRAINT "story_reactions_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'story_replies_story_id_fkey') THEN
        ALTER TABLE "story_replies" ADD CONSTRAINT "story_replies_story_id_fkey" FOREIGN KEY ("story_id") REFERENCES "stories"("id") ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'story_replies_sender_id_fkey') THEN
        ALTER TABLE "story_replies" ADD CONSTRAINT "story_replies_sender_id_fkey" FOREIGN KEY ("sender_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;
END
$$;
