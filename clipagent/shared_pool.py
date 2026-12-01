"""Cola COMPARTIDA seba/kaez (regla del usuario 2026-11-30 13:57).

UNA sola cola de momentos para las dos cuentas. Cada momento se
usa UNA sola vez: cuando se sube a una cuenta, se borra de la
cola y la otra cuenta nunca lo ve. Clips y "sabías que" son colas
separadas, y dentro de cada una el idioma también separa (ES y EN
del mismo momento son vídeos distintos, como en el dedup).

Por qué la cola vive en el cerebro y no en el Worker: cada Worker
está atado a su propia D1 y no ve la del otro tenant (cuentas de
Cloudflare distintas). El único punto que ve las dos colas es el
cerebro, que tiene credenciales de los dos tenants. Por eso la
cola compartida es una REGLA DE ASIGNACIÓN que las dos corridas
del cerebro calculan igual, no una tabla nueva en una D1:

1. SORTEO ALEATORIO PONDERADO POR PUNTAJE (reconciliación
   2026-11-30: el usuario pidió aleatorio EMPEZANDO POR LOS DE
   MÁS PUNTAJE, no plano 50/50 ni orden fijo por puntaje). La
   cola se consume en un orden sorteado con probabilidad
   proporcional al puntaje (`weighted_order`): un momento con el
   doble de puntaje tiene el doble de probabilidad de salir antes
   que otro, pero ningún orden está fijado — con puntajes iguales
   el orden es uniforme y un momento flojo puede salir primero
   alguna vez. El sorteo del DUEÑO (`draw_owner`) sigue aparte:
   50/50 entre los tenants con cupo, sin mirar el puntaje. Dos
   sorteos distintos: el ORDEN mira el puntaje, el DUEÑO no.
2. CUPO: el sorteo es SOLO entre los tenants con cupo de verdad
   hoy (GET /api/counters del panel: remaining_to_cap_efectivo
   > 0 en algún canal de esa cola; calentamiento, día libre y
   credencial sin verificar ya vienen descontados ahí). Sin cupo,
   el tenant no entra en el sorteo y el momento lo toma el otro
   si él sí tiene: no se pierde, cambia de dueño.
3. REGISTRO: la cola compartida SE LEE de los paneles (la unión
   de las dos colas, vía el dedup entre tenants que ya existe) y
   SE ESCRIBE en el estado local del cerebro
   (clipagent/shared_pool_state.json, best-effort): un momento
   asignado que ya está en la cola del otro tenant es del otro;
   un momento publicado se BORRA del registro.
4. FALLO POR TOKEN: si el momento falla por falta de credencial
   ("sin token", descifrado), NO se borra ni cambia de dueño: se
   queda asignado al mismo tenant para reintento (hasta 3 fallos).
   Al tercer fallo pasa al otro tenant, que quizá sí tiene la
   credencial. Un fallo de token no es un momento malo, es una
   cuenta sin configurar.

Cambios GENERALES para los dos tenants: el mismo código, los
mismos topes (piso 3, tope 5 por plataforma), la misma lógica.
Lo único distinto por tenant son sus datos (cuentas,
credenciales, topes guardados). Nada en este módulo distingue
seba de kaez salvo el nombre del tenant.
"""

import hashlib
import json
import os
import random
from datetime import date

from .cross_tenant import moment_key, norm_language, norm_source_url

TENANTS = ("sebastian", "kaez")
MAX_TOKEN_FAILURES = 3
DEFAULT_STATE_PATH = os.path.join(
    os.path.dirname(__file__), "shared_pool_state.json"
)


def _day_str(day=None):
    """Fecha ISO del sorteo (hoy por defecto)."""
    if day is None:
        return date.today().isoformat()
    if isinstance(day, date):
        return day.isoformat()
    return str(day)


def draw_owner(key, eligible, day=None, rng=None):
    """Sorteo de a qué tenant va un momento.

    Cara o cruz por momento: si `rng` viene dado se usa tal cual
    (tests: RNG con semilla, reproducible); si no, la semilla es
    el hash de la clave del momento + la fecha, así que LAS DOS
    corridas del cerebro sortean LO MISMO para el mismo momento
    sin compartir estado — el sorteo es aleatorio por momento
    (cada momento es un cara o cruz independiente) y a la vez
    las dos cuentas no pueden salir las dos ganadoras del mismo
    sorteo. `eligible` son solo los tenants con cupo ese día.
    """
    pool = [t for t in TENANTS if t in (eligible or [])]
    if not pool:
        return None
    if len(pool) == 1:
        return pool[0]
    if rng is None:
        raw = f"{_day_str(day)}|{key!r}".encode("utf-8")
        seed = int.from_bytes(hashlib.sha256(raw).digest()[:8], "big")
        rng = random.Random(seed)
    return rng.choice(pool)


def _weight(score):
    """Peso de un puntaje para el sorteo ponderado: el puntaje tal
    cual, con piso 1 para que un momento sin puntaje (0, None o
    negativo) siga pudiendo salir, aunque casi nunca primero."""
    try:
        value = float(score)
    except (TypeError, ValueError):
        return 1.0
    if value != value or value in (float("inf"), float("-inf")):
        return 1.0
    return max(value, 1.0)


