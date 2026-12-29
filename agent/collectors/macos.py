"""
collectors/macos.py

macOS system metrics collector.

Extends base_metrics() from common.py with:
  temp_cpu_c          float   CPU temperature in °C via macmon (omitted if unavailable)
  extra.thermal_state int     machdep.xcpm.cpu_thermal_level (omitted if unavailable)
  platform            str     "mac"
  os                  str     "darwin"

Optional dependency: macmon  (`brew install macmon`)
  If macmon is not installed or fails, temp_cpu_c is simply omitted.
"""

import json
import subprocess

from collectors.common import base_metrics


def _extract_cpu_temp(data: dict) -> float | None:
    """Extract CPU temperature in °C from a parsed macmon JSON sample."""
    def _as_temp(val) -> float | None:
        if isinstance(val, (int, float)) and not isinstance(val, bool):
            return round(float(val), 1)
        return None

    # Layout 0 (macmon pipe, v0.13+): {"temp": {"cpu_temp_avg": 52.38, ...}}
    temp_block = data.get("temp")
    if isinstance(temp_block, dict):
        for key in ("cpu_temp_avg", "cpu_temp", "cpu"):
            parsed = _as_temp(temp_block.get(key))
            if parsed is not None:
                return parsed

    # Layout 1: {"cpu": {"temperature": 42.5, ...}}
    cpu_block = data.get("cpu")
    if isinstance(cpu_block, dict):
        parsed = _as_temp(cpu_block.get("temperature"))
        if parsed is not None:
            return parsed

    # Layout 2: {"cpu_temperature": 42.5, ...}
    parsed = _as_temp(data.get("cpu_temperature"))
    if parsed is not None:
        return parsed

    # Layout 3: flat key scan for any *temperature* / *temp* key containing "cpu"
    for key, val in data.items():
        if "cpu" in key.lower() and "temp" in key.lower():
            parsed = _as_temp(val)
            if parsed is not None:
                return parsed

    return None


def _cpu_temp_via_macmon() -> float | None:
    """
    Run `macmon pipe -s 1 -i 250` (with fallback to legacy `--json --count 1`)
    and extract the CPU temperature.
    Returns degrees Celsius or None if macmon is unavailable or fails.
    """
    commands = (
        ["macmon", "pipe", "-s", "1", "-i", "250"],
        ["macmon", "--json", "--count", "1"],
    )
    for cmd in commands:
        try:
            result = subprocess.run(
                cmd,
                capture_output=True,
                text=True,
                timeout=5,
            )
        except FileNotFoundError:
            return None
        except subprocess.TimeoutExpired:
            continue

        if result.returncode != 0:
            continue

        # macmon may output multiple JSON lines (one per sample); take the last non-empty
        lines = [ln.strip() for ln in result.stdout.splitlines() if ln.strip()]
        if not lines:
            continue

        try:
            data = json.loads(lines[-1])
        except json.JSONDecodeError:
            continue

        if isinstance(data, dict):
            temp = _extract_cpu_temp(data)
            if temp is not None:
                return temp

    return None


def _thermal_state_sysctl() -> int | None:
    """
    Read machdep.xcpm.cpu_thermal_level via sysctl.
    Returns the integer level or None if unavailable (older Macs, non-XCPM).
    """
    try:
        result = subprocess.run(
            ["sysctl", "-n", "machdep.xcpm.cpu_thermal_level"],
            capture_output=True,
            text=True,
            timeout=3,
        )
        if result.returncode == 0:
            return int(result.stdout.strip())
    except (FileNotFoundError, subprocess.TimeoutExpired, ValueError):
        pass
    return None


def collect() -> dict:
    """Collect macOS system metrics."""
    payload = base_metrics()
    payload["os"] = "darwin"
    payload["platform"] = "mac"

    # CPU temperature (optional — requires macmon)
    temp = _cpu_temp_via_macmon()
    if temp is not None:
        payload["temp_cpu_c"] = temp

    # Thermal throttle level (optional — best-effort, omit if unavailable)
    thermal_state = _thermal_state_sysctl()
    if thermal_state is not None:
        payload.setdefault("extra", {})["thermal_state"] = thermal_state

    return payload
