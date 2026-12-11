#!/usr/bin/env node
/**
 * Explain slow or failing CI Router jobs from the public API. Needs CI_ROUTER_API_KEY in the environment.
 * Every call is a GET except reset-route (DELETE, only with --yes).
 *
 *   node diagnose.mjs status [--repo OWNER/NAME]
 *   node diagnose.mjs why RUN_ID_OR_URL [--job JOB_ID]
 *   node diagnose.mjs slow [--repo OWNER/NAME] [--window 7d|30d] [--limit 5]
 *   node diagnose.mjs top [--by workflow|job|label|repo] [--metric minutes|cost|runs|p95|queue_wait] [--window 7d|30d]
 *   node diagnose.mjs usage [--group-by repo|workflow|job|label|day] [--window 7d|30d]
 *   node diagnose.mjs costs [--group-by repo,workflow,job,provider,sizeClass] [--from YYYY-MM-DD] [--to YYYY-MM-DD]
 *   node diagnose.mjs failures [--limit 100]
 *   node diagnose.mjs decisions [--repo OWNER/NAME] [--limit 20]
 *   node diagnose.mjs receipt RUN_ID_OR_URL
 *   node diagnose.mjs reset-route --repo OWNER/NAME --workflow NAME --job NAME --yes
 *
 * Add --json to print the raw API answers instead of the summary.
 */
import { get, call } from './lib/api.mjs';
import { adviseJob, adviseRow, largestPhase } from './lib/advice.mjs';
import { int, oneOf, parseArgs, run, UsageError } from './lib/args.mjs';
import { dollars, hint, num, out, pct, safe, sec, table } from './lib/format.mjs';

const HELP = `Explain slow or failing CI Router jobs. Reads CI_ROUTER_API_KEY from the environment.

  status [--repo OWNER/NAME]     team, plan, balance, connected repositories, recent job outcomes
  why RUN_ID_OR_URL [--job ID]   what happened to each job of a run, where its time went, why it got its machine, next steps
  slow [--repo O/N] [--window]   the slowest workflows and jobs, with the phase that costs the most time
  top [--by --metric --window]   biggest workflows, jobs, labels or repositories by minutes, cost, runs, p95 or queue wait
  usage [--group-by --window]    runs, minutes and spend with your plan
  costs [--group-by --from --to] what you were charged per day
  failures [--limit N]           jobs that did not start or did not pass, grouped
  decisions [--repo --limit]     each time a job's route changed
  receipt RUN_ID_OR_URL          what each job of a run cost
  reset-route ...                forget one job's route (writes; needs --yes)

All commands accept --json. Windows are 7d or 30d.`;

const RUN_URL = /^https:\/\/github\.com\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+\/actions\/runs\/(\d{1,20})(?:\/job\/(\d{1,20}))?\/?$/;
const NUMERIC = /^\d{1,20}$/;
const REPO = /^[A-Za-z0-9._-]{1,100}\/[A-Za-z0-9._-]{1,100}$/;

function parseTarget(positional, flags) {
  if (!positional) throw new UsageError('give a GitHub run id or a run URL');
  let runId;
  let jobId = flags.job;
  if (NUMERIC.test(positional)) runId = positional;
  else {
    const m = RUN_URL.exec(positional);
    if (!m) throw new UsageError('the target must be a numeric run id or https://github.com/OWNER/REPO/actions/runs/RUN[/job/JOB]');
    runId = m[1];
    jobId ??= m[2];
  }
  if (jobId !== undefined && !NUMERIC.test(jobId)) throw new UsageError('--job must be a numeric GitHub job id');
  return { githubRunId: runId, githubJobId: jobId };
}

const window7 = (flags) => oneOf('window', flags.window, ['7d', '30d']);
const limit = (flags, max = 200) => int('limit', flags.limit, { min: 1, max });
const repoFlag = (flags) => {
  if (flags.repo !== undefined && !REPO.test(flags.repo)) throw new UsageError('--repo must look like OWNER/NAME');
  return flags.repo;
};
const json = (value) => out(JSON.stringify(value, null, 2));

