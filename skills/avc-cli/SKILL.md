---
name: avc-cli
description: Operar Agent Viral Clip por CLI de solo lectura (health, contadores, cola, influencers, cuentas, jobs, ajustes) para todas las cuentas igual, con salida JSON.
---

# avc-cli — CLI unificada de Agent Viral Clip

Usa esta CLI para revisar el estado del proyecto sin abrir el panel
web. Es de **solo lectura**: no publica, no muta, no activa nada.

## Reglas

- Un solo proyecto, mismo código para todas las cuentas (seba, kaez
  o 100 cuentas). Nunca trabajes en una sola cuenta si el pedido es
  general: usa `--tenant all`.
- Nunca imprimas ni pidas secretos. Las credenciales viven solo en
  variables de entorno por tenant; si faltan, la CLI dice qué
  variable falta. No las pidas por chat ni las guardes en archivos.
- Prefiere `--json` para parsear; la salida humana es para personas.

## Comandos

```bash
avc health --tenant all --json        # sin credenciales
avc tenants --json                    # configuración, sin red
avc counters --tenant all --json      # Hoy / 24 h por plataforma
avc queue --tenant all --language es --limit 20 --json
avc queue --tenant kaez --status publicado --json
avc influencers --tenant all --active-only --json
avc accounts --tenant all --json      # estado, nunca credenciales
avc jobs --tenant all --state failed --json
avc settings --tenant all --json
```

Globales en todos: `--json`, `--tenant <nombre>|all` (defecto
`all`), `--base-url` (un solo tenant), `--timeout <segundos>`.
Sin instalar: `python -m clipagent.avc_cli <comando> ...`.

## Salida JSON

```json
{"ok": true, "command": "health", "results": [
  {"tenant": "sebastian", "ok": true, "data": {"ok": true}},
  {"tenant": "kaez", "ok": false,
   "error": {"message": "...", "status": 503}}]}
```

Un tenant caído no tumba a los demás. Exit: 0 ok, 1 algún tenant
falló, 2 uso/configuración.

## Entorno por tenant

`AVC_<TENANT>_PANEL_USERNAME` / `AVC_<TENANT>_PANEL_PASSWORD` (o
`PANEL_USERNAME_<TENANT>` / `PANEL_PASSWORD_<TENANT>`, o
`AVC_<TENANT>_PANEL_SESSION_TOKEN`). Base URL:
`AVC_<TENANT>_BASE_URL` o `base_url` en `tenants.yaml`.
Detalle completo en `docs/CLI.md`.

## Estado vigente (2026-12-04)

- Formatos: clip, «sabías que» ES/EN (Nandez/Adrian, subtítulos
  bajo el vídeo), meme y clip de noticia del influencer (su voz,
  sin narración, idioma del influencer; Rubius solo ES).
- Cuotas 3–5/día por plataforma/cuenta, espaciado 90–180 min;
  mismo vídeo en todas las redes del tenant, solo difiere idioma;
  seba y kaez nunca comparten; gate v2 fail-closed; duración
  variable [pico − 20, pico + hasta 40] tope 60 s; 24 influencers
  activos (12 ES, 12 EN).
- Verificador de subidas dentro del proyecto: tarjeta en el panel
  https://avc-em9.pages.dev y `GET /api/publish-health` (revisión
  horaria, piso 3/tope 5, auto-destrabe, alerta con causa). No es
  comando `avc` todavía: usa `counters` + `jobs --tenant all`.
