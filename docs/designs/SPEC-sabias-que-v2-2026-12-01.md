# SPEC — Formato ¿Sabías que...? en viral-clip-agent (v2) — 2026-12-01

Estado: BORRADOR v2 para aprobación del usuario. NO implementar hasta
que el usuario apruebe esta v2 en un turno posterior.
Reescribe v1 tras la revisión Goldfish doble (2026-12-01, veredicto
de AMBOS: NO implementable tal cual). Todos los hallazgos están
resueltos abajo o marcados explícitamente como cambio de código
requerido — nada se presenta como si ya existiera.

Cambios respecto a v1 (resumen):
- R1/R2 (render): fuera `rubius.render(cam_box=None)` — no existe
  esa rama. Camino real: `render.cut_clip_with_layout(layout_mode="game",
  plantilla="rubius_sin_webcam")`, con banner + ASS añadidos a ESE
  camino como trabajo nuevo nombrado (§4).
- R3 (cara): fuera flag `job_type`. Exención real por
  `plantilla="rubius_sin_webcam"` (sentinel `share: None`, no 0.00).
- R4 (títulos/SEO): fuera `package_clip(formula=...)` y fuera
  `contrarian-flip` como opción. Fórmula derivada, solo
  `the-statistic` / `the-reveal` / `the-superlative`. Keyword SEO
  se overridea desde `fact_game` canónico (§6).
- R5 (moment card): se define la ficha de dato explícita (§5a),
  con la exención de título fact-check nombrada como cambio de
  código requerido, no como gate existente.
- R6 (guion): fuera "generado por el programa". En v1 el guion lo
  aporta el usuario en el panel (`script_es`), el programa solo
  lo valida (no añade afirmaciones). Presupuesto corregido: 60–90
  palabras, no 75–100. El texto de narración de Muse es solo
  referencia de diseño (§14 Q4 resuelta: NO se usa como base).
- R7 (segmento): fuera "tramo central / pico de audio / a definir".
  Método único v1: el usuario marca `start_sec` en el panel;
  la verificación de escena es HUMANA en la Cola, nombrada como
  tal (§3, §5b). No hay "chequeo manual del programa".
- R8 (duración): tope duro único 45 s (no 60). Salida 30–45 s.
  El mínimo 40 s de `youtube_cut` no se toca; la excepción vive
  solo en el camino sabias (§4).
- R9 (banner/subtítulos): gancho 0–3,5 s solo en banner, subtítulos
  desde 3,5 s (colisión con `BANNER_SHOW=(0.5, 3.5)` resuelta, §4).
- R10 (panel): fuera "mismo workflow con job_type". Contrato nuevo
  nombrado: nuevo event type + job en `cerebro-live.yml` +
  extensión de `dispatchCerebro`/`client_payload`, tenant desde
  sesión (nunca en body), exención de throttle explícita (§7).
- R11 (fact-gate): contrato con firma, lista de afirmaciones
  disputadas en config, allowlist de fuente primaria, taxonomía
  de retención y dónde vive un trabajo retenido (§5b, §7).
- R12 (dedup / conteo / tests): claims globales por dato (§3),
  cuenta hacia 39/día (Q1 resuelta: SÍ cuenta), tests corregidos
  (rechazo runtime, no `ConfigError`; sentinel `share: None`).

## 0. Decisiones del usuario / supuestos v2

- 2026-12-01 (widget): hacer la spec del formato ¿Sabías que...?
  para la plataforma. No implementar hasta aprobar la spec.
- Supuestos v2 (corregir ahora o se procede con estos):
  1. El formato es un tipo de trabajo NUEVO de la plataforma.
     Lo construye solo el programa.
  2. La fuente es un DATO (afirmación + evidencia), no un pico de chat.
  3. v1 es texto en pantalla + audio original del B-roll. NO hay
     narración sintética (no hay TTS en `clipagent/`).
  4. Un reel de Instagram NUNCA se descarga. Solo `inspiration_url`.
  5. Pilotos A (Fort Zancudo) y B (perro) son casos de prueba (§2b).
  6. v1 NUNCA auto-publica: todo queda en Cola para aprobación humana.
  7. El guion lo aporta el usuario en el panel (cambio respecto a v1).

## 1. Objetivo

Igual que v1: formato corto vertical ¿Sabías que...? en español,
30–45 s, dato verificable de GTA con el juego real nombrado
correctamente, B-roll de gameplay de YouTube, publicado por las
4 plataformas con las reglas normales de publicación.

## 2. Entrada — el dato

