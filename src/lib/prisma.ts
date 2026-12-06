import "dotenv/config";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from ".prisma/client";

// Serverless (Vercel): mỗi lần gọi có thể là một tiến trình mới nên giữ ít kết nối; nên dùng URL qua pooler của Supabase (cổng 6543).
const isServerless = Boolean(process.env.VERCEL);
const connectionString = process.env.DIRECT_URL || process.env.DATABASE_URL;

if (!connectionString) {
  throw new Error("DIRECT_URL or DATABASE_URL is required");
}

const adapter = new PrismaPg(isServerless ? { connectionString, max: 3 } : { connectionString });

const globalForPrisma = globalThis as unknown as {
  prisma: PrismaClient | undefined;
};

export const prisma =
  globalForPrisma.prisma ??
  new PrismaClient({
    adapter,
    log: process.env.NODE_ENV === "development" ? ["error", "warn"] : ["error"],
  });

if (process.env.NODE_ENV !== "production") globalForPrisma.prisma = prisma;
