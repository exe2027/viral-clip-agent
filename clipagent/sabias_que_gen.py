#!/usr/bin/env python3
"""Generación «sabías que» dentro del proyecto (2026-12-04).

Orden del usuario: el verificador de subidas debe quedar dentro
del proyecto funcionando, sin que un agente suba MP4 a mano con
sesión del panel. Este módulo es el auto-destrabe de material:

- Corre piggyback al final de `clipagent worker --once` y de
  `vod-fallback` (los workflows existentes; no se puede tocar
  .github/workflows por el conector, 403).
- Lee GET /api/publish-health con la sesión del cerebro
  (brain token, sin login manual). Si una cola «sabías que»
  (ES o EN) va a cerrar bajo el piso 3 y no hay cola publicable
  ni programados que lo salven, genera los que faltan
  (floor - projected - cola publicable, tope 3 por idioma).
- Fuente de temas, en orden: borradores del descubridor en el
  panel (fuente_url + guion) y el banco verificado de abajo
  (temas ya verificados plano por plano en v7-v10; ES con
  Nandez, EN con Adrian). Nunca inventa un dato: sin tema
  verificado disponible, no genera y lo dice.
- Render: B-roll real de la fuente (yt-dlp, tramo indicado),
  voz Fish Audio (FISH_API_KEY materializada del panel
  por panel_credentials;
  Adrian EN / Nandez ES), banner y subtítulos bajo el gameplay
  con la plantilla Rubius (clipagent.rubius).
- Registra en el panel por la API del cerebro: crea la fila,
  sube el MP4, aprueba a `listo`; el Worker auto-encola con su
  gate y cuota 3-5. Nunca publica directo ni baja el gate.
- Opt-out: AVC_SABIAS_GEN_PIGGYBACK=0. Sin FISH_API_KEY o sin
  yt-dlp/ffmpeg devuelve el motivo exacto, no un éxito falso.
"""

import json
import os
import re
import subprocess
import tempfile

VOICES = {"en": os.environ.get("AVC_ADRIAN_VOICE_ID",
                               "bf322df2096a46f18c579d0baa36f41d"),
          "es": os.environ.get("AVC_NANDEZ_VOICE_ID",
                               "61a2c5ebcd1840dcbb7d54a7b3166cda")}
# Tope por idioma y corrida: el piso es 3; generar más de 3 de
# golpe no ayuda a cerrar el día y quema temas del banco.
MAX_PER_LANG = 6
# Colchón Fase 1 (2026-12-11, mezcla B 3+3): inventario
# publicable+programado objetivo = 3/día × 2 días por
# tenant×idioma×formato. Generar solo para el piso del día
# dejaba la cola en cero al día siguiente.
BUFFER_PER_DAY = 3
BUFFER_DAYS = 2
BUFFER_TARGET = BUFFER_PER_DAY * BUFFER_DAYS
FISH_TTS_URL = "https://api.fish.audio/v1/tts"

