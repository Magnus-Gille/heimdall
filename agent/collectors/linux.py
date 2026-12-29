"""
collectors/linux.py

Linux (including Raspberry Pi) system metrics collector.

Extends base_metrics() from common.py with:
  temp_cpu_c   float   CPU temperature in °C (omitted if unresolvable)
  platform     str     "pi5" | "pi-zero" | "linux"
  os           str     "linux"

CPU temperature is discovered from sysfs thermal zones (issue #5) rather than
assumed to live at a fixed `thermal_zoneN` index -- that index is boot-order
assignment, not a stable identifier, and can change across reboots, kernel
updates, or hardware revisions. Each zone's declared `type` file IS stable,
so selection keys on that via the configurable priority list in
collectors/thermal_zone_types.py. See _list_thermal_zones/_select_cpu_temp
below; temp_cpu_c is simply omitted from the payload (never reported as 0)
when nothing resolves.
"""

import os
import re
import shutil
import subprocess
from datetime import datetime, timezone

from collectors.common import base_metrics
from collectors.thermal_zone_types import CPU_TEMP_ZONE_TYPES

# Root of the sysfs thermal-zone tree. A parameter (not a hard-coded literal
# inside the functions below) so tests can point it at a fixture directory --
# this also makes the module importable/testable on non-Linux dev machines.
DEFAULT_THERMAL_SYSFS_ROOT = "/sys/class/thermal"

_ZONE_DIR_RE = re.compile(r"thermal_zone\d+")

# Device tree model paths to try
_DT_MODEL_PATHS = [
    "/proc/device-tree/model",
    "/sys/firmware/devicetree/base/model",
]

# Configurable roots/paths for GPU GTT, meminfo, and vmstat so unit tests can
# run against fixture files on non-Linux hosts.
DEFAULT_DRM_SYSFS_ROOT = "/sys/class/drm"
DEFAULT_PROC_MEMINFO_PATH = "/proc/meminfo"
DEFAULT_PROC_VMSTAT_PATH = "/proc/vmstat"
DEFAULT_PROC_ROOT = "/proc"

MAX_SERVICES = 60
MAX_LISTED_UNITS = 200
MAX_UNPROXIED_MODEL_SERVERS = 10
RESTART_LOOP_THRESHOLD = 5
_SYSTEMCTL_TIMEOUT_S = 5
_UINT64_MAX = (1 << 64) - 1

_SYSTEMD_UNIT_RE = re.compile(r"^[A-Za-z0-9@._:-]+\.service$")
_SAFE_UNIT_OR_SCOPE_RE = re.compile(r"^[A-Za-z0-9@._:-]{1,128}$")
_SHOW_PROPERTIES = "Id,ActiveState,SubState,MemoryCurrent,ActiveEnterTimestamp,NRestarts"
_LIST_STATES = "active,activating,reloading,deactivating,failed"

# Short process comm allowlist (Linux /proc/<pid>/comm is truncated to 15 chars).
# PRIVACY: never read /proc/<pid>/cmdline, /proc/<pid>/environ, or ExecStart.
MODEL_SERVER_COMMS = frozenset({
    "llama-server",
    "llama-cli",
    "ollama",
    "vllm",
    "text-generation",
    "mlx_lm.server",
})

MANAGED_MODEL_PROXY_UNITS = (
    "gille",
    "gille-inference",
    "llama-swap",
    "model-proxy",
)

_DRM_CARD_RE = re.compile(r"card\d+")
_MEMINFO_KEYS = {
    "MemAvailable": "mem_available_bytes",
    "CmaFree": "cma_free_bytes",
}


def _list_thermal_zones(root: str = DEFAULT_THERMAL_SYSFS_ROOT) -> list[dict]:
    """
    Enumerate thermal zones under `root` by globbing `thermal_zone*` entries.

    Returns a list of {"type": str|None, "temp_c": float|None} dicts, one per
    zone found. A missing root (no thermal sysfs tree at all -- e.g. a
    container or non-Linux host), an unreadable zone file (EACCES/EIO), or a
    malformed `temp` value never raises: the affected zone's field simply
    stays None so one bad zone doesn't prevent discovering the others. Zone
    index is deliberately NOT part of the returned dict -- selection must
    never depend on it.
    """
    try:
        entries = sorted(os.listdir(root))
    except OSError:
        return []

    zones = []
    for entry in entries:
        if not _ZONE_DIR_RE.fullmatch(entry):
            continue
        zone_dir = os.path.join(root, entry)

        zone_type = None
        try:
            with open(os.path.join(zone_dir, "type")) as fh:
                zone_type = fh.read().strip() or None
        except OSError:
            pass

        temp_c = None
        try:
            with open(os.path.join(zone_dir, "temp")) as fh:
                raw = fh.read().strip()
            temp_c = round(int(raw) / 1000.0, 1)
        except (OSError, ValueError):
            pass

        zones.append({"type": zone_type, "temp_c": temp_c})

    return zones


