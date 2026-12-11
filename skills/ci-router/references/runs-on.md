# The runs-on line

A job runs on CI Router when its `runs-on` is `ci-router`. That label is enough: CI Router picks the provider and the size. Steps, secrets, logs and check names stay on GitHub. Source: https://ci-router.com/docs/runs-on.

## Tags

Tags go next to `ci-router` in a list. A job takes at most one tag from each group.

| Group | Tags | Without a tag |
|---|---|---|
| Architecture | `arm64` | x64 |
| Routing | `cheap` prefers cheaper providers and smaller sizes. `fast` prefers faster providers and larger sizes | auto: the router balances cost and speed |
| Size | `1cpu`, `2cpu`, `4cpu`, `8cpu`, `16cpu`. The job always runs on that size | the router picks the size |

```yaml
runs-on: ci-router                     # the router picks provider and size
runs-on: [ci-router, arm64]            # an arm job
runs-on: [ci-router, fast, 4cpu]       # faster providers, pinned to 4 vCPU
```

There is no `auto` tag: write nothing. `eco` is the old name of `cheap` and still works. Tags are not case sensitive and their order does not matter.

**Capability tags** ask for something the workflow cannot show: `kvm`, `nested-kvm`, `tun`, `systemd`, `zfs`, `memory-16gib`, `free-disk-30gib`. Write each once. A job runs only on a machine checked for every tag, or it is refused and nothing is billed.

## Refused

CI Router does not place a job whose `runs-on` has another label next to `ci-router`, two tags from one group, or `ci-router` twice. It posts a failed check and the GitHub job stays queued. Platform labels such as `macos-latest`, `windows-latest` or `gpu` next to `ci-router` are refused. CI Router runs Linux. Docker is never a tag: CI Router reads it from the workflow.

## What to keep where it is

- Jobs on macOS, Windows, GPU or self-hosted runners.
- Jobs that depend on Ubuntu 22.04. Machines run Ubuntu 24.04 on most providers.
- Jobs that deploy, publish, release or sign. Move them after the build and test jobs pass on CI Router.
- Jobs that call a reusable workflow with `uses:`. The called workflow sets its own runner.
- Jobs that need something no allowed machine offers, such as KVM on a provider without it.

## Machines and tools

Machines start from a small image, Ubuntu 24.04 on most providers. Only bash, curl and tar are always present. Add a `setup-*` step for each tool a job uses: https://ci-router.com/docs/runners/tools. Runner machines and what each provider offers: https://ci-router.com/docs/runners.

## Branch protection

Branch protection matches required checks by job name. Keep job names unchanged. A matrix job's check name includes the matrix value, so rewriting a matrix entry from `ubuntu-latest` to `ci-router` renames its checks.

## Roll back

Set the job's `runs-on` back to its old value, such as `ubuntu-latest`, and push. The next run uses the previous runner. To stop CI Router in a repository, remove it from the GitHub App's repositories on GitHub.
