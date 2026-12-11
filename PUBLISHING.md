# Publicación — Bloque 7 del tribunal

> **Estado vigente 2026-12-09:** cuotas 6/día por red social/canal (piso=tope=6 total por plataforma × idioma, clips+«sabías que» juntos), espaciado 90–120 min sin franjas fijas, mismo vídeo en todas las redes del tenant (solo difiere idioma), gate v2 fail-closed y verificador de subidas (`GET /api/publish-health`, tarjeta en el panel). Lo histórico de abajo que contradiga esto queda reemplazado; manda README §2026-12-09.

`publisher.py` es el único módulo que publica. Nada se publica solo:
todo clip pasa por cola → revisión → aprobación → publicación, y la
lista blanca se verifica EN EL MOMENTO de publicar.

## El mapa: qué se publica cómo

| Plataforma | Modo | ¿Directo por API? |
|---|---|---|
| YouTube Shorts | API oficial (Data API v3, `videos.insert`) | **Sí, la única** |
| TikTok | Draft-first (paquete manual) | No, hasta app aprobada + auditoría en verde |
| Instagram Reels | Draft-first (paquete manual) | No, hasta cuenta Profesional + Page vinculada |
| Facebook Reels | Draft-first (paquete manual) | No, hasta Page + rol + token |

Interfaz común por plataforma: `publish_draft()` / `publish()` / `status()`.
`publish()` sin `--live` es dry-run: valida y no sube nada.

## YouTube Shorts por API

### OAuth 2.0 (pasos, sin credenciales creadas aquí)

1. Proyecto en Google Cloud con **YouTube Data API v3** habilitada.
2. Credenciales OAuth → **ID de cliente de escritorio** → descargar
   como `client_secrets.json` en la raíz del repo (está en `.gitignore`,
   nunca se sube a GitHub).
3. Primera ejecución: flujo de consentimiento con el scope
   `https://www.googleapis.com/auth/youtube.upload` → se guarda
   `token.json` (también ignorado por git).
4. Subida: `videos.insert`, partes `snippet` + `status`, video
   1080x1920, título ≤60 car., descripción, tags ≤15, categoría 20
   (Gaming), `privacyStatus` `public` (o `unlisted` para revisar
   primero y luego pasar a público en YouTube Studio).

Librería: `google-api-python-client` + `google-auth-oauthlib`
(`pip install google-api-python-client google-auth-oauthlib`).
Sin ella, `publish()` se niega; sin `client_secrets.json` /
`token.json`, también.

### Cuota (lo que manda el tope diario)

CORREGIDO 2026-11-17 (el valor anterior, 1.600 u./subida y ~6/día,
era el de antes de dic 2025; ver `limits.yaml` y el historial
oficial de revisiones de la YouTube Data API v3):

- `videos.insert` cuesta **1 unidad** en su propio bucket "Video
  Uploads", por defecto **100 llamadas/día** (valor conservador;
  el historial del 2 nov 2026 habla de 10.000 unidades/día en ese
  bucket). El pool compartido de **10.000 unidades/día** es solo
  para el resto de métodos (`thumbnails.set` 50 u., lecturas...).
- Máximo por cuota: **100 Shorts/día**. La cuota YA NO limita el
  plan del proyecto: **1-2/día**, muy por debajo en cualquier caso.
- La cuota se resetea a medianoche hora del Pacífico (EE. UU.).
  Si se agota, la API devuelve 403 `quotaExceeded`: esperar al día
  siguiente, no insistir.
- Desde el 2 nov 2026, los videos subidos desde proyectos no
  verificados YA NO quedan bloqueados en modo privado.

## Draft-first: TikTok, Instagram, Facebook

`publish_draft()` genera en `drafts/<clip>_<plataforma>/`:

- `draft.json` — paquete completo (archivo, caption, hashtags,
  portada, reglas de duración y subtítulos, estado de lista blanca).
- `UPLOAD.txt` — instrucciones de subida manual, con el caption
  listo para copiar.

Nunca hay publicación directa sin auditoría aprobada: `publish()`
en estas plataformas devuelve el draft y se niega mientras la
auditoría no esté en verde. El cliente de subida directa por API
(TikTok Direct Post, Graph API) NO está implementado todavía: es
trabajo futuro, después de que cada cuenta pase su auditoría.

