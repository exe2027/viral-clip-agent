#!/usr/bin/env python3
"""Tests del clasificador de tipos para "sabías que" (2026-11-30).

Fuente de cada caso: los ejemplos reales del proyecto, como se
documentaron (CLASIFICACION-LLUVIA-IDEAS.md + las notas de
verificación de ~/workspace/ejemplo-livogg/). Cada caso debe
clasificar como se documentó: tipo + formato. Los puntajes
exactos no se fijan (las reglas calibran, el juez decide los
casos ambiguos), pero sí el tipo, el formato y el juez que
decidió ("reglas" solo cuando las señales son inequívocas).

El juez Gemini no existe en los tests: se usa un juez falso con
la respuesta que daría Gemini según las preguntas fijas (el
prompt que se le pasa se verifica aparte: contiene las
preguntas del tipo). La clave real de Gemini es un pendiente
de usuario (la ES está rechazada desde 2026-11-24).
"""

import json
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(
    os.path.abspath(__file__))))

from clipagent import clasificador as C  # noqa: E402
from clipagent.validate import ConfigError  # noqa: E402


class _JuezFijo:
    """Juez falso: devuelve siempre el mismo JSON de Gemini."""

    def __init__(self, data):
        self.data = data
        self.prompts = []

    def generate(self, prompt):
        self.prompts.append(prompt)
        return json.dumps(self.data, ensure_ascii=False)


def _juez(tipo, hecho=True, real=True, formato="sabias_que",
          confianza=80):
    return _JuezFijo({
        "tipo": tipo,
        "confianza": confianza,
        "hecho_verificable": hecho,
        "es_real": real,
        "formato": formato,
        "respuestas": {"q_hecho_concreto": "sí, se ve en el vídeo"},
        "motivo": "respuesta de prueba (juez falso)",
    })


# ---------------------------------------------------------------------------
# Utilidades
# ---------------------------------------------------------------------------

class TestUtilidades(unittest.TestCase):

    def test_detectar_idioma_es_y_en(self):
        self.assertEqual(
            C.detectar_idioma(
                "Hay un hombre en GTA 6 que no muere nunca"), "es")
        self.assertEqual(
            C.detectar_idioma(
                "At six stars, escaping is impossible"), "en")
        self.assertEqual(C.detectar_idioma(""), "es")

    def test_veredicto_realidad(self):
        self.assertEqual(
            C.veredicto_realidad(
                {"ai": {}, "real": {"hud_real": True}})[0], "real")
        self.assertEqual(
            C.veredicto_realidad(
                {"ai": {"etiqueta_ia": True}, "real": {}})[0],
            "ia_probable")
        self.assertEqual(
            C.veredicto_realidad(
                {"ai": {"rostro_cambia": True, "ropa_cambia": True},
                 "real": {}})[0], "ia_probable")
        self.assertEqual(
            C.veredicto_realidad(
                {"ai": {"hud_ausente": True},
                 "real": {"hud_real": True}})[0], "sospechoso")
        self.assertEqual(
            C.veredicto_realidad({"ai": {}, "real": {}})[0],
            "sin_evidencia")

    def test_parse_juez(self):
        data = {"tipo": "bug_glitch", "confianza": 90,
                "hecho_verificable": True, "es_real": True,
                "formato": "sabias_que", "respuestas": {},
                "motivo": "x"}
        parsed = C._parse_juez(json.dumps(data))
        self.assertEqual(parsed["tipo"], "bug_glitch")
        self.assertEqual(parsed["confianza"], 90)
        # Con cercas markdown también.
        self.assertEqual(
            C._parse_juez("```json\n" + json.dumps(data)
                          + "\n```")["tipo"], "bug_glitch")
        # Tipo fuera de la lista -> None.
        self.assertIsNone(C._parse_juez(json.dumps(
            {**data, "tipo": "no_existe"})))
        # Basura -> None.
        self.assertIsNone(C._parse_juez("no es json"))
        self.assertIsNone(C._parse_juez(""))

    def test_tipo_panel_mapeo(self):
        # claves_codigos no existe en el panel: se mapea a secreto.
        self.assertEqual(C.TIPO_PANEL["claves_codigos"], "secreto")
        self.assertEqual(C.TIPO_PANEL["bug_glitch"], "bug_glitch")
        self.assertIsNone(C.TIPO_PANEL["meme"])
        self.assertIsNone(C.TIPO_PANEL["clip_normal"])

    def test_sabias_que_payload(self):
        res = C.classify({
            "transcript": "x", "visual": {}, "chat": [],
            "has_webcam": False, "ai": {},
            "real": {"hud_real": True},
        }, llm_client=None)
        # Sin señales no es sabías que -> payload None.
        self.assertIsNone(C.sabias_que_payload(res, "tema"))
        payload = C.sabias_que_payload(
            {"formato": "sabias_que", "panel_tipo": "secreto",
             "idioma": "en"},
            "El búnker secreto", fuente_autor="alexinformagta",
            fuente_url="https://www.tiktok.com/@alexinformagta",
            score=85)
        self.assertEqual(payload["tipo"], "secreto")
        self.assertEqual(payload["idioma"], "en")
        # Voz ligada al idioma: EN -> adrian.
        self.assertEqual(payload["voz"], "adrian")
        self.assertEqual(payload["score"], 85)
        # Sin guion ni verificación: el humano los escribe.
        self.assertEqual(payload["guion"], "")
        self.assertEqual(payload["verificacion"], "")
        payload_es = C.sabias_que_payload(
            {"formato": "sabias_que", "panel_tipo": "bug_glitch",
             "idioma": "es"}, "El coche que voló")
        self.assertEqual(payload_es["voz"], "nandez")

    def test_load_config_defaults_y_errores(self):
        cfg = C.load_clasificador_config({})
        self.assertEqual(cfg["umbral"], 70)
        self.assertEqual(cfg["margen_minimo"], 15)
        self.assertTrue(cfg["juez_gemini"])
        self.assertFalse(cfg["crear_borrador_sabias_que"])
        with self.assertRaises(ConfigError):
            C.load_clasificador_config(
                {"clasificador": {"umbral": 200}})
        with self.assertRaises(ConfigError):
            C.load_clasificador_config(
                {"clasificador": {"juez_gemini": "si"}})