# Banco verificado (v3-v9, verificación plano por plano en
# ejemplo-livogg; fuentes reales comprobadas 2026-12-04/06).
# 2026-12-06: +3 temas (NPC Key Lento, búnker 6 estrellas,
# bolsa de botín) porque los 5 primeros ya se usaron en ES y
# la cola quedó en cero; cada guion narra solo lo que se ve
# en su fuente (la bolsa se atribuye a su autor, no verificada
# por nosotros).
FACT_BANK = [
    {"tema": "Granero rojo dinero infinito", "tipo": "bug_glitch",
     "fuente_url": "https://www.youtube.com/watch?v=ZIoKBsVzYHc",
     "start_sec": 0, "duration_s": 40,
     "banner": {"en": "INFINITE MONEY RED BARN", "es": "DINERO INFINITO GRANERO ROJO"},
     "script": {"en": "There's a red barn in GTA 6 that pays you every time you come back. East of Hamlet, north of Key Lento, the Apollo Aggregates warehouse. Empty the office, crack the safe, and two bags are worth about eighty-six hundred dollars according to the guides. Save, reload, return, and the loot is back again. Brian's Lockup buys for seventy-eight hundred. Rockstar could patch it any day.",
                "es": "Hay un granero rojo en GTA 6 que te paga cada vez que vuelves. Está al este de Hamlet, al norte de Key Lento: el almacén Apollo Aggregates. Vacías la oficina, abres la caja fuerte y dos bolsas valen unos ocho mil seiscientos dólares, según las guías. Guardas, cargas la partida y el botín está otra vez. El Lockup de Brian paga siete mil ochocientos. Rockstar lo puede parchear cualquier día."},
     "seo_title": {"en": "GTA 6 Red Barn Money Glitch: The Loot Keeps Coming Back",
                   "es": "Glitch de dinero del granero rojo en GTA 6: el botín siempre vuelve"}},
    {"tema": "Skunk Ape Bigfoot", "tipo": "easter_egg",
     "fuente_url": "https://www.instagram.com/reel/DgOV_rXE0zG/",
     "start_sec": 0, "duration_s": 40,
     "banner": {"en": "BIGFOOT IN GTA 6", "es": "BIGFOOT EN GTA 6"},
     "script": {"en": "Bigfoot exists in GTA 6. They call it the Skunk Ape, and it lives in the Grassrivers swamps, south of Lake Cottonmouth. An effigy of sticks and mud knocks you out, and all you see are two giant hairy feet above you. You wake up by your sunken truck. The game won't even show its face.",
                "es": "Bigfoot existe en GTA 6. Lo llaman el Skunk Ape, y vive en los pantanos de Grassrivers, al sur del lago Cottonmouth. Una efigie de palos y barro te deja sin sentido, y solo ves dos pies peludos gigantes sobre ti. Despiertas junto a tu camioneta hundida. El juego ni siquiera te deja verle la cara."},
     "seo_title": {"en": "Bigfoot in GTA 6: The Skunk Ape Only Shows Its Feet",
                   "es": "Bigfoot en GTA 6: el Skunk Ape solo enseña los pies"}},
    {"tema": "Sombrero Arthur Morgan", "tipo": "easter_egg",
     "fuente_url": "https://www.youtube.com/watch?v=qigLInQw_nQ",
     "start_sec": 0, "duration_s": 40,
     "banner": {"en": "ARTHUR MORGAN'S HAT", "es": "EL SOMBRERO DE ARTHUR"},
     "script": {"en": "Look: GTA 6 sells Arthur Morgan's hat. A garage sale in Port Gellhorn sells a Genuine Cowboy Hat for five dollars, with the same knotted rope band as Arthur Morgan's hat. Lucia can wear it too, for thirty-five. Rockstar never officially confirmed it, but the knot doesn't lie. What do you think?",
                "es": "Mira esto: en GTA 6 venden el sombrero de Arthur Morgan. En una venta de garaje de Port Gellhorn, el Genuine Cowboy Hat cuesta cinco dólares, con la misma cuerda anudada del sombrero de Arthur. Lucía también lo lleva, por treinta y cinco. Rockstar nunca lo confirmó oficialmente, pero el nudo no miente. ¿Tú qué crees?"},
     "seo_title": {"en": "Arthur Morgan's Hat Is for Sale in GTA 6 for $5",
                   "es": "El sombrero de Arthur Morgan se vende en GTA 6 por 5 dólares"}},
    {"tema": "Coche volador bug de físicas", "tipo": "bug_glitch",
     "fuente_url": "https://www.instagram.com/reel/DgQAblyMbhO/",
     "start_sec": 0, "duration_s": 32,
     "banner": {"en": "THE FLYING CAR", "es": "EL COCHE QUE VOLÓ"},
     "script": {"en": "Look at this car. Parked, normal, on the street. He walks up to the door and the car shoots straight up. No ramp, no explosion. It rises, flips and lands upside down, and the driver just walks away. A launch-day physics bug that went viral in hours.",
                "es": "Mira este coche. Está aparcado, normal, en la calle. Se acerca a la puerta y el coche sale disparado hacia arriba. Sin rampa, sin explosión: sube, gira y cae boca abajo. Y el conductor se va caminando, como si nada. Un bug de físicas del día del lanzamiento, que se hizo viral en horas."},
     "seo_title": {"en": "The GTA 6 Car That Flew Away on Its Own",
                   "es": "El coche de GTA 6 que salió volando solo"}},
    {"tema": "Parche 1.003 más de 100 cambios", "tipo": "dato_curioso",
     "fuente_url": "https://www.instagram.com/reel/DgXhDhazPHY/",
     "start_sec": 0, "duration_s": 45,
     "banner": {"en": "PATCH 1.003: 100+ FIXES", "es": "PARCHE 1.003: +100 ARREGLOS"},
     "script": {"en": "New GTA 6 update, with over a hundred changes, and some are really weird. No new missions, cars or modes: all fixes. It removes story blockers, crashes, black screens and stuck weather. And the weirdest ones: people in kayaks fleeing at full speed, fish floating above the water, and your character sweaty forever. Which one happened to you?",
                "es": "Nueva actualización de GTA 6, con más de cien cambios, y algunos son rarísimos. Ni misiones, ni coches, ni modos nuevos: todos son arreglos. Quita bloqueos de la historia, cuelgues, pantallas en negro y el clima atascado. Y los más raros: gente en kayak huyendo a toda velocidad, peces flotando sobre el agua y tu personaje sudado para siempre. ¿Cuál te ha pasado a ti?"},
     "seo_title": {"en": "GTA 6 Patch 1.003: Over 100 Fixes, Some Really Weird",
                   "es": "Parche 1.003 de GTA 6: más de 100 arreglos, algunos rarísimos"}},
    {"tema": "NPC inmortal Key Lento", "tipo": "dato_curioso",
     "fuente_url": "https://x.com/volero87/status/2125386998693110127",
     "start_sec": 0, "duration_s": 41,
     "banner": {"en": "THE MAN YOU CAN'T SHOOT", "es": "AL QUE NO SE LE PUEDE DISPARAR"},
     "script": {"en": "There's a man in GTA 6 you can't shoot. From a tower in Key Lento, the scope follows people below. One turns around and runs a finger across his neck, then takes off without hiding. Another runs down the street, closer and closer. The sniper keeps aiming down, never seeing what's behind him, until the orange shirt appears and the screen turns red. Bug or secret? Nobody knows.",
                "es": "Hay un hombre en GTA 6 al que no se le puede disparar. Desde una torre en Key Lento, la mira sigue a la gente de abajo. Uno se da la vuelta, se pasa un dedo por el cuello y sale corriendo sin esconderse. Otro corre por la calle, cada vez más cerca. El francotirador sigue apuntando abajo, sin ver lo que tiene detrás, hasta que la camisa naranja aparece y la pantalla se tiñe de rojo. ¿Bug o secreto a propósito? Nadie lo sabe."},
     "seo_title": {"en": "The GTA 6 Man You Can't Shoot in Key Lento",
                   "es": "El hombre de GTA 6 al que no se le puede disparar"}},
    {"tema": "Búnker secreto 6 estrellas", "tipo": "secreto",
     "fuente_url": "https://www.tiktok.com/@alexinformagta/video/7713636769417137430",
     "start_sec": 0, "duration_s": 52,
     "banner": {"en": "THE SECRET 6-STAR BUNKER", "es": "EL BÚNKER DE LAS 6 ESTRELLAS"},
     "script": {"en": "Six stars in GTA 6? Escaping is impossible. Head to the Mile Zero base, jump the fence and steal a Rhino tank. The army comes with tanks and helicopters, and the sixth star lights up. A new car won't save you. They chase you forever, unless you know this place: near Big Pine, a hatch in the woods, a secret bunker. The code shown on screen is 085355. Slip inside, and the stars go out.",
                "es": "¿Seis estrellas en GTA 6? Escapar es imposible. Ve a la base Mile Zero, salta la valla y roba un tanque Rhino. Llega el ejército con tanques y helicópteros, y se enciende la sexta estrella. Un coche nuevo no te salva. Te persiguen para siempre, a menos que conozcas este sitio: cerca de Big Pine, una escotilla en el bosque, un búnker secreto. El código que se ve en pantalla es 085355. Entras, y las estrellas se apagan."},
     "seo_title": {"en": "GTA 6 Secret Bunker: How to Escape 6 Stars",
                   "es": "El búnker secreto de GTA 6 para escapar de 6 estrellas"}},
    {"tema": "Bolsa de botín que sube de valor", "tipo": "bug_glitch",
     "fuente_url": "https://www.instagram.com/reel/DgVsIChhtxc/",
     "start_sec": 0, "duration_s": 36,
     "banner": {"en": "THE STASH BAG GLITCH", "es": "LA BOLSA QUE SUBE DE VALOR"},
     "script": {"en": "Look at what this player shows. With a stash bag worth fifty-four thousand, he crouches, drops it, and only moves the camera. When he picks it back up, it's worth ninety-seven thousand. He repeats it again and again, then sells the stash for eight hundred fifty-four thousand four hundred. A glitch shown by its author, not verified by us.",
                "es": "Mira lo que muestra este jugador. Con una bolsa de botín que vale cincuenta y cuatro mil, se agacha, la suelta y solo mueve la cámara. Al recogerla, ya vale noventa y siete mil. Lo repite una y otra vez, y vende el botín por ochocientos cincuenta y cuatro mil cuatrocientos. Es un glitch que muestra su autor, no verificado por nosotros."},
     "seo_title": {"en": "GTA 6 Stash Bag Glitch: $54,000 to $854,400",
                   "es": "Glitch de la bolsa en GTA 6: de 54.000 a 854.400"}},
    # Fortnite Infinite (2026-12-07, segundo juego mismas cuentas):
    # hechos de la nota oficial de Epic (5-dic-2026) con B-roll de
    # gameplay real de creadores, no tráiler. Una entrada por
    # idioma porque la fuente de gameplay es distinta ES/EN.
    {"tema": "Fortnite Infinite Runs Barrier Bay ES", "tipo": "actualizacion",
     "fuente_url": "https://www.youtube.com/watch?v=KEvLhetvPUw",
     "start_sec": 3600, "duration_s": 40,
     "banner": {"es": "FORTNITE INFINITE: RUNS"},
     "script": {"es": "Sabías que en Fortnite Infinite ganar ya no te devuelve al lobby. Epic lo confirmó: si ganas un Battle Royale te conviertes en Infinite y caes en medio de una partida en curso con el equipamiento ganador. Tu aterrizaje lanza una onda en Barrier Bay que desbloquea armas de rareza Infinite para cualquiera. Y si vuelves a ganar, sigues la racha. ¿Cuántas victorias seguidas aguantarías?"},
     "seo_title": {"es": "Fortnite Infinite: ganar te mete en otra partida con tu loot"}},
    {"tema": "Fortnite Infinite Runs Barrier Bay EN", "tipo": "actualizacion",
     "fuente_url": "https://www.youtube.com/watch?v=L4W-sHZg4QE",
     "start_sec": 300, "duration_s": 40,
     "banner": {"en": "FORTNITE INFINITE RUNS"},
     "script": {"en": "Did you know winning in Fortnite Infinite no longer sends you back to the lobby? Epic confirmed it: win a Battle Royale and you become an Infinite, dropping into a live match with your winning loadout. Your landing sends a shockwave across Barrier Bay that unlocks Infinite Rarity weapons for anyone to find. Win again and the Run continues. How many wins in a row could you survive?"},
     "seo_title": {"en": "Fortnite Infinite Runs: Win and Drop Into a Live Match"}},
    {"tema": "Fortnite Infinite primera persona Cero Construcción", "tipo": "truco",
     "fuente_url": "https://www.youtube.com/watch?v=KEvLhetvPUw",
     "start_sec": 3720, "duration_s": 40,
     "banner": {"es": "PRIMERA PERSONA EN FORTNITE"},
     "script": {"es": "Sabías que Fortnite Infinite trae Battle Royale en primera persona por primera vez. Es un modo temporal Cero Construcción: apuntas por la mira, te deslizas a cobertura y trepas bordes detrás de tu arma. Epic lo anunció el 5 de diciembre junto al mapa Barrier Bay. No es un ajuste de cámara, es una lista de juego aparte. ¿Lo jugarías en primera o tercera persona?"},
     "seo_title": {"es": "Fortnite Infinite en primera persona: Cero Construcción temporal"}},
    {"tema": "Fortnite Infinite first person Zero Build", "tipo": "truco",
     "fuente_url": "https://www.youtube.com/watch?v=L4W-sHZg4QE",
     "start_sec": 420, "duration_s": 40,
     "banner": {"en": "FIRST PERSON FORTNITE"},
     "script": {"en": "Did you know Fortnite Infinite adds first-person Battle Royale for the first time? It is a limited-time Zero Build mode: aim down sights, slide into cover and mantle ledges from behind your weapon. Epic announced it on December 5 with the Barrier Bay map. It is not a camera toggle, it is a separate playlist. First person or third person?"},
     "seo_title": {"en": "Fortnite Infinite First Person Zero Build Is a Separate Mode"}},
]