### Etiqueta de juego en Instagram (observado 2026-12-01)
- Los reels de GTA 6 publicados por Graph API salen etiquetados
  por Instagram como «Grand Theft Auto V» (2013) en la sección
  Juegos — visto en el reel de DjMariio (carreras de GTA 6,
  30-nov). La API no tiene parámetro de juego: el contenedor solo
  manda `media_type=REELS`, `video_url` y `caption` (ver
  `panel-backend/worker/src/publish/instagram.ts`); la categoría
  interna del panel es «GTA VI». La etiqueta la pone Instagram por
  detección automática, y GTA VI (lanzado 19-nov-2026) aún no está
  en su catálogo: cae en GTA V, el más parecido. No se arregla
  desde el código ni editando el reel ya publicado (Editar solo
  permite caption, etiquetas de personas, ubicación y texto
  alternativo). Cuando Meta agregue GTA VI al catálogo, los reels
  nuevos deberían etiquetarse bien solos; vigilar el próximo reel
  de Instagram antes de tocar nada.

## Auditoría de cuentas — `audit_accounts()`

Checklist pasa/no-pasa por cuenta. Sin fila en verde, esa cuenta
queda en draft-first (o bloqueada). Estado real a 2026-11-16
(`python publisher.py audit`):

| Cuenta | Estado | Lo que falta |
|---|---|---|
| YouTube ES (cuenta principal) | 🟡 AMBER | Verificar canal + OAuth (client_secrets.json / token.json) |
| TikTok ES (cuenta principal) | 🟡 AMBER | App aprobada en TikTok for Developers + scopes `video.upload`, `user.info.basic` (1-4 sem.) |
| Instagram ES (cuenta principal) | 🟡 AMBER | Cuenta creada por el usuario el 2026-11-16 y vinculada a la Página del canal (pendiente de verificar por API que sea Profesional) |
| Facebook Page (Página del canal) | 🟡 AMBER | Page creada por el usuario el 2026-11-16; luego rol admin/editor + Page access token (pendiente de verificar por API) |

Checklist por cuenta:

- **YouTube:** canal creado, canal verificado, OAuth configurado,
  cuota suficiente, sin strikes.
- **TikTok:** cuenta creada, app aprobada, scopes `video.upload` +
  `user.info.basic`.
- **Instagram:** cuenta creada, cuenta Profesional (Creator/Business),
  Página de Facebook vinculada.
- **Facebook:** Página creada, rol admin/editor, Page access token.

El estado YA NO vive en `accounts.yaml` (Fase 3.2): se CALCULA
comprobando credenciales reales (tokens/ y client_secrets.json) y
sondas de solo lectura (`clipagent doctor`). `accounts.yaml` solo
guarda handles y nombres. Lo que exige una llamada a la API queda
"sin verificar" (ámbar), nunca inventado en verde.

## Cola de publicación

Estados (diseño de `jobqueue.py`, creado en paralelo por otro agente;
este módulo es compatible con él):

```
queued → ready_for_review → approved → published / failed
```

Más dos estados propios de este módulo:

- `draft` — paquete manual generado, sin publicar (draft-first).
- `quarantined` — terminal, rechazo por copyright/contenido.

La cola persiste en `publish_queue.json`. Flujo:

1. `enqueue(clip, plataforma)` — el clip entra en `queued`.
2. Revisión humana en el panel → `ready_for_review`.
3. Aprobación del usuario → `approved` (con `scheduled_for` opcional).
4. `publish()` → `published` (con `platform_id`) o `failed`.

## Topes (reglas de publicación 2026-11-19)

| Plataforma | Plan/día | Techo/día | Días/semana |
|---|---|---|---|
| YouTube Shorts | 1 | 2 (cuota: 100) | 4-5 |
| TikTok | 2 | 3 | 5-6 |
| Instagram Reels | 1 | 2 | 4-5 |
| Facebook Reels | 1 | 2 | 4-5 |

- **Ritmo normal por defecto.** Al máximo duro solo si la cuenta
  tiene > 30 días sin restricción, hay clips en cola con puntaje
  viral alto y las últimas 7 publicaciones mantienen o suben su
  alcance.
