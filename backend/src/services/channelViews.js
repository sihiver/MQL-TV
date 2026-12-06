import { db as defaultDb } from "../config/database.js";
import { redis } from "../config/redis.js";

/** Jendela "sedang menonton" di dashboard (harus ada ping dalam interval ini).
 *  App Android mengirim ping tiap 30 detik; 2 menit memberikan toleransi 3–4 ping gagal
 *  sekaligus memastikan STB yang mati listrik mendadak cepat bersih dari dashboard. */
export const WATCH_ACTIVE_MINUTES = 2;

let schemaReadyPromise = null;

export function ensureChannelViewsSchema(db = defaultDb) {
  if (!schemaReadyPromise) {
    schemaReadyPromise = db
      .query(`
        ALTER TABLE channel_views
        ADD COLUMN IF NOT EXISTS started_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
      `)
      .catch((err) => {
        console.warn("Notice: channel_views.started_at check:", err.message);
      });
  }
  return schemaReadyPromise;
}

ensureChannelViewsSchema();

/** Hapus cache trending setelah ada tontonan baru agar unggulan langsung ter-update. */
export async function invalidateTrendingCache() {
  const keys = await redis.keys("channels:trending:v*");
  if (keys?.length) await redis.del(...keys);
}

/**
 * Cek apakah user saat ini sedang aktif menonton channel yang sama tanpa jeda (> WATCH_ACTIVE_MINUTES)
 * dan tanpa berpindah dari channel lain.
 */
async function isContinuingSameActiveChannel(db, userId, channelId) {
  const lastRes = await db.query(
    `SELECT channel_id,
            (viewed_at > NOW() - make_interval(mins => $2::int)) AS is_active
     FROM channel_views
     WHERE user_id = $1
     ORDER BY viewed_at DESC
     LIMIT 1`,
    [userId, WATCH_ACTIVE_MINUTES],
  );
  if (!lastRes.rows.length) return false;
  const last = lastRes.rows[0];
  return Boolean(last.is_active && Number(last.channel_id) === Number(channelId));
}

/**
 * Catat mulai tontonan (analytics: maks. 1 baris baru per user+channel per 30 menit).
 * Jika user berpindah channel atau baru mulai lagi setelah offline, `started_at` di-reset ke NOW(),
 * sedangkan jika hanya reconnect/heartbeat di channel yang sama, `started_at` dipertahankan.
 */
export async function recordChannelView(db, userId, channelId) {
  await ensureChannelViewsSchema(db);
  const continuingSame = await isContinuingSameActiveChannel(db, userId, channelId);

  const updated = await db.query(
    `UPDATE channel_views
     SET viewed_at = NOW(),
         started_at = CASE WHEN $3::boolean THEN COALESCE(started_at, viewed_at) ELSE NOW() END
     WHERE id = (
       SELECT id FROM channel_views
       WHERE channel_id = $1 AND user_id = $2
         AND viewed_at > NOW() - INTERVAL '30 minutes'
       ORDER BY viewed_at DESC
       LIMIT 1
     )
     RETURNING id`,
    [channelId, userId, continuingSame],
  );
  if (updated.rowCount > 0) {
    invalidateTrendingCache().catch(() => {});
    return;
  }

  const inserted = await db.query(
    `INSERT INTO channel_views (channel_id, user_id, started_at, viewed_at)
     SELECT $1, $2, NOW(), NOW()
     WHERE NOT EXISTS (
       SELECT 1 FROM channel_views
       WHERE channel_id = $1
         AND user_id = $2
         AND viewed_at > NOW() - INTERVAL '30 minutes'
     )
     RETURNING id`,
    [channelId, userId],
  );
  if (inserted.rowCount > 0) {
    invalidateTrendingCache().catch(() => {});
  }
}

/**
 * Perpanjang sesi tontonan aktif (dipanggil berkala tiap 30–60 detik dari app TV).
 * Mempertahankan `started_at` awal selama user masih menonton channel yang sama!
 */
