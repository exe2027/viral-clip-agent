// Puerta de calidad B4 (2026-11-20, "que no vuelva a pasar"):
// NINGÚN job de publicación nace para un clip que no haya pasado
// la validación final del cerebro (cara + formato + Gemini sobre
// el vídeo final renderizado, ver viral-clip-agent/clipagent/
// final_review.py). La auditoría de la Cola encontró 121 clips
// bloqueados defectuosos (76%, sin cara y formato mal): esta
// puerta existe para que eso no vuelva a ocurrir.
//
// DÓNDE VIVE EL VEREDICTO: en clips.viral.quality_gate (JSON),
// que el cerebro manda en POST /api/clips y el panel guarda con
// parseViralInput/mergeViralJson (ver db.ts). NO es una columna
// nueva: una migración exigiría aplicarla en D1 antes de que el
// Worker pudiera leerla, y con la cuota agotada (104.610/100.000)
// no se puede aplicar ni probar nada contra la D1 real ahora; el
// JSON funciona con el esquema que ya existe. TAMPOCO se reutiliza
// publish_blocked: ese campo ya significa "sin subtítulos
// completos" y publishGate, el rescate por gritos y el Editor
// dependen de ese significado; mezclar dos bloqueos distintos en
// un bit rompería el motivo "sin subtítulos" y el flujo de
// rescate. quality_gate es un objeto aparte, con su propio motivo.
//
// ÚNICA FUENTE en el Worker de los 6 criterios, las 5 decisiones
// y el umbral de alerta del 30%: este módulo. db.ts solo valida
// la FORMA del objeto (nunca su significado) para no duplicar
// literales ni crear un ciclo de imports con este módulo.
//
// Reglas del gate (qualityGateForClip):
// - quality_gate.pasa === true (aprobado u observado) -> pasa.
// - decision "rechazado" (fallo DURO: cara/formato) -> bloquea
//   SIEMPRE, también a mano: un clip con defecto verificado no se
//   publica por ningún camino. El desbloqueo humano es re-renderizar
//   o re-validar, no un botón que lo ignore.
// - decision "pendiente_revision" (juez Gemini no disponible, P0
//   2026-11-27): FALLO ABIERTO solo si las capas deterministas se
//   midieron y pasaron (hard_pasa true): pasa marcado como no
//   medido (unmeasured, con el motivo del juez). Si hard_pasa es
//   false o no viene (veredicto viejo), bloquea, pero el motivo
//   dice la causa real del cerebro, no el genérico. Un juez caído
//   no es un rechazo: el 27-11 descartó el 100% de los clips del
//   día con "sin veredicto válido" mientras la cara, la plantilla,
//   la miniatura y el audio estaban medidos y bien.
// - sin veredicto (desactivada, o clip anterior a B4 sin
//   quality_gate) -> desde el refuerzo del validador (2026-11-21,
//   lección scooter: un clip no-rubius publicó por el panel sin
//   pasar por el gate de fotogramas) bloquea TAMBIÉN a mano: un
//   clip sin validar no se publica por ningún camino. La única
//   vía es validar el clip (el cerebro, validate_all) o que un
//   humano vea el preview (preview_seen=1, evidencia de revisión
//   humana, que sigue pasando). Antes la manual pasaba con aviso;
//   ese bypass ya no existe.
// - veredicto ilegible (JSON roto) -> como sin veredicto.

import { parseViralJson, type ClipRow } from "./db";

/** Los 6 criterios de la puerta B4, con su etiqueta en español
 *  para los motivos. El detalle por criterio (qué mide cada uno y
 *  cuál es duro) vive en el cerebro (quality_gate.py); aquí solo
 *  se lee el veredicto ya calculado. */
export const QUALITY_CRITERIA = [
  "formato_9_16",
  "webcam",
  "hook",
  "titulo",
  "miniatura",
  "audio",
  // Gates duros 2026-12-03: contenido gameplay verificado
  // visualmente + título/descripción fieles (quality_gate.py).
  "contenido",
  "caption",
] as const;

/** Versión del gate visual+caption que exige publishGate para
 *  clips normales. La cola vieja sin esta versión (o sin
 *  contenido/caption verificados) queda retenida en todas las
 *  cuentas sin tocar datos a mano. Los «sabías que» van exentos
 *  por su ruta propia (verificación plano por plano). */
export const HARD_GATE_VERSION = 2;
export type QualityCriterion = (typeof QUALITY_CRITERIA)[number];

export const QUALITY_CRITERION_LABELS: Record<QualityCriterion, string> = {
  formato_9_16: "formato 9:16",
  webcam: "webcam presente",
  hook: "hook",
  titulo: "título",
  miniatura: "miniatura",
  audio: "audio",
  contenido: "contenido gameplay verificado",
  caption: "título/descripción fieles",
};

