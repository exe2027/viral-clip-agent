// Rutas de autenticación (extraído de index.ts 2026-11-30 noche,
// sin cambiar comportamiento): login por usuario, logout con
// revocación del token (B1) y /me. requireSession vive aquí
// también: la usan las demás rutas de index.ts.
import type { Env } from "../cloudflare";
import {
  clearSessionCookie,
  createSessionToken,
  extractSessionToken,
  requireTenant,
  sessionCookieHeader,
  tokenFingerprint,
  verifyPassword,
  verifySessionToken,
  type SessionPayload,
} from "../auth";
import { getLoginUser, isTokenRevoked, revokeToken } from "../db";
import { err, json, readJson } from "./http";

export async function requireSession(req: Request, env: Env): Promise<SessionPayload | null> {
  // Cookie o Authorization: Bearer <token> (Brave iOS bloquea la
  // cookie cross-site; el Bearer es la vía alternativa). La sesión
  // solo vale si su tenant es el de ESTE Worker (env.TENANT):
  // una sesión válida del otro tenant da 401 aquí.
  // B1 (Frente 2): un token revocado por logout no vale aunque su
  // firma HMAC siga siendo válida: se comprueba su huella en
  // revoked_tokens (0015). Se prueba cada vía por separado: una
  // cookie revocada no invalida un Bearer nuevo válido, ni al revés.
  const tenant = requireTenant(env);
  const cookie = req.headers.get("Cookie");
  const auth = req.headers.get("Authorization");
  const cookieMatch = /(?:^|;\s*)panel-session=([^;]+)/.exec(cookie ?? "");
  const bearerMatch = /^Bearer\s+(.+)$/i.exec((auth ?? "").trim());
  for (const raw of [cookieMatch?.[1] ?? null, bearerMatch?.[1] ?? null]) {
    if (!raw) continue;
    const payload = await verifySessionToken(raw, env.SESSION_SECRET, tenant);
    if (!payload) continue;
    if (await isRevoked(env, raw)) continue;
    return payload;
  }
  return null;
}

/** ¿Está revocado este token? Un fallo de D1 no cierra la sesión:
 *  sin D1 nada más funciona tampoco, y la migración 0015 se aplica
 *  antes de desplegar este código. */
async function isRevoked(env: Env, token: string): Promise<boolean> {
  try {
    return await isTokenRevoked(env.DB, await tokenFingerprint(token));
  } catch {
    return false;
  }
}

/** Despacha las rutas /api/auth/*: devuelve la Response si la
 *  ruta coincide, o null para que index.ts siga con el resto. */
export async function handleAuthRoutes(env: Env, req: Request, path: string, method: string): Promise<Response | null> {
  // --- Auth: login por usuario (username + contraseña, panel_users).
  // El hash vive en D1 (sembrado con scripts/seed-users.sql); nunca
  // por chat ni en el repo. Cada usuario ve solo su tenant.
  if (path === "/api/auth/login" && method === "POST") {
    const body = await readJson(req);
    const username = typeof body.username === "string" ? body.username.trim() : "";
    const password = typeof body.password === "string" ? body.password : "";
    const user = username ? await getLoginUser(env.DB, username).catch(() => null) : null;
    if (!user || !password || !(await verifyPassword(password, user.password_hash))) {
      return err("Usuario o contraseña incorrectos.", 401);
    }
    // Un Worker = un tenant: el usuario existe pero es del OTRO
    // tenant -> mismo 401 genérico (sin revelar que existe).
    if (user.tenant !== requireTenant(env)) {
      return err("Usuario o contraseña incorrectos.", 401);
    }
    // El token se devuelve ADEMÁS de la cookie (mismo valor
    // body.sig, generado una sola vez): Brave iOS bloquea la
    // cookie cross-site y el front reenvía el token como
    // Authorization: Bearer. La cookie se mantiene tal cual.
    const token = await createSessionToken(user.username, user.tenant, env.SESSION_SECRET);
    const cookie = sessionCookieHeader(token);
    return json({ ok: true, tenant: user.tenant, token }, 200, { "Set-Cookie": cookie });
  }
  if (path === "/api/auth/logout" && method === "POST") {
    // B1 (Frente 2): el logout REVOCA el token en D1 (tabla
    // revoked_tokens, 0015). Sin esto el Bearer seguía valiendo
    // 30 días aunque la cookie se borrara. Se revoca el token que
    // llegue (cookie o Bearer); si no llega ninguno, igual se
    // limpia la cookie. Un fallo al revocar no impide el logout.
    const raw = extractSessionToken(req.headers.get("Cookie"), req.headers.get("Authorization"));
    if (raw) {
      try {
        const payload = await verifySessionToken(raw, env.SESSION_SECRET, requireTenant(env));
        // Sin payload válido no se puede atribuir el token a
        // ningún tenant: no se revoca nada (nunca se inventa
        // "sebastian" como tenant del token).
        if (payload) {
          await revokeToken(env.DB, await tokenFingerprint(raw), payload.sub, payload.tenant, payload.exp);
        }
      } catch {
        // Logout best-effort: la cookie se limpia igual.
      }
    }
    return json({ ok: true }, 200, { "Set-Cookie": clearSessionCookie() });
  }
  if (path === "/api/auth/me" && method === "GET") {
    const session = await requireSession(req, env);
    if (!session) return err("Sin sesión.", 401);
    return json({ ok: true, tenant: session.tenant, sub: session.sub });
  }
  return null;
}