def _select_cpu_temp(zones: list[dict], priority_types=CPU_TEMP_ZONE_TYPES) -> float | None:
    """
    Select the CPU/SoC temperature from enumerated `zones` by declared type.

    For each priority type, in order: if some zone declares that type, its
    reading is used -- either the parsed value, or None if that specific
    zone's `type`/`temp` file was unreadable or malformed. Selection does
    NOT fall through to a different sensor in that case: a different zone
    reading is not a substitute for the chosen sensor, and silently
    swapping it in would mislabel it as CPU temperature. Only when no zone
    at all declares a given type does the next priority type get tried.

    Returns None ("unknown") when nothing resolves -- never 0, so a missing
    or broken reading can never be rendered as a healthy temperature.
    """
    for want_type in priority_types:
        zone = next((z for z in zones if z["type"] == want_type), None)
        if zone is None:
            continue
        return zone["temp_c"]
    return None


def _read_cpu_temp(root: str = DEFAULT_THERMAL_SYSFS_ROOT) -> float | None:
    """
    Read CPU temperature from sysfs thermal zones, keyed on each zone's
    declared type (see module docstring). Returns degrees Celsius, or None
    if the sysfs tree is missing, no zone matches a configured type, or the
    matched zone is unreadable/malformed.
    """
    return _select_cpu_temp(_list_thermal_zones(root))


DEFAULT_HWMON_SYSFS_ROOT = "/sys/class/hwmon"
GENERIC_ZONE_TYPE = "acpitz"

# hwmon chip names that report the CPU package temperature, in preference order.
# AMD CPUs/APUs commonly expose temperature only here (k10temp), not as a
# thermal zone, so this is used when no vendor thermal zone exists (before the
# generic acpitz zone, see _resolve_cpu_temp).
_HWMON_CPU_CHIPS = ["k10temp", "coretemp", "zenpower"]


def _read_hwmon_cpu_temp(root: str = DEFAULT_HWMON_SYSFS_ROOT) -> float | None:
    """Return CPU temp in °C from hwmon (temp1_input of a known CPU chip) or None."""
    try:
        entries = sorted(os.listdir(root))
    except OSError:
        return None
    found = {}
    for entry in entries:
        try:
            with open(os.path.join(root, entry, "name")) as fh:
                name = fh.read().strip()
            if name not in _HWMON_CPU_CHIPS or name in found:
                continue
            with open(os.path.join(root, entry, "temp1_input")) as fh:
                found[name] = round(int(fh.read().strip()) / 1000.0, 1)
        except (OSError, ValueError):
            continue
    for chip in _HWMON_CPU_CHIPS:
        if chip in found:
            return found[chip]
    return None


def _detect_pi_platform() -> str | None:
    """
    Detect Raspberry Pi variant from the device-tree model string.
    Returns "pi5", "pi-zero", or None if not a Pi.
    """
    for path in _DT_MODEL_PATHS:
        try:
            with open(path, "rb") as fh:
                # Model string may be null-terminated
                model = fh.read().rstrip(b"\x00").decode("utf-8", errors="replace").lower()
            if "raspberry pi" in model:
                if "zero" in model:
                    return "pi-zero"
                if "5" in model:
                    return "pi5"
                # Generic Pi — return a reasonable label
                return "pi"
        except OSError:
            continue
    return None


def _resolve_cpu_temp(thermal_root: str = DEFAULT_THERMAL_SYSFS_ROOT,
                      hwmon_root: str = DEFAULT_HWMON_SYSFS_ROOT) -> float | None:
    """CPU temp: vendor thermal zone, else hwmon CPU chip, else generic acpitz.

    A real hwmon CPU sensor (AMD k10temp, e.g. the M5) must beat the generic
    ACPI zone. A matched-but-unreadable vendor zone stays unknown rather than
    swapping to a different sensor.
    """
    zones = _list_thermal_zones(thermal_root)
    vendor_types = [t for t in CPU_TEMP_ZONE_TYPES if t != GENERIC_ZONE_TYPE]
    temp = _select_cpu_temp(zones, vendor_types)
    if temp is None and not any(z["type"] in vendor_types for z in zones):
        temp = _read_hwmon_cpu_temp(hwmon_root)
        if temp is None:
            temp = _select_cpu_temp(zones, [GENERIC_ZONE_TYPE])
    return temp


