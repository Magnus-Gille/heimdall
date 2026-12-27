# Onboarding a Repository to Heimdall

> **Canonical agent-first guide** for connecting a Grimnir repository to Heimdall's
> Code Health collector, Synthetic Reliability Journeys, Project Operations cards,
> and read-only agent endpoints.
>
> Live over Tailnet: `GET http://huginmunin:3033/docs/repo-onboarding.md`
> Discovery index: `GET http://huginmunin:3033/llms.txt`

---

## Quick Decision Matrix

| What your repo needs | Integration surface | Where it appears in Heimdall |
|---|---|---|
| Objective code quality trends (complexity, unused, coverage, CI 1st-attempt, regressions) | GitHub Actions artifact (`.github/workflows/code-health.yml`) + hash-pinned registry in Heimdall | `/code-health?repo=<name>`, `/` project manifest, `/api/code-health` |
| End-to-end readiness probes from a runtime host | `POST /api/synthetic-journeys` (closed v1 JSON + per-producer Bearer token) | `/reliability`, `/api/alerts` (on fail / objective breach) |
| Custom status/number/table panels pushed from timers or services | `POST /api/panels` (typed panel schema: `GET /api/panels/schema`) | `/services/<name>`, `/api/panels` |
| Project card with Plane tickets + runrate + deploy drift | `PLANE_TO_REPO` in `src/project-cards.js` + `heimdall.config.json` / Grimnir `services.json` | `/` project manifest, `/tickets`, `/api/command/projects` |
| Reading Heimdall state from an AI agent | `GET /api/agent/brief?format=md\|json` and `GET /api/code-health?repo=<name>&days=90` | Tailnet `http://huginmunin:3033` (no interactive login) |

---

## 1. Code Health (Objective CI Metrics)

Heimdall pulls objective snapshots read-only from GitHub Actions artifacts produced by
`.github/workflows/code-health.yml` on `main`. It never runs tools inside your repo.

### 1.1 Registering a new repository
Heimdall fails closed: only repositories hash-pinned in its registry are collected.

1. **In your repository:**
   - Add `.github/workflows/code-health.yml` emitting an artifact conforming to the frozen v1 schema (`src/code-health/contract/docs/code-health-objective-v1.schema.json`).
   - Commit a slot registry (e.g. `slots.json`, see `src/code-health/registries/gille-inference/slots.json` as reference) declaring `slot_ref`, `metric`, `language`, `platform`, `freshness_hours`/`freshness_days`, and `scope_version`.
2. **In Heimdall:**
   - Copy the slot registry under `src/code-health/registries/<repo>/`.
   - Register the repo in `src/code-health/registry.js` (`REPOSITORIES` + `loadExpectedSlots()`).
   - Update `src/code-health/registries/provenance.json` (`revision`, `source_git_blob`, `sha256`) and update `REGISTRY_PROVENANCE_SHA256` in `src/code-health/registry.js`.
   - Deploy Heimdall via Grimnir before expecting new artifacts to be admitted.

### 1.2 Changing a metric definition (`scope_version` bump)
Whenever a metric's definition changes (for example splitting a CI workflow or changing
a coverage inventory):

1. Bump `scope_version` in your repo's `slots.json` (e.g. `main-push-ci-v1` → `main-push-ci-v2`) and update `expected_job_refs` / `workflow_config_digest` in your producer.
2. **Update Heimdall's pinned registry and deploy Heimdall BEFORE publishing artifacts with the new `scope_version`.** Otherwise Heimdall rejects the artifact (`admission-rejected`) because `scope_version` does not match the registered slot.
3. **Graph continuity:** `series_key` is derived from `scope_version`, `scope_digest`, and `config_digest` (`src/code-health/store.js`). Changing `scope_version` automatically creates a new `series_key` — the round scope chart lifts the pen and starts a clean new series without blending old and new definitions.

### 1.3 Partial / unqualified `unused_candidates`
You do **not** need to change the Grimnir contract to report an incomplete static graph:

- Emit `status: "measured"` with `graph_status: "unqualified"` and `graph_qualification_ref: null`.
- Partition invariant enforced by the validator:
  `validated_count + false_positive_count + uncertain_count === candidate_count`
  (put unvalidated items in `uncertain_count` with `owner_validation_refs: []`).
- Record excluded dynamic call sites in `population.excluded_refs` and bump `scope_version`.
- Heimdall displays these clearly as `<N> candidates · unqualified graph`.
- **When a Grimnir contract change IS required:** only if you want a new payload field or a new `graph_status` enum value (the schema sets `additionalProperties: false`).

### 1.4 `confirmed_regressions` without Git version tags
The v1 contract does **not** require Git tags. Deployed commits (for example M5 deployments) are valid releases:

- Each entry in `releases` needs:
  - `release_ref`: `^ref:[a-z0-9][a-z0-9-]{0,95}$` (e.g. `ref:m5-deploy-2026-12-01-abc1234`)
  - `published: true`
  - `published_at`: UTC `YYYY-MM-DDTHH:MM:SSZ`
  - `window_end`: **exactly 14 days** after `published_at`, and `<= as_of`
  - `observed_window: "complete"`
