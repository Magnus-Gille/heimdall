#!/usr/bin/env python3
"""
SSH host certificate expiry and key-match check (HEIM-115).

Host-local and read-only. Reads the certificate(s) that ``sshd -T`` names under
``hostcertificate`` (needs the privileges ``sshd -T`` needs, normally root), parses
``ssh-keygen -L`` for the validity window and compares ``ssh-keygen -l`` fingerprints of
the certificate and of the matching host public key. It never signs, never reads a
private key and never changes sshd.

Output is content-blind: only a state, a short code, integer day counts, booleans and a
count. No host names, principals, serials, key IDs, fingerprints or paths ever leave
this module.

States:  ok | warn | fail | not_enrolled
  warn  at <= 45 days left, or no certificate on a host expected to have one
  fail  at <= 14 days left, when expired, or when no host key matches the certificate
  not_enrolled  no certificate configured and none expected: informational, no alarm

Hosts served by Tailscale SSH are out of scope (tailscaled never reads HostCertificate).

CLI:
    python3 ssh_host_cert_check.py [--expect-certificate] [--push]
Exit code: 0 ok/not_enrolled, 1 warn, 2 fail.
--push POSTs one status panel to HEIMDALL_HUB_URL (the full /api/panels URL) with the
Bearer token HEIMDALL_FLEET_TOKEN, as service --service (default brokkr) and panel
--panel (required with --push: one opaque panel id per host, since the latest push wins).
Exit code 3: the push failed or was rejected (the result itself is still printed).
"""

import argparse
import json
import os
import re
import subprocess
import sys
from datetime import datetime, timezone

WARN_DAYS = 45
FAIL_DAYS = 14

_EXIT = {"ok": 0, "not_enrolled": 0, "warn": 1, "fail": 2}
_SEVERITY = {"ok": 0, "not_enrolled": 0, "warn": 1, "fail": 2}

_VALID_RE = re.compile(r"^\s*Valid:\s*(.*)$", re.MULTILINE)
_FP_RE = re.compile(r"\bSHA256:[A-Za-z0-9+/=]+")


def run_command(argv: list[str], timeout: int = 15) -> tuple[int, str]:
    """Run *argv* without a shell; return (returncode, stdout). Never raises."""
    try:
        proc = subprocess.run(argv, capture_output=True, text=True, errors="replace", timeout=timeout)
        return proc.returncode, proc.stdout
    except (OSError, ValueError, subprocess.SubprocessError):
        return 127, ""


def parse_sshd_t(out: str) -> tuple[list[str], list[str]]:
    """Return (hostcertificate paths, hostkey paths) from ``sshd -T`` output."""
    certs: list[str] = []
    keys: list[str] = []
    for line in out.splitlines():
        parts = line.strip().split(None, 1)
        if len(parts) != 2:
            continue
        name, value = parts[0].lower(), parts[1].strip()
        if name == "hostcertificate" and value and value.lower() != "none":
            certs.append(value)
        elif name == "hostkey" and value:
            keys.append(value)
    return certs, keys


def parse_validity(out: str) -> tuple[datetime | None, datetime | None, bool] | None:
    """
    Parse the ``Valid:`` line of ``ssh-keygen -L``.
    Returns (not_before, not_after, forever) with aware datetimes, or None if absent or
    unparseable. ssh-keygen prints local time without an offset.
    """
    m = _VALID_RE.search(out)
    if not m:
        return None
    text = m.group(1).strip()
    if text == "forever":
        return None, None, True
    start = end = None
    try:
        fm = re.search(r"from (\S+)", text)
        tm = re.search(r"to (\S+)", text)
        am = re.search(r"after (\S+)", text)
        bm = re.search(r"before (\S+)", text)
        if fm:
            start = datetime.fromisoformat(fm.group(1)).astimezone()
        elif am:
            start = datetime.fromisoformat(am.group(1)).astimezone()
        if tm:
            end = datetime.fromisoformat(tm.group(1)).astimezone()
        elif bm:
            end = datetime.fromisoformat(bm.group(1)).astimezone()
    except ValueError:
        return None
    if start is None and end is None:
        return None
    return start, end, False


def parse_fingerprint(out: str) -> str | None:
    m = _FP_RE.search(out)
    return m.group(0) if m else None


def _result(state: str, code: str, days: int | None, key_match: bool | None, count: int) -> dict:
    return {
        "state": state,
        "code": code,
        "days_remaining": days,
        "key_match": key_match,
        "certificate_count": count,
    }


