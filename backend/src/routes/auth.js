import crypto from "crypto";
import { Router } from "express";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { db } from "../config/database.js";
import { redis } from "../config/redis.js";
import { authenticate } from "../middleware/auth.js";
import { getServerSettings } from "../services/serverSettings.js";
import { ensureSessionSchema } from "../services/userBan.js";
import { parseDurationToSeconds } from "../utils/duration.js";

const router = Router();

async function jwtExpiresIn() {
  const settings = await getServerSettings();
  return settings.jwtExpiry || "1d";
}

// ── Refresh token helpers (dual-storage: Redis + PostgreSQL, non-expiring unless revoked) ──
// Redis digunakan sebagai cache cepat (90 hari rolling), sedangkan PostgreSQL menyimpan
// token secara permanen (100 tahun) beserta kolom `revoked` agar:
// 1) STB tidak pernah logout sendiri walaupun mati >90 hari atau Redis/backend restart.
// 2) Token yang sudah logout manual di app atau dicabut manual di backend tidak pernah hidup lagi.

const REFRESH_REDIS_TTL_DAYS = 90;
const REFRESH_REDIS_TTL_SEC = 60 * 60 * 24 * REFRESH_REDIS_TTL_DAYS;
const REFRESH_JWT_EXPIRES_IN = "36500d"; // 100 tahun (hanya gugur saat logout/revoke manual)

function signAccessToken(user, effectivePlan, expiresIn) {
  const tv = Number(user.token_version ?? 0);
  return jwt.sign(
    { id: user.id, email: user.email, plan: effectivePlan, role: user.role, tv },
    process.env.JWT_SECRET,
    { expiresIn },
  );
}

function signRefreshToken(user) {
  const tv = Number(user.token_version ?? 0);
  return jwt.sign(
    { id: user.id, tv, jti: crypto.randomUUID() },
    process.env.JWT_REFRESH_SECRET,
    { expiresIn: REFRESH_JWT_EXPIRES_IN },
  );
}

async function resolveSubscriptionMeta(user) {
  const subResult = await db.query(
    `SELECT plan, expires_at, status FROM subscriptions WHERE user_id = $1 ORDER BY expires_at DESC LIMIT 1`,
    [user.id],
  );
  let expiresAt = null;
  let activePlan = null;
  let isSubActive = false;
  if (subResult.rows.length > 0) {
    const sub = subResult.rows[0];
    isSubActive = Boolean(sub.status === "active" && sub.expires_at && new Date(sub.expires_at) > new Date());
    if (isSubActive) {
      expiresAt = new Date(sub.expires_at).toISOString();
      activePlan = sub.plan;
    } else if (sub.expires_at) {
      expiresAt = new Date(sub.expires_at).toISOString();
    }
  }
  const subscriptionActive = user.role === "admin" ? true : isSubActive;
  const effectivePlan = user.role === "admin" ? user.plan : activePlan || "free";
  return { effectivePlan, expiresAt, subscriptionActive };
}

async function saveRefreshToken(userId, token) {
  await ensureSessionSchema();
  try { await redis.setex(`refresh:${token}`, REFRESH_REDIS_TTL_SEC, userId.toString()); } catch (_) {}
  try { await redis.setex(`refresh:${userId}`, REFRESH_REDIS_TTL_SEC, token); } catch (_) {}
  try {
    await db.query(
      `INSERT INTO refresh_tokens (user_id, token, expires_at, revoked)
       VALUES ($1, $2, NOW() + INTERVAL '100 years', FALSE)
       ON CONFLICT (token) DO UPDATE SET expires_at = EXCLUDED.expires_at, revoked = FALSE`,
      [userId, token],
    );
  } catch (_) {}
}

/**
 * Periksa status refresh token terhadap daftar pencabutan di Redis & PostgreSQL.
 * Mengembalikan "valid" | "revoked" | "invalid".
 */
