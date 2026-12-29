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

    return payload
