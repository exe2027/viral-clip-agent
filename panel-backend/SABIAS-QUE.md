# Módulo "SABÍAS QUE" (0046, 2026-11-30)

Videos explicados narrados de GTA 6: máx. 60 s, vertical 1080×1920,
solo gameplay sin webcam, voz Nandez en español / Adrian en inglés
(por Fish Audio), plantilla Rubius real (`clipagent/rubius.py`:
banner amarillo #FDD227 + subtítulos una palabra blanca a la vez),
crédito de fuente en pantalla.

**Regla dura:** footage real que concuerde plano por plano con el
guion, o no se hace el video.

**Regla de publicación (orden del usuario 2026-11-30 13:02):** los
"sabías que" se publican SOLOS cuando están listos y verificados
(reemplaza la regla anterior de sí por pieza). El ciclo del Worker
encola solo un "sabías que" en estado `listo` CON verificación
plano por plano aprobada (ver "Activación y auto-publicación").
Sin verificación aprobada NO se encola nunca, ni solo ni a mano
(el botón Encolar también exige `listo`, y a `listo` solo se llega
con guion + verificación). También se puede encolar a mano desde
`listo` con el botón Encolar; los jobs son `kind='publish_sabias_que'`.

> **Estado del despliegue (2026-11-30): NADA desplegado, NADA migrado
> en vivo.** Solo código en la rama `fix/sabias-que-panel-2026-11-30`.
> La migración `0046_sabias_que.sql` existe solo como archivo; no se
> ha aplicado a ninguna D1 (ni `clips-avc` ni `clips-avc-kaez`).
> Sin aplicar la migración, los endpoints devuelven error (tabla
> inexistente) y el front muestra "No se pudo cargar Sabías que".

## Diseño

### Tablas (migración `0046_sabias_que.sql`)

**`sabias_que`** (multi-tenant: `tenant_id` obligatorio, como `clips`):

| Columna | Tipo / regla |
|---|---|
| `id` | INTEGER PK AUTOINCREMENT |
| `tenant_id` | TEXT NOT NULL |
| `tema` | TEXT NOT NULL (≤200) |
| `tipo` | CHECK IN (`tutorial`, `easter_egg`, `bug_glitch`, `dato_curioso`, `secreto`, `truco`, `actualizacion`) |
| `idioma` | `es` / `en` (default `es`) |
| `fuente_autor`, `fuente_url`, `fuente_credito` | TEXT (URL debe empezar por http(s)://) |
| `guion` | TEXT (narración; obligatorio para aprobar a `listo`) |
| `voz` | CHECK (`nandez`, `adrian`); ligada al idioma: ES→nandez, EN→adrian (una voz explícita que no corresponda es 400) |
| `estado` | CHECK (`borrador`, `en_revision`, `listo`, `en_cola`, `publicado`, `rechazado`) |
| `video_r2_key` | TEXT (MP4 en R2, key `sabias_que/<tenant>/<id>/<rand>_<file>`; obligatorio para encolar) |
| `verificacion` | TEXT (plano por plano; obligatorio para aprobar a `listo`) |
| `seo_title`, `seo_description`, `seo_tags` | TEXT |
| `score` | INTEGER NULL (viralidad 0–100, opcional) |
| `seo_score` | INTEGER NULL (SEO 0–100, opcional; null = sin medir) |
| `platforms` | JSON de plataformas |
| `created_at`, `updated_at` | INTEGER ms |

Índices: `(tenant_id, estado)`, `(tenant_id, idioma, estado)`,
`(tenant_id, fuente_url)` (dedup del descubridor).

**`jobs.sabias_que_id`** (ALTER TABLE, NULL): un job
`kind='publish_sabias_que'` referencia la fila `sabias_que` con
`clip_id` NULL. Índice `(sabias_que_id, platform)`. La idempotencia
sigue siendo la UNIQUE de `jobs.idempotency_key`, con la key
`sha256("sabias_que|<id>|<platform>|<cuenta>|<fecha>")` (prefijo
` sabias_que|` para no colisionar nunca con la key de un clip).

**`sabias_que_publish_slots`**: reservas atómicas de cupo diario
de la cola "sabías que" (misma forma que `publish_slots`, 0022,
pero tabla propia: los cupos de clips y de "sabías que" no se
mezclan — REGLA 2026-11-30 11:43).

**`sabias_que_discovery_runs`**: auditoría de cada pasada del
descubridor (tenant, fecha, proveedor, hallados, insertados,
duplicados descartados, error).

### Estados y transiciones

```
borrador → en_revision → listo → en_cola → publicado
   ↓           ↓           ↓
rechazado   rechazado   rechazado
   ↓
borrador (reabrir)
```

- `borrador`: nace así al crear (manual o descubridor).
- `en_revision`: el humano revisa guion + verificación.
- `listo`: aprobado. Es el ÚNICO estado desde el que se encola.
- `en_cola`: jobs creados y en curso. No se edita ni se rechaza
  desde aquí (los jobs ya creados siguen su curso).
- `publicado`: lo marca SOLO el Worker (`maybeMarkSabiasQuePublished`)
  cuando TODOS los jobs están `posted` y no queda ninguno en
  `scheduled`/`processing`/`failed`/`draft`/`awaiting_captcha`. Si
  una plataforma falló, queda `en_cola` hasta re-encolarla: un
  "sabías que" a medias no se marca publicado.
- `rechazado`: terminal salvo reabrir a `borrador`.

Aprobar en el panel es en dos pasos: `borrador` → `en_revision` →
`listo` (el botón Aprobar avanza un paso cada vez). Para llegar a
`listo` hacen falta guion y verificación no vacíos.

### Endpoints (misma auth de sesión que `/api/clips`; el tenant viene de la sesión)

| Método y ruta | Qué hace |
|---|---|
| `GET /api/sabias-que?estado=&idioma=&tipo=` | Lista del tenant con filtros |
| `POST /api/sabias-que` | Crea en `borrador` (validación completa; voz ligada al idioma) |
| `GET /api/sabias-que/:id` | Fila + jobs de publicación por plataforma |
| `PATCH /api/sabias-que/:id` | Edita campos (NO el estado; bloqueado en `en_cola`/`publicado`) |
| `POST /api/sabias-que/:id/aprobar` | Avanza `borrador`→`en_revision`→`listo` |
| `POST /api/sabias-que/:id/rechazar` | → `rechazado` (no desde `en_cola`/`publicado`) |
| `POST /api/sabias-que/:id/encolar` | SOLO desde `listo`: crea los jobs con puertas; si ninguno pasa, queda en `listo` con el motivo en `blocked` |
| `PUT /api/sabias-que/:id/video` | Sube el MP4 a R2 (≤128 MB, mismo patrón que clips) |
| `GET /api/sabias-que/:id/video` | Descarga el MP4 con sesión |
| `POST /api/sabias-que/discovery/run` | Fuerza una pasada del descubridor (sin esperar al throttle) |

### Cómo entra un "sabías que" a la cola por idioma

`POST /:id/encolar` → `tryEnqueueSabiasQuePublish` (`worker/src/jobs.ts`).
El ciclo del Worker llama a la MISMA función por su cuenta
(`autoEnqueueSabiasQue`, ver "Activación y auto-publicación") con
las mismas puertas, más la guarda de verificación aprobada.

1. Estado debe ser `listo` (si no, 400: "no está listo").
2. `score` (si está medido) contra su PROPIO mínimo
   `sabias_que_min_virality` de Ajustes (default 45, misma cifra
   que el de clips pero llave separada — ver "Separación de
   colas"). Sin score medido no frena: el humano ya lo aprobó.
3. MP4 obligatorio (`video_r2_key`): sin él, 400.
4. Plataformas por idioma (misma regla que los clips: **NO hay Meta EN**):
   - ES → `youtube_shorts`, `tiktok`, `instagram_reels`, `facebook_reels`
   - EN → `youtube_shorts`, `tiktok`
5. Por plataforma, en orden: proyección rolling B3 → tope diario
   proyectado B3.6 → `publishGate` con los límites PROPIOS de la
   cola (rolling 24 h 5 por `sabias_que_rolling_24h_max[_youtube]`,
   `sabias_que_min_seo` 80 cuando hay `seo_score` medido,
   calentamiento, pausa por spam 48 h, día libre, piso 90 min,
   15 min entre plataformas, mismo contenido hoy/alguna vez).
   Todos los contadores son de la cola "sabías que": los clips no
   cuentan aquí (ver "Separación de colas").
   Cada plataforma que frena queda en `blocked` con el motivo literal
   del gate; las demás se encolan igual.
6. Los jobs nacen `kind='publish_sabias_que'`, `manual=1`,
   `next_run_at=NULL` (el ciclo los toma en cuanto vencen, como un
   manual inmediato de clip), con título/caption/R2 guardados en el job.
7. Si se creó al menos un job, el estado pasa a `en_cola`.

`auto_publish_top` (default OFF) no aplica a los "sabías que" por
construcción: los "sabías que" tienen su propio ajuste
(`sabias_que_auto_publish`, default true desde la orden 2026-11-30
13:02; ver "Activación y auto-publicación"), su propia cola
ordenada por su propio `score`, y sus propios contadores — nunca
el `auto_publish_top` de clips.

### Separación de colas (REGLA 2026-11-30 11:43)

**Los clips normales y los "sabías que" NO compiten en puntaje
para subirse: son contenido diferente.** Los "sabías que" pelean
SOLO en su propia cola, con su propio puntaje, sus propios
límites y su propia cola de publicación por idioma. Un "sabías
que" nunca quita ni gana cupo a un clip normal, ni viceversa.

Cómo se separa, punto por punto:

| Qué | Clips | "Sabías que" |
|---|---|---|
| Jobs | `kind='publish'` | `kind='publish_sabias_que'` |
| Idempotencia | `sha256(clip\|platform\|cuenta\|fecha)` | `sha256(sabias_que\|id\|platform\|cuenta\|fecha)` |
| Rolling 24 h (contador) | solo jobs `publish` | solo jobs `publish_sabias_que` |
| Tope rolling (valor) | `rolling_24h_max[_youtube]` (5) | `sabias_que_rolling_24h_max[_youtube]` (5) |
| Tope diario / plan (contador) | solo jobs `publish` | solo jobs `publish_sabias_que` |
| Tope diario / plan (valor) | `*_plan` / `*_max` por plataforma | los MISMOS valores por plataforma (ver nota) |
| Última subida / piso 90 min | solo jobs `publish` | solo jobs `publish_sabias_que` |
| Reserva atómica de cupo | tabla `publish_slots` (0022) | tabla `sabias_que_publish_slots` (0046) |
| Viralidad mínima | `min_virality` (45) | `sabias_que_min_virality` (45) |
| SEO mínimo | `min_seo` (80) | `sabias_que_min_seo` (80) |
| Orden de la cola | puntaje del clip (boost por tops) | `score` propio DESC, sin medir al final (`listSabiasQue`) |
| Auto-enqueue | `auto_publish_top` (default OFF) | `sabias_que_auto_publish` (default true desde la orden 2026-11-30 13:02; ver "Activación y auto-publicación") |

- **Contadores por kind:** todas las consultas de cupo
  (`projectedRolling`, `projectedDailyBlock`, `anchorFirstJobOfDay`,
  `publishedToday`, `lastPostedAtMs`, y en ejecución
  `recheckPublishGate` + `retryAtForGateBlock`) filtran por
  `jobs.kind`. El gate recibe además `queue: "clips" | "sabias_que"`
  (`GateContext.queue`) y elige sus umbrales (SEO/rolling) según la
  cola. Los contadores de "mismo contenido" ya eran propios
  (`clip_id` vs `sabias_que_id`).
- **Valores diarios por plataforma:** los números de plan/techo por
  plataforma (`tiktok_plan` 3, `youtube_plan` 6, ...) son valores de
  plataforma/cuenta y se comparten como NÚMERO; lo que es
  independiente es el CONTEO: cada cola tiene su propio cupo diario
  de 3 en TikTok, por ejemplo. Si algún día se quieren números
  diarios distintos por cola, hay que añadir settings
  `sabias_que_*_plan/max` (hoy no existen).
- **A nivel de cuenta (se comparte el estado, no el cupo):** la
  pausa por spam (48 h), el día libre semanal y la madurez de la
  cuenta (calentamiento) son estado de LA CUENTA y frenan a ambas
  colas por igual — no son cupos que una cola consuma. El tope de
  calentamiento se evalúa contra el conteo propio de cada cola
  (una cuenta nueva puede publicar hasta su tope de etapa POR cola).
- **`auto_publish_top`:** no aplica a los "sabías que": tienen su
  propio ajuste (`sabias_que_auto_publish`, default true) y su
  propio auto-enqueue (`autoEnqueueSabiasQue` en `jobs.ts`), con su
  propia cola ordenada por su propio `score` y sus propios
  contadores — nunca el `auto_publish_top` de clips (ver
  "Activación y auto-publicación").
- **⚠️ CAMBIO 2026-11-30 13:02 (orden del usuario, PUBLICACIÓN
  AUTOMÁTICA APROBADA), IMPLEMENTADO en esta rama:** un "sabías
  que" verificado plano por plano y en estado `listo` se publica
  SOLO, sin su sí por pieza. Esto REEMPLAZA la regla del 09:14
  ("nada se sube hasta que esté listo" con sí por pieza) y el "no
  hay auto-enqueue" anterior: el ciclo del Worker auto-encola
  desde `listo` con el ajuste propio (`sabias_que_auto_publish`,
  default true), sus propios cupos por idioma y su propio `score`
  (ver "Activación y auto-publicación"). La verificación sigue
  vigente (sin verificar, no hay auto-enqueue).
- **Ejecución:** `dueJobs` toma los jobs vencidos de ambas colas
  por su `next_run_at`; cada job se re-chequea y reserva cupo en SU
  cola. Un clip publicado hace 10 min no retrasa a un "sabías que"
  (el piso de 90 min es por cola).

Verificado con tests (`test/sabias-que.test.ts`, describe
"separación de colas"): 3 clips publicados en TikTok no frenan el
encolado ni el re-chequeo de un "sabías que" (y al revés), el tope
diario de clips lleno no frena a los "sabías que", el umbral
`sabias_que_rolling_24h_max=1` frena al segundo "sabías que" sin
tocar a los clips, y agotar los slots de clips no toca los slots
de "sabías que".

### Dedup ENTRE tenants (REGLA 2026-11-30 13:19)

**Seba y kaez NUNCA comparten vídeos: son usuarios diferentes.**
Ningún clip ni "sabías que" puede publicarse en las dos cuentas.

- **Clave del momento** (independiente del tenant): streamer
  normalizado + origen (`twitch:<vod_id>`, `yt:<id>`,
  `fb:<reel_id>`, `live:<stream_id>`) + ventana
  [inicio, fin] + idioma. Dos ventanas que se solapan (±5 s)
  son el mismo momento (los dos cerebros pueden detectar el
  pico con unos segundos de diferencia). ES y EN del mismo
  momento son vídeos distintos y NO se dedupan.
- **"Sabías que"**: la identidad es la fuente (`fuente_url` +
  idioma). La misma fuente no es "sabías que" en las dos cuentas.
- **Dónde se frena**: en el cerebro, antes de cortar
  (`live_cutter.process_peak`, antes de extraer la ventana) y
  antes de encolar (`vod_fallback`, `clasificador`), con
  `clipagent/cross_tenant.py` contra la cola del otro tenant
  (listas de Cola + publicados). Fail-open: sin `PANEL_OTHER_*`
  configurado o sin respuesta, se sigue y queda registrado.
- **En el Worker**: dedup DENTRO del tenant al encolar
  (`findSameMomentClip` en `db.ts`: POST /api/clips rechaza
  con 409 y motivo; `findSabiasQueBySource`: POST
  /api/sabias-que rechaza con 409). El Worker NO puede dedupar
  entre tenants: cada Worker está atado a su propia D1 y no ve
  la del otro. (El comentario viejo que decía que "el Worker
  dedupa por fuente_url" era falso: `createSabiasQue` era un
  INSERT sin comprobar nada; esto lo arregla.)
- **Verificación del solapamiento actual**: script
  `clipagent/check_cross_tenant_overlap.py` (listas por
  panel/Worker API de los dos tenants; necesita las
  credenciales `PANEL_*` y `PANEL_OTHER_*`). PENDIENTE de
  correr con credenciales: en esta VM no hay sesión de panel
  (las APIs devuelven 401 sin auth) y la D1 directa da 403.
  Los momentos que hoy estén en ambas colas NO deben
  publicarse en los dos: el primero que lo publicó se queda y
  el otro se archiva en el panel.

### Flujo de publicación (ejecución)

El ciclo del Worker (`runWorkerCycle`, cron cada 5 min) toma los jobs
vencidos con `dueJobs` (sin filtro por kind: los `publish_sabias_que`
entran igual que los `publish`) y ejecuta `dispatchPublishStep`:

- El MP4, título y caption ya van guardados en el job al encolar.
- El idioma se resuelve de la fila `sabias_que` (fresco), y las
  credenciales por (plataforma, idioma) como en los clips: nunca se
  publica en el canal del otro idioma.
- El re-chequeo del gate en ejecución (`recheckPublishGate`,
  `worker/src/gate.ts`) resuelve la fila `sabias_que` y la adapta a
  `ClipRow` (`sabiasQueToClipRow` en `db.ts`): la puerta de calidad
  B4 la pasa la verificación plano por plano + aprobación manual
  (expresada como `quality_gate {aprobado, pasa:true}`); los
  subtítulos van quemados por la plantilla Rubius en el render; la
  duración es ≤60 s por regla del formato. Los contadores de "mismo
  contenido" usan la columna `sabias_que_id`, no `clip_id`, y los
  contadores de cupo (publicados hoy, última subida, rolling 24 h)
  solo ven jobs `publish_sabias_que` (ver "Separación de colas").
  La reserva atómica del cupo se hace en `sabias_que_publish_slots`,
  no en `publish_slots`.
- La intención WAL B1 se escribe también para estos jobs (sin
  chequeo de duplicado por marca `[clip:<id>]`, que no tienen).
- `markPosted` marca `posted` (exige `evidence_url` https, como
  siempre) y, si era el último job pendiente, pasa el estado a
  `publicado`.
- El puente de GitHub Actions (`/api/jobs/next?kind=publish`) NUNCA
  recibe estos jobs, y el publicador de respaldo (`backup-publisher.ts`)
  los salta: son solo-Worker por diseño. Si el Worker no corre, los
  jobs esperan en `scheduled` (no se pierden).

### Frontend

Pestaña **"Sabías que"** (`frontend/dist/index.html` + `app.js`,
mismo patrón que la Cola):

- Lista con filtros estado/idioma/tipo.
- Formulario crear (tema, tipo, idioma, fuente, guion, verificación).
- Detalle: guion + verificación plano por plano, MP4 (subido o no),
  SEO, y estado de publicación por plataforma (jobs con su link
  cuando están publicados).
- Botones Aprobar / Encolar / Rechazar y "Subir MP4 a R2".
- Botón "Buscar temas ahora" (pasada manual del descubridor).

## Descubridor: búsqueda continua de temas

(Añadido del usuario, 2026-11-30.) El módulo incluye un descubridor
programado (`worker/src/discover.ts`) que busca temas nuevos TODO EL
DÍA — glitches, tutoriales, easter eggs, datos curiosos, secretos,
trucos, actualizaciones — y los mete como candidatos en `borrador`.

### Cómo funciona

- **Cadencia:** el cron del Worker despierta cada 5 min
  (`wrangler.toml`) y `scheduled()` llama a
  `maybeRunSabiasQueDiscovery`, que solo corre si toca por su
  throttle propio (por defecto **cada 3 h**, configurable en
  settings `sabias_que_discovery_interval_h`, 1–24 h) y si el
  descubridor está activado (`sabias_que_discovery_enabled`, por
  defecto **OFF**). El estado vive en settings (sin migración):
  `enabled`, `interval_h`, `last_run`. Cada pasada deja una fila en
  `sabias_que_discovery_runs`. También hay pasada manual:
  `POST /api/sabias-que/discovery/run` (o el botón del panel).
- **Fuentes:** 14 consultas (7 tipos × ES/EN, p. ej. "GTA 6 glitch",
  "GTA 6 easter egg", "GTA 6 actualización parche novedades") contra
  los proveedores de `discoveryProviders(env)`.
- **Clasificación automática:** `classifySabiasQueCandidate`
  (título + descripción → tipo por palabras clave; idioma por
  palabras funcionales españolas, si no el de la consulta). Lo que
  clasifica NO incluye verificar el footage, escribir el guion ni
  comprobar plano por plano: eso queda para revisión humana
  (`en_revision` → `listo`).
- **Dedup:** por `(tenant_id, fuente_url)`: un video ya visto no
  crea un segundo candidato.
- **Guarda:** los candidatos nacen en `borrador` con guion y
  verificación vacíos. El descubridor NUNCA los auto-encola ni
  auto-publica: la aprobación humana a `listo` (guion +
  verificación plano por plano) sigue siendo obligatoria antes de
  que el ciclo pueda encolarlos solos. Una pasada que falla no
  tumba el ciclo (queda en `sabias_que_discovery_runs` +
  `worker_events`).

### Fuentes: qué hay y qué falta

| Fuente | Estado (2026-11-30) |
|---|---|
| **YouTube Data API v3** (`search.list`, solo Shorts, orden por fecha) | **Implementada.** Necesita el secreto `YOUTUBE_API_KEY` (`wrangler secret put YOUTUBE_API_KEY`). Sin ella, el proveedor devuelve null y la pasada lo registra sin insertar nada. |
| **TikTok** | **SIN API de búsqueda accesible desde el Worker.** La Research API exige solicitud y aprobación de TikTok (cuenta de investigador, no self-service) y la API comercial no expone búsqueda de videos por tema. Stub en `discover.ts` (`tiktokDiscoveryProvider`) para enchufar cuando haya acceso. |
| **Instagram** | **SIN API de búsqueda accesible desde el Worker.** La Graph API no tiene búsqueda global de reels por palabra clave; solo lista contenido de cuentas Business propias (con revisión de app). Stub en `discover.ts` (`instagramDiscoveryProvider`). |

### Qué falta para activarla

1. **Aplicar la migración 0046** en la D1 (ver abajo) y desplegar el
   Worker con este código. Sin eso, ni el módulo ni el descubridor
   existen en vivo.
2. **Crear la API key de YouTube Data API v3** (Google Cloud Console
   → APIs & Services → habilitar "YouTube Data API v3" → crear clave
   API, restringirla a esa API) y guardarla como secreto:
   ```
   wrangler secret put YOUTUBE_API_KEY
   ```
   (desde `panel-backend/`, con el `wrangler.toml` del Worker).
3. **Activar el descubridor** en Ajustes (PUT `/api/settings`):
   `{"sabias_que_discovery_enabled": true}` (opcionalmente
   `"sabias_que_discovery_interval_h": 3`).
4. **Probar con una pasada manual** antes de dejar el cron solo:
   `POST /api/sabias-que/discovery/run` (o el botón "Buscar temas
   ahora" en la pestaña) y revisar `sabias_que_discovery_runs` /
   la lista de borradores.
5. **Cuota de YouTube (ojo):** `search.list` cuesta 100 unidades por
   búsqueda. Con 14 consultas por pasada y 8 pasadas/día (cada 3 h)
   son 11.200 unidades/día, POR ENCIMA de la cuota gratuita
   (10.000/día). Antes de activar en continuo: rotar menos consultas
   por pasada (p. ej. 4) o pedir cuota ampliada en Google Cloud.
   El código hoy hace las 14 consultas por pasada.
6. **TikTok / Instagram:** sin vía de API hoy. Alternativas
   pendientes de decisión del usuario: lista de cuentas seguidas +
   scraping de hashtags (frágil, puede violar ToS), o esperar la
   aprobación de la TikTok Research API. No hay nada que activar
   por ahora en esas dos fuentes.

## Activación y auto-publicación (orden 2026-11-30 13:02)

El usuario ordenó que los "sabías que" se publiquen SOLOS cuando
estén listos y verificados. Esto reemplaza la regla anterior
("nada sin su sí por pieza"): el sí por pieza ya no existe para
los "sabías que". La guarda que lo sustituye es la VERIFICACIÓN
plano por plano aprobada: solo un "sabías que" en `listo` CON
verificación no vacía se encola solo. La cola propia por idioma y
sus topes siguen vigentes; lo que cambia es que, una vez
verificado y listo, el video se publica sin esperar otro sí.

### Qué cambió (rama `fix/clasificador-sabias-que-2026-11-30`)

- **Nuevo ajuste `sabias_que_auto_publish`** (en Ajustes y por
  API `PUT /api/settings`): default **true** cuando el módulo se
  activa. Una fila de settings anterior al módulo (sin la clave)
  también lo trae encendido: solo un `false` explícito lo apaga.
  Validación: solo `true`/`false`.
- **Nuevo `autoEnqueueSabiasQue`** (`worker/src/jobs.ts`): corre
  en `runWorkerCycle` DESPUÉS del auto-enqueue de clips y ANTES de
  procesar los jobs (lo encolado en este ciclo ya se ejecuta en
  este mismo ciclo), bajo el mismo freno de presupuesto
  (`bulk-job`) y el mismo circuito 7500. Por ciclo encola como
  mucho 3 "sabías que". Toma los `listo` ordenados por su propio
  `score` DESC (sin medir al final) y, por cada uno:
  1. Si NO tiene verificación plano por plano aprobada
     (`verificacion` vacía o solo espacios), NO se encola y queda
     un evento en `worker_events` (kind `sabias_que`, con dedupe
     de 6 h como todos los eventos).
  2. Si la tiene, llama a `tryEnqueueSabiasQuePublish` con
     `auto: true` — EXACTAMENTE el mismo publishGate que el botón
     Encolar, con los topes PROPIOS de la cola: viralidad 45
     (`sabias_que_min_virality`), SEO 80 (`sabias_que_min_seo`),
     rolling 24 h 5 (`sabias_que_rolling_24h_max[_youtube]`),
     plan/techo diario por plataforma (5 en todas las plataformas,
     CUOTAS 2026-11-30 13:18),
     piso 90 min, 15 min entre plataformas, día libre (en auto
     SÍ frena, como en el auto-enqueue de clips), pausa por spam
     48 h y calentamiento. Todos los contadores son de la cola
     "sabías que": los clips no cuentan aquí ni viceversa.
  3. Si se creó al menos un job, el estado pasa a `en_cola` (como
     en el botón Encolar: sin esto, `maybeMarkSabiasQuePublished`
     nunca lo marcaría `publicado`) y queda un evento
     `Auto-enqueue: sabías que #N encolado en <plataformas>
     (listo + verificado).` en `worker_events`.
  4. Si ninguna plataforma pasa, queda en `listo` con el motivo
     en `blocked` (registrado por `tryEnqueueSabiasQuePublish`):
     el ciclo siguiente lo reintenta (p. ej. cuando se libere el
     tope diario o se suba el MP4).
- **El escalonado 90–180 min** entre publicaciones lo aplica el
  re-chequeo en ejecución (`retryAtForGateBlock`, retry "min90"):
  los jobs nacen con `next_run_at` NULL como un manual inmediato
  y, si al vencer publicarían a menos de 90 min de la anterior en
  esa plataforma, se reprograman a última + azar (90–180).
- **Cuotas vigentes (orden del usuario 2026-11-30 13:18, reemplaza
  el rolling 3 y el tope combinado 6/día):** cada plataforma/cuenta
  sube ENTRE 3 Y 5 vídeos diarios en 24 h (piso 3, techo rolling 5
  y plan/techo 5 en TODAS las plataformas, YouTube incluido), por
  tenant y por cola (los conteos de clips y de "sabías que" son
  independientes): un "sabías que" nunca quita cupo diario a un
  clip ni viceversa. No existe un tope combinado YT+TT sumando
  ambas colas en el Worker; si algún día se quiere uno, es un
  cambio aparte.
- **OJO — las filas de settings guardadas en D1 conservan los
  valores viejos:** `effectiveSettings` solo usa los defaults
  nuevos (5) cuando la fila NO trae la clave. Las filas vivas de
  sebastián y kaez guardan `tiktok_plan: 3`, `rolling_24h_max: 3`,
  `youtube_plan: 6`, etc. (el PUT de Ajustes guarda el objeto
  efectivo completo). Al activar, hay que actualizarlas: o en
  Ajustes (rolling 3→5, planes 3→5, YouTube 6→5 en cada tenant),
  o con SQL sobre el JSON guardado, p. ej.
  `UPDATE settings SET data = json_set(data,
  '$.rolling_24h_max', 5, '$.rolling_24h_max_youtube', 5,
  '$.sabias_que_rolling_24h_max', 5,
  '$.sabias_que_rolling_24h_max_youtube', 5,
  '$.youtube_plan', 5, '$.youtube_max', 5,
  '$.tiktok_plan', 5, '$.tiktok_max', 5,
  '$.instagram_plan', 5, '$.instagram_max', 5,
  '$.facebook_plan', 5, '$.facebook_max', 5,
  '$.resto_plan', 3, '$.resto_max', 5,
  '$.new_account_daily_youtube', 5)
  WHERE tenant_id IN ('sebastian','kaez')`
  (verificar en el panel tras aplicar: Ajustes debe mostrar 5 en
  todos los topes). Sin este paso, el cambio de código NO mueve a
  los tenants vivos.
- **Cuentas en calentamiento:** el piso 3 se cumple, pero el techo
  5 solo lo alcanzan las cuentas establecidas (≥14 días y ≥20
  publicaciones): en semana 1–3 el tope de etapa manda
  (`new_account_daily` 3 en TikTok/Instagram/Facebook,
  `new_account_daily_youtube` 5 en YouTube). No se tocó el
  calentamiento: subirlo sería una decisión anti-baneo aparte.
- **Sin la migración aplicada, silencio:** si la tabla
  `sabias_que` no existe (migración 0046 sin aplicar), el
  auto-enqueue no escribe nada y no rompe el silencio del ciclo
  (la revisión periódica solo escribe su marca; ver
  `cycle-gate.test.ts`). El módulo simplemente no está activo.
- **El descubridor no cambia:** sigue insertando candidatos como
  `borrador` y nunca auto-encola ni auto-publica; solo el ciclo de
  publicación actúa sobre `listo` + verificado.
- **El botón Encolar sigue existiendo:** encola a mano desde
  `listo` igual que antes (con `manual: true`, el día libre no
  frena a mano). La auto-publicación no lo sustituye, solo quita
  la espera del sí por pieza.
- **Frontend:** Ajustes tiene el interruptor "Publicar solos los
  Sabías que listos y verificados" (`set-sabias-que-auto-publish`).

### Cómo se apaga la auto-publicación

1. **En el panel:** Ajustes → "Auto-publicación de Sabías que" →
   "No" → Guardar ajustes. El ciclo deja de encolar solos (los
   jobs ya creados siguen su curso; lo que está en `listo` se
   encola solo con el botón Encolar).
2. **Por API:** `PUT /api/settings` con
   `{"sabias_que_auto_publish": false}`.
3. Volver a encenderla es el mismo camino con `true` (o borrar la
   clave: el default es true).

### Qué queda para activar (nada de esto se ha hecho)

1. **Aplicar la migración 0046** en la D1 de cada tenant:
   ```
   cd panel-backend
   npx wrangler d1 migrations apply clips-avc --remote
   npx wrangler d1 migrations apply clips-avc-kaez --remote
   ```
   (SOLO cuando el usuario lo ordene; sin esto los endpoints
   devuelven error y el auto-enqueue no hace nada.)
2. **Crear la API key de YouTube Data API v3** y guardarla como
   secreto del Worker (solo la necesita el descubridor):
   ```
   wrangler secret put YOUTUBE_API_KEY
   ```
3. **Desplegar el Worker + Pages** con este código (rama
   `fix/clasificador-sabias-que-2026-11-30`, sin merge a main sin
   su sí).
4. **Activar el descubridor** (opcional, solo si se quieren
   candidatos automáticos): `PUT /api/settings` con
   `{"sabias_que_discovery_enabled": true}`. La auto-publicación
   NO depende del descubridor: un "sabías que" creado a mano y
   aprobado a `listo` se auto-publica igual.
5. **Probar con un "sabías que" real**: crear → guion +
   verificación plano por plano → aprobar a `listo` → subir el
   MP4 → el ciclo siguiente lo encola solo; revisar los jobs y
   `worker_events` (kind `sabias_que`).

## B-roll para videos de solo explicación (regla 2026-11-30 13:20)

Cuando un "sabías que" es SOLO explicación (narración sin footage exacto que la
ilustre plano por plano), se le ponen videos de fondo (B-roll) de gameplay REAL de
GTA 6 relacionados con el tema (misma zona, mismo personaje, misma acción genérica).

- NUNCA footage de otro juego, NUNCA tráiler, NUNCA material IA/fan-made sin
  declarar.
- NUNCA se narra algo que el B-roll contradiga ("mira, ahí entra" sobre un plano
  que no muestra eso está prohibido).
- Cada plano se marca `EXACTO` o `B-ROLL` en la verificación plano por plano
  (campo de verificación del `sabias_que`), y en el video se añade en 0–5 s,
  junto al crédito de la fuente: "imágenes de apoyo: gameplay de Leonida".
- Biblioteca reutilizable: `~/workspace/ejemplo-livogg/BROLL.md` (planos BR-01 a
  BR-05, con fuente, tiempos, limpieza y para qué tema sirve cada uno).
- Ejemplo: `~/workspace/ejemplo-livogg/v10-caiman-tienda/` (C3, el caimán en la
  tienda, sin footage exacto del caimán dentro de la tienda).
- Decisión del cerebro, en orden: footage exacto → B-roll relacionado → si no
  hay ni B-roll que concuerde, el video NO se hace (nunca pasa a `listo`).

## Qué falta para publicar el primero

1. Aplicar la migración 0046 en la D1 y desplegar el Worker + front
   (ver comandos abajo). Nada de esto se ha hecho.
2. Crear un "sabías que" (manual o por descubridor) con tema, tipo,
   idioma, fuente (autor + URL) y guion.
3. Verificación plano por plano escrita (qué se ve en cada plano del
   footage real) y aprobación a `listo` en el panel.
4. Render del MP4 vertical 1080×1920 con la plantilla Rubius
   (`clipagent/rubius.py`) y la voz Nandez (ES) / Adrian (EN) por
   Fish Audio, y subida del MP4 desde la pestaña (PUT /video).
   El render con plantilla/voz NO forma parte de este módulo: el
   panel solo guarda y publica el MP4 ya renderizado.
5. Con el MP4 subido y el estado en `listo`, el ciclo lo encola
   SOLO en la siguiente pasada (auto-publicación encendida por
   defecto); o se encola a mano con el botón Encolar. El ciclo
   publica en cada plataforma que pase las puertas.
6. ~~Aprobación del usuario para publicar (la guarda es el propio
   botón Encolar; no hay publicación sin ese clic).~~ DEROGADO por
   la orden 2026-11-30 13:02: la guarda es la verificación plano
   por plano aprobada + el estado `listo`; no hay sí por pieza.

## Qué NO se desplegó

- Nada desplegado (ni Worker, ni Pages, ni D1).
- Ninguna migración aplicada en vivo (ni `clips-avc` ni `clips-avc-kaez`).
- Nada publicado (ningún video, ningún job creado en vivo).
- El descubridor está desactivado por defecto y sin clave de YouTube:
  aunque se desplegara tal cual, no buscaría nada hasta activarlo.

## Verificación (comandos exactos)

Desde `panel-backend/worker/`:

```bash
# Tests del módulo (26 tests)
bun test test/sabias-que.test.ts

# Suite completa (comparar con baseline)
bun test test/

# El Worker compila (sintaxis + imports; no hay tsc en esta VM)
bun build src/index.ts src/jobs.ts src/gate.ts src/db.ts src/discover.ts src/publish/index.ts --target=browser --outdir=/tmp/sabias-build-check
```

Frontend:

```bash
node --check panel-backend/frontend/dist/app.js
```

Aplicar la migración (SOLO cuando el usuario lo ordene; en local
contra una D1 de pruebas, nunca en vivo sin su sí):

```bash
# D1 local de pruebas (requiere wrangler login + D1 local)
cd panel-backend
npx wrangler d1 migrations apply <DB> --local
# En vivo (NO ejecutar sin su sí separado):
npx wrangler d1 migrations apply clips-avc --remote
```

Probar los endpoints (tras desplegar; con sesión del panel):

```bash
curl -s -H "Authorization: Bearer <token>" \
  https://avc.<cuenta>.workers.dev/api/sabias-que | head -c 500
```

## Tests

`panel-backend/worker/test/sabias-que.test.ts` — 49 tests, FakeD1 en
memoria, tiempo congelado a 2026-11-19T16:00Z:

- Validación (voz ligada al idioma, tipo, URL, plataformas por idioma,
  score), plataformas ES 4 / EN 2.
- CRUD + filtros + aislamiento por tenant; transiciones permitidas y
  saltos directos rechazados; rechazado → borrador.
- Adaptador al gate: B4 pasa y `publishGate` pasa con contadores en
  cero; SEO 50 < 80 frena.
- Encolar ES (4 jobs `publish_sabias_que`, `clip_id` NULL,
  `sabias_que_id` puesto, key distinta por plataforma); EN (2 jobs).
- Sin aprobación (borrador) no se encola; sin MP4 no se encola;
  viralidad 30 < 45 frena; rolling 5/5 en TikTok frena solo TikTok;
  SEO 50 frena las 4; sin cuenta Meta ES frenan IG/FB con motivo.
- Idempotencia: encolar dos veces no duplica jobs.
- Cierre a publicado: solo cuando todos los jobs están `posted`.
- Descubridor: clasificación por palabras clave, detección de idioma,
  settings por defecto, dedup por `fuente_url`, pasada con proveedor
  stub (inserta borradores, 0 jobs), `maybeRun` desactivado/throttle.
- Separación de colas (REGLA 2026-11-30 11:43): 5 clips publicados
  en TikTok no frenan el encolado de un "sabías que" (rolling ni
  tope diario); re-chequeo en ejecución en ambos sentidos (clips
  llenos no frenan el job SQ y viceversa); umbral rolling propio
  (`sabias_que_rolling_24h_max=1` frena al segundo SQ sin tocar a
  los clips); lista ordenada por `score` propio DESC (sin medir al
  final); slots separados (agotar el cupo de clips no toca el de
  SQ); puerta SEO propia (`sabias_que_min_seo=95` frena un SQ con
  SEO 90 sin tocar a los clips).
- Auto-publicación (orden 2026-11-30 13:02, 15 tests): `listo` +
  verificado + MP4 se auto-encola (ES 4 jobs, EN 2) y pasa a
  `en_cola` con evento en `worker_events`; `listo` SIN verificación
  (vacía o solo espacios) NO se encola nunca; `borrador` /
  `en_revision` NO se encolan; `listo` + verificado sin MP4 no se
  encola; con `sabias_que_auto_publish: false` no se encola nada y
  por defecto (sin ajuste guardado) está ENCENDIDA; segundo ciclo
  no duplica (ya en `en_cola`); 5 clips publicados hoy en TikTok no
  frenan el auto-enqueue y 5 "sabías que" publicados hoy no frenan
  el re-chequeo de un clip; tope diario 5/día en todas las
  plataformas (con 5 publicados no se auto-encola esa plataforma,
  las demás sí); sin la tabla (migración sin aplicar) silencio
  total, sin evento ni fallo del ciclo; los borradores del
  descubridor no los toca el ciclo.

### Resultado

- Baseline (antes del módulo, `bun test test/`): **1104 pass, 13 fail,
  3 skip** (61 archivos). Los 13 fallos son preexistentes
  (caption-marker ×3, clip-language, clip02, facebook-resume-offset
  ×2, slot-reservation, telegram-link, zernio-engagement,
  zernio-tiktok ×2).
- Tras el módulo (sin auto-publicación): **1138 pass (+34), 13 fail,
  3 skip** (62 archivos). Los 13 fallos son EXACTAMENTE los mismos
  del baseline (comparado por nombre de test). **Sin regresiones.**
- Al separar las colas, 3 tests viejos de clips fallaron al
  principio porque sus seeds de jobs posted no ponían `kind`
  (el esquema real 0011 es `kind TEXT NOT NULL DEFAULT 'publish'`,
  así que el doble era incompleto): se añadió `kind: "publish"` a
  esos seeds en `test/security-fixes.test.ts` (2) y
  `test/clip-language.test.ts` (3, incluido uno que pasaba pero
  tampoco reflejaba el esquema). Ningún comportamiento de clips
  cambió: solo se completaron los dobles.
- Tras la auto-publicación (orden 2026-11-30 13:02):
  **1153 pass (+15), 13 fail, 3 skip** (62 archivos). Los 13 fallos
  son EXACTAMENTE los mismos del baseline (comparado por nombre de
  test, incluyendo el P0 #5 republish). **Sin regresiones.**
- Al añadir el auto-enqueue al ciclo, 1 test viejo falló al
  principio (`cycle-gate.test.ts`: la revisión periódica debe ser la
  única escritura D1): el `catch` del auto-enqueue registraba un
  evento "falló: no such table: sabias_que" porque esa base mínima
  no tiene la tabla. Se corrigió en el código, no en el test: sin
  la tabla, el módulo simplemente no está activo y el auto-enqueue
  vuelve en silencio, sin escribir nada.
- `bun build` de los 6 módulos tocados: OK. `node --check` de
  `app.js`: OK.
- `tsc --noEmit` NO se pudo correr en esta VM: no hay TypeScript
  instalado ni `tsconfig.json` en el repo (verificar en CI o en la
  máquina de despliegue antes de desplegar).

## Archivos

Creados:

- `panel-backend/migrations/0046_sabias_que.sql` (incluye la tabla
  `sabias_que_publish_slots` para los cupos propios de la cola)
- `panel-backend/worker/src/discover.ts`
- `panel-backend/worker/test/sabias-que.test.ts`
- `panel-backend/SABIAS-QUE.md` (este archivo)

Modificados:

- `panel-backend/worker/src/db.ts` (CRUD + validación + adaptador
  `sabiasQueToClipRow` + settings del descubridor y de la cola
  propia (`sabias_que_min_virality`, `sabias_que_min_seo`,
  `sabias_que_rolling_24h_max[_youtube]`) en
  `effectiveSettings`/`validateSettingsInput` + lista ordenada por
  `score` propio + ajuste `sabias_que_auto_publish`, default true,
  en `DEFAULT_PANEL_SETTINGS` / `effectiveSettings` /
  `validateSettingsInput`)
- `panel-backend/worker/src/jobs.ts` (kind `publish_sabias_que`,
  `sabias_que_id` en `JobRow`, `enqueueSabiasQueJobs`,
  `tryEnqueueSabiasQuePublish`, cierre a publicado en `markPosted`;
  separación de colas: contadores rolling/diario/espaciamiento por
  kind en `projectedRolling`/`projectRollingCandidate`/
  `projectedDailyBlock`/`anchorFirstJobOfDay` y en ambos encolados;
  auto-publicación: `autoEnqueueSabiasQue` + hook en
  `runWorkerCycle` + opción `auto` en `tryEnqueueSabiasQuePublish`
  — día libre SÍ frena en auto, como en clips)
- `panel-backend/worker/src/gate.ts` (re-chequeo para
  `publish_sabias_que`: contadores por `sabias_que_id`; separación
  de colas: `GateContext.queue` con umbrales propios, contadores
  por kind en `recheckPublishGate`/`retryAtForGateBlock`, slots por
  kind en `readPublishSlot`/`reservePublishSlot`/
  `releasePublishSlot`)
- `panel-backend/worker/src/publish/index.ts` (el ejecutor acepta
  `publish_sabias_que`; idioma desde la fila; intención WAL también
  para estos jobs)
- `panel-backend/worker/src/index.ts` (endpoints `/api/sabias-que*`,
  subida de MP4, pasada manual del descubridor, hook del descubridor
  en `scheduled()`; comentario de guarda actualizado a la orden
  2026-11-30 13:02)
- `panel-backend/worker/src/cloudflare.d.ts` (`YOUTUBE_API_KEY?`)
- `panel-backend/worker/src/r2.ts` (`r2KeyForSabiasQue`)
- `panel-backend/frontend/dist/index.html` (pestaña "Sabías que";
  interruptor "Publicar solos los Sabías que listos y verificados"
  en Ajustes)
- `panel-backend/frontend/dist/app.js` (lista, filtros, detalle,
  aprobar/rechazar/encolar, subir MP4, buscar temas ahora; la lista
  ya muestra el `score` propio y viene ordenada por él desde el
  backend; carga y guarda de `sabias_que_auto_publish` en Ajustes)
- `panel-backend/worker/test/security-fixes.test.ts` (seeds de jobs
  posted con `kind: "publish"` — doble incompleto, sin cambio de
  comportamiento)
- `panel-backend/worker/test/clip-language.test.ts` (ídem, 3 seeds)

## Limitaciones conocidas

- El puente de GitHub Actions y el publicador de respaldo son
  solo-clips: los jobs `publish_sabias_que` solo los ejecuta el
  Worker. Si el Worker está parado, esperan en `scheduled`.
- Los números diarios por plataforma (`tiktok_plan`, `youtube_plan`,
  ...) se comparten como VALOR entre colas; lo independiente es el
  conteo. Si se quieren números distintos por cola, faltan settings
  `sabias_que_*_plan/max` (ver "Separación de colas").
- El descubridor solo tiene YouTube como fuente real; TikTok e
  Instagram son stubs sin API de búsqueda.
- La cuota gratuita de YouTube Data API (10.000 u/día) no alcanza
  para 14 consultas × 8 pasadas/día: hay que rotar consultas o
  ampliar cuota antes de activar en continuo.
- El render (plantilla Rubius + voz Fish Audio) no está en el panel:
  el MP4 se sube ya renderizado.
- `tsc` no verificado en esta VM (ver Tests).

## REGLA GENERAL (orden del usuario 2026-11-30 13:24, manda sobre el resto del diseño de publicación)

**Subir LA MAYOR CANTIDAD DE VIDEOS POSIBLE, siempre evitando el
baneo.** El volumen manda (CANAL-VIRAL-LLUVIA-IDEAS.md: los que más
publicaron ganaron más visitas), dentro de los límites anti-baneo:
3–5 vídeos por plataforma/cuenta/día por tenant (regla 13:18),
colas separadas clips/"sabías que" (11:43), sin vídeos repetidos
entre seba y kaez (13:19), escalonado 90–180 min entre publicaciones
de la misma cuenta, nunca en bloque, contenido original (no repetir
el mismo archivo ni el de otros), IA declarada cuando corresponde,
sin clickbait falso, sin música con derechos.

Cada ciclo apunta al TOPE (5), no al piso (3): `autoEnqueueSabiasQue()`
encola hasta 5 ítems por ciclo (subido de 3 el 2026-11-30 13:24;
`AUTO_ENQUEUE_MAX_SABIAS_QUE_PER_CYCLE` en `worker/src/jobs.ts`) y
el gate por plataforma frena en rolling 5 / plan 5. Frenos
verificados activos: rolling 5 (`gate.ts` + proyección B3),
espaciamiento 90–180 min, pausa 48 h por spam, día libre semanal,
madurez/calentamiento (cuenta nueva: 3/día hasta ser establecida).
Detalle completo en `panel-backend/REGLAS-PUBLICACION.md`.

Tests (`worker/test/sabias-que.test.ts`): con 5 listos verificados,
un ciclo llena cada plataforma hasta 5; con cola vacía no se inventa
nada; con 5 ya publicados en TikTok, no se encola más en TikTok.
Suite del módulo 52/52 en verde.

## Contador "Hoy" en el inicio (orden del usuario 2026-11-30 13:29)

El inicio del panel (Dashboard) muestra cuántos vídeos se subieron
en las últimas 24 horas y cuántos quedan por subir, por plataforma +
idioma y por cola (clips / "sabías que"), con el total del tenant.

- **Endpoint**: `GET /api/counters` (misma sesión que el resto de
  `/api/*`). Implementación en `worker/src/counters.ts`
  (`computeDailyCounters`), ruta en `worker/src/index.ts`.
- **Fuente**: la MISMA consulta que el gate de publicación en
  ejecución (`gate.ts`, recheckPublishGate): `jobs` con
  `state='posted'` y `updated_at > now-24 h`, filtrados por tenant +
  plataforma + idioma + kind. El contador y el gate cuentan los
  mismos jobs publicados: nunca dicen distinto. El contador cuenta
  solo publicados, no programados (la proyección del planificador
  suma además los programados; el gate de ejecución solo frena por
  publicados).
- **Piso y tope**: piso 3 (`DAILY_FLOOR_PER_PLATFORM`) y tope 5 por
  plataforma + idioma + cola (los `rolling_24h_max[_youtube]` y
  `sabias_que_rolling_24h_max[_youtube]` de Ajustes, los mismos
  topes que el gate; `rollingMaxFor` / `sabiasQueRollingMaxFor` de
  `jobs.ts`, exportados para el contador).
- **Totales**: por cola (seba: 6 canales × 3 = 18 mínimo y 6 × 5 =
  30 tope; kaez según sus cuentas, solo ES: 4 canales → 12/20) y
  combinado (suma de ambas colas). El 18/30 que pide el usuario es
  POR COLA, no combinado: clips 18/30 y "sabías que" 18/30.
- **Canales**: de las cuentas API del tenant (`api_accounts`, igual
  que el plan diario) más cualquier canal con un job posted en las
  últimas 24 h. Sin cuentas ni publicados, la lista sale vacía:
  nunca se inventan canales.
- **Frontend**: tarjeta "Hoy — últimas 24 h" en el Dashboard
  (`frontend/dist/index.html` + `loadCounters()` en `app.js`).
  Se actualiza al cargar el inicio, al volver a la pestaña
  Dashboard, con el botón "Actualizar contador" y con cada refresco
  del Worker (incluido el de 60 s). El frontend está en `dist/`
  (gitignored): versionarlo con
  `git add -f panel-backend/frontend/dist/index.html panel-backend/frontend/dist/app.js`
  antes del deploy.
- **Tests**: `worker/test/counters.test.ts` 7/7 (con 5 en una
  plataforma restantes 0; con 2, falta 1 al piso y 3 al tope; un
  job de hace 30 h no cuenta; las colas no se mezclan; el otro
  tenant no cuenta; 401 sin sesión). Suite completa del Worker:
  1175 pass / 13 fail — los 13 son los preexistentes (dispatch /
  Zernio, Facebook offset, Telegram, puertas de publicación),
  sin regresión.
- **Pendiente**: verificación en vivo en el panel tras desplegar
  (el frontend no se puede probar en esta VM sin desplegar Pages).
