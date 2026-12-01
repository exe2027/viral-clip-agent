# REGLAS DE PUBLICACIÓN — Viral Clip Agent (panel AVC)

> **REGLA GENERAL (orden del usuario, 2026-11-30 13:24, manda sobre el
> resto del diseño de publicación): subir LA MAYOR CANTIDAD DE VIDEOS
> POSIBLE, siempre evitando el baneo.**
> Base: `~/workspace/ejemplo-livogg/CANAL-VIRAL-LLUVIA-IDEAS.md` — los
> canales que más publicaron ganaron más visitas. El volumen manda,
> pero dentro de los límites anti-baneo: nunca se sube un video a
> costa de poner en riesgo una cuenta.

## 1. La regla, en una frase

Cada ciclo, cada cola y cada cuenta apuntan a su TOPE (5 vídeos por
plataforma/cuenta/día), no a su piso (3). El piso es el mínimo que
nunca debe faltar; el tope es el objetivo de todos los días. Con
cola verificada suficiente, el sistema encola hasta 5 por
plataforma; con cola vacía no inventa nada; con 5 ya publicados, no
encola más en esa plataforma.

## 2. Límites anti-baneo (ninguno se relaja por volumen)

| Límite | Valor | Dónde vive |
|---|---|---|
| Cuota por plataforma/cuenta | **3–5 vídeos/día en 24 h** (orden 13:18; reemplaza el rolling 3 y el tope combinado 6/día YT+TT) | `worker/src/db.ts` — `DEFAULT_PANEL_SETTINGS`: `*_plan: 5`, `*_max: 5`, `rolling_24h_max[_youtube]: 5`, `sabias_que_rolling_24h_max[_youtube]: 5`, `new_account_daily: 3`, `new_account_daily_youtube: 5` |
| Tope rolling 24 h | 5 por plataforma+idioma, ventana móvil (no día calendario) | `worker/src/gate.ts` (`publishGate`, regla 2) + proyección B3 en `worker/src/jobs.ts` (`projectRollingCandidate`, empuja a V+24 h, no-derrame) |
| Espaciamiento | **90–180 min aleatorios** entre dos subidas de la misma cuenta+plataforma+idioma; piso duro 90 min también a mano | `worker/src/db.ts` (`MIN/MAX_PUBLISH_SPACING_MINUTES` 90/180, `randomPublishDelayMs`); `worker/src/gate.ts` (`rateLimitGate`, motivo "menos de 90 min"); programador en `worker/src/jobs.ts` (`tryEnqueueClipPublish` / `tryEnqueueSabiasQuePublish`, candidato = última + azar 90–180) |
| Mismo clip en varias plataformas | Mínimo 15 min entre una y otra | `worker/src/gate.ts` (`rateLimitGate`, `cross_platform_spacing_minutes: 15`) |
| Pausa por spam/límite | **48 h**; frena SIEMPRE, también a mano | `worker/src/jobs.ts` (detección regla 8 + pausa regla 6, `accountPausedUntilMs`); `worker/src/gate.ts` (`publishGate`) |
| Día libre | 1 por semana, rotativo por cuenta; solo frena la automática | `worker/src/gate.ts` (`publishGate`, `isRestDay`); `worker/src/db.ts` (`isRestDayEffective`) |
| Madurez / calentamiento | Semana 1/2: tope de etapa (3/día, YT 5); semana 3: plan; establecida: plan y máx (5) | `worker/src/db.ts` (`computeMaturity`, `maturityOut`, `platformPlan`/`platformMax`); una cuenta nueva NO llega a 5/día hasta ser establecida — es un freno anti-baneo, no un fallo |
| Tope por ciclo (anti-bloqueo de invocación) | Clips: 5 clips/ciclo; "sabías que": 5 ítems/ciclo (subido de 3 el 2026-11-30 13:24 para que un ciclo pueda llenar una plataforma hasta 5) | `worker/src/jobs.ts` (`AUTO_ENQUEUE_MAX_CLIPS_PER_CYCLE`, `AUTO_ENQUEUE_MAX_SABIAS_QUE_PER_CYCLE`) |
| Presupuesto de subrequests | ~50/invocación (plan Free); lo pesado que no cabe queda debido para el ciclo siguiente (5 min) | `worker/src/subrequest-budget.ts` (`HeavyDispatchBudget`) |

## 3. Separación de colas (regla 2026-11-30 11:43, vigente)

