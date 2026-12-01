"""Dedup ENTRE tenants (regla del usuario 2026-11-30 13:19).

Los vídeos de kaez NUNCA deben ser los mismos que los de seba:
son usuarios diferentes. Ningún clip ni "sabías que" puede
publicarse en las dos cuentas.

Por qué hace falta un módulo propio: la dedup que ya existe es
SOLO dentro de un tenant (clipagent/dedup.py: manifiestos locales
del cortador; compilation.dedupe_pool: pool de un tenant). El
cerebro corta de los mismos 24 streamers para los dos tenants, así
que el mismo momento (mismo streamer + mismo inicio/fin) puede
llegar a las dos colas. Y el Worker no puede frenarlo: cada Worker
está atado a su propia D1 y no ve la del otro tenant (ni siquiera
por API: son cuentas de Cloudflare distintas). El único punto que
ve las dos colas es el cerebro, que tiene credenciales de los dos
tenants (una por corrida en GitHub Actions).

Clave de identidad del momento (independiente del tenant):
  (streamer normalizado, origen, start_sec, end_sec, idioma)
- streamer: handle en minúsculas sin "@" (los id numéricos de
  influencer son POR TENANT y no coinciden entre D1).
- origen: "twitch:<vod_id>" (source_id numérico), "yt:<id>"
  (source_key de YouTube) o "fb:<reel_id>" (source_key de
  Facebook). Dos momentos del mismo directo en VODs distintos
  (re-subidas) comparten origen solo si es el mismo VOD; el
  caso de re-subida lo cubre dedup.py con la huella de frames.
- Ventanas que se SOLAPAN (no igualdad exacta): los dos
  cerebros pueden detectar el pico con unos segundos de
  diferencia. Tolerancia ±5 s en cada extremo.
- idioma: parte de la clave. El mismo momento en ES y en EN
  son vídeos distintos (distintos subtítulos y voz), igual que
  hoy seba ya corta ES y EN del mismo momento.

Fail-open (precedente: facebook_cut dedupe no verificado): si
el otro tenant no está configurado (sin PANEL_OTHER_*) o su
panel no responde, la comprobación devuelve "no verificado" y
el corte SIGUE. Un dedup que no se puede comprobar nunca
bloquea un clip; el motivo queda registrado para revisarlo.

Variables del otro tenant (las del propio tenant son PANEL_*):
  PANEL_OTHER_BASE_URL, PANEL_OTHER_TENANT,
  PANEL_OTHER_USERNAME / PANEL_OTHER_PASSWORD, o
  PANEL_OTHER_BRAIN_TOKEN (token de un solo uso).
"""
import os

TOLERANCE_S = 5


def norm_handle(handle):
    """Handle de streamer normalizado: minúsculas, sin @ ni espacios."""
    return (handle or "").strip().lstrip("@").lower()


def norm_language(language):
    """Idioma normalizado: 'es' por defecto (igual que el panel)."""
    lang = (language or "es").strip().lower()
    return lang if lang in ("es", "en") else "es"


def moment_source(source_id=None, source_key=None):
    """Origen canónico del momento: twitch:<vod> | yt:<id> | fb:<id>.

    source_id es el id numérico del VOD de Twitch; source_key es
    el id del vídeo de YouTube o "fb:<reel_id>" para Facebook.
    "" si no se conoce ninguno (el solape se decide entonces solo
    por streamer + ventana + idioma).
    """
    key = (source_key or "").strip()
    if key:
        if key.startswith("fb:"):
            return "fb:" + key[3:].strip()
        return "yt:" + key
    try:
        vod = int(source_id or 0)
    except (TypeError, ValueError):
        vod = 0
    if vod:
        return f"twitch:{vod}"
    return ""


def moment_key(handle, source_id=None, source_key=None,
               start_sec=0, end_sec=0, language="es", source=None):
    """Clave de identidad del momento (tupla, comparable y hasheable).

    `source` anula el origen derivado: para el directo en vivo no
    hay VOD todavía, así que el cortador pasa f"live:<stream_id>"
    (el mismo directo en los dos tenants comparte stream_id; dos
    días distintos, no)."""
    return (
        norm_handle(handle),
        source if source is not None else moment_source(source_id, source_key),
        int(start_sec or 0),
        int(end_sec or 0),
        norm_language(language),
    )


def clip_dict_to_key(clip):
    """Clave de un clip tal como lo devuelve GET /api/clips.

    El panel devuelve `streamer` (nombre), `source_id`,
    `source_key`, `start_sec`, `end_sec` y `language`.
    """
    return moment_key(
        (clip or {}).get("streamer") or (clip or {}).get("influencer"),
        (clip or {}).get("source_id"),
        (clip or {}).get("source_key"),
        (clip or {}).get("start_sec"),
        (clip or {}).get("end_sec"),
        (clip or {}).get("language"),
    )


def windows_overlap(a_start, a_end, b_start, b_end, tolerance=TOLERANCE_S):
    """¿Se solapan dos ventanas [start, end] con tolerancia?"""
    return (a_start - tolerance < b_end
            and b_start - tolerance < a_end)


