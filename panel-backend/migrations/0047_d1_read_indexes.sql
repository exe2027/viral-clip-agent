-- 0047: índices para bajar rows_read de D1 (2026-12-01).
--
-- Aviso de Cloudflare del 1-dic 08:32: la cuenta Vikingosfoodspa
-- llegó al 76% del límite diario gratis de D1 (5.000.000
-- rows_read). Causa en código: countPublishedLast24h
-- (db.ts:1575) y projectedRolling (floor.ts:52-115) escanean todos
-- los jobs posted del tenant porque ningún índice cubre
-- (tenant_id, platform, language, kind, state, updated_at); y
-- nextDueJobAt (cycle-gate.ts:159) / dueJobs escanean jobs por
-- tenant+state sin índice sobre next_run_at.
--
-- Se aplica en AMBOS tenants (clips-avc y clips-avc-kaez) por la
-- vía self-migrate desde dentro del Worker (self-migrate.ts), como
-- la 0046: el token Cloudflare guardado no tiene scope D1 (401 en
-- /d1/database), pero el deploy por wrangler sí funciona y el
-- Worker ya tiene binding D1 a su base.
--
-- idx_clip_stats_tenant_recorded: soporte para listClipStats
-- acotada a LIMIT 500 (db.ts); sin este índice el ORDER BY +
-- LIMIT no evita el escaneo de toda la tabla del tenant.

CREATE INDEX IF NOT EXISTS idx_jobs_rolling ON jobs (tenant_id, platform, language, kind, state, updated_at);
CREATE INDEX IF NOT EXISTS idx_jobs_due ON jobs (tenant_id, state, next_run_at);
CREATE INDEX IF NOT EXISTS idx_clip_stats_tenant_recorded ON clip_stats (tenant_id, recorded_at DESC, id DESC);
