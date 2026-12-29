"""
Tests for collectors.linux thermal-zone discovery (issue #5).

Zone index (thermal_zone0, thermal_zone1, ...) is boot-order assignment, not a
stable identifier -- it can change across reboots, kernel updates, or hardware
revisions. Selection must key on each zone's declared `type` file instead.
These tests build fixture sysfs trees under tmp_path for representative
layouts (Pi single-zone, x86 multi-zone, reordered zones, a missing tree, and
an unreadable/malformed zone) rather than mocking the filesystem, since
_list_thermal_zones/_read_cpu_temp take an injectable root.

Run from the agent/ directory:  python3 -m pytest test_linux_collector.py
"""

import os

import pytest

from collectors.linux import _list_thermal_zones, _read_cpu_temp, _select_cpu_temp
from collectors.thermal_zone_types import CPU_TEMP_ZONE_TYPES


def _write_zone(root, index, zone_type=None, temp=None, unreadable=False):
    zone_dir = root / f"thermal_zone{index}"
    zone_dir.mkdir(parents=True, exist_ok=True)
    if zone_type is not None:
        (zone_dir / "type").write_text(f"{zone_type}\n")
    if temp is not None:
        temp_path = zone_dir / "temp"
        temp_path.write_text(f"{temp}\n")
        if unreadable:
            os.chmod(temp_path, 0o000)


class TestRepresentativeLayouts:
    def test_pi_style_single_cpu_thermal_zone(self, tmp_path):
        _write_zone(tmp_path, 0, "cpu-thermal", 45678)
        assert _read_cpu_temp(str(tmp_path)) == 45.7

    def test_x86_style_multi_zone_picks_configured_package_sensor(self, tmp_path):
        _write_zone(tmp_path, 0, "acpitz", 27000)
        _write_zone(tmp_path, 1, "x86_pkg_temp", 52300)
        _write_zone(tmp_path, 2, "iwlwifi_1", 40000)
        assert _read_cpu_temp(str(tmp_path)) == 52.3

    def test_reordered_zones_same_types_different_indices_select_same_reading(self, tmp_path):
        root_a = tmp_path / "boot_a"
        root_b = tmp_path / "boot_b"
        _write_zone(root_a, 0, "cpu-thermal", 50000)
        _write_zone(root_a, 1, "gpu-thermal", 41000)
        # Same two zones, boot-reassigned to opposite indices (e.g. after a reboot).
        _write_zone(root_b, 0, "gpu-thermal", 41000)
        _write_zone(root_b, 1, "cpu-thermal", 50000)

        assert _read_cpu_temp(str(root_a)) == 50.0
        assert _read_cpu_temp(str(root_a)) == _read_cpu_temp(str(root_b))

    def test_missing_sysfs_tree_returns_none_not_a_crash_or_zero(self, tmp_path):
        missing_root = str(tmp_path / "does-not-exist")
        assert _read_cpu_temp(missing_root) is None

    def test_unreadable_zone_returns_none_not_a_healthy_zero(self, tmp_path):
        _write_zone(tmp_path, 0, "cpu-thermal", 45000, unreadable=True)
        try:
            assert _read_cpu_temp(str(tmp_path)) is None
        finally:
            os.chmod(tmp_path / "thermal_zone0" / "temp", 0o600)

    def test_malformed_temp_value_returns_none_not_a_crash(self, tmp_path):
        zone_dir = tmp_path / "thermal_zone0"
        zone_dir.mkdir()
        (zone_dir / "type").write_text("cpu-thermal\n")
        (zone_dir / "temp").write_text("not-a-number\n")
        assert _read_cpu_temp(str(tmp_path)) is None

    def test_no_zone_matches_any_configured_type_returns_none(self, tmp_path):
        _write_zone(tmp_path, 0, "some-unrelated-sensor", 12345)
        assert _read_cpu_temp(str(tmp_path)) is None

    def test_empty_thermal_directory_returns_none(self, tmp_path):
        # Tree exists but has zero thermal_zone* entries.
        assert _read_cpu_temp(str(tmp_path)) is None


class TestSelectCpuTemp:
    def test_unreadable_matched_zone_does_not_fall_through_to_a_different_sensor(self):
        zones = [
            {"type": "cpu-thermal", "temp_c": None},  # matched type, but unreadable/malformed
            {"type": "x86_pkg_temp", "temp_c": 52.3},
        ]
        # cpu-thermal outranks x86_pkg_temp in the default priority list, and
        # is present (just broken) -- must not silently substitute the other zone.
        assert _select_cpu_temp(zones) is None

    def test_configurable_priority_list_can_prefer_a_type_not_in_the_default(self):
        zones = [{"type": "my-custom-soc-sensor", "temp_c": 55.0}]
        assert _select_cpu_temp(zones) is None  # not in the default list
        assert _select_cpu_temp(zones, ["my-custom-soc-sensor", *CPU_TEMP_ZONE_TYPES]) == 55.0


