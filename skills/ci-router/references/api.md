# API endpoints the scripts use

Base URL `https://api.ci-router.com/v1`. JSON in and out. Auth: `Authorization: Bearer $CI_ROUTER_API_KEY`, except the public endpoints. Full reference: https://ci-router.com/docs/api/reference.

Conventions: every diagnostics answer has `"version": 1`, fields are only added, unknown values are `null`, times are seconds, money is micro-dollars (1,000,000 = $1). Errors are `{ "error": "<code>", "message": "..." }`: branch on the status and `error`, never on `message`. Status: 400 invalid query, 401 missing or revoked key, 403 not allowed, 404 not found or another team's, 429 wait `retry-after` seconds. Lists take `limit` (1 to 200) and `cursor`; reuse `nextCursor` with the same query. A run id from another team answers with an empty `jobs` list.

## By command

| Command | Endpoints |
|---|---|
| `estimate.mjs` | `GET /v1/public/providers` (no key); with a key, `GET /v1/workflows` |
| `migrate.mjs` | none. It edits workflow files |
| `optimize.mjs` | with a key, `GET /v1/workflows`. With `--history` it reads GitHub through `gh` |
| `diagnose.mjs status` | `GET /v1/me`, `GET /v1/billing`, `GET /v1/installations`, `GET /v1/notices`, `GET /v1/jobs` |
| `diagnose.mjs why` | `GET /v1/diagnostics/why`, `/v1/diagnostics/time`, `/v1/diagnostics/placement`, `/v1/diagnostics/profile`, `GET /v1/jobs/receipt` |
| `diagnose.mjs slow` | `GET /v1/diagnostics/top` (`by=workflow&metric=p95`), `GET /v1/diagnostics/time/repo` |
| `diagnose.mjs top` | `GET /v1/diagnostics/top` |
| `diagnose.mjs usage` | `GET /v1/diagnostics/usage` |
| `diagnose.mjs costs` | `GET /v1/usage/costs` |
| `diagnose.mjs failures` | `GET /v1/jobs` |
| `diagnose.mjs decisions` | `GET /v1/routing/decisions` |
| `diagnose.mjs receipt` | `GET /v1/jobs/receipt` |
| `diagnose.mjs reset-route` | `DELETE /v1/routing/policies` (the only write) |

## Parameters

- `GET /v1/public/providers`: providers with `status`, and `sizes[]` with `vcpu`, `arch`, `memoryMb`, `listPriceMicroUsdPerMinute`.
- `GET /v1/workflows`: the last 30 days by repository, workflow and job: `runs`, `avgCpuPct`, `avgMemPct` (mean of each run's peak), `costMicroUsd`, `route.sizeClass` (xsmall 1, small 2, medium 4, large 8, xlarge 16 vCPU).
- `GET /v1/diagnostics/why|time|placement`: `githubRunId` (required, numeric), `githubJobId` (optional).
- `GET /v1/diagnostics/profile`: `runId` (a router run id, `run_...`, from the receipt's `jobs[].runs[].routerRunId`).
- `GET /v1/diagnostics/top`: `by` workflow | job | label | repo; `metric` minutes | cost | runs | p95 | queue_wait; `window` 7d | 30d; `limit`, `cursor`. Rows have `rank`, `repo`, `workflow`, `job`, `labels`, `value`, `runs`, `trend`. `unit` says what `value` is.
- `GET /v1/diagnostics/usage`: `groupBy` repo | workflow | job | label | day; `window`; `limit`, `cursor`. Answers `totals` and your `plan`.
- `GET /v1/diagnostics/time/repo`: `repo` (required, OWNER/NAME), `window`, `by` job | label. Rows have `wall` and each phase as `{ p50, p95, n }`.
- `GET /v1/usage/costs`: `groupBy` comma list of repo, workflow, job, provider, sizeClass; `from`, `to` as YYYY-MM-DD.
- `GET /v1/jobs`: `limit`. Each job has `status`, `conclusion`, `refusalCode`, `error`, `runId`, `githubJobId`.
- `GET /v1/routing/decisions`: `repo`, `limit`.
- `DELETE /v1/routing/policies`: `repo`, `workflow` (the workflow name, not its path), `job` (without the matrix suffix), `label` (comma list of the runs-on labels).

## Keys

Create a key on the dashboard API keys page. A key acts for the whole team and is shown once. Give each tool its own key and revoke it when done: https://ci-router.com/docs/api/keys. The scripts read `CI_ROUTER_API_KEY` only from the environment and refuse any API host outside ci-router.com (a local http server is allowed for testing).
