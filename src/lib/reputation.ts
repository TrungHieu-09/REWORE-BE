import { Prisma } from ".prisma/client";

export const INITIAL_REPUTATION = 100;
export const MAX_REPUTATION = 100;
export const MIN_REPUTATION_TO_SELL = Number(process.env.MIN_REPUTATION_TO_SELL || 60);
export const MIN_REPUTATION_TO_BUY = Number(process.env.MIN_REPUTATION_TO_BUY || 50);
export const UNPAID_ORDER_HOURS = Number(process.env.UNPAID_ORDER_HOURS || 24);
export const SHIP_DEADLINE_DAYS = Number(process.env.SHIP_DEADLINE_DAYS || 3);

export const REPUTATION_RULES = {
  COMPLETED_ORDER: 5,
  PAID_ON_TIME: 2,
  CANCELLED_UNPAID: -10,
  SELLER_CANCEL_PAID: -10,
  LATE_SHIPMENT: -5,
  HOLD_EXPIRED: -5,
  HOLD_CONVERTED: 5,
} as const;

type AdjustReputationInput = {
  userId: string;
  delta: number;
  reason: string;
  note?: string;
  orderId?: string;
};

/** Atomically adjust clamped [0, 100] reputation and write an immutable ReputationEvent. */
export const adjustUserReputation = async (
  tx: Prisma.TransactionClient,
  { userId, delta, reason, note, orderId }: AdjustReputationInput
) => {
  const user = await tx.user.findUnique({
    where: { id: userId },
    select: { id: true, reputation: true },
  });
  if (!user) return null;

  if (orderId) {
    const existing = await tx.reputationEvent.findUnique({
      where: {
        userId_orderId_reason: {
          userId,
          orderId,
          reason,
        },
      },
      select: { id: true },
    });
    if (existing) return null;
  }

  const roundedDelta = Math.round(delta);
  const nextReputation = Math.max(
    0,
    Math.min(MAX_REPUTATION, Math.round(user.reputation + roundedDelta))
  );

  await tx.user.update({
    where: { id: userId },
    data: {
      reputation: nextReputation,
      ...(nextReputation <= 0 && {
        isBanned: true,
        bannedReason: "Tài khoản bị khoá do điểm uy tín về 0",
        bannedAt: new Date(),
      }),
    },
  });

  await tx.reputationEvent.create({
    data: {
      userId,
      delta: roundedDelta,
      reason,
      note,
      orderId,
    },
  });

  return nextReputation;
};

/** Recompute all user reputation scores strictly as clamp(0, 100, 100 + sum(events.delta)). */
export const syncAllUsersReputation = async (tx: Prisma.TransactionClient) => {
  const [users, sums] = await Promise.all([
    tx.user.findMany({ select: { id: true, reputation: true } }),
    tx.reputationEvent.groupBy({
      by: ["userId"],
      _sum: { delta: true },
    }),
  ]);

  const deltaByUser = new Map(sums.map((row) => [row.userId, row._sum.delta ?? 0]));
  let updated = 0;

  for (const user of users) {
    const totalDelta = deltaByUser.get(user.id) ?? 0;
    const expected = Math.max(
      0,
      Math.min(MAX_REPUTATION, Math.round(INITIAL_REPUTATION + totalDelta))
    );
    if (user.reputation !== expected) {
      await tx.user.update({
        where: { id: user.id },
        data: { reputation: expected },
      });
      updated += 1;
    }
  }

  return { total: users.length, updated };
};
