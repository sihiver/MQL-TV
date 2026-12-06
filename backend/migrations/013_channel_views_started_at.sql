-- Migration 013: pisahkan waktu mulai menonton (started_at) dari waktu heartbeat terakhir (viewed_at)
-- agar durasi "Sedang Menonton" di dashboard menghitung lama menonton sebenarnya, bukan ter-reset tiap heartbeat.

ALTER TABLE channel_views
  ADD COLUMN IF NOT EXISTS started_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
