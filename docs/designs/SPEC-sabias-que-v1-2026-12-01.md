# SPEC — Formato ¿Sabías que...? en viral-clip-agent (v1) — 2026-12-01

Estado: BORRADOR v1 para revisión Goldfish y aprobación del usuario.
NO implementar hasta que el usuario apruebe esta spec en un turno posterior.
Método: Elephant-Goldfish (skill `elephant-goldfish`). Limitación honesta:
en Muse el Goldfish hereda contexto; la revisión es por brief estricto,
no por contexto limpio.

## 0. Decisiones y supuestos (corregir ahora o se procede con estos)

ASSUMPTIONS I'M MAKING:
1. El formato es un tipo de trabajo NUEVO de la plataforma, no un corte
   manual ni un vídeo generado por Muse. Lo construye solo el programa,
   con el mismo pipeline de render / validación / cola / publicación.
2. La fuente es un DATO (afirmación + evidencia), no un pico de chat.
   No hay pico, no hay transcripción de streamer que lo sostenga.
3. v1 es SOLO texto en pantalla + audio original del B-roll. NO hay
   narración sintética: en `clipagent/` no hay motor TTS y añadir uno
   es una dependencia nueva con coste / voz / idioma por decidir.
   La narración que Muse hizo aparte (MP3) NO es parte de la v1.
4. El metraje de un reel de Instagram NUNCA se descarga ni se
   reutiliza. Un link de Instagram solo se guarda como
   `inspiration_url` (inspiración / evidencia de que el dato circula),
   nunca como fuente de vídeo. El B-roll de v1 es solo YouTube
   (misma regla que `run-youtube` y `viral_source.py`).
5. El piloto A y el piloto B son los dos reels que el usuario pasó
   el 2026-12-01. Ambos entran en la spec como casos de prueba,
   con su estado de verificación real (ver §2b). Ninguno se publica
   por esta spec sin pasar las puertas de §5.
6. La duración v1 es 30–45 s, no 40–60 s. Eso choca con el mínimo
   de `youtube_cut.py` (40 s) y se resuelve solo para este tipo
   de trabajo (§4). Si el usuario prefiere 40–60 s, la spec cambia.
7. v1 NUNCA auto-publica: todo ¿Sabías que...? queda en la Cola
   para aprobación humana, aunque pase SEO. Es un formato nuevo
   con riesgo de afirmar algo falso.

## 1. Objetivo

Crear en la plataforma un formato corto vertical ¿Sabías que...?
en español (EN después), de 30–45 s, que tome un dato verificable
de GTA (V o VI, con el juego real nombrado correctamente), lo
muestre con B-roll de gameplay y lo publique por las 4 plataformas
con las mismas reglas de publicación que un clip normal.

Ejemplo de gancho v1: texto en pantalla `¿SABÍAS QUE...?` en los
primeros 2 s, revelación del dato, y cierre con pregunta al espectador.

## 2. Entrada — el dato (fact model)

Un trabajo ¿Sabías que...? es UN registro con estos campos obligatorios.
Sin uno de ellos, el trabajo no se crea (falla en voz alta, no con
default silencioso):

- `fact_claim` (texto, 1 frase): la afirmación. Ej. A: "Ese clip viral
  que circula como GTA 6 es en realidad GTA 5 en Fort Zancudo".
  Ej. B: "En GTA 6 un perro se queda junto a su dueño muerto y aúlla".
- `fact_game` (`gta5` | `gta6` | otro juego real): el juego REAL del
  dato. Nunca se infiere del hashtag ni del título del reel.
- `fact_evidence_url` (YouTube, obligatorio en v1): URL del B-roll
  o de la fuente primaria del dato. Debe ser YouTube
  (`youtube.com` / `youtu.be`), mismo chequeo que `is_youtube_url`.
- `inspiration_url` (opcional, Instagram / X): solo referencia.
  El programa NUNCA lo descarga. Si solo hay inspiration_url y no
  hay `fact_evidence_url` de YouTube, el trabajo no se crea.
- `broll_youtube_url`: en v1 es el mismo que `fact_evidence_url`
  (el B-roll sale de ahí). Campo separado para v2, cuando el B-roll
  pueda venir de otro vídeo.
- `language`: `es` en v1. `en` fuera de alcance.
- `tenant`: `sebastian` | `kaez`. Un vídeo va a UN solo tenant,
  como `viral_source` (claims globales por vídeo → tenant).
- `script_es` (guion, 75–100 palabras, generado por el programa a
  partir de `fact_claim`, no escrito a mano por Muse): estructura
  fija Gancho (0–3 s) / Dato (4–25 s) / Ironía o contexto (26–35 s) /
  Pregunta de cierre (36–45 s). El guion NO es transcripción: se
  marca como `script`, nunca como voz del streamer.

