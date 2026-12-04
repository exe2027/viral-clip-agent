#!/usr/bin/env python3
"""Clasificador de tipos de vídeo para "sabías que" (2026-11-30).

Fuente única del diseño: ``~/workspace/ejemplo-livogg/
CLASIFICACION-LLUVIA-IDEAS.md`` (lluvia de ideas aprobada por el
usuario, 10 tipos). El clasificador alimenta la cola de
"sabías que" del panel (``panel-backend/SABIAS-QUE.md``,
migración 0046): cada candidato sale con tipo, formato, idioma,
puntaje y las respuestas a las preguntas fijas.

Cómo funciona, en tres capas (como el puntaje de viralidad que
ya tiene el cerebro: ninguna señal decide sola):

1. **Reglas (señales).** Cada tipo puntúa 0-100 sumando audio
   (palabras clave ES/EN en la transcripción, máx. 40) + imagen
   (señales visuales nombradas que aporta quien llama, máx. 45)
   + chat (ráfagas de palabras clave cerca del pico, máx. 15).
2. **Juez Gemini (VQA).** Si nadie llega a 70, o el primero no
   le saca 15 puntos al segundo, decide Gemini con las preguntas
   fijas del tipo — del vídeo SOLO, sin el streamer — a partir
   de la transcripción, las señales visuales y el resumen del
   chat. Sin juez (sin clave, error de red, JSON inválido), el
   fallback es el mejor por reglas si llega a 70, si no clip
   normal: el clasificador nunca tumba una corrida por falta de
   LLM.
3. **Formato.** Se decide DESPUÉS del tipo, con las respuestas
   a las preguntas fijas, no con la descripción libre del vídeo:
   hecho concreto + verificable + visible + sin webcam ->
   "sabías que"; webcam/reacción como centro -> clip normal;
   chiste sin hecho -> meme; hecho falso (IA/fan-made) -> mito
   desmentido (nunca se presenta como real) o no se hace.

Reglas duras del usuario que el clasificador NO puede romper:

- El guion solo dice lo que se ve: si el hecho no se ve en el
  footage, el vídeo no se hace (``hecho_verificable`` False).
- Clips y "sabías que" NO compiten en puntaje: el clasificador
  solo dice qué es cada candidato; las colas son separadas en el
  panel (SABIAS-QUE.md, "Separación de colas").
- Publicación automática (orden del usuario 2026-11-30 13:02,
  reemplaza la regla del 09:14 del sí por pieza): un "sabías
  que" verificado plano por plano y en estado `listo` se
  publica SOLO, sin esperar su sí por pieza. La cola propia
  por idioma y la verificación siguen vigentes. El clasificador
  NO publica: solo crea BORRADORES en el panel (nunca encola;
  encolar/publicar es cosa del panel, que decide desde `listo`
  con su propio ciclo). El cambio del ciclo del panel para
  auto-encolar desde `listo` es un pendiente aparte (ver
  CLASIFICADOR.md): el diseño SABIAS-QUE.md todavía dice que
  el Worker nunca auto-encola.

Tipos (10, como la lluvia de ideas). Los 8 primeros pueden ser
"sabías que"; ``meme`` y ``clip_normal`` son formatos, no tipos
de "sabías que" (no tienen ``tipo`` en el panel):

    bug_glitch, tutorial, easter_egg, dato_curioso, secreto,
    truco, claves_codigos, actualizacion, meme, clip_normal

``claves_codigos`` no existe en el CHECK de ``sabias_que.tipo``
del panel: para el panel se mapea a ``secreto`` (un código que
abre algo ES un secreto; el búnker 085355 es el ejemplo
canónico: secreto/clave). Ver ``TIPO_PANEL``.

Evidencia de entrada (``classify(evidencia)``): un dict con

    transcript: str   transcripción del audio del vídeo (para un
                      Short viral: título + descripción; para un
                      directo/VOD: la transcripción del segmento)
    texto_pantalla: str  texto quemado legible en el vídeo
                      (rótulos, píldoras, notas) — entra en el
                      mismo saco de palabras clave que la
                      transcripción
    visual: dict[str, bool]  señales visuales nombradas (ver
                      SENALES_IMAGEN); las aporta quien llama
                      (Gemini VQA, detector de movimiento, OCR)
    chat: list[str]   mensajes del chat cerca del pico
    has_webcam: bool  hay webcam/reacción del creador como
                      centro del contenido
    ai: dict[str, bool]   señales de IA/fan-made (ver
                      SENALES_IA)
    real: dict[str, bool] señales de vídeo real (ver
                      SENALES_REAL)
    idioma: "es" | "en" | None  (si no se pasa, se detecta)

Sin dependencias nuevas, sin red salvo el juez Gemini (que ya
existe en ``clipagent/llm.py``). Solo stdlib.
"""

from __future__ import annotations

import json
import re
import unicodedata

# Umbrales de la tabla de decisión (lluvia de ideas).
UMBRAL_TIPO = 70
MARGEN_MINIMO = 15

# Pesos por capa (máximos): audio 40 + imagen 45 + chat 15 = 100.
MAX_AUDIO = 40
MAX_IMAGEN = 45
MAX_CHAT = 15
# Cada punto de peso de palabra clave vale 4 puntos de audio
# (10 puntos de peso -> tope de 40).
PESO_AUDIO_X = 4

TIPOS = (
    "bug_glitch",
    "tutorial",
    "easter_egg",
    "dato_curioso",
    "secreto",
    "truco",
    "claves_codigos",
    "actualizacion",
    "meme",
    "clip_normal",
    "noticia",
)

# Tipos que pueden ser "sabías que" (tienen hecho explicable).
TIPOS_SABIAS_QUE = (
    "bug_glitch",
    "tutorial",
    "easter_egg",
    "dato_curioso",
    "secreto",
    "truco",
    "claves_codigos",
    "actualizacion",
)