/** Decisiones del veredicto (las mismas que final_review.py). */
export const QUALITY_DECISIONS = [
  "aprobado",
  "rechazado",
  "observado",
  "pendiente_revision",
  "desactivada",
] as const;
export type QualityDecision = (typeof QUALITY_DECISIONS)[number];

/** Umbral de alerta B4: si los descartes por calidad de un día
 *  superan este % de los clips considerados, se avisa (ver
 *  maybeAlertQualityDiscards en jobs.ts). */
export const QUALITY_DISCARD_ALERT_PCT = 30;
/** Muestra mínima para alertar: con menos clips considerados el
 *  % no significa nada (1 de 1 sería 100%) y solo haría ruido. */
export const QUALITY_ALERT_MIN_SAMPLE = 5;

export interface QualityGateVerdict {
  decision: QualityDecision;
  /** true = pasa; false = no pasa; null = sin veredicto
   *  (desactivada). */
  pasa: boolean | null;
  /** Criterios que fallan (subset de QUALITY_CRITERIA). */
  fallos?: string[];
  /** Criterios duros que fallan (los que bloquean también a mano). */
  fallos_duros?: string[];
  motivo?: string;
  criterios?: Record<string, { pasa: boolean; duro: boolean; motivo?: string }>;
  /** P0 (2026-11-27, fallo abierto del juez): capas
   *  deterministas del cerebro (cara + layout + plantilla).
   *  true = medidas y pasadas; false = medidas y fallidas;
   *  null/ausente = no medidas (veredicto viejo). */
  hard_pasa?: boolean | null;
  /** Gate v2 (2026-12-03): clasificación visual del cerebro. */
  gate_version?: number;
  contenido_principal?: string | null;
  influencer_visible?: boolean | null;
  gameplay_verificado?: boolean | null;
  caption_verificado?: boolean | null;
  /** Juez pendiente (2026-12-08): el cerebro marca el veredicto
   *  cuando Gemini cae con error transitorio. Sin estos campos el
   *  Worker no puede distinguir «juez caído» de «sin veredicto». */
  juez_pendiente?: boolean | null;
  juez_disponible?: boolean | null;
  /** Juez pendiente (2026-12-08): epoch ms de la primera marca
   *  (reloj del fail-open de 6 h, hoy apagado). */
  juez_pendiente_desde?: number | null;
}

export interface QualityGateCheck {
  /** null = pasa; motivo "calidad: ..." = frena. */
  reason: string | null;
  /** true = frena también la publicación manual (rechazado). */
  hard: boolean;
  /** P0 (2026-11-27): true cuando el clip pasa SOLO por fallo
   *  abierto del juez (veredicto pendiente_revision con las
   *  capas deterministas medidas y pasadas). Nunca es un
   *  aprobado: el motivo real va en `unmeasuredReason`. */
  unmeasured?: boolean;
  /** Motivo del juez no disponible (tal cual lo guardó el
   *  cerebro en quality_gate.motivo). */
  unmeasuredReason?: string;
}

/** Lee el veredicto de clips.viral.quality_gate. null = sin
 *  veredicto (clip anterior a B4, o viral vacío/roto). Un objeto
 *  con forma inválida también es null: qualityGateForClip lo
 *  distingue por la presencia de la clave y lo trata como "sin
 *  veredicto válido" (bloqueo blando, nunca aprobado). */
export function parseQualityGate(clip: ClipRow): QualityGateVerdict | null {
  const viral = parseViralJson(clip.viral);
  const raw = (viral as Record<string, unknown>).quality_gate;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const v = raw as Record<string, unknown>;
  if (typeof v.decision !== "string" || !(QUALITY_DECISIONS as readonly string[]).includes(v.decision)) return null;
  if (v.pasa !== true && v.pasa !== false && v.pasa !== null) return null;
  const fallos = Array.isArray(v.fallos) ? v.fallos.filter((f): f is string => typeof f === "string") : [];
  return {
    decision: v.decision as QualityDecision,
    pasa: v.pasa as boolean | null,
    fallos,
    fallos_duros: Array.isArray(v.fallos_duros)
      ? v.fallos_duros.filter((f): f is string => typeof f === "string")
      : [],
    motivo: typeof v.motivo === "string" ? v.motivo : "",
    criterios: typeof v.criterios === "object" && v.criterios !== null
      ? (v.criterios as QualityGateVerdict["criterios"])
      : undefined,
    hard_pasa: v.hard_pasa === true || v.hard_pasa === false || v.hard_pasa === null
      ? (v.hard_pasa as boolean | null)
      : undefined,
    gate_version: typeof v.gate_version === "number" ? v.gate_version : undefined,
    contenido_principal: typeof v.contenido_principal === "string" ? v.contenido_principal : null,
    influencer_visible: v.influencer_visible === true || v.influencer_visible === false ? v.influencer_visible : null,
    gameplay_verificado: v.gameplay_verificado === true || v.gameplay_verificado === false ? v.gameplay_verificado : null,
    caption_verificado: v.caption_verificado === true || v.caption_verificado === false ? v.caption_verificado : null,
    juez_pendiente: v.juez_pendiente === true || v.juez_pendiente === false ? v.juez_pendiente : null,
    juez_disponible: v.juez_disponible === true || v.juez_disponible === false ? v.juez_disponible : null,
    juez_pendiente_desde: typeof v.juez_pendiente_desde === "number" && Number.isFinite(v.juez_pendiente_desde) ? v.juez_pendiente_desde : null,
  };
}