# ---------------------------------------------------------------------------
# Los 10 ejemplos reales del proyecto
# ---------------------------------------------------------------------------

class TestEjemplosReales(unittest.TestCase):
    """Cada caso: evidencia documentada -> tipo + formato."""

    def test_coche_volador_bug_glitch_sabias_que(self):
        # @gta6ixchaos + @gta__dox, 27-28-nov-2026: sedán y pickup
        # que salen disparados sin rampa ni explosión (v5).
        # Dos fuentes independientes, mismo fallo -> reglas deciden.
        res = C.classify({
            "transcript": (
                "Mira este coche. Un sedán aparcado junto a la "
                "acera. De repente sale disparado hacia arriba. "
                "Sin rampa, sin explosión. Sube, gira y cae boca "
                "abajo en medio de la calle. La física se tomó el "
                "día libre."),
            "visual": {
                "movimiento_imposible": True,
                "objeto_pegado": True,
                "caida_anomala": True,
                "hud_normal": True,
            },
            "chat": ["wtf", "bug", "clip", "jajaja"],
            "has_webcam": False,
            "ai": {},
            "real": {"hud_real": True, "dos_fuentes": True,
                     "consistencia": True},
        }, llm_client=None)
        self.assertEqual(res["tipo"], "bug_glitch")
        self.assertEqual(res["juez"], "reglas")
        self.assertTrue(res["tipo_score"] >= 70)
        self.assertEqual(res["formato"], "sabias_que")
        self.assertTrue(res["hecho_verificable"])
        self.assertTrue(res["es_real"])
        self.assertEqual(res["panel_tipo"], "bug_glitch")

    def test_stash_bag_glitch_por_juez_no_por_truco(self):
        # @growitwemowit, "Easy Money Glitch": bolsa 54.000 ->
        # 97.200 -> SELL STASH +854.400 (v4-es). La frontera
        # glitch/truco es fina: las reglas no llegan a 70 y
        # decide el juez (el autor lo rotula GLITCH en pantalla
        # y la acción explota un fallo, no una regla del juego).
        juez = _juez("bug_glitch", hecho=True, real=True)
        res = C.classify({
            "transcript": (
                "Mira este truco. El autor agarra una bolsa del "
                "inventario. La bolsa vale 54,000. La suelta en el "
                "suelo y la recoge. Ahora vale 97,200. Esto es "
                "dinero fácil. Sell stash, 854,400 para TYRONE."),
            "texto_pantalla": (
                "GLITCH QUE MUESTRA EL AUTOR · NO LO VERIFICAMOS"),
            "visual": {
                "hud_dinero_sube": True,
                "accion_repetible": True,
                "resultado_imposible": True,
                "hud_normal": True,
            },
            "chat": ["dinero", "truco", "lo voy a probar"],
            "has_webcam": False,
            "ai": {},
            "real": {"hud_real": True, "fuente_verificable": True},
        }, llm_client=juez)
        self.assertEqual(res["tipo"], "bug_glitch")
        self.assertEqual(res["juez"], "gemini")
        self.assertEqual(res["formato"], "sabias_que")
        # El juez recibió las preguntas fijas del tipo.
        self.assertIn("¿Algún objeto o personaje se mueve",
                      juez.prompts[0])
        self.assertIn("¿La acción funciona dentro de las reglas",
                      juez.prompts[0])

    def test_bunker_085355_claves_codigos_por_juez(self):
        # @alexinformagta, 6 estrellas + búnker: teclado 0853__
        # + píldora verde "CÓDIGO: 085355" (v4-en). Es
        # secreto/clave, no tutorial: el vídeo no enseña pasos,
        # muestra el código. El panel no tiene claves_codigos:
        # va como secreto.
        juez = _juez("claves_codigos", hecho=True, real=True)
        res = C.classify({
            "transcript": (
                "At six stars, escaping is impossible. Except "
                "here. The code's on screen. Write it down. A new "
                "car won't save you."),
            "texto_pantalla": (
                "THE SECRET 6-STAR BUNKER · CÓDIGO: 085355"),
            "visual": {
                "codigo_visible": True,
                "digitos_marcados": True,
                "codigo_completo": True,
                "puerta_oculta": True,
            },
            "chat": ["codigo", "cual es el codigo", "anoten"],
            "has_webcam": False,
            "ai": {},
            "real": {"hud_real": True, "fuente_verificable": True},
        }, llm_client=juez)
        self.assertEqual(res["tipo"], "claves_codigos")
        self.assertEqual(res["juez"], "gemini")
        self.assertEqual(res["formato"], "sabias_que")
        self.assertEqual(res["idioma"], "en")
        self.assertEqual(res["panel_tipo"], "secreto")

    def test_parche_1003_actualizacion_sabias_que(self):
        # @r3yd4r: parche 1.003, 117 arreglos, notas oficiales de
        # Rockstar (v6). Señales inequívocas -> reglas deciden.
        res = C.classify({
            "transcript": (
                "Rockstar publicó la actualización 1.003 de GTA 6. "
                "117 arreglos en las notas del parche. NPCs que "
                "aparecían muertos cuando tenían que estar vivos, "
                "y al revés. Nada nuevo: ni misiones, ni coches, "
                "ni modos."),
            "visual": {
                "notas_oficiales": True,
                "numero_version": True,
                "cantidad_arreglos": True,
                "gameplay_ilustra": True,
            },
            "chat": ["parche", "actualizacion", "arreglaron"],
            "has_webcam": False,
            "ai": {},
            "real": {"notas_oficiales": True,
                     "fuente_verificable": True},
        }, llm_client=None)
        self.assertEqual(res["tipo"], "actualizacion")
        self.assertEqual(res["juez"], "reglas")
        self.assertTrue(res["tipo_score"] >= 70)
        self.assertEqual(res["formato"], "sabias_que")
        self.assertTrue(res["hecho_verificable"])

    def test_inmortal_dato_curioso_por_juez(self):
        # @volero87: el NPC que no muere nunca (v3/v3f). El
        # hecho se ve (lo atropellan, se levanta) pero las
        # reglas no llegan a 70: decide el juez.
        juez = _juez("dato_curioso", hecho=True, real=True)
        res = C.classify({
            "transcript": (
                "Hay un hombre en GTA 6 que no muere nunca. Lo "
                "atropellan, lo golpean, le disparan. Siempre se "
                "levanta. Nadie sabe por qué."),
            "visual": {
                "hecho_visible": True,
                "hecho_repetido": True,
            },
            "chat": ["no sabia", "en serio"],
            "has_webcam": False,
            "ai": {},
            "real": {"hud_real": True, "fuente_verificable": True},
        }, llm_client=juez)
        self.assertEqual(res["tipo"], "dato_curioso")
        self.assertEqual(res["juez"], "gemini")
        self.assertEqual(res["formato"], "sabias_que")

    def test_infierno_falso_easter_egg_mito(self):
        # @lamejorclase, "viajar al infierno": easter egg
        # INVENTADO (IA/fan-made). El tipo es easter_egg, pero
        # el hecho es falso: formato mito desmentido, nunca
        # "sabías que" (ni se presenta como real).
        juez = _juez("easter_egg", hecho=False, real=False,
                     formato="mito")
        res = C.classify({
            "transcript": (
                "Hay un garaje rojo en GTA 6. Si haces el ritual, "
                "viajas al infierno. Satanás te espera. "
                "Recompensas legendarias exclusivas."),
            "texto_pantalla": (
                "SI TE ENCUENTRAS A SATANÁS · LEGENDARIA"),
            "visual": {
                "lugar_apartado": True,
                "objeto_escondido": True,
            },
            "chat": ["easter egg", "referencia"],
            "has_webcam": True,
            "ai": {"rostro_cambia": True, "hud_ausente": True,
                   "ropa_cambia": True},
            "real": {},
        }, llm_client=juez)
        self.assertEqual(res["tipo"], "easter_egg")
        self.assertEqual(res["realidad"], "ia_probable")
        self.assertFalse(res["es_real"])
        self.assertFalse(res["hecho_verificable"])
        self.assertEqual(res["formato"], "mito")
        self.assertIsNone(C.sabias_que_payload(res, "El infierno"))

    def test_lucia_mamada_meme_no_sabias_que(self):
        # @creative.sergi, "POV: Lucía se ha puesto mamada": la
        # jeringa es el gag (dopaje), no una mecánica. Con
        # preguntas fijas el juez no la confunde con un truco o
        # un dato: es meme, sin hecho verificable.
        juez = _juez("meme", hecho=False, real=False,
                     formato="meme")
        res = C.classify({
            "transcript": (
                "Mira, Lucía entrena. Peso muerto. Se está "
                "poniendo muy mamada la Lucía. Mira los tríceps. "
                "Se ha hecho influencer fitness. Su platanito, su "
                "batido de proteína. Ojito un poquito de peck "
                "deck. No, no aceptamos."),
            "texto_pantalla": (
                "POV: Lucía se ha puesto mamada · "
                "ACEPTAR / RECHAZAR"),
            "visual": {
                "texto_chiste": True,
                "reaccion_centro": True,
                "gag_inmediato": True,
            },
            "chat": ["jajaja", "xd"],
            "has_webcam": True,
            "ai": {"ropa_cambia": True, "mano_deforme": True,
                   "hud_ausente": True},
            "real": {},
        }, llm_client=juez)
        self.assertEqual(res["tipo"], "meme")
        self.assertEqual(res["formato"], "meme")
        self.assertFalse(res["hecho_verificable"])
        self.assertIsNone(C.sabias_que_payload(res, "Lucía mamada"))

    def test_robo_licoreria_meme_ia(self):
        # @memo_memes_89: robo en la licorería ("Bro forgot
        # there was a door"). Meme generado con IA, no gameplay
        # real: meme, no "sabías que".
        juez = _juez("meme", hecho=False, real=False,
                     formato="meme")
        res = C.classify({
            "transcript": (
                "Are you stupid? The glass is bulletproof. Bro, "
                "there was a door on the side. He forgot there "
                "was a door."),
            "texto_pantalla": "Bro forgot there was a door",
            "visual": {
                "texto_chiste": True,
                "gag_inmediato": True,
            },
            "chat": ["jajaja"],
            "has_webcam": False,
            "ai": {"etiqueta_ia": True, "rostro_cambia": True,
                   "hud_ausente": True},
            "real": {},
        }, llm_client=juez)
        self.assertEqual(res["tipo"], "meme")
        self.assertEqual(res["formato"], "meme")
        self.assertEqual(res["realidad"], "ia_probable")
        self.assertEqual(res["idioma"], "en")

    def test_hombre_metro_meme_comparacion(self):
        # @smileyhundo: metro real de NY + NPC parecido en un
        # local ("GTA really copied us"). Comparación meme, no
        # "sabías que": no hay hecho verificable detrás del
        # chiste (la parte de GTA no está confirmada como
        # footage oficial).
        juez = _juez("meme", hecho=False, real=False,
                     formato="meme")
        res = C.classify({
            "transcript": (
                "GTA really copied us. Homeless in GTA 6. Should "
                "we give him food?"),
            "texto_pantalla": (
                "GTA really copied us · Homeless in GTA 6"),
            "visual": {
                "dos_escenas_yuxtapuestas": True,
                "texto_chiste": True,
            },
            "chat": ["jajaja", "xd"],
            "has_webcam": False,
            "ai": {},
            "real": {},
        }, llm_client=juez)
        self.assertEqual(res["tipo"], "meme")
        self.assertEqual(res["formato"], "meme")
        self.assertEqual(res["realidad"], "sin_evidencia")
        self.assertFalse(res["hecho_verificable"])

    def test_jason_lucia_puente_clip_normal(self):
        # @miles_hock: Jason salta del puente, Lucía también;
        # reacción con webcam arriba. Clip normal, no
        # "sabías que": el momento es una jugada/reacción, no
        # un hecho explicado.
        juez = _juez("clip_normal", hecho=False, real=True,
                     formato="clip")
        res = C.classify({
            "transcript": (
                "¿Qué es esto? Jason salta del puente. Lucía "
                "también se cayó. Pobrecito. Mira eso."),
            "visual": {
                "gameplay_continuo": True,
                "webcam_visible": True,
                "momento_concreto": True,
                "reaccion_centro": True,
            },
            "chat": ["clip", "clipealo"],
            "has_webcam": True,
            "ai": {},
            "real": {"hud_real": True, "fuente_verificable": True},
        }, llm_client=juez)
        self.assertEqual(res["tipo"], "clip_normal")
        self.assertEqual(res["formato"], "clip")
        self.assertFalse(res["hecho_verificable"])