### 2b. Pilotos (casos reales, con su verificación)

Piloto A — reel DgWlGk6Asyd (2026-11-29, @chamukingtv, 9.067 likes):
- Dato: gameplay GTA V, base Fort Zancudo, infiltración con
  francotirador entre cazas. Se vende como "sigilo impecable" pero
  el combate es directo y ruidoso.
- Verificación: CONFIRMADO que NO es GTA 6 (HUD / entorno Fort
  Zancudo = GTA V). Origen: clip de noraneko_0826 en X, repost.
  Subtipo: fact-check / corrección.
- Guion v1 (referencia, no final): "¿Sabías que ese video viral
  que dicen que es GTA 6, en realidad es GTA 5? ... Como Metal Gear,
  pero en Los Santos. ¿Sigilo o a lo Rambo?"
- Bloqueo: sin `fact_evidence_url` de YouTube del mismo momento,
  NO se construye. El reel de Instagram solo es inspiration_url.

Piloto B — reel DgYpoQvyHv7 (2026-11-30, @javybasualdo1, 14.378 likes):
- Dato aparente: en GTA 6 un perro se queda junto a su dueño muerto,
  lo olfatea, da vueltas, se sienta y aúlla. Formato split-screen:
  streamer reaccionando arriba, gameplay abajo. Duración 25,8 s.
- Verificación: NO CONFIRMADO como función real de Rockstar a partir
  de este reel solo. El análisis lo describe como "parece ser GTA VI".
  La afirmación del streamer "tardó 13 años en desarrollarse" está
  DISPUTADA en comentarios (varios la corrigen, citan RDR2).
- Subtipo: detalle / realismo oculto, con riesgo de afirmar algo
  no verificado.
- Regla que este piloto impone: el programa NO repite la afirmación
  del streamer como hecho. Si el dato no tiene fuente primaria
  (tráiler oficial / gameplay oficial / documentación), el trabajo
  queda retenido con motivo `fact_unverified`, nunca se publica
  como cierto. La pregunta de cierre puede ser "¿lo habías visto?"
  sin afirmar que es una función confirmada.
- Bloqueo: igual que A — sin B-roll de YouTube, no se construye.

## 3. Selección y B-roll (lo hace el programa)

- Descarga del B-roll: `clipagent/youtube.py` (`download_youtube_segment`,
  `youtube_vod_is_gta6` adaptado: aquí el chequeo es `youtube_is_game`
  con el juego de `fact_game`, no solo GTA 6). PROHIBIDO: yt-dlp
  directo fuera de ese módulo, descarga de Instagram / X, `wrangler r2`.
- Segmento: 30–45 s continuos del vídeo de YouTube que muestren el
  dato (Fort Zancudo / perro junto al dueño). La selección del
  segmento es por el programa (pico de audio / segmento marcado en
  la entrada, a definir en implementación; en v1 el segmento es el
  vídeo entero si dura 30–45 s, o el tramo central si es más largo —
  ver Pregunta abierta Q2).
- Dedup: mismo momento no entra dos veces por
  (`fact_claim` normalizado + `broll_youtube_url`). Un mismo dato
  no se publica dos veces al mismo tenant. Un mismo B-roll puede
  sostener UN solo ¿Sabías que...? por tenant.
- Un vídeo → una sola cuenta/tenant (claims como `viral_source`).

## 4. Render (reutilizar, no reinventar)

- Plantilla: formato "rubius sin webcam" aprobado 2026-11-26
  (banner + gameplay, sin cámara). Es el layout correcto aquí:
  no hay streamer en directo que reaccionar.
- Banner: `clipagent/rubius.py::make_banner_png` con título
  `¿SABÍAS QUE...?` + línea del dato (máx. 2 líneas, mismo
  `split_banner_title`). El banner NO repite el título del paquete.
- Texto en pantalla: el guion se quema como subtítulos con
  `make_word_ass_from_transcript`, pero la fuente NO es una
  transcripción: se pasa el guion con marcas de tiempo por frase
  (Gancho / Dato / Cierre). El manifiesto debe marcar
  `subtitles_source: "script"` (nunca `"transcript"`), para que
  nadie lo confunda con voz real del streamer.
- Audio: audio original del B-roll, sin música añadida en v1,
  sin narración sintética. Normalización igual que en `rubius.render`.
- Función NUEVA: `clipagent/sabias_que.py::render_sabias(...)`
  que envuelve `rubius.render(...)` con `cam_box=None` (sin webcam),
  `banner_png` del §4 y `sfx_transcript` = guion. PROHIBIDO:
  copiar el render en un módulo nuevo; el render real sigue en
  `rubius.py`.
