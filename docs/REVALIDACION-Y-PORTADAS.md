# Revalidación sin workflow nuevo + portadas Facebook/Zernio (2026-12-03)

## Revalidación de la cola vieja

El conector de GitHub no puede subir `.github/workflows/*` (403,
la GitHub App no tiene permiso `workflows`), así que la
revalidación **no depende de actualizar**
`.github/workflows/cerebro-revalidate.yml` (la copia local queda
obsoleta; no se edita porque ese cambio no se podría subir).

Vías que ya corren, ambas ejecutan el mismo código de `main`
(`clipagent/revalidate_pending.py`, gate duro v2):

1. **Piggyback en el cerebro diario**: `clipagent worker --once`
   (workflow `cerebro.yml`, ya en GitHub, disparado por
   `panel-daily`/`panel-start`) termina con
   `run_piggyback(limit=5)`: hasta 5 clips no publicados sin
   gate v2 por corrida, con la sesión del panel de esa corrida.
   Opt-out: `AVC_REVALIDATE_PIGGYBACK=0`. Nunca tumba el cerebro.
2. **Dispatch del Worker cada 6 h** (`panel-revalidate`): el
   workflow que ya está en GitHub corre
   `python -m clipagent.revalidate_pending` desde `main`, así
   que recibe las mejoras del código sin tocar el YAML.

Reglas: tandas acotadas, anti-atasco de 24 h por clip
(`revalidado_gate_v2`), veredicto v2 escrito siempre (pase,
pendiente o rechazado con motivo), fail-closed — sin
verificación el clip sigue retenido por `publishGate` — y nunca
publica por sí misma: publicar sigue siendo el ciclo normal del
Worker con cuotas 3–5 y mismo video en todas las redes.

## Portadas por plataforma

| Plataforma | Vía | Estado |
|---|---|---|
| YouTube | `thumbnails.set` tras subir | best-effort |
| Instagram | `cover_url` firmada en el contenedor REELS | best-effort |
| TikTok Direct | `video_cover_timestamp_ms` = payoff | activo |
| TikTok vía Zernio | `tiktokSettings.video_cover_image_url` (URL firmada 15 min) + `video_cover_timestamp_ms` = payoff | activo desde 2026-12-03 |
| Facebook | `POST /{video-id}/thumbnails` multipart `source` + `is_preferred=true` tras publicar | best-effort desde 2026-12-03 |

Evidencia y límites reales:

- **Zernio** (docs.zernio.com/platforms/tiktok/posts y
  /platforms/tiktok/fields, leídas 2026-12-03):
  `video_cover_image_url` acepta JPG/PNG/WebP ≤20 MB descargable;
  Zernio la rehostea y la cose como primer frame, o la entrega a
  TikTok en cuentas TikTok for Business; si la imagen se salta
  (aspecto muy distinto o fallo), manda
  `video_cover_timestamp_ms`. Por eso mandamos ambos.
- **Facebook** (referencia Graph API
  `video/thumbnails`): crear VideoThumbnail exige vídeo asociado
  a una Página, imagen ≤10 MB y Page token con
  `pages_manage_engagement` (+ `pages_read_user_content`,
  `pages_show_list`). El token guardado se creó para
  `pages_manage_posts`; si no trae esos permisos, Meta rechaza
  la portada, queda registrado en eventos del Worker
  («FB clip #…: portada rechazada (…)») y el reel ya publicado
  no se toca. Para activarla del todo basta reautorizar el Page
  token con esos permisos en Cuentas; el código ya está.
