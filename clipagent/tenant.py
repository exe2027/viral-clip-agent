#!/usr/bin/env python3
"""Tenant del panel: sin valor por defecto (2026-11-18).

Regla (MEJORAS-PENDIENTES.md 2.1): si falta ``PANEL_TENANT``, el
proceso debe abortar con error claro, sin tocar la red. Antes el
código caía a ``"sebastian"`` y un workflow de otra persona sin esa
variable leía y escribía la configuración de Sebastian.

El tenant válido se resuelve así:
  1. argumento explícito, o variable ``PANEL_TENANT``;
  2. debe estar en la lista blanca ``tenants.yaml`` (solo IDs, sin
     secretos; se puede apuntar a otro archivo con
     ``PANEL_TENANTS_FILE`` en tests).

``require_tenant`` solo se llama cuando el panel VA a usarse (hay
credenciales o URL del Worker configuradas). Sin panel configurado,
el cerebro sigue solo con ``config.yaml`` y no hace falta tenant.
"""
import os
from pathlib import Path

ENV_VAR = "PANEL_TENANT"
DEFAULT_TENANTS_FILE = Path(__file__).resolve().parents[1] / "tenants.yaml"


class TenantError(ValueError):
    """Falta PANEL_TENANT o no está en la lista blanca."""


def load_tenant_configs(path=None):
    """Configuración por tenant desde tenants.yaml.

    Formatos aceptados (mismo código para 2 o 100 cuentas; solo
    cambian los datos):
      tenants: [sebastian, kaez]
      tenants:
        - id: sebastian
          base_url: https://avc.example.workers.dev
    Devuelve [{"id": ..., "base_url": ...|None}, ...] sin secretos.
    """
    path = Path(path or os.environ.get("PANEL_TENANTS_FILE")
                or DEFAULT_TENANTS_FILE)
    if not path.exists():
        raise TenantError(
            f"Falta PANEL_TENANT y no existe la lista blanca: {path} "
            "(crea tenants.yaml con los IDs permitidos)")
    try:
        import yaml
        data = yaml.safe_load(path.read_text(encoding="utf-8")) or {}
        raw = data.get("tenants") or []
    except ImportError:
        raw = []
        current = None
        for line in path.read_text(encoding="utf-8").splitlines():
            stripped = line.strip()
            if stripped.startswith("- id:"):
                current = {"id": stripped.split(":", 1)[1].strip()}
                raw.append(current)
            elif stripped.startswith("- "):
                current = stripped[2:].strip()
                raw.append(current)
            elif stripped.startswith("base_url:") and isinstance(
                    current, dict):
                current["base_url"] = stripped.split(":", 1)[1].strip()
    configs = []
    for entry in raw:
        if isinstance(entry, dict):
            tenant_id = str(entry.get("id") or entry.get("name")
                            or "").strip()
            base_url = str(entry.get("base_url") or "").strip() or None
        else:
            tenant_id = str(entry).strip()
            base_url = None
        if tenant_id:
            configs.append({"id": tenant_id, "base_url": base_url})
    if not configs:
        raise TenantError(f"Lista blanca vacía en {path}")
    return configs


def load_tenants(path=None):
    """Lista blanca de tenants desde tenants.yaml."""
    return [c["id"] for c in load_tenant_configs(path)]


def require_tenant(tenant=None, path=None):
    """Devuelve el tenant validado o levanta TenantError.

    Sin tenant (ni argumento ni PANEL_TENANT) aborta: nunca se
    devuelve un tenant por defecto.
    """
    tenant = (tenant or os.environ.get(ENV_VAR) or "").strip()
    if not tenant:
        raise TenantError(
            "Falta PANEL_TENANT: define la variable con el tenant "
            "del entorno del workflow (p. ej. PANEL_TENANT=sebastian). "
            "Sin ella el proceso aborta para no tocar la "
            "configuración de otro tenant.")
    allowed = load_tenants(path)
    if tenant not in allowed:
        raise TenantError(
            f"PANEL_TENANT={tenant!r} no está en la lista blanca "
            f"{allowed} (tenants.yaml). Revisa la variable o añade "
            "el tenant a la lista.")
    return tenant
