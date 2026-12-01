// Helpers HTTP del Worker (extraído de index.ts 2026-11-30 noche,
// sin cambiar comportamiento): respuesta JSON, error JSON y lectura
// tolerante del body. Los usan index.ts y las rutas de routes/.

export const json = (data: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json", ...headers } });

export const err = (message: string, status = 400) => json({ ok: false, error: message }, status);

export async function readJson(req: Request): Promise<Record<string, unknown>> {
  try {
    return (await req.json()) as Record<string, unknown>;
  } catch {
    return {};
  }
}