Campos obligatorios (sin uno, el trabajo no se crea; rechazo
runtime, NO `ConfigError` — `ConfigError` es solo fallo de carga
de config):

- `fact_claim` (1 frase)
- `fact_game` canónico: `"GTA V"` | `"GTA 6"` (formas de
  `KNOWN_GAMES` / `GAME_ALIASES` en `metadata.py:255-270`).
  En v1 NO se acepta `"gta5"` / `"gta 5"` como entrada: el panel
  normaliza a canónico o rechaza. Piloto A: `"GTA V"`.
- `fact_evidence_url` (YouTube, `is_youtube_url`): B-roll y
  evidencia en v1, mismo campo (se elimina `broll_youtube_url`
  separado en v1 — había dos fuentes de verdad).
- `inspiration_url` (opcional): solo referencia, nunca descarga.
  Sin `fact_evidence_url` de YouTube, no se crea el trabajo.
- `script_es` (aportado por el usuario, 60–90 palabras):
  estructura Gancho / Dato / Cierre. El programa valida que no
  añada afirmaciones fuera de `fact_claim` (chequeo por tokens,
  §5b); no genera guion.
- `start_sec` (aportado por el usuario, entero ≥0): inicio del
  segmento de B-roll en el vídeo de YouTube.
- `duration_s` (30–45, default 40): duración del segmento.
- `language`: `es` en v1. `tenant`: derivado de sesión (ver §7),
  nunca en el body.

### 2b. Pilotos

Piloto A — DgWlGk6Asyd (@chamukingtv, 2026-11-29, 9.067 likes):
GTA V, Fort Zancudo, infiltración con francotirador. Subtipo
fact-check. Verificado: NO es GTA 6. Bloqueo: sin URL de YouTube
equivalente, no se construye. Esa URL NO está en esta spec;
§12 exige encontrarla antes de la verificación en vivo.

Piloto B — DgYpoQvyHv7 (@javybasualdo1, 2026-11-30, 14.378 likes,
25,8 s): perro junto a dueño muerto, aúlla. NO CONFIRMADO como
función de Rockstar. La afirmación "13 años" está disputada.
Decisión v2 (Q3 resuelta): RETENIDO con `fact_unverified` en v1,
NO reformulado como pregunta publicable. La reformulación queda
fuera de v1.

## 3. Selección, B-roll y dedup

- Descarga: `clipagent/youtube.py::download_youtube_segment`
  con `start_sec` + `duration_s` del §2. PROHIBIDO yt-dlp directo
  fuera de ese módulo, descarga de Instagram / X, `wrangler r2`.
- Verificación de juego: NO existe `youtube_is_game` ni checker
  GTA V (hallazgo Goldfish A6). Trabajo nuevo requerido:
  `clipagent/youtube.py::youtube_game_from_evidence` — reglas v1:
  título/categoría del vídeo + canal en lista de streamers o en
  allowlist de fuente primaria; si no distingue GTA V de GTA 6,
  retenido `game_unverified`. No se inventa el checker en la
  implementación sin esta definición.
- Elegibilidad del B-roll (resuelve la ambigüedad v1): en v1 solo
  (a) canales de YouTube de `streamers.yaml`, o (b) fuente primaria
  (canal oficial Rockstar / tráiler oficial). Cualquier otro canal
  de YouTube → retenido `broll_not_allowed`. La función que lo
  aplica se nombra en implementación; el chequeo `is_youtube_url`
  solo no basta.
- Dedup: archivo `sabias-claims.json` (mismo patrón que
  `viral-source-claims.json`): clave = `fact_claim` normalizado
  (minúsculas, sin puntuación, espacios colapsados) — GLOBAL, no
  por tenant. Primer tenant que lo reclama se lo queda; el segundo
  queda bloqueado `already_claimed`. Cooldown 7 días, como
  `viral_source`. Un B-roll puede sostener UN solo ¿Sabías que...?
  en total (no uno por tenant).

## 4. Render (camino real, con el trabajo nuevo nombrado)

- Camino: `render.cut_clip_with_layout(layout_mode="game",
  plantilla="rubius_sin_webcam")` — el camino sin webcam que ya
  existe (`render.py:3574`, usado por `youtube_cut._default_render`).
  NO `rubius.render(cam_box=None)`: esa llamada rompe en
  `_parse_crop` (`AttributeError` con `None`).
- Trabajo nuevo requerido (no se finge que existe): añadir a ese
  camino `banner_png` + `ass_path` como parámetros opcionales, y
  cablear la geometría fullscreen 1920
  (`templates.rubius_sin_webcam.game {y0:0, y1:1920}` en config).
  Alternativa prohibida: copiar el render en un módulo nuevo.