class TestListThermalZones:
    def test_returns_empty_list_for_missing_root(self, tmp_path):
        assert _list_thermal_zones(str(tmp_path / "nope")) == []

    def test_ignores_non_zone_entries(self, tmp_path):
        _write_zone(tmp_path, 0, "cpu-thermal", 40000)
        (tmp_path / "cooling_device0").mkdir()
        zones = _list_thermal_zones(str(tmp_path))
        assert len(zones) == 1
        assert zones[0]["type"] == "cpu-thermal"


class TestHwmonFallback:
    def _chip(self, root, idx, name, milli):
        d = root / f"hwmon{idx}"
        d.mkdir()
        (d / "name").write_text(name + "\n")
        (d / "temp1_input").write_text(f"{milli}\n")

    def test_k10temp_reading(self, tmp_path):
        from collectors.linux import _read_hwmon_cpu_temp
        self._chip(tmp_path, 0, "nvme", 30000)
        self._chip(tmp_path, 1, "k10temp", 61300)
        assert _read_hwmon_cpu_temp(str(tmp_path)) == 61.3

    def test_missing_root_or_unknown_chips_return_none(self, tmp_path):
        from collectors.linux import _read_hwmon_cpu_temp
        assert _read_hwmon_cpu_temp(str(tmp_path / "nope")) is None
        self._chip(tmp_path, 0, "nvme", 30000)
        assert _read_hwmon_cpu_temp(str(tmp_path)) is None


class TestAcpitzIsLastResort:
    def _hw(self, root, name, milli):
        root.mkdir(exist_ok=True)
        d = root / "hwmon3"; d.mkdir()
        (d / "name").write_text(name + "\n"); (d / "temp1_input").write_text(f"{milli}\n")

    def test_k10temp_beats_acpitz(self, tmp_path):
        from collectors.linux import _resolve_cpu_temp
        th = tmp_path / "th"; th.mkdir(); _write_zone(th, 0, "acpitz", 56000)
        self._hw(tmp_path / "hw", "k10temp", 50000)
        assert _resolve_cpu_temp(str(th), str(tmp_path / "hw")) == 50.0

    def test_acpitz_used_when_no_hwmon(self, tmp_path):
        from collectors.linux import _resolve_cpu_temp
        th = tmp_path / "th"; th.mkdir(); _write_zone(th, 0, "acpitz", 56000)
        assert _resolve_cpu_temp(str(th), str(tmp_path / "none")) == 56.0

    def test_vendor_zone_beats_hwmon(self, tmp_path):
        from collectors.linux import _resolve_cpu_temp
        th = tmp_path / "th"; th.mkdir(); _write_zone(th, 0, "cpu-thermal", 45000)
        self._hw(tmp_path / "hw", "k10temp", 50000)
        assert _resolve_cpu_temp(str(th), str(tmp_path / "hw")) == 45.0

    def test_malformed_vendor_zone_stays_unknown_despite_hwmon_and_acpitz(self, tmp_path):
        from collectors.linux import _resolve_cpu_temp
        th = tmp_path / "th"; th.mkdir()
        _write_zone(th, 0, "cpu-thermal", 45000)
        (th / "thermal_zone0" / "temp").write_text("garbage\n")
        _write_zone(th, 1, "acpitz", 56000)
        self._hw(tmp_path / "hw", "k10temp", 50000)
        assert _resolve_cpu_temp(str(th), str(tmp_path / "hw")) is None

    def test_pure_amd_no_zones_uses_hwmon(self, tmp_path):
        from collectors.linux import _resolve_cpu_temp
        self._hw(tmp_path / "hw", "k10temp", 50000)
        assert _resolve_cpu_temp(str(tmp_path / "none"), str(tmp_path / "hw")) == 50.0


class TestGpuGttMemory:
    def _write_card(self, root, name, used=None, total=None, unreadable_used=False):
        device = root / name / "device"
        device.mkdir(parents=True, exist_ok=True)
        if used is not None:
            p = device / "mem_info_gtt_used"
            p.write_text(f"{used}\n")
            if unreadable_used:
                os.chmod(p, 0o000)
        if total is not None:
            (device / "mem_info_gtt_total").write_text(f"{total}\n")

    def test_reads_first_valid_card_gtt_memory(self, tmp_path):
        from collectors.linux import _read_gpu_gtt_memory
        self._write_card(tmp_path, "card0", used=33120329728, total=107374182400)
        assert _read_gpu_gtt_memory(str(tmp_path)) == {
            "gpu_mem_used_bytes": 33120329728,
            "gpu_mem_total_bytes": 107374182400,
        }

    def test_ignores_non_card_entries_and_connector_dirs(self, tmp_path):
        from collectors.linux import _read_gpu_gtt_memory
        self._write_card(tmp_path, "card0-DP-1", used=1, total=2)
        self._write_card(tmp_path, "renderD128", used=3, total=4)
        self._write_card(tmp_path, "card1", used=1024, total=4096)
        assert _read_gpu_gtt_memory(str(tmp_path)) == {
            "gpu_mem_used_bytes": 1024,
            "gpu_mem_total_bytes": 4096,
        }

    def test_skips_incomplete_malformed_or_zero_total_cards(self, tmp_path):
        from collectors.linux import _read_gpu_gtt_memory
        self._write_card(tmp_path, "card0", used=512)  # missing total
        self._write_card(tmp_path, "card1", used="oops", total=4096)
        self._write_card(tmp_path, "card2", used=0, total=0)
        self._write_card(tmp_path, "card3", used=2048, total=8192)
        assert _read_gpu_gtt_memory(str(tmp_path)) == {
            "gpu_mem_used_bytes": 2048,
            "gpu_mem_total_bytes": 8192,
        }

    def test_skips_unreadable_file_and_returns_none_when_no_valid_card(self, tmp_path):
        from collectors.linux import _read_gpu_gtt_memory
        self._write_card(tmp_path, "card0", used=1024, total=2048, unreadable_used=True)
        try:
            assert _read_gpu_gtt_memory(str(tmp_path)) is None
        finally:
            os.chmod(tmp_path / "card0" / "device" / "mem_info_gtt_used", 0o600)

    def test_missing_drm_root_returns_none(self, tmp_path):
        from collectors.linux import _read_gpu_gtt_memory
        assert _read_gpu_gtt_memory(str(tmp_path / "no-drm")) is None


