# Formato clip de noticia (2026-12-04)

Orden del usuario: cuando la noticia la está contando el propio
influencer en su directo, se muestra SU clip con SU voz. No hay
narración añadida (ni Nandez ni Adrian): ya está hablando él.

## Clasificación

- Tipo `noticia`, formato `clip_noticia` en
  `clipagent/clasificador.py`.
- Distinto de «sabías que» narrado (sin webcam, voz en off) y de
  clip de gameplay (jugada/reacción). Aquí el centro es el
  influencer hablando a cámara y enseñando el objeto/hecho.
- No entra en la cola `sabias_que` del panel (`TIPO_PANEL` =
  None): va como clip, con crédito «Clip de X en directo».

## Layout (plantilla)

Vertical 1080x1920, estilo GTA VI del proyecto:

1. Banda superior decorada con el título amarillo, coherente con
   lo que el influencer dice/muestra.
2. Al medio, el vídeo original centrado (16:9 o su encuadre),
   sin recortar al influencer ni lo que enseña.
3. Banda inferior decorada a juego, con subtítulos palabra por
   palabra de su voz y el crédito.

Hook honesto en 1-3 s (su frase/muestra clave), duración
variable con tope 60 s, portada del payoff, caption con hashtags.
Las cifras que él afirme se atribuyen a él («según Rubius»).
Mismo vídeo en todas las redes del idioma, cuotas 3-5/día.

Ejemplo: Rubius enseñando la PS5 Pro edición GTA VI que le envió
Rockstar (directo del 2026-12-02, VOD 2947213976 de Twitch).

## Gate de publicación (Worker)

El clip se registra en la cola AVC como clip con
`viral.job_type = "clip_noticia"` y paquete SEO por plataforma
(título, caption con pregunta + 5 hashtags, tags de YouTube,
texto de miniatura) y portada del payoff (`cover_r2_key`,
`payoff_ms`). El gate duro v2 (`quality-gate.ts`) lo deja pasar
sin gameplay verificado solo si el veredicto declara
`contenido_principal = "noticia_influencer"`,
`influencer_visible = true` y `caption_verificado = true`;
trailer, navegador o just-chatting siguen retenidos.
