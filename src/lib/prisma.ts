import "dotenv/config";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from ".prisma/client";

const sanitizeConnectionString = (raw?: string): string => {
  if (!raw) return "";
  let value = raw.trim();
  if (/^(DATABASE_URL|DIRECT_URL)\s*=/i.test(value)) {
    value = value.replace(/^(DATABASE_URL|DIRECT_URL)\s*=/i, "").trim();
  }
  while (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    value = value.slice(1, -1).trim();
  }
  return value;
};

const connectionString =
  sanitizeConnectionString(process.env.DATABASE_URL) ||
  sanitizeConnectionString(process.env.DIRECT_URL);

if (!connectionString) {
  throw new Error("DATABASE_URL or DIRECT_URL is required");
}

try {
  const parsed = new URL(connectionString);
  console.log(`[PRISMA] Connecting DB host=${parsed.hostname} port=${parsed.port || "5432"}`);
} catch {
  console.warn("[PRISMA] Invalid DB connection string format");
}

const isSupabaseHost = /supabase\.(co|com)/i.test(connectionString);
const hasSslMode = /[?&]sslmode=/i.test(connectionString);

// Serverless (Vercel): mỗi lần gọi có thể là tiến trình mới nên giữ ít kết nối.
const adapter = new PrismaPg({
  connectionString,
  ...(process.env.VERCEL ? { max: 3 } : {}),
  ...(isSupabaseHost && !hasSslMode ? { ssl: { rejectUnauthorized: false } } : {}),
});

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
