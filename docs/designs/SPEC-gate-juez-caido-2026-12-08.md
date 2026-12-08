# SPEC — Gate v2: el juez caído no debe bloquear el clip para siempre

Fecha: 2026-12-08. Estado: v2 tras revisión fresca (veredicto: APTA CON CAMBIOS,
14 hallazgos resueltos abajo). Pendiente de aprobación del usuario.
Ámbito: solo el control de calidad (gate v2). Fuera de ámbito: error de firma IG
(fix v2 pendiente), vídeo caído del job 332 y su repub 340 (interacción con el
gate de duplicados), re-make de clips.

## 1. Problema (verificado en código y en D1)

Cuando el juez Gemini no responde (503 / timeout / cuota), ningún clip nuevo puede publicar.
Evidencia:

- Clip 291 (EN, score 74, 8-dic 10:07): evento `publicado` con `failed=1`:
  «sin veredicto válido (juez no disponible: calidad: hook (momento no comprensible),
  título (título no legible), contenido gameplay verificado (sin verificación visual
  de contenido (gate v2): retenido hasta revalidar), título/descripción fieles
  (título/descripción no verificados contra el vídeo (gate v2): retenido hasta
  revalidar o regenerar) — la medida determinista tampoco pasó)».
  Su veredicto guardado: `pendiente_revision`, `pasa: false`,
  `fallos: [hook, titulo, contenido, caption]`,
  `fallos_duros: [contenido, caption]`, `hard_pasa: false`, `gate_version: 2`,
  clasificación en null — pero `formato_9_16`, `webcam` y `miniatura` pasan.
  El `hard_pasa: false` NO es un defecto determinista real: lo fuerza el propio
  `final_review` cuando el juez está pendiente (ver §2). 291 es un caso puro
  de juez caído.
- 8 clips nuevos en 24 h (284–291; 7 EN + 1 ES, scores 56–74,
  `publish_blocked=0`): ninguno tiene jobs. (El 292, ES 72, llegó 8-dic 10:47,
  después de la revisión de las 10:10; no entra en ese conteo.)
- 64 jobs en draft `retryable=0` con error de gate: son de la cola vieja
  (211/219/248/264 y otros), no de los 8 nuevos (8 clips × 4 plataformas
  = 32 como máximo).
- El pipeline se para entero: 7-dic cerró en 18 solo porque el lote ¿Sabías que...?
  (exento del gate) publicó; los clips normales no salen.

## 2. Causa raíz (dos candados, ambos exigen lo que solo da el juez)

El gate duro v2 (2026-12-03) exige clasificación visual del juez para publicar:
`gate_version >= 2`, `contenido_principal == "gameplay"`, `gameplay_verificado == true`,
`caption_verificado == true`
(`panel-backend/worker/src/quality-gate.ts`: `hardGateReason`, `HARD_GATE_VERSION = 2`).

El fail-open P0 (2026-11-27) — publicar marcado como «no medido» cuando solo falta
el juez y las capas deterministas pasaron — quedó muerto en la práctica:

- Cerebro (`clipagent/quality_gate.py`, `build_quality_gate`): `fail_open_ok` exige
  además `criterios["contenido"]["pasa"] and criterios["caption"]["pasa"]`, y esos
  dos criterios dependen del juez. Juez caído → `fail_open_ok` False → veredicto
  `pendiente_revision` con `pasa: False` (bloqueo final, no «pendiente»).
- Worker (`quality-gate.ts`, `qualityGateForClip`): la rama
  `pendiente_revision + hard_pasa true` exige además `!hardGateReason(v, clip)`,
  y `hardGateReason` devuelve motivo siempre que no hay clasificación v2.
  Aunque el cerebro marcara fail-open, el Worker lo retendría igual.

