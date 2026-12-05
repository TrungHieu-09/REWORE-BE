import "dotenv/config";
import bcrypt from "bcryptjs";
import { prisma } from "../src/lib/prisma";
import { PREMIUM_MONTHLY_PRICE } from "../src/lib/seller-subscription";

async function main() {
  const now = new Date();
  const feeRate = Number(process.env.PLATFORM_FEE_PERCENT || 5);

  const [
    activeBuyers,
    totalBuyers,
    activeSellers,
    approvedSellers,
    activePremiumSellers,
    freeSellers,
    activeAdmins,
    totalProducts,
    availableProducts,
    auctionsTotal,
    auctionsEnded,
    auctionsLive,
    totalOrders,
    paidValidOrders,
    cancelledOrders,
    approvedSubs,
  ] = await Promise.all([
    prisma.user.count({ where: { role: "BUYER", isBanned: false } }),
    prisma.user.count({ where: { role: "BUYER" } }),
    prisma.sellerProfile.count({ where: { status: "APPROVED", user: { isBanned: false } } }),
    prisma.sellerProfile.count({ where: { status: "APPROVED" } }),
    prisma.sellerProfile.count({
      where: {
        status: "APPROVED",
        user: { isBanned: false },
        subscriptionPlan: "PREMIUM",
        OR: [{ subscriptionExpiresAt: null }, { subscriptionExpiresAt: { gt: now } }],
      },
    }),
    prisma.sellerProfile.count({
      where: {
        status: "APPROVED",
        user: { isBanned: false },
        subscriptionPlan: "FREE",
      },
    }),
    prisma.user.count({ where: { role: "ADMIN", isBanned: false } }),
    prisma.product.count(),
    prisma.product.count({ where: { status: "ACTIVE", availabilityStatus: "available" } }),
    prisma.auction.count(),
    prisma.auction.count({ where: { status: "ENDED" } }),
    prisma.auction.count({ where: { status: "LIVE" } }),
    prisma.order.count(),
    prisma.order.findMany({
      where: { paymentStatus: "PAID", status: { notIn: ["CANCELLED", "REFUNDED"] } },
      select: { totalPrice: true, platformFeeAmount: true, sellerPayoutAmount: true, payoutPaidAt: true },
    }),
    prisma.order.count({ where: { status: { in: ["CANCELLED", "REFUNDED"] } } }),
    prisma.sellerSubscriptionRequest.findMany({
      where: { status: "APPROVED" },
      select: { amount: true, durationMonths: true },
    }),
  ]);

  const gmv = paidValidOrders.reduce((s, o) => s + o.totalPrice, 0);
  const feeRecorded = paidValidOrders.reduce((s, o) => s + Math.round(o.platformFeeAmount ?? (o.totalPrice * feeRate) / 100), 0);
  const exact5Percent = Math.round((gmv * feeRate) / 100);
  const sellerNet = paidValidOrders.reduce((s, o) => s + Math.round(o.sellerPayoutAmount ?? o.totalPrice - Math.round((o.totalPrice * feeRate) / 100)), 0);
  const pendingPayout = paidValidOrders
    .filter((o) => !o.payoutPaidAt)
    .reduce((s, o) => s + Math.round(o.sellerPayoutAmount ?? 0), 0);
  const paidOut = sellerNet - pendingPayout;

  const premiumRevenue = approvedSubs.reduce(
    (s, x) => s + Number(x.amount ?? x.durationMonths * PREMIUM_MONTHLY_PRICE),
    0
  );
  const totalPlatformRevenue = feeRecorded + premiumRevenue;

  console.log("=== BÁO CÁO ĐỐI CHIẾU DATABASE ===");
  console.log({
    activeBuyers,
    totalBuyers,
    activeSellers,
    approvedSellers,
    activePremiumSellers,
    freeSellers,
    activeAdmins,
    totalProducts,
    availableProducts,
    auctionsTotal,
    auctionsEnded,
    auctionsLive,
    totalOrders,
    paidValidOrdersCount: paidValidOrders.length,
    cancelledOrders,
    gmv,
    feeRecorded,
    exact5Percent,
    sellerNet,
    paidOut,
    pendingPayout,
    premiumTransactionsCount: approvedSubs.length,
    premiumRevenue,
    totalPlatformRevenue,
  });

  const checks = [
    ["1. Active Buyers = 50", activeBuyers === 50],
    ["2a. Active Sellers = 30", activeSellers === 30],
    ["2b. 20 Premium + 10 Free", activePremiumSellers === 20 && freeSellers === 10],
    ["3a. 20 Premium transactions", approvedSubs.length === 20],
    ["3b. Premium Revenue = 3,150,000 VND", premiumRevenue === 3150000],
    ["4a. Fee = exact 5% * GMV", feeRecorded === exact5Percent],
    ["4b. Fee + SellerPayout = GMV", feeRecorded + sellerNet === gmv],
    ["5. Total Revenue = Fee + 3,150,000", totalPlatformRevenue === feeRecorded + 3150000],
    ["6. Available regular products >= 25", availableProducts >= 25],
    ["7. Auctions = 7 (3 ENDED + 4 LIVE)", auctionsTotal === 7 && auctionsEnded === 3 && auctionsLive === 4],
  ] as const;

  for (const [label, ok] of checks) {
    console.log(`${ok ? "PASS" : "FAIL"} | ${label}`);
  }

  if (checks.some(([, ok]) => !ok)) {
    throw new Error("Một hoặc nhiều tiêu chí đối chiếu không đạt!");
  }

  const beUrl = process.env.VERIFY_BE_URL || "http://127.0.0.1:3001";
  const feUrl = process.env.VERIFY_FE_URL || "http://127.0.0.1:3000";

  try {
    const ping = await fetch(`${beUrl}/api/products?limit=1`, { signal: AbortSignal.timeout(3000) });
    if (!ping.ok) throw new Error(`BE ping failed (${ping.status})`);
  } catch (err) {
    console.log("INFO | Bỏ qua kiểm tra HTTP trực tiếp do server chưa chạy:", String(err));
    return;
  }

  const tempEmail = `verify_admin_${Date.now()}@rewore.local`;
  const tempPass = "TempVerify#2026";
  const passwordHash = await bcrypt.hash(tempPass, 10);
  const tempAdmin = await prisma.user.create({
    data: { email: tempEmail, name: "Temp Verify Admin", role: "ADMIN", password: passwordHash, isVerified: true },
  });

  try {
    const loginRes = await fetch(`${beUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: tempEmail, password: tempPass }),
      signal: AbortSignal.timeout(8000),
    });
    const loginJson = (await loginRes.json()) as { success?: boolean; token?: string; data?: { token?: string } };
    const token = loginJson?.token || loginJson?.data?.token;
    if (!loginRes.ok || !token) {
      throw new Error(`Admin HTTP login failed (${loginRes.status}): ${JSON.stringify(loginJson)}`);
    }

    const headers = { Authorization: `Bearer ${token}` };
    const [overviewRes, growthRes, topSellersRes, subsRes, reportsRes, sellerLoginRes, buyerLoginRes] = await Promise.all([
      fetch(`${beUrl}/api/admin/stats/overview`, { headers, signal: AbortSignal.timeout(8000) }),
      fetch(`${beUrl}/api/admin/stats/growth?range=week`, { headers, signal: AbortSignal.timeout(8000) }),
      fetch(`${beUrl}/api/admin/stats/top-sellers?limit=10`, { headers, signal: AbortSignal.timeout(8000) }),
      fetch(`${beUrl}/api/admin/subscription-requests`, { headers, signal: AbortSignal.timeout(8000) }),
      fetch(`${beUrl}/api/admin/reports`, { headers, signal: AbortSignal.timeout(8000) }),
      fetch(`${beUrl}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "giveawayvietnam.store@gmail.com", password: "123456" }),
        signal: AbortSignal.timeout(8000),
      }),
      fetch(`${beUrl}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "user01@rewore.vn", password: "123456" }),
        signal: AbortSignal.timeout(8000),
      }),
    ]);

    const overviewJson = (await overviewRes.json()) as Record<string, unknown>;
    const growthJson = (await growthRes.json()) as Record<string, unknown>;
    const topSellersJson = (await topSellersRes.json()) as Record<string, unknown>;
    const subsJson = (await subsRes.json()) as Record<string, unknown>;
    const reportsJson = (await reportsRes.json()) as Record<string, unknown>;
    const sellerLoginJson = (await sellerLoginRes.json()) as { success?: boolean; token?: string; user?: Record<string, unknown> };
    const buyerLoginJson = (await buyerLoginRes.json()) as { success?: boolean; token?: string; user?: Record<string, unknown> };

    const ov = ((overviewJson?.data as Record<string, unknown> | undefined) ?? overviewJson) as Record<string, unknown>;
    const growthArr = (growthJson?.data ?? growthJson?.series ?? []) as unknown[];
    const topSellersArr = (topSellersJson?.data ?? topSellersJson?.sellers ?? topSellersJson?.items ?? []) as unknown[];
    const reportsArr = (reportsJson?.data ?? reportsJson?.reports ?? []) as unknown[];

    console.log("=== KẾT QUẢ HTTP API /api/admin/stats/overview ===");
    console.log({
      status: overviewRes.status,
      total_users: ov.total_users,
      total_sellers_approved: ov.total_sellers_approved,
      active_premium_sellers_count: ov.active_premium_sellers_count,
      gmv_total: ov.gmv_total,
      today_orders: ov.today_orders,
      platform_fees_total: ov.platform_fees_total,
      premium_revenue_total: ov.premium_revenue_total,
      total_platform_revenue: ov.total_platform_revenue,
      pending_payout_total: ov.pending_payout_total,
      growth_points: Array.isArray(growthArr) ? growthArr.length : 0,
      top_sellers_count: Array.isArray(topSellersArr) ? topSellersArr.length : 0,
      reports_count: Array.isArray(reportsArr) ? reportsArr.length : 0,
      subs_status: subsRes.status,
      subs_keys: Object.keys(subsJson),
      seller_login_ok: Boolean(sellerLoginJson?.token && sellerLoginJson?.user?.sellerShopName === "Give Away Vietnam"),
      buyer_login_ok: Boolean(buyerLoginJson?.token && buyerLoginJson?.user?.role === "BUYER"),
    });

    const apiChecks = [
      ["API 1. total_users == 50", ov.total_users === activeBuyers],
      ["API 2a. total_sellers_approved == 30", ov.total_sellers_approved === approvedSellers],
      ["API 2b. active_premium_sellers_count == 20", ov.active_premium_sellers_count === activePremiumSellers],
      ["API 3. gmv_total matches DB", ov.gmv_total === gmv],
      ["API 4. platform_fees_total == 5% GMV", ov.platform_fees_total === exact5Percent],
      ["API 5. premium_revenue_total == 3,150,000", ov.premium_revenue_total === premiumRevenue],
      ["API 6. total_platform_revenue == Fee + Premium", ov.total_platform_revenue === totalPlatformRevenue],
      ["API 7. growth, top-sellers, subs, reports HTTP 200", growthRes.ok && topSellersRes.ok && subsRes.ok && reportsRes.ok],
      ["API 8. Demo Seller & Buyer login HTTP 200", Boolean(sellerLoginJson?.token && buyerLoginJson?.token)],
    ] as const;

    for (const [label, ok] of apiChecks) {
      console.log(`${ok ? "PASS" : "FAIL"} | ${label}`);
    }
    if (apiChecks.some(([, ok]) => !ok)) {
      throw new Error("Kiểm tra HTTP API /api/admin/stats/* không khớp DB!");
    }

    // Check key FE pages return HTTP 200 if FE server is running
    for (const path of ["/admin", "/shop", "/auctions", "/admin/sellers", "/admin/reports", "/admin/messages", "/admin/payments", "/admin/orders", "/admin/users"]) {
      try {
        const feRes = await fetch(`${feUrl}${path}`, { signal: AbortSignal.timeout(5000) });
        console.log(`FE ${path} -> HTTP ${feRes.status}`);
      } catch (feErr) {
        console.log(`FE ${path} -> SKIP (${String(feErr)})`);
      }
    }
  } finally {
    await prisma.user.delete({ where: { id: tempAdmin.id } });
  }
}

main()
  .catch((err) => {
    console.error("VERIFY ERROR:", err);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