- **Rolling 24 h:** nunca más de 3 publicaciones por cuenta en 24
  horas móviles (ventana rolling, no día calendario).
- **Espaciamiento:** mínimo 3 h entre subidas en la misma cuenta
  (4 h en YouTube Shorts), mínimo absoluto 5 min. Mismo clip en
  distintas plataformas: 15-30 min como mínimo (ideal 12-24 h, con
  archivos y metadatos distintos). Nunca el mismo clip en dos
  cuentas de la misma plataforma el mismo día.
- **Franja (vuelve 2026-11-19; la decisión 2026-11-18 "sin franja"
  queda revocada):** mañana 12:00-14:00, tarde 18:00-20:00, noche
  21:00-23:00 (hora Chile). 1 vídeo/día: tarde o noche. 2 o más:
  una en mediodía y otra en la noche. La hora exacta varía ±10 min
  cada día, nunca la misma hora exacta todos los días. Las franjas
  se aplican al planificar el día (`plan_daily()` / `publisher.py
  plan`); `check_limits()` no bloquea por hora salvo
  `enforce_window=True`.
- **Cuentas nuevas (calentamiento):** cuenta nueva si tiene menos
  de 14 días O menos de 20 publicaciones. Semana 1: máx 1/día en
  días alternos o diarios, sin ráfagas. Semana 2: máx 1/día todos
  los días. Desde la semana 3: ritmo normal. Subir de nivel solo
  si no hubo avisos, restricciones ni caídas bruscas de alcance.
  (Reemplaza la madurez vieja "30 días + 10 publicaciones".)
- **Anti-spam:** cada plataforma recibe su propia versión (título,
  descripción y hashtags distintos, sin marca de agua de otra app);
  no reutilizar el mismo texto exacto dos veces el mismo día;
  hashtags máx 5 en Instagram, 3-5 en el resto. Un clip sin aporte
  propio (subtítulos, zoom, edición, hook) se marca
  `requiere_edicion` y NO se publica. Nada de likes, comentarios o
  seguimientos automatizados.
- **Cola:** ordenada por puntaje viral, repartida entre
  plataformas; lo que no cabe pasa al día siguiente. Un día libre
  por semana por cuenta (rotación).
- **Bajar a 1/día o pausar 48 h** si hay error de spam, límite de
  API, aviso, shadowban sospechoso, alcance < 30% del promedio en
  3 vídeos seguidos o cualquier restricción: avisar al usuario y
  no reintentar.
- **No a la misma hora en las 4 plataformas:** escalonar (YT tarde,
  TikTok noche, etc.) para que no parezca una subida coordinada.

## Plan diario — `publisher.py plan` (regla 9)

```bash
python -m clipagent.publish plan --clips clips.json [--date 2026-11-20]
```

Devuelve el plan diario en JSON (`fecha`, `publicaciones` con
`clip_id`, `plataforma`, `cuenta`, `hora_local`, `titulo`,
`descripcion`, `hashtags`, `motivo`; `en_cola`; `alertas`),
verificado contra las secciones 2, 3 y 4 antes de devolverlo: lo
que no cumple va a la cola. Solo planifica, nunca publica nada.

## Errores y reintentos (regla 8)

| Error | Acción |
|---|---|
| Temporal (red, 429, 5xx) | Reintento con espera creciente **5, 15, 45 min**, máx 3 intentos (`next_retry()`) |
| Spam o límite (`spam_risk_too_many_posts`, límite de publicaciones) | **Detener esa cuenta**, reprogramar al día siguiente, **NO reintentar el mismo día** |
| Formato (400, archivo, título, duración) | Corregir y **1 reintento**; el 2º fallo va a cuarentena |
| Copyright / contenido / reutilización (403, claim, strike, Content ID) | **Cuarentena inmediata**, revisión humana, **nunca reintento ciego** |

Nunca esquivar un límite cambiando de cuenta, de IP o de método.

## Lista blanca — verificación AL PUBLICAR

`influencers.yaml` (Bloques 8+9, fuente canónica) es la lista de
streamers que subió el usuario. REGLA DEL USUARIO (2026-11-16):
estar en la lista YA es permiso — no hay ficha que registrar ni
contacto previo. `allowed_streamers.yaml` es un atajo
con el mismo fin (formato simple `streamers: [{name, ...}]`) y también
se lee. `check_whitelist()` relee ambas **en cada publicación**: si
el streamer ya no está en la lista entre la detección y la subida, la
subida se bloquea aunque el clip ya estuviera aprobado.

