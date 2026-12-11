# Reading a diagnosis

`node $CIR/scripts/diagnose.mjs why RUN_ID` joins five answers: what happened (`why`), where the time went (`time`), why the job got its machine (`placement`), how much CPU, memory and disk it used (`profile`) and what it cost (`receipt`). Only jobs that ran on CI Router are covered.

## Classes and actions

`class` says what happened. `action.code` is the stable code to branch on.

| Class | Meaning | Action |
|---|---|---|
| `ok` | The job passed | none |
| `not_started` | Refused, held or failed before a runner ran it | one of `subscribe`, `top_up`, `fix_billing`, `allow_public_repo`, `link_installation`, `contact_support`, `wait_and_retry` |
| `in_progress` | Still queued or running | `wait` |
| `cancelled` | Cancelled on GitHub, skipped, or a provider quota refusal that is not billed | none |
| `oom` | Out of memory | `raise_size`: the next run is placed one size up, or write a size tag |
| `disk_full` | Out of disk | `raise_size` or `free_disk` |
| `timeout` | CPU timeout or the runtime cap | `raise_size`, or `runtime_cap_reached` |
| `hang` | Timed out with the CPU mostly idle | `investigate_hang`: read the failing step with `gh run view --log-failed` |
| `step_failure` | A step failed | `fix_step`: read the step's log with `gh run view RUN_ID --log-failed` |
| `infra` | The machine failed to start, lost contact or crashed | `rerun`: `gh run rerun RUN_ID --failed`. The router moves later runs away from that route |
| `unknown` | The VM outcome has not arrived, or no rule matched | `wait` or `rerun` |

Evidence items carry a `source`: `github`, `router` or `vm`. `vm` values are the job's own report and the job runs as root, so treat them as observations.

## Phases

A job's wall time splits into `queue_wait` (GitHub created the job until the router placed it, including admission and held waits), `provision` (provider create call until the wrapper starts), `runner_start` (the runner connecting to GitHub), `setup` (checkout, toolchains, cache restore), `steps` (the job's own commands) and `post`. A phase that cannot be measured is `null`.

## Suggestion thresholds

`diagnose.mjs` turns the numbers into suggestions with fixed thresholds, so the same numbers always give the same advice:

| Signal | Suggestion |
|---|---|
| `queue_wait` at least 25% of wall time and 20 s | Check `status` for refused jobs or low credit. Mode `fast` prefers faster providers |
| `provision` plus `runner_start` at least 35% and 20 s | Merge short jobs that run back to back |
| `setup` at least 30% and 30 s | Turn on the dependency cache and the `cache:` input of the setup actions |
| `steps` at least 55% and memory peak 90% or more | Raise the size |
| `steps` at least 55% and CPU average 75% or more | CPU-bound: a bigger size or `fast` |
| `steps` at least 55%, CPU average under 35% and memory peak under 60% | Idle machine: `cheap`, remove a size pin, or split independent steps |

Sizes step 1, 2, 4, 8, 16 vCPU. The suggestion names the next size up.

## Placement reasons

`placement.reason.code` explains the machine. Common ones: `first_run_default` (no history yet), `size_floor`, `objective_cost` and `objective_speed` (the mode), `learned_from_memory`, `learned_from_disk`, `learned_from_cpu` and `learned_from_usage` (the router resized from measurements), `slower_than_before`, `host_contention_moved`, `slow_start_moved`, `provider_errors_moved` and `provider_unavailable_failover` (it moved away from a provider), `trial`, `trial_confirmed`, `trial_reverted` (a smaller size is being tried), `route_kept`, `reset_by_user`.

## Refused jobs

A job the router did not place has a `refusalCode`, such as `subscription_required`, `insufficient_credits`, `auto_topup_pending`, `billing_suspended`, `public_repo_policy` or `invalid_runs_on`. Nothing is billed for a job that never started. The fix for each code is on https://ci-router.com/docs/troubleshooting. Credit and plan problems need a team owner on the Billing page.

## Common first-run failures

| Log line | Fix |
|---|---|
| `Cannot connect to the Docker daemon` | Allow a provider with Docker (https://ci-router.com/docs/providers) or keep the job on GitHub |
| `/dev/kvm: No such file or directory` | Add the `kvm` capability tag, or keep the job on GitHub-hosted runners |
| `No space left on device` | A larger size tag, such as `[ci-router, 8cpu]`, or clean up in the job |
| `xyz: command not found` for a preinstalled tool | Add its `setup-*` step: https://ci-router.com/docs/runners/tools |
| `Version X was not found in the local cache` | Add the `actions/setup-*` step before it |
| `Exec format error` | Add the `arm64` tag |
