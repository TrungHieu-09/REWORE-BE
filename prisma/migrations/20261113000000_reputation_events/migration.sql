-- Điểm uy tín: mọi tài khoản bắt đầu từ 80 điểm và thay đổi theo hành vi (xem bảng reputation_events).
ALTER TABLE "users" ALTER COLUMN "reputation" SET DEFAULT 80;
UPDATE "users" SET "reputation" = 80 WHERE "reputation" = 0 AND "role" <> 'ADMIN';

CREATE TABLE "reputation_events" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "delta" INTEGER NOT NULL,
  "reason" TEXT NOT NULL,
  "note" TEXT,
  "orderId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "reputation_events_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "reputation_events_userId_idx" ON "reputation_events"("userId");
CREATE UNIQUE INDEX "reputation_events_userId_orderId_reason_key" ON "reputation_events"("userId", "orderId", "reason");

ALTER TABLE "reputation_events"
  ADD CONSTRAINT "reputation_events_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
