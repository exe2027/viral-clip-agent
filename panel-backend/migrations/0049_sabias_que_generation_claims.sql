-- 0049: claim atómico de generación «sabías que» (2026-12-13).
--
-- El piggyback de generación corre también en el camino live
-- --cut, que es una matrix de hasta 4 jobs en paralelo por
-- tenant: sin claim, los 4 generaban el mismo tema. Una fila por
-- tenant con caducidad; el INSERT ... ON CONFLICT ... WHERE
-- expires_at <= now de generation-claim.ts deja ganar a uno.
-- Se aplica en AMBOS tenants (seba y kaez, mismo código).

CREATE TABLE IF NOT EXISTS sabias_que_generation_claims (
  tenant_id TEXT PRIMARY KEY,
  claim_id TEXT NOT NULL,
  claimed_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