- Duración: salida 30–45 s por ffprobe. Tope duro 60 s (límite del
  clip). El mínimo de 40 s de `youtube_cut.py` NO aplica a este
  tipo de trabajo; la excepción vive solo en `sabias_que.py`,
  no se toca el mínimo general.
- Punto de entrada: `python -m clipagent.sabias_que --tenant
  <sebastian|kaez> --fact <id|json> --dry-run` (construir sin
  encolar / sin subir). Una corrida por tenant.

## 5. Puertas (gates) — lo que cambia y lo que no

Lo que NO aplica (y por qué, explícito):
- Viralidad por pico de chat (`scoring.viral_min: 45`): NO aplica.
  No hay chat, no hay pico. No se inventa un 45.
- Puerta de cara (`validator.face_min_share: 0.25`): NO aplica.
  No hay webcam. Un ¿Sabías que...? con cara 0.00 NO es un fallo.
- Umbral de pico de audio (`AUDIO_MULTIPLE_MIN: 2.0` en
  `youtube_cut.py`): NO aplica. El B-roll se elige por el dato,
  no por un grito.

Lo que SÍ aplica, con su puerta nueva:
- Verdad del juego: `check_title` / `validate_title_final` en
  `clipagent/metadata.py` — BLOQUEANTE. El título y el guion no
  pueden nombrar un juego distinto de `fact_game`. "GTA 6" solo
  si `fact_game == gta6`. Piloto A debe decir GTA 5. Piloto B
  no puede afirmar GTA 6 como confirmado si `fact_unverified`.
- Verdad del dato: puerta NUEVA `fact_gate` en
  `clipagent/sabias_que.py::validate_fact` — BLOQUEANTE.
  Pasa solo si: (a) `fact_claim` + `fact_game` + evidencia
  YouTube presentes; (b) el B-roll muestra el dato (chequeo
  manual del programa en v1: el segmento contiene la escena
  descrita — si no se puede verificar, retenido, no publicado);
  (c) ninguna afirmación disputada (como "13 años") se copia
  al guion sin fuente primaria. Si falla, estado retenido con
  motivo, nunca encolado en silencio.
- SEO: `scoring.seo_gate: 80` SÍ aplica, mismo motor
  (`score_all_platforms`). Título ≤60 caracteres, miniatura
  ≤3 palabras sin repetir el título, descripción con snippet.
- Revisión final de fotogramas: `final_review.validate_final_clip`
  SÍ aplica, pero con la puerta de cara desactivada solo para
  este tipo (flag `job_type="sabias_que"`). Lo que sí se verifica:
  banner presente y legible, texto en pantalla legible, gameplay
  visible en ≥80% de las muestras, sin layout duplicado
  (puerta SIFT / layout del bug 2026-11-26), sin fotogramas negros.
  Un fallo aquí dispara UN re-render (mismo `max_rerenders: 1`),
  luego retenido.
- Aprobación humana: OBLIGATORIA en v1. Aunque pase SEO y
  revisión final, el clip queda en la Cola (`status='en_carpeta'`)
  y NO se auto-publica. El usuario lo aprueba en el panel.

## 6. Metadatos (paquete por plataforma)