# Tipo del panel (CHECK de sabias_que.tipo, migración 0046) por
# tipo del clasificador. ``claves_codigos`` no existe en el panel:
# se mapea a ``secreto``. ``meme`` / ``clip_normal`` no son
# "sabías que" y no tienen tipo de panel (None).
TIPO_PANEL = {
    "bug_glitch": "bug_glitch",
    "tutorial": "tutorial",
    "easter_egg": "easter_egg",
    "dato_curioso": "dato_curioso",
    "secreto": "secreto",
    "truco": "truco",
    "claves_codigos": "secreto",
    "actualizacion": "actualizacion",
    "meme": None,
    "clip_normal": None,
    "noticia": None,
}

FORMATOS = ("sabias_que", "clip", "meme", "mito", "clip_noticia")

# Formato clip de noticia (2026-12-04, orden del usuario): el
# influencer habla y muestra la noticia en su directo; se muestra
# SU clip con SU voz, sin narración Nandez/Adrian. Layout:
# banda superior decorada con el título, vídeo original centrado
# sin recortar al influencer ni lo que enseña, banda inferior
# decorada a juego con subtítulos palabra por palabra.
LAYOUT_CLIP_NOTICIA = {
    "formato": "clip_noticia",
    "narracion": None,
    "voz": "original_influencer",
    "banda_superior": "decorada_titulo",
    "video": "original_centrado_sin_recorte",
    "banda_inferior": "decorada_subtitulos",
}

# Voz por idioma (SABIAS-QUE.md): ES -> Nandez, EN -> Adrian.
VOZ_POR_IDIOMA = {"es": "nandez", "en": "adrian"}


# ---------------------------------------------------------------------------
# Señales en audio: (palabra clave, peso) por tipo, ES + EN.
# La lluvia de ideas es la fuente; aquí solo se les pone peso:
# 3 = marca del tipo, 2 = señal fuerte, 1 = señal débil.
# ---------------------------------------------------------------------------

PALABRAS_CLAVE = {
    "bug_glitch": [
        ("glitch", 3), ("bug", 2), ("se bugueo", 3),
        ("salio volando", 3), ("sale disparado", 3), ("vuela", 2),
        ("fisica rota", 3), ("fisica", 2), ("sin rampa", 2),
        ("sin explosion", 2), ("se rompio", 2), ("no funciona", 2),
        ("se quedo pegado", 2), ("atraveso", 2), ("que paso", 1),
        ("bugged", 2), ("broken", 2), ("flew off", 3),
        ("clipped through", 3), ("physics broke", 3),
        ("what happened", 1), ("wtf", 2),
    ],
    "tutorial": [
        ("primero", 2), ("despues", 2), ("paso a paso", 3),
        ("como hacer", 3), ("como conseguir", 3), ("vas a", 1),
        ("tienes que", 2), ("aprieta", 2), ("manten", 2),
        ("asi se hace", 3), ("te enseño", 3),
        ("first", 2), ("then", 1), ("step by step", 3),
        ("how to", 3), ("how to get", 3), ("press", 2),
        ("hold", 2), ("you need to", 2), ("here's how", 3),
    ],
    "easter_egg": [
        ("secreto", 2), ("escondido", 3), ("oculto", 3),
        ("nadie lo sabia", 3), ("easter egg", 3),
        ("referencia a", 3), ("esta escondido en", 3),
        ("lo encontre", 2),
        ("secret", 2), ("hidden", 3), ("nobody knew", 3),
        ("reference to", 3), ("found it", 2), ("hidden in", 3),
    ],
    "dato_curioso": [
        ("sabias que", 3), ("dato curioso", 3), ("en realidad", 2),
        ("resulta que", 2), ("el juego tiene", 2), ("hay mas de", 2),
        ("no muere", 2), ("nunca", 1), ("siempre", 1),
        ("did you know", 3), ("fun fact", 3), ("actually", 2),
        ("the game has", 2), ("there are", 1), ("never dies", 2),
    ],
    "secreto": [
        ("lugar secreto", 3), ("nadie conoce", 3),
        ("puedes entrar", 3), ("hay una puerta", 3),
        ("codigo", 2), ("ubicacion secreta", 3),
        ("secret location", 3), ("nobody knows", 3),
        ("you can enter", 3), ("there's a door", 3),
        ("code", 2), ("secret place", 3),
    ],
    "truco": [
        ("truco", 3), ("asi ganas", 3), ("dinero facil", 3),
        ("farmeo", 2), ("consigue", 2), ("aprovecha", 2),
        ("metodo", 2), ("infinitos", 2),
        ("trick", 3), ("easy money", 3), ("farm", 2),
        ("how to get", 2), ("exploit", 2), ("method", 2),
        ("infinite", 2),
    ],
    "claves_codigos": [
        ("codigo", 3), ("clave", 2), ("la clave es", 3),
        ("marca el", 2), ("codigo secreto", 3),
        ("combinacion", 2), ("contraseña", 2),
        ("keycode", 3), ("the code is", 3), ("enter", 1),
        ("combination", 2), ("password", 2),
    ],
    "actualizacion": [
        ("actualizacion", 3), ("parche", 3),
        ("nueva actualizacion", 3), ("arreglos", 2),
        ("cambios", 1), ("rockstar arreglo", 3),
        ("version", 2), ("notas del parche", 3),
        ("update", 3), ("patch", 3), ("new update", 3),
        ("fixes", 2), ("changes", 1), ("rockstar fixed", 3),
        ("patch notes", 3), ("title update", 3),
    ],
    "meme": [
        ("no mames", 3), ("que es esto", 2), ("pobrecito", 2),
        ("pov", 2), ("bro", 2),
        ("laughter", 1), ("oh no", 2), ("what is this", 2),
        ("trending audio", 1),
    ],
    "clip_normal": [
        ("que es esto", 2), ("mira eso", 2), ("pobrecito", 2),
        ("oh no", 2), ("what", 1), ("look at that", 2),
    ],
    "noticia": [
        ("me han enviado", 3), ("me enviaron", 3), ("regalo", 2),
        ("solo hay", 3), ("en el mundo", 2), ("edicion", 2),
        ("unboxing", 3), ("rockstar me", 3), ("they sent me", 3),
        ("only", 1), ("in the world", 2), ("gift", 2),
    ],
}