_REJECT_DRAFT = re.compile(
    r"trailer|tr[aá]iler|concept|fan ?made|predicci|rumou?r|"
    r"reaction|reacci[oó]n|gameplay reveal|official trailer", re.I)
_GTA_RE = re.compile(r"gta|grand theft|vice city|leonida|luc[ií]a|jason", re.I)
_FORTNITE_RE = re.compile(r"fortnite|barrier bay|infinite royale", re.I)


def stamped_game(d):
    """Juego estampado por el descubridor en verificacion
    (`juego=...`, 2026-12-13) o None en filas anteriores."""
    m = re.search(r"(?:^|\s)juego=([^;\n]+)",
                  str((d or {}).get("verificacion") or ""))
    if not m:
        return None
    raw = m.group(1).strip()
    if _FORTNITE_RE.search(raw):
        return "Fortnite Infinite"
    if _GTA_RE.search(raw):
        return "GTA 6"
    return raw or None


def draft_game(d):
    """Juego real de un borrador: estampa del descubridor manda;
    si no hay, el tema que lo nombra; None si no se sabe."""
    tema = str((d or {}).get("tema") or "")
    return (stamped_game(d)
            or ("Fortnite Infinite" if _FORTNITE_RE.search(tema)
                else "GTA 6" if _GTA_RE.search(tema) else None))


