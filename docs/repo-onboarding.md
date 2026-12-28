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
| End-to-end readiness probes from a runtime host | `POST /api/synthetic-journeys` (closed v1 JSON + per-producer Bearer token) | `/reliability`, `/api/alerts` (on fail, objective breach, or 30m silence for `gateway-model-readiness`) |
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
   - Add `.github/workflows/code-health.yml` emitting a ZIP artifact conforming to the frozen v1 schema (`src/code-health/contract/docs/code-health-objective-v1.schema.json`). See **Section 1.6 (Producer Recipe)** below.
   - Commit a slot registry (e.g. `slots.json`, see `src/code-health/registries/gille-inference/slots.json` as reference) declaring `slot_ref`, `metric`, `language`, `platform`, `freshness_hours`/`freshness_days`, and `scope_version`.
2. **In Heimdall:**
   - Copy the slot registry under `src/code-health/registries/<repo>/`.
   - Register the repo in `src/code-health/registry.js` (`REPOSITORIES` + `loadExpectedSlots()`).
   - If the producer emits auxiliary files in the ZIP, allowlist them in `PRODUCER_AUXILIARY_FILES` in `src/code-health/artifact.js`.
   - Update `src/code-health/registries/provenance.json` (`revision`, `source_git_blob`, `sha256`) and update `REGISTRY_PROVENANCE_SHA256` in `src/code-health/registry.js`.
   - Deploy Heimdall via Grimnir before expecting new artifacts to be admitted.

### 1.2 Changing a workflow vs. changing `scope_version`
- **Workflow / config change only (no Heimdall registry change needed):**
  Editing a CI workflow file produces a new `config_digest` (or `scope_digest`), which automatically creates a new `series_key` (`src/code-health/store.js`) and starts a clean new curve segment — **with the same `scope_version` and zero Heimdall registry change** (verified in production with `gille-inference` run `52163907379`).
- **Changing the metric's declared scope/definition (`scope_version` bump):**
  Only bump `scope_version` (e.g. `main-push-ci-v1` → `main-push-ci-v2`) when the metric's declared scope itself changes. In that case, **update Heimdall's pinned registry and deploy Heimdall BEFORE publishing artifacts with the new `scope_version`**, otherwise Heimdall rejects the artifact (`admission-rejected`).

### 1.3 Partial / unqualified `unused_candidates`
Per the Code Health v1 contract, an `unqualified` candidate count **must not be presented as a complete total or a better/worse trend**:

- Emit `status: "measured"` with `graph_status: "unqualified"` and `graph_qualification_ref: null`.
- Partition invariant enforced by the validator:
  `validated_count + false_positive_count + uncertain_count === candidate_count`
  (put unvalidated items in `uncertain_count` with `owner_validation_refs: []`).
