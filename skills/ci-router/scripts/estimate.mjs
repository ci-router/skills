#!/usr/bin/env node
/**
 * Estimate the monthly cost of a repository's GitHub Actions jobs on GitHub-hosted runners and on CI Router.
 * Reads the repository's real run history with the `gh` CLI and the live public list prices from
 * GET /v1/public/providers (no key). Prices the same way as the pricing page estimator.
 *
 *   node estimate.mjs [--repo OWNER/NAME ...] [--org ORG] [--days 30] [--max-runs 300] [--json]
 *   node estimate.mjs --minutes 20000 --vcpu 4
 */
import { get } from './lib/api.mjs';
import { int, number, oneOf, parseArgs, run, UsageError } from './lib/args.mjs';
import { ESTIMATOR_VCPUS, estimate, GITHUB_HOSTED_RATES, GITHUB_PRICING_URL, planPriceCents, routerRatesFromCatalog } from './lib/estimator.mjs';
import { centsToDollars, num, out, safe, table } from './lib/format.mjs';
import { collectRuns, currentRepo, gh, pool } from './lib/github.mjs';

const HELP = `Estimate monthly cost on CI Router against GitHub-hosted runners.

  node estimate.mjs [--repo OWNER/NAME ...] [--org ORG] [--days 30] [--max-runs 300] [--time-factor 1] [--json]
  node estimate.mjs --minutes 20000 --vcpu 4          (no GitHub access: the pricing page calculator)

With no --repo the repository of the current directory is used. Needs the gh CLI, signed in, for the
repository modes. Public list prices only; no CI Router key.`;

/** The sampled GitHub-hosted minutes of one repository, split by what CI Router prices. */
async function collectRepo(repo, { days, maxRuns }) {
  const { info, totalRuns, scale, sampled, runs } = await collectRuns(repo, { days, maxRuns });
  const totals = { priced: { 2: 0, 4: 0, 8: 0 }, ciRouter: 0, macos: 0, windows: 0, arm: 0, selfHosted: 0, larger: 0, other: 0 };
  let jobCount = 0;
  for (const r of runs) {
    for (const job of r.jobs) {
      jobCount++;
      if (job.kind === 'priced') totals.priced[job.vcpu] += job.minutes;
      else totals[job.kind] += job.minutes;
    }
  }
  const scaled = (n) => Math.round(n * scale);
  return {
    repo,
    private: Boolean(info.private),
    runs: totalRuns,
    sampledRuns: sampled,
    sampledJobs: jobCount,
    days,
    priced: Object.fromEntries(ESTIMATOR_VCPUS.map((v) => [v, scaled(totals.priced[v])])),
    notPriced: {
      alreadyOnCiRouter: scaled(totals.ciRouter),
      macos: scaled(totals.macos),
      windows: scaled(totals.windows),
      arm64: scaled(totals.arm),
      selfHosted: scaled(totals.selfHosted),
      largerThan8cpu: scaled(totals.larger),
      other: scaled(totals.other),
    },
  };
}

async function orgRepos(org, { days, limit }) {
  const since = Date.now() - days * 86_400_000;
  const repos = await gh(['api', `orgs/${org}/repos?per_page=100&type=all&sort=pushed&direction=desc`]);
  return repos.filter((r) => !r.archived && !r.fork && Date.parse(r.pushed_at) >= since).slice(0, limit).map((r) => r.full_name);
}

const REPO = /^[A-Za-z0-9._-]{1,100}\/[A-Za-z0-9._-]{1,100}$/;
const ORG = /^[A-Za-z0-9-]{1,39}$/;