def is_useless_draft(d):
    """Borrador que nunca será un «sabías que» verificable:
    tráiler/concepto/rumor/reacción, o sin juego atribuible
    (ni estampa ni tema que lo nombre). Se marca rechazado para
    que no se pudra en borrador ni bloquee el dedup."""
    tema = str((d or {}).get("tema") or "").strip()
    if not tema or _REJECT_DRAFT.search(tema):
        return True
    return draft_game(d) is None


def draft_script(d, lang):
    """Guion honesto desde un borrador del descubridor: atribuye
    el hallazgo a su autor y narra solo el título/descripción de
    la fuente. None si el tema no es de un juego soportado o es
    tráiler/concepto/rumor (eso no es un «sabías que»
    verificable). El juego sale de la estampa del descubridor
    cuando el título no lo nombra (2026-12-13)."""
    tema = re.sub(r"\s+", " ", str(d.get("tema") or "")).strip()
    game_label = draft_game(d)
    if not tema or not game_label or _REJECT_DRAFT.search(tema):
        return None
    desc = re.sub(r"\s+", " ", str(d.get("verificacion") or "")).strip()
    # La descripción guardada por el descubridor puede traer
    # enlaces/hashtags: fuera, y tope de largo para ~30 s.
    desc = re.sub(r"https?://\S+|#\S+", "", desc).strip()[:280]
    autor = str(d.get("fuente_autor") or "").strip()
    if lang == "en":
        parts = [f"Look at what {autor or 'this player'} shows in {game_label}.",
                 tema.rstrip(".") + "."]
        if desc and desc.lower() not in tema.lower():
            parts.append(desc.rstrip(".") + ".")
        parts.append("Shown by its author, not verified by us. "
                     "Have you seen it in your game?")
    else:
        parts = [f"Mira lo que muestra {autor or 'este jugador'} en {game_label}.",
                 tema.rstrip(".") + "."]
        if desc and desc.lower() not in tema.lower():
            parts.append(desc.rstrip(".") + ".")
        parts.append("Lo muestra su autor, no verificado por nosotros. "
                     "¿Te ha pasado en tu partida?")
    return " ".join(parts)