async function checkRefreshTokenStatus(userId, token) {
  if (!userId || !token) return "invalid";

  // 1. Cek blacklist Redis (logout manual / force logout)
  try {
    const blacklisted = await redis.get(`blacklist:refresh:${token}`);
    if (blacklisted) return "revoked";
  } catch (_) {}

  // 2. Cek PostgreSQL terlebih dahulu untuk menghormati flag `revoked = TRUE` secara permanen
  await ensureSessionSchema();
  try {
    const res = await db.query(
      `SELECT revoked FROM refresh_tokens WHERE user_id = $1 AND token = $2 LIMIT 1`,
      [userId, token],
    );
    if (res.rows.length > 0) {
      if (res.rows[0].revoked) {
        try { await redis.setex(`blacklist:refresh:${token}`, REFRESH_REDIS_TTL_SEC, "1"); } catch (_) {}
        return "revoked";
      }
      try { await redis.setex(`refresh:${token}`, REFRESH_REDIS_TTL_SEC, userId.toString()); } catch (_) {}
      return "valid";
    }
  } catch (_) {}

  // 3. Cek Redis (kompatibilitas token sebelummya di memori)
  try {
    const storedUserId = await redis.get(`refresh:${token}`);
    if (storedUserId && storedUserId.toString() === userId.toString()) {
      await saveRefreshToken(userId, token);
      return "valid";
    }
  } catch (_) {}

  try {
    const storedToken = await redis.get(`refresh:${userId}`);
    if (storedToken && storedToken === token) {
      await saveRefreshToken(userId, token);
      return "valid";
    }
  } catch (_) {}

  // 4. Cryptographic fallback:
  // Signature JWT sudah tervalidasi dengan JWT_REFRESH_SECRET, token_version cocok,
  // user tidak banned, dan tidak tercatat revoked di DB (mis. token lama sebelum migrasi).
  await saveRefreshToken(userId, token);
  return "valid";
}

async function revokeSingleRefreshToken(userId, token) {
  await ensureSessionSchema();
  if (token) {
    try { await redis.del(`refresh:${token}`); } catch (_) {}
    try { await redis.setex(`blacklist:refresh:${token}`, REFRESH_REDIS_TTL_SEC, "1"); } catch (_) {}
    try {
      const currentPerUser = await redis.get(`refresh:${userId}`);
      if (currentPerUser === token) {
        await redis.del(`refresh:${userId}`);
      }
    } catch (_) {}
    if (userId) {
      try {
        await db.query(
          `INSERT INTO refresh_tokens (user_id, token, expires_at, revoked)
           VALUES ($1, $2, NOW() + INTERVAL '100 years', TRUE)
           ON CONFLICT (token) DO UPDATE SET revoked = TRUE`,
          [userId, token],
        );
      } catch (_) {}
    }
  }
}
// ─────────────────────────────────────────────────────────────────────────────

// POST /api/auth/register
router.post("/register", async (req, res, next) => {
  try {
    const settings = await getServerSettings();
    if (!settings.allowRegistration) {
      return res.status(403).json({ error: "Registrasi pengguna baru dinonaktifkan" });
    }

    const { name, email: rawEmail, password } = req.body;
    const email = rawEmail?.trim().toLowerCase();

    const exists = await db.query("SELECT id FROM users WHERE email = $1", [email]);
    if (exists.rows.length) {
      return res.status(409).json({ error: "Email sudah terdaftar" });
    }

    await ensureSessionSchema();
    const hash = await bcrypt.hash(password, 12);
    const result = await db.query(
      `INSERT INTO users (name, email, password_hash, plan, role, token_version)
       VALUES ($1, $2, $3, 'free', 'user', 0)
       RETURNING id, name, email, plan, role, token_version`,
      [name, email, hash],
    );

    const user = result.rows[0];
    const expiresIn = await jwtExpiresIn();
    const token = signAccessToken(user, user.plan, expiresIn);
    const refreshToken = signRefreshToken(user);
    await saveRefreshToken(user.id, refreshToken);

    res.status(201).json({
      token,
      refreshToken,
      user: { id: user.id, name: user.name, email: user.email, plan: user.plan },
    });
  } catch (err) {
    next(err);
  }
});

