import { db } from "../config/database.js";
import { redis } from "../config/redis.js";

const banKey = (userId) => `banned:${userId}`;
const authStateKey = (userId) => `authstate:${userId}`;
const AUTH_STATE_TTL_SEC = 300;
const REVOKED_REDIS_TTL_SEC = 60 * 60 * 24 * 90;

let schemaReadyPromise = null;

/**
 * Pastikan tabel refresh_tokens serta kolom users.token_version & refresh_tokens.revoked tersedia.
 * Aman dipanggil berkali-kali (idempotent).
 */
export function ensureSessionSchema() {
  if (!schemaReadyPromise) {
    schemaReadyPromise = db
      .query(`
        CREATE TABLE IF NOT EXISTS refresh_tokens (
          id SERIAL PRIMARY KEY,
          user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          token TEXT NOT NULL UNIQUE,
          expires_at TIMESTAMPTZ NOT NULL,
          revoked BOOLEAN NOT NULL DEFAULT FALSE,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE INDEX IF NOT EXISTS idx_refresh_tokens_user_id ON refresh_tokens (user_id);
        CREATE INDEX IF NOT EXISTS idx_refresh_tokens_expires_at ON refresh_tokens (expires_at);
        ALTER TABLE users ADD COLUMN IF NOT EXISTS token_version INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE refresh_tokens ADD COLUMN IF NOT EXISTS revoked BOOLEAN NOT NULL DEFAULT FALSE;
      `)
      .catch((err) => {
        console.warn("Notice: session schema check:", err.message);
      });
  }
  return schemaReadyPromise;
}

// Jalankan saat modul dimuat
ensureSessionSchema();

/**
 * Ambil status autentikasi user (exists, banned, tokenVersion) dengan cache Redis singkat.
 */
export async function getUserAuthState(userId) {
  if (!userId) {
    return { exists: false, banned: true, tokenVersion: -1 };
  }

  try {
    const cachedRaw = await redis.get(authStateKey(userId));
    if (cachedRaw) {
      const parsed = JSON.parse(cachedRaw);
      if (parsed && typeof parsed.tokenVersion === "number") {
        return parsed;
      }
    }
  } catch (_) {}

  await ensureSessionSchema();
  const row = await db.query(
    "SELECT banned, COALESCE(token_version, 0) AS token_version FROM users WHERE id = $1",
    [userId],
  );

  let state;
  if (!row.rows.length) {
    state = { exists: false, banned: true, tokenVersion: -1 };
  } else {
    const bannedFlag = (await redis.get(banKey(userId))) === "1" || !!row.rows[0].banned;
    state = {
      exists: true,
      banned: bannedFlag,
      tokenVersion: Number(row.rows[0].token_version ?? 0),
    };
  }

  try {
    await redis.setex(authStateKey(userId), AUTH_STATE_TTL_SEC, JSON.stringify(state));
  } catch (_) {}

  return state;
}

export async function invalidateUserAuthState(userId) {
  try {
    await redis.del(authStateKey(userId));
  } catch (_) {}
}

/** Cek apakah user diblokir (kompatibel dengan pemanggil lama). */
export async function isUserBanned(userId) {
  const state = await getUserAuthState(userId);
  return !state.exists || state.banned;
}

/**
 * Cabut seluruh sesi & refresh token milik user (mis. Logout Paksa dari admin, ganti password, atau ban).
 * Menaikkan token_version sehingga semua access token & refresh token lama langsung ditolak permanen.
 */
export async function revokeAllUserSessions(userId) {
  await ensureSessionSchema();

  const updated = await db.query(
    `UPDATE users
     SET token_version = COALESCE(token_version, 0) + 1
     WHERE id = $1
     RETURNING token_version, banned`,
    [userId],
  );

  try {
    const tokensRes = await db.query(
      `UPDATE refresh_tokens
       SET revoked = TRUE
       WHERE user_id = $1
       RETURNING token`,
      [userId],
    );
    for (const r of tokensRes.rows) {
      if (r.token) {
        try { await redis.del(`refresh:${r.token}`); } catch (_) {}
        try { await redis.setex(`blacklist:refresh:${r.token}`, REVOKED_REDIS_TTL_SEC, "1"); } catch (_) {}
      }
    }
  } catch (_) {}

  try { await redis.del(`refresh:${userId}`); } catch (_) {}
  await invalidateUserAuthState(userId);

  if (updated.rows.length > 0) {
    const state = {
      exists: true,
      banned: !!updated.rows[0].banned,
      tokenVersion: Number(updated.rows[0].token_version ?? 0),
    };
    try {
      await redis.setex(authStateKey(userId), AUTH_STATE_TTL_SEC, JSON.stringify(state));
    } catch (_) {}
    return state.tokenVersion;
  }
  return 0;
}

/** Terapkan status ban & cabut seluruh sesi jika user di-ban. */
export async function applyUserBanState(userId, banned) {
  if (banned) {
    try { await redis.set(banKey(userId), "1"); } catch (_) {}
    await revokeAllUserSessions(userId);
  } else {
    try { await redis.del(banKey(userId)); } catch (_) {}
    await invalidateUserAuthState(userId);
  }
}

/** Bersihkan & tandai cache auth saat user dihapus dari database. */
export async function cleanupDeletedUserAuth(userId) {
  try { await redis.setex(banKey(userId), 86400, "1"); } catch (_) {}
  try { await redis.del(`refresh:${userId}`); } catch (_) {}
  try {
    await redis.setex(
      authStateKey(userId),
      86400,
      JSON.stringify({ exists: false, banned: true, tokenVersion: -1 }),
    );
  } catch (_) {}
}