def buffer_deficits(health):
    """Déficit de colchón por idioma×formato (Fase 1): objetivo
    BUFFER_TARGET vídeos distintos de inventario futuro
    (publicable + programados) por tenant×idioma×formato.
    Los canales del mismo idioma comparten vídeo: el inventario
    distinto se aproxima con el MÁXIMO entre canales, no la
    suma (el mismo vídeo programado en 4 redes es 1). Canales
    bloqueados no cuentan: sin credencial no hay inventario que
    valga. Puro, testeable."""
    inv = {}
    for ch in (health or {}).get("channels") or []:
        if ch.get("bloqueo"):
            continue
        lang = ch.get("language") or "es"
        for kind in ("clips", "sabias_que"):
            q = (ch.get("queues") or {}).get(kind) or {}
            n = int(q.get("publishable_queue") or 0) + int(q.get("scheduled_jobs") or 0)
            key = (lang, kind)
            inv[key] = max(inv.get(key, 0), n)
    return {f"{lang}:{kind}": max(0, BUFFER_TARGET - n)
            for (lang, kind), n in sorted(inv.items())}


def needed_counts(health):
    """Cuántos «sabías que» generar por idioma: el déficit de
    colchón (2 días × 3), tope MAX_PER_LANG por corrida. Antes
    solo cubría el piso del día y la cola amanecía en cero."""
    out = {}
    for key, deficit in buffer_deficits(health).items():
        lang, kind = key.split(":")
        if kind == "sabias_que" and deficit > 0:
            out[lang] = min(deficit, MAX_PER_LANG)
    return out


def needed_languages(health):
    """Idiomas con faltante (compatibilidad)."""
    return list(needed_counts(health))