Y el tercer candado, en el propio `final_review`
(`clipagent/final_review.py`): cuando el juez devuelve `pendiente_revision`,
se inyecta `hard_gate_fallos = ["contenido_gameplay", "caption_fiel"]` y se
fuerza `hard_pasa = False` (líneas ~2821–2830). Es decir: el juez caído se
convierte en «defecto determinista» por construcción. La señal de juez caído
SÍ existe en el dict (`_pending()` devuelve `juez_disponible: False`,
`decision: "pendiente_revision"`, `hard_gate_fallos` con los dos criterios),
pero `build_quality_gate` no la distingue de un veredicto real.

El revalidador (`clipagent/revalidate_pending.py`) sí vuelve a llamar al
validador (y al juez), pero su orden real es `_candidate_key` =
(listo, `aprobado`/`observado` primero, LIVE, `manual_rank`, score desc,
`created_at` asc) — NO «los pendientes más antiguos primero» — y los
`rechazado` v2 están EXCLUIDOS de `_needs_work`, no van primero. Los clips
con el juez caído no tienen carril propio y 211/219 nunca entraron en los
lotes (0 aprobados de 30 revalidados el 4-dic y 0 de 7 el 6-dic).

## 3. Fix propuesto

Principio: **un fallo transitorio del juez no es un veredicto de calidad**.
Nunca se publica contenido sin verificar (correctitud antes que volumen); el clip
queda en «juez pendiente» y se re-juzga solo cuando Gemini vuelve.

### 3.1 Cerebro — interfaz con `final_review` y rama nueva en `build_quality_gate`

**Interfaz.** `final_review` devuelve en el dict, cuando el juez no corre:

- `juez_disponible: False` (ya existe en `_pending()`),
- `juez_error`: cadena con la causa concreta — `"Gemini 503"`, `"Gemini 429"`,
  `"timeout 30s"`, `"sin key"` u otro error de red. Es TRANSITORIO solo si es
  503, 429, timeout o error de red. `"sin key"` (sin configurar) NO es
  transitorio: es un problema de configuración y mantiene el bloqueo actual.
- `decision: "pendiente_revision"` (ya lo hace).

**Cambio en `final_review.py`.** Cuando el juez está pendiente por error
transitorio: NO inyectar `hard_gate_fallos` y NO forzar `hard_pasa = False`.
`hard_pasa` refleja solo las capas deterministas medidas (cara/layout/plantilla).

**Rama nueva en `build_quality_gate` (`clipagent/quality_gate.py`).**
Va ANTES de la rama `fallos_duros → rechazado`. Precedencia, en orden:

1. `decision_fr == "rechazado"` (veredicto real del juez) → `rechazado`, como hoy.
2. Fallo duro DETERMINISTA medido (`hard_pasa is False` por capas medidas,
   o `miniatura`/`audio` fallan) → `rechazado`, como hoy. El juez caído no
   rescata un defecto real.
3. Juez transitoriamente caído (`juez_disponible is False` + `juez_error`
   transitorio) y sin fallo duro determinista → veredicto nuevo:
   `decision: "pendiente_revision"`, `pasa: null`,
   `juez_disponible: False`, `juez_pendiente: true`,
   `juez_pendiente_desde`: ms epoch de la primera vez que se marca (se
   conserva si ya existía en el veredicto anterior),
   `motivo: "juez no disponible (transitorio): <juez_error> — pendiente de re-juzgar"`,
   `gate_version: 2`, clasificación en null (no inventada).
   `criterios["contenido"]` / `["caption"]` quedan con `pasa: False` y motivo
   «sin juez (pendiente de re-juzgar)», pero se EXCLUYEN de `fallos` y
   `fallos_duros` en este veredicto (las listas se calculan antes de las
   ramas; la rama nueva las filtra).
4. Resto, como hoy. El fail-open P0 (`fail_open_ok`) no se toca: sin
   clasificación no se publica nada por esta vía.

### 3.2 Revalidador — carril prioritario para «juez pendiente»

En `clipagent/revalidate_pending.py`:

