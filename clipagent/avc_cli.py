#!/usr/bin/env python3
"""CLI unificada de Agent Viral Clip (`avc`), pensada para agentes.

Solo lectura en esta primera versión: salud, contadores, cola,
influencers, cuentas, jobs y ajustes de TODAS las cuentas con el
mismo código. Solo difieren los datos/configuración por tenant
(tenants.yaml + variables de entorno).

Uso:
    avc health --tenant all --json
    avc counters --tenant sebastian
    avc queue --tenant all --language es --limit 20 --json
    python -m clipagent.avc_cli jobs --tenant kaez --state failed

Credenciales SOLO por entorno, por tenant (nunca en código, repo,
logs ni salida):
    AVC_<TENANT>_PANEL_USERNAME / AVC_<TENANT>_PANEL_PASSWORD
    PANEL_USERNAME_<TENANT> / PANEL_PASSWORD_<TENANT>   (existente)
    AVC_<TENANT>_PANEL_SESSION_TOKEN / PANEL_SESSION_TOKEN_<TENANT>
Con un solo tenant también valen PANEL_USERNAME/PANEL_PASSWORD si
PANEL_TENANT coincide con ese tenant. Sin credenciales, `health`
funciona igual y el resto dice qué variable falta.

Base URL por tenant: --base-url (un solo tenant) >
AVC_<TENANT>_BASE_URL > PANEL_BASE_URL_<TENANT> > tenants.yaml.
"""
import argparse
import json
import os
import re
import sys
import urllib.error
import urllib.parse
import urllib.request

USER_AGENT = "avc-cli/1.0 (+agent-native; solo lectura)"

# Claves que jamás salen por la CLI, vengan de donde vengan.
_SECRET_KEY_RE = re.compile(
    r"(password|passwd|secret|token|credential|api[_-]?key|"
    r"authorization|cookie|private[_-]?key)", re.IGNORECASE)
# Excepciones seguras: booleanos/fechas de estado, sin valor secreto.
_SAFE_KEYS = {"has_credential", "credential_changed_at",
              "verification_current"}


def sanitize(value):
    """Copia sin claves secretas (recursivo). Nunca muta el origen."""
    if isinstance(value, dict):
        out = {}
        for key, item in value.items():
            if key not in _SAFE_KEYS and _SECRET_KEY_RE.search(str(key)):
                continue
            out[key] = sanitize(item)
        return out
    if isinstance(value, list):
        return [sanitize(item) for item in value]
    return value


class AvcError(Exception):
    """Error de un tenant; no tumba a los demás en --tenant all."""

    def __init__(self, message, status=None, missing_env=None):
        super().__init__(message)
        self.status = status
        self.missing_env = list(missing_env or [])


class AvcClient:
    """Cliente HTTP mínimo del panel (urllib, sin dependencias)."""

    def __init__(self, base_url, timeout=30, opener=None):
        self.base_url = (base_url or "").rstrip("/")
        self.timeout = timeout
        self._opener = opener or urllib.request.urlopen
        self._token = None

    def request(self, method, path, body=None, auth=False):
        url = self.base_url + path
        headers = {"User-Agent": USER_AGENT,
                   "Accept": "application/json"}
        if auth and self._token:
            headers["Authorization"] = "Bearer " + self._token
        data = None
        if body is not None:
            data = json.dumps(body).encode("utf-8")
            headers["Content-Type"] = "application/json"
        req = urllib.request.Request(url, data=data, headers=headers,
                                     method=method)
        try:
            with self._opener(req, timeout=self.timeout) as resp:
                payload = resp.read()
        except urllib.error.HTTPError as exc:
            detail = ""
            try:
                raw = exc.read().decode("utf-8", "ignore")
                parsed = json.loads(raw) if raw else {}
                detail = str(parsed.get("error") or parsed.get("message")
                             or "")[:200]
            except Exception:
                detail = ""
            raise AvcError(
                f"{method} {path} -> HTTP {exc.code}"
                + (f": {detail}" if detail else ""),
                status=exc.code) from None
        except (urllib.error.URLError, TimeoutError, OSError) as exc:
            raise AvcError(f"{method} {path} -> red: {exc}") from None
        if not payload:
            return {}
        try:
            return json.loads(payload.decode("utf-8", "ignore"))
        except ValueError:
            raise AvcError(f"{method} {path} -> respuesta no JSON") \
                from None

    def login(self, username, password):
        res = self.request("POST", "/api/auth/login",
                           body={"username": username,
                                 "password": password})
        token = res.get("token") if isinstance(res, dict) else None
        if not token:
            raise AvcError("login sin token en la respuesta")
        self._token = token
        return res

    def set_session_token(self, token):
        self._token = token or None