def weighted_order(candidates, score_fn=None, rng=None, seed=None,
                   seed_key=None, day=None):
    """Orden aleatorio PONDERADO por puntaje de una lista de
    momentos (reconciliación 2026-11-30: "aleatorio empezando por
    los de más puntaje").

    Muestreo sin reemplazo con probabilidad proporcional al
    puntaje (A-ES: clave = U^(1/peso), orden descendente): con
    puntajes 90 y 10, el de 90 sale antes el ~90% de las veces;
    con puntajes iguales el orden es uniforme; con puntaje 0 el
    momento sigue pudiendo salir (peso piso 1). No es un orden
    fijo por puntaje (eso favorecería siempre a los mismos) ni un
    sorteo plano (eso ignoraría el puntaje). Devuelve una lista
    NUEVA con los mismos candidatos, cada uno una sola vez; la
    entrada no se muta.

    `score_fn(candidato)` devuelve el puntaje (número); sin ella
    cada candidato pesa 1 (uniforme). `rng` con semilla reproduce
    el orden (tests); `seed` fija la semilla; `seed_key` la deriva
    del día + la clave (como `draw_owner`: las dos corridas del
    cerebro ordenan IGUAL el mismo lote sin compartir estado).
    Sin `rng`, `seed` ni `seed_key`, entropía del sistema.
    """
    items = list(candidates)
    if len(items) <= 1:
        return items
    if rng is None:
        if seed is None and seed_key is not None:
            raw = f"{_day_str(day)}|{seed_key}".encode("utf-8")
            seed = int.from_bytes(hashlib.sha256(raw).digest()[:8], "big")
        rng = random.Random(seed)
    keyed = []
    for item in items:
        score = score_fn(item) if score_fn is not None else 1
        keyed.append((rng.random() ** (1.0 / _weight(score)), item))
    keyed.sort(key=lambda pair: pair[0], reverse=True)
    return [item for _, item in keyed]


def sabias_que_key(fuente_url, idioma):
    """Clave de identidad de un "sabías que": su fuente + idioma."""
    return f"sq:{norm_source_url(fuente_url)}|{norm_language(idioma)}"


def key_str(key):
    """Clave serializable para el registro (tupla o texto)."""
    if isinstance(key, str):
        return key
    return "|".join(str(part) for part in key)


class TenantCapacity:
    """Cupo real de un tenant HOY para una cola, leído del panel.

    Se construye desde GET /api/counters (PanelBridge.
    get_counters): `totals[cola].remaining_to_cap_efectivo` ya
    descuenta calentamiento, día libre y credencial sin verificar
    (cap_efectivo 0 en esos canales). Sin contadores (panel sin
    respuesta) la capacidad es DESCONOCIDA y nunca bloquea: el
    reparto sigue solo por turno (fail-open, como el dedup).
    """

    def __init__(self, counters=None):
        self.known = counters is not None
        self._remaining = {}
        self._blocked = {}
        if not counters:
            return
        totals = counters.get("totals") or {}
        for kind in ("clips", "sabias_que"):
            row = totals.get(kind) or {}
            self._remaining[kind] = int(
                row.get("remaining_to_cap_efectivo")
                if row.get("remaining_to_cap_efectivo") is not None
                else row.get("remaining_to_cap", 0)
            )
        for ch in counters.get("channels") or []:
            for kind in ("clips", "sabias_que"):
                row = (ch.get("queues") or {}).get(kind) or {}
                rem = int(row.get("remaining_to_cap_efectivo", 0))
                self._remaining[kind] = max(self._remaining.get(kind, 0), rem)
                if ch.get("bloqueo"):
                    self._blocked.setdefault(kind, []).append(
                        ch.get("bloqueo")
                    )

    def has_capacity(self, kind):
        """¿Puede este tenant tomar un momento de esta cola hoy?"""
        if not self.known:
            return True  # fail-open: sin contador no se frena
        return self._remaining.get(kind, 0) > 0

    def remaining(self, kind):
        return self._remaining.get(kind, 0)

    def bloqueos(self, kind):
        return list(self._blocked.get(kind, []))


