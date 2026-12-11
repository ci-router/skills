/** Read a repository's Actions history with the gh CLI. Read-only: only GET requests. */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { safe } from './format.mjs';
import { classifyRunnerLabels } from './labels.mjs';

const execFileAsync = promisify(execFile);

export async function gh(args) {
  try {
    const { stdout } = await execFileAsync('gh', args, { maxBuffer: 64 * 1024 * 1024, timeout: 60_000 });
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
  if (!job.started_at || !job.completed_at) return 0;
  const seconds = (Date.parse(job.completed_at) - Date.parse(job.started_at)) / 1000;
  return Number.isFinite(seconds) && seconds >= 0 ? Math.max(1, Math.ceil(seconds / 60)) : 0;
}

export async function currentRepo() {
  return (await gh(['repo', 'view', '--json', 'nameWithOwner'])).nameWithOwner;
}

/**
 * Completed runs of the last `days` days, evenly sampled down to `maxRuns`, each with its jobs.
 * Returns { info, totalRuns, scale, runs: [{ id, name, event, branch, sha, createdAt, conclusion, jobs: [{ name, minutes, kind, vcpu }] }] }.
 */
export async function collectRuns(repo, { days, maxRuns }) {
  const info = await gh(['api', `repos/${repo}`]);
  const since = new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
  const all = [];
  let totalCount = 0;
  for (let page = 1; page <= 10; page++) {
    const body = await gh(['api', `repos/${repo}/actions/runs?per_page=100&page=${page}&status=completed&created=${encodeURIComponent(`>=${since}`)}`]);
    totalCount = body.total_count ?? totalCount;
    all.push(...(body.workflow_runs ?? []));
    if ((body.workflow_runs ?? []).length < 100) break;
  }
  const step = all.length > maxRuns ? all.length / maxRuns : 1;
  const sample = [];
  for (let i = 0; i < all.length && sample.length < maxRuns; i += step) sample.push(all[Math.floor(i)]);
  const scale = sample.length ? Math.max(totalCount, all.length) / sample.length : 0;
  const runs = await pool(sample, 6, async (r) => {
    const jobs = [];
    for (let page = 1; page <= 5; page++) {
      const body = await gh(['api', `repos/${repo}/actions/runs/${r.id}/jobs?per_page=100&page=${page}&filter=latest`]);
      jobs.push(...(body.jobs ?? []));
      if ((body.jobs ?? []).length < 100) break;
    }
    return {
      id: r.id,
      name: r.name,
      path: r.path,
      event: r.event,
      branch: r.head_branch,
      sha: r.head_sha,
      actor: r.actor?.login ?? null,
      createdAt: r.created_at,
      startedAt: r.run_started_at,
      updatedAt: r.updated_at,
      conclusion: r.conclusion,
      jobs: jobs
        .map((j) => ({ name: j.name, conclusion: j.conclusion, minutes: jobMinutes(j), ...classifyRunnerLabels(j.labels ?? []) }))
        .filter((j) => j.minutes > 0),
    };
  });
  return { info, totalRuns: Math.max(totalCount, all.length), scale, sampled: sample.length, runs };
}