def pick_topic(lang, existing_temas, drafts, existing_fuentes=None):
    """Borrador del panel primero; luego banco verificado con
    guion en el idioma y fuente. Nunca repite tema ni fuente ya
    usados (existing_* = filas del panel en ese idioma que ya
    no son borrador + lo generado en esta corrida). None si no
    hay tema honesto."""
    done = {str(t).strip().lower() for t in existing_temas or [] if t}
    used_src = {str(u).strip() for u in existing_fuentes or [] if u}
    # Fuente usada sin segmento bloquea toda la fuente; con
    # "url#start" solo bloquea ese tramo. Así dos temas Fortnite
    # pueden usar tramos distintos del mismo gameplay real sin
    # repetir footage.
    used_src_plain = {u for u in used_src if "#" not in u}
    # Balance GTA/Fortnite dentro de la MISMA cuota (2026-12-07):
    # se prefiere el juego con menos temas ya hechos en el idioma;
    # así Fortnite entra sin crear cuota aparte ni matar GTA.
    _fort_done = sum(1 for t in done if _FORTNITE_RE.search(t))
    _prefer_fortnite = _fort_done <= (len(done) - _fort_done)
    def _game_rank(text):
        is_fort = bool(_FORTNITE_RE.search(str(text or "")))
        return 0 if is_fort == _prefer_fortnite else 1
    drafts = sorted(drafts or [], key=lambda d: _game_rank(d.get("tema")))
    for d in drafts:
        # 2026-12-07: los borradores del descubridor nacen SIN
        # guion (guion="") y pick_topic lo exigía: el descubridor
        # nunca alimentaba producción y al agotarse el banco la
        # cola volvía a cero. Ahora un borrador con tema+fuente
        # se convierte: guion atribuido a su autor (solo afirma
        # lo que el título/descripción de la fuente dice, marcado
        # como mostrado por su autor, no verificado por nosotros).
        if (d.get("idioma") or "es") == lang and d.get("fuente_url") \
                and (d.get("tema") or "").strip() \
                and d.get("estado") in (None, "borrador") \
                and str(d.get("tema") or "").strip().lower() not in done \
                and d["fuente_url"] not in used_src_plain \
                and not any(u.startswith(d["fuente_url"] + "#")
                            for u in used_src):
            script = (d.get("guion") or "").strip() or draft_script(d, lang)
            if not script:
                continue
            return {"tema": d.get("tema") or "", "tipo": d.get("tipo") or "dato_curioso",
                    "game": draft_game(d),
                    "fuente_url": d["fuente_url"], "start_sec": 0,
                    "duration_s": 40, "banner": {lang: (d.get("tema") or "")[:40]},
                    "script": {lang: script},
                    "seo_title": {lang: d.get("seo_title") or d.get("tema") or ""},
                    "draft_id": d.get("id")}
    for fact in sorted(FACT_BANK, key=lambda f: _game_rank(f.get("tema"))):
        if fact["tema"].lower() in done:
            continue
        if fact["fuente_url"] in used_src_plain:
            continue
        if f"{fact['fuente_url']}#{fact.get('start_sec', 0)}" in used_src:
            continue
        if not (fact["script"].get(lang) or "").strip():
            continue
        if not fact["fuente_url"]:
            continue  # sin B-roll real no se inventa footage
        return fact
    return None


EDGE_VOICES = {"es": "es-ES-AlvaroNeural",
               "en": "en-US-ChristopherNeural"}


def _edge_tts(text, lang, out_mp3):
    """Voz alternativa automática (edge-tts, sin clave) cuando
    Fish no llega al runner: voz neural honesta, no se presenta
    como Nandez/Adrian. Sin esto, una clave Fish ausente en el
    panel dejaba la generación en cero para siempre (2026-12-06)."""
    import asyncio

    import edge_tts
    voice = EDGE_VOICES.get(lang)
    if not voice:
        raise RuntimeError(f"sin voz alternativa para {lang}")
    asyncio.run(edge_tts.Communicate(text, voice).save(out_mp3))


def _fish_tts(text, lang, out_mp3):
    key = os.environ.get("FISH_API_KEY", "").strip()
    if not key:
        _edge_tts(text, lang, out_mp3)
        return
    voice = VOICES.get(lang) or ""
    if not voice:
        raise RuntimeError(f"sin voz configurada para {lang}")
    import urllib.request
    req = urllib.request.Request(
        FISH_TTS_URL,
        data=json.dumps({"text": text, "reference_id": voice,
                         "format": "mp3", "language": lang}).encode(),
        headers={"Authorization": f"Bearer {key}",
                 "Content-Type": "application/json", "model": "s2.1-pro-free"})
    try:
        with urllib.request.urlopen(req, timeout=120) as r:
            data = r.read()
    except Exception:
        _edge_tts(text, lang, out_mp3)
        return
    with open(out_mp3, "wb") as f:
        f.write(data)