// POST /api/auth/login
router.post("/login", async (req, res, next) => {
  try {
    const { email: rawEmail, password } = req.body;
    const email = rawEmail?.trim().toLowerCase();
    if (!email || !password) {
      return res.status(400).json({ error: "Email dan password wajib diisi" });
    }

    await ensureSessionSchema();
    const result = await db.query("SELECT * FROM users WHERE email = $1", [email]);
    const user = result.rows[0];
    if (!user || !(await bcrypt.compare(password, user.password_hash))) {
      return res.status(401).json({ error: "Email atau password salah", code: "INVALID_CREDENTIALS" });
    }

    if (user.banned) {
      return res.status(403).json({ error: "Akun ini telah diblokir", code: "ACCOUNT_BANNED" });
    }

    const settings = await getServerSettings();
    if (settings.maintenanceMode && user.role !== "admin") {
      return res.status(503).json({ error: "Server sedang maintenance", code: "MAINTENANCE" });
    }

    const { effectivePlan, expiresAt, subscriptionActive } = await resolveSubscriptionMeta(user);
    const expiresIn = await jwtExpiresIn();
    const token = signAccessToken(user, effectivePlan, expiresIn);
    const refreshToken = signRefreshToken(user);

    await saveRefreshToken(user.id, refreshToken);

    const expiresSec = parseDurationToSeconds(expiresIn) || 86400;

    res.json({
      token,
      refreshToken,
      expiresIn: expiresSec,
      serverTime: new Date().toISOString(),
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        plan: effectivePlan,
        role: user.role,
        expiresAt,
        subscriptionActive,
      },
    });
  } catch (err) {
    next(err);
  }
});

// POST /api/auth/admin/login — hanya role admin (panel)
router.post("/admin/login", async (req, res, next) => {
  try {
    const { email: rawEmail, password } = req.body;
    const email = rawEmail?.trim().toLowerCase();
    if (!email || !password) {
      return res.status(400).json({ error: "Email dan password wajib diisi" });
    }

    await ensureSessionSchema();
    const result = await db.query("SELECT * FROM users WHERE email = $1", [email]);
    const user = result.rows[0];
    if (!user || !(await bcrypt.compare(password, user.password_hash))) {
      return res.status(401).json({ error: "Email atau password salah", code: "INVALID_CREDENTIALS" });
    }
    if (user.banned) {
      return res.status(403).json({ error: "Akun ini telah diblokir", code: "ACCOUNT_BANNED" });
    }
    if (user.role !== "admin") {
      return res.status(403).json({ error: "Akses ditolak — hanya admin", code: "FORBIDDEN" });
    }

    const expiresIn = await jwtExpiresIn();
    const token = signAccessToken(user, user.plan, expiresIn);
    const expiresSec = parseDurationToSeconds(expiresIn) || 86400;

    res.json({
      token,
      expiresIn: expiresSec,
      user: { id: user.id, name: user.name, email: user.email, plan: user.plan, role: user.role },
    });
  } catch (err) {
    next(err);
  }
});

// POST /api/auth/refresh — perpanjang access token (app TV)
router.post("/refresh", async (req, res, next) => {
  try {
    const refreshToken = req.body?.refreshToken || req.body?.refresh_token;
    if (!refreshToken) {
      return res.status(400).json({ error: "Refresh token wajib diisi", code: "REFRESH_MISSING" });
    }

    let payload;
    try {
      // ignoreExpiration: true agar refresh token lama (90d) di STB yang lama mati tidak pernah
      // menyebabkan auto-logout selama tanda tangan kriptografi valid & belum di-revoke manual.
      payload = jwt.verify(refreshToken, process.env.JWT_REFRESH_SECRET, { ignoreExpiration: true });
    } catch {
      return res.status(401).json({ error: "Refresh token tidak valid", code: "REFRESH_INVALID" });
    }

    await ensureSessionSchema();
    const result = await db.query("SELECT * FROM users WHERE id = $1", [payload.id]);
    const user = result.rows[0];
    if (!user || user.banned) {
      try { await redis.del(`refresh:${payload.id}`); } catch (_) {}
      return res.status(401).json({ error: "Akun ini telah diblokir", code: "ACCOUNT_BANNED" });
    }

    if (Number(payload.tv ?? 0) !== Number(user.token_version ?? 0)) {
      return res.status(401).json({ error: "Sesi telah diakhiri oleh server", code: "SESSION_REVOKED" });
    }

    const status = await checkRefreshTokenStatus(payload.id, refreshToken);
    if (status === "revoked") {
      return res.status(401).json({ error: "Sesi telah diakhiri", code: "SESSION_REVOKED" });
    }
    if (status !== "valid") {
      return res.status(401).json({ error: "Refresh token tidak valid", code: "REFRESH_INVALID" });
    }

    const settings = await getServerSettings();
    if (settings.maintenanceMode && user.role !== "admin") {
      return res.status(503).json({ error: "Server sedang maintenance", code: "MAINTENANCE" });
    }

    const { effectivePlan, expiresAt, subscriptionActive } = await resolveSubscriptionMeta(user);
    const expiresIn = await jwtExpiresIn();
    const token = signAccessToken(user, effectivePlan, expiresIn);
    const newRefreshToken = signRefreshToken(user);

    await saveRefreshToken(user.id, newRefreshToken);

    res.json({
      token,
      refreshToken: newRefreshToken,
      expiresIn: parseDurationToSeconds(expiresIn) || 86400,
      serverTime: new Date().toISOString(),
      expiresAt,
      subscriptionActive,
    });
  } catch (err) {
    next(err);
  }
});

