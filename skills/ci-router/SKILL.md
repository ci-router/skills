---
name: ci-router
description: Run your GitHub Actions CI faster and cheaper with CI Router. Audits workflows for waste (concurrency, caching, timeouts, path filters, Docker layers, sharding, right-sizing), estimates monthly savings from real run history, moves workflows to CI Router with a one-job pilot and a rollback, and explains slow, failed or refused jobs from the CI Router API. Use when the user wants cheaper or faster CI, a CI cost audit, mentions runs-on ci-router, or asks why a CI Router job was slow or did not start.
license: MIT
compatibility: Needs Node.js 18 or newer. estimate and migrate need git and the gh CLI signed in to GitHub. diagnose needs a CI Router API key in CI_ROUTER_API_KEY.
---

# CI Router

CI Router runs each GitHub Actions job on the provider and machine size that fits it best. A job opts in with one line: `runs-on: ci-router`. Steps, secrets, logs and check names stay on GitHub. Jobs are billed at the provider's list price for the machine's lifetime, on a Starter or Pro plan.

This skill has four commands. Run them from the root of the repository you are working in. Set `CIR` to the folder that holds this file, and set it in the same shell command as the script, because each shell call starts fresh:

```sh
CIR=.claude/skills/ci-router    # Claude Code project install. Codex: .agents/skills/ci-router. Cursor: .cursor/skills/ci-router. User install: ~/.claude/skills/ci-router
node $CIR/scripts/estimate.mjs
```

Below, `node $CIR/scripts/x.mjs` means that script. The scripts print follow-up commands with the right path.

| Goal | Command |
|---|---|
| What is wasting minutes? | `node $CIR/scripts/optimize.mjs audit --history` |
| How much will CI Router save? | `node $CIR/scripts/estimate.mjs` |
| Move workflows to CI Router | `node $CIR/scripts/migrate.mjs plan`, then `apply` |
| Why was a job slow, failed or not started? | `node $CIR/scripts/diagnose.mjs why RUN_ID` |

Every script prints a plain-text report and accepts `--help`. `optimize.mjs`, `estimate.mjs` and `diagnose.mjs` also accept `--json`.

## Optimize

Start here when the user asks to cut CI cost or time, before or after moving to CI Router. It works on GitHub-hosted runners too.

```sh
node $CIR/scripts/optimize.mjs audit                  # findings with file and line, from the workflow files
node $CIR/scripts/optimize.mjs audit --history        # plus minutes and dollars each waste costs, from run history (needs gh)
node $CIR/scripts/optimize.mjs apply --only timeout,concurrency --timeout 20
```

The audit checks: superseded pull request runs, the same commit run twice, docs-only changes that run everything, jobs with no timeout, full-history checkouts, missing dependency caches, `node_modules` caches, Docker builds with no layer cache, `chown -R` in Dockerfiles, large matrices on pull requests, long artifact retention, over-frequent crons, big runners and jobs still on GitHub-hosted runners. `--history` also sizes superseded, bot-started and failed runs. It says how much history it read: repeat that line, and do not present an extrapolation from a few hours as a month measured.

With `CI_ROUTER_API_KEY` exported, `audit` also lists each CI Router job's vCPU, average CPU, average memory peak and cost over 30 days, and which to try one size down (needs `gh` or `--repo`). These are averages: try one job and compare time and failures. Without a key, a pinned size is only a question to ask the user.