# ---------------------------------------------------------------------------
# Señales en imagen: (nombre, peso) por tipo. Las aporta quien
# llama (VQA de Gemini, detector de movimiento, OCR): el
# clasificador no ve fotogramas, puntúa lo que le dicen.
# ---------------------------------------------------------------------------

SENALES_IMAGEN = {
    "bug_glitch": [
        ("movimiento_imposible", 15),
        ("atraviesa_solido", 15),
        ("objeto_pegado", 12),
        ("caida_anomala", 12),
        ("teletransporte", 12),
        ("resultado_imposible", 12),
        ("hud_normal", 3),
    ],
    "tutorial": [
        ("pasos_ordenados", 15),
        ("pasos_numerados", 12),
        ("prompts_botones", 10),
        ("ubicacion_senalada", 10),
        ("repeticion_mismo_resultado", 12),
    ],
    "easter_egg": [
        ("objeto_escondido", 15),
        ("lugar_apartado", 12),
        ("referencia_reconocible", 12),
        ("sin_ventaja", 8),
        ("texto_mundo_legible", 8),
    ],
    "dato_curioso": [
        ("hecho_visible", 15),
        ("hecho_repetido", 10),
        ("comparacion_antes_despues", 10),
        ("captura_oficial", 12),
        ("cifra_hud", 10),
    ],
    "secreto": [
        ("puerta_oculta", 15),
        ("interior_no_mision", 12),
        ("como_entrar_visible", 12),
        ("ubicacion_mostrada", 10),
    ],
    "truco": [
        ("accion_repetible", 15),
        ("hud_dinero_sube", 15),
        ("resultado_acumula", 12),
    ],
    "claves_codigos": [
        ("codigo_visible", 15),
        ("digitos_marcados", 12),
        ("codigo_completo", 10),
        ("puerta_se_abre", 12),
    ],
    "actualizacion": [
        ("notas_oficiales", 15),
        ("numero_version", 12),
        ("cantidad_arreglos", 12),
        ("gameplay_ilustra", 8),
    ],
    "meme": [
        ("dos_escenas_yuxtapuestas", 15),
        ("texto_chiste", 12),
        ("reaccion_centro", 12),
        ("gag_inmediato", 10),
    ],
    "clip_normal": [
        ("gameplay_continuo", 15),
        ("webcam_visible", 12),
        ("momento_concreto", 10),
        ("sin_rotulos_explicativos", 8),
    ],
    "noticia": [
        ("influencer_hablando_camara", 15),
        ("objeto_noticia_visible", 15),
        ("sin_gameplay", 10),
        ("momento_concreto", 10),
    ],
}

# ---------------------------------------------------------------------------
# Señales en chat: (palabra clave, peso) por tipo. Se cuentan
# sobre los mensajes cerca del pico (ya normalizados).
# ---------------------------------------------------------------------------

PALABRAS_CHAT = {
    "bug_glitch": [("wtf", 3), ("bug", 3), ("glitch", 3),
                   ("clip", 2), ("que fue eso", 2)],
    "tutorial": [("como se hace", 3), ("donde es", 2),
                 ("que boton", 3), ("tutorial", 3),
                 ("how to", 3)],
    "easter_egg": [("easter egg", 3), ("referencia", 2),
                   ("lo encontraron", 2)],
    "dato_curioso": [("no sabia", 2), ("en serio", 2),
                     ("dato", 2)],
    "secreto": [("donde es", 2), ("ubicacion", 3),
                ("como se entra", 3), ("secreto", 3)],
    "truco": [("truco", 3), ("dinero", 2), ("como se hace", 2),
              ("lo voy a probar", 2)],
    "claves_codigos": [("codigo", 3), ("cual es el codigo", 3),
                       ("anoten", 2), ("no funciona", 2),
                       ("lo probe", 2)],
    "actualizacion": [("parche", 3), ("actualizacion", 3),
                      ("arreglaron", 2), ("ya salio", 2)],
    "meme": [("jajaja", 3), ("xd", 3), ("me muero", 2)],
    "clip_normal": [("clip", 2), ("clipealo", 2)],
    "noticia": [("noticia", 3), ("regalo", 2), ("unboxing", 3)],
}

# ---------------------------------------------------------------------------
# Preguntas fijas por tipo (lluvia de ideas). El juez Gemini las
# responde del vídeo SOLO, sin el streamer. Sin estas preguntas
# el modelo describe pero no razona (caso de la jeringa: con
# preguntas, la jeringa de Lucía mamada se resuelve como gag,
# no como mecánica).
# ---------------------------------------------------------------------------

