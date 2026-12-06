import { timingSafeEqual } from "crypto";
import { Router, Request, Response, NextFunction } from "express";
import { prisma } from "../lib/prisma";
import { activateSubscription } from "../lib/subscription";
import { notify } from "../lib/notifications";
import { activateSubscriptionRequest, appendAdminSellerMessage, extractSubscriptionTransferCode, normalizeTransferText } from "../lib/seller-subscription";
import { completeWithdrawal, creditTopup, findAdminUserConversationId } from "../lib/wallet";

const router = Router();

const safeEqual = (a: string, b: string) => {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
};

/**
 * Webhook SePay: báo biến động số dư của tài khoản sàn.
 * Cấu hình trên SePay: URL = <public-url>/api/webhooks/sepay, kiểu chứng thực "API Key", giá trị = SEPAY_API_KEY.
 * Nội dung chuyển khoản chứa RW-<8 ký tự cuối mã đơn>; đủ tiền thì đơn tự chuyển sang đã thanh toán.
 * Luôn trả 200 cho giao dịch hợp lệ để SePay không gửi lại; lặp lại cùng giao dịch là vô hại.
 */
router.post("/sepay", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const apiKey = process.env.SEPAY_API_KEY?.trim();
    const header = String(req.headers.authorization ?? "");
    if (!apiKey || !safeEqual(header, `Apikey ${apiKey}`)) {
      res.status(401).json({ success: false, message: "Unauthorized" });
      return;
    }

    const body = req.body as { id?: number | string; referenceCode?: string; transferType?: string; transferAmount?: number; content?: string; code?: string | null; accountNumber?: string };
    const platformAccount = process.env.PLATFORM_BANK_ACCOUNT_NUMBER?.trim();
    if (platformAccount && body.accountNumber && body.accountNumber !== platformAccount) {
      res.json({ success: true, message: "Ignored: other account" });
      return;
    }

    const text = `${body.code ?? ""} ${body.content ?? ""}`;

    // Tiền ra khỏi tài khoản sàn với nội dung RUT RWxxxxxxxx: tự đánh dấu yêu cầu rút tiền đã chuyển.
    if (body.transferType === "out") {
      const payoutMatch = /RUT\s*RW([A-Za-z0-9]{8})/i.exec(text);
      if (!payoutMatch) {
        res.json({ success: true, message: "Ignored: not a payout" });
        return;
      }
      const pending = await prisma.walletWithdrawal.findMany({
        where: { id: { endsWith: payoutMatch[1].toLowerCase(), mode: "insensitive" }, status: "PENDING" },
      });
      const paidOut = Math.round(Number(body.transferAmount ?? 0));
      if (pending.length !== 1 || paidOut < Math.round(pending[0].amount)) {
        res.json({ success: true, message: "Ignored: payout not found or amount mismatch" });
        return;
      }
      const done = await prisma.$transaction(async (tx) => {
        const completed = await completeWithdrawal(tx, pending[0].id, "sepay", "Tự xác nhận khi tiền ra khỏi tài khoản sàn (SePay)");
        if (!completed) return null;
        const convId = await findAdminUserConversationId(completed.userId, tx);
        if (convId) {
          const adminSender = await tx.conversation.findUnique({ where: { id: convId }, select: { buyerId: true } });
          if (adminSender) {
            await appendAdminSellerMessage(tx, {
              sellerUserId: completed.userId,
              senderId: adminSender.buyerId,
              senderRole: "ADMIN",
              body: [
                `[WITHDRAW_REQ:${completed.id}]`,
                `[Đã chuyển lại tiền rút ví]`,
                `Số tiền: ${completed.amount.toLocaleString("vi-VN")} ₫`,
                `Về tài khoản: ${completed.bankName} · ${completed.accountNumber} (${completed.accountName})`,
                `Hệ thống đã tự xác nhận giao dịch chuyển khoản qua SePay.`,
              ].join("\n"),
            });
          }
        }
        const owner = await tx.user.findUnique({ where: { id: completed.userId }, select: { role: true } });
        return { ...completed, userRole: owner?.role ?? "BUYER" };
      });
      if (done) {
        void notify({
          userId: done.userId,
          type: "WITHDRAW_DONE",
          title: "Rút tiền thành công",
          body: `${done.amount.toLocaleString("vi-VN")} ₫ đã được chuyển về ${done.bankName}.`,
          link: done.userRole === "SELLER" ? "/seller/wallet" : "/wallet",
        });
      }
      res.json({ success: true, message: done ? "Withdrawal completed" : "Ignored: already handled" });
      return;
    }

    if (body.transferType !== "in") {
      res.json({ success: true, message: "Ignored: not an incoming transfer" });
      return;
    }

    // Tiền mua gói Premium của người bán (nội dung RWPRO-xxxxxxxx).
    const subscriptionMatch = /RWPRO-?([A-Za-z0-9]{8})/i.exec(text);
    if (subscriptionMatch) {
      const suffix = subscriptionMatch[1].toLowerCase();
      const requests = await prisma.sellerSubscriptionRequest.findMany({
        where: { id: { endsWith: suffix, mode: "insensitive" }, status: "PENDING" },
      });
      if (requests.length !== 1) {
        res.json({ success: true, message: "Ignored: subscription request not found or already handled" });
        return;
      }
      const request = requests[0];
      const paidAmount = Number(body.transferAmount ?? 0);
      if (paidAmount < (request.amount ?? 0)) {
        console.warn(`[sepay] subscription ${request.id} underpaid: ${paidAmount} < ${request.amount}`);
        res.json({ success: true, message: "Ignored: amount is less than the plan price" });
        return;
      }
      const activated = await prisma.$transaction((tx) => activateSubscription(tx, request.id, { note: "Tự động kích hoạt khi nhận chuyển khoản (SePay)" }));
      res.json({ success: true, message: activated ? "Subscription activated" : "Ignored: already handled" });
      return;
    }

    // Nạp ví (nội dung RWTOP-xxxxxxxx): cộng đúng số tiền nhận được qua SePay và tự đóng yêu cầu nạp chờ duyệt trùng khớp để tránh cộng 2 lần.
    const topupMatch = /RWTOP-?([A-Za-z0-9]{8})/i.exec(text);
    if (topupMatch) {
      const users = await prisma.user.findMany({
        where: { id: { endsWith: topupMatch[1].toLowerCase(), mode: "insensitive" } },
        select: { id: true, role: true },
      });
      const amount = Math.round(Number(body.transferAmount ?? 0));
      if (users.length !== 1 || amount <= 0) {
        res.json({ success: true, message: "Ignored: wallet owner not found" });
        return;
      }
      const user = users[0];
      const externalRef = body.id !== undefined ? `sepay:${body.id}` : body.referenceCode ? `sepay-ref:${body.referenceCode}` : undefined;
      try {
        await prisma.$transaction(async (tx) => {
          const entry = await creditTopup(tx, user.id, amount, externalRef, "Nạp ví qua chuyển khoản");
          const matchingReq = await tx.walletTopupRequest.findFirst({
            where: { userId: user.id, status: "PENDING", amount },
            orderBy: { createdAt: "asc" },
          });
          if (matchingReq) {
            await tx.walletTopupRequest.updateMany({
              where: { id: matchingReq.id, status: "PENDING" },
              data: {
                status: "APPROVED",
                reviewedBy: "sepay",
                reviewedAt: new Date(),
                note: "SePay tự động xác nhận nạp tiền",
              },
            });
            const convId = await findAdminUserConversationId(user.id, tx);
            if (convId) {
              const adminSender = await tx.conversation.findUnique({ where: { id: convId }, select: { buyerId: true } });
              if (adminSender) {
                await appendAdminSellerMessage(tx, {
                  sellerUserId: user.id,
                  senderId: adminSender.buyerId,
                  senderRole: "ADMIN",
                  body: [
                    `[TOPUP_REQ:${matchingReq.id}]`,
                    `[Đã duyệt nạp tiền vào ví]`,
                    `Số tiền: +${amount.toLocaleString("vi-VN")} ₫`,
                    `Nội dung CK: ${matchingReq.transferCode}`,
                    `Hệ thống SePay đã tự động xác nhận chuyển khoản. Số dư hiện tại: ${entry.balanceAfter.toLocaleString("vi-VN")} ₫.`,
                  ].join("\n"),
                });
              }
            }
          }
        });
      } catch (err) {
        if ((err as { code?: string }).code === "P2002") {
          res.json({ success: true, message: "Ignored: duplicate transaction" });
          return;
        }
        throw err;
      }
      void notify({
        userId: user.id,
        type: "WALLET_TOPUP",
        title: "Nạp ví thành công",
        body: `+${amount.toLocaleString("vi-VN")} ₫ đã vào ví của bạn.`,
        link: user.role === "SELLER" ? "/seller/wallet" : "/wallet",
      });
      res.json({ success: true, message: "Wallet credited" });
      return;
    }

    // Gói Premium theo mã mới của trang Premium (RWPREM..., vd "RWPREMAB123MXY - Premium 3 thang").
    const amountIn = Number(body.transferAmount ?? 0);
    const normalizedText = normalizeTransferText(text.toUpperCase());
    const pendingSubs = await prisma.sellerSubscriptionRequest.findMany({
      where: { status: "PENDING", paymentReference: { not: null } },
      include: { sellerProfile: true },
      orderBy: { createdAt: "desc" },
      take: 100,
    });
    const matchedSub = pendingSubs.find((item) => {
      const ref = normalizeTransferText(extractSubscriptionTransferCode(item.paymentReference || ""));
      return ref.length >= 6 && normalizedText.includes(ref) && amountIn >= Number(item.amount || 0);
    });
    if (matchedSub) {
      await prisma.$transaction((tx) =>
        activateSubscriptionRequest(tx, {
          requestId: matchedSub.id,
          sellerProfileId: matchedSub.sellerProfileId,
          currentExpiresAt: matchedSub.sellerProfile.subscriptionExpiresAt,
          durationMonths: matchedSub.durationMonths,
          note: `Tự động kích hoạt khi nhận chuyển khoản (SePay)${body.referenceCode ? ` [BankTx:WEBHOOK:${body.referenceCode}]` : ""}`,
        })
      );
      res.json({ success: true, message: "Subscription activated" });
      return;
    }
    if (/RWPREM/i.test(text)) {
      res.json({ success: true, message: "Ignored: subscription request not found or already handled" });
      return;
    }

    const match = /RW-?([A-Za-z0-9]{8})/i.exec(text);
    if (!match) {
      res.json({ success: true, message: "Ignored: no order reference" });
      return;
    }

    const suffix = match[1].toLowerCase();
    const candidates = await prisma.order.findMany({
      where: { id: { endsWith: suffix, mode: "insensitive" }, status: "PENDING", paymentStatus: "UNPAID" },
    });
    if (candidates.length !== 1) {
      res.json({ success: true, message: "Ignored: order not found or already handled" });
      return;
    }

    const order = candidates[0];
    const due = order.totalPrice + order.shippingFee;
    const paid = Number(body.transferAmount ?? 0);
    if (paid < due) {
      console.warn(`[sepay] order ${order.id} underpaid: ${paid} < ${due}`);
      res.json({ success: true, message: "Ignored: amount is less than the order total" });
      return;
    }

    await prisma.order.update({
      where: { id: order.id },
      data: { paymentStatus: "PAID", paidAt: new Date(), status: "CONFIRMED" },
    });
    if (order.productId) {
      await prisma.productHold.updateMany({ where: { productId: order.productId, userId: order.buyerId, status: "ACTIVE" }, data: { status: "CONVERTED" } });
    }

    res.json({ success: true, message: "Order paid", orderId: order.id });
  } catch (err) {
    next(err);
  }
});

export default router;
