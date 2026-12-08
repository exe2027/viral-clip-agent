"""Puerta de calidad B4 (2026-11-20, "que no vuelva a pasar").

La auditoría de la Cola encontró 121 clips bloqueados defectuosos
(76% de la Cola, sin cara y formato mal). Esta puerta es el lado
cerebro del arreglo: convierte el veredicto de
``validate_final_clip`` (final_review.py: cara determinista +
plantilla en píxeles + juez Gemini sobre el VÍDEO FINAL
renderizado) en 6 criterios obligatorios ANTES de crear un job:

- formato_9_16: el clip es 1080x1920 sin bandas fuera de receta.
- webcam: cara visible en la zona de cámara de la plantilla.
- hook: el momento se entiende sin contexto (el gancho).
- titulo: el título se lee entero donde dice la receta.
- miniatura: hay texto de miniatura para el panel.
- audio: hay voz verificable (transcripción con palabras).

ÚNICA FUENTE en el cerebro de los 6 criterios, el umbral de
alerta del 30% y la muestra mínima: este módulo. El Worker tiene
su propia copia solo para LEER el veredicto (quality-gate.ts);
el significado de cada criterio vive aquí, donde se calcula.

Criterios DUROS (siempre bloquean): formato_9_16, webcam,
miniatura, audio — se miden en píxeles o por presencia, no
dependen del juez. Criterios SUAVES (solo bloquean cuando el
validador NO está en modo observación): hook, titulo — los
puntúa Gemini y el juez sin calibrar tumbó 3 clips buenos en la
01:08; la orden vigente (2026-11-19) es observación por defecto
hasta calibrar con 10-20 clips reales. Un rechazo del validador
nunca se reescribe aquí: si ``final_review`` dice "rechazado",
la puerta dice "rechazado" (el veredicto manda; los criterios
solo explican el porqué).

Decisiones del veredicto (las mismas que final_review.py):
aprobado / rechazado / observado / pendiente_revision /
desactivada. ``pasa`` es True solo si el clip puede encolarse
como publicable; False si no; None si no hay veredicto
(desactivada). Un clip sin veredicto NUNCA se encola como
publicable: va en borrador (draft) para revisión humana.

Séptimo elemento INFORMATIVO (adopción 5/5, 2026-11-26,
``clipagent.beats``): si el llamador pasa ``transcript`` (el
dict de faster-whisper con timestamps palabra por palabra), la
puerta adjunta ``gate["beats"]`` con el gancho hablado medido
(¿cabe en 3 s? ¿tiene algo concreto? ¿rachas abstractas?).
Nunca cambia ``decision`` / ``pasa`` / ``fallos``: un gancho
hablado largo es señal de calidad, no un título falso.
"""

import json
import os
import sys
from datetime import datetime, timezone

try:
    from zoneinfo import ZoneInfo
except ImportError:  # Python < 3.9: sin zona, día en UTC.
    ZoneInfo = None

from .final_review import MIN_SCORE

# Los 6 criterios obligatorios, en el orden en que se reportan.
QUALITY_CRITERIA = (
    "formato_9_16",
    "webcam",
    "hook",
    "titulo",
    "miniatura",
    "audio",
    # Gates duros 2026-12-03: contenido gameplay real verificado
    # visualmente + título/descripción fieles. Sin ellos (cola
    # vieja) el clip queda retenido en el Worker.
    "contenido",
    "caption",
)

# Versión del gate visual+caption (misma que final_review y el
# Worker): la cola sin esta versión no publica.
HARD_GATE_VERSION = 2

QUALITY_CRITERION_LABELS = {
    "formato_9_16": "formato 9:16",
    "webcam": "webcam presente",
    "hook": "hook",
    "titulo": "título",
    "miniatura": "miniatura",
    "audio": "audio",
    "contenido": "contenido gameplay verificado",
    "caption": "título/descripción fieles",
}

# Criterios DUROS: bloquean siempre, también en observación.
# contenido/caption los clasifica el juez visual sobre
# fotogramas, pero su fallo nunca es «observado».
QUALITY_HARD_CRITERIA = frozenset(
    ("formato_9_16", "webcam", "miniatura", "audio",
     "contenido", "caption"))

