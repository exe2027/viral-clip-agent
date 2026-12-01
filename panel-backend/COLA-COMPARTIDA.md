# Cola compartida seba / kaez

Orden del usuario 2026-11-30 13:57, con la corrección 14:00 (reparto
ALEATORIO, no por orden fijo). Rama
`fix/clasificador-sabias-que-2026-11-30`, sin commit, sin push, sin
deploy, sin tocar ninguna D1 en vivo.

## La regla en una línea

UNA sola cola de momentos para las dos cuentas. Cada momento se usa
UNA sola vez: cuando se sube a una cuenta, se borra de la cola y la
otra cuenta nunca lo ve. El reparto entre cuentas es un SORTEO, con
el único límite de la cuota que le quede a cada una ese día.

## Por qué la cola vive en el cerebro y no en el Worker

Cada Worker está atado a su propia D1 y no ve la del otro tenant
(cuentas de Cloudflare distintas). Ningún Worker puede decidir por
los dos. El único punto que ve las dos colas es el cerebro, que
tiene credenciales de los dos tenants. Por eso la cola compartida
es una REGLA DE ASIGNACIÓN en el cerebro (`clipagent/shared_pool.py`),
no una tabla nueva en una D1. El Worker no cambia: su dedup por
`source_key` dentro del tenant y su 409 siguen vigentes, y su
contador (`GET /api/counters`) es la fuente del cupo.

## El mecanismo del sorteo (corrección 14:00 + reconciliación
ponderada 2026-11-30)

Dos sorteos distintos, no uno:

1. **ORDEN de la cola — aleatorio PONDERADO por puntaje.** La
   cola se consume en un orden sorteado con probabilidad
   proporcional al puntaje (`clipagent/shared_pool.py:
   weighted_order`, A-ES): un momento con el doble de puntaje
   tiene el doble de probabilidad de salir antes que otro. Los de
   más puntaje salen antes con más probabilidad, pero el orden no
   es fijo: con puntajes iguales es uniforme y un momento flojo
   puede salir primero alguna vez. Es lo que pidió el usuario:
   "aleatorio empezando por los de más puntaje", no plano 50/50
   (eso ignoraría el puntaje) ni orden fijo por puntaje (eso
   favorecería siempre a los mismos). En el fallback VOD el lote
   del manifiesto se ordena así por `viral_score.total` antes del
   `top_n`, con semilla VOD + día: las dos corridas ordenan igual
   el mismo manifiesto sin compartir estado. El cortador en vivo
   procesa picos uno a uno según llegan (sin lote que ordenar);
   ahí solo aplica el sorteo de dueño.
2. **DUEÑO del momento — cara o cruz 50/50 entre tenants con
   cupo** (`draw_owner`). Nada de orden fijo: ni uno y uno, ni
   seba primero siempre. El sorteo de dueño NO mira el puntaje
   viral, el streamer ni la fecha del momento: solo la cuota. Un
   momento bueno tiene la misma probabilidad de ir a cada cuenta
   que uno normal.

## El cupo: el único límite

Antes de sortear, cada corrida lee el cupo real de los dos tenants
con `GET /api/counters` (nuevo `PanelBridge.get_counters()`):

- `remaining_to_cap_efectivo > 0` en algún canal de la cola =
  tiene cupo. Ese número ya descuenta calentamiento, día libre y
  credencial sin verificar (cap_efectivo 0 en esos canales).
- Piso 3, tope 5 por plataforma e idioma, por cola (clips y
  "sabías que" por separado). Un tenant sin cupo no entra en el
  sorteo: el momento lo toma el otro si él sí tiene. El momento
  no se pierde por falta de cupo de uno.
- Sin contador (panel sin respuesta): capacidad desconocida y el
  sorteo sigue igual (fail-open, como el dedup). Un contador que
  no se puede leer nunca frena un clip.

## Qué pasa en cada caso

| Situación | Resultado |
|---|---|
| Momento ya en la cola del otro tenant | No se toca: es del otro |
| Momento ya en mi cola | No se duplica |
| Sorteo me toca a mí, tengo cupo | Lo tomo yo |
| Solo yo tengo cupo | Lo tomo yo (sorteo entre uno) |
| Solo el otro tiene cupo | Lo toma él, yo no lo toco |
| Ninguno tiene cupo | Nadie lo toma; queda para mañana |
| Falla por falta de token/credencial | NO se borra ni cambia de dueño: se queda con el mismo tenant para reintento (hasta 3 fallos) |
| 3er fallo por token | Pasa al otro tenant (quizá él sí tiene la credencial) |
| Publicado | Se BORRA de la cola compartida; queda solo en el panel del tenant que lo subió |

## Identidad del momento

La misma que el dedup entre tenants (`clipagent/cross_tenant.py`):
streamer normalizado + origen (`twitch:<vod>` / `yt:<id>` /
`fb:<id>` / `live:<stream>`) + ventana (solape ±5 s) + idioma. ES
y EN del mismo momento son vídeos distintos. Un "sabías que" se
identifica por su fuente normalizada + idioma
(`sabias_que_key()`). La cola compartida subsume el dedup: un
momento en la cola compartida no puede estar en dos tenants, y el
dedup sigue como segunda guarda en el momento de encolar.

## Dónde se aplica

- `clipagent/shared_pool.py`: `draw_owner()` (sorteo del dueño),
  `weighted_order()` (orden ponderado por puntaje de la cola),
  `decide_moment()` (decisión por momento), `TenantCapacity`
  (cupo desde `/api/counters`), `SharedPool` (registro local
  best-effort en `clipagent/shared_pool_state.json`: a quién se
  asignó cada momento y cuántos fallos por token lleva; si el
  archivo se pierde, el reparto se reconstruye con el sorteo +
  la lectura de las dos colas).
- `clipagent/panel_bridge.py`: `get_counters()`.
- `clipagent/live_cutter.py` (paso 3c, antes de cortar) y
  `clipagent/vod_fallback.py` (antes de encolar): aplican la
  decisión. Fail-open en los dos: sin tenant, sin contadores o
  sin bridge del otro tenant, se sigue como antes (el dedup ya
  frenó el duplicado).

## Límites honestos

- El sorteo con semilla de la clave es aleatorio por momento,
  pero reproducible: dos momentos con la misma clave y el mismo
  día sortean igual (son el mismo momento, así que es lo que se
  quiere). Momentos distintos sortean independiente.
- Ventana de carrera: las dos corridas son procesos distintos.
  Si las dos procesan el MISMO momento en el mismo segundo, las
  dos sortean lo mismo (misma semilla) y solo una encola; la
  otra lo ve en la cola del otro tenant por el dedup y no lo
  toca. Si el dedup no puede leer la otra cola en ese instante
  (fail-open), el duplicado solo se detectaría después, por el
  chequeo de solape entre colas.
- El registro local `shared_pool_state.json` vive en el runner de
  GitHub Actions y no persiste entre corridas: es un espejo, no
  la verdad. La verdad es la unión de las dos colas de los
  paneles.

## Para activar (pendiente, sin hacer)

1. Commitear la rama y pasar la suite completa en verde.
2. Merge a main y deploy del Worker + Pages (el Worker no cambia
   por esto, pero el contador que alimenta el sorteo ya está en
   la rama).
3. Nada que migrar en D1: no hay tabla nueva.
4. Verificar en vivo: dos momentos seguidos del mismo directo no
   van a la misma cuenta por sorteo sesgado, y el contador "Hoy"
   muestra el reparto por tenant.