def check(expect_certificate: bool = False, run=run_command, now: datetime | None = None) -> dict:
    """Evaluate every configured host certificate and return the worst, content-blind result."""
    now = now or datetime.now(tz=timezone.utc)
    rc, out = run(["sshd", "-T"])
    if rc != 0:
        if expect_certificate:
            return _result("warn", "sshd_unreadable", None, None, 0)
        return _result("not_enrolled", "sshd_unreadable", None, None, 0)

    certs, keys = parse_sshd_t(out)
    if not certs:
        if expect_certificate:
            return _result("warn", "no_certificate", None, None, 0)
        return _result("not_enrolled", "no_certificate", None, None, 0)

    key_fps: set[str] = set()
    for key in keys:
        krc, kout = run(["ssh-keygen", "-l", "-f", key + ".pub"])
        fp = parse_fingerprint(kout) if krc == 0 else None
        if fp:
            key_fps.add(fp)

    results = [_check_one(c, key_fps, run, now, len(certs)) for c in certs]
    worst = dict(max(results, key=lambda r: _SEVERITY[r["state"]]))  # first of equal severity
    days = [r["days_remaining"] for r in results if r["days_remaining"] is not None]
    worst["days_remaining"] = min(days) if days else None
    if any(r["key_match"] is False for r in results):
        worst["key_match"] = False
    return worst


def _check_one(cert: str, key_fps: set[str], run, now: datetime, count: int) -> dict:
    lrc, lout = run(["ssh-keygen", "-L", "-f", cert])
    frc, fout = run(["ssh-keygen", "-l", "-f", cert])
    if lrc != 0 or frc != 0:
        return _result("fail", "certificate_unreadable", None, None, count)

    cert_fp = parse_fingerprint(fout)
    key_match = bool(cert_fp and cert_fp in key_fps)

    validity = parse_validity(lout)
    if validity is None:
        return _result("fail", "validity_unparseable", None, key_match, count)
    start, end, forever = validity

    days = None
    state, code = "ok", "ok"
    if forever or end is None:
        state, code = "warn", "no_expiry"
    else:
        remaining = (end - now).total_seconds()
        days = int(remaining // 86400)
        if remaining <= 0:
            state, code = "fail", "expired"
        elif days <= FAIL_DAYS:
            state, code = "fail", "expires_critical"
        elif days <= WARN_DAYS:
            state, code = "warn", "expires_soon"
        elif start is not None and start > now:
            state, code = "warn", "not_yet_valid"

    if not key_match:
        # A key mismatch is a fail regardless of the validity window.
        return _result("fail", "key_mismatch", days, False, count)
    return _result(state, code, days, True, count)


def to_panel(result: dict, service: str, panel: str) -> dict:
    """Map a result to a Heimdall ``status`` panel (pass|warn|fail)."""
    state = "pass" if result["state"] in ("ok", "not_enrolled") else result["state"]
    days = result["days_remaining"]
    message = f"{result['code']} days_remaining={days if days is not None else 'n/a'} key_match={str(result['key_match']).lower()}"
    return {
        "service": service,
        "panel": panel,
        "kind": "status",
        "label": "SSH host certificate",
        "state": state,
        "message": message,
    }


def push(panel_blob: dict, url: str, token: str) -> int:
    from core import post_payload  # noqa: PLC0415

    status, _ = post_payload(panel_blob, url, token)
    return status


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="SSH host certificate expiry / key-match check")
    parser.add_argument("--expect-certificate", action="store_true",
                        help="warn when sshd has no HostCertificate (host enrolled in the SSH host CA)")
    parser.add_argument("--push", action="store_true", help="POST a status panel to HEIMDALL_HUB_URL")
    parser.add_argument("--service", default="brokkr")
    parser.add_argument("--panel", default=None, help="panel id, required with --push; one per host")
    args = parser.parse_args(argv)
    if args.push and not args.panel:
        parser.error("--push requires --panel (one panel id per host)")

    result = check(expect_certificate=args.expect_certificate)
    print(json.dumps(result, sort_keys=True))

    push_failed = False
    if args.push and result["state"] != "not_enrolled":
        url = os.environ.get("HEIMDALL_HUB_URL", "")
        token = os.environ.get("HEIMDALL_FLEET_TOKEN", "")
        if not url or not token:
            print("push skipped: HEIMDALL_HUB_URL and HEIMDALL_FLEET_TOKEN are required", file=sys.stderr)
            push_failed = True
        else:
            try:
                status = push(to_panel(result, args.service, args.panel), url, token)
            except Exception:  # noqa: BLE001
                print("push failed", file=sys.stderr)
                push_failed = True
            else:
                if not 200 <= status < 300:
                    print(f"push rejected: {status}", file=sys.stderr)
                    push_failed = True

    code = _EXIT[result["state"]]
    return code if code else (3 if push_failed else 0)


if __name__ == "__main__":
    sys.exit(main())
