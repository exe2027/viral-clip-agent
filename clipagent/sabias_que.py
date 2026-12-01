#!/usr/bin/env python3
"""Formato ¿Sabías que...? (SPEC-sabias-que-v2-2026-12-01).

Un trabajo `sabias_que` es un corto vertical 30-45 s, en español
(v1), con UN dato verificable de GTA, B-roll SOLO de YouTube y
guion aportado por el usuario en el panel (el programa lo valida,
no lo genera). Nunca se auto-publica: todo trabajo queda en la
Cola para aprobación humana (require_human_approval siempre true
en v1).

Reglas duras (la spec, no atajos):
- `inspiration_url` (Instagram/X/...) NUNCA se descarga: es solo
  referencia. El B-roll es `fact_evidence_url`, YouTube y nada más.
- Sin voz sintética / TTS en v1: audio original del B-roll.
- El juego es canónico: "GTA V" o "GTA 6" (nunca "gta5"/"gta 5"
  como etiqueta; los alias solo valen dentro del guion/título
  donde la spec lo permite).
- Duración de salida 30-45 s, tope duro 45. El mínimo global de
  40 s de youtube_cut.py NO se toca.
- Un dato va a UN solo tenant (dedup global, cooldown 7 días,
  mismo patrón que viral_source.claim_video).
- Rechazo de trabajo = SabiasError (ValueError), NUNCA ConfigError:
  ConfigError es solo fallo de carga de config (load_sabias_config).
"""

import json
import os
import re
import unicodedata
from datetime import datetime, timedelta, timezone

from .config import load_config
from .metadata import GAME_ALIASES, KNOWN_GAMES
from .render import cut_clip_with_layout
from .seo_score import score_all_platforms
from .validate import ConfigError
from .youtube import download_youtube_segment, is_youtube_url

SABIAS_MIN_DURATION_S = 30
SABIAS_MAX_DURATION_S = 45
SABIAS_HARD_CAP_S = 45
SABIAS_MIN_SCRIPT_WORDS = 60
SABIAS_MAX_SCRIPT_WORDS = 90
SABIAS_BANNER_START_S = 0.5
SABIAS_BANNER_END_S = 3.5
SABIAS_PLANTILLA = "rubius_sin_webcam"
SABIAS_LANGUAGES = ("es",)

CANONICAL_GAMES = ("GTA V", "GTA 6")

_SABIAS_REQUIRED = (
    "enabled", "min_duration_s", "max_duration_s", "languages",
    "require_human_approval", "disputed_phrases", "script_link_words",
    "allow_instagram_download", "state_file", "cooldown_days",
    "primary_source_channels",
)


class SabiasError(ValueError):
    """Trabajo ¿Sabías que...? inválido: rechazo runtime del trabajo.

    NO es ConfigError: la config puede estar perfecta y el trabajo
    seguir siendo inválido (sin evidencia, juego no canónico,
    duración fuera de banda, dato disputado...).
    """


# --- Config fail-hard (§10, mismo patrón que load_viral_config) --------

