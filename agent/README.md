# Heimdall Fleet Push Agent

Lightweight push agent that collects system metrics and POSTs them to the Heimdall hub on a fixed interval.

## Requirements

```bash
pip install psutil          # required on all platforms
brew install macmon         # optional — macOS CPU temp (Apple Silicon / Intel)
pip install jetson-stats    # optional — Jetson GPU/power/temp via jtop
```

## Installation

### 1. Configure

```bash
cd agent/
cp config.env.example config.env
```

Edit `config.env`:

```
HUB_URL=http://192.0.2.10:3033/api/fleet/push
FLEET_TOKEN=<generate-a-random-token>
INTERVAL=30
```

Use a distinct `FLEET_TOKEN` for each agent host. Add the matching credential to
Heimdall's host-owned `HEIMDALL_INGEST_PRODUCERS_JSON` registry with that host
in its explicit `hosts` scope. Do not reuse the operator read credential or a
different host's producer credential. The request URL, Bearer header, and JSON
payload remain unchanged.

For a laptop or other intermittent host, set `HOSTNAME=workstation` and mark the corresponding fleet entry `always_on: false`.

### 2. Smoke test

```bash
python3 core.py --once
# Expected: 200 {"ok":true}  (or similar 2xx)
```

### 3a. Linux / Raspberry Pi / Jetson — automated deploy (canonical)

Use the deploy script for first-time installs and all updates. Before the first
run, enable systemd linger for the target user and place a mode-`0600`
`config.env` containing non-empty `HUB_URL` and `FLEET_TOKEN` at
`~/repos/heimdall/agent/config.env` on the target:

```bash
ssh <host> 'sudo loginctl enable-linger "$USER"'
```

The script preflights both linger and the protected host configuration before
changing anything, rsyncs the agent, stamps a `VERSION` file (the git short
SHA), updates the systemd user unit, enables it for future boots, and restarts
the service:

```bash
# From the repo root on your laptop:
bash agent/deploy/deploy-agent.sh <ssh-host>

# Examples:
bash agent/deploy/deploy-agent.sh orin
bash agent/deploy/deploy-agent.sh worker-node
bash agent/deploy/deploy-agent.sh user@192.0.2.1
```

The script is idempotent — safe to re-run after any code change. It verifies
both `is-enabled` and `is-active` after deployment. Combined with the
fail-closed linger preflight, a successful first-time install persists across
logout and the next boot. It does
**not** overwrite or delete the host's `config.env` (secrets are preserved),
and refuses before rsync/restart when the required configuration is absent,
empty, improperly protected, or the target user does not have linger enabled.

#### Manual install (alternative)

```bash
mkdir -p ~/.config/systemd/user
cp deploy/heimdall-agent.service ~/.config/systemd/user/
sudo loginctl enable-linger "$USER"
systemctl --user daemon-reload
systemctl --user enable --now heimdall-agent.service
systemctl --user status heimdall-agent.service
```

The shipped unit is a **user** unit (`WantedBy=default.target`, `%h` = your home, no root needed) — the recommended install for the always-on Pi/Jetson hosts. For a system-wide install instead, copy the unit to `/etc/systemd/system/`, add `User=<you>`, change `WantedBy` to `multi-user.target`, and replace `%h` with the absolute home path.

The unit checks for the host-owned `config.env` before activation. If that file
is absent, `systemctl --user status heimdall-agent` reports a skipped condition
instead of retrying forever; manually place a mode-`0600` `config.env` on the
target as described in §3a, then rerun the deploy script so it can validate the
file and required keys before updating the agent.

### 3b. macOS — launchd

1. Edit `deploy/org.grimnir.heimdall-agent.plist` — replace `YOURUSERNAME` with your macOS username.
2. Install and load:

```bash
cp deploy/org.grimnir.heimdall-agent.plist ~/Library/LaunchAgents/
launchctl load ~/Library/LaunchAgents/org.grimnir.heimdall-agent.plist
```

Logs land in `/tmp/heimdall-agent.log` and `/tmp/heimdall-agent.err`.

To stop/unload:

```bash
launchctl unload ~/Library/LaunchAgents/org.grimnir.heimdall-agent.plist
```

## Payload schema

For optional versioned capability negotiation (including Brokkr-originated
observation evidence), see [`../docs/monitoring-agent-capability-contract-v1.md`](../docs/monitoring-agent-capability-contract-v1.md).
Do not put hub URLs, credentials, topology, workloads, or private locations in
the public contract payload.

```json
{
  "hostname":      "worker-node",
  "ts":            "2026-06-23T14:00:00Z",
  "agent_version": "abc1234",
  "os":            "linux",
  "platform":     "pi5",
  "cpu_pct":      12.3,
  "ram_total_mb": 3926.0,
  "ram_used_mb":  1024.5,
  "ram_used_pct": 26.1,
  "uptime_s":     86400.0,
  "load_1":       0.42,
  "load_5":       0.38,
  "load_15":      0.31,
  "temp_cpu_c":   47.2,
  "disk": [
    {"mount": "/", "total_mb": 29000, "used_mb": 8500, "used_pct": 29.3}
  ]
}
```

## Troubleshooting

| Symptom | Fix |
|---|---|
| `ModuleNotFoundError: psutil` | `pip install psutil` |
| `temp_cpu_c` missing on Mac | `brew install macmon` |
| POST returns 401 | Confirm `FLEET_TOKEN` matches this host's producer record in Heimdall's host-owned ingest registry |
| hostname wrong on server | Set `HOSTNAME=<name>` in config.env |
| Service is skipped or won't start on Pi | Manually place a mode-`0600` `config.env` on the target as described in §3a, rerun the deploy script, then check `systemctl --user status heimdall-agent` and `journalctl --user -u heimdall-agent` |

## SSH host certificate check (HEIM-115)

`ssh_host_cert_check.py` is a host-local, read-only check for hosts enrolled in
Brokkr's SSH host CA (`runbooks/ssh-host-ca.md`). It reads the certificates named by
`sshd -T` (`hostcertificate`), parses `ssh-keygen -L`/`-l`, and reports:

| State | When |
|---|---|
| `warn` | 45 days or less remain; or no certificate on a host run with `--expect-certificate` |
| `fail` | 14 days or less remain; expired; or the certificate key matches no live `HostKey` |
| `not_enrolled` | no certificate configured and none expected (no alarm) |

```bash
sudo python3 agent/ssh_host_cert_check.py --expect-certificate        # prints one JSON line
sudo HEIMDALL_HUB_URL=https://heimdall.example/api/panels HEIMDALL_FLEET_TOKEN=... \
  python3 agent/ssh_host_cert_check.py --expect-certificate --push --panel <opaque-id-for-this-host>
```

`sshd -T` needs root. Output is content-blind (state, short code, integer days, booleans,
count; no names, principals, serials, fingerprints or paths). `--push` posts one `status`
panel (service `brokkr` by default) and requires `--panel`: one opaque id per host, because the
latest push wins and two hosts on one id would mask each other. `not_enrolled` hosts push
nothing, so run every enrolled host with `--expect-certificate` (a missing `sshd`, wrong PATH
or non-root run then warns instead of passing silently) and note that a stale panel is not
refreshed. Exit code: 0 ok/not enrolled, 1 warn, 2 fail, 3 push failed. Tailscale SSH hosts
are out of scope. Scheduling it (for example a daily timer) is a host change and is not
done by this repository.