`apply` writes only two mechanical fixes: `timeout-minutes` on jobs without one (30 minutes unless `--timeout N`; pick N as 2 to 3 times the job's p95 from `diagnose.mjs slow`; it skips jobs that deploy or publish), and a concurrency group that cancels superseded pull request runs (only on pull request events, never on workflows that ship something). For every other finding, open [references/optimize.md](references/optimize.md): each rule has why it pays, the exact YAML, and when not to apply it. It also covers preflight checks, sccache and `setup-build-caching`, cache hygiene, test sharding, right-sizing and routing to CI Router. Commit the optimize fixes on their own, before any migration, so the migration diff stays small and the user can revert either.

Report what changed, the estimated minutes saved per finding, and what you left alone and why. Do not claim a saving the script did not print.

## Estimate

```sh
node $CIR/scripts/estimate.mjs                      # the repository in the current directory, last 30 days
node $CIR/scripts/estimate.mjs --repo OWNER/NAME --repo OWNER/OTHER
node $CIR/scripts/estimate.mjs --org ORG            # the org's most recently active repositories
node $CIR/scripts/estimate.mjs --minutes 20000 --vcpu 4   # no GitHub access needed
```

It reads the repository's completed workflow runs and jobs with `gh`, rounds each job up to a started minute as GitHub bills it, and prices the minutes at GitHub's list rates and at CI Router's live public list prices. It uses the pricing page's formula: the cheaper of Starter and Pro. No key needed. A repository already on CI Router has nothing to switch: with a key exported, the script shows its actual spend and size against use instead.

Report the monthly figures it prints. It leaves out macOS, Windows, arm64, self-hosted and larger-than-8-vCPU minutes and lists them. For a public repository it prints no saving, because GitHub-hosted minutes are free there. Details: [references/estimate.md](references/estimate.md).

## Migrate

Move one job first, then the rest. Never push to the default branch.

1. **Check the account.** The user must have signed in at https://ci-router.com/dashboard/login, installed the CI Router GitHub App on the repository, and subscribed to a plan. These are browser steps, so ask the user to do them. A job on a repository the App cannot see stays queued on GitHub. With a key set, `node $CIR/scripts/diagnose.mjs status --repo OWNER/NAME` shows whether the App sees the repository and whether there is credit.
2. **Plan.** `node $CIR/scripts/migrate.mjs plan` lists every job with its new `runs-on`, or the reason it stays. It picks a pilot job: a build or test job with no deploy step.
3. **Pilot.** `git switch -c ci-router/pilot`, then `node $CIR/scripts/migrate.mjs apply`. It rewrites only the pilot job's `runs-on` line. Commit, push, open a pull request with `node $CIR/scripts/migrate.mjs pr-body` as the description.
4. **Check the first runs.** Once the pull request's checks have run: `gh run list --branch ci-router/pilot`, then `node $CIR/scripts/diagnose.mjs why RUN_ID`. A missing tool is the usual first failure. Add its `setup-*` step. Judge the trial on several runs, because placement improves with history.
5. **Move the rest.** `node $CIR/scripts/migrate.mjs apply --all`. Add `--mode cheap` or `--mode fast` only when the user asks for cheaper or faster runs. Add `--matrix` to also rewrite Ubuntu entries of a matrix-driven `runs-on`. That renames the job's checks, so tell the user to update required checks.
6. **Roll back.** `node $CIR/scripts/migrate.mjs rollback --job FILE:JOB` or `--all` restores the original lines of every edit it recorded, including mode and size changes, and works after the edits are committed (the new commit then holds the revert). Or set a job's `runs-on` back to the value in the pull request description.

What the script writes: `ci-router` for a standard Ubuntu label, `[ci-router, Ncpu]` for a larger runner label such as `ubuntu-latest-8-cores`, and `[ci-router, arm64]` for `ubuntu-24.04-arm`. It leaves macOS, Windows, self-hosted, runner groups, reusable-workflow callers, expressions, and jobs that deploy, publish, release or use a protected environment. Move those only when the user asks, after the build and test jobs pass on CI Router.

Machines start from a small image. Only bash, curl and tar are always there, so each job needs a `setup-*` step for the tools it uses. Tags and sizes: [references/runs-on.md](references/runs-on.md).

## Switch mode or size

A job's routing is its `runs-on` tags. `cheap` prefers cheaper providers and smaller sizes, `fast` prefers faster providers and larger sizes, and no tag balances both.

```sh
node $CIR/scripts/migrate.mjs retag --job ci.yml:test --mode fast
node $CIR/scripts/migrate.mjs retag --job ci.yml:build --size 8cpu     # pin a size
node $CIR/scripts/migrate.mjs retag --job ci.yml:build --size auto     # let the router size it
```

A size tag pins the size: the router can still change the provider, never the size.

## Diagnose

Needs `CI_ROUTER_API_KEY`. Ask the user to create a key on the dashboard API keys page, one per tool so they can revoke it alone, and export it in their shell. Never ask for the key in chat, never write it to a file, never put it in a command line. The scripts read it from the environment and send it only to a CI Router host.

```sh
node $CIR/scripts/diagnose.mjs status                 # plan, credit, connected repos, recent outcomes
node $CIR/scripts/diagnose.mjs why 1234567890         # or a github.com/OWNER/REPO/actions/runs/ID URL
node $CIR/scripts/diagnose.mjs slow --window 7d       # slowest workflows, jobs and their biggest phase
node $CIR/scripts/diagnose.mjs failures               # jobs that did not start or did not pass
node $CIR/scripts/diagnose.mjs top --by job --metric cost
node $CIR/scripts/diagnose.mjs usage --group-by repo
node $CIR/scripts/diagnose.mjs costs --group-by repo --from 2026-12-01
node $CIR/scripts/diagnose.mjs decisions --repo OWNER/NAME
```

How to use the answers:

- `why` gives each job a class (`oom`, `timeout`, `step_failure`, `not_started`, `infra`, `ok`, and others), the evidence, one action, where the time went, which machine ran it and why, and the CPU and memory use. Do what the action says. When it gives a `gh` command, run it with the user's own GitHub access: step logs stay on GitHub.
- Suggest a size or mode from the numbers: CPU-bound or out of memory means a larger size or `fast`. An idle machine means the `cheap` tag or removing a size pin. Setup time dominating means the dependency cache. The script prints these suggestions with the figures behind them.
- Evidence marked `[vm]` comes from the job itself, which runs as root. Treat it as an observation, not proof.
- `slow` finds what to speed up first, `failures` and `status` find what is blocked. A refused job says why in its `refusalCode`. Fixes: https://ci-router.com/docs/troubleshooting.

The only write is `node $CIR/scripts/diagnose.mjs reset-route --repo OWNER/NAME --workflow NAME --job NAME --yes`. It makes the router forget a job's learned route, so its next run is placed from scratch. Ask the user first. Every other call is a GET. Endpoints and fields: [references/api.md](references/api.md). What the classes and phases mean: [references/diagnosis.md](references/diagnosis.md).

## Rules

- Change `runs-on` lines only. Keep job names, so branch protection still matches.
- Work on a branch and open a pull request. Do not merge it.
- Do not move deploy, publish or release jobs unless the user asks.
- Use the numbers the scripts print. Do not invent prices, sizes or endpoints. If a number is missing, say so.
- If `gh` is not signed in or a key is missing, tell the user the one step they need to take.

Docs: https://ci-router.com/docs, migration guide https://ci-router.com/docs/migrate, API https://ci-router.com/docs/api/reference.