- **Bootstrap sin backfill:** para ordenar, un clip cuenta como
  «juez pendiente» si tiene `juez_pendiente: true` O si su veredicto es
  `pendiente_revision` sin verificación v2 (sin `gate_version >= 2` con
  contenido/caption verificados). Así 211/219 entran en el carril sin
  necesitar que nadie les escriba el marcador antes. Al re-juzgarse
  adquieren el marcador real.
- **Orden:** en `_candidate_key`, la clave de decisión pasa a ser
  0 = juez pendiente, 1 = `aprobado`/`observado`, 2 = resto
  (dentro de cada grupo, el orden actual no cambia).
- **Cooldown:** el carril respeta el cooldown de 24 h de `_recently_attempted`
  (evento `revalidado` en 24 h salta el clip): los juez-pendiente entran
  primero ENTRE LOS CANDIDATOS ELEGIBLES, no en cada corrida a la fuerza.
  No existe «límite de revalidación por clip» (solo 15 por corrida + cooldown);
  la spec no inventa ninguno.
- Cada intento re-juzga de verdad (validador completo); si el juez sigue
  caído, el clip sigue `juez_pendiente` con el intento registrado.
- **Docstring:** corregir el punto 4 del docstring de `revalidate_pending.py`
  («Si sigue pendiente no se escribe nada»): `_revalidate_one` escribe
  SIEMPRE el veredicto v2, también pendiente/rechazado. §3.2 depende de que
  se escriba.

### 3.3 Worker — «juez pendiente» es retenido reintentable, nunca draft sin salida

Cambios en `panel-backend/worker/src/`:

- **`db.ts`, `parseQualityGateInput`:** añadir `juez_pendiente` y
  `juez_disponible` (booleano o null, mismo patrón que los campos v2).
  Sin esto el campo nuevo se pierde: la función construye un objeto limpio
  solo con los campos conocidos. `pasa: null` ya está permitido.
  `mergeViralJson` reemplaza `quality_gate` entero, así que los campos
  sobreviven al merge una vez validados.
- **`quality-gate.ts`, `QualityGateVerdict` + `parseQualityGate`:** añadir los
  dos campos a la interfaz y leerlos.
- **`quality-gate.ts`, `qualityGateForClip`:** un veredicto con
  `juez_pendiente: true` (o `pendiente_revision` con `pasa: null` y
  `juez_disponible: False`) devuelve retención BLANDA (`hard: false`) con
  motivo «juez no disponible, pendiente de re-juzgar». Corrección: la rama
  `pendiente_revision` YA es blanda hoy; el cambio real es el parseo de los
  campos nuevos (y el salto del enqueue, abajo). Un `pendiente_revision`
  viejo sin clasificación sigue frenando BLANDO (no duro), como hoy; lo que
  no cambia es que sigue frenando.
- **Salto del enqueue (`jobs.ts`, `applyPublishResult`):** cuando el intento
  de publicación devuelve motivo de juez pendiente, el resultado debe ser
  modo `"retry"` (reprogramado con el backoff transitorio existente, como
  cualquier fallo transitorio), NUNCA modo `"draft"` (que llama a `markDraft`,
  `jobs.ts:1743`, y deja el job en draft `retryable=0`). La evaluación del
  gate que produce el motivo vive en `gate.ts`; el cambio es que el motivo
  de juez pendiente se clasifique como transitorio (vía `classifyGateBlock`
  o equivalente) en vez de caer al caso `"draft"`.
- **Publicación manual:** un clip `juez_pendiente` NO se puede publicar a mano
  desde el panel: la ruta manual comprueba el marcador y lo rechaza con el
  mismo motivo. (`hard: false` por sí solo lo permitiría; por eso el
  chequeo es explícito.)
- Los rechazos reales (`rechazado`) y el gate duro v2 sin juez pendiente
  siguen frenando, sin cambios. Los umbrales no se tocan.

### 3.4 (OPCIONAL, por defecto NO) Fail-open acotado si el juez lleva caído > 6 h