- **Hoy (2026-11-16): la lista tiene a IlloJuan (concedido).**
  Coker, Locones y peereira7/NoraExplorer tienen clips de prueba,
  pero NO se publican: no están en la lista.
- Sin streamer identificado en el manifiesto → bloqueado.

## Rechazos y cuarentena — `handle_rejection()`

| Rechazo | Acción |
|---|---|
| Error de formato (400, archivo, título, duración) | Corregir y **1 reintento**; el 2º fallo va a cuarentena |
| Copyright / contenido / reutilización (403, claim, strike, Content ID) | **Cuarentena inmediata**, revisión humana, **nunca reintento ciego** |

La cuarentena es un estado terminal en la cola (`quarantined`, con
el motivo guardado). Sacar un clip de cuarentena es decisión humana
explícita, nunca automática.

## Uso

```bash
# Auditoría de las 4 cuentas ES
python publisher.py audit

# Validar una subida sin subir nada (dry-run, modo por defecto)
python publisher.py dry-run --clip runs/kick-coker-01a1dffd/clips/clip_01_t03h14m50s_s56.5_r14h1_v2.mp4 --platform youtube_shorts

# Generar paquete manual (TikTok / IG / FB)
python publisher.py draft --clip <clip.mp4> --platform tiktok

# Subida real a YouTube (exige OAuth + dry-run en verde + --live)
python publisher.py publish --clip <clip.mp4> --platform youtube_shorts --live
python publisher.py publish --clip <clip.mp4> --platform youtube_shorts --live --privacy unlisted

# Estado de una plataforma
python publisher.py status --platform youtube_shorts

# Mandar un ítem a cuarentena
python publisher.py quarantine --clip <clip.mp4> --platform tiktok --reason "copyright"
```

## Prueba 2026-11-16 (dry-run, sin subir nada)

Clip: Coker, `runs/kick-coker-01a1dffd/clips/clip_01_t03h14m50s_s56.5_r14h1_v2.mp4`
(1080x1920, 60,0 s, 17,7 MB, con subtítulos quemados y layout apilado).

Dry-run YouTube (`python publisher.py dry-run ... --platform youtube_shorts`):
exit 1, `would_publish: false`.

- ✅ Paquete: archivo, resolución, duración, título (32 car.),
  10 tags, caption — todo pasa. Topes: 0/3 hoy. Cuota: plan 3/día =
  4.800 / 10.000 unidades.
- ❌ **Lista blanca: `coker` NO está en la lista blanca**
  (`influencers.yaml` y `allowed_streamers.yaml` vacíos). Bloqueo duro.
- ❌ **Auditoría YT: amber** — canal sin verificar, sin OAuth.
- ❌ **OAuth: sin `client_secrets.json` / `token.json`.**

Auditoría (`python publisher.py audit`): YT 🟡 AMBER, TikTok 🟡 AMBER,
Instagram 🔴 RED, Facebook 🔴 RED. Ninguna cuenta en verde: hoy
TODO es draft-first y nada se puede publicar por API.

Draft TikTok del mismo clip: generado en
`drafts/clip_01_t03h14m50s_s56.5_r14h1_v2_tiktok/` con advertencia
de lista blanca — el paquete existe, pero **no se sube**: Coker no
está en la lista blanca.

## Lo que falta para publicar de verdad

1. Que el streamer esté en la lista blanca que sube el usuario
   (`influencers.yaml` / `allowlist` en `config.yaml`): estar en
   la lista = permiso ya dado (2026-11-16). IlloJuan ya está.
2. YouTube: verificar el canal + OAuth (`client_secrets.json`, `token.json`).
3. TikTok: crear y aprobar la app en TikTok for Developers (1-4 sem.).
4. Instagram: crear la cuenta (reintentar códigos) → Profesional →
   vincular Page.
5. Facebook: crear la Page El Clip de GTA 6 → rol + token.
6. Aprobación del usuario por clip (cola `approved`) antes de cada subida.