# ---------------------------------------------------------------------------
# Fallback sin juez y borrador en el panel
# ---------------------------------------------------------------------------

class TestFallbackYBorrador(unittest.TestCase):

    def test_sin_juez_nadie_llega_a_70_clip_normal(self):
        # Sin juez y sin señales: nunca se inventa un
        # "sabías que" (fail-closed).
        res = C.classify({
            "transcript": "mira esto",
            "visual": {},
            "chat": [],
            "has_webcam": False,
            "ai": {},
            "real": {},
        }, llm_client=None)
        self.assertEqual(res["tipo"], "clip_normal")
        self.assertEqual(res["juez"], "fallback")
        self.assertEqual(res["formato"], "clip")
        self.assertFalse(res["hecho_verificable"])

    def test_sin_juez_top_llega_a_70_reglas(self):
        # Sin juez, pero las reglas sí deciden (mismo caso que
        # el coche volador, con las señales completas): el
        # fallback no se usa.
        res = C.classify({
            "transcript": (
                "sale disparado hacia arriba, sin rampa, la "
                "fisica rota"),
            "visual": {"movimiento_imposible": True,
                       "caida_anomala": True,
                       "objeto_pegado": True},
            "chat": ["wtf"],
            "has_webcam": False,
            "ai": {},
            "real": {"hud_real": True},
        }, llm_client=None)
        self.assertEqual(res["tipo"], "bug_glitch")
        self.assertEqual(res["juez"], "reglas")

    def test_juez_roto_fallback(self):
        # El juez devuelve basura -> fallback, no excepción.
        class _JuezRoto:
            def generate(self, prompt):
                return "esto no es json"
        res = C.classify({
            "transcript": "mira esto",
            "visual": {},
            "chat": [],
            "has_webcam": False,
            "ai": {},
            "real": {},
        }, llm_client=_JuezRoto())
        self.assertEqual(res["juez"], "fallback")
        self.assertEqual(res["tipo"], "clip_normal")

    def test_arbol_corrige_al_juez(self):
        # El juez dice "sabías que" para un hecho falso: el
        # árbol lo corrige a mito (fail-closed).
        juez = _juez("easter_egg", hecho=True, real=False,
                     formato="sabias_que")
        res = C.classify({
            "transcript": "un lugar secreto escondido",
            "visual": {"objeto_escondido": True},
            "chat": [],
            "has_webcam": False,
            "ai": {"rostro_cambia": True, "ropa_cambia": True},
            "real": {},
        }, llm_client=juez)
        self.assertEqual(res["formato"], "mito")
        self.assertIn("corrige al juez", res["motivo"])

    def test_borrador_solo_con_flag_activo(self):
        clasif = {"formato": "sabias_que", "panel_tipo": "secreto",
                  "idioma": "es"}

        class _Bridge:
            def __init__(self):
                self.creados = []

            def create_sabias_que(self, payload):
                self.creados.append(payload)
                return {"id": 7, **payload}

        bridge = _Bridge()
        # Flag OFF (default): no se crea nada.
        _id, motivo = C.maybe_create_sabias_que_borrador(
            bridge, clasif, "El búnker secreto", cfg={})
        self.assertIsNone(_id)
        self.assertIn("desactivado", motivo)
        self.assertEqual(bridge.creados, [])
        # Flag ON: se crea el borrador.
        _id, motivo = C.maybe_create_sabias_que_borrador(
            bridge, clasif, "El búnker secreto",
            fuente_autor="alexinformagta",
            fuente_url="https://www.tiktok.com/@alexinformagta",
            cfg={"clasificador": {"crear_borrador_sabias_que": True}})
        self.assertEqual(_id, 7)
        self.assertEqual(len(bridge.creados), 1)
        self.assertEqual(bridge.creados[0]["tipo"], "secreto")
        # Formato clip: nunca se crea, ni con el flag ON.
        _id, _motivo = C.maybe_create_sabias_que_borrador(
            bridge, {"formato": "clip"}, "Un clip",
            cfg={"clasificador": {"crear_borrador_sabias_que": True}})
        self.assertIsNone(_id)
        self.assertEqual(len(bridge.creados), 1)

    def test_classify_text_solo_texto(self):
        # Atajo para fuente viral: título + descripción.
        # Sin fotogramas el puntaje de imagen es 0 y el audio
        # solo (máx. 40) no llega a 70: sin juez, el fallback
        # honesto es clip normal (sin ver el vídeo no se
        # clasifica por reglas). Con juez, el título decide.
        res = C.classify_text(
            "GTA 6: El coche que voló. Un sedán sale disparado "
            "sin rampa.",
            idioma="es")
        self.assertEqual(res["tipo"], "clip_normal")
        self.assertEqual(res["juez"], "fallback")
        self.assertEqual(res["idioma"], "es")
        res_juez = C.classify_text(
            "GTA 6: El coche que voló. Un sedán sale disparado "
            "sin rampa.",
            idioma="es",
            # La fuente es un streamer de la lista: fuente
            # verificable (sin ella, ni el juez puede declarar
            # el hecho real: fail-closed).
            real={"fuente_verificable": True},
            llm_client=_juez("bug_glitch", hecho=True, real=True))
        self.assertEqual(res_juez["tipo"], "bug_glitch")
        self.assertEqual(res_juez["formato"], "sabias_que")


if __name__ == "__main__":
    unittest.main()


class TestClipNoticia(unittest.TestCase):
    def test_noticia_es_clip_noticia_sin_narracion(self):
        self.assertIn("noticia", C.TIPOS)
        self.assertIn("clip_noticia", C.FORMATOS)
        self.assertIsNone(C.TIPO_PANEL["noticia"])
        self.assertNotIn("noticia", C.TIPOS_SABIAS_QUE)
        self.assertEqual(
            C._decidir_formato("noticia", None,
                               {"has_webcam": True}, False, True),
            "clip_noticia")
        self.assertIsNone(C.LAYOUT_CLIP_NOTICIA["narracion"])
        self.assertEqual(C.LAYOUT_CLIP_NOTICIA["voz"],
                         "original_influencer")