async function main() {
  const { flags } = parseArgs(process.argv.slice(2), { booleans: ['json', 'help'], repeatable: ['repo'] });
  if (flags.help) return out(HELP);
  const days = int('days', flags.days, { min: 1, max: 90 }) ?? 30;
  const maxRuns = int('max-runs', flags['max-runs'], { min: 10, max: 1000 }) ?? 300;
  const timeFactor = number('time-factor', flags['time-factor'], { min: 0.05, max: 5 }) ?? 1;

  const catalog = await get('/v1/public/providers', undefined, { auth: false });
  const routerRates = routerRatesFromCatalog(catalog);

  let repos = [];
  let manual = null;
  if (flags.minutes !== undefined) {
    const minutes = int('minutes', flags.minutes, { min: 1, max: 10_000_000 });
    const vcpu = Number(oneOf('vcpu', flags.vcpu ?? '4', ESTIMATOR_VCPUS.map(String)));
    manual = { minutesByVcpu: { 2: 0, 4: 0, 8: 0, [vcpu]: minutes }, vcpu };
  } else {
    const named = flags.repo ?? [];
    for (const r of named) if (!REPO.test(r)) throw new UsageError(`--repo must look like OWNER/NAME, got ${safe(r)}`);
    if (flags.org !== undefined && !ORG.test(flags.org)) throw new UsageError('--org must be a GitHub organization login');
    repos = [...named];
    if (flags.org) repos.push(...(await orgRepos(flags.org, { days, limit: int('max-repos', flags['max-repos'], { min: 1, max: 50 }) ?? 20 })));
    if (!repos.length) repos = [await currentRepo()];
  }

  const collected = manual ? [] : await pool(repos, 2, (repo) => collectRepo(repo, { days, maxRuns }));
  const privateRepos = collected.filter((c) => c.private);
  const publicRepos = collected.filter((c) => !c.private);
  const monthly = (n) => Math.round((n * 30) / days);
  const minutesByVcpu = manual
    ? manual.minutesByVcpu
    : Object.fromEntries(ESTIMATOR_VCPUS.map((v) => [v, monthly(privateRepos.reduce((sum, c) => sum + c.priced[v], 0))]));
  const totalMinutes = ESTIMATOR_VCPUS.reduce((sum, v) => sum + minutesByVcpu[v], 0);
  const result = totalMinutes > 0 ? estimate({ minutesByVcpu, routerRates, timeFactor }) : null;

  const blended = result && totalMinutes > 0 ? result.github.totalCents / totalMinutes : 0;
  const breakEven = result && !result.multiplier && blended > 0 ? Math.ceil(planPriceCents('starter') / blended) : null;
  const report = {
    window: manual ? 'monthly minutes given' : `last ${days} days, scaled to 30 days`,
    timeFactor,
    pricesCheckedOn: Object.values(GITHUB_HOSTED_RATES).map((r) => r.verifiedOn).sort()[0],
    ratesMicroUsdPerMinute: Object.fromEntries(ESTIMATOR_VCPUS.map((v) => [v, { github: GITHUB_HOSTED_RATES[v].microUsdPerMinute, ciRouter: routerRates[v] }])),
    minutesByVcpu,
    estimate: result,
    repos: collected,
  };
  if (flags.json) return out(JSON.stringify(report, null, 2));

  if (manual) out(`Estimate for ${num(manual.minutesByVcpu[manual.vcpu])} GitHub-hosted minutes a month at ${manual.vcpu} vCPU`);
  else out(`CI Router estimate, ${window_(days)}`);
  out();
  for (const c of collected) {
    out(`${c.repo} (${c.private ? 'private' : 'public'}): ${num(c.runs)} runs, sampled ${num(c.sampledRuns)} runs and ${num(c.sampledJobs)} jobs`);
  }
  if (collected.length) out();
  if (publicRepos.length) {
    out(`Skipped ${publicRepos.map((c) => c.repo).join(', ')}: GitHub-hosted standard runners are free on public repositories, so there is no bill to lower. CI Router bills every job it runs; the gain there is run time.`);
    out();
  }
  if (!result) {
    out('No priced GitHub-hosted Linux minutes found. Nothing to compare.');
  } else {
    out(
      table(
        ['Runner size', 'GitHub-hosted min/mo', 'GitHub $/min', 'CI Router $/min'],
        ESTIMATOR_VCPUS.filter((v) => minutesByVcpu[v] > 0).map((v) => [
          `${v} vCPU`,
          num(minutesByVcpu[v]),
          `$${GITHUB_HOSTED_RATES[v].microUsdPerMinute / 1e6}`,
          `$${+(routerRates[v] / 1e6).toPrecision(3)}`,
        ]),
      ),
    );
    out();
    out(`GitHub-hosted     ${centsToDollars(result.github.totalCents)} a month`);
    out(`CI Router         ${centsToDollars(result.router.totalCents)} a month (${result.router.plan === 'pro' ? 'Pro' : 'Starter'} plan: ${centsToDollars(result.router.computeCents)} of compute${result.router.feeCents ? `, ${centsToDollars(result.router.feeCents)} service fee` : ''})`);
    if (result.multiplier) out(`You keep          ${centsToDollars(result.savedCents)} a month, ${result.multiplier >= 10 ? Math.floor(result.multiplier) : (Math.floor(result.multiplier * 10) / 10).toFixed(1)}x cheaper`);
    else out(`At this volume the ${result.router.plan === 'pro' ? 'Pro' : 'Starter'} plan price (${centsToDollars(result.router.totalCents)}) is above the GitHub-hosted bill, so there is no monthly saving yet. The gain is run time: move the slowest jobs first.${breakEven ? ` The bill drops below GitHub's from about ${num(breakEven)} GitHub-hosted minutes a month.` : ''}`);
  }
  const np = collected.reduce((acc, c) => {
    for (const [k, v] of Object.entries(c.notPriced)) acc[k] = (acc[k] ?? 0) + v;
    return acc;
  }, {});
  const left = Object.entries(np).filter(([, v]) => v > 0);
  if (left.length) {
    out();
    out(`Not in the estimate (minutes in the window): ${left.map(([k, v]) => `${k} ${num(v)}`).join(', ')}.`);
  }
  out();
  out(`Method: GitHub-hosted minutes from completed runs (each job rounded up to a started minute) at GitHub's list rates (${GITHUB_PRICING_URL}), against CI Router's live list prices (GET /v1/public/providers) on the cheaper of Starter and Pro. Time factor ${timeFactor}${timeFactor === 1 ? ': jobs take as long as on GitHub-hosted. ' : '. '}Public prices only, checked ${report.pricesCheckedOn}.`);
  if (minutesByVcpu[4] > 0)
    out(`For 4 vCPU, https://ci-router.com/pricing?minutes=${minutesByVcpu[4]}&vcpu=4 applies the job-time ratio measured in the published benchmarks.`);
}

const window_ = (days) => `last ${days} days${days === 30 ? '' : ', scaled to 30 days'}`;

await run(main);