def decide_moment(
    key,
    kind,
    my_tenant,
    my_capacity,
    other_capacity=None,
    in_other_queue=False,
    in_my_queue=False,
    day=None,
    rng=None,
):
    """¿Qué hace ESTA corrida con este momento?

    El dueño se SORTEA entre los tenants que tienen cupo hoy
    (draw_owner): si los dos tienen cupo es cara o cruz; si solo
    uno tiene cupo, lo toma él; si ninguno, nadie lo toma.
    Devuelve (decisión, motivo). Decisiones:
      "mio"        — el sorteo me tocó a mí y tengo cupo: lo tomo.
                     Si soy el único con cupo, el sorteo es entre
                     uno y también lo tomo yo (el momento no se
                     pierde porque el otro no tenga cupo).
      "del_otro"   — el sorteo le tocó al otro (o ya está en su
                     cola): no lo toco.
      "sin_cupo"   — ninguno de los dos tiene cupo hoy: nadie lo
                     toma, queda en la cola compartida para mañana.
      "ya_en_cola" — ya está en mi cola: no se duplica.
    """
    if in_my_queue:
        return "ya_en_cola", "el momento ya está en mi cola"
    if in_other_queue:
        return "del_otro", "el momento ya está en la cola del otro tenant"
    my_cap = my_capacity.has_capacity(kind)
    other_cap = (
        other_capacity.has_capacity(kind)
        if other_capacity is not None
        else True
    )
    eligible = [
        t
        for t, cap in (
            (my_tenant, my_cap),
            (next(t for t in TENANTS if t != my_tenant), other_cap),
        )
        if cap
    ]
    if not eligible:
        return "sin_cupo", "ningún tenant tiene cupo hoy para esta cola"
    owner = draw_owner(key, eligible, day=day, rng=rng)
    if owner == my_tenant:
        if len(eligible) == 1:
            return "mio", "sorteo entre uno: soy el único con cupo"
        return "mio", "el sorteo me tocó a mí"
    if len(eligible) == 1:
        return "del_otro", "el sorteo le tocó al otro, único con cupo"
    return "del_otro", "el sorteo le tocó al otro tenant"


class SharedPool:
    """Registro local de la cola compartida (best-effort).

    El registro es SOLO un espejo: la verdad es la unión de las
    dos colas de los paneles. Aquí vive lo que los paneles no
    guardan: a quién se asignó cada momento y cuántos fallos por
    token lleva. Si el archivo se pierde, el reparto se reconstruye
    con owner_for_key() + la lectura de las dos colas.
    """

    def __init__(self, state_path=None):
        self.state_path = state_path or DEFAULT_STATE_PATH
        self._moments = {}
        self._load()

    def _load(self):
        try:
            with open(self.state_path, "r", encoding="utf-8") as f:
                data = json.load(f)
            self._moments = data.get("moments") or {}
        except (OSError, ValueError, AttributeError):
            self._moments = {}

    def save(self):
        try:
            tmp = self.state_path + ".tmp"
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump(
                    {"moments": self._moments},
                    f,
                    ensure_ascii=False,
                    indent=1,
                    sort_keys=True,
                )
            os.replace(tmp, self.state_path)
        except OSError:
            pass  # best-effort: el reparto no depende del archivo

    def claim(self, key, kind, tenant, day=None):
        """Asigna el momento a un tenant (si está libre)."""
        k = key_str(key)
        row = self._moments.get(k)
        if row and row.get("tenant") != tenant:
            return False, (
                f"el momento ya está asignado a {row.get('tenant')}"
            )
        self._moments[k] = {
            "kind": kind,
            "tenant": tenant,
            "status": "asignado",
            "token_failures": 0,
            "day": _day_str(day),
        }
        self.save()
        return True, ""

    def assigned_tenant(self, key):
        row = self._moments.get(key_str(key))
        return row.get("tenant") if row else None

    def mark_published(self, key):
        """El momento se subió: se BORRA de la cola compartida.

        La otra cuenta nunca lo ve porque ya no está en la cola;
        el vídeo publicado queda solo en el panel del tenant que
        lo subió."""
        k = key_str(key)
        if k in self._moments:
            del self._moments[k]
            self.save()
            return True
        return False

    def mark_token_failed(self, key):
        """Fallo por falta de credencial: NO se borra ni cambia
        de dueño. Se queda con el mismo tenant para reintento.

        Al tercer fallo (MAX_TOKEN_FAILURES) pasa al otro tenant:
        quizá él sí tiene la credencial. Devuelve
        (sigue_con_el_mismo, motivo)."""
        k = key_str(key)
        row = self._moments.get(k)
        if not row:
            return True, "momento sin registro: se queda con su dueño"
        row["token_failures"] = int(row.get("token_failures") or 0) + 1
        row["status"] = "fallo_token"
        if row["token_failures"] >= MAX_TOKEN_FAILURES:
            other = next(t for t in TENANTS if t != row.get("tenant"))
            row["tenant"] = other
            row["token_failures"] = 0
            row["status"] = "asignado"
            self.save()
            return False, (f"3 fallos por token: el momento pasa a {other}")
        self.save()
        return True, (
            f"fallo por token {row['token_failures']}/"
            f"{MAX_TOKEN_FAILURES}: se queda con "
            f"{row.get('tenant')} para reintento"
        )

    def pending(self):
        """Momentos asignados sin publicar (para depuración)."""
        return dict(self._moments)


def moment_key_for_clip(
    streamer,
    source_id=None,
    source_key=None,
    start_sec=0,
    end_sec=0,
    language="es",
    source=None,
):
    """Atajo: la clave de moment_key() para un clip."""
    return moment_key(
        streamer,
        source_id,
        source_key,
        start_sec,
        end_sec,
        language,
        source=source,
    )