def _read_gpu_gtt_memory(drm_root: str = DEFAULT_DRM_SYSFS_ROOT) -> dict | None:
    """Read AMD/DRM GTT memory usage from the first valid card*/device/ entry.

    Returns {"gpu_mem_used_bytes": int, "gpu_mem_total_bytes": int} or None if
    no card exposes both readable non-negative integer files (with total > 0).
    """
    try:
        entries = sorted(os.listdir(drm_root))
    except OSError:
        return None

    for entry in entries:
        if not _DRM_CARD_RE.fullmatch(entry):
            continue
        device_dir = os.path.join(drm_root, entry, "device")
        try:
            with open(os.path.join(device_dir, "mem_info_gtt_used")) as fh:
                used = int(fh.read().strip())
            with open(os.path.join(device_dir, "mem_info_gtt_total")) as fh:
                total = int(fh.read().strip())
        except (OSError, ValueError):
            continue
        if used < 0 or total <= 0:
            continue
        return {
            "gpu_mem_used_bytes": used,
            "gpu_mem_total_bytes": total,
        }
    return None


def _read_proc_meminfo(path: str = DEFAULT_PROC_MEMINFO_PATH) -> dict:
    """Read MemAvailable and CmaFree from /proc/meminfo, converting kB to bytes."""
    result: dict = {}
    try:
        with open(path) as fh:
            for line in fh:
                parts = line.split()
                if len(parts) < 2:
                    continue
                key = parts[0].rstrip(":")
                out_key = _MEMINFO_KEYS.get(key)
                if not out_key:
                    continue
                try:
                    value_kb = int(parts[1])
                except ValueError:
                    continue
                if value_kb < 0:
                    continue
                result[out_key] = value_kb * 1024
    except OSError:
        return {}
    return result


def _read_oom_kill_count(path: str = DEFAULT_PROC_VMSTAT_PATH) -> int | None:
    """Read the kernel oom_kill counter from /proc/vmstat, or None if absent."""
    try:
        with open(path) as fh:
            for line in fh:
                parts = line.split()
                if len(parts) >= 2 and parts[0] == "oom_kill":
                    try:
                        count = int(parts[1])
                    except ValueError:
                        return None
                    return count if count >= 0 else None
    except OSError:
        return None
    return None


def _collect_memory_extras(
    drm_root: str = DEFAULT_DRM_SYSFS_ROOT,
    meminfo_path: str = DEFAULT_PROC_MEMINFO_PATH,
    vmstat_path: str = DEFAULT_PROC_VMSTAT_PATH,
) -> dict:
    """Collect optional GPU GTT, meminfo, and OOM-kill metrics for payload.extra."""
    extras: dict = {}

    gtt = _read_gpu_gtt_memory(drm_root)
    if gtt is not None:
        extras.update(gtt)

    meminfo = _read_proc_meminfo(meminfo_path)
    if meminfo:
        extras.update(meminfo)

    oom_kills = _read_oom_kill_count(vmstat_path)
    if oom_kills is not None:
        extras["oom_kill_count"] = oom_kills

    return extras


def _run_systemctl(args: list[str]) -> str | None:
    """Run systemctl with UTC/C locale so timestamps are deterministic."""
    env = {**os.environ, "TZ": "UTC", "LC_ALL": "C"}
    try:
        proc = subprocess.run(
            args,
            capture_output=True,
            text=True,
            timeout=_SYSTEMCTL_TIMEOUT_S,
            env=env,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    if proc.returncode != 0:
        return None
    return proc.stdout


def _parse_systemd_timestamp(raw: str | None) -> str | None:
    """Parse a systemd ActiveEnterTimestamp string into ISO-8601 UTC or None."""
    if not raw:
        return None
    value = raw.strip()
    if not value or value.lower() in ("n/a", "0", "[not set]"):
        return None
    # ISO-8601 input (already formatted or from tests).
    iso_candidate = value[:-1] + "+00:00" if value.endswith("Z") else value
    try:
        dt = datetime.fromisoformat(iso_candidate)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")
    except ValueError:
        pass
    # Typical systemd format with TZ=UTC: "Tue 2026-12-29 12:34:56 UTC"
    for fmt in (
        "%a %Y-%m-%d %H:%M:%S %Z",
        "%Y-%m-%d %H:%M:%S %Z",
        "%a %Y-%m-%d %H:%M:%S %z",
        "%Y-%m-%d %H:%M:%S %z",
    ):
        try:
            dt = datetime.strptime(value, fmt)
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=timezone.utc)
            return dt.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")
        except ValueError:
            continue
    return None