async function status(flags) {
  const repo = repoFlag(flags);
  const [me, billing, installs, notices, jobs] = await Promise.all([
    get('/v1/me'),
    get('/v1/billing'),
    get('/v1/installations'),
    get('/v1/notices'),
    get('/v1/jobs', { limit: 100 }),
  ]);
  if (flags.json) return json({ me, billing, installations: installs, notices, jobs });
  const prepaid = billing.prepaid ?? {};
  out(`Team ${safe(me.team?.name)}: plan ${safe(prepaid.plan ?? 'none')} (${safe(prepaid.state ?? 'none')}), available credit ${dollars(prepaid.balance?.availableMicroUsd)}${prepaid.balance?.suspended ? ', SUSPENDED' : ''}${prepaid.balance?.frozen ? ', FROZEN' : ''}.`);
  if (prepaid.state !== 'active') out('No active plan: jobs are refused until a team owner subscribes on the Billing page.');
  else if ((prepaid.balance?.availableMicroUsd ?? 0) <= 0) out('No credit left: new jobs wait until a top-up. A team owner tops up on the Billing page.');
  out();
  const installations = installs.installations ?? [];
  if (!installations.length) out('GitHub App: not installed. A team owner installs it from the dashboard (Install the GitHub App).');
  for (const i of installations) {
    const names = i.repositoryAccess?.names ?? [];
    out(`GitHub App on ${safe(i.orgLogin)}: ${names.length ? `${names.length} repositor${names.length === 1 ? 'y' : 'ies'}${i.repositoryAccess.truncated ? '+' : ''}` : 'repository list unavailable'}; public repositories: ${safe(i.publicRepoPolicy?.mode ?? 'off')}.`);
  }
  if (repo) {
    const seen = installations.some((i) => (i.repositoryAccess?.names ?? []).includes(repo));
    out(seen ? `${repo}: the App can see it.` : `${repo}: the App cannot see it. Add it in the GitHub App settings on GitHub (Settings, GitHub, Manage on GitHub). Its jobs stay queued on GitHub until then.`);
  }
  out();
  const list = notices.notices ?? [];
  if (list.length) {
    out(`${list.length} open notice${list.length === 1 ? '' : 's'}:`);
    for (const n of list.slice(0, 10)) out(`  ${safe(n.kind)}${n.repo ? ` ${safe(n.repo)}` : ''}${n.reason ? `: ${safe(n.reason)}` : ''}`);
    out();
  }
  const counts = {};
  for (const j of jobs.jobs ?? []) counts[j.refusalCode ? `refused (${j.refusalCode})` : `${j.status}${j.conclusion ? `/${j.conclusion}` : ''}`] = (counts[j.refusalCode ? `refused (${j.refusalCode})` : `${j.status}${j.conclusion ? `/${j.conclusion}` : ''}`] ?? 0) + 1;
  out(`Last ${(jobs.jobs ?? []).length} jobs: ${Object.entries(counts).map(([k, v]) => `${k} ${v}`).join(', ') || 'none yet'}.`);
}

