/** Read a repository's Actions history with the gh CLI. Read-only: only GET requests. */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { safe } from './format.mjs';
import { classifyJob } from './labels.mjs';

const execFileAsync = promisify(execFile);

export async function gh(args, { cwd } = {}) {
  try {
    const { stdout } = await execFileAsync('gh', args, { cwd, maxBuffer: 64 * 1024 * 1024, timeout: 60_000 });
    return JSON.parse(stdout);
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error('the gh CLI is not installed. Install it from https://cli.github.com and run gh auth login');
    const detail = String(error.stderr || error.message).split('\n')[0];
    throw new Error(`gh ${args[0] === 'api' ? args[1].split('?')[0] : args[0]} failed: ${safe(detail)}`);
  }
}

export async function pool(items, limit, worker) {
  const results = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        results[i] = await worker(items[i], i);
      }
    }),
  );
  return results;
}

/** GitHub bills each job rounded up to a started minute. */
export function jobMinutes(job) {
  // A skipped job, or one cancelled before any runner took it, is never billed.
  if (job.conclusion === 'skipped' || (job.conclusion === 'cancelled' && job.runner_name === '')) return 0;
  if (!job.started_at || !job.completed_at) return 0;
  const seconds = (Date.parse(job.completed_at) - Date.parse(job.started_at)) / 1000;
  return Number.isFinite(seconds) && seconds >= 0 ? Math.max(1, Math.ceil(seconds / 60)) : 0;
}

export async function currentRepo(cwd) {
  return (await gh(['repo', 'view', '--json', 'nameWithOwner'], { cwd })).nameWithOwner;
}

/** GitHub answers at most 1,000 runs per query, so older runs are read by narrowing `created`. */
const PER_QUERY_PAGES = 10;

async function listRuns(repo, { days, maxList }) {
  const since = new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 19) + 'Z';
  const seen = new Map();
  let until = null;
  while (seen.size <= maxList) {
    const before = seen.size;
    const created = encodeURIComponent(until ? `${since}..${until}` : `>=${since}`);
    for (let page = 1; page <= PER_QUERY_PAGES; page++) {
      const body = await gh(['api', `repos/${repo}/actions/runs?per_page=100&page=${page}&status=completed&created=${created}`]);
      const batch = body.workflow_runs ?? [];
      for (const r of batch) seen.set(r.id, r);
      // One run past the cap proves the list was cut; exactly the cap does not.
      if (batch.length < 100) return { runs: [...seen.values()].slice(0, maxList), complete: seen.size <= maxList };
      if (seen.size > maxList) break;
    }
    if (seen.size === before) break;
    until = [...seen.values()].reduce((oldest, r) => (r.created_at < oldest ? r.created_at : oldest), new Date().toISOString());
  }
  return { runs: [...seen.values()].slice(0, maxList), complete: false };
}

/**
 * `count` items spread over `list`: one from each equal slice, at a varying place in it, so a list that
 * alternates (push, then pull request) is not sampled on one side only. Deterministic.
 */
export function evenly(list, count) {
  const step = list.length > count ? list.length / count : 1;
  const picked = [];
  for (let i = 0; i < Math.min(count, list.length); i++) picked.push(list[step === 1 ? i : Math.floor((i + ((i * 0.618034) % 1)) * step)]);
  return picked;
}

async function loadJobs(repo, run) {
  if (run.jobs) return run;
  const jobs = [];
  for (let page = 1; page <= 20; page++) {
    const body = await gh(['api', `repos/${repo}/actions/runs/${run.id}/jobs?per_page=100&page=${page}&filter=latest`]);
    jobs.push(...(body.jobs ?? []));
    if ((body.jobs ?? []).length < 100) break;
  }
  run.jobs = jobs.map((j) => ({ name: j.name, conclusion: j.conclusion, minutes: jobMinutes(j), ...classifyJob(j) })).filter((j) => j.minutes > 0);
  return run;
}

export const fetchJobs = (repo, runs) => pool(runs, 6, (r) => loadJobs(repo, r));

/**
 * Completed runs of the last `days` days, newest first, up to `maxList`, with jobs read for an even
 * sample of `maxRuns` of them. `coveredDays` is the time the listed runs really span: less than `days`
 * when the list was cut, so callers scale by it, not by `days`.
 * Returns { info, runs: [{ id, name, workflow, event, branch, sha, createdAt, updatedAt, conclusion, jobs? }], sample, complete, coveredDays }.
 */
export async function collectRuns(repo, { days, maxRuns, maxList = 10_000 }) {
  const info = await gh(['api', `repos/${repo}`]);
  const listed = await listRuns(repo, { days, maxList: Math.max(maxList, maxRuns) });
  const runs = listed.runs.map((r) => ({
    id: r.id,
    name: r.name,
    workflow: r.path ?? r.name,
    event: r.event,
    branch: `${r.head_repository?.full_name ?? ''}:${r.head_branch}`,
    sha: r.head_sha,
    actor: r.actor?.login ?? null,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    attempt: r.run_attempt ?? 1,
    conclusion: r.conclusion,
  }));
  const oldest = runs.reduce((min, r) => Math.min(min, Date.parse(r.createdAt)), Date.now());
  const coveredDays = listed.complete ? days : Math.max(1 / 24, (Date.now() - oldest) / 86_400_000);
  const sample = evenly(runs, maxRuns);
  await fetchJobs(repo, sample);
  return { info, runs, sample, complete: listed.complete, coveredDays };
}

/** One line saying what was really read. */
export function windowText({ runs, sample, complete, coveredDays }, days) {
  const span = coveredDays < 2 ? `${Math.round(coveredDays * 24)} hours` : `${+coveredDays.toFixed(1)} days`;
  const listed = complete
    ? `all ${runs.length.toLocaleString('en-US')} completed runs of the last ${days} days`
    : `the newest ${runs.length.toLocaleString('en-US')} completed runs, which cover only the last ${span} of the ${days} days asked (raise --max-list to read further)`;
  const age = runs.reduce((max, r) => Math.max(max, (Date.now() - Date.parse(r.createdAt)) / 86_400_000), 0);
  const young = complete && runs.length && age < days / 2 ? ` The oldest is only ${age < 2 ? `${Math.round(age * 24)} hours` : `${Math.round(age)} days`} old: if CI only just got this busy, a month will cost more than these figures.` : '';
  return `Read ${listed}; jobs read for ${sample.length.toLocaleString('en-US')} of them. Monthly figures extrapolate from that.${young}`;
}