- Snapshot-level requirements: `window_closed: true`, `survey_complete: true`, `eligible_releases === releases.length`, `as_of === metric.observed_at >= cohort_end`.
- **Owner review input:** Heimdall has no manual review form. Store Magnus's review decision in the owning repo (or issue/Munin) and reference it from the CI artifact:
  - `confirmation_role: "owning-maintainer"` (required constant)
  - `confirmation_ref`, `issue_ref`, `supporting_evidence_ref` (`ref:...`)
  - `introduction_commit` (40-hex SHA), `release_ref`, `known_good_release_ref` (must differ from `release_ref`), `severity` (`critical|major|minor`), `first_observed_at` (inside the 14-day window).
  - If a complete reviewed cohort had zero regressions, emit `survey_complete: true`, `eligible_releases: N`, `releases: [...]`, `regressions: []`.

### 1.5 Detecting rejected artifacts
- **UI:** `/code-health?repo=<name>` displays a rejection banner with the bounded reason code (`transport-provenance-invalid`, `artifact-size-mismatch`, `artifact-parse-rejected`, `admission-rejected`), timestamp, and count of rejected runs.
- **API:** `GET http://huginmunin:3033/api/code-health?repo=<name>` → `objectiveCollection`:
  `status`, `lastRejectionCode`, `lastRejectionAt`, `rejectedRuns`, `supersededRejectedRuns`, `lastAdmittedRunAt`.
- **Alerts:** Individual rejections are retried every cycle for 24h without paging immediately. If rejections block fresh admissions past the repo's shortest registered `freshness` cap (e.g. **48h** for `gille-inference`), `src/code-health-alerts.js` automatically raises a `warning` alert (`Code health evidence stale: <repo>`) and resolves it once a newer run is admitted.

---

## 2. Synthetic Reliability Journeys (`POST /api/synthetic-journeys`)

For producer-owned end-to-end readiness checks (e.g. `gateway-model-readiness` owned by `gille-inference`, `hugin-gateway-preflight` owned by `hugin`).

- **Endpoint:** `POST http://huginmunin:3033/api/synthetic-journeys` (Tailnet).
- **Auth:** `Authorization: Bearer <token>` using a producer-specific token:
  - Stored on `huginmunin` in `/home/magnus/.heimdall/env` (e.g. `HEIMDALL_GATEWAY_JOURNEY_TOKEN` for `gille-inference`, `HEIMDALL_HUGIN_JOURNEY_TOKEN` for `hugin`; see `src/server.js`).
  - Stored on the producer host in the timer's private env file (generate with `openssl rand -hex 32`; never reuse fleet or alert tokens).
- **Closed v1 payload** (unknown fields are rejected with `400`; `observed_at` >5s in the future returns `409`; identical `(journey_id, attempt_id)` is an idempotent replay, differing payload returns `409`):

```json
{
  "kind": "synthetic-journey-outcome",
  "schema_version": "v1",
  "journey_id": "gateway-model-readiness",
  "producer": "gille-inference",
  "attempt_id": "gmr-20261227T190000Z",
  "version": "gille-inference@<sha>",
  "started_at": "2026-12-27T19:00:00Z",
  "observed_at": "2026-12-27T19:00:01Z",
  "max_age_seconds": 900,
  "outcome": "pass",
  "runner_outcome": "ok",
  "latency_ms": 420,
  "error_class": null,
  "trace_id": null,
  "steps": [
    { "id": "gateway-readiness", "outcome": "pass", "latency_ms": 120, "error_class": null },
    { "id": "model-readiness", "outcome": "pass", "latency_ms": 300, "error_class": null }
  ],
  "extensions": []
}
```

- **Alerting behavior (`src/synthetic-journeys.js`):**
  - Fresh `outcome: "fail"` → `critical` alert (resolves on next fresh `pass`).
  - 24h objective breach (success rate or p95 > latency target, minimum 12 samples) → `warning` alert.
  - **Silence / missing reports:** once age exceeds `max_age_seconds`, `/reliability` marks the journey `stale` / `unknown`, but **no alert is raised on missing reports alone**.

---

## 3. Project Cards, Plane Mapping & Deploy Drift

- **Plane → repo mapping:** `PLANE_TO_REPO` in `src/project-cards.js` maps Plane project identifiers (e.g. `INFER` → `gille-inference`, `HEIM` → `heimdall`) to repository names so Plane open tickets/runrate join automatically with Code Health and deploy drift.
- **Plane credentials (host-owned):** `PLANE_BASE_URL` and a viewer-role `PLANE_API_KEY` live in `/home/magnus/.heimdall/env` on `huginmunin`.
- **Deploy drift & service monitoring:** Register deployed services in Grimnir's `services.json` and `heimdall.config.json`.

---

## 4. Producer Tokens & Security Hygiene

- Never commit tokens or reuse tokens across producers.
- For fleet/panel producer token rotation, use `scripts/producer-token-ops.py` (documented in `docs/producer-token-operations.md`).
- Never send prompts, ticket titles, file contents, or secrets to Heimdall ingest endpoints — all Heimdall contracts are strictly content-free aggregates.

---

## 5. Verification Checklist for Agents

```bash
# 1. Confirm Heimdall health & version
curl -sS http://huginmunin:3033/api/health

# 2. Read single-call estate brief (hardware, alerts, projects)
curl -sS "http://huginmunin:3033/api/agent/brief?format=md"

# 3. Check your repository's Code Health admission & rejection status
curl -sS "http://huginmunin:3033/api/code-health?repo=<repo>&days=90" | jq '.objectiveCollection'

# 4. Check currently active alerts
curl -sS http://huginmunin:3033/api/alerts
```