- Banner: `make_banner_png(title)` con UN string:
  línea 1 `¿SABÍAS QUE...?`, línea 2 frase corta del dato, vía
  `split_banner_title`. Máx. 2 líneas (`_banner_fit`); si la frase
  no cabe, se recorta la frase, no se añaden líneas.
- Subtítulos: guion convertido a dict Whisper
  `{"segments": [{start, end, text}]}` por un adaptador NUEVO
  `clipagent/sabias_que.py::script_to_transcript_dict` (un segmento
  por frase, tiempos repartidos por palabras). Marcado en manifiesto
  como `subtitles_source: "script"` — con la advertencia de que
  el manifiesto / payload de `PanelBridge` hoy NO tiene ese campo:
  añadirlo al schema es parte del trabajo (§7), y mientras tanto
  NO se marca `subtitles_complete=1` como si fuera transcripción.
- Colisión banner/subtítulos (resuelta): `make_word_ass` suprime
  palabras en `BANNER_SHOW=(0.5, 3.5)`. Por eso el Gancho 0–3,5 s
  es SOLO banner (sin subtítulos), y los subtítulos empiezan en
  3,5 s. Bandas v2: 0–3,5 banner; 3,5–25 dato; 25–35 ironía/contexto;
  35–45 pregunta de cierre. Presupuesto por banda en palabras:
  0 / 35–50 / 15–25 / 10–15 (total 60–90).
- Audio: original del B-roll, sin música, sin narración. SFX:
  `sfx_transcript` es una RUTA de archivo, no texto (§A9 v1):
  se escribe el guion a un archivo temporal y se pasa su ruta,
  con `payoff_s` fijado para 30–45 s (no el default 20,0 de clips
  de ~50 s): `payoff_s = duration_s - 10`, `punch_in` ajustado
  en implementación y verificado en test.
- Duración: salida 30–45 s por ffprobe, tope duro 45 s. El mínimo
  40 s de `youtube_cut` NO se toca y NO se baja globalmente.

## 5. Puertas

### 5a. Ficha de dato (moment card) — definición nueva requerida