# Alerta B4: si los descartes por calidad de un día superan este
# % de los clips validados, se avisa (una vez al día, ver
# QualityDiscardTracker). Muestra mínima: con menos clips el %
# no significa nada (1 de 1 sería 100%).
QUALITY_DISCARD_ALERT_PCT = 30.0
QUALITY_ALERT_MIN_SAMPLE = 5

_SANTIAGO = "America/Santiago"


def _santiago_today():
    """Fecha de hoy en America/Santiago (YYYY-MM-DD)."""
    try:
        tz = ZoneInfo(_SANTIAGO) if ZoneInfo is not None else timezone.utc
    except Exception:  # noqa: BLE001 - sin zona, día en UTC
        tz = timezone.utc
    return datetime.now(tz).date().isoformat()


def _score_ok(scores, name):
    """¿El criterio Gemini llega al mínimo (MIN_SCORE, 5)?"""
    value = (scores or {}).get(name)
    return (isinstance(value, (int, float))
            and not isinstance(value, bool)
            and value >= MIN_SCORE)


def _template_check(template, name):
    """Pasa/falla/None de un chequeo de plantilla (None = no medido)."""
    checks = (template or {}).get("checks") or {}
    entry = checks.get(name)
    if not isinstance(entry, dict) or "pasa" not in entry:
        return None
    return bool(entry.get("pasa"))


def _criterion(name, pasa, duro, motivo=""):
    # Spec rubius sin webcam (§6.4): el motivo se guarda SIEMPRE,
    # también cuando pasa — el criterio webcam de un sin_webcam
    # pasa con motivo («sin webcam por plantilla: ...») y ese motivo
    # es lo que muestra la píldora del panel y lo que queda en D1.
    return {"pasa": bool(pasa), "duro": bool(duro), "motivo": motivo}


def build_quality_gate(final_review, thumbnail_text=None,
                       no_speech=False, transcript=None):
    """Los 6 criterios B4 a partir del veredicto de final_review.

    ``final_review`` es el dict de ``validate_final_clip`` (o el
    de fallback "pendiente_revision" cuando no se pudo validar).
    ``thumbnail_text`` es el texto de miniatura del paquete;
    ``no_speech`` es el flag de "sin voz verificable" del corte.
    ``transcript`` es la transcripción cruda de faster-whisper
    (opcional): si se pasa, la puerta adjunta ``gate["beats"]``
    con el gancho hablado medido (``clipagent.beats``), sin
    tocar la decisión. Nunca levanta: sin veredicto usable
    devuelve "pendiente_revision" (no pasa, a revisión humana).
    """
    try:
        gate = _build(final_review, thumbnail_text, no_speech)
    except Exception as exc:  # noqa: BLE001 - la puerta no tumba
        return {"decision": "pendiente_revision", "pasa": False,
                "criterios": {}, "fallos": [], "fallos_duros": [],
                "motivo": f"puerta de calidad sin ejecutar: {exc}"}
    if transcript is not None:
        gate["beats"] = _beats_info(transcript)
    return gate


def _beats_info(transcript):
    """Gancho hablado medido (adopción 5/5). Nunca levanta y
    nunca cambia la decisión de la puerta: solo informa.

    ``{"status": "ok", **analyse_spoken(...)}`` con tiempos
    reales, ``{"status": "skipped", ...}`` sin palabras, o
    ``{"status": "error", ...}`` si no se pudo medir.
    """
    try:
        from .beats import analyse_spoken
        result = analyse_spoken(transcript)
    except Exception as exc:  # noqa: BLE001 - solo informa
        return {"status": "error", "reason": f"beats sin medir: {exc}"}
    if result is None:
        return {"status": "skipped",
                "reason": "sin palabras en la transcripción"}
    return {"status": "ok", **result}