class TestProcMeminfo:
    def test_parses_mem_available_and_cma_free_to_bytes(self, tmp_path):
        from collectors.linux import _read_proc_meminfo
        meminfo = tmp_path / "meminfo"
        meminfo.write_text(
            "MemTotal:       131072000 kB\n"
            "MemAvailable:    90000000 kB\n"
            "CmaFree:           512000 kB\n"
        )
        assert _read_proc_meminfo(str(meminfo)) == {
            "mem_available_bytes": 90000000 * 1024,
            "cma_free_bytes": 512000 * 1024,
        }

    def test_omits_absent_or_invalid_fields(self, tmp_path):
        from collectors.linux import _read_proc_meminfo
        meminfo = tmp_path / "meminfo"
        meminfo.write_text(
            "MemAvailable:    65536 kB\n"
            "CmaFree:          bad kB\n"
        )
        assert _read_proc_meminfo(str(meminfo)) == {
            "mem_available_bytes": 65536 * 1024,
        }

    def test_ignores_negative_values_and_missing_file(self, tmp_path):
        from collectors.linux import _read_proc_meminfo
        assert _read_proc_meminfo(str(tmp_path / "missing")) == {}
        meminfo = tmp_path / "meminfo"
        meminfo.write_text("MemAvailable: -1 kB\nCmaFree: -5 kB\n")
        assert _read_proc_meminfo(str(meminfo)) == {}


class TestOomKillCount:
    def test_reads_zero_and_positive_oom_kill_counts(self, tmp_path):
        from collectors.linux import _read_oom_kill_count
        vmstat = tmp_path / "vmstat"
        vmstat.write_text("nr_free_pages 123\noom_kill 0\n")
        assert _read_oom_kill_count(str(vmstat)) == 0
        vmstat.write_text("oom_kill_total 99\noom_kill 3\n")
        assert _read_oom_kill_count(str(vmstat)) == 3

    def test_missing_malformed_or_negative_returns_none(self, tmp_path):
        from collectors.linux import _read_oom_kill_count
        assert _read_oom_kill_count(str(tmp_path / "missing")) is None
        vmstat = tmp_path / "vmstat"
        vmstat.write_text("oom_kill notanint\n")
        assert _read_oom_kill_count(str(vmstat)) is None
        vmstat.write_text("oom_kill -2\n")
        assert _read_oom_kill_count(str(vmstat)) is None
        vmstat.write_text("nr_free_pages 10\n")
        assert _read_oom_kill_count(str(vmstat)) is None


class TestCollectMemoryExtras:
    def test_combines_present_fields_and_omits_absent(self, tmp_path):
        from collectors.linux import _collect_memory_extras
        drm = tmp_path / "drm"
        dev = drm / "card0" / "device"
        dev.mkdir(parents=True)
        (dev / "mem_info_gtt_used").write_text("33120329728\n")
        (dev / "mem_info_gtt_total").write_text("107374182400\n")

        meminfo = tmp_path / "meminfo"
        meminfo.write_text("MemAvailable: 1024 kB\nCmaFree: 256 kB\n")

        vmstat = tmp_path / "vmstat"
        vmstat.write_text("oom_kill 2\n")

        assert _collect_memory_extras(str(drm), str(meminfo), str(vmstat)) == {
            "gpu_mem_used_bytes": 33120329728,
            "gpu_mem_total_bytes": 107374182400,
            "mem_available_bytes": 1024 * 1024,
            "cma_free_bytes": 256 * 1024,
            "oom_kill_count": 2,
        }
        assert _collect_memory_extras(
            str(tmp_path / "no-drm"),
            str(tmp_path / "no-meminfo"),
            str(tmp_path / "no-vmstat"),
        ) == {}


if __name__ == "__main__":
    raise SystemExit(pytest.main([__file__, "-v"]))

