# Clasificador de tipos de vídeo para "sabías que"

Rama: `fix/clasificador-sabias-que-2026-11-30` (NO en main, NO desplegado,
NO publicado). Implementa TODA la lluvia de ideas aprobada por el usuario
el 2026-11-30 12:48: `~/workspace/ejemplo-livogg/CLASIFICACION-LLUVIA-IDEAS.md`
(10 tipos). El clasificador alimenta la cola de "sabías que" del panel
(`panel-backend/SABIAS-QUE.md`, migración 0046).

## Qué hace

Cada candidato (directo, VOD o Short viral) sale clasificado con:

- **tipo**: uno de los 10 — `bug_glitch`, `tutorial`, `easter_egg`,
  `dato_curioso`, `secreto`, `truco`, `claves_codigos`, `actualizacion`,
  `meme`, `clip_normal`.
- **formato**: `sabias_que` | `clip` | `meme` | `mito`.
- **idioma**: `es` | `en` (detectado por palabras funcionales).
- **puntaje** 0-100 por tipo + **margen** entre los dos primeros.
- **juez**: `reglas` | `gemini` | `fallback`.
- **hecho_verificable** / **es_real** / **realidad**
  (`real` | `sospechoso` | `ia_probable` | `sin_evidencia`).
- **respuestas** a las preguntas fijas, **motivo** y **panel_tipo**
  (el tipo del CHECK de `sabias_que.tipo`; `claves_codigos` no existe
  en el panel y se mapea a `secreto`).

## Cómo decide (3 capas)

1. **Reglas (señales).** Por tipo: audio (palabras clave ES/EN en la
   transcripción + texto quemado en pantalla, máx. 40) + imagen
   (señales visuales nombradas que aporta quien llama, máx. 45) +
   chat (palabras clave cerca del pico, máx. 15). Ninguna señal
   decide sola.
2. **Juez Gemini (VQA).** Si nadie llega a **70**, o el primero no le
   saca **15** puntos al segundo, decide Gemini con las **preguntas
   fijas** del tipo — del vídeo SOLO, sin el streamer (las preguntas
   son lo que le hace razonar: caso de la jeringa de Lucía mamada,
   que con preguntas se resuelve como gag, no como mecánica). El
   juez responde SOLO JSON
   (`{"tipo", "confianza", "hecho_verificable", "es_real", "formato",
   "respuestas", "motivo"}`); si el JSON es inválido o no hay clave,
   fallback.
3. **Árbol de formato** (DESPUÉS del tipo, con las respuestas, no
   con la descripción libre):
   - `meme` / `clip_normal` → su formato.
   - Hecho falso (material IA/fan-made) presentado como tipo de
     "sabías que" → **mito** desmentido (nunca se presenta como real;
     el infierno falso es el ejemplo canónico).
   - Sin hecho verificable → `clip` si hay webcam, si no `meme`.
   - Hecho real + webcam como centro → `clip` (la reacción manda).
   - Hecho real + sin webcam → **`sabias_que`**.

**Fail-closed:** sin juez válido y sin que nadie llegue a 70, el
tipo es `clip_normal` (nunca se inventa un "sabías que" sin
evidencia). Un hecho de material probablemente de IA o sin
evidencia de realidad nunca sale verificable, ni aunque el juez
diga que sí. El árbol de formato corrige al juez si propone
"sabías que" para un hecho falso o no verificable.

## Uso

```python
from clipagent.clasificador import classify, classify_text

# Candidato con evidencia completa (directo/VOD):
res = classify({
    "transcript": "...",          # transcripción del segmento
    "texto_pantalla": "...",      # rótulos/píldoras legibles
    "visual": {"movimiento_imposible": True, ...},  # señales VQA
    "chat": ["wtf", "bug", ...],  # mensajes cerca del pico
    "has_webcam": False,
    "ai": {"etiqueta_ia": False, ...},   # señales IA/fan-made
    "real": {"hud_real": True, ...},     # señales de vídeo real
    "idioma": "es",
}, llm_client=llm_client)  # None = solo reglas + fallback

# Candidato solo-texto (fuente viral: título + descripción):
res = classify_text("GTA 6: El coche que voló...", idioma="es")
```

Sin fotogramas el puntaje de imagen es 0 y el audio solo (máx. 40)
no llega a 70: los candidatos solo-texto siempre van al juez.

### El juez Gemini