def _env_suffix(tenant):
    return re.sub(r"[^A-Za-z0-9]", "_", tenant).upper()


def tenant_credentials(tenant, env, single=False):
    """(username, password, session_token, nombres_faltantes).

    Solo lee nombres de variables; los valores nunca se imprimen.
    """
    suf = _env_suffix(tenant)
    user_vars = [f"AVC_{suf}_PANEL_USERNAME", f"PANEL_USERNAME_{suf}"]
    pass_vars = [f"AVC_{suf}_PANEL_PASSWORD", f"PANEL_PASSWORD_{suf}"]
    token_vars = [f"AVC_{suf}_PANEL_SESSION_TOKEN",
                  f"PANEL_SESSION_TOKEN_{suf}"]
    if single and (env.get("PANEL_TENANT") or "").strip() == tenant:
        user_vars.append("PANEL_USERNAME")
        pass_vars.append("PANEL_PASSWORD")
        token_vars.append("PANEL_SESSION_TOKEN")

    def first(names):
        for name in names:
            if env.get(name):
                return env[name]
        return None

    username, password = first(user_vars), first(pass_vars)
    token = first(token_vars)
    missing = []
    if not token and not (username and password):
        if not username:
            missing.append(user_vars[0])
        if not password:
            missing.append(pass_vars[0])
    return username, password, token, missing


def tenant_base_url(tenant, config, env, override=None, single=False):
    suf = _env_suffix(tenant)
    if override:
        return override.rstrip("/")
    for name in (f"AVC_{suf}_BASE_URL", f"PANEL_BASE_URL_{suf}"):
        if env.get(name):
            return env[name].rstrip("/")
    if config.get("base_url"):
        return str(config["base_url"]).rstrip("/")
    if single and env.get("PANEL_BASE_URL"):
        return env["PANEL_BASE_URL"].rstrip("/")
    raise AvcError(
        f"sin base URL para el tenant {tenant}: define "
        f"AVC_{suf}_BASE_URL o base_url en tenants.yaml",
        missing_env=[f"AVC_{suf}_BASE_URL"])


def _filter_clips(clips, args):
    out = list(clips or [])
    if getattr(args, "status", None) and args.status != "publicado":
        out = [c for c in out
               if str(c.get("status") or "") == args.status]
    if getattr(args, "language", None):
        out = [c for c in out
               if str(c.get("language") or "") == args.language]
    if getattr(args, "influencer", None):
        needle = args.influencer.lower()
        fields = ("influencer_id", "influencer", "streamer",
                  "handle", "title")
        out = [c for c in out if any(
            needle in str(c.get(f) or "").lower() for f in fields)]
    limit = getattr(args, "limit", None)
    if limit is not None:
        out = out[:max(0, int(limit))]
    return out


def run_command_for_tenant(command, tenant, config, args, env,
                           opener=None, single=False):
    """Ejecuta un comando de lectura para UN tenant. Devuelve data."""
    base_url = tenant_base_url(tenant, config, env,
                               override=args.base_url, single=single)
    client = AvcClient(base_url, timeout=args.timeout, opener=opener)
    if command == "health":
        return sanitize(client.request("GET", "/api/health"))

    username, password, token, missing = tenant_credentials(
        tenant, env, single=single)
    if missing:
        raise AvcError(
            "faltan credenciales en el entorno para "
            f"{tenant}: define " + " y ".join(missing)
            + " (nunca por chat ni en el repo)",
            missing_env=missing)
    if token:
        client.set_session_token(token)
    else:
        client.login(username, password)

    if command == "counters":
        return sanitize(client.request("GET", "/api/counters",
                                       auth=True))
    if command in ("queue", "clips"):
        if getattr(args, "status", None) == "publicado":
            limit = min(500, max(1, int(args.limit or 50)))
            path = f"/api/clips?status=publicado&limit={limit}"
        else:
            path = "/api/clips"
        res = client.request("GET", path, auth=True)
        clips = _filter_clips(res.get("clips") or [], args)
        return sanitize({"clips": clips, "count": len(clips)})
    if command == "influencers":
        res = client.request("GET", "/api/influencers", auth=True)
        rows = res.get("influencers") or []
        if getattr(args, "active_only", False):
            rows = [r for r in rows if r.get("active")]
        if getattr(args, "language", None):
            rows = [r for r in rows
                    if str(r.get("language") or "") == args.language]
        return sanitize({"influencers": rows, "count": len(rows)})
    if command == "accounts":
        res = client.request("GET", "/api/accounts", auth=True)
        rows = res.get("accounts") or []
        if getattr(args, "platform", None):
            rows = [r for r in rows
                    if str(r.get("platform") or "") == args.platform]
        if getattr(args, "language", None):
            rows = [r for r in rows
                    if str(r.get("language") or "") == args.language]
        return sanitize({"accounts": rows, "count": len(rows)})
    if command == "jobs":
        params = {"limit": str(min(100, max(1, int(args.limit or 50))))}
        if getattr(args, "state", None):
            params["state"] = args.state
        path = "/api/jobs?" + urllib.parse.urlencode(params)
        res = client.request("GET", path, auth=True)
        jobs = res.get("jobs") or []
        return sanitize({"jobs": jobs, "count": len(jobs)})
    if command == "settings":
        return sanitize(client.request("GET", "/api/settings",
                                       auth=True))
    raise AvcError(f"comando desconocido: {command}")