PREGUNTAS = {
    "bug_glitch": [
        ("q_movimiento", "¿Algún objeto o personaje se mueve de "
         "una forma físicamente imposible sin causa visible "
         "(rampa, explosión, choque)?"),
        ("q_atraviesa", "¿Algo atraviesa un objeto sólido o queda "
         "pegado/flotando?"),
        ("q_repite", "¿El hecho se repite en un segundo plano del "
         "mismo vídeo o en otro vídeo del mismo suceso?"),
        ("q_pasos", "¿Alguien enseña pasos para provocarlo, o pasó "
         "por accidente?"),
    ],
    "tutorial": [
        ("q_pasos", "¿El vídeo muestra una secuencia de pasos en "
         "orden, con un resultado al final?"),
        ("q_exactos", "¿Se ve el botón, el lugar o el menú exacto "
         "que hay que usar?"),
        ("q_funciona", "¿La acción se repite o se demuestra que "
         "funciona, o solo se afirma?"),
        ("q_como", "¿El vídeo explica CÓMO, o solo muestra QUÉ "
         "pasó?"),
    ],
    "easter_egg": [
        ("q_escondido", "¿El vídeo muestra un objeto, lugar o "
         "detalle escondido que no forma parte de la misión "
         "principal?"),
        ("q_referencia", "¿Ese detalle es una referencia "
         "reconocible a algo (otro juego, película, historia "
         "real)?"),
        ("q_ventaja", "¿El detalle da alguna ventaja en el juego, "
         "o solo está ahí?"),
        ("q_lugar", "¿Se ve el lugar exacto donde está, o solo se "
         "afirma que existe?"),
    ],
    "dato_curioso": [
        ("q_hecho", "¿El vídeo afirma un hecho concreto (número, "
         "lugar, comportamiento) y lo muestra en pantalla?"),
        ("q_comprobar", "¿Ese hecho se puede comprobar en el juego "
         "o en una fuente oficial?"),
        ("q_opinion", "¿Es un hecho del juego, o solo una opinión "
         "del narrador?"),
        ("q_que_es", "¿El hecho es un secreto escondido (easter "
         "egg), un fallo (glitch) o un dato del mundo?"),
    ],
    "secreto": [
        ("q_acceso", "¿El vídeo muestra un lugar o contenido real "
         "del juego al que se accede de una forma no obvia?"),
        ("q_entrar", "¿Se ve cómo se entra o se llega, o solo se "
         "afirma que existe?"),
        ("q_da_acceso", "¿Ese lugar da acceso a algo (interior, "
         "objeto, zona), o solo es una referencia decorativa?"),
        ("q_existe", "¿Se puede verificar que ese lugar existe en "
         "el juego?"),
    ],
    "truco": [
        ("q_repetible", "¿El vídeo muestra una acción repetible "
         "con un resultado visible en el HUD (dinero, objetos)?"),
        ("q_reglas", "¿La acción funciona dentro de las reglas "
         "del juego, o explota un fallo?"),
        ("q_suerte", "¿El resultado se repite, o fue suerte de una "
         "sola vez?"),
        ("q_hoy", "¿Se puede verificar que el truco funciona hoy, "
         "o puede estar parcheado?"),
    ],
    "claves_codigos": [
        ("q_codigo_visible", "¿Se ve el código completo en "
         "pantalla (teclado, píldora, cartel) o solo se dice de "
         "palabra?"),
        ("q_marcar", "¿Se ve al jugador marcar el código y qué "
         "pasa después (se abre algo)?"),
        ("q_entero", "¿El código se muestra entero, o faltan "
         "dígitos?"),
        ("q_funciona", "¿El vídeo demuestra que el código "
         "funciona, o solo lo muestra?"),
    ],
    "actualizacion": [
        ("q_version", "¿El vídeo cita un número de versión y una "
         "fecha de parche?"),
        ("q_notas", "¿Los arreglos que narra están en las notas "
         "oficiales de Rockstar?"),
        ("q_cuantos", "¿Cuántos arreglos hay en total, contados en "
         "las notas?"),
        ("q_nuevo", "¿El parche añade contenido nuevo (misiones, "
         "coches, modos) o solo arregla?"),
    ],
    "meme": [
        ("q_explica", "¿El vídeo explica algo, o solo muestra un "
         "chiste?"),
        ("q_compara", "¿El chiste depende de comparar dos escenas, "
         "o de una reacción?"),
        ("q_hecho_detras", "¿Hay un hecho concreto detrás del "
         "chiste, o el chiste ES el contenido?"),
        ("q_sabias", "¿Se puede sacar un \"sabías que\" sin "
         "inventar nada?"),
    ],
    "clip_normal": [
        ("q_explica", "¿El vídeo explica algo, o solo muestra un "
         "momento?"),
        ("q_webcam", "¿Hay webcam o reacción del streamer como "
         "parte del contenido?"),
        ("q_momento", "¿El momento es un hecho (glitch, secreto, "
         "dato) o solo una jugada o reacción graciosa?"),
        ("q_sabias", "¿Se puede sacar un \"sabías que\" sin "
         "inventar nada?"),
    ],
    "noticia": [
        ("q_noticia", "¿El influencer está contando o enseñando "
         "una noticia con su propia voz?"),
        ("q_objeto", "¿Se ve el objeto o hecho de la noticia "
         "mientras habla?"),
        ("q_narracion", "¿Hace falta narración añadida, o el "
         "clip se entiende solo con su voz?"),
    ],
}

# Preguntas globales del juez (siempre, además de las del tipo).
PREGUNTAS_GLOBALES = [
    ("q_hecho_concreto", "¿Hay un hecho concreto, verificable y "
     "visible en el vídeo (qué pasa, qué objeto, qué número)?"),
    ("q_que_hace", "¿Qué está haciendo el protagonista del vídeo "
     "y por qué (qué objeto raro hay, qué acción pasa)?"),
    ("q_verificable", "¿El hecho se ve en el footage, o solo se "
     "afirma de palabra?"),
    ("q_real", "¿El material parece gameplay real de GTA 6 "
     "(HUD real, personajes consistentes) o generado con IA / "
     "fan-made (rostros que cambian, manos deformadas, sin HUD)?"),
    ("q_webcam_centro", "¿Hay webcam o reacción del creador como "
     "centro del contenido?"),
]

# ---------------------------------------------------------------------------
# Real vs IA/fan-made (lluvia de ideas, última sección).
# ---------------------------------------------------------------------------

SENALES_IA = (
    "rostro_cambia",      # caras que cambian entre planos
    "mano_deforme",       # manos alargadas/deformadas
    "ropa_cambia",        # ropa/musculatura cambia sin cambiarse
    "hud_ausente",        # sin HUD real, solo prompts genéricos
    "luz_inconsistente",  # luz inconsistente, fotogramas borrosos
    "etiqueta_ia",        # la plataforma lo marca "Contenido de IA"
    "lugar_no_reconocible",  # nadie reconoce el lugar / no existe
    "cuenta_memes",       # cuenta de memes/conceptos, no de juego
)