`llm_client` es un `clipagent.llm.LLMClient` (el mismo de la
revisión). Para VQA con fotogramas, `LLMClient.generate_with_images
(prompt, images)` (bytes JPEG/PNG) — hoy el clasificador llama a
`generate(prompt)` con transcripción + señales; conectar los
fotogramas es un pendiente (ver abajo).

## Integración en el cerebro (dónde encaja)

| Camino | Qué clasifica | Dónde queda la clasificación |
|---|---|---|
| `live_cutter.process_peak` | transcripción del segmento + plantilla (rubius = webcam) | `record["clasificacion"]` (el run y el panel la registran). No crea borradores: un clip en vivo es un clip. |
| `vod_fallback.burn_and_enqueue` | transcripción del SRT + plantilla | `clip["clasificacion"]`; si el formato es "sabías que" y la config lo activa, crea el borrador (`clip["sabias_que_id"]`). |
| `viral_source.enrich_candidate` | título + descripción (solo texto) | `candidate["clasificacion"]` (provisional; se rehace en `process_candidate` con la transcripción real). |
| `viral_source.process_candidate` | transcripción real + webcam (este camino solo re-hace a rubius) | `report["clasificacion"]`. El formato siempre sale `clip` aquí; si el tipo es de "sabías que" y el hecho es verificable, el vídeo es candidato a rehacerse sin webcam + narración por otro camino. |

El clasificador **nunca tumba una corrida**: cada llamada va en
`try/except` y deja `None` si falla. La clasificación no toca
viralidad, SEO, puertas ni publicación de clips.

### Borrador en el panel

`maybe_create_sabias_que_borrador(bridge, clasificacion, tema, ...)`
crea el borrador en `POST /api/sabias-que` (vía
`PanelBridge.create_sabias_que`, sin reintento) solo si:

1. el formato es `sabias_que`, y
2. `config.yaml` → `clasificador.crear_borrador_sabias_que: true`
   (**por defecto `false`**: el cerebro solo clasifica y registra).

El borrador nace con guion y verificación vacíos (los escribe el
humano en revisión; el panel los exige para aprobar a `listo`, no
para crear) y voz ligada al idioma (ES → `nandez`, EN → `adrian`).

**Publicación automática (orden del usuario 2026-11-30 13:02):**
un "sabías que" verificado plano por plano y en estado `listo` se
publica SOLO, sin su sí por pieza (reemplaza la regla del 09:14).
La cola propia por idioma y la verificación siguen vigentes. El
clasificador NO publica: encolar/publicar es cosa del panel.
⚠️ El diseño `SABIAS-QUE.md` todavía dice que el Worker nunca
auto-encola desde `listo`: el cambio del ciclo del panel para
auto-encolar es un **pendiente aparte** (ver "Qué queda pendiente").

## Config (`config.yaml`, sección `clasificador`)

```yaml
clasificador:
  umbral: 70               # puntaje mínimo para que decidan las reglas
  margen_minimo: 15        # margen mínimo del primero sobre el segundo
  juez_gemini: true        # usar el juez cuando las reglas no deciden
  crear_borrador_sabias_que: false  # crear borradores en el panel
```

Valores sin sentido → `ConfigError` (sin defaults silenciosos).
Defaults en `config.py` → `DEFAULT_CONFIG["clasificador"]`.

## Tests

`test_clasificador.py` (22 tests): utilidades (idioma, realidad,
parse del juez, payload, config) + **los 10 ejemplos reales del
proyecto** (cada uno debe clasificar como se documentó) + fallback
y borrador:

| Ejemplo | Tipo | Formato | Juez |
|---|---|---|---|
| Coche volador (@gta6ixchaos + @gta__dox) | `bug_glitch` | `sabias_que` | reglas (86) |
| Stash bag (@growitwemowit, v4-es) | `bug_glitch` | `sabias_que` | gemini (frontera glitch/truco) |
| Búnker 085355 (@alexinformagta, v4-en) | `claves_codigos` → panel `secreto` | `sabias_que` | gemini |
| Parche 1.003 (@r3yd4r, v6) | `actualizacion` | `sabias_que` | reglas (93) |
| NPC Inmortal (@volero87, v3f) | `dato_curioso` | `sabias_que` | gemini |
| Infierno falso (@lamejorclase) | `easter_egg` | `mito` | gemini |
| Lucía mamada (@creative.sergi) | `meme` | `meme` | gemini (jeringa = gag) |
| Robo licorería (@memo_memes_89) | `meme` | `meme` | gemini |
| Hombre del metro (@smileyhundo) | `meme` | `meme` | gemini |
| Jason/Lucía puente (@miles_hock) | `clip_normal` | `clip` | gemini |

