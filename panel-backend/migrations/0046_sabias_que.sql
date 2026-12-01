-- 0046: módulo "SABÍAS QUE" (2026-11-30).
--
-- Videos explicados narrados (máx. 60 s, vertical 1080x1920, solo
-- gameplay sin webcam, voz Nandez en ES / Adrian en EN por Fish
-- Audio, plantilla Rubius real, crédito de fuente en pantalla).
-- Regla dura: footage real que concuerde plano por plano con el
-- guion, o no se hace el video. NADA se publica sin el sí del
-- usuario: los "sabías que" NUNCA se auto-encolan por el ciclo del
-- Worker; solo entran a la cola por aprobación manual
-- (estado listo -> en_cola) y solo se publican con jobs
-- kind='publish_sabias_que' creados desde POST /:id/encolar.
--
-- Se aplica en AMBOS tenants (clips-avc y clips-avc-kaez): el
-- módulo es multi-tenant como clips (tenant_id obligatorio en
-- todo). NO se ha aplicado en vivo en esta rama: solo el archivo.
-- Ver panel-backend/SABIAS-QUE.md.

CREATE TABLE sabias_que (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id TEXT NOT NULL,
  tema TEXT NOT NULL,
  tipo TEXT NOT NULL CHECK (tipo IN ('tutorial','easter_egg','bug_glitch','dato_curioso','secreto','truco','actualizacion')),
  idioma TEXT NOT NULL DEFAULT 'es' CHECK (idioma IN ('es','en')),
  fuente_autor TEXT NOT NULL DEFAULT '',
  fuente_url TEXT NOT NULL DEFAULT '',
  fuente_credito TEXT NOT NULL DEFAULT '',
  guion TEXT NOT NULL DEFAULT '',
  voz TEXT NOT NULL DEFAULT 'nandez' CHECK (voz IN ('nandez','adrian')),
  estado TEXT NOT NULL DEFAULT 'borrador' CHECK (estado IN ('borrador','en_revision','listo','en_cola','publicado','rechazado')),
  video_r2_key TEXT NOT NULL DEFAULT '',
  verificacion TEXT NOT NULL DEFAULT '',
  seo_title TEXT NOT NULL DEFAULT '',
  seo_description TEXT NOT NULL DEFAULT '',
  seo_tags TEXT NOT NULL DEFAULT '',
  score INTEGER,
  seo_score INTEGER,
  platforms TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX sabias_que_tenant_estado ON sabias_que (tenant_id, estado);
CREATE INDEX sabias_que_tenant_idioma_estado ON sabias_que (tenant_id, idioma, estado);
CREATE INDEX sabias_que_tenant_fuente_url ON sabias_que (tenant_id, fuente_url);

-- Un job puede referenciar un "sabías que" en vez de un clip:
-- kind='publish_sabias_que' + sabias_que_id, con clip_id NULL.
-- La idempotencia es la misma UNIQUE de jobs.idempotency_key
-- (sha256(sabias_que|id|platform|cuenta|fecha)).
ALTER TABLE jobs ADD COLUMN sabias_que_id INTEGER;
CREATE INDEX jobs_sabias_que ON jobs (sabias_que_id, platform);

-- Auditoría de cada pasada del descubridor (ver discover.ts):
-- una fila por corrida y proveedor, con cuántos candidatos vio,
-- cuántos insertó como borrador y cuántos descartó por duplicado.
CREATE TABLE sabias_que_discovery_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id TEXT NOT NULL,
  ran_at INTEGER NOT NULL,
  provider TEXT NOT NULL,
  found INTEGER NOT NULL DEFAULT 0,
  inserted INTEGER NOT NULL DEFAULT 0,
  skipped_dup INTEGER NOT NULL DEFAULT 0,
  error TEXT NOT NULL DEFAULT ''
);
CREATE INDEX sabias_que_discovery_runs_tenant ON sabias_que_discovery_runs (tenant_id, ran_at);

-- Cola INDEPENDIENTE (REGLA 2026-11-30 11:43): los "sabías que"
-- NO compiten con los clips: sus cupos diarios/rolling son
-- propios. publish_slots (0022) sigue siendo SOLO de clips; los
-- "sabías que" reservan en su propia tabla, con la misma forma y
-- la misma semántica (un cupo por tenant+plataforma+idioma+día).
-- Sin esta tabla, un clip reservaría cupo de un sabías que y
-- viceversa (gate.ts: readPublishSlot/reservePublishSlot eligen
-- la tabla por kind del job).
CREATE TABLE sabias_que_publish_slots (
  tenant_id TEXT NOT NULL,
  platform TEXT NOT NULL,
  language TEXT NOT NULL,
  day TEXT NOT NULL,
  reserved_count INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, platform, language, day)
);
