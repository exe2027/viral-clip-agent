# Verificador de subidas — dentro del proyecto (2026-12-04)

Orden del usuario: «Debe haber un verificador que vea si se están
subiendo videos o no a las diferentes cuentas» y «Tienes que
desarrollarlo para que quede dentro del proyecto funcionando».

## Piezas

1. **Worker** `panel-backend/worker/src/publish-health.ts`:
   por tenant × plataforma × idioma, publicados 24 h (misma
   fuente del gate, `countPublishedLast24h`), último vídeo,
   piso 3/tope 5 por cola, cola publicable evaluada con el
   mismo `publishGate`, programados, fallos y causa exacta si
   está en cero. Corre solo cada hora en el `scheduled` de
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