/** ¿Trae el clip una clave quality_gate (aunque sea ilegible)? */
export function hasQualityGate(clip: ClipRow): boolean {
  const viral = parseViralJson(clip.viral);
  return (viral as Record<string, unknown>).quality_gate !== undefined;
}

function failedLabels(v: QualityGateVerdict): string {
  const names = (v.fallos ?? []).filter((f) =>
    (QUALITY_CRITERIA as readonly string[]).includes(f),
  );
  if (names.length === 0) return "";
  return names
    .map((f) => QUALITY_CRITERION_LABELS[f as QualityCriterion] ?? f)
    .join(", ");
}

/** P0 (2026-11-27, fallo abierto del juez): motivo del juez no
 *  disponible cuando el clip pasa SOLO por ese fallo abierto
 *  (pendiente_revision con hard_pasa true). null en cualquier
 *  otro caso. Puro: lo usan el enqueue (aviso visible) y el
 *  re-chequeo sin tocar D1. */
export function qualityGateUnmeasured(clip: ClipRow): string | null {
  const v = parseQualityGate(clip);
  if (!v || v.decision !== "pendiente_revision" || v.hard_pasa !== true) return null;
  // Gate v2 (2026-12-03): sin contenido/caption verificados no
  // hay fallo abierto; el clip queda retenido, no «no medido».
  if (hardGateReason(v, clip)) return null;
  return v.motivo || "juez no disponible (sin motivo guardado)";
}

/** Gate duro v2 (2026-12-03): motivo si el veredicto no trae la
 *  verificación visual de contenido+caption, o null si la trae y
 *  pasa. Contenido principal debe ser gameplay verificado
 *  (tráiler/navegador/escritorio/just chatting retienen aunque
 *  haya webcam) y el caption debe estar verificado contra el
 *  vídeo. La cola vieja sin gate_version queda retenida aquí. */
export function hardGateReason(v: QualityGateVerdict | null, clip?: ClipRow): string | null {
  if (!v || (v.gate_version ?? 0) < HARD_GATE_VERSION) {
    return "calidad: sin verificación visual de contenido/caption (gate v2): clip retenido hasta revalidar con los gates duros";
  }
  // Clip de noticia (2026-12-04): el influencer contando la noticia
  // con su voz, sin gameplay. Pasa solo con influencer visible,
  // contenido clasificado noticia_influencer y caption verificado;
  // tráiler/navegador/just chatting siguen retenidos igual.
  if (clip && isClipNoticia(clip)) {
    if (v.contenido_principal !== "noticia_influencer" || v.influencer_visible !== true) {
      return `calidad: clip de noticia sin influencer visible verificado (contenido principal ${v.contenido_principal ?? "sin clasificar"}, gate v2): clip retenido`;
    }
    if (v.caption_verificado !== true) {
      return "calidad: título/descripción no verificados contra el vídeo (gate v2): clip retenido hasta regenerar o revalidar";
    }
    return null;
  }
  if (v.contenido_principal !== "gameplay" || v.gameplay_verificado !== true) {
    return `calidad: contenido principal ${v.contenido_principal ?? "sin clasificar"} sin gameplay verificado (gate v2): clip retenido, no es gameplay publicable`;
  }
  if (v.caption_verificado !== true) {
    return "calidad: título/descripción no verificados contra el vídeo (gate v2): clip retenido hasta regenerar o revalidar";
  }
  return null;
}

/** ¿Es un «sabías que»? Su ruta tiene verificación propia plano
 *  por plano y queda exenta del gate v2 de clips normales. */
/** ¿Es un clip de noticia? viral.job_type="clip_noticia": el
 *  influencer hablando a cámara (sin narración, sin gameplay). */
function isClipNoticia(clip: ClipRow): boolean {
  const viral = parseViralJson(clip.viral) as Record<string, unknown>;
  return viral.job_type === "clip_noticia";
}

function isSabiasQueClip(clip: ClipRow): boolean {
  if (clip.origin === "sabias_que") return true;
  const viral = parseViralJson(clip.viral) as Record<string, unknown>;
  return viral.job_type === "sabias_que";
}