SENALES_REAL = (
    "hud_real",           # minimapa, vida, dinero, prompts del juego
    "consistencia",       # personajes/ropa/ciudad consistentes
    "fuente_verificable",  # directo/VOD de streamer conocido
    "notas_oficiales",   # notas de Rockstar que respaldan el hecho
    "dos_fuentes",        # dos fuentes independientes, mismo hecho
)


def _norm(text):
    """Texto comparable: minúsculas, sin tildes, espacios simples."""
    text = unicodedata.normalize("NFKD", text or "")
    text = "".join(c for c in text if not unicodedata.combining(c))
    text = re.sub(r"[^\w ]", " ", text.lower())
    return re.sub(r"\s+", " ", text).strip()


def detectar_idioma(text):
    """es/en por palabras funcionales. Default es (repo default)."""
    norm = _norm(text)
    if not norm:
        return "es"
    words = set(norm.split())
    es = len(words & {
        "el", "la", "los", "las", "que", "en", "de", "un", "una",
        "con", "por", "se", "su", "es", "y", "no", "si", "como",
        "mas", "pero", "para", "este", "esta", "son", "del", "al",
    })
    en = len(words & {
        "the", "a", "an", "and", "of", "to", "in", "is", "you",
        "that", "it", "for", "on", "with", "as", "are", "this",
        "be", "at", "by", "he", "she", "we", "they",
    })
    return "en" if en > es else "es"


def _score_audio(haystack, tipo):
    """0-40 por palabras clave del tipo en el texto normalizado."""
    raw = 0
    matched = []
    for keyword, weight in PALABRAS_CLAVE.get(tipo, []):
        if _norm(keyword) and _norm(keyword) in haystack:
            raw += weight
            matched.append(keyword)
    return min(MAX_AUDIO, raw * PESO_AUDIO_X), matched


def _score_imagen(visual, tipo):
    """0-45 por señales visuales nombradas del tipo."""
    raw = 0
    matched = []
    for name, weight in SENALES_IMAGEN.get(tipo, []):
        if (visual or {}).get(name):
            raw += weight
            matched.append(name)
    return min(MAX_IMAGEN, raw), matched


def _score_chat(chat_norm, tipo):
    """0-15 por palabras clave del tipo en el chat cerca del pico."""
    raw = 0
    matched = []
    for keyword, weight in PALABRAS_CHAT.get(tipo, []):
        if _norm(keyword) and _norm(keyword) in chat_norm:
            raw += weight
            matched.append(keyword)
    return min(MAX_CHAT, raw), matched


def puntuar(evidencia):
    """Puntaje 0-100 por tipo + qué señales lo alimentaron.

    ``evidencia``: dict con transcript, texto_pantalla, visual,
    chat (ver docstring del módulo). Devuelve
    {tipo: {"total": int, "audio": int, "imagen": int,
    "chat": int, "audio_kw": [...], "imagen_senales": [...],
    "chat_kw": [...]}}.
    """
    evidencia = evidencia or {}
    haystack = _norm(" ".join([
        str(evidencia.get("transcript") or ""),
        str(evidencia.get("texto_pantalla") or ""),
    ]))
    chat_norm = _norm(" ".join(evidencia.get("chat") or []))
    visual = evidencia.get("visual") or {}
    out = {}
    for tipo in TIPOS:
        audio, audio_kw = _score_audio(haystack, tipo)
        imagen, imagen_senales = _score_imagen(visual, tipo)
        chat, chat_kw = _score_chat(chat_norm, tipo)
        out[tipo] = {
            "total": audio + imagen + chat,
            "audio": audio,
            "imagen": imagen,
            "chat": chat,
            "audio_kw": audio_kw,
            "imagen_senales": imagen_senales,
            "chat_kw": chat_kw,
        }
    return out


def veredicto_realidad(evidencia):
    """real | sospechoso | ia_probable | sin_evidencia.

    - etiqueta_ia o 2+ señales de IA -> ia_probable.
    - 1 señal de IA -> sospechoso (aunque haya señales reales:
      una anomalía basta para no presentar el hecho como real
      sin revisión humana).
    - 0 señales de IA + 1+ real -> real.
    - Nada de nada -> sin_evidencia (no se puede afirmar que
      sea real: el hecho no es verificable por esta vía).
    """
    evidencia = evidencia or {}
    ai = evidencia.get("ai") or {}
    real = evidencia.get("real") or {}
    n_ai = sum(1 for k in SENALES_IA if ai.get(k))
    n_real = sum(1 for k in SENALES_REAL if real.get(k))
    if ai.get("etiqueta_ia") or n_ai >= 2:
        return "ia_probable", n_ai, n_real
    if n_ai == 1:
        return "sospechoso", n_ai, n_real
    if n_real >= 1:
        return "real", n_ai, n_real
    return "sin_evidencia", n_ai, n_real


def _hecho_verificable_por_reglas(tipo, scores, realidad):
    """¿El hecho es verificable solo con las reglas?

    Solo para tipos de "sabías que" con evidencia visual del
    hecho (imagen > 0) y realidad real. Un hecho de un vídeo
    sospechoso o probablemente de IA nunca es verificable por
    reglas: lo decide el juez o un humano.
    """
    if tipo not in TIPOS_SABIAS_QUE:
        return False
    if realidad != "real":
        return False
    return scores[tipo]["imagen"] > 0


