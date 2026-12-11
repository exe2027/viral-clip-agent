# Verificador de subidas — dentro del proyecto (2026-12-04)

Orden del usuario: «Debe haber un verificador que vea si se están
subiendo videos o no a las diferentes cuentas» y «Tienes que
desarrollarlo para que quede dentro del proyecto funcionando».

## Piezas

1. **Worker** `panel-backend/worker/src/publish-health.ts`:
   por tenant × plataforma × idioma, publicados 24 h (misma
   fuente del gate, `countPublishedLast24h`), último vídeo,
   piso=tope=6 total por canal, cola publicable evaluada con el
   mismo `publishGate`, programados, fallos y causa exacta si
   está en cero. Corre solo cada 2 h en el `scheduled` de
   `avc` y `avc-kaez`; endpoint `GET /api/publish-health`.
2. **Panel**: tarjeta «Verificador de subidas» en el inicio
   (`panel-backend/frontend/dist/index.html` + `app.js`,
   `loadPublishHealth`). El frontend del panel ES ese `dist`
   (no hay fuente con build: se edita ahí y se despliega a
   Pages tal cual; reconstruir = desplegar `frontend/dist`).
3. **Auto-destrabe**: con alertas, el Worker encola lo
   publicable; sin material, dispara `panel-live` (generación
   de clips ES/EN del cerebro) + revalidación. La alerta que
   siga viva queda en `worker_events` (`verificador_subidas`).
4. **Generación «sabías que» ES/EN** `clipagent/sabias_que_gen.py`:
   piggyback al final de `clipagent worker --once` (workflow
   diario existente, sin tocar `.github/workflows`). Lee
   `/api/publish-health` con la sesión del cerebro (brain
   token, sin login manual); si una cola «sabías que» cierra
   bajo el piso sin material, genera un vídeo del idioma:
   borrador del descubridor o banco verificado, B-roll real
   (yt-dlp), voz Fish (Adrian EN / Nandez ES, `FISH_API_KEY`
   en el entorno del runner), subtítulos bajo el gameplay,
   registro por API y aprobación a `listo` (el Worker
   auto-encola con gate y cuota). Sin tema verificado con
   B-roll o sin `FISH_API_KEY`, devuelve el motivo exacto.
5. **Endpoint EN**: `POST /api/worker/run-sabias-que` acepta
   `language:"en"` + `script_en` (antes solo ES v1).

## Dependencias de terceros que quedan

- Kaez: credenciales indescifrables; el verificador lo reporta
  bloqueado con causa, sin tocar su cuenta. Solo kaez
  re-pegando credenciales lo destraba.
- Voz: `FISH_API_KEY` debe existir en el entorno del cerebro
  (runner) para sintetizar Adrian/Nandez; sin ella la
  generación lo dice y no inventa audio.

## Decisiones 2026-12-11 (mezcla, alerta, D1, visibilidad, kaez)

- **B) Mezcla 3+3 fijo** por canal/día calendario (Santiago):
  3 clips + 3 «sabías que» de los 6. La valla vive en el
  enqueue automático (`daily-mix.ts` + `enqueue.ts`); si una
  cola no tiene material honesto para su mitad (clips: Cola con
  vídeo/score; «sabías que»: `listo` + verificación + vídeo),
  la otra completa hasta 6 y queda registrado en
  `worker_events` (`mezcla_3_3`, fallback). El publish manual
  explícito no pasa por la mezcla (sí por tope 6/rolling/
  espaciamiento). El plan diario refleja la mezcla.
- **c) Alerta Telegram inmediata solo si un canal proyecta
  cerrar <6** (proyección de día calendario: publicados
  visibles + programados de hoy + min(publicables, huecos con
  piso 90 min), tras el destrabado del verificador; dedupe 6 h
  por canal+día vía `worker_events` `alerta_6dia`). Sin
  `TELEGRAM_BOT_TOKEN` o sin chat vinculado degrada a
  evento+log. **Informe diario 23:40** Santiago con el cierre
  por canal (mezcla visible). Día libre y bloqueo duro de
  cuenta no alertan por Telegram (sí salen en el informe).
- **b) D1 gratis**: cron principal `*/5` → `*/10` (seba; el
  espaciamiento es mínimo 90–120 min, un vencido ≤10 min tarde
  no lo viola y 6 caben en ~10 h); verificador 1 h → 2 h y
  candidatos 500 → 150/idioma; revisión de ciclo 12 → 30 min;
  dispatch live 15 → 30 min; watchdog 10 → 20 min;
  revalidación 6 h → 12 h; descubridor 3 h → 6 h (mínimo 6).
- **Visibilidad pública post-publicación** (`visibility.ts`):
  antes de contar, el verificador comprueba posted de hoy
  (>30 min, máx. 8/corrida) por oEmbed público (YouTube/
  TikTok) o marcadores inequívocos (Instagram/Facebook; el muro
  de login es «desconocido», no marca). Lo invisible definitivo
  se marca `deleted_at` y **deja de contar** para 6/día,
  mezcla, rolling y gate; el destrabado re-encola reemplazo si
  hay material y hueco hoy, y la alerta sale por el camino <6.
- **Kaez cron**: bandas `*/10 12-23,0-3` UTC (Chile verano
  09:00–00:50, invierno 08:00–23:50), continuo sin hueco de
  tarde: el sexto cabe ≤19:00 en el peor caso y son 96
  despertares/día (antes 132). **Live-only**: los crons de kaez
  viven por API (schedules de `avc-kaez`); `wrangler.kaez.live.toml`
  es el registro y al desplegar hay que aplicar/verificar por
  API exactamente `["*/10 12-23 * * *", "*/10 0-3 * * *"]`.