def _parse_systemd_memory(raw: str | None) -> int | None:
    """Parse systemctl MemoryCurrent bytes, treating unset/UINT64_MAX as None."""
    if not raw:
        return None
    value = raw.strip()
    if not value or value == "[not set]":
        return None
    try:
        parsed = int(value)
    except ValueError:
        return None
    if parsed < 0 or parsed >= _UINT64_MAX:
        return None
    return parsed


def _parse_unit_names(list_output: str) -> list[str]:
    """Extract validated *.service unit names from `systemctl list-units --plain`."""
    units: list[str] = []
    seen: set[str] = set()
    for line in list_output.splitlines():
        stripped = line.strip()
        if not stripped:
            continue
        unit = stripped.split()[0]
        if unit.startswith("-") or not _SYSTEMD_UNIT_RE.fullmatch(unit):
            continue
        if unit in seen:
            continue
        seen.add(unit)
        units.append(unit)
        if len(units) >= MAX_LISTED_UNITS:
            break
    return units


def _parse_systemctl_show(show_output: str, scope: str) -> list[dict]:
    """Parse blank-line-delimited `systemctl show` stanzas into strict dicts."""
    services: list[dict] = []
    stanza: dict[str, str] = {}

    def _flush() -> None:
        if not stanza:
            return
        unit = stanza.get("Id", "").strip()
        if not unit or not _SAFE_UNIT_OR_SCOPE_RE.fullmatch(unit):
            stanza.clear()
            return
        state = (stanza.get("ActiveState") or "unknown").strip().lower()[:32]
        sub_state = (stanza.get("SubState") or "").strip().lower()[:32] or None
        mem_bytes = _parse_systemd_memory(stanza.get("MemoryCurrent"))
        started_at = _parse_systemd_timestamp(stanza.get("ActiveEnterTimestamp"))
        try:
            restarts = max(0, int((stanza.get("NRestarts") or "0").strip()))
        except ValueError:
            restarts = 0
        services.append({
            "unit": unit,
            "scope": scope,
            "state": state,
            "sub_state": sub_state,
            "memory_bytes": mem_bytes,
            "started_at": started_at,
            "restarts": restarts,
        })
        stanza.clear()

    for line in show_output.splitlines():
        if not line.strip():
            _flush()
            continue
        if "=" not in line:
            continue
        key, val = line.split("=", 1)
        stanza[key.strip()] = val.strip()
    _flush()
    return services


def _service_sort_key(svc: dict) -> tuple:
    is_problem = (
        svc.get("state") == "failed"
        or svc.get("sub_state") in ("failed", "auto-restart")
        or (svc.get("restarts") or 0) >= RESTART_LOOP_THRESHOLD
    )
    mem = svc.get("memory_bytes")
    return (0 if is_problem else 1, -(mem if isinstance(mem, int) else -1), svc.get("unit", ""))


def _collect_systemd_services(
    runner=None,
    scopes: tuple[str, ...] = ("system", "user"),
    max_services: int = MAX_SERVICES,
) -> list[dict] | None:
    """Collect active/failed systemd services for system and user scopes.

    PRIVACY: only queries Id, ActiveState, SubState, MemoryCurrent,
    ActiveEnterTimestamp, and NRestarts — never ExecStart, cmdline, or env.

    Returns None if systemctl is unavailable or every scope query failed so
    callers can omit the field honestly rather than pretending 0 services run.
    """
    if runner is None:
        if shutil.which("systemctl") is None:
            return None
        runner = _run_systemctl

    collected: list[dict] = []
    any_ok = False
    for scope in scopes:
        if scope not in ("system", "user"):
            continue
        flag = f"--{scope}"
        list_out = runner([
            "systemctl", flag, "list-units",
            "--type=service", "--all", "--no-legend", "--no-pager", "--plain",
            f"--state={_LIST_STATES}",
        ])
        if list_out is None:
            continue
        any_ok = True
        units = _parse_unit_names(list_out)
        if not units:
            continue
        show_out = runner([
            "systemctl", flag, "show",
            f"--property={_SHOW_PROPERTIES}",
            *units,
        ])
        if show_out is None:
            continue
        collected.extend(_parse_systemctl_show(show_out, scope))

    if not any_ok:
        return None
    collected.sort(key=_service_sort_key)
    return collected[:max_services]