async function why(positional, flags) {
  const target = parseTarget(positional, flags);
  const [whyBody, time, placement, receipt] = await Promise.all([
    get('/v1/diagnostics/why', target),
    get('/v1/diagnostics/time', target),
    get('/v1/diagnostics/placement', target),
    get('/v1/jobs/receipt', target),
  ]);
  const timeBy = new Map((time.jobs ?? []).map((j) => [j.githubJobId, j]));
  const placeBy = new Map((placement.jobs ?? []).map((j) => [j.githubJobId, j]));
  const receiptBy = new Map((receipt.jobs ?? []).map((j) => [j.githubJobId, j]));
  const jobs = whyBody.jobs ?? [];
  const order = [...jobs].sort((a, b) => Number(['ok', 'cancelled'].includes(a.class)) - Number(['ok', 'cancelled'].includes(b.class)) || (timeBy.get(b.githubJobId)?.wallSec ?? 0) - (timeBy.get(a.githubJobId)?.wallSec ?? 0));
  const shown = order.slice(0, 5);
  const profiles = new Map();
  await Promise.all(
    shown.map(async (j) => {
      const runs = receiptBy.get(j.githubJobId)?.runs ?? [];
      const ran = [...runs].reverse().find((r) => r.terminal?.startedAt);
      if (!ran) return;
      try {
        profiles.set(j.githubJobId, await get('/v1/diagnostics/profile', { runId: ran.routerRunId }));
      } catch (error) {
        if (error.status !== 404) throw error;
      }
    }),
  );
  if (flags.json) return json({ why: whyBody, time, placement, receipt, profiles: Object.fromEntries(profiles) });
  if (!jobs.length) return out(`No CI Router jobs for run ${target.githubRunId}. Either it did not run on CI Router, or it belongs to another team.`);
  if (time.run?.wallSec != null) out(`Run ${target.githubRunId}: ${sec(time.run.wallSec)} wall time${time.run.blockingJob ? `, held up by job ${safe(timeBy.get(time.run.blockingJob.githubJobId)?.jobName ?? time.run.blockingJob.githubJobId)}${time.run.blockingJob.largestPhase ? ` (mostly ${safe(time.run.blockingJob.largestPhase)})` : ''}` : ''}.`);
  out();
  for (const j of shown) {
    const t = timeBy.get(j.githubJobId);
    const pl = placeBy.get(j.githubJobId);
    const prof = profiles.get(j.githubJobId);
    const charge = (receiptBy.get(j.githubJobId)?.runs ?? []).reduce((sum, r) => sum + (r.terminal?.settlement?.customerChargeMicroUsd ?? 0), 0);
    out(`== ${safe(j.jobName)} (job ${j.githubJobId}) [${safe(j.class)}]`);
    out(`   ${safe(j.summary)}`);
    for (const e of j.evidence ?? []) out(`   evidence: ${safe(e.kind)} = ${safe(e.value)}${e.threshold != null ? ` (threshold ${e.threshold})` : ''} [${e.source}]`);
    out(`   action (${safe(j.action?.code)}): ${safe(j.action?.summary)}`);
    if (j.action?.command) out(`   command: ${safe(j.action.command)}`);
    const phases = Object.entries(t?.phases ?? {}).filter(([, v]) => v != null).map(([k, v]) => `${k} ${sec(v)}`);
    if (phases.length) {
      out(`   time ${sec(t.wallSec)}: ${phases.join(', ')}`);
      const slow = [...(t.stepTimes ?? [])].sort((a, b) => b.sec - a.sec).slice(0, 3);
      if (slow.length) out(`   slowest steps: ${slow.map((s) => `${safe(s.name)} ${sec(s.sec)}`).join('; ')}`);
    }
    if (pl?.machine) out(`   machine: ${pl.machine.vcpus} vCPU, ${pl.machine.memoryGb} GB, ${safe(pl.machine.arch)}, ${safe(pl.machine.provider)}. Why: ${safe(pl.reason?.summary)}${pl.explanation ? ` Mode ${safe(pl.explanation.mode)}${pl.explanation.sizePinned ? ', size pinned' : ''}.` : ''}`);
    if (prof) out(`   use: CPU ${pct(prof.cpu?.avgPct)} avg / ${pct(prof.cpu?.peakPct)} peak, memory peak ${pct(prof.memory?.peakPct)}, disk peak ${pct(prof.disk?.peakPct)}${prof.cohort ? `; usual for this job: CPU ${pct(prof.cohort.cpuAvgPct)}, memory ${pct(prof.cohort.memPeakPct)} over ${prof.cohort.runs} runs` : ''}`);
    if (charge) out(`   cost: ${dollars(charge)}`);
    const tips = adviseJob({
      wallSec: t?.wallSec,
      phases: t?.phases,
      vcpus: pl?.machine?.vcpus,
      sizePinned: pl?.explanation?.sizePinned,
      cpuAvgPct: prof?.cpu?.avgPct,
      cpuPeakPct: prof?.cpu?.peakPct,
      memPeakPct: prof?.memory?.peakPct,
      memAbove90Sec: prof?.memory?.above90Sec,
    });
    for (const tip of tips) out(`   suggestion: ${tip}`);
    out();
  }
  if (order.length > shown.length) out(`${order.length - shown.length} more jobs not shown. Narrow with --job JOB_ID.`);
  if (whyBody.truncated) out('The job list was cut; narrow with --job.');
}

const TREND = { up: 'up', down: 'down', flat: 'flat', new: 'new', unknown: '' };
const unitText = (unit, value) => (unit === 'micro_usd' ? dollars(value) : unit === 'seconds' ? sec(value) : `${num(value)} ${unit === 'minutes' ? 'min' : unit}`);

async function top(flags) {
  const by = oneOf('by', flags.by, ['workflow', 'job', 'label', 'repo']);
  const metric = oneOf('metric', flags.metric, ['minutes', 'cost', 'runs', 'p95', 'queue_wait']);
  const body = await get('/v1/diagnostics/top', { by, metric, window: window7(flags), limit: limit(flags), cursor: flags.cursor });
  if (flags.json) return json(body);
  out(`Top ${body.by}s by ${body.metric}, ${body.window} (${body.from} to ${body.to})${body.truncated ? ', lower bound: list was cut' : ''}`);
  out();
  out(table(['#', 'Repo', 'Workflow', 'Job', 'Value', 'Runs', 'Trend'], (body.rows ?? []).map((r) => [r.rank, safe(r.repo), safe(r.workflow), safe(r.job), unitText(body.unit, r.value), num(r.runs), r.trend ? `${TREND[r.trend.direction] ?? ''}${r.trend.changePct != null ? ` ${r.trend.changePct}%` : ''}` : ''])));
  if (body.nextCursor) out(`\nMore rows: rerun with --cursor ${body.nextCursor}`);
}