- **Heimdall labeling (`HEIM-119` PR #137 & `HEIM-121` PR #139):**
  - Round scopes (`/code-health`) keep `"unqualified graph"` beside the count and render a neutral `"raw change"` (never better/worse or ok/warn trend coloring).
  - Project cards (`/`) and `/api/agent/brief` carry `unused_candidates_graph_status` (`qualified` / `unqualified` / `mixed`, failing closed to `unqualified` when missing).
- **Do you need to bump `scope_version`?** **No** — if the registered scope (e.g. `knip-consumer-audited-v2`) has not changed and you are simply moving from `status: "unknown"` to `status: "measured"` with `graph_status: "unqualified"`, no `scope_version` bump or Heimdall registry update is required. Only bump `scope_version` if the declared file/tool scope itself changes.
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

### 1.6 Producer Recipe — How to Generate the CI Artifact ZIP

Heimdall's artifact parser (`src/code-health/artifact.js`) enforces a closed ZIP layout
(limits: max **25 MB** archive, **8 MB** per file, **500** entries, standard store/deflate,
no symlinks, no `..`, no unknown files).

#### Required ZIP members
```text
manifest.json
evidence-index.json
snapshots/objective.json          # one or more snapshot JSON files listed in manifest.json
evidence/<producer-files>.json    # optional supporting files referenced by evidence-index.json
```

#### Minimal `manifest.json` (exact keys required)
```json
{
  "contract_version": "1.0",
  "repo_owner": "Magnus-Gille",
  "repo_name": "your-repo",
  "commit_sha": "0123456789abcdef0123456789abcdef01234567",
  "snapshots": ["snapshots/objective.json"],
  "evidence_index": "evidence-index.json"
}
```

#### Minimal `evidence-index.json` (exact keys required)
Every `ref:...` appearing inside a snapshot (other than top-level `snapshot_id`) MUST resolve in `evidence-index.json`. Only three `kind` values are accepted (`validateEvidenceIndex` in `src/code-health/artifact.js`):
- `{ "kind": "artifact-file", "path": "evidence/..." }` (or `snapshots/...` / `scope-registry.json`)
- `{ "kind": "source", "path": "relative/repo/path", "line": 1 }`
- `{ "kind": "github-run", "run_id": 123456, "attempt": 1 }`

For standard flat-slot repos, `source.run_ref` MUST be exactly `ref:github-run-<run_id>-attempt-<attempt>` (only `gille-inference` and `tokenatlas` use per-metric suffixed run refs).

```json
{
  "version": "1.0",
  "refs": {
    "ref:slot-complex-functions": { "kind": "artifact-file", "path": "evidence/slots.json" },
    "ref:slot-unused-candidates": { "kind": "artifact-file", "path": "evidence/slots.json" },
    "ref:slot-coverage": { "kind": "artifact-file", "path": "evidence/slots.json" },
    "ref:slot-ci-first-attempt": { "kind": "artifact-file", "path": "evidence/slots.json" },
    "ref:slot-confirmed-regressions": { "kind": "artifact-file", "path": "evidence/slots.json" },
    "ref:inventory-src": { "kind": "artifact-file", "path": "evidence/inventory.json" },
    "ref:github-run-123456-attempt-1": { "kind": "github-run", "run_id": 123456, "attempt": 1 }
  }
}
```

#### Minimal `snapshots/objective.json` skeleton
Validate locally against `src/code-health/contract/docs/code-health-objective-v1.schema.json`
and `src/code-health/contract/scripts/lib/code-health-objective.mjs` before uploading. Note that measured metrics require `"reason": null`, `source.language`, `source.platform`, and a non-null `population` with at least one `included_refs` entry:
```json
{
  "contract_version": "1.0",
  "snapshot_id": "ref:snap-20261227-01234567",
  "supersedes_ref": null,
  "correction_ref": null,
  "repository": { "owner": "Magnus-Gille", "name": "your-repo" },
  "commit": "0123456789abcdef0123456789abcdef01234567",
  "observed_at": "2026-12-27T12:00:00Z",
  "metrics": {
    "complex_functions": {
      "slot_ref": "ref:slot-complex-functions",
      "status": "measured",
      "reason": null,
      "observed_at": "2026-12-27T12:00:00Z",
      "unit": "functions",
      "source": {
        "run_ref": "ref:github-run-123456-attempt-1",
        "attempt": 1,
        "tool": { "name": "eslint-complexity", "version": "1.0.0" },
        "language": "typescript",
        "platform": "linux-x64",
        "metric_version": "objective-metrics-v1",
        "scope_version": "repo-functions-v1",
        "config_digest": { "algorithm": "sha256", "value": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" },
        "scope_digest": { "algorithm": "sha256", "value": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" },
        "feature_refs": []
      },
      "population": {
        "included_refs": ["ref:inventory-src"],
        "excluded_refs": []
      },
      "payload": {
        "algorithm": "cyclomatic-complexity-v1",
        "threshold": 15,
        "eligible_functions": 120,
        "above_threshold_functions": 4
      }
    },
    "unused_candidates": { "slot_ref": "ref:slot-unused-candidates", "status": "unknown", "reason": "not-collected", "observed_at": "2026-12-27T12:00:00Z", "unit": "candidates", "source": null, "population": null, "payload": null },
    "coverage": { "slot_ref": "ref:slot-coverage", "status": "unknown", "reason": "not-collected", "observed_at": "2026-12-27T12:00:00Z", "unit": "lines", "source": null, "population": null, "payload": null },
    "ci_first_attempt": { "slot_ref": "ref:slot-ci-first-attempt", "status": "unknown", "reason": "not-collected", "observed_at": "2026-12-27T12:00:00Z", "unit": "runs", "source": null, "population": null, "payload": null },
    "confirmed_regressions": { "slot_ref": "ref:slot-confirmed-regressions", "status": "unknown", "reason": "not-collected", "observed_at": "2026-12-27T12:00:00Z", "unit": "regressions", "source": null, "population": null, "payload": null }
  }
}
```

#### Typical producer tools per metric (Node / TypeScript reference)
- **`complex_functions`**: AST / ESLint `complexity` rule over eligible source files (`cyclomatic-complexity-v1` or `cognitive-complexity-v1`).
- **`unused_candidates`**: `knip` (or language equivalent) — emit `graph_status: "unqualified"` unless dynamic entrypoints are proven covered.
- **`coverage`**: `node --test --experimental-test-coverage` / `c8` / `vitest --coverage` against the declared source inventory (`clean_profiles: true`).
- **`ci_first_attempt`**: `gh api repos/<owner>/<repo>/actions/runs?branch=main&event=push` over a 28-day half-open window (`window_end - window_start === 28d`), reading attempt-1 job conclusions.
- **`confirmed_regressions`**: `status: "unknown", reason: "not-collected"` until a complete 14-day release cohort has been reviewed by `owning-maintainer`.

#### Workflow skeleton (`.github/workflows/code-health.yml`)
> Note: Heimdall's GitHub transport only admits runs triggered by `schedule` or `workflow_dispatch` (`TRUSTED_EVENTS` in `src/code-health/github-transport.js`), and filters for artifact name `code-health-v1`.

```yaml
name: Code Health
on:
  schedule:
    - cron: '15 4 * * *'
  workflow_dispatch:

permissions:
  contents: read
  actions: read

jobs:
  code-health:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - name: Generate objective code-health bundle
        env:
          GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}
          GITHUB_RUN_ID: ${{ github.run_id }}
          GITHUB_RUN_ATTEMPT: ${{ github.run_attempt }}
        run: node scripts/generate-code-health.mjs --out dist/code-health
      - uses: actions/upload-artifact@v4
        with:
          name: code-health-v1
          path: dist/code-health
          retention-days: 30
```

*(Reference implementations live in `Magnus-Gille/gille-inference` and `Magnus-Gille/sagascript`.)*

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
  - **Silence / missing reports (`HEIM-120`, PR #138):**
    - `gateway-model-readiness` has `silenceAfterMinutes: 30` — raises a **`warning` alert after 30 minutes** without an accepted report, and resolves once a fresh report is accepted.
    - Journeys without a configured `silenceAfterMinutes` mark as `stale` / `unknown` on `/reliability` once age exceeds `max_age_seconds` without firing a silence alert.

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