def _build(final_review, thumbnail_text, no_speech):
    review = final_review or {}
    decision_fr = review.get("decision") or "pendiente_revision"
    scores = review.get("scores") or {}
    face = review.get("face") or {}
    template = review.get("template") or {}
    observe_only = review.get("observe_only", True)
    transcript_words = review.get("transcript_words") or 0

    criterios = {}

    # 1. formato 9:16: dimensiones 1080x1920 en píxeles (duro) +
    # sin barras negras según Gemini (suave: el juez puede
    # equivocarse con las bandas de la receta).
    dimensiones = _template_check(template, "dimensiones")
    barras_ok = _score_ok(scores, "sin_barras_negras")
    if dimensiones is False:
        criterios["formato_9_16"] = _criterion(
            "formato_9_16", False, True,
            "el clip no es 1080x1920")
    elif dimensiones is None and not scores:
        criterios["formato_9_16"] = _criterion(
            "formato_9_16", False, False, "formato sin medir")
    elif not barras_ok and scores:
        criterios["formato_9_16"] = _criterion(
            "formato_9_16", False, False,
            "barras negras fuera de la receta")
    else:
        criterios["formato_9_16"] = _criterion(
            "formato_9_16", True, True)

    # 2. webcam: la cadena determinista manda (duro); sin ella,
    # el score de Gemini (suave).
    # Spec rubius sin webcam (§6.4): para esta plantilla NO se
    # ejecuta la puerta de cara — el criterio es pasa=True SOLO si
    # la rama de plantilla pasó su prueba positiva de layout
    # (`gameplay_puro`). La exención NO es un bypass: un duplicado
    # mal etiquetado ya es rechazado a nivel de plantilla.
    if (review.get("plantilla") == "rubius_sin_webcam"
            and _template_check(template, "gameplay_puro") is True):
        criterios["webcam"] = _criterion(
            "webcam", True, True,
            "sin webcam por plantilla: layout gameplay puro verificado")
    elif (review.get("plantilla") == "rubius_sin_webcam"
          and _template_check(template, "gameplay_puro") is not True):
        criterios["webcam"] = _criterion(
            "webcam", False, True,
            "layout gameplay puro no verificado")
    elif face.get("pasa") is True:
        criterios["webcam"] = _criterion("webcam", True, True)
    elif face.get("pasa") is False:
        criterios["webcam"] = _criterion(
            "webcam", False, True,
            face.get("motivo") or "sin cara verificada")
    elif not _score_ok(scores, "webcam_visible"):
        criterios["webcam"] = _criterion(
            "webcam", False, False, "webcam no visible")
    else:
        criterios["webcam"] = _criterion("webcam", True, True)

    # 3. hook: el momento se entiende sin contexto (Gemini, suave).
    # El motivo de fallo solo se adjunta cuando falla: _criterion
    # conserva el motivo también al pasar (§6.4), así que un
    # motivo redactado como fallo no puede pasarse incondicional
    # (un hook que pasa quedaría con "momento no comprensible").
    _hook_ok = _score_ok(scores, "momento_comprensible")
    criterios["hook"] = _criterion(
        "hook", _hook_ok, False,
        "" if _hook_ok else "momento no comprensible")

    # 4. título: el banner/banda de la receta en píxeles (duro,
    # cuando la receta lo mide) + legibilidad según Gemini (suave).
    # Si los píxeles no dan banner pero el juez LEE el título
    # (título amarillo sobre negro, caso 170: en píxeles es
    # indistinguible del juego oscuro), no es fallo duro: es
    # suave (observación, no bloquea).
    title_check = None
    for name in ("titulo_banner", "banda_titulo"):
        checked = _template_check(template, name)
        if checked is not None:
            title_check = checked
            break
    if title_check is False:
        if _score_ok(scores, "titulo_legible"):
            criterios["titulo"] = _criterion(
                "titulo", False, False,
                "título legible según el juez (banda no medida)")
        else:
            criterios["titulo"] = _criterion(
                "titulo", False, True, "sin título en su banda")
    elif not _score_ok(scores, "titulo_legible"):
        criterios["titulo"] = _criterion(
            "titulo", False, False, "título no legible")
    else:
        criterios["titulo"] = _criterion("titulo", True, True)

    # 5. miniatura: hay texto de miniatura (duro, presencia).
    has_thumb = bool(thumbnail_text and str(thumbnail_text).strip())
    criterios["miniatura"] = _criterion(
        "miniatura", has_thumb, True,
        "sin texto de miniatura" if not has_thumb else "")

    # 6. audio: hay voz verificable (duro: palabras transcritas y
    # no marcado sin voz).
    audio_ok = (not no_speech) and transcript_words > 0
    criterios["audio"] = _criterion(
        "audio", audio_ok, True,
        "sin voz verificable" if not audio_ok else "")

    # 7. contenido (duro, gate 2026-12-03): clasificación visual
    # del juez. Solo pasa gameplay principal verificado; tráiler,
    # navegador, escritorio y just chatting retienen aunque haya
    # webcam. Sin clasificación (veredicto viejo/juez caído) NO
    # pasa: fail-closed, la cola vieja queda retenida.
    clasificacion = review.get("clasificacion")
    if not isinstance(clasificacion, dict):
        clasificacion = {}
    contenido_principal = (
        review.get("contenido_principal")
        or clasificacion.get("contenido_principal"))
    influencer_visible = review.get("influencer_visible")
    if influencer_visible is None:
        influencer_visible = clasificacion.get("influencer_visible")
    gameplay_verificado = review.get("gameplay_verificado")
    if gameplay_verificado is None:
        gameplay_verificado = clasificacion.get("gameplay_verificado")
    caption_verificado = review.get("caption_verificado")
    if caption_verificado is None:
        caption_verificado = clasificacion.get("caption_fiel")
    contenido_ok = (
        contenido_principal == "gameplay"
        and gameplay_verificado is True
        and (influencer_visible is True
             or gameplay_verificado is True)
        and _score_ok(scores, "contenido_gameplay"))
    if contenido_ok:
        contenido_motivo = ""
    elif not clasificacion and contenido_principal is None:
        contenido_motivo = ("sin verificación visual de contenido "
                            "(gate v2): retenido hasta revalidar")
    else:
        contenido_motivo = (
            f"contenido principal {contenido_principal or 'sin clasificar'}"
            f", influencer visible {influencer_visible}, "
            f"gameplay verificado {gameplay_verificado}")
    criterios["contenido"] = _criterion(
        "contenido", contenido_ok, True, contenido_motivo)

    # 8. caption (duro, gate 2026-12-03): título+descripción
    # fieles a fotogramas+transcripción según el juez visual.
    caption_ok = (caption_verificado is True
                  and _score_ok(scores, "caption_fiel"))
    criterios["caption"] = _criterion(
        "caption", caption_ok, True,
        "" if caption_ok else
        "título/descripción no verificados contra el vídeo "
        "(gate v2): retenido hasta revalidar o regenerar")
    gate_fields = {
        "gate_version": HARD_GATE_VERSION,
        "contenido_principal": contenido_principal,
        "influencer_visible": influencer_visible,
        "gameplay_verificado": gameplay_verificado,
        "caption_verificado": caption_verificado,
    }

    fallos = [c for c in QUALITY_CRITERIA
              if not criterios[c]["pasa"]]
    fallos_duros = [c for c in fallos if criterios[c]["duro"]]
    fallos_suaves = [c for c in fallos if not criterios[c]["duro"]]
    motivo = ""
    if fallos:
        motivo = "calidad: " + ", ".join(
            f"{QUALITY_CRITERION_LABELS[c]}"
            + (f" ({criterios[c]['motivo']})"
               if criterios[c]["motivo"] else "")
            for c in fallos)

    # P0 (2026-11-27, fallo abierto del juez): hard_pasa viaja en
    # el dict de validate_final_clip (cara + layout + plantilla
    # deterministas, medidas en píxeles). La miniatura y el audio
    # se miden AQUÍ mismo (inputs directos, no dependen del juez)
    # y NO los cubre hard_pasa: un clip sin texto de miniatura o
    # sin voz tiene un defecto duro MEDIDO y no abre. El fallo
    # abierto solo se da cuando las capas deterministas pasaron
    # (hard_pasa True) Y miniatura y audio también pasaron: solo
    # falta el juez. La decisión se MANTIENE como
    # pendiente_revision (con pasa True): así el clip sigue
    # contando como pendiente en el tracker de descartes y sigue
    # siendo revalidable cuando Gemini vuelva (un "observado" lo
    # escondería de ambos), y el Worker lo detecta como no medido
    # (decision pendiente_revision + hard_pasa true). Sin hard_pasa
    # (veredicto viejo o _pending sin validar) o con hard_pasa
    # False, se sigue bloqueando, pero el motivo dice la causa
    # real del cerebro. Los umbrales NO se tocan: un "rechazado"
    # real sigue frenando siempre.
    hard_pasa = review.get("hard_pasa")
    if hard_pasa is not True and hard_pasa is not False:
        hard_pasa = None
    # Gate 2026-12-03: sin clasificación de contenido/caption
    # verificada NO hay fallo abierto del juez (fail-closed).
    fail_open_ok = (
        hard_pasa is True
        and criterios["miniatura"]["pasa"]
        and criterios["audio"]["pasa"]
        and criterios["contenido"]["pasa"]
        and criterios["caption"]["pasa"]
    )

    # El veredicto del validador manda: un "rechazado" no se
    # reescribe a "observado" ni a "aprobado" aquí.
    if decision_fr == "rechazado":
        return {"decision": "rechazado", "pasa": False,
                "criterios": criterios, "fallos": fallos, **gate_fields,
                "fallos_duros": fallos_duros, "hard_pasa": hard_pasa,
                "motivo": motivo or (review.get("motivo") or "")}
    # Juez caído transitorio (2026-12-08): un fallo transitorio del
    # juez NO es un veredicto de calidad. Va ANTES de la rama
    # pendiente_revision normal: el clip queda «juez pendiente»
    # (pasa None) para re-juzgarlo cuando Gemini vuelva, en vez de
    # bloqueado para siempre. Precedencia: un "rechazado" real del
    # juez ya salió arriba; un fallo duro DETERMINISTA medido
    # (hard_pasa False, o miniatura/audio que fallan) NO entra
    # aquí — cae a la rama normal y sigue bloqueando. Los
    # criterios contenido/caption quedan con pasa False y motivo
    # «sin juez», pero se EXCLUYEN de fallos/fallos_duros: sin juez
    # no hay defecto medido que listar.
    if (decision_fr == "pendiente_revision"
            and review.get("juez_disponible") is False
            and review.get("juez_transitorio") is True
            and hard_pasa is True
            and criterios["miniatura"]["pasa"]
            and criterios["audio"]["pasa"]):
        _criterios = dict(criterios)
        for _c in ("contenido", "caption"):
            _entrada = dict(_criterios[_c])
            _entrada["motivo"] = "sin juez (pendiente de re-juzgar)"
            _criterios[_c] = _entrada
        _juez_error = (review.get("juez_error")
                       or review.get("motivo") or "")
        return {"decision": "pendiente_revision", "pasa": None,
                "criterios": _criterios,
                "fallos": [c for c in fallos
                           if c not in ("contenido", "caption")],
                **gate_fields,
                "fallos_duros": [c for c in fallos_duros
                                 if c not in ("contenido", "caption")],
                "hard_pasa": True,
                "juez_disponible": False,
                "juez_pendiente": True,
                "juez_pendiente_desde": int(
                    datetime.now(timezone.utc).timestamp() * 1000),
                "juez_error": _juez_error,
                "motivo": ("juez no disponible (transitorio): "
                           + _juez_error
                           + " — pendiente de re-juzgar")}
    if decision_fr == "pendiente_revision":
        if fail_open_ok:
            return {"decision": "pendiente_revision", "pasa": True,
                    "criterios": criterios, "fallos": fallos, **gate_fields,
                    "fallos_duros": fallos_duros,
                    "hard_pasa": True, "juez_disponible": False,
                    "motivo": "juez no disponible: "
                    + (review.get("motivo") or "")
                    + " — sin defectos duros medidos; publica por "
                    "fallo abierto del juez"}
        return {"decision": "pendiente_revision", "pasa": False,
                "criterios": criterios, "fallos": fallos, **gate_fields,
                "fallos_duros": fallos_duros,
                "hard_pasa": hard_pasa, "juez_disponible": False,
                "motivo": motivo or (review.get("motivo") or "")}
    if decision_fr == "desactivada":
        return {"decision": "desactivada", "pasa": None,
                "criterios": criterios, "fallos": fallos, **gate_fields,
                "fallos_duros": fallos_duros, "hard_pasa": hard_pasa,
                "motivo": review.get("motivo") or ""}
    if fallos_duros:
        return {"decision": "rechazado", "pasa": False,
                "criterios": criterios, "fallos": fallos, **gate_fields,
                "fallos_duros": fallos_duros, "hard_pasa": hard_pasa,
                "motivo": motivo}
    if fallos_suaves:
        if observe_only:
            return {"decision": "observado", "pasa": True,
                    "criterios": criterios, "fallos": fallos, **gate_fields,
                    "fallos_duros": fallos_duros,
                    "hard_pasa": hard_pasa,
                    "motivo": "observación (no bloquea): " + motivo}
        return {"decision": "rechazado", "pasa": False,
                "criterios": criterios, "fallos": fallos, **gate_fields,
                "fallos_duros": fallos_duros, "hard_pasa": hard_pasa,
                "motivo": motivo}
    return {"decision": "aprobado", "pasa": True,
            "criterios": criterios, "fallos": [], **gate_fields,
            "fallos_duros": [], "hard_pasa": hard_pasa, "motivo": ""}


