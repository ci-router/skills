# CI Router skills

Run your GitHub Actions CI faster and cheaper with [CI Router](https://ci-router.com). One skill, for Claude Code, Codex, Cursor and any agent that reads the [Agent Skills](https://agentskills.io) format.

Ask your agent: "audit our CI", "how much would CI Router save us", "move our workflows to CI Router", or "why was this job slow".

## What it does

| | Command | Does |
|---|---|---|
| Optimize | `optimize.mjs audit` | Finds waste in your workflows: no concurrency cancel, no timeouts, missing caches, Docker builds with no layer cache, full-history checkouts, docs-only runs, oversized matrices. With `--history` it sizes each one in minutes and dollars from your run history. `apply` writes two mechanical fixes (timeouts, concurrency). |
| Estimate | `estimate.mjs` | Your monthly bill on GitHub-hosted runners against CI Router, from your repository's real runs and live public prices. |
| Migrate | `migrate.mjs` | Rewrites `runs-on` to `ci-router` with the right size and arch tags. Moves one pilot job first, skips deploy jobs, and rolls back with one command. Switches a job to `cheap` or `fast` later. |
| Diagnose | `diagnose.mjs` | Explains slow, failed or refused jobs from the CI Router API: where the time went, why the job got its machine, CPU and memory use, and the size or mode to try. |

[references/optimize.md](skills/ci-router/references/optimize.md) holds 22 CI cost and speed techniques, each with the reason, the exact YAML change and when not to use it.

## Install

### Claude Code

Plugin marketplace:

```
/plugin marketplace add ci-router/skills
/plugin install ci-router@ci-router
```

Or copy the skill into a project (`.claude/skills/`) or your user folder (`~/.claude/skills/`):

```sh
git clone --depth 1 https://github.com/ci-router/skills /tmp/ci-router-skills
cp -r /tmp/ci-router-skills/skills/ci-router .claude/skills/
```

### Codex

Ask Codex to install it with the skill installer:

```
$skill-installer install https://github.com/ci-router/skills/tree/main/skills/ci-router
```

Or copy the folder to `.agents/skills/` in a repository, or `~/.agents/skills/` for every repository.

### Cursor

Copy `skills/ci-router` to `.cursor/skills/` in your project, or `~/.cursor/skills/` for every project.

### Any agent

The [skills CLI](https://github.com/vercel-labs/skills) installs into every agent it finds:

```sh
npx skills add ci-router/skills
```

An agent that does not read skills can follow [skills/ci-router/SKILL.md](skills/ci-router/SKILL.md) as a plain instruction file.

## Requirements

- Node.js 18 or newer. The scripts have no dependencies.
- `git` and the [GitHub CLI](https://cli.github.com), signed in, for `optimize`, `estimate` and `migrate`.
- For `diagnose`, a CI Router API key in `CI_ROUTER_API_KEY`. Create one on the dashboard API keys page and give it to the agent through your shell environment only. The scripts never print it, never write it to a file, and send it only to `*.ci-router.com`.
- To run jobs on CI Router: sign in at [ci-router.com](https://ci-router.com), install the GitHub App on the repository, and pick a plan. [Quickstart](https://ci-router.com/docs/quickstart).

## Try it without an account

```sh
node skills/ci-router/scripts/optimize.mjs audit --dir /path/to/repo
node skills/ci-router/scripts/estimate.mjs --repo OWNER/NAME
node skills/ci-router/scripts/migrate.mjs plan --dir /path/to/repo
```

None of these writes anything or needs a key. `migrate.mjs apply` and `optimize.mjs apply` edit workflow files in your checkout and never commit, push or open a pull request.

## Test

```sh
npm test
```

## Links

- [Move your workflows](https://ci-router.com/docs/migrate), [the runs-on line](https://ci-router.com/docs/runs-on), [API reference](https://ci-router.com/docs/api/reference)
- Sources for the optimization techniques are credited in [references/optimize.md](skills/ci-router/references/optimize.md#sources).

## License

MIT
