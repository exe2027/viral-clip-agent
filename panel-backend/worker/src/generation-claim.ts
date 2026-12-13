// Claim atómico de generación «sabías que» (2026-12-13).
//
// El piggyback de generación corre en varios caminos del cerebro
// (worker --once, vod-fallback y desde hoy también live --cut).
// El camino live es una MATRIX de hasta 4 jobs en paralelo por
// tenant: sin claim, los 4 leían el mismo déficit, elegían el
// mismo tema y generaban el mismo vídeo 4 veces (el dedup por
// filas existentes no ve lo que el job vecino aún está
// renderizando, porque la fila nace al final del render).
//
// El claim es UNA fila por tenant con caducidad: INSERT ... ON
// CONFLICT DO UPDATE ... WHERE expires_at <= now es atómico en
// D1/SQLite, así que solo un corredor gana. Al terminar, el
// ganador libera (DELETE con su claim_id); si muere a mitad, la
// caducidad (45 min: un render completo con descargas cabe) deja
// pasar al siguiente. General para seba y kaez: cada tenant tiene
// su fila en SU D1 y su claim no frena al otro.

import type { D1Database } from "./cloudflare";
import type { Tenant } from "./auth";

export const GENERATION_CLAIM_TTL_MS = 45 * 60 * 1000;

export const GENERATION_CLAIM_DDL =
  "CREATE TABLE IF NOT EXISTS sabias_que_generation_claims (" +
  "tenant_id TEXT PRIMARY KEY, claim_id TEXT NOT NULL, " +
  "claimed_at INTEGER NOT NULL, expires_at INTEGER NOT NULL)";

export interface GenerationClaimResult {
  claimed: boolean;
  claimId: string | null;
  expiresAt: number | null;
}

function newClaimId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Intenta tomar el claim de generación del tenant. Atómico: si
 *  otro corredor lo tiene vigente, claimed=false y no se toca
 *  nada. La tabla se asegura aquí (IF NOT EXISTS) además de la
 *  migración 0049/self-migrate, para que el primer piggyback tras
 *  el deploy no dependa de que el cron ya haya corrido. */
export async function claimSabiasGeneration(
  db: D1Database,
  tenant: Tenant,
  nowMs: number = Date.now(),
  ttlMs: number = GENERATION_CLAIM_TTL_MS,
): Promise<GenerationClaimResult> {
  await db.prepare(GENERATION_CLAIM_DDL).run();
  const claimId = newClaimId();
  const expiresAt = nowMs + ttlMs;
  const res = await db
    .prepare(
      "INSERT INTO sabias_que_generation_claims (tenant_id, claim_id, claimed_at, expires_at) VALUES (?, ?, ?, ?) " +
        "ON CONFLICT(tenant_id) DO UPDATE SET claim_id = excluded.claim_id, claimed_at = excluded.claimed_at, expires_at = excluded.expires_at " +
        "WHERE sabias_que_generation_claims.expires_at <= ?",
    )
    .bind(tenant, claimId, nowMs, expiresAt, nowMs)
    .run();
  if ((res.meta.changes ?? 0) === 1) {
    return { claimed: true, claimId, expiresAt };
  }
  const current = await db
    .prepare("SELECT expires_at FROM sabias_que_generation_claims WHERE tenant_id = ?")
    .bind(tenant)
    .first<{ expires_at: number }>()
    .catch(() => null);
  return { claimed: false, claimId: null, expiresAt: current?.expires_at ?? null };
}

/** Libera el claim si sigue siendo del que lo pide. Devuelve
 *  true si liberó. Nunca libera el claim de otro corredor. */
export async function releaseSabiasGeneration(
  db: D1Database,
  tenant: Tenant,
  claimId: string,
): Promise<boolean> {
  if (!claimId) return false;
  await db.prepare(GENERATION_CLAIM_DDL).run().catch(() => undefined);
  const res = await db
    .prepare("DELETE FROM sabias_que_generation_claims WHERE tenant_id = ? AND claim_id = ?")
    .bind(tenant, claimId)
    .run()
    .catch(() => null);
  return (res?.meta.changes ?? 0) === 1;
}
