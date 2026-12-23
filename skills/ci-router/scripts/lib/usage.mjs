/**
 * Each CI Router job's size against its CPU and memory use, and what it cost, over the last 30 days
 * (GET /v1/workflows). The figures are averages over runs: CPU is each run's average, memory each run's peak.
 */
import { get } from './api.mjs';
import { dollars, num, out, pct, safe, table } from './format.mjs';
import { splitComment, unquote } from './workflow.mjs';

const VCPUS = { xsmall: 1, small: 2, medium: 4, large: 8, xlarge: 16 };
const MIN_RUNS = 10;
const IDLE_CPU_PCT = 35;
/** Below this average memory peak, a machine with half the memory still has headroom. */
const HALF_SIZE_MEM_PCT = 40;

/** macOS routes have their own hardware per class; only Groundbox's vCPU counts are known. */
function vcpuOf(route) {
  if (!route) return null;
  if (!route.providerId?.endsWith('-macos')) return VCPUS[route.sizeClass] ?? null;
  return route.providerId === 'groundbox-macos' ? ({ medium: 6, large: 12 }[route.sizeClass] ?? null) : null;
}

function verdict(job) {
  if (job.macos) return null;
  if (!job.vcpu || job.vcpu < 2 || job.runs < MIN_RUNS || job.cpuPct == null || job.cpuPct >= IDLE_CPU_PCT) return null;
  if (job.memPct == null) return `CPU idle, memory unknown: check one run before going below ${job.vcpu} vCPU`;
  if (job.memPct >= HALF_SIZE_MEM_PCT) return `CPU idle but memory would not fit half: keep ${job.vcpu} vCPU`;
  // CPU and memory are averaged over every route the job ran on, so mixed routes support no size.
  if (job.mixed) return 'CPU idle on average, but routes are mixed: check single runs before resizing';
  return `check a run, then try ${job.vcpu / 2} vCPU`;
}

/** The team's last 30 days; one answer covers every repository. */
export const fetchWorkflows = () => get('/v1/workflows');

export async function readUsage(repo, workflows = fetchWorkflows()) {
  const body = await workflows;
  const project = (body.projects ?? []).find((p) => p.repo.toLowerCase() === repo.toLowerCase());
  const jobs = (project?.workflows ?? [])
    .flatMap((w) =>
      (w.jobs ?? []).map((j) => {
        const row = {
          workflow: w.workflow,
          job: j.job,
          runs: j.runs,
          vcpu: vcpuOf(j.route),
          macos: Boolean(j.route?.providerId?.endsWith('-macos')),
          mixed: j.route?.runs < j.runs * 0.9,
          cpuPct: j.avgCpuPct,
          memPct: j.avgMemPct,
          costMicroUsd: j.costMicroUsd,
        };
        return { ...row, verdict: verdict(row) };
      }),
    )
    .sort((a, b) => b.costMicroUsd - a.costMicroUsd);
  return { repo, from: body.from, to: body.to, truncated: Boolean(body.truncated), costMicroUsd: project?.costMicroUsd ?? null, jobs };
}

export function printUsage(usage, { rows = 15 } = {}) {
  if (usage.error) return out(`CI Router usage${usage.repo ? ` for ${usage.repo}` : ''} not read: ${safe(usage.error)}\n`);
  if (usage.costMicroUsd == null) return out(`CI Router has no runs for ${usage.repo} under this API key's team in the last 30 days.\n`);
  out(`CI Router, ${usage.repo}, ${usage.from} to ${usage.to}: ${dollars(usage.costMicroUsd)} spent${usage.truncated ? ' (row limit reached: a lower bound)' : ''}.`);
  const flagged = usage.jobs.filter((j) => j.verdict);
  const shown = [...flagged, ...usage.jobs.filter((j) => !j.verdict)].slice(0, Math.max(rows, flagged.length));
  out(table(['Workflow', 'Job', 'Runs', 'vCPU', 'CPU avg', 'Memory peak', 'Cost', 'Size'], shown.map((j) => [safe(j.workflow), safe(j.job), num(j.runs), j.vcpu ?? '', pct(j.cpuPct), pct(j.memPct), dollars(j.costMicroUsd), j.verdict ?? ''])));
  if (usage.jobs.length > shown.length) out(`and ${usage.jobs.length - shown.length} cheaper jobs`);
  out('vCPU is the usual size. CPU and memory peak are averages over the runs that reported them (the API does not say how many), and one run can peak higher. Check a run with diagnose.mjs why, change one job, then compare its time and failures.\n');
}

/** Put the measured use next to each "pins a size" finding whose job the API knows. */
export function annotatePins(findings, workflows, usage) {
  for (const f of findings.filter((x) => x.pinned)) {
    const wf = workflows.find((w) => w.file === f.file);
    const job = wf?.jobs.find((j) => j.id === f.job);
    if (!job) continue;
    const title = wf.lines.map((l) => /^name:(.*)$/.exec(l)?.[1]).find((v) => v !== undefined);
    const workflowNames = [title === undefined ? null : unquote(splitComment(title).value), `.github/workflows/${wf.file}`];
    const jobName = job.name ?? job.id;
    const row = usage.jobs?.find((r) => workflowNames.includes(r.workflow) && r.job === jobName);
    if (row?.runs) f.message = `Job ${job.id} pins a size. Averaged over its ${num(row.runs)} runs: CPU ${pct(row.cpuPct)}, memory peak ${pct(row.memPct)}${row.vcpu ? ` (usual size ${row.vcpu} vCPU)` : ''}.`;
  }
}