def _decidir_formato(tipo, formato_juez, evidencia, hecho_verificable,
                     es_real):
    """Árbol de formato (lluvia de ideas), DESPUÉS del tipo.

    1. meme / clip_normal -> su formato (el tipo ya lo dice).
    2. Hecho falso (material IA/fan-made) presentado como tipo
       de "sabías que" -> mito desmentido (nunca se presenta
       como real; el vídeo se puede hacer como desmentido o no
       se hace). El infierno falso es el ejemplo canónico.
    3. Sin hecho verificable -> clip si hay webcam, si no meme.
    4. Hecho real + webcam como centro -> clip (la reacción
       manda; el hecho se puede hacer con otro footage).
    5. Hecho real + sin webcam -> "sabías que".
    El juez puede proponer formato, pero el árbol manda: un
    formato "sabías que" con hecho no verificable o falso nunca
    sale de aquí (fail-closed).
    """
    if tipo == "meme":
        return "meme"
    if tipo == "clip_normal":
        return "clip"
    if tipo == "noticia":
        return "clip_noticia"
    if not es_real:
        return "mito"
    if not hecho_verificable:
        return "clip" if (evidencia or {}).get("has_webcam") else "meme"
    if (evidencia or {}).get("has_webcam"):
        return "clip"
    return "sabias_que"


def _prompt_juez(evidencia, scores, top_tipos):
    """Prompt del juez Gemini: preguntas fijas + evidencia.

    El juez responde SOLO JSON (ver _parse_juez). Se le pasan las
    preguntas de los 2 tipos con más puntaje + las globales, la
    transcripción (recortada), las señales visuales presentes y
    el resumen del chat. Nunca se le pide una descripción libre:
    las preguntas son lo que le hace razonar (caso jeringa).
    """
    evidencia = evidencia or {}
    idioma = evidencia.get("idioma") or "es"
    transcript = (str(evidencia.get("transcript") or "").strip())[:1500]
    texto_pantalla = (str(evidencia.get("texto_pantalla") or "")
                      .strip())[:500]
    visual = evidencia.get("visual") or {}
    presentes = sorted(k for k, v in visual.items() if v)
    chat = list(evidencia.get("chat") or [])[:20]
    realidad, n_ai, n_real = veredicto_realidad(evidencia)
    preguntas = []
    for tipo in top_tipos:
        for qid, texto in PREGUNTAS.get(tipo, []):
            preguntas.append(f"- [{tipo}] {texto}")
    for qid, texto in PREGUNTAS_GLOBALES:
        preguntas.append(f"- [global] {texto}")
    ranking = ", ".join(
        f"{t}={scores[t]['total']}" for t in top_tipos)
    lines = [
        "Eres el juez de clasificación de un canal de clips de "
        "GTA 6. Clasifica UN vídeo a partir de lo que pasa EN EL "
        "VÍDEO (gameplay/escena), nunca de lo que dice o hace el "
        "streamer: el streamer no es fuente de hechos.",
        "",
        f"Puntaje por reglas (0-100): {ranking}.",
        f"Idioma del vídeo: {idioma}.",
    ]
    if transcript:
        lines.append(f"Transcripción del audio del vídeo: \"{transcript}\"")
    if texto_pantalla:
        lines.append(f"Texto quemado legible en pantalla: \"{texto_pantalla}\"")
    if presentes:
        lines.append("Señales visuales observadas: " + ", ".join(presentes) + ".")
    if chat:
        lines.append("Chat cerca del momento: " + " | ".join(chat) + ".")
    lines.append(f"Realidad del material: {realidad} "
                 f"(señales IA: {n_ai}, señales real: {n_real}).")
    lines.append("")
    lines.append("Responde CADA pregunta con una frase, solo a "
                 "partir de lo que se ve/oye en el vídeo:")
    lines.extend(preguntas)
    lines.append("")
    lines.append("Devuelve SOLO este JSON, sin explicación: "
                 "{\"tipo\": \"<uno de: " + ", ".join(TIPOS) + ">\", "
                 "\"confianza\": 0-100, "
                 "\"hecho_verificable\": true/false, "
                 "\"es_real\": true/false, "
                 "\"formato\": \"<sabias_que|clip|meme|mito>\", "
                 "\"respuestas\": {\"<id de pregunta>\": \"<frase>\"}, "
                 "\"motivo\": \"<una frase>\"}")
    lines.append("Reglas del JSON: \"hecho_verificable\" es true "
                 "solo si el hecho concreto se VE en el footage; "
                 "\"es_real\" es false si el material parece IA o "
                 "fan-made; si el hecho es falso o no se verifica, "
                 "el formato NUNCA es sabias_que.")
    return "\n".join(lines)


def _parse_juez(raw):
    """{tipo, confianza, hecho_verificable, es_real, formato,
    respuestas, motivo} del JSON del juez, o None.

    Acepta JSON puro o entre cercas markdown. Valida que tipo y
    formato estén en sus listas; lo demás se normaliza (bool
    por defecto False, confianza 0-100).
    """
    text = (raw or "").strip()
    if not text:
        return None
    match = re.search(r"```(?:json)?\s*(\{.*?\})\s*```", text, re.DOTALL)
    if match:
        text = match.group(1)
    else:
        start, end = text.find("{"), text.rfind("}")
        if start < 0 or end <= start:
            return None
        text = text[start:end + 1]
    try:
        data = json.loads(text)
    except (json.JSONDecodeError, ValueError):
        return None
    if not isinstance(data, dict):
        return None
    tipo = str(data.get("tipo") or "").strip()
    if tipo not in TIPOS:
        return None
    formato = str(data.get("formato") or "").strip()
    if formato not in FORMATOS:
        return None
    try:
        confianza = int(data.get("confianza") or 0)
    except (TypeError, ValueError):
        confianza = 0
    respuestas = data.get("respuestas") or {}
    if not isinstance(respuestas, dict):
        respuestas = {}
    return {
        "tipo": tipo,
        "confianza": max(0, min(100, confianza)),
        "hecho_verificable": bool(data.get("hecho_verificable")),
        "es_real": bool(data.get("es_real")),
        "formato": formato,
        "respuestas": {str(k): str(v) for k, v in respuestas.items()},
        "motivo": str(data.get("motivo") or "").strip(),
    }


