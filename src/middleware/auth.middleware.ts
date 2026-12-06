import { Request, Response, NextFunction } from "express";
import jwt from "jsonwebtoken";
import { prisma } from "../lib/prisma";
import { REPUTATION_LOCKED_MESSAGE } from "../lib/reputation";

const JWT_SECRET = process.env.JWT_SECRET || "rewore_secret_key_change_in_prod";

export interface JwtPayload {
  userId: string;
  email: string;
  role: string;
}

// Extend Express Request type
declare global {
  namespace Express {
    interface Request {
      user?: JwtPayload;
    }
  }
}

const LOCKED_USER_ALLOWED_PATHS = new Set(["/api/auth/me", "/api/auth/reputation"]);
const isLockedUserAllowedPath = (req: Request) =>
  req.method === "GET" && LOCKED_USER_ALLOWED_PATHS.has(req.originalUrl.split("?")[0].replace(/\/+$/, ""));

export const authenticate = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  const authHeader = req.headers.authorization;

  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    res.status(401).json({ success: false, message: "Unauthorized: No token provided" });
    return;
  }

  const token = authHeader.split(" ")[1];

  try {
    const decoded = jwt.verify(token, JWT_SECRET) as JwtPayload;
    const user = await prisma.user.findUnique({
      where: { id: decoded.userId },
      select: { id: true, email: true, role: true, isBanned: true, reputation: true },
    });

    if (!user) {
      res.status(401).json({ success: false, message: "Unauthorized: User not found" });
      return;
    }

    if (user.isBanned) {
      res.status(403).json({ success: false, message: "Account is banned" });
      return;
    }

    // Điểm uy tín về 0: khoá mọi thao tác, chỉ còn xem thông tin tài khoản và điểm để biết lý do.
    if (user.reputation <= 0 && user.role !== "ADMIN" && !isLockedUserAllowedPath(req)) {
      res.status(403).json({ success: false, code: "REPUTATION_LOCKED", message: REPUTATION_LOCKED_MESSAGE });
      return;
    }

    req.user = { userId: user.id, email: user.email, role: user.role };
    next();
  } catch {
    res.status(401).json({ success: false, message: "Unauthorized: Invalid or expired token" });
  }
};

export const optionalAuthenticate = async (req: Request, _res: Response, next: NextFunction): Promise<void> => {
  const authHeader = req.headers.authorization;

  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    next();
    return;
  }

  const token = authHeader.split(" ")[1];

  try {
    const decoded = jwt.verify(token, JWT_SECRET) as JwtPayload;
    const user = await prisma.user.findUnique({
      where: { id: decoded.userId },
      select: { id: true, email: true, role: true, isBanned: true },
    });

    if (user && !user.isBanned) {
      req.user = { userId: user.id, email: user.email, role: user.role };
    }
  } catch {
    // Public endpoints should keep working even when an optional token is stale.
  }

  next();
};

export const requireRole = (...roles: string[]) => {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!req.user) {
      res.status(401).json({ success: false, message: "Unauthorized" });
      return;
    }
    if (!roles.includes(req.user.role)) {
      res.status(403).json({ success: false, message: "Forbidden: Insufficient permissions" });
      return;
    }
    next();
  };
};

// Tài khoản SELLER (do admin cấp) chỉ bán và xem hàng, không mua, giữ hàng, bỏ vào giỏ hay đặt giá đấu.
export const SELLER_CANNOT_BUY_MESSAGE =
  "Tài khoản seller chỉ dùng để bán hàng, không thể mua hàng. Hãy dùng tài khoản người dùng thường để mua.";

export const blockSellerBuying = (req: Request, res: Response, next: NextFunction): void => {
  if (req.user?.role === "SELLER") {
    res.status(403).json({ success: false, code: "SELLER_CANNOT_BUY", message: SELLER_CANNOT_BUY_MESSAGE });
    return;
  }
  next();
};