- Reutiliza `clipagent/metadata.py::package_clip` con
  `formula="the-statistic"` ("un número que no sabías, luego la
  consecuencia") o `"contrarian-flip"` para el piloto A
  ("lo que todos dicen, y por qué está mal"). La fórmula queda
  registrada en el manifiesto.
- Título: sale del dato concreto, nunca de plantilla. Ej. A:
  "Esto NO es GTA 6, es GTA 5" (título de trabajo, a validar
  por `check_title`). Ej. B: sin afirmar función confirmada.
- Descripción / caption / hashtags: por plataforma, mismo motor
  que un clip normal. Hashtags del juego REAL.
- Miniatura / portada: frame del B-roll + banner ¿Sabías que...?
  (misma portada que ya existe para Instagram; YouTube Shorts
  usa frame por API).

## 7. Panel y cola

- Entrada NUEVA en el panel (Worker + frontend), espejo de
  `POST /api/worker/run-youtube`:
  `POST /api/worker/run-sabias-que` con body
  `{fact_claim, fact_game, fact_evidence_url, inspiration_url?,
  language, tenant}`. Valida: YouTube para evidencia (400 si no),
  `fact_game` en lista permitida, `language='es'` en v1.
  Dispara el mismo workflow de cerebro con `job_type="sabias_que"`.
- El trabajo aparece en la Cola como un clip normal, con
  `job_type="sabias_que"`, su guion, su `fact_claim` y su motivo
  de retención si lo hay. El panel muestra el dato y su evidencia,
  no solo el título.
- Sin credenciales / token del tenant: se guarda el trabajo como
  bloqueado por credenciales, no se construye en silencio.
- El usuario NO configura nada nuevo en el panel salvo rellenar
  los campos del §2 (orden: sin configuraciones nuevas que tenga
  que tocar él más allá de la entrada).

## 8. Publicación

- Mismas reglas que un clip: 4 plataformas, espaciamiento aleatorio
  1:30–3 h entre publicaciones, ventana 24 h, tope por plataforma
  (YT 6/día, TT/IG/FB 3/día), piso 3/día por plataforma.
  Cuenta hacia el total diario (39/día: seba 24 + kaez 15) como
  UN clip — ver Pregunta Q1, a confirmar por el usuario.
- Un vídeo → una sola cuenta/tenant. Nunca el mismo ¿Sabías que...?
  en seba y en kaez.
- No se publica el mismo día que otro ¿Sabías que...? con el mismo
  dato en otra plataforma sin el espaciamiento normal.

## 9. Seguridad / anti-ban / anti-mentira

- $0, sin servicio nuevo de pago, sin API key nueva en v1.
- Nada de material de terceros reutilizado: el B-roll es YouTube
  con permiso / canal de la lista o fuente primaria; el reel de
  Instagram nunca se descarga.
- El título / guion no miente sobre el juego (puerta §5).
  No se inventan subtítulos como si fueran voz real (marca
  `subtitles_source: "script"`).
- No se afirma un dato disputado como cierto (piloto B, "13 años").
- Kill-switch y frenos existentes se mantienen intactos.

## 10. Configuración (única fuente)

Sección NUEVA `sabias_que:` en `config.yaml`, única fuente
(`load_sabias_config` falla fuerte si falta una clave, sin
defaults silenciosos — misma regla que `viral_source`):

- `enabled`, `min_duration_s: 30`, `max_duration_s: 45`,
  `max_per_run: 2`, `languages: [es]`, `require_human_approval: true`,
  `fact_evidence_required: true`, `allow_instagram_download: false`
  (siempre false en v1; si alguien lo pone true, el run para).
- `scoring.seo_gate` y `validator` se reutilizan, no se duplican.

## 11. Tests (antes de darlo por hecho)

- `test_sabias_que.py` (nuevo): fact sin evidencia → ConfigError /
  rechazo; `fact_game=gta5` con título "GTA 6" → `check_title` falla;
  guion con "13 años" sin fuente primaria → `fact_gate` falla;
  `inspiration_url` de Instagram no dispara descarga (mock: cero
  llamadas a descarga con esa URL); duración 25 s → rechazo
  (mínimo 30); duración 50 s → rechazo (máximo 45 en v1);
  render sin webcam pasa la revisión final con cara 0.00;
  mismo dato dos veces al mismo tenant → dedup.
- Suite completa en verde antes de desplegar (no solo los archivos
  tocados — lección 2026-11-24: `_enqueue_panel` rompió
  `test_brain_event.py` en CI).
- Verificación en vivo: piloto A construido en `--dry-run` (sin
  subir), con B-roll de YouTube equivalente, duración por ffprobe
  30–45 s, banner legible en fotogramas, y en Cola con
  `job_type="sabias_que"`. Piloto B queda retenido con motivo
  `fact_unverified` hasta tener fuente primaria (resultado esperado,
  no fallo).

## 12. Verificación (antes de darlo por hecho)

1. Spec aprobada por el usuario (turno posterior al borrador).
2. Tests nuevos en verde + suite completa en verde.
3. Piloto A en `--dry-run` + en Cola, sin publicar.
4. Piloto B retenido con motivo correcto.
5. Despliegue verificado en vivo contra `/api/health` por tenant
   (regla TENANT: nunca desplegar sin `TENANT` en config).

## 13. Fuera de alcance (v1)

- EN, narración sintética / TTS, música, B-roll de Instagram / X /
  Facebook, descarga de reels, formato de 14 min, recopilación
  ¿Sabías que...?, pipeline diario automático de datos, miniatura
  personalizada de YouTube, auto-publicación.

## 14. Preguntas abiertas para el usuario

- Q1: ¿El ¿Sabías que...? cuenta hacia los 39/día y hacia el piso
  3/día por plataforma, o es extra fuera del conteo?
- Q2: ¿El segmento de B-roll lo elige el programa por pico de audio
  dentro del vídeo de YouTube, o el usuario marca inicio/fin en el
  panel al crear el trabajo?
- Q3: Piloto B — ¿lo dejamos retenido hasta tener fuente primaria
  oficial de Rockstar, o lo reformulamos como pregunta ("¿viste lo
  del perro?") sin afirmar que es una función del juego?
- Q4: ¿La portada / narración que Muse hizo aparte se guarda solo
  como referencia de diseño, o se quiere usar su texto como guion
  base en la plataforma?