def classify(evidencia, llm_client=None, umbral=None, margen=None):
    """Clasifica un candidato: tipo, formato, idioma, puntajes.

    ``evidencia``: dict (ver docstring del módulo).
    ``llm_client``: cliente con ``generate(prompt) -> str``
    (``clipagent.llm.LLMClient``; None = solo reglas).
    ``umbral``/``margen``: tabla de decisión (defaults 70/15,
    de la lluvia de ideas; la config los puede cambiar).

    Devuelve un dict JSON-serializable:

        tipo, tipo_score, scores, margen, juez
        ("reglas" | "gemini" | "fallback"),
        formato, idioma, hecho_verificable, es_real, realidad,
        respuestas, motivo, panel_tipo, motivos
    """
    umbral = UMBRAL_TIPO if umbral is None else int(umbral)
    margen = MARGEN_MINIMO if margen is None else int(margen)
    evidencia = dict(evidencia or {})
    idioma = evidencia.get("idioma") or detectar_idioma(
        " ".join([str(evidencia.get("transcript") or ""),
                  str(evidencia.get("texto_pantalla") or "")]))
    idioma = idioma if idioma in ("es", "en") else "es"
    evidencia["idioma"] = idioma
    scores = puntuar(evidencia)
    ranking = sorted(TIPOS, key=lambda t: (-scores[t]["total"], t))
    top, segundo = ranking[0], ranking[1]
    top_score = scores[top]["total"]
    segundo_score = scores[segundo]["total"]
    diferencia = top_score - segundo_score
    realidad, _n_ai, _n_real = veredicto_realidad(evidencia)
    motivos = [
        f"reglas: {top}={top_score} "
        f"(audio {scores[top]['audio']}, imagen "
        f"{scores[top]['imagen']}, chat {scores[top]['chat']}), "
        f"segundo {segundo}={segundo_score}",
    ]
    juez = None
    respuestas = {}
    hecho_verificable = None
    es_real = None
    formato_juez = None
    # ¿Deciden las reglas solas? top >= umbral Y margen >= mínimo.
    if top_score >= umbral and diferencia >= margen:
        tipo = top
        juez = "reglas"
        hecho_verificable = _hecho_verificable_por_reglas(
            tipo, scores, realidad)
        es_real = realidad == "real"
        motivos.append(
            f"reglas deciden: {top_score} >= {umbral} y margen "
            f"{diferencia} >= {margen}")
    else:
        # Juez Gemini (VQA con preguntas fijas).
        prompt = _prompt_juez(evidencia, scores, ranking[:2])
        raw = ""
        if llm_client is not None:
            try:
                raw = llm_client.generate(prompt) or ""
            except Exception:  # noqa: BLE001 - sin juez, fallback
                raw = ""
        juez_data = _parse_juez(raw) if raw else None
        if juez_data is not None:
            tipo = juez_data["tipo"]
            juez = "gemini"
            respuestas = juez_data["respuestas"]
            hecho_verificable = juez_data["hecho_verificable"]
            es_real = juez_data["es_real"]
            formato_juez = juez_data["formato"]
            motivos.append(
                f"juez Gemini: {tipo} (confianza "
                f"{juez_data['confianza']}) — "
                f"{juez_data['motivo'] or 'sin motivo'}")
        else:
            # Fallback sin juez: el mejor por reglas si llega al
            # umbral; si no, clip normal (nunca se inventa un
            # "sabías que" sin evidencia).
            juez = "fallback"
            if top_score >= umbral:
                tipo = top
                motivos.append(
                    f"sin juez válido: mejor por reglas ({top}="
                    f"{top_score} >= {umbral})")
            else:
                tipo = "clip_normal"
                motivos.append(
                    f"sin juez válido y nadie llega a {umbral} "
                    f"(mejor {top}={top_score}): clip normal")
            hecho_verificable = _hecho_verificable_por_reglas(
                tipo, scores, realidad)
            es_real = realidad == "real"
    # El hecho solo es verificable si la realidad lo permite:
    # un hecho de material probablemente de IA nunca se
    # presenta como real, ni siquiera si el juez lo marcó
    # verificable (fail-closed: la realidad manda).
    if hecho_verificable and realidad == "ia_probable":
        hecho_verificable = False
        motivos.append(
            "hecho marcado no verificable: material probablemente "
            "de IA/fan-made")
    if hecho_verificable and realidad == "sin_evidencia":
        hecho_verificable = False
        motivos.append(
            "hecho marcado no verificable: sin evidencia de que "
            "el material sea real")
    if es_real and realidad in ("ia_probable", "sin_evidencia"):
        es_real = False
    formato = _decidir_formato(tipo, formato_juez, evidencia,
                               hecho_verificable, es_real)
    if formato_juez and formato_juez != formato:
        motivos.append(
            f"árbol de formato corrige al juez ({formato_juez} -> "
            f"{formato})")
    return {
        "tipo": tipo,
        "tipo_score": scores[tipo]["total"],
        "scores": scores,
        "margen": diferencia,
        "juez": juez,
        "formato": formato,
        "idioma": idioma,
        "hecho_verificable": bool(hecho_verificable),
        "es_real": bool(es_real),
        "realidad": realidad,
        "respuestas": respuestas,
        "motivo": "; ".join(motivos),
        "panel_tipo": TIPO_PANEL.get(tipo),
        "motivos": motivos,
    }


