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


class TestSystemdServices:
    def test_parses_system_and_user_scopes_and_never_requests_cmdline_or_env(self):
        from collectors.linux import _collect_systemd_services

        calls = []

        def fake_runner(cmd):
            calls.append(cmd)
            joined = " ".join(cmd)
            # Privacy: never ask systemd for ExecStart, Environment, or cmdline.
            for forbidden in ("ExecStart", "Environment", "cmdline"):
                assert forbidden not in joined
            if "--system" in cmd and "list-units" in cmd:
                return (
                    "gille-inference.service loaded active running Inference\n"
                    "docker.service loaded active running Docker\n"
                    "-bad-option.service loaded active running Ignored\n"
                    "broken.service loaded failed failed Broken\n"
                )
            if "--system" in cmd and "show" in cmd:
                return (
                    "Id=gille-inference.service\n"
                    "ActiveState=active\n"
                    "SubState=running\n"
                    "MemoryCurrent=2147483648\n"
                    "ActiveEnterTimestamp=Tue 2026-12-29 10:00:00 UTC\n"
                    "NRestarts=0\n"
                    "\n"
                    "Id=docker.service\n"
                    "ActiveState=active\n"
                    "SubState=running\n"
                    "MemoryCurrent=536870912\n"
                    "ActiveEnterTimestamp=Mon 2026-12-28 08:00:00 UTC\n"
                    "NRestarts=1\n"
                    "\n"
                    "Id=broken.service\n"
                    "ActiveState=failed\n"
                    "SubState=failed\n"
                    "MemoryCurrent=[not set]\n"
                    "ActiveEnterTimestamp=n/a\n"
                    "NRestarts=6\n"
                )
            if "--user" in cmd and "list-units" in cmd:
                return "flappy.service loaded active auto-restart Flappy\n"
            if "--user" in cmd and "show" in cmd:
                return (
                    "Id=flappy.service\n"
                    "ActiveState=active\n"
                    "SubState=auto-restart\n"
                    "MemoryCurrent=18446744073709551615\n"
                    "ActiveEnterTimestamp=2026-12-29T11:30:00Z\n"
                    "NRestarts=5\n"
                )
            return None

        services = _collect_systemd_services(runner=fake_runner)
        assert services is not None
        # Problem services (failed / auto-restart / restarts >= 5) sort first, then memory desc.
        assert [s["unit"] for s in services] == [
            "broken.service",
            "flappy.service",
            "gille-inference.service",
            "docker.service",
        ]
        assert services[0] == {
            "unit": "broken.service",
            "scope": "system",
            "state": "failed",
            "sub_state": "failed",
            "memory_bytes": None,
            "started_at": None,
            "restarts": 6,
        }
        assert services[1]["scope"] == "user"
        assert services[1]["memory_bytes"] is None  # UINT64_MAX treated as unset
        assert services[1]["started_at"] == "2026-12-29T11:30:00Z"
        assert services[2]["memory_bytes"] == 2147483648
        assert services[2]["started_at"] == "2026-12-29T10:00:00Z"
        # Option-injection-like unit name was filtered before calling `systemctl show`.
        sys_show = [c for c in calls if "--system" in c and "show" in c][0]
        assert "-bad-option.service" not in sys_show

    def test_omits_unavailable_user_bus_and_returns_system_services(self):
        from collectors.linux import _collect_systemd_services

        def fake_runner(cmd):
            if "--user" in cmd:
                return None
            if "list-units" in cmd:
                return "sshd.service loaded active running OpenSSH\n"
            return (
                "Id=sshd.service\nActiveState=active\nSubState=running\n"
                "MemoryCurrent=10485760\nActiveEnterTimestamp=\nNRestarts=0\n"
            )

        services = _collect_systemd_services(runner=fake_runner)
        assert len(services) == 1
        assert services[0]["unit"] == "sshd.service"
        assert services[0]["scope"] == "system"

    def test_returns_none_when_systemctl_unavailable_for_all_scopes(self):
        from collectors.linux import _collect_systemd_services

        assert _collect_systemd_services(runner=lambda _cmd: None) is None

    def test_caps_at_60_services_keeping_problem_units_and_highest_memory(self):
        from collectors.linux import _collect_systemd_services

        unit_names = [f"svc-{i:02d}.service" for i in range(75)] + ["loop.service"]
        list_out = "\n".join(f"{u} loaded active running desc" for u in unit_names)
        show_blocks = []
        for i in range(75):
            show_blocks.append(
                f"Id=svc-{i:02d}.service\nActiveState=active\nSubState=running\n"
                f"MemoryCurrent={(i + 1) * 1024 * 1024}\nNRestarts=0"
            )
        show_blocks.append(
            "Id=loop.service\nActiveState=failed\nSubState=failed\n"
            "MemoryCurrent=1024\nNRestarts=9"
        )
        show_out = "\n\n".join(show_blocks)

        def fake_runner(cmd):
            if "--user" in cmd:
                return None
            return list_out if "list-units" in cmd else show_out

        services = _collect_systemd_services(runner=fake_runner)
        assert len(services) == 60
        assert services[0]["unit"] == "loop.service"
        assert services[1]["unit"] == "svc-74.service"
        assert services[-1]["unit"] == "svc-16.service"

    def test_empty_systemctl_result_returns_empty_list_not_none(self):
        from collectors.linux import _collect_systemd_services

        assert _collect_systemd_services(runner=lambda _cmd: "") == []