Sin ficha, `check_title_detail` falla siempre ("sin ficha del
momento"). La ficha de dato v2 es:

```
{
  game: "GTA V" | "GTA 6",          # canónico
  game_label: mismo,
  evidence: [fact_evidence_url],
  evidence_tokens: tokens del claim + tokens del juego real,
  payoff_ts_clip: duration_s - 10,
  clip_duration_s: duration_s,
  transcript_text: null,            # explícito: no hay transcripción
  transcript_source: "script",
  fact_claim: "...",
  visible: "gameplay",
}
```

`validate_title_final(title, moment_card, visible="gameplay")`
se llama con esa ficha.

Exención fact-check (cambio de código requerido, nombrado):
un título puede nombrar el juego FALSO solo en construcción de
negación exacta `NO es <falso>, es <real>` (piloto A:
"Esto NO es GTA 6, es GTA V"). Sin esa exención, el gate
marcaría "GTA 6" como juego no permitido. La exención vive en
`check_title_detail`, con test propio, y NO se aplica a ningún
otro patrón.

### 5b. Fact-gate — contrato

Función NUEVA `clipagent/sabias_que.py::validate_fact(job) -> (ok, reason)`:
- Firma: recibe el registro del §2; devuelve `(True, None)` o
  `(False, reason)` con `reason` en
  `{fact_unverified, game_unverified, broll_not_allowed,
  disputed_claim, script_adds_claim, already_claimed}`.
- (a) Presencia: todos los campos del §2 presentes y
  `fact_game` canónico, `fact_evidence_url` YouTube.
- (b) Disputa: lista en config `sabias_que.disputed_phrases`
  (v1: ["13 años", "13 years", "tardó 13 años", "13 años en
  desarrollarse"] — lista explícita, no detección por comentarios).
  Si el guion contiene una frase de la lista (o su paráfrasis
  con los tokens `13` + `años`/`years`), falla `disputed_claim`.
  La lista se amplía solo por decisión registrada, no por el código.
- (c) Fuente primaria: si `fact_claim` afirma una función del juego
  (piloto B), exige evidencia en allowlist de fuente primaria
  (dominio Rockstar / canal oficial). Sin ella → `fact_unverified`.
- (d) Guion: tokens del guion fuera de `fact_claim` + palabras de
  enlace permitidas → `script_adds_claim`. La lista de enlace vive
  en config, no hardcodeada.
- (e) Escena: NO la verifica el programa. La verificación de que
  el segmento muestra el dato es HUMANA, en la Cola, por el usuario
  al aprobar (§7). El programa solo garantiza que el segmento es
  el marcado por `start_sec`/`duration_s`.
- Llamada: antes de descargar (presencia/disputa/dedup) y después
  del render (re-chequeo de duración + banner). Si falla, el trabajo
  queda RETENIDO — ver §7 dónde vive.

### 5c. Lo que sí / no aplica

- Viralidad 45: NO aplica. No se inventa.
- Cara: exención por `plantilla="rubius_sin_webcam"` (sentinel
  `pasa=True, method="sin_webcam", share=None`). NO flag `job_type`.
- SEO 80: SÍ aplica, con keyword overrideado desde `fact_game`
  canónico (el default `keyword="GTA 6"` en `seo_score.py:471`
  premiaría el juego equivocado en piloto A).
- Revisión final: `validate_final_clip(..., plantilla=
  "rubius_sin_webcam")` SÍ aplica. Chequeos reales para esta
  plantilla: `gameplay_puro` (SIFT), banner, subtítulos blancos,
  SFX. Advertencia honesta: el umbral `gameplay_puro` está SIN
  calibrar sobre un render sin_webcam real (comentario en código);
  v1 lo usa en modo observación para ese criterio y lo calibra con
  el piloto A antes de hacerlo bloqueante. "Gameplay ≥80%" y "sin
  fotogramas negros" NO son chequeos nombrados: fuera de la spec.
- Aprobación humana: OBLIGATORIA. Pase lo que pase, queda en Cola.

## 6. Metadatos

- `package_clip` NO tiene parámetro `formula`: la fórmula se deriva
  internamente (`the-superlative` si hype, `the-statistic` si
  reacción volumen, si no `the-reveal`). `contrarian-flip` existe
  en `HOOK_FORMULAS` pero `package_clip` nunca la elige: fuera.
  Para ¿Sabías que...? la fórmula esperada es `the-statistic`.
- `package_clip` exige moment card + peak/score/risas/hype/median:
  se llama con la ficha del §5a, `peak_ts = payoff_ts_clip`,
  `score = seo_score` (ver §7, no hay viral total), y si Gemini
  no devuelve paquete válido → `best_title=None`,
  `needs_human_review=True` → retenido, no fallback inventado.
- Título ≤60 caracteres, miniatura ≤3 palabras sin repetir título.
  Hashtags del juego REAL.

## 7. Panel, cola y contrato de dispatch

- Endpoint NUEVO `POST /api/worker/run-sabias-que`, body:
  `{fact_claim, fact_game, fact_evidence_url, inspiration_url?,
  script_es, start_sec, duration_s, language}`.
  SIN `tenant` en body: el Worker deriva tenant de sesión y
  rechaza si no coincide (`dispatchCerebro`).
- Contrato nuevo requerido (no es espejo de run-youtube):
  nuevo event type + nuevo job en `.github/workflows/cerebro-live.yml`
  + extensión de `dispatchCerebro(env, eventType, tenant, ...)`
  y `client_payload` para llevar los campos del dato. Un dispatch
  solo con fact y sin URL caería hoy en el camino genérico
  `panel-live`: eso es exactamente lo que hay que cambiar, y se
  nombra como trabajo, no como hecho.
- Throttle: un dispatch explícito del usuario (como run-youtube)
  queda exento del throttle de 15 min / budget / retry brake;
  la exención se implementa en el mismo cambio, no se asume.
- Cola: el trabajo se crea vía `PanelBridge.create_clip` a
  `POST /api/clips` con schema AMPLIADO (trabajo requerido):
  campos nuevos `job_type="sabias_que"`, `fact_claim`,
  `fact_game`, `script_es`, `subtitles_source="script"`,
  `plantilla="rubius_sin_webcam"`, `retention_reason?`.
  Sin ese schema, el endpoint no acepta el trabajo.
- Retenidos: un trabajo retenido/bloqueado vive en la Cola con
  `status='en_carpeta'` + `retention_reason` visible, NO en un
  archivo suelto. El panel muestra dato, evidencia y motivo.
  Sin credenciales: mismo registro, motivo `credentials`.
- Score en cola: sin viral total, `score = seo_score` medio de
  las 4 plataformas (definido aquí; en `viral_source` es
  `panel_score(total, seo_scores, 1.0)` — aquí no hay `total`).

## 8. Publicación

- Q1 RESUELTA: SÍ cuenta hacia 39/día (seba 24 + kaez 15) y hacia
  piso/tope por plataforma (YT 6/día, TT/IG/FB 3/día), como UN clip.
  Los números de tope/piso NO están en los 7 archivos revisados
  por Goldfish (solo se verificó piso de 90 min en `index.ts`);
  la fuente canónica de esos números es la regla de publicación
  del usuario, no esta spec — se cita así, no como dato del código.
- Espaciamiento aleatorio 1:30–3 h, ventana 24 h, igual que un clip.
- Un vídeo → un solo tenant. Nunca el mismo dato en seba y kaez.

## 9. Seguridad / anti-ban / anti-mentira

- $0, sin servicio nuevo de pago, sin API key nueva.
- Instagram nunca se descarga: `allow_instagram_download: false`
  en config es una bandera, NO el mecanismo. El mecanismo es:
  (a) ningún código de descarga recibe `inspiration_url`
  (test con mock: cero llamadas), (b) `fact_evidence_url` validada
  YouTube antes de cualquier descarga.
- Título/guion no mienten sobre el juego (§5a). Subtítulos
  marcados `script`, nunca como transcripción.
- Kill-switch y frenos existentes intactos.

## 10. Configuración (única fuente)

Sección NUEVA `sabias_que:` en `config.yaml`, con
`load_sabias_config` fail-hard (mismo patrón que
`load_viral_config`): claves con tipo y rango en implementación,
sin defaults silenciosos:

- `enabled: bool`, `min_duration_s: 30`, `max_duration_s: 45`,
  `languages: [es]`, `require_human_approval: true` (siempre true
  en v1; quién lo lee: el Worker/panel al encolar, no el render),
  `disputed_phrases: [str]`, `script_link_words: [str]`,
  `allow_instagram_download: false`.
- `scoring.seo_gate` y `validator` se reutilizan, no se duplican.
  `min/max_duration_s` de sabias NO tocan
  `youtube_cut.CLIP_MIN_DUR_S/CLIP_MAX_DUR_S = 40/60`.

## 11. Tests

- `test_sabias_que.py` (nuevo): fact sin evidencia → rechazo
  runtime (NO `ConfigError`); título fact-check con negación
  exacta pasa, sin ella falla; guion con "13 años" → 
  `disputed_claim`; `inspiration_url` Instagram → cero llamadas
  a descarga (mock); duración 25 s y 50 s → rechazo; render
  sin webcam con sentinel `share is None` (NO `0.00`); mismo
  dato dos veces (global) → `already_claimed`; `package_clip`
  sin paquete Gemini → retenido.
- Suite completa en verde antes de desplegar (lección 2026-11-24).
- Fixtures/mocks nombrados para descarga, render, Gemini y panel.

## 12. Verificación

1. Spec v2 aprobada por el usuario.
2. Tests nuevos + suite completa en verde.
3. Encontrar URL de YouTube equivalente al piloto A (no está en
   la spec) y construirlo en `--dry-run`, sin subir: duración
   ffprobe 30–45 s, banner legible, en Cola con
   `job_type="sabias_que"`.
4. Piloto B retenido con `fact_unverified` (resultado esperado).
5. Despliegue verificado en vivo contra `/api/health` por tenant
   (regla TENANT).

## 13. Fuera de alcance (v1)

EN, TTS/narración, música, B-roll Instagram/X/Facebook, descarga
de reels, 14 min, recopilación ¿Sabías que...?, pipeline diario,
miniatura personalizada YouTube, auto-publicación, reformulación
de piloto B como pregunta.

## 14. Preguntas abiertas (quedan 0 para v1; las 4 de v1, resueltas)

- Q1 (conteo): RESUELTA §8 — sí cuenta hacia 39/día.
- Q2 (segmento): RESUELTA §3 — el usuario marca `start_sec` en
  el panel; verificación de escena humana en Cola.
- Q3 (piloto B): RESUELTA §2b — retenido, no reformulado en v1.
- Q4 (narración Muse): RESUELTA §0 — solo referencia de diseño,
  no base del guion. El guion lo aporta el usuario.

## Apéndice — hallazgos Goldfish resueltos

Veredicto ambos Goldfish v1: NO implementable tal cual.
Resueltos: render (A1), cara (A2), gameplay_puro (A3),
`package_clip` (A4/A5), `youtube_is_game` (A6), dispatch (A7),
banner (A8), `sfx_transcript` (A9), números de publicación (A10),
tests (A11); duración (B1), guion sin generador (B2), segmento
(B3), fact-gate sin contrato (B4), retención sin store (B5),
dos campos URL (B6), piloto B ambiguo (B7), audio/texto (B8).
Cada uno tiene su resolución numerada R1–R12 arriba.