def publish_mode_for_quality(quality_gate, auto_publish):
    """Modo de encolado del cerebro según la puerta B4.

    "api" solo si el veredicto pasa con gate v2 (contenido y
    caption verificados) Y auto_publish está encendido; en
    cualquier otro caso, "draft" (borrador para revisión humana).
    Sin veredicto (None, clip legacy) también draft: gate
    2026-12-03, la cola vieja sin verificación no publica.
    """
    if quality_gate is None:
        return "draft"
    if (quality_gate.get("pasa") is True and auto_publish
            and (quality_gate.get("gate_version") or 0)
            >= HARD_GATE_VERSION
            and quality_gate.get("contenido_principal") == "gameplay"
            and quality_gate.get("gameplay_verificado") is True
            and quality_gate.get("caption_verificado") is True):
        return "api"
    return "draft"


class QualityDiscardTracker:
    """Contador diario de descartes por calidad + alerta del 30%.

    Estado en un JSON local (``state_path``), un día por fila:
    {"date", "validados", "rechazados", "pendientes",
    "alertado"}. "Descartado" = rechazado o sin veredicto
    (pendiente/desactivada): en ambos casos el clip no es
    publicable automático. Cuando descartados/validados supera
    QUALITY_DISCARD_ALERT_PCT con muestra suficiente, ``record``
    devuelve el mensaje de alerta UNA vez al día (dedupe por la
    fecha en el propio estado). Nunca levanta: si el estado no se
    puede leer o escribir, no se alerta y se sigue cortando.
    """

    def __init__(self, state_path,
                 alert_pct=QUALITY_DISCARD_ALERT_PCT,
                 min_sample=QUALITY_ALERT_MIN_SAMPLE):
        self.state_path = state_path
        self.alert_pct = float(alert_pct)
        self.min_sample = int(min_sample)

    def _load(self, today):
        try:
            if os.path.isfile(self.state_path):
                with open(self.state_path, encoding="utf-8") as f:
                    state = json.load(f) or {}
                if state.get("date") == today:
                    return state
        except Exception:  # noqa: BLE001 - estado corrupto: de cero
            pass
        return {"date": today, "validados": 0, "rechazados": 0,
                "pendientes": 0, "alertado": None}

    def _save(self, state):
        tmp = self.state_path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(state, f, ensure_ascii=False, indent=2)
        os.replace(tmp, self.state_path)

    def record(self, quality_gate, date=None):
        """Registra un veredicto. Devuelve el mensaje de alerta si
        la tasa del día acaba de superar el umbral, o None."""
        try:
            today = date or _santiago_today()
            state = self._load(today)
            decision = (quality_gate or {}).get("decision")
            state["validados"] = int(state.get("validados") or 0) + 1
            if decision == "rechazado":
                state["rechazados"] = int(
                    state.get("rechazados") or 0) + 1
            elif decision in ("pendiente_revision", "desactivada"):
                state["pendientes"] = int(
                    state.get("pendientes") or 0) + 1
            descartes = (int(state.get("rechazados") or 0)
                         + int(state.get("pendientes") or 0))
            validados = int(state.get("validados") or 0)
            alert = None
            if (validados >= self.min_sample
                    and state.get("alertado") != today
                    and descartes * 100.0 / max(1, validados)
                    > self.alert_pct):
                pct = descartes * 100.0 / max(1, validados)
                alert = (
                    f"Puerta de calidad: {descartes}/{validados} "
                    f"clips descartados hoy ({pct:.0f}%, umbral "
                    f"{self.alert_pct:.0f}%) — "
                    f"{state.get('rechazados')} rechazados, "
                    f"{state.get('pendientes')} sin veredicto. "
                    f"Revisar el render/validador antes de que se "
                    f"seque la Cola.")
                state["alertado"] = today
            self._save(state)
            return alert
        except Exception:  # noqa: BLE001 - la alerta no tumba nada
            print("aviso calidad: no se pudo registrar el descarte",
                  file=sys.stderr)
            return None
