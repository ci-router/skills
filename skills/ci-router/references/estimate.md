# How the estimate works

`node $CIR/scripts/estimate.mjs` follows the arithmetic of the pricing page estimator (https://ci-router.com/pricing).

```
GitHub-hosted = minutes x GitHub's list rate per minute
CI Router     = minutes x time factor x CI Router's list price per minute
total         = the cheaper of Starter and Pro for that compute
```

- **Minutes** come from the repository's completed workflow runs of the last 30 days (`--days` 1 to 90, scaled to 30). Up to 10,000 runs are listed, newest first (`--max-list`); if that does not reach back the whole window, the figures are scaled from the time the list does cover, and the script says so. Jobs are read for up to 300 runs spread evenly over the list (`--max-runs`). Each job is rounded up to a started minute, as GitHub bills it; skipped jobs cost nothing.
- **GitHub-hosted** means the job ran on GitHub's own runner. CI Router and self-hosted jobs are not priced.
- **GitHub list rates** per minute, Linux x64: 2 vCPU $0.006, 4 vCPU $0.012, 8 vCPU $0.022. Source: https://docs.github.com/en/billing/reference/actions-runner-pricing.
- **CI Router prices** are the cheapest live list price per size among the providers that are up, from `GET /v1/public/providers`. Jobs are charged at the provider's list price with no markup.
- **Plans**: Starter is $25 a month ($20 of compute plus a $5 fee). Pro is $120 a month ($100 of compute plus a $20 fee). Compute beyond what the plan includes is bought at the plan's fee rate. The estimate picks the cheaper plan.
- **Time factor** defaults to 1: the job takes as long as on GitHub-hosted. `--time-factor 0.8` models jobs that run 20% shorter. At 4 vCPU the pricing page applies the ratio measured in the published benchmarks (https://ci-router.com/benchmarks), so use its figure for 4 vCPU.

## What is left out

- macOS, Windows, arm64 and self-hosted minutes, and runners above 8 vCPU. They are printed as "not in the estimate".
- Public repositories. GitHub-hosted standard runners are free there, and CI Router bills every job it runs, so the script prints no saving. The gain is run time.
- Job retries beyond the latest attempt of each run, caches and artifacts.

The estimate is a sample, not a forecast. It uses public prices only.