def load_sabias_config(cfg=None):
    """Config de ¿Sabías que...? desde config.yaml (única fuente).

    Falla fuerte (ConfigError) si falta la sección o una clave, o
    si un valor no tiene sentido (sin defaults silenciosos).
    """
    cfg = cfg if cfg is not None else load_config()
    section = cfg.get("sabias_que")
    if not isinstance(section, dict):
        raise ConfigError(
            "sabias_que: falta la sección 'sabias_que' en "
            "config.yaml (el formato no arranca sin sus criterios; "
            "sin defaults silenciosos)")
    missing = [k for k in _SABIAS_REQUIRED if k not in section]
    if missing:
        raise ConfigError(
            "sabias_que: faltan claves en config.yaml: "
            + ", ".join(f"sabias_que.{k}" for k in missing)
            + " (sin defaults silenciosos)")
    out = {
        "enabled": bool(section["enabled"]),
        "min_duration_s": int(section["min_duration_s"]),
        "max_duration_s": int(section["max_duration_s"]),
        "languages": list(section["languages"] or []),
        "require_human_approval": bool(section["require_human_approval"]),
        "disputed_phrases": [str(p) for p in
                             (section["disputed_phrases"] or [])],
        "script_link_words": [str(w) for w in
                              (section["script_link_words"] or [])],
        "allow_instagram_download": bool(
            section["allow_instagram_download"]),
        "state_file": str(section["state_file"]),
        "cooldown_days": int(section["cooldown_days"]),
        "primary_source_channels": [str(c) for c in
                                    (section["primary_source_channels"]
                                     or [])],
    }
    problems = []
    if out["min_duration_s"] < 1:
        problems.append("min_duration_s debe ser >= 1")
    if out["max_duration_s"] > SABIAS_HARD_CAP_S:
        problems.append(
            f"max_duration_s debe ser <= {SABIAS_HARD_CAP_S} "
            "(tope duro del formato)")
    if out["max_duration_s"] <= out["min_duration_s"]:
        problems.append("max_duration_s debe ser > min_duration_s")
    if not out["languages"]:
        problems.append("languages no puede estar vacío")
    if "es" not in out["languages"]:
        problems.append("languages debe incluir 'es' (v1 solo español)")
    if not out["require_human_approval"]:
        problems.append(
            "require_human_approval debe ser true en v1 "
            "(nunca auto-publicar)")
    if out["allow_instagram_download"]:
        problems.append(
            "allow_instagram_download debe ser false "
            "(Instagram nunca se descarga)")
    if out["cooldown_days"] < 0:
        problems.append("cooldown_days debe ser >= 0")
    if not out["state_file"]:
        problems.append("state_file no puede estar vacío")
    if problems:
        raise ConfigError(
            "sabias_que: valores inválidos en config.yaml: "
            + "; ".join(problems))
    return out


# --- Normalización / dedup (§3) -----------------------------------------

def _strip_accents(text):
    return "".join(
        ch for ch in unicodedata.normalize("NFKD", text or "")
        if not unicodedata.combining(ch))


def normalize_claim(claim):
    """Clave global de dedup: minúsculas, sin puntuación, sin
    acentos, espacios colapsados."""
    text = _strip_accents(str(claim or "").lower())
    text = re.sub(r"[^a-z0-9 ]+", " ", text)
    return re.sub(r"\s+", " ", text).strip()


def load_claims(path):
    """Claims dato -> tenant desde el JSON de estado.

    Archivo corrupto o ausente = {} (mismo patrón que
    viral_source.load_claims).
    """
    try:
        with open(path, encoding="utf-8") as f:
            data = json.load(f)
    except (OSError, ValueError):
        return {}
    if not isinstance(data, dict):
        return {}
    return {k: v for k, v in data.items() if isinstance(v, dict)}


