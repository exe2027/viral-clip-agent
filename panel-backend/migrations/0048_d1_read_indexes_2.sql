-- 0048: índices para bajar rows_read de D1 (2026-12-10).
-- Segundo aviso de Cloudflare (9 y 10-dic, 77% del límite diario
-- gratis de 5.000.000 rows_read; 9-dic total 4.877.055).
-- Se aplica en AMBOS tenants (clips-avc y clips-avc-kaez) por la
-- vía self-migrate desde dentro del Worker (self-migrate.ts),
-- como la 0046/0047: el token Cloudflare guardado no tiene
-- scope D1, pero el Worker ya tiene binding D1 a su base.

CREATE INDEX IF NOT EXISTS idx_jobs_posted_day ON jobs (tenant_id, platform, language, kind, state, posted_day);
CREATE INDEX IF NOT EXISTS idx_clips_same_moment ON clips (tenant_id, influencer_id, language, archived, start_sec, end_sec);
CREATE INDEX IF NOT EXISTS idx_clips_queue ON clips (tenant_id, archived, status, language, score);
CREATE INDEX IF NOT EXISTS idx_jobs_health ON jobs (tenant_id, kind, platform, language, state, updated_at);
CREATE INDEX IF NOT EXISTS idx_jobs_state_updated ON jobs (tenant_id, state, updated_at);
CREATE INDEX IF NOT EXISTS idx_jobs_busy ON jobs (tenant_id, kind, language, state, clip_id, platform);
CREATE INDEX IF NOT EXISTS idx_jobs_tenant_created ON jobs (tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_clips_tenant_created ON clips (tenant_id, created_at DESC);