def _human_lines(command, block):
    tenant = block["tenant"]
    if not block["ok"]:
        err = block["error"]
        return [f"[{tenant}] ERROR: {err['message']}"]
    data = block["data"] or {}
    if command == "tenants":
        return [f"[{tenant}] base_url={data.get('base_url') or '-'}"]
    if command == "health":
        return [f"[{tenant}] ok={data.get('ok')} "
                f"worker_running={data.get('worker_running')} "
                f"time={data.get('time', '-')}"]
    if command == "counters":
        lines = [f"[{tenant}] contadores (24 h):"]
        for key in sorted(data):
            if key in ("ok", "tenant"):
                continue
            lines.append(f"  {key}: {json.dumps(data[key], ensure_ascii=False)}")
        return lines
    if command in ("queue", "clips"):
        lines = [f"[{tenant}] cola: {data.get('count', 0)} clip(s)"]
        for clip in data.get("clips") or []:
            lines.append(
                f"  #{clip.get('id')} [{clip.get('status', '-')}/"
                f"{clip.get('language', '-')}] "
                f"score={clip.get('score', '-')} "
                f"{str(clip.get('title') or '')[:80]}")
        return lines
    if command == "influencers":
        lines = [f"[{tenant}] influencers: {data.get('count', 0)}"]
        for row in data.get("influencers") or []:
            lines.append(
                f"  {row.get('handle') or row.get('name')} "
                f"({row.get('platform', '-')}/{row.get('language', '-')}) "
                f"activo={bool(row.get('active'))}")
        return lines
    if command == "accounts":
        lines = [f"[{tenant}] cuentas: {data.get('count', 0)}"]
        for row in data.get("accounts") or []:
            lines.append(
                f"  {row.get('platform', '-')}/{row.get('language', '-')} "
                f"{row.get('label') or ''} estado={row.get('status', '-')} "
                f"credencial={'sí' if row.get('has_credential') else 'no'}")
        return lines
    if command == "jobs":
        lines = [f"[{tenant}] jobs: {data.get('count', 0)}"]
        for job in data.get("jobs") or []:
            lines.append(
                f"  #{job.get('id')} {job.get('platform', '-')}/"
                f"{job.get('language', '-')} estado={job.get('state', '-')} "
                f"clip={job.get('clip_id', '-')}")
        return lines
    if command == "settings":
        settings = data.get("settings") or {}
        lines = [f"[{tenant}] ajustes:"]
        for key in sorted(settings):
            lines.append(f"  {key}: {json.dumps(settings[key], ensure_ascii=False)}")
        return lines
    return [f"[{tenant}] {json.dumps(data, ensure_ascii=False)}"]


