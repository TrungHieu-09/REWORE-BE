import { prisma } from "./prisma";
import { REPUTATION_CONFIG } from "./reputation";

const sellerOwnerSelect = {
  id: true,
  role: true,
  sellerProfile: {
    select: {
      id: true,
      shopName: true,
      status: true,
    },
  },
} as const;

// Có hai loại người bán:
// - Người bán thường: người dùng role BUYER bấm "Bán đồ", dùng giao diện /sell. Hồ sơ shop tự tạo ở lần đăng đầu tiên.
// - Seller do admin cấp: role SELLER, dùng giao diện quản lý shop /seller.
// Cả hai đều cần hồ sơ shop đang hoạt động (APPROVED) để thao tác với sản phẩm và đơn của mình.
const canOwnShop = <T extends { role: string; sellerProfile: { status: string } | null }>(
  owner: T
): owner is T & { sellerProfile: NonNullable<T["sellerProfile"]> } =>
  (owner.role === "SELLER" || owner.role === "BUYER") && owner.sellerProfile?.status === "APPROVED";

// Chủ shop: người bán thường hoặc seller do admin cấp, có hồ sơ shop đang hoạt động (APPROVED).
export const getSellerOwnerContext = async (userId: string) => {
  const owner = await prisma.user.findUnique({ where: { id: userId }, select: sellerOwnerSelect });

  if (!owner || !canOwnShop(owner)) return null;

  return {
    actorUserId: userId,
    sellerId: owner.id,
    sellerProfile: owner.sellerProfile,
    isOwner: true,
    isAdmin: false,
  };
};

// Quyền thao tác với shop: chủ shop hoặc admin. Không còn nhân viên/phân quyền con.
export const getSellerAccessContext = async (userId: string, _permission?: string) => {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: sellerOwnerSelect });
  if (!user) return null;

  if (user.role === "ADMIN") {
    return {
      actorUserId: userId,
      sellerId: userId,
      sellerProfile: user.sellerProfile,
      isOwner: false,
      isAdmin: true,
    };
  }

  if (canOwnShop(user)) {
    return {
      actorUserId: userId,
      sellerId: user.id,
      sellerProfile: user.sellerProfile,
      isOwner: true,
      isAdmin: false,
    };
  }

  return null;
};

type ListingAccessResult =
  | {
      ok: true;
      actorUserId: string;
      sellerId: string;
      sellerProfile: { id: string; shopName: string; status: string } | null;
      isOwner: boolean;
      isAdmin: boolean;
    }
  | { ok: false; status: number; message: string; reputation?: number };

// Điều kiện để đăng bán / mở đấu giá: ai cũng có thể bán nếu email đã xác thực, không bị khoá bán và đủ điểm uy tín.
// Shop được tạo tự động ở lần đăng bán đầu tiên. Role giữ nguyên là BUYER: người bán thường dùng giao diện /sell,
// chỉ tài khoản admin cấp role SELLER mới có giao diện quản lý shop.
export const ensureSellerForListing = async (userId: string): Promise<ListingAccessResult> => {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      name: true,
      address: true,
      role: true,
      isVerified: true,
      isBanned: true,
      reputation: true,
      sellerProfile: { select: { id: true, shopName: true, status: true } },
    },
  });

  if (!user || user.isBanned) {
    return { ok: false, status: 403, message: "Tài khoản không thể đăng bán" };
  }

  if (user.role === "ADMIN") {
    return { ok: true, actorUserId: userId, sellerId: userId, sellerProfile: user.sellerProfile, isOwner: false, isAdmin: true };
  }

  if (!user.isVerified) {
    return { ok: false, status: 403, message: "Bạn cần xác thực email trước khi đăng bán" };
  }

  if (user.sellerProfile && user.sellerProfile.status !== "APPROVED") {
    return { ok: false, status: 403, message: "Quyền bán hàng của bạn đang bị khoá. Vui lòng liên hệ admin." };
  }

  if (user.reputation < REPUTATION_CONFIG.minToSell) {
    return {
      ok: false,
      status: 403,
      reputation: user.reputation,
      message: `Điểm uy tín của bạn (${user.reputation}) thấp hơn mức tối thiểu ${REPUTATION_CONFIG.minToSell} để đăng bán.`,
    };
  }

  let sellerProfile = user.sellerProfile;
  if (!sellerProfile) {
    sellerProfile = await prisma.$transaction(async (tx) => {
      const created = await tx.sellerProfile.create({
        data: {
          userId: user.id,
          shopName: user.name,
          idCardFrontUrl: "",
          idCardBackUrl: "",
          bankAccountName: user.name,
          bankAccountNumber: "",
          bankName: "",
          pickupAddress: user.address ?? "",
          status: "APPROVED",
        },
        select: { id: true, shopName: true, status: true },
      });
      await tx.sellerStatusHistory.create({
        data: { sellerProfileId: created.id, fromStatus: null, toStatus: "APPROVED", actorId: user.id, reason: "Shop tự tạo ở lần đăng bán đầu tiên" },
      });
      return created;
    });
  }

  return { ok: true, actorUserId: userId, sellerId: user.id, sellerProfile, isOwner: true, isAdmin: false };
};