async function usage(flags) {
  const groupBy = oneOf('group-by', flags['group-by'], ['repo', 'workflow', 'job', 'label', 'day']);
  const body = await get('/v1/diagnostics/usage', { groupBy, window: window7(flags), limit: limit(flags) });
  if (flags.json) return json(body);
  out(`Usage ${body.window} (${body.from} to ${body.to}) by ${body.groupBy}: ${num(body.totals?.runs)} runs, ${num(body.totals?.minutes)} min, ${dollars(body.totals?.costMicroUsd)}${body.totals?.absorbedRuns ? `, ${body.totals.absorbedRuns} attempts not billed` : ''}.`);
  out(`Plan ${safe(body.plan?.plan ?? 'none')} (${safe(body.plan?.state)}), available credit ${dollars(body.plan?.balance?.availableMicroUsd)}.`);
  out();
  out(table(['Repo', 'Workflow', 'Job', 'Day', 'Runs', 'Minutes', 'Cost'], (body.rows ?? []).map((r) => [safe(r.repo), safe(r.workflow), safe(r.job), safe(r.day), num(r.runs), num(r.minutes), dollars(r.costMicroUsd)])));
}

async function costs(flags) {
  const body = await get('/v1/usage/costs', { groupBy: flags['group-by'], from: flags.from, to: flags.to });
  if (flags.json) return json(body);
  const dims = body.groupBy ?? [];
  out(`Charges ${body.from} to ${body.to}: ${num(body.totals?.runs)} runs, ${dollars(body.totals?.customerChargeMicroUsd)}${body.totals?.absorbedRuns ? `, ${body.totals.absorbedRuns} runs not charged` : ''}.`);
  out();
  out(table(['Day', ...dims, 'Runs', 'Billed time', 'Charged'], (body.points ?? []).map((p) => [p.day, ...dims.map((d) => safe(p[d])), num(p.runs), sec(p.billableSeconds), dollars(p.customerChargeMicroUsd)])));
}

async function slow(flags) {
  const window = window7(flags);
  const n = limit(flags, 20) ?? 5;
  const ranked = await get('/v1/diagnostics/top', { by: 'workflow', metric: 'p95', window, limit: n });
  const repo = repoFlag(flags) ?? ranked.rows?.[0]?.repo;
  const perJob = repo ? await get('/v1/diagnostics/time/repo', { repo, window, by: 'job', limit: n }) : null;
  if (flags.json) return json({ ranked, perJob });
  out(`Slowest workflows by p95 time, ${ranked.window ?? window ?? '7d'}${ranked.truncated ? ' (lower bound)' : ''}:`);
  out(table(['#', 'Repo', 'Workflow', 'p95', 'Runs', 'Trend'], (ranked.rows ?? []).map((r) => [r.rank, safe(r.repo), safe(r.workflow), sec(r.value), num(r.runs), r.trend?.direction ?? ''])));
  if (!perJob) return out('\nNo CI Router jobs in this window yet.');
  out(`\nJobs in ${safe(repo)}, slowest p95 first:`);
  out(table(['Workflow', 'Job', 'Labels', 'p50', 'p95', 'Runs', 'Biggest phase (p50)'], (perJob.rows ?? []).map((r) => {
    const big = largestPhase(Object.fromEntries(Object.entries(r.phases ?? {}).map(([k, v]) => [k, v?.p50])));
    return [safe(r.workflow), safe(r.job), safe((r.labels ?? []).join(' ')), sec(r.wall?.p50), sec(r.wall?.p95), num(r.runs), big && big[1] > 0 ? `${big[0]} ${sec(big[1])}` : ''];
  })));
  out();
  for (const r of (perJob.rows ?? []).slice(0, 3)) for (const tip of adviseRow(r)) out(`${safe(r.workflow)} / ${safe(r.job)}: ${tip}`);
  out(`\nNext: pick a slow job, find a recent run id (gh run list --workflow NAME), and run: ${hint('diagnose.mjs')} why RUN_ID`);
}