def build_parser():
    parser = argparse.ArgumentParser(
        prog="avc",
        description="CLI unificada de Agent Viral Clip (solo lectura, "
                    "todas las cuentas con el mismo código).")
    parser.add_argument("--json", action="store_true",
                        help="salida JSON estable (también errores)")
    parser.add_argument("--tenant", default=None,
                        help="tenant de tenants.yaml o 'all' "
                             "(por defecto: all)")
    parser.add_argument("--base-url", default=None,
                        help="override de la base URL (un solo tenant)")
    parser.add_argument("--timeout", type=float, default=30,
                        help="timeout HTTP en segundos (defecto 30)")
    sub = parser.add_subparsers(dest="command", required=True)

    def add(name, help_text):
        p = sub.add_parser(name, help=help_text)
        # Globales también tras el comando; SUPPRESS para no pisar
        # los valores dados antes del comando.
        p.add_argument("--json", action="store_true",
                       default=argparse.SUPPRESS)
        p.add_argument("--tenant", default=argparse.SUPPRESS)
        p.add_argument("--base-url", default=argparse.SUPPRESS)
        p.add_argument("--timeout", type=float,
                       default=argparse.SUPPRESS)
        return p

    add("health", "Salud del Worker por tenant (sin credenciales)")
    add("counters", "Contadores Hoy/24 h por plataforma e idioma")
    add("tenants", "Tenants configurados (sin tocar la red)")
    p_queue = add("queue", "Cola de clips (alias: clips)")
    p_queue.add_argument("--status", default=None,
                         help="estado del clip; 'publicado' usa la "
                              "vista de subidos de la API")
    p_queue.add_argument("--language", default=None, choices=["es", "en"])
    p_queue.add_argument("--influencer", default=None,
                         help="filtro por influencer/handle/título")
    p_queue.add_argument("--limit", type=int, default=50)
    p_clips = add("clips", "Alias de queue")
    p_clips.add_argument("--status", default=None)
    p_clips.add_argument("--language", default=None, choices=["es", "en"])
    p_clips.add_argument("--influencer", default=None)
    p_clips.add_argument("--limit", type=int, default=50)
    p_inf = add("influencers", "Influencers del panel")
    p_inf.add_argument("--active-only", action="store_true")
    p_inf.add_argument("--language", default=None, choices=["es", "en"])
    p_acc = add("accounts", "Cuentas API (estado, nunca credenciales)")
    p_acc.add_argument("--platform", default=None)
    p_acc.add_argument("--language", default=None, choices=["es", "en"])
    p_jobs = add("jobs", "Jobs de publicación")
    p_jobs.add_argument("--state", default=None, choices=[
        "scheduled", "processing", "posted", "failed", "draft",
        "awaiting_captcha"])
    p_jobs.add_argument("--limit", type=int, default=50)
    add("settings", "Ajustes efectivos no secretos")
    return parser


def main(argv=None, env=None, opener=None, out=None):
    env = os.environ if env is None else env
    out = sys.stdout if out is None else out
    args = build_parser().parse_args(argv)
    command = args.command
    want_json = bool(getattr(args, "json", False))

    from .tenant import TenantError, load_tenant_configs
    try:
        configs = load_tenant_configs()
    except TenantError as exc:
        return _emit(command, [], want_json, out,
                     fatal=str(exc))
    by_id = {c["id"]: c for c in configs}
    selected = (args.tenant or "all").strip()
    if selected == "all":
        tenants = [c["id"] for c in configs]
    elif selected in by_id:
        tenants = [selected]
    else:
        return _emit(command, [], want_json, out, fatal=(
            f"tenant {selected!r} no está en tenants.yaml "
            f"({sorted(by_id)}); usa --tenant all o añade el tenant "
            "a la lista"))
    if args.base_url and len(tenants) != 1:
        return _emit(command, [], want_json, out, fatal=(
            "--base-url solo vale con un único --tenant, no con all"))

    blocks = []
    for tenant in tenants:
        config = by_id[tenant]
        try:
            if command == "tenants":
                try:
                    base = tenant_base_url(
                        tenant, config, env, override=args.base_url,
                        single=len(tenants) == 1)
                except AvcError:
                    base = None
                data = {"base_url": base}
            else:
                data = run_command_for_tenant(
                    command, tenant, config, args, env, opener=opener,
                    single=len(tenants) == 1)
            blocks.append({"tenant": tenant, "ok": True, "data": data})
        except AvcError as exc:
            error = {"message": str(exc)}
            if exc.status is not None:
                error["status"] = exc.status
            if exc.missing_env:
                error["missing_env"] = exc.missing_env
            blocks.append({"tenant": tenant, "ok": False,
                           "error": error})
        except Exception as exc:  # un tenant no tumba a los demás
            blocks.append({"tenant": tenant, "ok": False,
                           "error": {"message": f"{type(exc).__name__}: {exc}"}})
    return _emit(command, blocks, want_json, out)


def _emit(command, blocks, want_json, out, fatal=None):
    ok = fatal is None and all(b["ok"] for b in blocks) and bool(blocks)
    if want_json:
        payload = {"ok": ok, "command": command, "results": blocks}
        if fatal:
            payload["error"] = {"message": fatal}
        out.write(json.dumps(payload, ensure_ascii=False, indent=2)
                  + "\n")
    else:
        if fatal:
            out.write(f"ERROR: {fatal}\n")
        for block in blocks:
            for line in _human_lines(command, block):
                out.write(line + "\n")
    if fatal:
        return 2
    return 0 if ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
