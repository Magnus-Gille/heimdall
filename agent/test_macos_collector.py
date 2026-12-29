"""Unit tests for agent/collectors/macos.py macmon temperature parsing."""

import json
import subprocess
import sys
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))

from collectors import macos  # noqa: E402


def test_extract_cpu_temp_macmon_pipe_layout():
    sample = {"temp": {"cpu_temp_avg": 52.383663, "gpu_temp_avg": 48.45}}
    assert macos._extract_cpu_temp(sample) == 52.4


def test_extract_cpu_temp_legacy_layouts():
    assert macos._extract_cpu_temp({"cpu": {"temperature": 44.12}}) == 44.1
    assert macos._extract_cpu_temp({"cpu_temperature": 47.96}) == 48.0
    assert macos._extract_cpu_temp({"avg_cpu_temp_c": 51.0}) == 51.0
    assert macos._extract_cpu_temp({"temp": {"cpu_temp_avg": True}}) is None


def test_cpu_temp_via_macmon_uses_pipe_first():
    fake = subprocess.CompletedProcess(
        args=["macmon", "pipe", "-s", "1", "-i", "250"],
        returncode=0,
        stdout=json.dumps({"temp": {"cpu_temp_avg": 53.24}}) + "\n",
        stderr="",
    )
    with mock.patch.object(macos.subprocess, "run", return_value=fake) as run_mock:
        assert macos._cpu_temp_via_macmon() == 53.2
        assert run_mock.call_args_list[0].args[0] == ["macmon", "pipe", "-s", "1", "-i", "250"]


def test_cpu_temp_via_macmon_falls_back_to_legacy_flags():
    first = subprocess.CompletedProcess(args=[], returncode=2, stdout="", stderr="unknown")
    second = subprocess.CompletedProcess(
        args=[],
        returncode=0,
        stdout=json.dumps({"cpu": {"temperature": 49.6}}),
        stderr="",
    )
    with mock.patch.object(macos.subprocess, "run", side_effect=[first, second]):
        assert macos._cpu_temp_via_macmon() == 49.6


def test_cpu_temp_via_macmon_missing_binary_returns_none():
    with mock.patch.object(macos.subprocess, "run", side_effect=FileNotFoundError()):
        assert macos._cpu_temp_via_macmon() is None