def _extract_cgroup_unit(cgroup_text: str) -> tuple[str | None, bool]:
    """Return (innermost_unit_or_scope, is_managed_model_proxy) from cgroup text."""
    innermost: str | None = None
    managed = False
    for line in cgroup_text.splitlines():
        parts = line.strip().split(":", 2)
        if len(parts) != 3:
            continue
        cg_path = parts[2]
        segments = [seg for seg in cg_path.split("/") if seg]
        for seg in segments:
            if seg.endswith(".service") or seg.endswith(".scope"):
                if _SAFE_UNIT_OR_SCOPE_RE.fullmatch(seg):
                    innermost = seg
                if seg.endswith(".service"):
                    stem = seg[:-8]
                    for prefix in MANAGED_MODEL_PROXY_UNITS:
                        if stem == prefix or stem.startswith(f"{prefix}@") or stem.startswith(f"{prefix}-"):
                            managed = True
    return innermost, managed


def _read_proc_vm_rss_bytes(status_path: str) -> int | None:
    """Read VmRSS from /proc/<pid>/status and convert kB to bytes."""
    try:
        with open(status_path) as fh:
            for line in fh:
                if line.startswith("VmRSS:"):
                    parts = line.split()
                    if len(parts) >= 2:
                        kb = int(parts[1])
                        return kb * 1024 if kb >= 0 else None
    except (OSError, ValueError):
        return None
    return None


def _detect_unproxied_model_servers(
    proc_root: str = DEFAULT_PROC_ROOT,
    comms: frozenset[str] = MODEL_SERVER_COMMS,
    max_entries: int = MAX_UNPROXIED_MODEL_SERVERS,
) -> list[dict] | None:
    """Detect standalone model-server processes outside managed proxy cgroups.

    PRIVACY: reads ONLY /proc/<pid>/comm, VmRSS from /proc/<pid>/status, and
    /proc/<pid>/cgroup. Never reads cmdline, args, or environ.

    Returns None when proc_root does not exist (e.g. non-Linux host).
    """
    try:
        entries = os.listdir(proc_root)
    except OSError:
        return None

    found: list[dict] = []
    for entry in entries:
        if not entry.isdigit():
            continue
        pid_dir = os.path.join(proc_root, entry)
        try:
            with open(os.path.join(pid_dir, "comm")) as fh:
                comm = fh.read().strip()
        except OSError:
            continue
        if not comm or comm not in comms:
            continue

        unit = None
        is_managed = False
        try:
            with open(os.path.join(pid_dir, "cgroup")) as fh:
                unit, is_managed = _extract_cgroup_unit(fh.read())
        except OSError:
            pass
        if is_managed:
            continue

        mem_bytes = _read_proc_vm_rss_bytes(os.path.join(pid_dir, "status"))
        found.append({
            "comm": comm[:64],
            "memory_bytes": mem_bytes,
            "unit": unit,
        })

    found.sort(key=lambda item: (-(item["memory_bytes"] if isinstance(item["memory_bytes"], int) else -1), item["comm"], item["unit"] or ""))
    return found[:max_entries]


def collect() -> dict:
    """Collect Linux system metrics."""
    payload = base_metrics()
    payload["os"] = "linux"

    # Platform label (Pi variant or plain linux)
    pi_label = _detect_pi_platform()
    payload["platform"] = pi_label if pi_label else "linux"

    # CPU temperature (best-effort)
    temp = _resolve_cpu_temp()
    if temp is not None:
        payload["temp_cpu_c"] = temp

    # GPU GTT, MemAvailable/CmaFree, and OOM-kill counters (best-effort)
    extras = _collect_memory_extras()
    if extras:
        payload.setdefault("extra", {}).update(extras)

    # Active/failed systemd services metadata only (best-effort, no cmdline/env)
    services = _collect_systemd_services()
    if services is not None:
        payload["services"] = services

    # Unproxied model-server processes (comm + rss + cgroup unit only)
    unproxied = _detect_unproxied_model_servers()
    if unproxied is not None:
        payload["unproxied_model_servers"] = unproxied

    return payload
