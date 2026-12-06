import { Router } from "express";
import { db }     from "../config/database.js";
import { redis }  from "../config/redis.js";
import { authenticate, isAdmin } from "../middleware/auth.js";
import { generateStreamToken }   from "../services/streamToken.js";
import { resolveStreamHeaders }  from "../utils/iptvStreamUrl.js";
import { fetchStreamQualities }  from "../services/streamQualities.js";
import {
  resolvePackageAccess,
  getPackageBySlug,
  channelAllowedForPackage,
} from "../services/packageAccess.js";
import {
  recordChannelView,
  touchChannelView,
  clearChannelView,
  getTrendingChannels,
} from "../services/channelViews.js";

const router = Router();
router.use(authenticate);

// GET /api/channels?category=Sport&page=1&limit=50
router.get("/", async (req, res, next) => {
  try {
    const { category, page = 1 } = req.query;
    const limit = Math.min(Math.max(parseInt(req.query.limit) || 50, 1), 1000);
    const offset = (page - 1) * limit;

    const access = await resolvePackageAccess(req.user.id);
    const cacheKey = `channels:u${req.user.id}:${access.planSlug}:${category || "all"}:${page}`;
    const cached = await redis.get(cacheKey);
    if (cached) {
      try {
        const parsed = JSON.parse(cached);
        if (parsed && Array.isArray(parsed.data) && parsed.data.length > 0) {
          return res.json(parsed);
        }
      } catch (e) {}
    }

    const params = [];
    const conditions = ["c.active = true"];

    if (access.hasPackage && !access.includesAll && access.packageId) {
      params.push(access.packageId);
      conditions.push(
        `c.id IN (SELECT channel_id FROM package_channels WHERE package_id = $${params.length})`,
      );
    }

    if (category) {
      params.push(category);
      conditions.push(`c.category = $${params.length}`);
    }

    const where = conditions.join(" AND ");

    const countResult = await db.query(
      `SELECT COUNT(*)::int AS count FROM channels c WHERE ${where}`,
      params,
    );

    params.push(limit, offset);
    const result = await db.query(
      `SELECT c.id, c.name, c.category, c.logo_url, c.is_live, c.viewer_count, c.epg_id
       FROM channels c
       WHERE ${where}
       ORDER BY c.viewer_count DESC
       LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params,
    );

    const payload = {
      data: result.rows,
      total: countResult.rows[0].count,
      page: parseInt(page, 10),
      limit: parseInt(limit, 10),
      plan: access.planSlug,
    };

    // Cache 5 menit
    await redis.setex(cacheKey, 300, JSON.stringify(payload));

    // Catat cache key ke dalam Redis Set per-user agar invalidasi bisa O(1) tanpa SCAN
    const userCacheSetKey = `user:cache:keys:${req.user.id}`;
    await redis.sadd(userCacheSetKey, cacheKey);
    // Set TTL 10 menit (lebih panjang dari TTL cache 5 menit) agar set selalu ada saat dibutuhkan
    await redis.expire(userCacheSetKey, 600);

    res.json(payload);
  } catch (err) { next(err); }
});

// GET /api/channels/search?q=espn
router.get("/search", async (req, res, next) => {
  try {
    const { q } = req.query;
    const access = await resolvePackageAccess(req.user.id);

    const params = [`%${q}%`];
    let packageFilter = "";
    if (access.hasPackage && !access.includesAll && access.packageId) {
      params.push(access.packageId);
      packageFilter = `AND c.id IN (SELECT channel_id FROM package_channels WHERE package_id = $${params.length})`;
    }

    const result = await db.query(
      `SELECT c.id, c.name, c.category, c.logo_url, c.is_live, c.viewer_count
       FROM channels c
       WHERE c.active = true ${packageFilter}
         AND (c.name ILIKE $1 OR c.category ILIKE $1)
       ORDER BY c.viewer_count DESC
       LIMIT 20`,
      params,
    );
    res.json({ data: result.rows, total: result.rows.length });
  } catch (err) { next(err); }
});

// GET /api/channels/categories — daftar kategori dari channel paket user
router.get("/categories", async (req, res, next) => {
  try {
    const access = await resolvePackageAccess(req.user.id);

    const cacheKey = `channels:categories:${access.planSlug}`;
    const cached = await redis.get(cacheKey);
    if (cached) {
      try {
        const parsed = JSON.parse(cached);
        if (parsed && Array.isArray(parsed.data) && parsed.data.length > 0) {
          return res.json(parsed);
        }
      } catch (e) {}
    }

    const params = [];
    const conditions = [
      "c.active = true",
      "c.category IS NOT NULL",
      "TRIM(c.category) <> ''",
    ];

    if (access.hasPackage && !access.includesAll && access.packageId) {
      params.push(access.packageId);
      conditions.push(
        `c.id IN (SELECT channel_id FROM package_channels WHERE package_id = $${params.length})`,
      );
    }

    const result = await db.query(
      `SELECT TRIM(c.category) AS category, COUNT(*)::int AS count
       FROM channels c
       WHERE ${conditions.join(" AND ")}
       GROUP BY TRIM(c.category)
       ORDER BY count DESC, category ASC`,
      params,
    );

    const payload = { data: result.rows.map((r) => r.category) };
    await redis.setex(cacheKey, 300, JSON.stringify(payload));
    res.json(payload);
  } catch (err) {
    next(err);
  }
});

// GET /api/channels/trending?limit=10&days=30 — paling banyak ditonton
router.get("/trending", async (req, res, next) => {
  try {
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 10, 1), 50);
    const days = Math.min(Math.max(parseInt(req.query.days, 10) || 30, 1), 90);

    const access = await resolvePackageAccess(req.user.id);
    const cacheKey = `channels:trending:v4:${access.planSlug}:${days}:${limit}`;
    const cached = await redis.get(cacheKey);
    if (cached) return res.json(JSON.parse(cached));

    const rows = await getTrendingChannels(db, access, { limit, days });
    const payload = {
      data: rows,
      total: rows.length,
      days,
      limit,
      plan: access.planSlug,
    };

    const cacheTtl = rows.length > 0 ? 120 : 15;
    await redis.setex(cacheKey, cacheTtl, JSON.stringify(payload));
    res.json(payload);
  } catch (err) {
    next(err);
  }
});

async function loadChannelForStream(req, res, next) {
  const access = await resolvePackageAccess(req.user.id);

  const channel = await db.query(
    `SELECT id, stream_url, drm_type, drm_key, user_agent, referer
     FROM channels WHERE id = $1 AND active = true`,
    [req.params.id],
  );
  if (!channel.rows.length) {
    res.status(404).json({ error: "Channel tidak ditemukan" });
    return null;
  }

  // Check if the user's ACTUAL subscription is active (admin bypasses subscription check)
  let isActuallyActive = req.user.role === "admin";
  if (!isActuallyActive) {
    const sub = await db.query(
      `SELECT 1 FROM subscriptions WHERE user_id = $1 AND status = 'active' AND expires_at > NOW() LIMIT 1`,
      [req.user.id],
    );
    isActuallyActive = sub.rows.length > 0;
  }

  if (!isActuallyActive) {
    res.status(403).json({ error: "Subscription tidak aktif", code: "SUBSCRIPTION_EXPIRED" });
    return null;
  }

  if (access.hasPackage) {
    const allowed = await channelAllowedForPackage(
      access.packageId,
      channel.rows[0].id,
      access.includesAll,
    );
    if (!allowed) {
      res.status(403).json({ error: "Channel tidak termasuk paket langganan Anda" });
      return null;
    }
  } else {
    res.status(403).json({ error: "Subscription tidak aktif" });
    return null;
  }

  return channel.rows[0];
}

// POST /api/channels/watch/stop — keluar dari player / background
router.post("/watch/stop", async (req, res, next) => {
  try {
    await clearChannelView(db, req.user.id);
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

// POST /api/channels/:id/watch-ping — heartbeat sedang menonton
// Sengaja ringan: JWT sudah divalidasi oleh authenticate middleware di atas,
// tidak perlu re-check subscription setiap 60 detik (terlalu berat dan bisa
// menyebabkan ping gagal → user hilang dari "Sedang Menonton" di dashboard).
router.post("/:id/watch-ping", async (req, res, next) => {
  try {
    const channelId = parseInt(req.params.id, 10);
    if (!channelId || isNaN(channelId)) {
      return res.status(400).json({ error: "Channel ID tidak valid" });
    }
    // Hanya pastikan channel masih aktif, tanpa re-check subscription
    const ch = await db.query(
      `SELECT id FROM channels WHERE id = $1 AND active = true`,
      [channelId],
    );
    if (!ch.rows.length) {
      return res.status(404).json({ error: "Channel tidak ditemukan" });
    }
    await touchChannelView(db, req.user.id, ch.rows[0].id);
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

// GET /api/channels/:id/stream/qualities — daftar resolusi dari manifest CDN
router.get("/:id/stream/qualities", async (req, res, next) => {
  try {
    const ch = await loadChannelForStream(req, res);
    if (!ch) return;

    const headers = resolveStreamHeaders(ch.stream_url, ch.user_agent, ch.referer);
    const result = await fetchStreamQualities(
      ch.stream_url,
      headers.userAgent,
      headers.referer,
      req.user.id,
    );

    res.json({
      data: result.data,
      masterUrl: result.masterUrl,
      total: result.data.length,
    });
  } catch (err) {
    next(err);
  }
});

// GET /api/channels/:id/stream — generate stream URL + token
router.get("/:id/stream", async (req, res, next) => {
  try {
    const ch = await loadChannelForStream(req, res);
    if (!ch) return;
    const headers = resolveStreamHeaders(ch.stream_url, ch.user_agent, ch.referer);
    const { streamUrl, token, expiresAt } = generateStreamToken(headers.url, req.user.id);

    recordChannelView(db, req.user.id, ch.id).catch(() => {});

    res.json({
      streamUrl,
      token,
      expiresAt,
      drmType: ch.drm_type,
      drmKey: ch.drm_key,
      userAgent: headers.userAgent,
      referer: headers.referer,
    });
  } catch (err) { next(err); }
});

// POST /api/channels (admin only)
router.post("/", isAdmin, async (req, res, next) => {
  try {
    const { name, url, category, logo_url, epg_id } = req.body;
    const result = await db.query(
      `INSERT INTO channels (name, stream_url, category, logo_url, epg_id, active)
       VALUES ($1, $2, $3, $4, $5, true) RETURNING id, name, created_at`,
      [name, url, category, logo_url, epg_id]
    );
    await redis.keys("channels:*").then(keys => keys.length && redis.del(keys));
    res.status(201).json(result.rows[0]);
  } catch (err) { next(err); }
});

export default router;