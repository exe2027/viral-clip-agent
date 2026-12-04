# CLI unificada `avc`

CLI de solo lectura, pensada para agentes: mismo código para todas
las cuentas (seba, kaez o 100 cuentas); solo difieren los datos por
tenant en `tenants.yaml` y las variables de entorno. Inspirada en la
idea de CLI-Anything (CLI + JSON + SKILL.md), con código propio.

## Instalación

```bash
pip install -e .
avc --help
# o sin instalar:
python -m clipagent.avc_cli --help
```

## Comandos

Todos aceptan `--json`, `--tenant <nombre>|all` (por defecto
`all`), `--base-url` (solo un tenant) y `--timeout <segundos>`.

| Comando | Qué lee | Credenciales |
|---|---|---|
| `avc health` | `GET /api/health` del Worker de cada tenant | no |
| `avc tenants` | tenants y base URL configurados (sin red) | no |
| `avc counters` | `GET /api/counters` (Hoy / 24 h) | sí |
| `avc queue` (alias `clips`) | `GET /api/clips`, filtros `--status/--language/--influencer/--limit` | sí |
| `avc influencers` | `GET /api/influencers`, `--active-only/--language` | sí |
| `avc accounts` | `GET /api/accounts` (estado; nunca valores de credenciales) | sí |
| `avc jobs` | `GET /api/jobs`, `--state/--limit` | sí |
| `avc settings` | `GET /api/settings` (claves secretas saneadas) | sí |

No hay mutaciones en esta versión: publicar videos no va en la CLI.

## Ejemplos

```bash
avc health --tenant all --json
avc counters --tenant sebastian
avc queue --tenant all --language es --limit 20 --json
avc queue --tenant kaez --status publicado --limit 10 --json
avc jobs --tenant all --state failed --json
avc influencers --tenant all --active-only
```

Con `--json` la salida es estable y parseable, también en error:
`{"ok": bool, "command": ..., "results": [{"tenant", "ok",
"data"|"error"}]}`. Si un tenant falla en `--tenant all`, los demás
siguen y el fallo queda en su bloque. Código de salida: 0 todo bien,
1 algún tenant falló, 2 error de uso/configuración.

## Credenciales (solo entorno, nunca en el repo)

Por tenant, con el nombre en mayúsculas (`SEBASTIAN`, `KAEZ`, …):

```bash
AVC_SEBASTIAN_PANEL_USERNAME=...
AVC_SEBASTIAN_PANEL_PASSWORD=...
# o el esquema existente:
PANEL_USERNAME_SEBASTIAN=...
PANEL_PASSWORD_SEBASTIAN=...
# o una sesión ya canjeada:
AVC_SEBASTIAN_PANEL_SESSION_TOKEN=...
```

Base URL: `--base-url` > `AVC_<TENANT>_BASE_URL` >
`PANEL_BASE_URL_<TENANT>` > `base_url` de `tenants.yaml`. Una cuenta
nueva se añade como dato en `tenants.yaml` (`id` + `base_url`), sin
tocar código. Ningún secreto se imprime: la salida sanea claves de
token/password/secret/credential venga lo que venga de la API.

## Verificador de subidas

El verificador vive en el proyecto (tarjeta en el panel
https://avc-em9.pages.dev y endpoint autenticado
`GET /api/publish-health` por tenant): publicados 24 h, último
vídeo, piso 3/tope 5 por plataforma × idioma × cola, cola
publicable y causa si está en cero; revisión horaria con
auto-destrabe y alerta. Todavía no es un comando `avc`: para
revisarlo por CLI se usan `avc counters` + `avc jobs` de todas las
cuentas (`--tenant all`). Reglas vigentes y formatos: README
§2026-12-04 y `docs/VERIFICADOR-SUBIDAS.md`.