// POST /api/auth/logout — logout manual dari perangkat (tetap jalan meski access token sudah kadaluarsa)
router.post("/logout", async (req, res, next) => {
  try {
    let userId = null;

    const header = req.headers.authorization;
    if (header?.startsWith("Bearer ")) {
      const accessToken = header.split(" ")[1]?.trim();
      if (accessToken) {
        try {
          const decoded = jwt.verify(accessToken, process.env.JWT_SECRET, { ignoreExpiration: true });
          userId = decoded?.id ?? null;
          await redis.setex(`blacklist:${accessToken}`, 86400 * 7, "1");
        } catch (_) {}
      }
    }

    const refreshToken = req.body?.refreshToken || req.body?.refresh_token;
    if (refreshToken) {
      try {
        const decodedRefresh = jwt.verify(refreshToken, process.env.JWT_REFRESH_SECRET, {
          ignoreExpiration: true,
        });
        if (!userId && decodedRefresh?.id) {
          userId = decodedRefresh.id;
        }
        await revokeSingleRefreshToken(userId, refreshToken);
      } catch (_) {}
    }

    if (!userId) {
      return res.status(401).json({ error: "Token tidak ditemukan", code: "TOKEN_MISSING" });
    }

    res.json({ success: true });
  } catch (err) {
    next(err);
  }
});

// GET /api/auth/me
router.get("/me", authenticate, async (req, res, next) => {
  try {
    const result = await db.query(
      `SELECT u.id, u.name, u.email, u.plan, u.role,
              COUNT(d.id) as devices,
              (SELECT expires_at FROM subscriptions s WHERE s.user_id = u.id ORDER BY expires_at DESC LIMIT 1) as "rawExpiresAt",
              (SELECT status FROM subscriptions s WHERE s.user_id = u.id ORDER BY expires_at DESC LIMIT 1) as "subStatus",
              (SELECT plan FROM subscriptions s WHERE s.user_id = u.id AND s.status = 'active' AND s.expires_at > NOW() ORDER BY expires_at DESC LIMIT 1) as "activePlan"
       FROM users u
       LEFT JOIN devices d ON d.user_id = u.id
       WHERE u.id = $1
       GROUP BY u.id`,
      [req.user.id],
    );
    const user = result.rows[0];
    if (user) {
      let expiresAt = null;
      if (user.rawExpiresAt) {
        expiresAt = new Date(user.rawExpiresAt).toISOString();
      }
      const isSubActive = Boolean(
        user.subStatus === "active" && user.rawExpiresAt && new Date(user.rawExpiresAt) > new Date(),
      );
      user.expiresAt = expiresAt;
      user.subscriptionActive = user.role === "admin" ? true : isSubActive;
      user.serverTime = new Date().toISOString();
      if (user.role !== "admin") {
        user.plan = user.activePlan || "free";
      }
      delete user.rawExpiresAt;
      delete user.subStatus;
      delete user.activePlan;
    }
    res.json(user);
  } catch (err) {
    next(err);
  }
});

export default router;
