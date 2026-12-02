import { Prisma } from ".prisma/client";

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

  const nextReputation = Math.max(0, Math.min(100, Math.round(user.reputation + delta)));

  await tx.user.update({
    where: { id: userId },
    data: { reputation: nextReputation },
  });

  await tx.reputationEvent.create({
    data: {
      userId,
      delta,
      reason,
      note,
      orderId,
    },
  });

  return nextReputation;
};
