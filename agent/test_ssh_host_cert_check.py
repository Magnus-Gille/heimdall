"""Hermetic tests for ssh_host_cert_check (HEIM-115) with fake sshd / ssh-keygen output."""

from datetime import datetime, timezone

import ssh_host_cert_check as chk

NOW = datetime(2027, 1, 10, 12, 0, 0, tzinfo=timezone.utc)
SSHD_T = "port 22\nhostkey /etc/ssh/k1\nhostcertificate /etc/ssh/k1-cert.pub\n"
FP_OK = "SHA256:abcdEFGH0123+/"
FP_OTHER = "SHA256:zzzzYYYY9999+/"


def _local(dt):
    return dt.astimezone().strftime("%Y-%m-%dT%H:%M:%S")


def make_run(valid_to, cert_fp=FP_OK, key_fp=FP_OK, sshd=SSHD_T, valid_from=None, sshd_rc=0, forever=False):
    start = valid_from or datetime(2026, 12, 1, tzinfo=timezone.utc)

    def run(argv, timeout=15):
        if argv[:2] == ["sshd", "-T"]:
            return sshd_rc, sshd
        if argv[:2] == ["ssh-keygen", "-L"]:
            valid = "forever" if forever else f"from {_local(start)} to {_local(valid_to)}"
            return 0, f"x:\n        Type: host certificate\n        Valid: {valid}\n"
        if argv[:2] == ["ssh-keygen", "-l"]:
            if argv[3].endswith(".pub") and not argv[3].endswith("-cert.pub"):
                return 0, f"384 {key_fp} comment (ECDSA)\n"
            return 0, f"384 {cert_fp} host (ECDSA-CERT)\n"
        return 127, ""

    return run


def at(days):
    from datetime import timedelta
    return NOW + timedelta(days=days, hours=1)


def test_ok():
    r = chk.check(run=make_run(at(200)), now=NOW)
    assert r["state"] == "ok" and r["code"] == "ok" and r["days_remaining"] == 200 and r["key_match"] is True


def test_warn_at_45_days():
    r = chk.check(run=make_run(at(45)), now=NOW)
    assert (r["state"], r["code"], r["days_remaining"]) == ("warn", "expires_soon", 45)
    assert chk.check(run=make_run(at(46)), now=NOW)["state"] == "ok"


def test_fail_at_14_days():
    r = chk.check(run=make_run(at(14)), now=NOW)
    assert (r["state"], r["code"]) == ("fail", "expires_critical")
    assert chk.check(run=make_run(at(15)), now=NOW)["state"] == "warn"


def test_expired():
    r = chk.check(run=make_run(at(-3)), now=NOW)
    assert (r["state"], r["code"]) == ("fail", "expired") and r["days_remaining"] < 0


def test_key_mismatch_fails():
    r = chk.check(run=make_run(at(200), key_fp=FP_OTHER), now=NOW)
    assert (r["state"], r["code"], r["key_match"]) == ("fail", "key_mismatch", False)


def test_no_certificate_warns_only_when_expected():
    run = make_run(at(200), sshd="port 22\nhostkey /etc/ssh/k1\nhostcertificate none\n")
    assert chk.check(expect_certificate=True, run=run, now=NOW)["state"] == "warn"
    quiet = chk.check(expect_certificate=False, run=run, now=NOW)
    assert quiet["state"] == "not_enrolled" and quiet["certificate_count"] == 0


def test_sshd_unreadable_is_quiet_unless_expected():
    run = make_run(at(200), sshd_rc=1)
    assert chk.check(run=run, now=NOW)["state"] == "not_enrolled"
    assert chk.check(expect_certificate=True, run=run, now=NOW)["state"] == "warn"


def test_forever_certificate_warns():
    r = chk.check(run=make_run(at(1), forever=True), now=NOW)
    assert (r["state"], r["code"]) == ("warn", "no_expiry")


def test_output_is_content_blind():
    r = chk.check(run=make_run(at(10)), now=NOW)
    assert set(r) == {"state", "code", "days_remaining", "key_match", "certificate_count"}
    blob = str(r) + str(chk.to_panel(r, "brokkr", "ssh-host-certificate"))
    assert "SHA256" not in blob and "/etc/ssh" not in blob


def test_panel_mapping():
    p = chk.to_panel(chk.check(run=make_run(at(30)), now=NOW), "brokkr", "ssh-host-certificate")
    assert p["kind"] == "status" and p["state"] == "warn"
    assert chk.to_panel(chk.check(run=make_run(at(300)), now=NOW), "brokkr", "x")["state"] == "pass"
    assert chk.to_panel(chk.check(run=make_run(at(3)), now=NOW), "brokkr", "x")["state"] == "fail"