async function failures(flags) {
  const body = await get('/v1/jobs', { limit: limit(flags) ?? 100 });
  const bad = (body.jobs ?? []).filter((j) => ['failed', 'refused', 'held', 'retrying'].includes(j.status) || ['failure', 'timed_out'].includes(j.conclusion));
  if (flags.json) return json({ jobs: bad });
  out(`${bad.length} of the last ${(body.jobs ?? []).length} jobs did not start or did not pass.`);
  if (!bad.length) return;
  const groups = new Map();
  for (const j of bad) {
    const why = j.refusalCode ? `refused: ${j.refusalCode}` : j.status === 'ended' ? `conclusion ${j.conclusion}` : `status ${j.status}`;
    const key = `${j.repo}\t${j.workflow}\t${j.jobName}\t${why}`;
    const g = groups.get(key) ?? { j, why, n: 0, error: j.error };
    g.n++;
    groups.set(key, g);
  }
  out();
  out(table(['Count', 'Repo', 'Workflow', 'Job', 'Why', 'Latest run'], [...groups.values()].sort((a, b) => b.n - a.n).map((g) => [g.n, safe(g.j.repo), safe(g.j.workflow), safe(g.j.jobName), safe(g.why), g.j.runId])));
  const sentences = new Set([...groups.values()].map((g) => g.error).filter(Boolean));
  if (sentences.size) out(`\nReasons given by the API:\n${[...sentences].map((s) => `  ${safe(s)}`).join('\n')}`);
  out(`\nExplain one: ${hint('diagnose.mjs')} why RUN_ID. Fixes for each refusal code: https://ci-router.com/docs/troubleshooting`);
}

async function decisions(flags) {
  const body = await get('/v1/routing/decisions', { repo: repoFlag(flags), limit: limit(flags) ?? 20 });
  if (flags.json) return json(body);
  const route = (r) => (r ? `${safe(r.providerId)}/${safe(r.sizeClass)}` : '-');
  out(table(['When', 'Repo', 'Workflow', 'Job', 'Kind', 'From', 'To'], (body.decisions ?? []).map((d) => [safe(d.createdAt).slice(0, 16), safe(d.key?.repo), safe(d.key?.workflow), safe(d.key?.jobKey), safe(d.kind), route(d.fromRoute), route(d.toRoute)])));
}

async function receipt(positional, flags) {
  const body = await get('/v1/jobs/receipt', parseTarget(positional, flags));
  if (flags.json) return json(body);
  out(table(['Job', 'Status', 'Provider', 'Size', 'Run time', 'Charged'], (body.jobs ?? []).flatMap((j) => (j.runs?.length ? j.runs : [{}]).map((r) => [safe(j.jobName), safe(j.refusal ? `refused ${j.refusal.code ?? ''}` : (r.terminal?.outcomeClass ?? j.status)), safe(r.placement?.provider), safe(r.placement?.sizeClass), sec(r.terminal?.durationSec), dollars(r.terminal?.settlement?.customerChargeMicroUsd)]))));
}

async function resetRoute(flags) {
  const repo = repoFlag(flags);
  if (!repo || !flags.workflow || !flags.job) throw new UsageError('reset-route needs --repo OWNER/NAME --workflow NAME --job NAME');
  if (!flags.yes) throw new UsageError('reset-route changes the job\'s learned route (the next run is placed from scratch). Ask the user, then add --yes');
  const body = await call('/v1/routing/policies', { method: 'DELETE', query: { repo, workflow: flags.workflow, job: flags.job, label: flags.label } });
  out(flags.json ? JSON.stringify(body) : `Route forgotten for ${repo} / ${safe(flags.workflow)} / ${safe(flags.job)}. The next run is placed from scratch.`);
}

async function main() {
  const { flags, positionals } = parseArgs(process.argv.slice(2), { booleans: ['json', 'yes', 'help'] });
  const [command, target] = positionals;
  if (flags.help || !command || command === 'help') return out(HELP);
  const table_ = {
    status: () => status(flags),
    why: () => why(target, flags),
    slow: () => slow(flags),
    top: () => top(flags),
    usage: () => usage(flags),
    costs: () => costs(flags),
    failures: () => failures(flags),
    decisions: () => decisions(flags),
    receipt: () => receipt(target, flags),
    'reset-route': () => resetRoute(flags),
  };
  if (!table_[command]) throw new UsageError(`unknown command ${safe(command)}. Run with --help`);
  await table_[command]();
}

await run(main);