```bash
# Solo el clasificador (sin red, juez falso):
~/workspace/.venv-tests/bin/python -m pytest -q test_clasificador.py
# Suite completa (misma lista que CI, menos los dos de subtítulos):
~/workspace/.venv-tests/bin/python -m pytest -q --tb=no -p no:cacheprovider \
  $(find . -type f -name 'test_*.py' -not -path './runs/*' \
    -not -path './.venv/*' -not -path './.git/*' \
    -not -name 'test_subtitle_policy.py' \
    -not -name 'test_subtitles_always.py' | sed 's|^\./||' | sort)
```

El venv de tests vive en `~/workspace/.venv-tests` (pytest 9.2.0 +
PyYAML + numpy + Pillow + fontTools + opencv-python-headless).
`/tmp` es tmpfs de 512 MB: NO instalar ahí (se llena).

## Qué queda pendiente

1. **Ciclo del panel: auto-encolar "sabías que" desde `listo`**
   (orden del usuario 2026-11-30 13:02). Hoy `SABIAS-QUE.md`
   prohíbe que el Worker auto-encole un "sabías que"; hay que
   cambiar el ciclo (`panel-backend/worker/src/index.ts`) para
   que un `listo` verificado genere sus jobs
   (`publish_sabias_que`) con sus propios cupos por idioma, y
   actualizar `SABIAS-QUE.md`. Sin ese cambio, la publicación
   automática aprobada no ocurre. Trabajo del panel, no del
   cerebro; en otra rama/PR (esta rama es solo el cerebro).
2. **Gemini (juez) con clave válida.** La clave ES está rechazada
   desde 2026-11-24; rotarla es solo del usuario. Sin clave, el
   clasificador usa reglas + fallback (nunca tumba la corrida,
   pero los casos ambiguos salen `clip_normal` en vez de ir al
   juez). Verificar en vivo:
   `GEMINI_API_KEY=... python3 -c "from clipagent.llm import
   get_llm_client; print(bool(get_llm_client().generate('hola')))"`
3. **VQA con fotogramas.** Hoy el juez recibe transcripción +
   señales visuales nombradas, no fotogramas. Conectar los
   fotogramas que ya ve `final_review` (live) / la validación
   (VOD) como `visual` + `generate_with_images` en la llamada
   al juez. Sin esto, las señales de imagen del directo/VOD
   son `{}` y el juez decide solo con texto.
4. **Señales visuales reales en VOD/live.** Hoy `visual` es `{}`
   en los dos caminos (nadie mide movimiento/HUD/códigos en el
   fotograma). Candidatos: detector de movimiento imposible
   (flujo óptico), OCR de códigos en pantalla, detección de
   HUD. Hasta entonces, los casos con señales visuales fuertes
   (coche volador, búnker) dependen del juez.
5. **Textos de chat en live/VOD.** Hoy `chat` es `[]` en los dos
   caminos (solo el múltiplo, que ya está en viralidad). El
   `live_cutter` tiene los mensajes del detector cerca del pico
   (`_chat_json_path`); pasar los 10-20 mensajes del pico como
   `chat` alimentaría la capa de chat del clasificador.
6. **Render "sabías que" (narración + sin webcam).** El
   clasificador dice qué es cada candidato; la producción del
   vídeo (voz Nandez/Adrian vía Fish Audio, plantilla
   `rubius_sin_webcam`, subtítulos Rubius) es otro paso. Los
   ejemplos v3f/v4-es/v4-en-adrian/v5/v6 en
   `~/workspace/ejemplo-livogg/` son la referencia de formato.
7. **Verificación en vivo del juez real.** Los tests usan un
   juez falso con respuestas fijas. Con la clave rotada, probar
   con los 10 ejemplos reales que el juez Gemini devuelve el
   mismo tipo/formato (el prompt que se le pasa está en
   `_prompt_juez`; las respuestas quedan en
   `res["respuestas"]`).
8. **Activar `crear_borrador_sabias_que`.** Decisión del usuario
   (hoy OFF por defecto). Con el flag ON, los VOD clasificados
   `sabias_que` crean borradores en el panel al encolarse el
   clip. Verificar que el borrador aparece en la pestaña
   "Sabías que" del panel antes de activarlo en producción.
