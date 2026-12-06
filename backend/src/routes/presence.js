import { Router } from "express";
import jwt from "jsonwebtoken";
import { db } from "../config/database.js";
import { redis } from "../config/redis.js";
import { getUserAuthState } from "../services/userBan.js";
import { touchChannelView, WATCH_ACTIVE_MINUTES } from "../services/channelViews.js";

const router = Router();

router.post("/", async (req, res, next) => {
  try {
    let { appKey, status, channelTitle } = req.body;

    // Prioritaskan header Authorization jika ada (karena OkHttp Authenticator mengupdate header ini saat retry)
    const authHeader = req.headers.authorization;
    if (authHeader && authHeader.startsWith("Bearer ")) {
      appKey = authHeader.substring(7).trim();
    }

    if (!appKey) {
      return res.status(401).json({ error: "Missing appKey (token)", code: "TOKEN_MISSING" });
    }

    const isBlacklisted = await redis.get(`blacklist:${appKey}`);
    if (isBlacklisted) {
      return res.status(401).json({ error: "Sesi telah berakhir", code: "SESSION_REVOKED" });
    }

    let decoded;
    try {
      decoded = jwt.verify(appKey, process.env.JWT_SECRET);
    } catch {
      return res.status(401).json({ error: "Invalid token", code: "TOKEN_EXPIRED" });
    }

    const userId = decoded.id;
    const state = await getUserAuthState(userId);
    if (!state.exists || state.banned) {
      return res.status(401).json({ error: "Akun ini telah diblokir", code: "ACCOUNT_BANNED" });
    }
    if (Number(decoded.tv ?? 0) !== state.tokenVersion) {
      return res.status(401).json({ error: "Sesi telah diakhiri", code: "SESSION_REVOKED" });
    }

    if (status === "offline") {
      // User closed player, shift last view back to remove from 'watching now'
      await db.query(
        `UPDATE channel_views 
         SET viewed_at = NOW() - make_interval(mins => $1::int) - INTERVAL '1 second'
         WHERE id = (
           SELECT id FROM channel_views 
           WHERE user_id = $2 
           ORDER BY viewed_at DESC LIMIT 1
         )`,
        [WATCH_ACTIVE_MINUTES, userId]
      );
      return res.json({ success: true, message: "Marked offline" });
    }

    if (status === "online" || status === "heartbeat") {
      if (decoded.role !== "admin") {
        const subRes = await db.query(
          `SELECT 1 FROM subscriptions WHERE user_id = $1 AND status = 'active' AND expires_at > NOW() LIMIT 1`,
          [userId],
        );
        if (subRes.rows.length === 0) {
          return res.status(403).json({ error: "Subscription tidak aktif", code: "SUBSCRIPTION_EXPIRED" });
        }
      }

      if (channelTitle) {
        // Find channel by title
        const chRes = await db.query(
          "SELECT id FROM channels WHERE name = $1 LIMIT 1",
          [channelTitle],
        );

        if (chRes.rows.length > 0) {
          const channelId = chRes.rows[0].id;
          await touchChannelView(db, userId, channelId);
        }
      }
      return res.json({ success: true, message: "Heartbeat accepted" });
    }

    res.json({ success: true, message: "Ignored" });
  } catch (err) {
    next(err);
  }
});

export default router;