export async function touchChannelView(db, userId, channelId) {
  await ensureChannelViewsSchema(db);
  const continuingSame = await isContinuingSameActiveChannel(db, userId, channelId);

  // Jika user sedang menonton channel yang sama (walau sudah >30 menit nonstop!),
  // perbarui baris aktif terakhir agar `started_at` tetap utuh dari awal mulai menonton.
  const updated = await db.query(
    `UPDATE channel_views
     SET viewed_at = NOW(),
         started_at = CASE WHEN $3::boolean THEN COALESCE(started_at, viewed_at) ELSE NOW() END
     WHERE id = (
       SELECT id FROM channel_views
       WHERE channel_id = $1 AND user_id = $2
         AND (
           ($3::boolean AND viewed_at > NOW() - make_interval(mins => $4::int))
           OR viewed_at > NOW() - INTERVAL '30 minutes'
         )
       ORDER BY viewed_at DESC
       LIMIT 1
     )
     RETURNING id`,
    [channelId, userId, continuingSame, WATCH_ACTIVE_MINUTES],
  );
  if (updated.rowCount > 0) return;

  await db.query(
    `INSERT INTO channel_views (channel_id, user_id, started_at, viewed_at)
     VALUES ($1, $2, NOW(), NOW())`,
    [channelId, userId],
  );
}

/**
 * User keluar player / tekan Home / app ke background.
 * Jangan hapus riwayat channel_views — dipakai untuk unggulan/trending.
 * Geser SELURUH baris aktif milik user di dalam jendela WATCH_ACTIVE_MINUTES ke masa lalu
 * (bukan hanya LIMIT 1) agar channel sebelumnya saat zap cepat tidak muncul lagi sebagai zombie!
 */
export async function clearChannelView(db, userId) {
  await db.query(
    `UPDATE channel_views
     SET viewed_at = NOW() - make_interval(mins => $1::int) - INTERVAL '1 second'
     WHERE user_id = $2
       AND viewed_at > NOW() - make_interval(mins => $1::int)`,
    [WATCH_ACTIVE_MINUTES, userId],
  );
}

/**
 * Channel paling banyak ditonton dalam N hari terakhir (sesuai paket langganan).
 */
export async function getTrendingChannels(db, access, { limit = 10, days = 30 } = {}) {
  if (!access.hasPackage) {
    return [];
  }

  const params = [];
  const conditions = [
    "c.active = true",
    "COALESCE(c.is_live, true) = true",
  ];

  if (!access.includesAll && access.packageId) {
    params.push(access.packageId);
    conditions.push(
      `c.id IN (SELECT channel_id FROM package_channels WHERE package_id = $${params.length})`,
    );
  }

  params.push(days);
  const daysIdx = params.length;
  params.push(limit);
  const limitIdx = params.length;

  const where = conditions.join(" AND ");

  // Satu baris per nama channel (hindari duplikat import M3U dengan id berbeda)
  const result = await db.query(
    `WITH channel_stats AS (
       SELECT c.id, c.name, c.category, c.logo_url, c.is_live, c.viewer_count,
              COUNT(cv.id)::int AS views_30d
       FROM channels c
       LEFT JOIN channel_views cv
         ON cv.channel_id = c.id
        AND cv.viewed_at > NOW() - make_interval(days => $${daysIdx}::int)
       WHERE ${where}
       GROUP BY c.id
     ),
     deduped AS (
       SELECT *,
              ROW_NUMBER() OVER (
                PARTITION BY LOWER(TRIM(name))
                ORDER BY views_30d DESC, id ASC
              ) AS rn
       FROM channel_stats
     )
     SELECT id, name, category, logo_url, is_live, viewer_count, views_30d
     FROM deduped
     WHERE rn = 1 AND views_30d > 0
     ORDER BY views_30d DESC, name ASC
     LIMIT $${limitIdx}`,
    params,
  );

  return result.rows;
}