def classify_text(transcript, chat=None, visual=None, has_webcam=False,
                  ai=None, real=None, texto_pantalla="", idioma=None,
                  llm_client=None, umbral=None, margen=None):
    """Atajo para candidatos solo-texto (fuente viral, descubridor).

    ``transcript`` es el texto disponible (título + descripción
    del vídeo viral). Sin fotogramas no hay señales visuales: el
    puntaje de imagen es 0 y casi todo va al juez; eso es
    honesto (sin ver el vídeo no se clasifica por reglas).
    """
    return classify(
        {
            "transcript": transcript or "",
            "texto_pantalla": texto_pantalla or "",
            "visual": visual or {},
            "chat": list(chat or []),
            "has_webcam": bool(has_webcam),
            "ai": ai or {},
            "real": real or {},
            "idioma": idioma,
        },
        llm_client=llm_client, umbral=umbral, margen=margen)


def sabias_que_payload(clasificacion, tema, fuente_autor="",
                       fuente_url="", fuente_credito="",
                       score=None):
    """Cuerpo POST /api/sabias-que (borrador) desde una
    clasificación, o None si no es "sabías que".

    Solo crea el borrador: guion y verificación vacíos (los
    escribe el humano en revisión; el panel los exige para
    aprobar a `listo`, no para crear). La voz va ligada al
    idioma (ES -> nandez, EN -> adrian). Nunca encola: el
    estado nace `borrador` en el Worker.
    """
    if (clasificacion or {}).get("formato") != "sabias_que":
        return None
    panel_tipo = (clasificacion or {}).get("panel_tipo")
    if not panel_tipo:
        return None
    idioma = (clasificacion or {}).get("idioma") or "es"
    if idioma not in ("es", "en"):
        idioma = "es"
    payload = {
        "tema": str(tema or "")[:200],
        "tipo": panel_tipo,
        "idioma": idioma,
        "fuente_autor": fuente_autor or "",
        "fuente_url": fuente_url or "",
        "fuente_credito": fuente_credito or "",
        "guion": "",
        "voz": VOZ_POR_IDIOMA[idioma],
        "verificacion": "",
    }
    if score is not None:
        payload["score"] = int(score)
    return payload


def maybe_create_sabias_que_borrador(bridge, clasificacion, tema,
                                     fuente_autor="", fuente_url="",
                                     fuente_credito="", score=None,
                                     cfg=None):
    """Crea el borrador en el panel si toca, o (None, motivo).

    Solo si la clasificación es formato "sabías que" Y la config
    activa ``clasificador.crear_borrador_sabias_que`` (por
    defecto OFF: el cerebro solo clasifica y registra). Crear
    el borrador NO es encolar: el estado nace `borrador` y el
    humano lo aprueba a `listo` (con guion y verificación); desde
    `listo` el panel publica solo (orden del usuario 2026-11-30
    13:02, reemplaza el sí por pieza del 09:14). Si el bridge
    es None o el panel falla, devuelve (None, motivo) sin
    levantar: un borrador no tumba la corrida.
    """
    if (clasificacion or {}).get("formato") != "sabias_que":
        return None, "no es sabías que (formato: " + str(
            (clasificacion or {}).get("formato")) + ")"
    try:
        ccfg = load_clasificador_config(cfg)
    except Exception as exc:  # noqa: BLE001 - sin config, no se crea
        return None, f"sin config del clasificador: {exc}"
    if not ccfg.get("crear_borrador_sabias_que"):
        return None, ("crear_borrador_sabias_que desactivado en "
                      "config.yaml (el cerebro solo clasifica)")
    if bridge is None:
        return None, "sin bridge del panel"
    payload = sabias_que_payload(
        clasificacion, tema, fuente_autor=fuente_autor,
        fuente_url=fuente_url, fuente_credito=fuente_credito,
        score=score)
    if payload is None:
        return None, "sin payload de sabías que"
    # DEDUP ENTRE TENANTS (regla del usuario 2026-11-30 13:19):
    # la misma fuente no es "sabías que" en las dos cuentas.
    # Fail-open: si el otro tenant no está configurado o no
    # responde, se sigue.
    from .cross_tenant import check_sabias_que_other_tenant
    _dup, _verificado, _motivo = check_sabias_que_other_tenant(
        payload.get("fuente_url") or "", payload.get("idioma") or "es")
    if _dup is not None:
        return None, f"misma fuente ya en el otro tenant: {_motivo}"
    try:
        item = bridge.create_sabias_que(payload)
    except Exception as exc:  # noqa: BLE001 - no tumba la corrida
        return None, f"panel: no se pudo crear el borrador ({exc})"
    return item.get("id"), ""


def load_clasificador_config(cfg=None):
    """Config del clasificador desde config.yaml (única fuente).

    Sección ``clasificador`` (defaults en DEFAULT_CONFIG de
    config.py): umbral (70), margen_minimo (15),
    juez_gemini (True: usar el juez cuando las reglas no
    deciden), crear_borrador_sabias_que (False: el cerebro
    NUNCA crea borradores en el panel salvo que el usuario lo
    active). Valores sin sentido -> ConfigError (sin defaults
    silenciosos).
    """
    from .config import load_config
    from .validate import ConfigError

    cfg = cfg or load_config()
    defaults = {"umbral": UMBRAL_TIPO, "margen_minimo": MARGEN_MINIMO,
                "juez_gemini": True, "crear_borrador_sabias_que": False}
    section = (cfg or {}).get("clasificador") or {}
    if not isinstance(section, dict):
        raise ConfigError(
            "clasificador: la sección debe ser un mapa en config.yaml")
    out = dict(defaults)
    out.update({k: v for k, v in section.items() if k in defaults})
    problems = []
    for key in ("umbral", "margen_minimo"):
        value = out[key]
        if not isinstance(value, int) or isinstance(value, bool) \
                or not 0 <= value <= 100:
            problems.append(f"{key} debe ser un entero 0-100")
    for key in ("juez_gemini", "crear_borrador_sabias_que"):
        if not isinstance(out[key], bool):
            problems.append(f"{key} debe ser true/false")
    if problems:
        raise ConfigError(
            "clasificador: valores inválidos en config.yaml: "
            + "; ".join(problems))
    return out