Solo si el usuario lo aprueba explícitamente, y como sección separada.
Requiere ADEMÁS el lado Worker (la rama P0 de `qualityGateForClip` y
`qualityGateUnmeasured` exigen `!hardGateReason`, así que aunque el cerebro
lo marcara, el Worker lo retendría igual que el P0 actual).
Reloj: el campo `juez_pendiente_desde` del veredicto (por clip); el
fail-open solo aplica si el clip lleva pendiente > 6 h, con `hard_pasa true`
+ miniatura y audio medidos y pasados, marcado como no medido (`unmeasured`).
Riesgo honesto: publicaría contenido sin clasificación visual (podría colarse
un segmento de navegador/menú/just-chatting). Por defecto este fix NO lo incluye.

## 4. Tests

- Python: juez 503 simulado → veredicto `pendiente_revision`, `pasa is None`,
  `juez_pendiente True`, sin `fallos_duros` de contenido/caption; juez con
  veredicto real de rechazo → sigue `rechazado`, `pasa False`.
- Python: juez caído + fallo duro determinista (p. ej. sin cara) → `rechazado`
  (la precedencia del §3.1).
- Python: `final_review` con juez pendiente transitorio → `hard_pasa` NO
  forzado a False; con `"sin key"` → bloqueo actual.
- Worker (vitest): round-trip de `juez_pendiente`/`juez_disponible` en
  `parseQualityGate` y en `parseQualityGateInput` (db.ts); veredicto
  `juez_pendiente` → retención blanda, no dura; veredicto `rechazado`
  sin clasificación → sigue duro; veredicto aprobado v2 completo → pasa.
- Worker: `publish_mode_for_quality` → `"draft"` con `juez_pendiente`
  (verificar el modo que devuelve); `applyPublishResult` con motivo de juez
  pendiente → modo `"retry"`, nunca `"draft"`.
- Revalidador: `_needs_work`/`_candidate_key` incluyen y ordenan primero
  `juez_pendiente` (y `pendiente_revision` sin v2); interacción con el
  cooldown de 24 h; un `pendiente_revision` viejo sin el marcador sigue igual.
- Regresión con el caso real: clip 291 con juez simulado caído → pendiente,
  no bloqueado; con juez simulado disponible y mismo vídeo → veredicto real.

## 5. Despliegue y verificación en vivo

- Commit + push a main (regla merge), CI en verde, deploy de ambos Workers
  (seba con `TENANT=sebastian` en config; kaez con `wrangler.kaez.toml` sin
  triggers) y `/api/health` OK tras cada deploy.
- El cambio Python entra en vigor con el push a main (próxima corrida del
  cerebro/revalidador), sin paso wrangler.
- Orden de despliegue seguro en ambos sentidos (verificado en la revisión):
  Worker viejo + cerebro nuevo → `pendiente_revision`/`pasa: null` → bloqueo
  blando; Worker nuevo + cerebro viejo → sin campos `juez_pendiente` →
  comportamiento viejo.
- Verificación: disparar la revalidación del clip 291 (workflow_dispatch
  `cerebro-revalidate`, o el dispatch del Worker cada 6 h, o piggyback) y
  confirmar que queda `juez_pendiente` (si Gemini sigue caído) o con
  veredicto real (si volvió), y que NO queda en draft `retryable=0`.
  291 entra por el carril prioritario (top 15). Observar la siguiente
  corrida: los `juez_pendiente` entran primeros entre los elegibles.
- No se tocan jobs existentes ni se republica nada a mano.

## 6. Fuera de ámbito (anotado, no en este fix)

- Error de firma IG en ¿Sabías que...? (jobs 288/292, 318): lo arregla la v2.
- Job 332 (YT EN sq67, oEmbed 404) y repub 340 bloqueada por el gate de
  duplicados («ya se publicó hoy en YouTube»): necesita su propio fix.
- Re-make de clips 211/219/248/264 (retenidos por gate v2, decisión aparte).
