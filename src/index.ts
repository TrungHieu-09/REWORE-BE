import "dotenv/config";
import express from "express";
import cors from "cors";
import path from "path";
import swaggerUi from "swagger-ui-express";
import { LOCAL_UPLOAD_ROOT } from "./lib/supabase-storage";
import { swaggerSpec } from "./swagger/swagger";

// Routes
import authRoutes from "./routes/auth.routes";
import usersRoutes from "./routes/users.routes";
import productsRoutes from "./routes/products.routes";
import auctionsRoutes from "./routes/auctions.routes";
import bidsRoutes from "./routes/bids.routes";
import ordersRoutes from "./routes/orders.routes";
import wishlistRoutes from "./routes/wishlist.routes";
import cartRoutes from "./routes/cart.routes";
import reportsRoutes from "./routes/reports.routes";
import adminRoutes from "./routes/admin.routes";
import sellerRoutes from "./routes/seller.routes";
import storiesRoutes from "./routes/stories.routes";
import holdsRoutes from "./routes/holds.routes";
import conversationsRoutes from "./routes/conversations.routes";
import feedbackRoutes from "./routes/feedback.routes";
import { startPendingRegistrationCleanupJob } from "./lib/pending-registration-cleanup";
import { startAuctionCloserJob } from "./lib/auction-closer";
import { startOrderMaintenanceJob } from "./lib/order-maintenance";
import webhooksRoutes from "./routes/webhooks.routes";
import walletRoutes from "./routes/wallet.routes";
import notificationRoutes from "./routes/notifications.routes";
import cronRoutes from "./routes/cron.routes";

// Middleware
import { errorHandler } from "./middleware/error.middleware";

const app = express();
const PORT = process.env.PORT || 3001;

// ─── Core Middleware ───────────────────────────────────────────────────────────
const defaultCorsOrigins = ["http://localhost:3000", "https://reworesocial.vercel.app"];
const configuredCorsOrigins = (process.env.CLIENT_URL || "")
  .split(",")
  .map((origin) => origin.trim().replace(/\/+$/, ""))
  .filter(Boolean);
const allowedCorsOrigins = new Set([...defaultCorsOrigins, ...configuredCorsOrigins]);
const vercelPreviewOriginPattern = /^https:\/\/reworesocial(?:-[a-z0-9-]+)?\.vercel\.app$/i;

app.use(
  cors({
    origin: (origin, callback) => {
      if (!origin) {
        callback(null, true);
        return;
      }

      const normalizedOrigin = origin.replace(/\/+$/, "");
      if (
        allowedCorsOrigins.has(normalizedOrigin) ||
        vercelPreviewOriginPattern.test(normalizedOrigin)
      ) {
        callback(null, true);
        return;
      }

      callback(new Error(`Origin ${origin} is not allowed by CORS`));
    },
    credentials: true,
  })
);
app.use(express.json({ limit: "10mb" }));
app.use(express.urlencoded({ extended: true }));

if (process.env.NODE_ENV !== "production") {
  app.use("/api/auth", (req, _res, next) => {
    console.log(`[AUTH REQUEST] ${req.method} ${req.originalUrl}`);
    next();
  });
}

// Ảnh tải lên khi chạy dev mà chưa cấu hình Supabase (chỉ thư mục product-images được phục vụ công khai).
app.use("/uploads/product-images", express.static(path.join(LOCAL_UPLOAD_ROOT, "product-images")));

// ─── Swagger UI ────────────────────────────────────────────────────────────────
app.use(
  "/api-docs",
  swaggerUi.serve,
  swaggerUi.setup(swaggerSpec, {
    customCss: `
      .swagger-ui .topbar { background-color: #974226; }
      .swagger-ui .topbar-wrapper img { content: url('https://via.placeholder.com/120x40?text=REWORE'); }
      .swagger-ui .info .title { color: #231a11; }
    `,
    customSiteTitle: "REWORE API Docs",
    swaggerOptions: {
      persistAuthorization: true,
    },
  })
);

// Redirect /api-docs (no trailing slash) handled above, also expose JSON spec
app.get("/api-docs.json", (_req, res) => {
  res.setHeader("Content-Type", "application/json");
  res.send(swaggerSpec);
});

// ─── Health Check ──────────────────────────────────────────────────────────────
/**
 * @openapi
 * /health:
 *   get:
 *     tags: [Health]
 *     summary: Health check
 *     responses:
 *       200:
 *         description: Server is running
 */
app.get("/health", (_req, res) => {
  res.json({ status: "ok", timestamp: new Date().toISOString() });
});

// ─── API Routes ────────────────────────────────────────────────────────────────
app.use("/api/auth", authRoutes);
app.use("/api/users", usersRoutes);
app.use("/api/products", productsRoutes);
app.use("/api/auctions", auctionsRoutes);
app.use("/api/bids", bidsRoutes);
app.use("/api/orders", ordersRoutes);
app.use("/api/wishlist", wishlistRoutes);
app.use("/api/cart", cartRoutes);
app.use("/api/holds", holdsRoutes);
app.use("/api/webhooks", webhooksRoutes);
app.use("/api/stories", storiesRoutes);
app.use("/api/wallet", walletRoutes);
app.use("/api/notifications", notificationRoutes);
app.use("/api/cron", cronRoutes);
app.use("/api/conversations", conversationsRoutes);
app.use("/api/reports", reportsRoutes);
app.use("/api/seller", sellerRoutes);
app.use("/api/feedback", feedbackRoutes);
app.use("/admin", adminRoutes);
app.use("/api/admin", adminRoutes);

// ─── 404 Handler ──────────────────────────────────────────────────────────────
app.use((_req, res) => {
  res.status(404).json({ success: false, message: "Route not found" });
});

// ─── Global Error Handler ─────────────────────────────────────────────────────
app.use(errorHandler);

// ─── Start Server ─────────────────────────────────────────────────────────────
// Trên Vercel (serverless) không có tiến trình chạy liên tục: app được export làm handler,
// còn việc định kỳ chạy qua GET /api/cron/tick. Chạy máy thường / Render thì listen + setInterval như cũ.
if (!process.env.VERCEL) {
  startPendingRegistrationCleanupJob();
  startAuctionCloserJob();
  startOrderMaintenanceJob();

  app.listen(PORT, () => {
    console.log(`\n🚀 REWORE Server running on http://localhost:${PORT}`);
    console.log(`📚 Swagger UI available at http://localhost:${PORT}/api-docs\n`);
  });
}

export default app;
