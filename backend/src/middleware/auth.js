import jwt from "jsonwebtoken";
import { redis } from "../config/redis.js";
import { getUserAuthState } from "../services/userBan.js";

export const authenticate = async (req, res, next) => {
  const header = req.headers.authorization;
  if (!header?.startsWith("Bearer ")) {
    return res.status(401).json({ error: "Token tidak ditemukan", code: "TOKEN_MISSING" });
  }

  const token = header.split(" ")[1];

  // Cek token di blacklist Redis (kalau sudah logout manual)
  const isBlacklisted = await redis.get(`blacklist:${token}`);
  if (isBlacklisted) {
    return res.status(401).json({ error: "Sesi telah berakhir, silakan login kembali", code: "SESSION_REVOKED" });
  }

  try {
    req.user = jwt.verify(token, process.env.JWT_SECRET);
  } catch {
    return res.status(401).json({ error: "Token tidak valid atau sudah kadaluarsa", code: "TOKEN_EXPIRED" });
  }

  const state = await getUserAuthState(req.user.id);
  if (!state.exists || state.banned) {
    return res.status(401).json({ error: "Akun ini telah diblokir", code: "ACCOUNT_BANNED" });
  }

  if (Number(req.user.tv ?? 0) !== state.tokenVersion) {
    return res.status(401).json({ error: "Sesi telah diakhiri, silakan login kembali", code: "SESSION_REVOKED" });
  }

  next();
};

export const isAdmin = (req, res, next) => {
  if (req.user.role !== "admin")
    return res.status(403).json({ error: "Akses ditolak" });
  next();
};

export const checkSubscription = (req, res, next) => {
  if (req.user.plan === "free" && req.user.channelCount > 10)
    return res.status(403).json({ error: "Upgrade ke Premium untuk akses penuh" });
  next();
};
