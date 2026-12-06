import { prisma } from "./prisma";

type NotifyInput = { userId: string; type: string; title: string; body?: string; link?: string };

/** Tạo thông báo cho một người dùng. Lỗi tạo thông báo không bao giờ làm hỏng thao tác chính. */
export const notify = async ({ userId, type, title, body = "", link }: NotifyInput) => {
  try {
    await prisma.notification.create({ data: { userId, type, title, body, link } });
  } catch (err) {
    console.warn("[notify] failed", err);
  }
};