/** La puerta B4 sobre un clip. Pura: no toca D1, así se prueba
 *  sin mocks. Ver el comentario del módulo para las reglas.
 *
 *  P0 (2026-11-27, fallo abierto del juez): un veredicto
 *  pendiente_revision NO es un rechazo de calidad — es el juez
 *  (Gemini) no disponible. Si las capas deterministas se midieron
 *  y pasaron (hard_pasa true: cara, layout y plantilla OK en
 *  píxeles), el clip PASA marcado como no medido (unmeasured),
 *  con el motivo del juez para que quede registrado; si la medida
 *  determinista falló (hard_pasa false) o no se midió (veredicto
 *  viejo, sin hard_pasa), sigue frenando, pero el motivo dice la
 *  causa real (el motivo guardado por el cerebro) en vez del
 *  genérico "validación pendiente_revision". Los umbrales NO se
 *  tocan: un "rechazado" real sigue frenando DURO siempre. */
export function qualityGateForClip(
  clip: ClipRow,
  opts?: { exemptHardGate?: boolean },
): QualityGateCheck {
  const exemptHardGate = opts?.exemptHardGate === true || isSabiasQueClip(clip);
  const v = parseQualityGate(clip);
  if (v) {
    // P0 (2026-11-27): la rama pendiente VA ANTES del pasa: el
    // cerebro devuelve pendiente_revision con pasa True en el
    // fallo abierto del juez (hard_pasa true: cara/layout/
    // plantilla medidos y OK, solo falta el juez). La decisión se
    // MANTIENE como pendiente_revision a propósito: así el clip
    // sigue contando como pendiente en el tracker de descartes y
    // sigue siendo revalidable cuando Gemini vuelva (un
    // "observado" lo escondería de ambos). Pasa, pero marcado
    // como no medido, con el motivo del juez.
    if (v.decision === "pendiente_revision" && v.hard_pasa === true
        && (exemptHardGate || !hardGateReason(v, clip))) {
      return { reason: null, hard: false, unmeasured: true, unmeasuredReason: v.motivo || "juez no disponible" };
    }
    // Juez pendiente (2026-12-08): Gemini caído con error
    // transitorio. Retención BLANDA: no se publica contenido sin
    // verificar, pero el intento no va a draft sin salida — el
    // revalidador lo re-juzga cuando el juez vuelve y el intento
    // se reprograma (classifyGateBlock lo marca transitorio).
    // La publicación manual pasa por el mismo publishGate, así
    // que tampoco publica a mano: mismo motivo, mismo freno.
    if (v.juez_pendiente === true
        || (v.decision === "pendiente_revision" && v.pasa === null && v.juez_disponible === false)) {
      return { reason: "calidad: juez no disponible, pendiente de re-juzgar", hard: false };
    }
    if (v.pasa === true) {
      // Gate v2: un aprobado/observado viejo sin verificación de
      // contenido/caption NO publica (cola vieja retenida).
      if (!exemptHardGate) {
        const hardReason = hardGateReason(v, clip);
        if (hardReason) return { reason: hardReason, hard: true };
      }
      return { reason: null, hard: false };
    }
    if (v.decision === "rechazado") {
      const detalle = failedLabels(v);
      const motivo = v.motivo || (detalle ? `fallan: ${detalle}` : "validación final rechazada");
      return { reason: `calidad: ${motivo}`, hard: true };
    }
    if (v.decision === "pendiente_revision") {
      const motivo = v.motivo || "juez no disponible";
      if (v.hard_pasa === false) {
        return { reason: `calidad: sin veredicto válido (juez no disponible: ${motivo} — la medida determinista tampoco pasó)`, hard: false };
      }
      return { reason: `calidad: sin veredicto válido (juez no disponible: ${motivo} — veredicto no medido)`, hard: false };
    }
    // desactivada: sin veredicto válido.
    const motivo = v.motivo || `validación ${v.decision}`;
    return { reason: `calidad: sin veredicto válido (${motivo})`, hard: false };
  }
  if (hasQualityGate(clip)) {
    return { reason: "calidad: veredicto de calidad ilegible (JSON roto)", hard: false };
  }
  // Clip anterior a B4 / sin veredicto. Gate v2 (2026-12-03):
  // preview_seen=1 ya NO basta para un clip normal (la cola
  // vieja aprobada por preview dejaba pasar navegador/tráiler):
  // hace falta la verificación visual de contenido/caption.
  // Solo «sabías que» (ruta propia) pasa por preview.
  if (exemptHardGate && clip.preview_seen === 1) return { reason: null, hard: false };
  return {
    reason: "calidad: sin verificación visual de contenido/caption (gate v2): clip retenido hasta revalidar con los gates duros",
    hard: true,
  };
}