Clips y "sabías que" **no compiten**: cada cola tiene su propio
puntaje, su propio orden, sus propios contadores rolling/diarios/
espaciamiento/slots y sus propios umbrales (viralidad 45, SEO 80 en
ambas, con llaves separadas). Un "sabías que" nunca quita cupo a un
clip ni viceversa. El volumen se suma por cola, no se reparte.

## 4. Seba y kaez nunca comparten vídeos (regla 2026-11-30 13:19)

Son usuarios diferentes. Ningún clip ni "sabías que" puede
publicarse en las dos cuentas: el cerebro corta momentos distintos
por tenant y el panel rechaza un momento ya usado por el otro tenant
(mismo streamer + mismo inicio/fin = mismo vídeo). Ver
`clipagent/cross_tenant.py`.

## 5. Contenido: lo que el volumen NUNCA justifica

- **Contenido original**: no repetir el mismo archivo, ni el vídeo
  de otros, ni el mismo momento en dos cuentas (regla 4). La
  repetición la castigan TikTok (inelegible para Para Ti),
  Instagram (fuera de recomendaciones con 10+ copias en 30 días)
  y YouTube (quita monetización de todo el canal).
- **IA declarada**: voz realista de IA (Nandez/Adrian) y cualquier
  material generado se declara como IA donde la plataforma lo exige
  (Meta: "Add AI label"). Nunca presentar IA/fan-made como gameplay
  real; los mitos falsos solo como desmentido.
- **Sin clickbait falso**: el título y la portada prometen solo lo
  que el vídeo muestra y verifica.
- **Sin música con derechos**: Shorts de más de 1 min con Content ID
  pueden bloquearse en todo el mundo; el resto de plataformas igual.
- **Sin subir en bloque**: el escalonado 90–180 min es parte de la
  regla, no un adorno. Subir todo junto es una señal de spam.
- **Footage real que concuerde plano por plano con el guion, o no se
  hace el vídeo** (regla 2026-11-30 05:36). Sin footage exacto:
  B-roll real relacionado y marcado como tal; sin B-roll que
  concuerde, el vídeo no se hace.

## 6. Cómo apunta el sistema al máximo (verificado 2026-11-30)

- **Clips**: `autoEnqueueTopClips()` (`worker/src/jobs.ts`) encola
  los tops de la Cola hasta el plan diario (5 en cuenta
  establecida) por plataforma+idioma; el pase del piso solo
  complementa hasta 3 lo que el bucle principal no cubrió — el piso
  es un mínimo, nunca el objetivo.
- **"Sabías que"**: `autoEnqueueSabiasQue()` encola solo `listo`
  con verificación plano por plano aprobada (orden 13:02), hasta 5
  ítems por ciclo, y el gate por plataforma frena en rolling 5 /
  plan 5. Setting `sabias_que_auto_publish` (default true) con
  interruptor en Ajustes.
- **Plan diario**: `buildDailyPlan()` (`worker/src/daily-plan.ts`)
  muestra la capacidad por cuenta (plan 5, menos lo publicado hoy,
  con techo rolling 5) y alerta del déficit cuando una cuenta queda
  por debajo del piso 3.
- **Tests** (`worker/test/sabias-que.test.ts`, describe
  "auto-publicación de sabías que"): con 5 listos verificados, un
  ciclo llena cada plataforma hasta 5 (20 jobs); con cola vacía no
  se inventa nada; con 5 ya publicados en TikTok, no se encola más
  en TikTok (las otras 3 plataformas sí). Suite del módulo 52/52.

## 7. Qué vigilar (si esto falla, el volumen cae sin avisar)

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
- Una cuenta en calentamiento (semana 1/2) está en 3/día por diseño:
  no es un fallo, es el freno. Se llega a 5 al ser "establecida"
  (≥14 días y ≥20 publicaciones, sin strikes).
- Si el ciclo choca con "Too many subrequests", el tope por ciclo de
  "sabías que" puede bajarse de 5 a 3 sin perder volumen diario (el
  ciclo siguiente, 5 min después, encola el resto); solo retrasa el
  llenado. Ver comentario en `AUTO_ENQUEUE_MAX_SABIAS_QUE_PER_CYCLE`.
- El volumen se juzga por plataforma a los 10 días, no a las 24 h
  (ver `CANAL-VIRAL-LLUVIA-IDEAS.md` §5).

## 8. Historial de la regla

- 2026-11-18: piso 3/día por plataforma (orden del usuario).
- 2026-11-26: espaciamiento aleatorio 90–180 min, sin franjas.
- 2026-11-30 11:43: colas separadas clips / "sabías que".
- 2026-11-30 13:02: "sabías que" listos y verificados se publican
  solos (auto-publicación aprobada).