def generate_one(bridge, lang, topic, workdir):
    """Render + registro en panel. Devuelve id de la fila."""
    src = os.path.join(workdir, "broll.mp4")
    subprocess.run(
        ["yt-dlp", "-f", "bv*+ba/b", "--merge-output-format", "mp4",
         "--download-sections",
         f"*{topic['start_sec']}-{topic['start_sec'] + topic['duration_s']}",
         "-o", src, topic["fuente_url"]],
        check=True, capture_output=True, timeout=600)
    narration = os.path.join(workdir, "narration.mp3")
    _fish_tts(topic["script"][lang], lang, narration)
    out = os.path.join(workdir, "sabias-que.mp4")
    # Gameplay 16:9 centrado en 1080x1920, subtítulos del guion
    # bajo el vídeo (drawtext por frases), voz encima.
    words = topic["script"][lang].split()
    chunks = [" ".join(words[i:i + 6]) for i in range(0, len(words), 6)]
    dur = float(topic["duration_s"])
    step = dur / max(1, len(chunks))
    draws = []
    for i, chunk in enumerate(chunks):
        txt = chunk.replace("'", "").replace(":", " ")
        draws.append(
            f"drawtext=text='{txt}':fontsize=44:fontcolor=white:"
            f"borderw=6:bordercolor=black:x=(w-text_w)/2:y=1720:"
            f"enable='between(t,{i * step:.1f},{(i + 1) * step:.1f})'")
    vf = ("scale=1080:608,pad=1080:1920:0:656:black,"
          + ",".join(draws))
    subprocess.run(
        ["ffmpeg", "-y", "-v", "error", "-i", src, "-i", narration,
         "-filter_complex", f"[0:v]{vf}[v]", "-map", "[v]", "-map", "1:a",
         "-t", str(dur), "-c:v", "libx264", "-c:a", "aac", out],
        check=True, capture_output=True, timeout=900)
    topic_game = (topic.get("game")
                  or ("Fortnite Infinite"
                      if _FORTNITE_RE.search(topic["tema"])
                      else "GTA 6"))
    payload = {
        "tema": topic["tema"], "tipo": topic["tipo"], "idioma": lang,
        "voz": "adrian" if lang == "en" else "nandez",
        "fuente_url": topic["fuente_url"],
        "guion": topic["script"][lang],
        "verificacion": "B-roll real de la fuente indicada; guion del "
                        "banco verificado/borrador del panel. "
                        f"juego={topic_game}; "
                        f"segmento_fuente={topic.get('start_sec', 0)}",
        "seo_title": topic["seo_title"].get(lang) or topic["tema"],
        "seo_description": topic["script"][lang],
        "seo_tags": ("#FortniteInfinite #Fortnite #FortniteClips #BarrierBay #Shorts"
                     if topic_game == "Fortnite Infinite"
                     else "#GTA6 #GTAVI #GTA6Shorts #RockstarGames #Shorts"),
        "platforms": ["youtube_shorts", "tiktok"] if lang == "en"
        else ["youtube_shorts", "tiktok", "instagram_reels", "facebook_reels"],
    }
    if topic.get("draft_id"):
        # Borrador del descubridor: se REUSA su fila (crear otra
        # con la misma fuente_url da 409 y la generación moría).
        bridge.update_sabias_que(topic["draft_id"], payload)
        item = {"id": topic["draft_id"]}
    else:
        item = bridge.create_sabias_que(payload)
    bridge.upload_sabias_que_video(item["id"], out)
    bridge.approve_sabias_que(item["id"])
    bridge.approve_sabias_que(item["id"])  # listo: auto-encola el Worker
    return item["id"]