class TestUnproxiedModelServers:
    def _write_proc(self, root, pid, comm, cgroup=None, vm_rss_kb=None, add_cmdline=False):
        pid_dir = root / str(pid)
        pid_dir.mkdir(parents=True)
        (pid_dir / "comm").write_text(f"{comm}\n")
        if cgroup is not None:
            (pid_dir / "cgroup").write_text(cgroup)
        if vm_rss_kb is not None:
            (pid_dir / "status").write_text(f"Name:\t{comm}\nVmRSS:\t   {vm_rss_kb} kB\n")
        if add_cmdline:
            p = pid_dir / "cmdline"
            p.write_text("--api-key=SUPER_SECRET_DO_NOT_READ\x00")
            os.chmod(p, 0o000)

    def test_detects_unproxied_and_excludes_managed_proxies_without_reading_cmdline(self, tmp_path):
        from collectors.linux import _detect_unproxied_model_servers

        # Managed proxies — must be ignored.
        self._write_proc(
            tmp_path, 100, "llama-server",
            "0::/system.slice/gille-inference.service\n", 10000000, add_cmdline=True,
        )
        self._write_proc(
            tmp_path, 101, "llama-server",
            "0::/user.slice/user-1000.slice/user@1000.service/app.slice/llama-swap.service\n", 5000000,
        )
        self._write_proc(
            tmp_path, 102, "vllm",
            "0::/system.slice/model-proxy.service\n", 8000000,
        )
        # Unrelated process — must be ignored.
        self._write_proc(
            tmp_path, 103, "python3",
            "0::/system.slice/other.service\n", 200000,
        )
        # Unproxied standalone model servers — must be flagged (never reading cmdline).
        self._write_proc(
            tmp_path, 200, "ollama",
            "0::/system.slice/ollama.service\n", 4096, add_cmdline=True,
        )
        self._write_proc(
            tmp_path, 201, "llama-server",
            "0::/user.slice/user-1000.slice/session-7.scope\n", 8192, add_cmdline=True,
        )
        self._write_proc(tmp_path, 202, "mlx_lm.server", None, 2048)

        try:
            found = _detect_unproxied_model_servers(str(tmp_path))
        finally:
            for pid in (100, 200, 201):
                os.chmod(tmp_path / str(pid) / "cmdline", 0o600)

        assert found == [
            {"comm": "llama-server", "memory_bytes": 8192 * 1024, "unit": "session-7.scope"},
            {"comm": "ollama", "memory_bytes": 4096 * 1024, "unit": "ollama.service"},
            {"comm": "mlx_lm.server", "memory_bytes": 2048 * 1024, "unit": None},
        ]
        # Verify strictly bounded key set (no cmdline/args/env/pid).
        for entry in found:
            assert set(entry.keys()) == {"comm", "memory_bytes", "unit"}

    def test_caps_at_10_entries_sorted_by_memory_desc(self, tmp_path):
        from collectors.linux import _detect_unproxied_model_servers

        for i in range(14):
            self._write_proc(
                tmp_path, 1000 + i, "llama-server",
                f"0::/user.slice/session-{i}.scope\n", (i + 1) * 1024,
            )

        found = _detect_unproxied_model_servers(str(tmp_path))
        assert len(found) == 10
        assert found[0]["unit"] == "session-13.scope"
        assert found[-1]["unit"] == "session-4.scope"

    def test_missing_proc_returns_none_and_clean_proc_returns_empty_list(self, tmp_path):
        from collectors.linux import _detect_unproxied_model_servers

        assert _detect_unproxied_model_servers(str(tmp_path / "missing")) is None
        empty_proc = tmp_path / "proc"
        empty_proc.mkdir()
        self._write_proc(empty_proc, 1, "systemd", "0::/init.scope\n", 100)
        assert _detect_unproxied_model_servers(str(empty_proc)) == []


if __name__ == "__main__":
    raise SystemExit(pytest.main([__file__, "-v"]))