- 2026-11-30 13:18: cuotas 3–5 por plataforma/cuenta/día por tenant
  (reemplaza rolling 3 y tope combinado 6/día YT+TT).
- 2026-11-30 13:19: seba y kaez nunca comparten vídeos.
- **2026-11-30 13:24: REGLA GENERAL — máximo volumen sin baneo
  (este documento).**

## 9. Diagnóstico 2026-11-30: por qué kaez llevó 0 el 30-nov (y seba sí publicó el 29-nov)

Causa raíz (tres frenos a la vez, ninguno es un cambio de código de ese día):

1. **Tope 1/día fantasma en TikTok (el que lo paró todo).** La fila
   de settings VIVA de kaez guarda `new_account_daily: 1` (default
   viejo, anterior a la subida a 3). La cuenta TikTok ES está en
   calentamiento (semana 1: primera publicación 27-nov, pocas
   publicaciones), así que su tope es `min(1, plan, max) = 1/día`
   (`computeMaturity`, `db.ts`; `rateLimitGate`, `gate.ts:350`).
   El ciclo de las 12:00 encoló el clip #2 para las 13:30 y la
   proyección diaria B3.6 contó ese job programado (posted 0 +
   programado 1 = 1/1), así que los clips #3, #4, #9 y #12 se
   frenaron con "tope diario alcanzado: 1/1 en tiktok"
   (`projectedDailyBlock`, `jobs.ts:895`). Un solo job programado
   consumió el día entero. En seba no pasó porque su fila tiene
   `new_account_daily: 3` (tope 3 en calentamiento) y sus cuentas
   llevan más publicaciones. **Arreglo en rama:** piso 3 en
   `effectiveSettings` (`db.ts`, `new_account_daily: clampInt(…, 3, 3, 10)`),
   que cura la fila vieja sin tocar la D1; y `projectedDailyBlock`
   ya no cuenta los programados que YA rebotaron por rolling
   (mismo criterio B3.5 de `projectedRolling`). Tests nuevos en
   `settings-maturity.test.ts`, `auto-enqueue.test.ts` (B3.6) y
   `counters.test.ts`. El cambio de código NO mueve a los tenants
   vivos hasta desplegar; la vía panel sigue siendo Ajustes
   (`new_account_daily` 1→3, ver §7).
2. **Token de TikTok indescifrable en la copia Vikingos
   (split-brain, sin resolver).** El job #2, al ejecutarse, y el
   borrador del clip #3 caen en "sin token de TikTok en Cuentas"
   (`publish/tiktok.ts:54`: `resolveCreds` no devuelve credencial
   porque el descifrado de `credential_enc`/`extra_enc` falla con
   la `CREDENTIAL_ENCRYPTION_KEY` de la copia Vikingos; el 29-nov
   la validación ya decía "descifrado falló en 4 cuentas"). Las
   credenciales se cifraron con la clave del Worker viejo
   (clipsultravirales768, donde kaez publicó 2 TikTok el 27-nov
   antes del cambio de apuntamiento de las 19:55). **Solo el
   usuario:** volver a pegar y verificar la credencial TikTok
   (Zernio) en Cuentas con la sesión del panel actual, para que se
   cifre con la clave de ESTE Worker. Volver al Worker viejo está
   prohibido por orden del usuario (30-nov 04:13).
3. **YouTube ES en día libre hoy + FB/IG sin credencial + EN sin
   cuentas.** El día libre es hash determinista por cuenta+semana
   ISO (`restWeekday`, `db.ts`): esta semana le tocó el domingo
   30-nov a la cuenta YT ES — por diseño, rota cada semana. FB/IG
   "sin credencial verificada" es el mismo descifrado del punto 2.
   EN no tiene cuentas creadas (solo el usuario, por OAuth).

   **Corrección del malentendido:** "ayer estaba funcionando" es
   verdad para **seba** (4 publicados el 29-nov: YT 3 + IG 1);
   **kaez llevó 0 también el 29-nov**, por los mismos frenos 1 y 2.
   El contador nuevo (`GET /api/counters`, `counters.ts`) muestra
   ahora por canal `cap_efectivo` y `bloqueo` con el literal del
   gate, para que el inicio del panel diga el porqué y no solo 0.
   El conteo de seba de hoy 30-nov sigue SIN verificar (la sesión
   del navegador entró como kaez).
