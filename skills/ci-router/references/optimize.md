# Optimize: make CI faster and cheaper

Run `node $CIR/scripts/optimize.mjs audit` for the findings, and `--history` for minutes saved from the repository's own runs. `apply --only timeout,concurrency` writes the two mechanical fixes. Each section below is one rule: why it pays, the exact change, and when to leave it alone.

Order of effort: remove runs that never needed to happen, then shorten the runs that remain, then pay less per minute. Stop when the bill is where the user wants it.

1. Never run: [concurrency](#concurrency), [duplicate-triggers](#duplicate-triggers), [paths](#paths), [bots](#bots), [schedule](#schedule)
2. Fail fast: [timeout](#timeout), [preflight](#preflight), [fail-fast](#fail-fast)
3. Do less per run: [checkout](#checkout), [cache](#cache), [cache-node-modules](#cache-node-modules), [build-caching](#build-caching), [cache-hygiene](#cache-hygiene), [docker-cache](#docker-cache), [docker-chown](#docker-chown), [matrix](#matrix), [split](#split), [sharding](#sharding), [artifact-retention](#artifact-retention)
4. Pay less per minute: [right-size](#right-size), [route](#route)
5. Keep it that way: [monitor](#monitor)

## concurrency

**Why.** Each push to a pull request starts a new run, and the older run keeps going although nobody reads its result. Agents and bots push often, so this waste scales with their volume.

```yaml
concurrency:
  group: ${{ github.workflow }}-${{ github.event.pull_request.number || github.ref }}
  cancel-in-progress: ${{ github.event_name == 'pull_request' }}
```

Put it at the top level of the workflow. The expression cancels only pull request runs, so pushes to the default branch always finish.

**Do not apply** to deploy, release or migration workflows: cancelling half a deploy is worse than finishing it. Give those their own group with `cancel-in-progress: false`. Do not rely on a cancelled job to save a cache: `actions/cache` saves only after a job succeeds.

## duplicate-triggers

**Why.** `on: [push, pull_request]` with no branch filter runs a pull request commit twice: once for the branch push and once for the pull request. The same commit is often tested a third time in the merge queue and again on the default branch.

```yaml
on:
  push:
    branches: [main]
  pull_request:
  merge_group:
```

Run the targeted suite on pull requests, the full matrix in the merge queue or on `main`.

**Do not apply** if the repository has no pull requests from the same repository (fork-only flow), or if `main` receives direct pushes that were never tested.

## paths

**Why.** A documentation change does not need the build, the tests or the image. The cheapest run is the one that never starts.

```yaml
on:
  pull_request:
    paths-ignore:
      - 'docs/**'
      - '**.md'
```

Include `.github/workflows/**` in a `paths` list when the filter is an allowlist, so editing the workflow still runs it. A commit message containing `[skip ci]` also skips push and pull request runs.

**Do not apply** at the workflow level if the workflow is a required status check: a skipped workflow leaves the check pending and blocks the merge. Use a gate job instead. The first job decides, and the last job always runs and is the required check:

```yaml
jobs:
  changes:
    runs-on: ubuntu-latest
    outputs:
      code: ${{ steps.filter.outputs.code }}
    steps:
      - uses: actions/checkout@v4
      - id: filter
        uses: dorny/paths-filter@v3
        with:
          filters: |
            code:
              - '!docs/**'
              - '!**.md'
  test:
    needs: changes
    if: needs.changes.outputs.code == 'true'
    runs-on: ci-router
    steps:
      - run: echo test
  gate:
    if: always()
    needs: [changes, test]
    runs-on: ubuntu-latest
    steps:
      - run: test "${{ contains(needs.*.result, 'failure') || contains(needs.*.result, 'cancelled') }}" = "false"
```

`dorny/paths-filter` is by Michal Dorner: https://github.com/dorny/paths-filter.

## bots

**Why.** Dependency bots rebase their branches whenever something merges, and every rebase starts CI. One team Depot describes spent a third of a workflow's cost on 36 Renovate branches. Coding agents open more pull requests and push more often than people do.

Renovate: set `"rebaseWhen": "conflicted"` in `renovate.json` so it rebases only when it must, and group updates. For bot and agent branches, run the fast targeted suite and keep the full matrix for the merge queue.

```yaml
jobs:
  full-matrix:
    if: github.event_name == 'merge_group' || github.actor != 'renovate[bot]'
```

**Do not apply** if the bot's branches are the only thing guarding security updates and the user wants every one fully tested before merge.

## schedule

**Why.** A cron that runs every few minutes on a repository with no changes pays for setup every time.

```yaml
on:
  schedule:
    - cron: '17 3 * * *'
```

Pick an odd minute: runs scheduled at the top of the hour queue behind everyone else's. Add `if: github.repository == 'OWNER/NAME'` so forks do not run it.

**Do not apply** to a monitor the user needs at that frequency. Then give it `[ci-router, cheap]` and a `timeout-minutes` of a few minutes.

## timeout

**Why.** The default job timeout is 6 hours. A hung job bills all of it. One team Depot describes went from about 5,000 cancelled minutes a month to about 55,000 because of hung jobs.

```yaml
jobs:
  test:
    runs-on: ci-router
    timeout-minutes: 20
```

Set it to 2 to 3 times the job's normal duration. `node $CIR/scripts/diagnose.mjs slow` shows each job's p95. `apply --only timeout --timeout 20` adds the line to every job without one, except jobs that deploy or publish: set those by hand.

**Do not apply** `timeout-minutes` to a job that calls a reusable workflow with `uses:`. GitHub does not accept it there. Set it inside the called workflow.

## preflight

**Why.** A failure you could catch in seconds is expensive when it shows up minutes into a large runner. Depot describes a broken package-mirror credential that failed half of an end-to-end suite five minutes in, on 32-CPU machines, for days.

```yaml
jobs:
  e2e:
    runs-on: ci-router
    steps:
      - name: Preflight
        run: curl --fail --silent --max-time 10 "$REGISTRY_URL/health" > /dev/null
```

Run lint and type checks first and make the expensive job depend on them with `needs: [lint]`.

**Do not apply** `needs` chains that make fast jobs wait for slow ones. Gate only the expensive job.

## fail-fast

**Why.** A failing run is the most expensive run: it is fixed and run again. In a matrix, `fail-fast: true` (the default) stops the other legs when one fails. `node $CIR/scripts/diagnose.mjs failures` lists the jobs that fail most.

```yaml
strategy:
  fail-fast: true
```

**Do not apply** when each leg's result matters on its own, such as a compatibility matrix where the user wants every failure at once.

## checkout

**Why.** `actions/checkout` fetches one commit by default, which is what most jobs need. `fetch-depth: 0` clones all history and slows every job, and on one team Depot describes checkout alone took 28% of job time.

```yaml
- uses: actions/checkout@v4
  with:
    fetch-depth: 1
    sparse-checkout: |
      src
      package.json
```

When a job needs history to compare against the base branch, fetch only that: `fetch-depth: 0` with `filter: blob:none` keeps the clone small.

**Do not apply** to jobs that run `git describe`, changelog tools, `nx affected`, `git diff` against the base, or semantic-release. The audit skips jobs that show such a step.

## cache

**Why.** Reinstalling dependencies on every run pays the download and the install each time. The setup actions cache the package manager's download store when you ask.

```yaml
- uses: actions/setup-node@v4
  with:
    node-version: 22
    cache: npm            # or pnpm, yarn
- uses: actions/setup-python@v5
  with:
    python-version: '3.13'
    cache: pip            # or poetry, pipenv
- uses: actions/setup-java@v4
  with:
    distribution: temurin
    java-version: 21
    cache: gradle         # or maven
```

`actions/setup-go` caches modules and the build cache by default. Other tools: `astral-sh/setup-uv` with `enable-cache: true`, `gradle/actions/setup-gradle`, `Swatinem/rust-cache` for Cargo (https://github.com/Swatinem/rust-cache), `ruby/setup-ruby` with `bundler-cache: true`.

On CI Router the cache speaks GitHub's cache protocol, so these steps work unchanged and need no extra setup. It has no price: https://ci-router.com/docs/cache.

**Do not apply** when no lockfile is committed: the key has nothing stable to hash and the setup action fails with "no file matched". For pnpm, install pnpm before `setup-node`, or the `cache: pnpm` step fails.

## cache-node-modules

**Why.** Restoring a `node_modules` tree that a different install produced is slower than a fresh install from a warm store, and it hides version drift. Cache the download store the package manager already knows how to reuse.

```yaml
- uses: actions/setup-node@v4
  with:
    node-version: 22
    cache: npm
- run: npm ci
```

**Do not apply** to monorepos that build `node_modules` with native addons on a single known OS and image. Measure first.

## build-caching

**Why.** Compilers redo identical work on every run. A compiler cache stores object files by content, so an unchanged file is never recompiled. For C, C++ and Rust, `lockyer-labs/setup-build-caching` installs sccache and wires it up in one line. It uses the Actions cache by default and can use S3-compatible storage such as Cloudflare R2 for higher rate limits. Credit: Daniel Lockyer, https://github.com/lockyer-labs/setup-build-caching.

```yaml
steps:
  - uses: actions/checkout@v4
  - uses: lockyer-labs/setup-build-caching@v0.1.1
  - run: cargo build --locked
```

For CMake add `with: cmake-launcher: true`. To let only the default branch write to the cache, pass `read-only: ${{ github.ref != 'refs/heads/main' }}`. Without the action: `mozilla-actions/sccache-action` with `RUSTC_WRAPPER=sccache`, or `ccache` with `hendrikmuhs/ccache-action`.

**Do not apply** to a build that is already fast, or one whose output is not deterministic (embedded timestamps or absolute paths defeat the cache). Check the hit rate in the job summary after the second run.

## cache-hygiene

**Why.** Caches fail in two quiet ways. They stop hitting because an input changes on every run: a timestamp, an absolute path or an unpinned tool version. Or they grow without bound: Depot describes a matrix change that made every shard write its own copy of the same compiled Go output and took a cache from 20 TB to over 60 TB.

- Hash lockfiles in the key: `key: deps-${{ runner.os }}-${{ hashFiles('**/package-lock.json') }}`. Never put the date or run id in a key.
- Compile once, share with the shards: build in one job, pass the output with `actions/upload-artifact` or a cache keyed by commit.
- Let pull requests read but not write: restore with `actions/cache/restore` and save with `actions/cache/save` only on the default branch.
- Check that the cache hits. A step log that says "Cache not found" on every run is a bug in the key.

GitHub removes entries not used for 7 days and caps a repository at 10 GB by default. A workflow that runs weekly or less often starts cold.

## docker-cache

**Why.** `docker build` on a fresh runner starts with an empty layer cache, so every layer rebuilds. Depot reports image builds as the biggest single cost line it finds, often on very large runners that sit mostly idle waiting for pulls and exports.

```yaml
- uses: docker/setup-buildx-action@v3
- uses: docker/build-push-action@v6
  with:
    context: .
    push: false
    cache-from: type=gha
    cache-to: type=gha,mode=max
```

Order the Dockerfile so the dependency install comes before `COPY . .`, and add a `.dockerignore`. Build an image once per run and reuse it in the jobs that need it instead of building it in each. When the build still waits on pulls, move it to a builder that keeps its layer cache between runs, and drop the runner to 2 or 4 CPUs. CI Router Volumes keep a saved disk between runs for this: https://ci-router.com/docs/volumes.

**Do not apply** `mode=max` when the cache quota is tight: it stores every intermediate layer.

## docker-chown

**Why.** `RUN chown -R` or `chmod -R` rewrites every file it touches into a new layer. Depot describes one that took 20 minutes of every build and added a 20 GB layer.

```dockerfile
COPY --chown=app:app . /app
```

Set ownership where the files are created, in the same `RUN`, or with `COPY --chown`.

**Do not apply** when the tree is a few files. The cost is the size of the tree.

## matrix

**Why.** Every matrix leg pays for setup and for its machine. A pull request needs a signal, not the full compatibility grid.

```yaml
strategy:
  matrix:
    node: ${{ github.event_name == 'pull_request' && fromJSON('[22]') || fromJSON('[20, 22, 24]') }}
```

Test the oldest and the newest supported versions, and run the full grid on a schedule, in the merge queue, or on `main`. Drop legs the project does not promise to support.

**Do not apply** to libraries whose users run every listed version, unless the full grid runs before release.

## split

**Why.** Independent checks (lint, type check, unit tests, build) run in parallel when they are separate jobs, so the run takes as long as the slowest one. Merge the opposite case: many tiny jobs that each start a machine and run for under a minute pay the start up each time.

```yaml
jobs:
  lint:      { runs-on: ci-router, steps: [ ... ] }
  typecheck: { runs-on: ci-router, steps: [ ... ] }
  test:      { runs-on: ci-router, steps: [ ... ] }
```

Use `needs` only for a real data dependency.

**Do not apply** splitting when setup (install, build) dominates each job: you pay it once per job. Share it with a cache or an artifact first.

## sharding

**Why.** Sharding shortens wall-clock time. It does not shrink the bill, because every shard pays setup again. Cut setup before adding shards. Prefer parallel workers on one larger machine (`pytest -n auto`, `jest --maxWorkers`, `go test -p`): the price per minute rises roughly with vCPU, so a CPU-bound job that halves its time on twice the cores costs about the same and finishes sooner.

```yaml
strategy:
  matrix:
    shard: [1, 2, 3, 4]
steps:
  - run: npx playwright test --shard=${{ matrix.shard }}/4
```

Build once and share the artifact with the shards.

**Do not apply** to a suite under about 5 minutes. Check with `node $CIR/scripts/diagnose.mjs why RUN_ID` that the steps are CPU-bound before adding shards or cores.

## artifact-retention

**Why.** Artifacts default to 90 days of storage. Most are read once, in the same run.

```yaml
- uses: actions/upload-artifact@v4
  with:
    name: report
    path: report/
    retention-days: 3
```

To pass data between jobs of one run, a cache or an artifact with a short retention both work.

**Do not apply** to release artifacts that people download later.

## right-size

**Why.** A runner gets bigger after an out-of-memory error or a timeout, the cause is fixed later, and nobody lowers it again. Depot suggests benchmarking a smaller runner when average CPU is 10% or less.

On CI Router, export `CI_ROUTER_API_KEY` and run `node $CIR/scripts/optimize.mjs audit` for every job's size against its use. For one run, `node $CIR/scripts/diagnose.mjs why RUN_ID` prints CPU average and peak, memory peak and a suggestion. The router also sizes jobs itself: it moves a job up after an out-of-memory kill or a full disk, and down when a trial shows a smaller size is not slower. A size tag turns that off for the job.

```sh
node $CIR/scripts/migrate.mjs retag --job ci.yml:build --size auto   # let the router size it
node $CIR/scripts/migrate.mjs retag --job ci.yml:build --mode cheap  # prefer cheaper providers and smaller sizes
node $CIR/scripts/migrate.mjs retag --job ci.yml:build --size 8cpu   # pin when the job needs it from its first run
```

**Do not apply** to a job that is CPU-bound and on the critical path: there a larger size shortens the run at about the same cost per CPU-minute.

## route

**Why.** The same job costs less on a cheaper provider and can finish sooner on a faster one. CI Router picks the provider and size per job from price, speed and availability, and learns from every run.

```yaml
runs-on: ci-router            # balance cost and speed
runs-on: [ci-router, cheap]   # prefer cost
runs-on: [ci-router, fast]    # prefer speed
runs-on: [ci-router, 8cpu]    # pin a size
```

Estimate first with `node $CIR/scripts/estimate.mjs`, then move one job with `node $CIR/scripts/migrate.mjs apply`. See the Migrate section of SKILL.md.

**Do not apply** to jobs that need macOS, Windows, GPU or a self-hosted network, or to deploy jobs before the build and test jobs have run on CI Router.

## monitor

**Why.** Most waste comes from workflows nobody looked at again. Depot's advice: audit on a schedule, not after the bill arrives.

```sh
node $CIR/scripts/diagnose.mjs top --by workflow --metric cost --window 30d
node $CIR/scripts/diagnose.mjs top --by job --metric queue_wait
node $CIR/scripts/diagnose.mjs usage --group-by repo
node $CIR/scripts/diagnose.mjs failures
```

Look at the trend column for any workflow that went up, and at queue wait for jobs that spend their time waiting. Re-run `node $CIR/scripts/optimize.mjs audit --history` after each change to confirm the saving.

## Sources

Techniques here come from public guidance. The text and the YAML are written for this skill.

- Depot, "Reducing the cost of CI": https://x.com/depotdev/status/2122413023696654582
- Daniel Lockyer, `lockyer-labs/setup-build-caching`: https://github.com/lockyer-labs/setup-build-caching and https://x.com/DanielLockyer/status/2130327368665530601
- GitHub Docs: workflow syntax (`concurrency`, `paths`, `timeout-minutes`), dependency caching, `actions/checkout`, Docker `build-push-action` cache backends
- Apache Infrastructure, "Optimizing GitHub Actions workflows": https://infra.apache.org/github-actions-optimization.html
- StarSling, GitHub Actions best practices: https://starsling.dev/best-practices/github-actions
- Other agent skills for the same job, worth reading: `github/awesome-copilot` github-actions-efficiency, `pedronauck/skills` ci-speedup, `mizchi/skills` actions-ci-tuning, `takazudo/claude-resources` gh-actions-wisdom
- `dorny/paths-filter`: https://github.com/dorny/paths-filter, `Swatinem/rust-cache`: https://github.com/Swatinem/rust-cache