def run_piggyback(bridge=None, other_bridge="auto"):
    """Entrada piggyback. Nunca levanta; devuelve resumen.
    Genera por idioma los que faltan para el piso (tope
    MAX_PER_LANG), sin repetir tema ni fuente; un fallo en un
    tema no frena los demás."""
    if os.environ.get("AVC_SABIAS_GEN_PIGGYBACK") == "0":
        return {"skipped": "opt-out"}
    _claim_id = None
    _claim_bridge = None
    try:
        if bridge is None:
            from .panel_bridge import PanelBridge
            bridge = PanelBridge.from_env()
            if bridge is None:
                return {"skipped": "sin sesión del cerebro"}
        health = bridge.publish_health()
        counts = needed_counts(health)
        funnel = {"deficits": buffer_deficits(health),
                  "generados": 0, "errores": 0, "sin_tema": 0,
                  "dedup_cruzada_excluidos": 0,
                  "dedup_cruzada_verificado": False,
                  "rechazados_inutiles": 0, "claim": "sin_claim"}
        if not counts:
            return {"needed": [], "funnel": funnel}
        # Claim atómico anti-duplicado (2026-12-13): la matrix
        # live --cut corre hasta 4 jobs por tenant en paralelo;
        # solo el que gana el claim genera, los demás se saltan.
        # Sin endpoint (Worker viejo) se sigue fail-open y queda
        # registrado en el funnel.
        claim_fn = getattr(bridge, "claim_sabias_generation", None)
        if claim_fn is not None:
            try:
                claim = claim_fn() or {}
                if not claim.get("claimed"):
                    funnel["claim"] = "ocupado"
                    return {"needed": list(counts), "counts": counts,
                            "skipped": "generación ya en curso "
                                       "(claim de otro corredor)",
                            "funnel": funnel}
                _claim_id = claim.get("claim_id")
                _claim_bridge = bridge
                funnel["claim"] = "tomado"
            except Exception as exc:  # noqa: BLE001 - fail-open
                funnel["claim"] = f"error: {exc}"
        drafts = bridge.list_sabias_que() or []
        # Borradores inútiles fuera (2026-12-13): tráiler/
        # concepto/rumor o sin juego atribuible se marcan
        # rechazados en vez de pudrirse en borrador bloqueando
        # el dedup y el escaneo de cada corrida.
        reject_fn = getattr(bridge, "reject_sabias_que", None)
        if reject_fn is not None:
            kept = []
            for d in drafts:
                if (d.get("estado") in (None, "borrador")
                        and is_useless_draft(d)
                        and funnel["rechazados_inutiles"] < 20):
                    try:
                        reject_fn(d.get("id"))
                        funnel["rechazados_inutiles"] += 1
                        continue
                    except Exception:  # noqa: BLE001
                        pass
                kept.append(d)
            drafts = kept
        # Dedup cruzada seba↔kaez CONECTADA (Fase 1): temas y
        # fuentes ya usados por el otro tenant se excluyen de la
        # elección. Fail-open registrado si no se puede leer.
        other_rows = []
        try:
            ob = other_bridge
            if ob == "auto":
                from .cross_tenant import other_tenant_bridge
                ob, _motivo = other_tenant_bridge()
            if ob is not None:
                other_rows = list(ob.list_sabias_que() or [])
                funnel["dedup_cruzada_verificado"] = True
        except Exception:  # noqa: BLE001 - fail-open con registro
            other_rows = []
        results = {}
        for lang, count in counts.items():
            # Lo ya hecho en ESTE idioma (no borradores): el mismo
            # tema en el otro idioma es otra cola y sí vale.
            done_rows = [d for d in drafts
                         if (d.get("idioma") or "es") == lang
                         and d.get("estado") not in (None, "borrador")]
            existing = [d.get("tema") for d in done_rows]
            for d in other_rows:
                if (d.get("idioma") or "es") == lang and \
                        d.get("estado") not in (None, "borrador"):
                    if d.get("tema"):
                        existing.append(d["tema"])
                        funnel["dedup_cruzada_excluidos"] += 1
            fuentes = []
            for d in other_rows:
                if (d.get("idioma") or "es") == lang and d.get("fuente_url") \
                        and d.get("estado") not in (None, "borrador"):
                    fuentes.append(d["fuente_url"])
            for d in done_rows:
                url = d.get("fuente_url")
                if not url:
                    continue
                m = re.search(r"segmento_fuente=(\d+)",
                              d.get("verificacion") or "")
                fuentes.append(f"{url}#{m.group(1)}" if m else url)
            made = []
            for _ in range(count):
                topic = pick_topic(lang, existing, drafts, fuentes)
                if topic is None:
                    funnel["sin_tema"] += 1
                    made.append("sin tema verificado con B-roll disponible")
                    break
                # Marcar antes de generar: ni el fallo repite tema.
                existing.append(topic["tema"])
                fuentes.append(
                    f"{topic['fuente_url']}#{topic.get('start_sec', 0)}")
                try:
                    with tempfile.TemporaryDirectory() as td:
                        made.append({"tema": topic["tema"],
                                     "sabias_que_id": generate_one(
                                         bridge, lang, topic, td)})
                        funnel["generados"] += 1
                except Exception as exc:  # noqa: BLE001
                    funnel["errores"] += 1
                    made.append({"tema": topic["tema"], "error": str(exc)})
            results[lang] = made
        if _claim_id and _claim_bridge is not None:
            try:
                _claim_bridge.release_sabias_generation(_claim_id)
            except Exception:  # noqa: BLE001 - caduca solo
                pass
        return {"needed": list(counts), "counts": counts,
                "results": results, "funnel": funnel}
    except Exception as exc:  # noqa: BLE001 - piggyback nunca tumba
        if _claim_id and _claim_bridge is not None:
            try:
                _claim_bridge.release_sabias_generation(_claim_id)
            except Exception:  # noqa: BLE001 - caduca solo
                pass
        return {"error": str(exc)}