def moments_overlap(key_a, key_b, tolerance=TOLERANCE_S):
    """¿Es el mismo momento? Mismo streamer + mismo idioma +
    ventanas solapadas + mismo origen (cuando se conoce en los
    dos: si uno no trae origen, no se exige, porque el mismo
    directo en dos VODs distintos es el mismo momento igual)."""
    handle_a, source_a, a_start, a_end, lang_a = key_a
    handle_b, source_b, b_start, b_end, lang_b = key_b
    if not handle_a or handle_a != handle_b:
        return False
    if lang_a != lang_b:
        return False
    if source_a and source_b and source_a != source_b:
        return False
    return windows_overlap(a_start, a_end, b_start, b_end, tolerance)


def find_cross_tenant_duplicate(key, other_clips):
    """Primer clip del otro tenant que sea el mismo momento, o None."""
    for clip in other_clips or []:
        try:
            other_key = clip_dict_to_key(clip)
        except (TypeError, ValueError):
            continue
        if moments_overlap(key, other_key):
            return clip
    return None


def norm_source_url(url):
    """URL de fuente normalizada para comparar "sabías que".

    Minúsculas, sin barra final, sin query ni fragmento: la misma
    fuente pegada con o sin "?" es la misma fuente.
    """
    raw = (url or "").strip().lower()
    if not raw:
        return ""
    raw = raw.split("#", 1)[0].split("?", 1)[0].rstrip("/")
    return raw


def find_sabias_que_duplicate(fuente_url, idioma, other_items):
    """Primer "sabías que" del otro tenant con la misma fuente e
    idioma, o None. La identidad de un "sabías que" es su fuente:
    dos explicaciones del mismo vídeo/reel son el mismo vídeo."""
    needle = norm_source_url(fuente_url)
    if not needle:
        return None
    lang = norm_language(idioma)
    for item in other_items or []:
        if norm_language((item or {}).get("idioma")) != lang:
            continue
        if norm_source_url((item or {}).get("fuente_url")) == needle:
            return item
    return None


def other_tenant_bridge():
    """PanelBridge del OTRO tenant, o None si no está configurado.

    Fail-open: sin PANEL_OTHER_BASE_URL (o sin credenciales del
    otro tenant) no hay comprobación cruzada y el llamador debe
    seguir y registrarlo, nunca bloquear.
    """
    base_url = (os.environ.get("PANEL_OTHER_BASE_URL") or "").strip()
    tenant = (os.environ.get("PANEL_OTHER_TENANT") or "").strip()
    username = (os.environ.get("PANEL_OTHER_USERNAME") or "").strip()
    password = os.environ.get("PANEL_OTHER_PASSWORD") or ""
    brain_token = (os.environ.get("PANEL_OTHER_BRAIN_TOKEN")
                   or "").strip()
    if not base_url or not tenant:
        return None, ("otro tenant sin configurar "
                      "(PANEL_OTHER_BASE_URL / PANEL_OTHER_TENANT)")
    if not username and not brain_token:
        return None, ("otro tenant sin credenciales "
                      "(PANEL_OTHER_USERNAME/PASSWORD o "
                      "PANEL_OTHER_BRAIN_TOKEN)")
    try:
        from .panel_bridge import PanelBridge
        bridge = PanelBridge(
            base_url=base_url, username=username or None,
            password=password or None,
            brain_token=brain_token or None, tenant=tenant)
        return bridge, ""
    except Exception as exc:  # noqa: BLE001 - sin bridge, fail-open
        return None, f"no se pudo crear el bridge del otro tenant: {exc}"


def check_moment_other_tenant(key, other_bridge=None):
    """¿Está este momento ya en la cola del otro tenant?

    Devuelve (duplicado_o_None, verificado, motivo). `verificado`
    es False cuando no se pudo comprobar (sin configurar o error):
    el llamador SIGUE y registra el motivo (fail-open).
    """
    bridge, motivo = (other_bridge, "") if other_bridge is not None \
        else other_tenant_bridge()
    if bridge is None:
        return None, False, motivo
    try:
        clips = list(bridge.list_clips() or [])
        clips += list(bridge.list_published(limit=500) or [])
    except Exception as exc:  # noqa: BLE001 - fail-open
        return None, False, f"no se pudo leer la cola del otro tenant: {exc}"
    dup = find_cross_tenant_duplicate(key, clips)
    if dup is not None:
        return dup, True, (
            "mismo momento ya en el otro tenant "
            f"(clip #{dup.get('id')}, "
            f"{dup.get('streamer')}, "
            f"{dup.get('start_sec')}-{dup.get('end_sec')} s, "
            f"{dup.get('language')})")
    return None, True, ""


def check_sabias_que_other_tenant(fuente_url, idioma,
                                  other_bridge=None):
    """¿Existe ya un "sabías que" de esta fuente en el otro tenant?

    Devuelve (duplicado_o_None, verificado, motivo), igual que
    check_moment_other_tenant (fail-open si no se puede comprobar).
    """
    bridge, motivo = (other_bridge, "") if other_bridge is not None \
        else other_tenant_bridge()
    if bridge is None:
        return None, False, motivo
    try:
        items = list(bridge.list_sabias_que() or [])
    except Exception as exc:  # noqa: BLE001 - fail-open
        return None, False, (f"no se pudo leer los sabías que del "
                             f"otro tenant: {exc}")
    dup = find_sabias_que_duplicate(fuente_url, idioma, items)
    if dup is not None:
        return dup, True, (
            "misma fuente ya en un sabías que del otro tenant "
            f"(#{dup.get('id')}, «{(dup.get('tema') or '')[:60]}», "
            f"{dup.get('idioma')})")
    return None, True, ""
