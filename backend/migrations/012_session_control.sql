-- Migration 012: kontrol sesi pengguna (token_version & status pencabutan refresh token).
-- Memastikan sesi user tidak pernah logout sendiri walaupun Redis restart atau >90 hari,
-- namun langsung gugur permanen saat logout manual di app atau dicabut manual di backend.

ALTER TABLE users
    ADD COLUMN IF NOT EXISTS token_version INTEGER NOT NULL DEFAULT 0;

ALTER TABLE refresh_tokens
    ADD COLUMN IF NOT EXISTS revoked BOOLEAN NOT NULL DEFAULT FALSE;