def save_claims(path, claims):
    """Guarda los claims (se crea el directorio si hace falta)."""
    parent = os.path.dirname(os.path.abspath(path))
    if parent:
        os.makedirs(parent, exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        json.dump(claims, f, ensure_ascii=False, indent=1,
                  sort_keys=True)


def _parse_claimed_at(entry):
    raw = entry.get("claimed_at")
    if not raw:
        return None
    try:
        dt = datetime.fromisoformat(str(raw))
    except ValueError:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt


def claim_fact(claims, claim_key, tenant, cooldown_days, now=None):
    """Reclama un dato para un tenant. True si es suyo.

    Un dato va a UN solo tenant: si otro tenant ya lo reclamó,
    False siempre. Si el mismo tenant ya lo reclamó dentro del
    cooldown, False. Si no, se reclama (status "claimed") y True.
    """
    ref = now or datetime.now(timezone.utc)
    entry = claims.get(claim_key)
    if entry is not None:
        if str(entry.get("tenant") or "") != tenant:
            return False
        if entry.get("status") in ("done", "skipped", "claimed"):
            claimed_at = _parse_claimed_at(entry)
            if claimed_at is not None:
                age_days = (ref - claimed_at).total_seconds() / 86400.0
                if age_days < cooldown_days:
                    return False
    claims[claim_key] = {
        "tenant": tenant,
        "claimed_at": ref.isoformat(),
        "status": "claimed",
    }
    return True


# --- Guion (§4) ----------------------------------------------------------

def script_word_count(script_es):
    return len(str(script_es or "").split())


def _split_script_phrases(script_es):
    """Frases del guion: por puntuación de frase, y las frases
    largas se parten en trozos de <= 10 palabras (una frase por
    segmento del transcript, nunca un bloque gigante)."""
    text = re.sub(r"\s+", " ", str(script_es or "").strip())
    if not text:
        return []
    parts = re.split(r"(?<=[.!?…])\s+", text)
    phrases = []
    for part in parts:
        words = part.split()
        if not words:
            continue
        if len(words) <= 10:
            phrases.append(" ".join(words))
            continue
        for i in range(0, len(words), 10):
            phrases.append(" ".join(words[i:i + 10]))
    return phrases


def script_to_transcript_dict(script_es, duration_s):
    """Guion -> dict con forma de Whisper {"segments": [...]}.

    Un segmento por frase, tiempos repartidos por número de
    palabras. El primer segmento empieza a los 3,5 s: el gancho
    0-3,5 s es solo banner (BANNER_SHOW=(0.5, 3.5)), nunca
    subtítulos encima. Marcado subtitles_source "script", nunca
    como transcripción.
    """
    phrases = _split_script_phrases(script_es)
    total_words = sum(len(p.split()) for p in phrases) or 1
    window_start = SABIAS_BANNER_END_S
    window = max(float(duration_s) - window_start, 1.0)
    segments = []
    cursor = window_start
    for i, phrase in enumerate(phrases):
        words = len(phrase.split())
        span = window * words / total_words
        start = round(cursor, 2)
        if i == len(phrases) - 1:
            end = float(duration_s)
        else:
            end = round(cursor + span, 2)
        if end <= start:
            end = round(start + 0.5, 2)
        segments.append({"start": start, "end": end, "text": phrase})
        cursor = end
    return {"segments": segments}


def sabias_payoff_s(duration_s):
    """El payoff (el dato) cae 10 s antes del final (§5a)."""
    return int(duration_s) - 10


def build_banner_title(fact_claim):
    """Título del banner: prefijo fijo + dato, en una sola cadena
    (make_banner_png / split_banner_title la parten en 2 líneas)."""
    claim = re.sub(r"\s+", " ", str(fact_claim or "").strip())
    title = f"¿SABÍAS QUE...? {claim}"
    if len(title) > 90:
        title = title[:87].rsplit(" ", 1)[0].rstrip() + "…"
    return title


def build_sabias_title(job):
    """Título SEO/panel del trabajo (NO el banner, que es el gancho
    en pantalla y es largo por diseño).

    Fact-check (el dato nombra dos juegos, uno falso y el real):
    la negación exacta "Esto no es <falso>, es <real>" — el mismo
    patrón que la exención de check_title_detail (en minúscula:
    "NO" en mayúsculas sumaría 3 palabras en MAYÚSCULAS con los
    dos "GTA" y el lint del título lo rechazaría). En cualquier
    otro caso: el dato recortado a 55 caracteres, con los juegos
    normalizados a su forma canónica (GTA 5 -> GTA V).
    """
    claim = re.sub(r"\s+", " ", str(job.get("fact_claim") or "").strip())
    low = _strip_accents(claim.lower())
    found = {}
    for alias, canonical in KNOWN_GAMES.items():
        if re.search(r"\b" + re.escape(alias) + r"\b", low):
            found[canonical] = alias
    real = job.get("fact_game")
    others = [c for c in found if c != real]
    if len(found) == 2 and others:
        return f"Esto no es {others[0]}, es {real}"
    title = claim
    for alias, canonical in KNOWN_GAMES.items():
        title = re.sub(r"\b" + re.escape(alias) + r"\b", canonical,
                       title, flags=re.IGNORECASE)
    if len(title) > 55:
        title = title[:52].rsplit(" ", 1)[0].rstrip() + "…"
    return title


# --- Ficha de dato (§5a) -------------------------------------------------

def build_fact_moment_card(job):
    """Ficha del momento para el chequeo de título y el paquete.

    transcript_text None + transcript_source "script": el texto
    viene del guion aportado por el usuario, no de transcripción.
    """
    duration = int(job["duration_s"])
    evidence_tokens = sorted({
        w for w in re.findall(r"[a-záéíóúñ0-9]+",
                              _strip_accents(
                                  str(job.get("fact_claim") or "")
                                  .lower()))
        if len(w) >= 3
    })
    return {
        "game": job["fact_game"],
        "game_label": job["fact_game"],
        "evidence": str(job.get("fact_evidence_url") or ""),
        "evidence_tokens": evidence_tokens,
        "payoff_ts_clip": sabias_payoff_s(duration),
        "clip_duration_s": duration,
        "transcript_text": None,
        "transcript_source": "script",
        "fact_claim": job.get("fact_claim") or "",
        "visible": "gameplay",
    }


# --- Fact-gate (§5b) ------------------------------------------------------

def _norm_channel(channel):
    """Handle de YouTube normalizado: de URL (@handle, /channel/id)
    o de handle suelto, a minúsculas sin @ ni caracteres raros."""
    raw = str(channel or "").strip().lower()
    if not raw:
        return ""
    m = re.search(r"(?:/@|/channel/|/c/|/user/)([a-z0-9_.\-]+)",
                  raw)
    if m:
        return m.group(1)
    return re.sub(r"[^a-z0-9_.\-]", "", raw)


def _streamer_youtube_channels():
    """Handles de YouTube de streamers.yaml (plataforma youtube,
    estado concedido). Sin archivo o sin entradas = [] (fail open
    solo cuando no se pasa canal; con canal, no estar en la lista
    es broll_not_allowed)."""
    try:
        from .streamers import load_streamers

        out = set()
        for entry in load_streamers() or []:
            if str(entry.get("platform") or "").lower() != "youtube":
                continue
            if str(entry.get("estado") or "") not in ("concedido", ""):
                continue
            for src in (entry.get("name") or "",
                        entry.get("channel_url") or ""):
                norm = _norm_channel(src)
                if norm:
                    out.add(norm)
        return out
    except Exception:  # noqa: BLE001 - sin lista no hay elegibilidad
        return set()


def _contains_disputed(text, cfg):
    low = _strip_accents(str(text or "").lower())
    for phrase in cfg.get("disputed_phrases") or []:
        if _strip_accents(str(phrase).lower()) in low:
            return True
    # Regla de paráfrasis: "13" + años/years en cualquier forma.
    if re.search(r"\b13\b", low) and re.search(
            r"\b(an[ou]s|years|anos)\b", low):
        return True
    return False


def _script_corrects_game(script, false_alias, real_aliases):
    """¿El guion nombra el juego falso solo para corregirlo?
    Misma frase: un marcador de corrección ("no es", "dicen que
    es", "en realidad", "parece", "pero es") + el juego real.
    El guion es texto corrido, no un título: el patrón exacto de
    título ("NO es X, es Y") no cubre "dicen que es GTA 6, en
    realidad es GTA 5" (piloto A)."""
    low = _strip_accents(str(script or "").lower())
    false_re = r"\b" + re.escape(
        _strip_accents(false_alias.lower())) + r"\b"
    real_re = r"\b(?:" + "|".join(
        re.escape(_strip_accents(a.lower())) for a in real_aliases
    ) + r")\b"
    marker_re = (r"\b(no\s+es|dicen\s+que\s+es|en\s+realidad|parece"
                 r"|pero\s+es|no\s+era)\b")
    for sentence in re.split(r"[.!?…]\s+", low):
        if not re.search(false_re, sentence):
            continue
        if not re.search(real_re, sentence):
            continue
        if re.search(marker_re, sentence):
            return True
    return False


def _script_adds_claim(script_es, fact_claim, fact_game, cfg):
    """¿El guion añade datos que el dato no afirma? (narrowing
    registrado: NO se exige que cada palabra del guion esté en el
    dato — eso rechazaría cualquier guion natural. Solo se
    controlan: (a) juegos nombrados distintos del juego real,
    salvo la negación fact-check; (b) números/años ausentes del
    dato.)"""
    script = str(script_es or "")
    low = _strip_accents(script.lower())
    real_aliases = GAME_ALIASES.get(fact_game, set())
    for alias, canonical in KNOWN_GAMES.items():
        if alias not in low:
            continue
        if canonical == fact_game:
            continue
        if _script_corrects_game(script, alias, real_aliases):
            continue
        return True
    claim_numbers = set(re.findall(r"\d+", str(fact_claim or "")))
    for num in re.findall(r"\d+", script):
        if num not in claim_numbers:
            return True
    return False


def validate_fact(job, cfg, channel=None, claims=None, now=None):
    """Puerta del dato. Devuelve (ok, reason) con reason en
    {fact_unverified, game_unverified, broll_not_allowed,
    disputed_claim, script_adds_claim, already_claimed} o None.

    Orden: evidencia -> juego -> disputado -> guion -> B-roll ->
    afirmación de característica -> dedup.
    """
    evidence = str(job.get("fact_evidence_url") or "")
    if not is_youtube_url(evidence):
        return False, "fact_unverified"
    game = job.get("fact_game")
    if game not in CANONICAL_GAMES:
        return False, "game_unverified"
    claim = job.get("fact_claim") or ""
    script = job.get("script_es") or ""
    if _contains_disputed(claim, cfg) or _contains_disputed(script, cfg):
        return False, "disputed_claim"
    if _script_adds_claim(script, claim, game, cfg):
        return False, "script_adds_claim"
    if channel is not None:
        norm = _norm_channel(channel)
        primary = {_norm_channel(c) for c in
                   cfg.get("primary_source_channels") or []}
        allowed = primary | _streamer_youtube_channels()
        if norm and norm not in allowed:
            return False, "broll_not_allowed"
    if job.get("asserts_feature"):
        primary = {_norm_channel(c) for c in
                   cfg.get("primary_source_channels") or []}
        if _norm_channel(channel) not in primary:
            return False, "fact_unverified"
    if claims is not None:
        key = normalize_claim(claim)
        entry = claims.get(key)
        if entry is not None:
            claimed_at = _parse_claimed_at(entry)
            ref = now or datetime.now(timezone.utc)
            if claimed_at is None:
                return False, "already_claimed"
            age_days = (ref - claimed_at).total_seconds() / 86400.0
            if age_days < int(cfg.get("cooldown_days", 7)):
                return False, "already_claimed"
    return True, None


# --- Construcción del trabajo (§2) ----------------------------------------

def build_sabias_job(raw, cfg):
    """Valida un trabajo crudo del panel y lo normaliza.

    Campos obligatorios (§2): fact_claim, fact_game,
    fact_evidence_url, script_es, start_sec, duration_s, language.
    Rechazo runtime = SabiasError (ValueError), nunca ConfigError.
    """
    raw = raw or {}
    missing = [k for k in ("fact_claim", "fact_game",
                           "fact_evidence_url", "script_es",
                           "start_sec", "duration_s", "language")
               if raw.get(k) in (None, "")]
    if missing:
        raise SabiasError(
            "sabias_que: faltan campos obligatorios: "
            + ", ".join(missing))
    game = raw["fact_game"]
    if game not in CANONICAL_GAMES:
        raise SabiasError(
            f"sabias_que: fact_game debe ser canónico 'GTA V' o "
            f"'GTA 6', no {game!r}")
    if not is_youtube_url(str(raw["fact_evidence_url"])):
        raise SabiasError(
            "sabias_que: fact_evidence_url debe ser una URL de "
            "YouTube (el B-roll solo viene de YouTube)")
    language = raw["language"]
    if language not in (cfg.get("languages") or ["es"]):
        raise SabiasError(
            f"sabias_que: language {language!r} fuera de alcance "
            f"en v1 (solo {cfg.get('languages')})")
    try:
        duration = int(raw["duration_s"])
    except (TypeError, ValueError) as exc:
        raise SabiasError(
            f"sabias_que: duration_s inválido: {raw['duration_s']!r}"
        ) from exc
    if not (int(cfg.get("min_duration_s", SABIAS_MIN_DURATION_S))
            <= duration
            <= int(cfg.get("max_duration_s", SABIAS_MAX_DURATION_S))):
        raise SabiasError(
            f"sabias_que: duration_s debe estar entre "
            f"{cfg.get('min_duration_s', SABIAS_MIN_DURATION_S)} y "
            f"{cfg.get('max_duration_s', SABIAS_MAX_DURATION_S)} s, "
            f"no {duration}")
    try:
        start_sec = int(raw["start_sec"])
    except (TypeError, ValueError) as exc:
        raise SabiasError(
            f"sabias_que: start_sec inválido: {raw['start_sec']!r}"
        ) from exc
    if start_sec < 0:
        raise SabiasError("sabias_que: start_sec no puede ser negativo")
    words = script_word_count(raw["script_es"])
    if not (SABIAS_MIN_SCRIPT_WORDS <= words <= SABIAS_MAX_SCRIPT_WORDS):
        raise SabiasError(
            f"sabias_que: script_es debe tener entre "
            f"{SABIAS_MIN_SCRIPT_WORDS} y {SABIAS_MAX_SCRIPT_WORDS} "
            f"palabras, tiene {words}")
    return {
        "fact_claim": str(raw["fact_claim"]).strip(),
        "fact_game": game,
        "fact_evidence_url": str(raw["fact_evidence_url"]).strip(),
        "inspiration_url": str(raw.get("inspiration_url") or "").strip(),
        "script_es": str(raw["script_es"]).strip(),
        "start_sec": start_sec,
        "duration_s": duration,
        "language": language,
        "tenant": str(raw.get("tenant") or "sebastian"),
        "asserts_feature": bool(raw.get("asserts_feature")),
        "payoff_s": sabias_payoff_s(duration),
    }


# --- SEO (§5c, §6) ---------------------------------------------------------

def seo_keyword_for_game(fact_game):
    """Keyword SEO = el juego real canónico, nunca el default
    "GTA 6" de score_all_platforms."""
    if fact_game not in CANONICAL_GAMES:
        raise SabiasError(
            f"sabias_que: juego no canónico para SEO: {fact_game!r}")
    return fact_game


def score_sabias_seo(pkg, fact_game):
    """Score SEO en las 4 plataformas con la keyword del juego real."""
    pkg = dict(pkg or {})
    pkg["keyword"] = seo_keyword_for_game(fact_game)
    return score_all_platforms(pkg)


def sabias_score(seo_scores):
    """Puntuación del trabajo en la Cola: media SEO de las 4
    plataformas (no hay total de viralidad: la puerta de
    viralidad 45 NO aplica a este formato)."""
    values = []
    for v in (seo_scores or {}).values():
        if isinstance(v, dict):
            values.append(v.get("score"))
        else:
            values.append(v)
    values = [v for v in values if isinstance(v, (int, float))]
    if not values:
        return 0
    return sum(values) / len(values)


# --- Render sin webcam (§4, §5c) -------------------------------------------

def sin_webcam_face_sentinel():
    """Centinela de cara para plantilla rubius_sin_webcam: NO hay
    cara que medir (no hay webcam). `share` es None — NUNCA 0.00:
    0.00 es un valor medido (cara no encontrada) y mentiría.
    Es el mismo centinela que usa validate_final_clip con
    plantilla="rubius_sin_webcam"."""
    return {"pasa": True, "method": "sin_webcam", "share": None}


def download_sabias_broll(job, download_fn, out_path):
    """Baja SOLO el segmento de fact_evidence_url (YouTube).

    `inspiration_url` nunca se pasa a ningún descargador: es solo
    referencia. `download_fn` por defecto es
    download_youtube_segment (yt-dlp --download-sections).
    """
    url = str(job.get("fact_evidence_url") or "")
    if not is_youtube_url(url):
        raise SabiasError(
            "sabias_que: el B-roll solo viene de YouTube; "
            f"fact_evidence_url no es YouTube: {url!r}")
    start = int(job["start_sec"])
    end = start + int(job["duration_s"])
    return download_fn(url, start, end, out_path)


def render_sabias(segment_path, output_path, duration_s,
                  banner_png=None, ass_path=None):
    """Render del corto: layout "game" (juego a pantalla completa)
    con plantilla rubius_sin_webcam, banner + subtítulos del guion
    quemados en el pase de cut_clip_with_layout.

    NUNCA rubius.render(cam_box=None): ese camino no tiene rama
    sin webcam y revienta en _parse_crop.
    """
    decision = cut_clip_with_layout(
        segment_path, 0, int(duration_s), output_path,
        layout_mode="game", banner_png=banner_png, ass_path=ass_path)
    decision["plantilla"] = SABIAS_PLANTILLA
    decision["payoff_s"] = sabias_payoff_s(int(duration_s))
    return decision


# --- Payload al panel (§7) --------------------------------------------------

def build_sabias_payload(job, seo_scores, title, description,
                         tags, thumbnail_text=None):
    """Payload POST /api/clips para un trabajo ¿Sabías que...?.

    score = media SEO (no hay viralidad). publish_blocked=1
    SIEMPRE en v1: nunca auto-publicar, queda en la Cola para
    aprobación humana. subtitles_complete=0 honesto: los
    subtítulos vienen del guion (subtitles_source "script"), no
    de transcripción.
    Los campos de dato viajan dentro de `viral` (parseViralInput
    los acepta; cualquier otro campo lo descartaría en silencio).
    """
    flat_seo = {}
    for platform, result in (seo_scores or {}).items():
        if isinstance(result, dict) and isinstance(
                result.get("score"), (int, float)):
            flat_seo[platform] = result["score"]
    viral = {
        "job_type": "sabias_que",
        "fact_claim": job["fact_claim"],
        "fact_game": job["fact_game"],
        "script_es": job["script_es"],
        "subtitles_source": "script",
        "plantilla": SABIAS_PLANTILLA,
        "seo_scores": flat_seo,
    }
    payload = {
        "title": title,
        "start_sec": int(job["start_sec"]),
        "end_sec": int(job["start_sec"]) + int(job["duration_s"]),
        "score": sabias_score(seo_scores),
        "platforms": ["youtube_shorts", "tiktok", "instagram_reels",
                      "facebook_reels"],
        # Sin influencer: el dato no es de un streamer (no hay id
        # que mandar; un handle como "sabias_que" lo rechazaría
        # parseClipInput como "debe ser un número entero").
        "source_id": 0,
        "seo_title": title,
        "seo_description": description,
        "seo_tags": tags or [],
        "subtitles_complete": 0,
        "needs_human_transcription": 0,
        "origin": "sabias_que",
        "game": job["fact_game"],
        "language": job["language"],
        "publish_blocked": 1,
        "reason": (f"¿Sabías que...? ({job['fact_game']}, "
                   f"{job['duration_s']} s) — SEO "
                   f"{sabias_score(seo_scores):.0f} — en Cola para "
                   f"aprobación humana"),
        "viral": viral,
    }
    if thumbnail_text:
        payload["thumbnail_text"] = thumbnail_text
    if job.get("fact_evidence_url"):
        payload["source_key"] = str(job["fact_evidence_url"])
    return payload


# --- Pipeline ----------------------------------------------------------------

def _seo_package(job, title):
    """Paquete SEO mínimo del trabajo: título SEO (NO el banner),
    guion como descripción, hashtags del juego real, miniatura =
    el gancho del formato (<=3 palabras, sin repetir el título)."""
    from .metadata import GAME_HASHTAGS

    hashtags, tags = GAME_HASHTAGS.get(
        job["fact_game"], ([], []))
    return {
        "title": title,
        "description": job["script_es"],
        "tags": list(tags),
        "hashtags": list(hashtags),
        "thumbnail_text": "¿SABÍAS QUE...?",
        "game_verified": True,
        "visible": "gameplay",
        "lang": job["language"],
    }


def run_sabias_job(job_raw, cfg, dry_run=False, download_fn=None,
                   render_fn=None, enqueue_fn=None, out_dir=None,
                   claims_path=None, now=None, channel=None,
                   seo_gate=None):
    """Pipeline completo de un trabajo ¿Sabías que...?.

    Devuelve un informe {"status", ...} con status en
    {rejected, retained, dry_run_ok, enqueued}. `retained` =
    el trabajo queda en la Cola con retention_reason visible
    (nunca se publica solo). En dry-run se construye y se
    renderiza pero NUNCA se encola.
    """
    cfg = cfg or load_sabias_config()
    if seo_gate is None:
        seo_gate = 80
    try:
        job = build_sabias_job(job_raw, cfg)
    except SabiasError as exc:
        return {"status": "rejected", "reason": str(exc)}
    state_path = claims_path or cfg.get("state_file") or \
        "sabias-claims.json"
    claims = load_claims(state_path)
    ok, reason = validate_fact(job, cfg, channel=channel,
                               claims=claims, now=now)
    if not ok:
        return {"status": "retained", "retention_reason": reason,
                "job": job}
    if not claim_fact(claims, normalize_claim(job["fact_claim"]),
                      job["tenant"], int(cfg.get("cooldown_days", 7)),
                      now=now):
        return {"status": "retained",
                "retention_reason": "already_claimed", "job": job}
    save_claims(state_path, claims)
    out = out_dir or os.path.join("runs", "sabias-que")
    os.makedirs(out, exist_ok=True)
    segment_path = os.path.join(out, "segment.mp4")
    download = download_fn or download_youtube_segment
    try:
        segment_path = download_sabias_broll(job, download,
                                             segment_path)
    except Exception as exc:  # noqa: BLE001 - se retiene, no se cae
        return {"status": "retained",
                "retention_reason": f"broll_download_failed: {exc}",
                "job": job}
    # Banner + subtítulos del guion (quemados en el render).
    transcript = script_to_transcript_dict(job["script_es"],
                                           job["duration_s"])
    banner_title = build_banner_title(job["fact_claim"])
    title = build_sabias_title(job)
    banner_png = os.path.join(out, "banner.png")
    ass_path = os.path.join(out, "subs.ass")
    try:
        from .rubius import (make_banner_png,
                             make_word_ass_from_transcript)

        make_banner_png(banner_title, banner_png)
        ass_text = make_word_ass_from_transcript(transcript)
        with open(ass_path, "w", encoding="utf-8") as f:
            f.write(ass_text)
    except Exception as exc:  # noqa: BLE001 - sin banner/ASS no se rinde
        return {"status": "retained",
                "retention_reason": f"assets_failed: {exc}",
                "job": job}
    render = render_fn or render_sabias
    output_path = os.path.join(out, "sabias.mp4")
    try:
        rendered = render(segment_path, output_path,
                          job["duration_s"], banner_png=banner_png,
                          ass_path=ass_path)
    except Exception as exc:  # noqa: BLE001 - se retiene, no se cae
        return {"status": "retained",
                "retention_reason": f"render_failed: {exc}",
                "job": job}
    # DESVIACIÓN REGISTRADA (spec v2 §5c): la revisión final
    # validate_final_clip NO se ejecuta en este pipeline v1. Su
    # puerta `gameplay_puro` (SIFT) no está calibrada en un render
    # sin webcam real y la spec la pide en modo observación con el
    # piloto A — que aún no tiene URL de YouTube. La revisión final
    # en v1 es la aprobación humana en la Cola (publish_blocked=1
    # siempre). El centinela de cara sin webcam (share None) y la
    # plantilla rubius_sin_webcam sí están cableados y testeados.
    seo = score_sabias_seo(_seo_package(job, title), job["fact_game"])
    mean = sabias_score(seo)
    if mean < seo_gate:
        return {"status": "retained",
                "retention_reason": "seo_gate",
                "seo_mean": mean, "job": job}
    if dry_run:
        return {"status": "dry_run_ok", "seo_mean": mean,
                "output": output_path, "job": job}
    payload = build_sabias_payload(
        job, seo, title, job["script_es"],
        _seo_package(job, title)["tags"],
        thumbnail_text="¿SABÍAS QUE...?")
    enqueue = enqueue_fn
    if enqueue is None:
        from .panel_bridge import PanelBridge

        bridge = PanelBridge(tenant=job["tenant"])
        enqueue = bridge.create_clip
    created = enqueue(payload)
    panel_id = created.get("id") if isinstance(created, dict) else None
    return {"status": "enqueued", "panel_id": panel_id,
            "seo_mean": mean, "output": output_path,
            "rendered": rendered, "job": job}


def _parse_args(argv=None):
    import argparse

    parser = argparse.ArgumentParser(
        prog="clipagent.sabias_que",
        description="Formato ¿Sabías que...?: un dato verificable "
                    "de GTA, B-roll de YouTube, corto vertical "
                    "30-45 s en la Cola (nunca auto-publica).")
    parser.add_argument("--job-file", required=True,
                        help="JSON con los campos del trabajo (§2)")
    parser.add_argument("--tenant", default="sebastian",
                        help="tenant (por defecto sebastian)")
    parser.add_argument("--dry-run", action="store_true",
                        help="construye y renderiza sin encolar")
    parser.add_argument("--out-dir", default=None,
                        help="directorio de salida (runs/sabias-que)")
    parser.add_argument("--claims-file", default=None,
                        help="archivo de claims (config state_file)")
    return parser.parse_args(argv)


def main(argv=None):
    """CLI: python -m clipagent.sabias_que --job-file job.json
    [--dry-run]. El tenant viene de --tenant (sesión del panel en
    el workflow); nunca va en el cuerpo del trabajo."""
    args = _parse_args(argv)
    with open(args.job_file, encoding="utf-8") as f:
        raw = json.load(f)
    raw["tenant"] = args.tenant
    cfg = load_sabias_config()
    report = run_sabias_job(
        raw, cfg, dry_run=args.dry_run, out_dir=args.out_dir,
        claims_path=args.claims_file)
    print(json.dumps(report, ensure_ascii=False, indent=1,
                     default=str))
    if report["status"] in ("enqueued", "dry_run_ok"):
        return 0
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
