#!/usr/bin/env node
/**
 * Audit a repository's GitHub Actions workflows for waste, with the estimated savings from its run history,
 * and apply the safe fixes. Works on GitHub-hosted runners and on CI Router.
 *
 *   node optimize.mjs audit [--dir .] [--history] [--repo OWNER/NAME] [--days 30] [--max-runs 300] [--max-list 10000] [--json]
 *   node optimize.mjs apply [--dir .] --only timeout,concurrency [--timeout 30]
 *
 * audit reads files. --history also reads run history with gh and estimates minutes saved. With
 * CI_ROUTER_API_KEY set it also reads each job's size and CPU and memory use from the CI Router API.
 * apply edits workflow files in place (never commits). Undo with git.
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { int, parseArgs, run, UsageError } from './lib/args.mjs';
import { hint, num, out, safe, table } from './lib/format.mjs';
import { collectRuns, currentRepo, evenly, fetchJobs, gh, pool, windowText } from './lib/github.mjs';
import { GITHUB_HOSTED_RATES } from './lib/estimator.mjs';
import { HOSTED_KINDS } from './lib/labels.mjs';
import { auditDockerfile, auditWorkflow, RULE_TITLES } from './lib/optimize-rules.mjs';
import { loadWorkflows } from './lib/repo.mjs';
import { annotatePins, printUsage, readUsage } from './lib/usage.mjs';

const HELP = `Audit GitHub Actions workflows for waste and apply the safe fixes.

  node optimize.mjs audit [--history] [--repo OWNER/NAME] [--days 30] [--max-runs 300] [--max-list 10000] [--json]
  node optimize.mjs apply --only timeout,concurrency [--timeout 30]

audit lists each finding with file and line, the rule to read in references/optimize.md, and with --history
the minutes (and GitHub list-price dollars) the run history says it wastes. apply writes the two fixes that
are mechanical and low-risk: timeout-minutes on jobs that do not ship anything, and a pull-request concurrency group.
With CI_ROUTER_API_KEY set, audit also shows each CI Router job's size against its CPU and memory use.`;

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'target', 'vendor', '.next']);

function scanRepo(dir) {
  const dockerfiles = [];
  let hasDocs = false;
  const walk = (current, depth) => {
    if (depth > 3) return;
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const path = join(current, entry.name);
      if (entry.isDirectory()) {
        if (/^docs?$/i.test(entry.name)) hasDocs = true;
        walk(path, depth + 1);
      } else if (/^Dockerfile(\..+)?$|\.dockerfile$/i.test(entry.name)) dockerfiles.push({ path: relative(dir, path), lines: readFileSync(path, 'utf8').split(/\r?\n/) });
      else if (/\.mdx?$/i.test(entry.name) && depth === 0 && !/^(README|CHANGELOG|LICENSE)/i.test(entry.name)) hasDocs = true;
    }
  };
  walk(dir, 0);
  return { has: (p) => existsSync(join(dir, p)), dockerfiles, hasDocs };
}

const DOCS_ONLY = /^(docs?\/|\.github\/(ISSUE_TEMPLATE|PULL_REQUEST_TEMPLATE|CODEOWNERS|FUNDING)|[^/]+\.(md|mdx|rst|txt)$|LICENSE|.*\/README\.md$)/i;

/** Monthly minutes a pattern wastes, from the run history. */
async function historyEstimates(repo, { days, maxRuns, maxList }) {
  const collected = await collectRuns(repo, { days, maxRuns, maxList });
  const { runs, sample, coveredDays } = collected;
  const perThirtyDays = (n) => (n * 30) / coveredDays;
  const monthly = (n) => Math.round(perThirtyDays(n));
  const minutesOf = (r) => r.jobs.reduce((s, j) => s + j.minutes, 0);
  const dollarsOf = (r) => r.jobs.reduce((s, j) => s + (j.kind === 'priced' ? (j.minutes * GITHUB_HOSTED_RATES[j.vcpu].microUsdPerMinute) / 1e6 : 0), 0);
  const perMonth = sample.length ? runs.length / sample.length : 0;
  const sampled = (match) => monthly(sample.reduce((s, r) => s + r.jobs.filter((j) => match(j.kind)).reduce((m, j) => m + j.minutes, 0), 0) * perMonth);
  const result = {
    window: windowText(collected, days),
    listedRuns: runs.length,
    sampledRuns: sample.length,
    coveredDays,
    complete: collected.complete,
    githubHostedMinutes: sampled((k) => HOSTED_KINDS.has(k)),
    ciRouterMinutes: sampled((k) => k === 'ciRouter'),
    otherRunnerMinutes: sampled((k) => !HOSTED_KINDS.has(k) && k !== 'ciRouter'),
    items: {},
  };
  // Which runs match is read from the whole list; what they cost, from the jobs of up to 50 of them.
  const item = async (id, list, note, share = 1) => {
    let known = list.filter((r) => r.jobs);
    const missing = Math.min(list.length, 50) - known.length;
    if (missing > 0) known = [...known, ...(await fetchJobs(repo, evenly(list.filter((r) => !r.jobs), missing)))];
    const mean = (of) => (known.length ? known.reduce((s, r) => s + of(r), 0) / known.length : 0);
    const count = list.length * share;
    result.items[id] = { runs: monthly(count), minutes: monthly(count * mean(minutesOf)), dollars: Math.round(perThirtyDays(count * mean(dollarsOf)) * 100) / 100, note };
  };

  const byBranch = new Map();
  for (const r of runs.filter((x) => x.event === 'pull_request')) {
    const key = `${r.workflow}\t${r.branch}`;
    (byBranch.get(key) ?? byBranch.set(key, []).get(key)).push(r);
  }
  const superseded = [];
  for (const list of byBranch.values()) {
    list.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
    for (let i = 0; i + 1 < list.length; i++) // A re-run moves updatedAt to long after the push, so it says nothing about overlap.
      if (list[i].attempt === 1 && Date.parse(list[i + 1].createdAt) < Date.parse(list[i].updatedAt)) superseded.push(list[i]);
  }
  // A cancelled run already stopped early, so a concurrency group can only save on the runs that carried on.
  await item('superseded-cancelled', superseded.filter((r) => r.conclusion === 'cancelled'), 'superseded pull request runs that were already cancelled');
  await item('concurrency', superseded.filter((r) => r.conclusion !== 'cancelled'), 'whole time of superseded pull request runs that carried on: the most a concurrency group can save; re-run ones are left out');

  const bySha = new Map();
  for (const r of runs.filter((x) => x.event === 'push' || x.event === 'pull_request')) {
    const key = `${r.workflow}\t${r.sha}`;
    (bySha.get(key) ?? bySha.set(key, []).get(key)).push(r);
  }
  const duplicates = [];
  for (const list of bySha.values()) if (new Set(list.map((r) => r.event)).size > 1) duplicates.push(...list.slice(1));
  await item('duplicate-triggers', duplicates, 'the same commit run by both push and pull_request');

  const allShas = [...new Set(runs.filter((x) => x.event === 'push' || x.event === 'pull_request').map((r) => r.sha))];
  const shas = evenly(allShas, 80);
  const docsOnly = new Set();
  await pool(shas, 6, async (sha) => {
    try {
      const commit = await gh(['api', `repos/${repo}/commits/${sha}`]);
      const files = (commit.files ?? []).map((f) => f.filename);
      if (files.length && files.length < 300 && files.every((f) => DOCS_ONLY.test(f))) docsOnly.add(sha);
    } catch {}
  });
  await item('paths', runs.filter((r) => docsOnly.has(r.sha)), `runs whose commit changed only documentation (checked ${shas.length} of ${allShas.length} commits)`, shas.length ? allShas.length / shas.length : 0);

  await item('bots', runs.filter((r) => /\[bot\]$/.test(r.actor ?? '')), 'runs started by bots such as Renovate or Dependabot');
  const failed = runs.filter((r) => r.conclusion === 'failure');
  await item('failures', failed, 'runs that failed, whose minutes bought nothing');
  return result;
}

const FIX_ORDER = ['timeout', 'concurrency'];

function applyFixes(dir, only, timeout) {
  const workflows = loadWorkflows(dir);
  const repo = scanRepo(dir);
  let changed = 0;
  for (const wf of workflows) {
    const findings = auditWorkflow(wf, repo).filter((f) => f.fix === 'auto' && only.includes(f.rule));
    if (!findings.length) continue;
    const inserts = [];
    for (const f of findings) {
      if (f.rule === 'timeout') {
        const job = wf.jobs.find((j) => j.id === f.job);
        const ro = job.runsOn;
        const after = ro.form === 'block' ? ro.itemLines.at(-1) : ro.line;
        inserts.push({ at: after + 1, lines: [`${' '.repeat(job.keyIndent)}timeout-minutes: ${timeout}`] });
      } else if (f.rule === 'concurrency') {
        inserts.push({
          at: f.line - 1,
          lines: ['concurrency:', '  group: ${{ github.workflow }}-${{ github.event.pull_request.number || github.ref }}', "  cancel-in-progress: ${{ github.event_name == 'pull_request' }}", ''],
        });
      }
    }
    const lines = [...wf.lines];
    for (const ins of inserts.sort((a, b) => b.at - a.at)) lines.splice(ins.at, 0, ...ins.lines);
    writeFileSync(wf.path, lines.join(wf.eol));
    changed += inserts.length;
    out(`${wf.file}: ${inserts.length} change${inserts.length === 1 ? '' : 's'}`);
  }
  out(changed ? `\n${changed} change${changed === 1 ? '' : 's'} written. Review with git diff. Undo with git checkout -- .github/workflows.` : 'Nothing to change.');
}

async function main() {
  const { flags, positionals } = parseArgs(process.argv.slice(2), { booleans: ['history', 'json', 'help'] });
  const command = positionals[0] ?? 'audit';
  if (flags.help || command === 'help') return out(HELP);
  const dir = resolve(flags.dir ?? '.');
  if (command === 'apply') {
    const only = (flags.only ?? '').split(',').filter(Boolean);
    if (!only.length || only.some((o) => !FIX_ORDER.includes(o))) throw new UsageError(`--only takes ${FIX_ORDER.join(' and/or ')}: the two mechanical fixes`);
    return applyFixes(dir, only, int('timeout', flags.timeout, { min: 1, max: 360 }) ?? 30);
  }
  if (command !== 'audit') throw new UsageError(`unknown command ${safe(command)}. Use audit or apply`);

  const workflows = loadWorkflows(dir);
  const repoInfo = scanRepo(dir);
  const findings = [
    ...workflows.flatMap((wf) => auditWorkflow(wf, repoInfo)),
    ...repoInfo.dockerfiles.flatMap((d) => auditDockerfile(d.path, d.lines)),
  ];
  let history = null;
  if (flags.history) {
    const repo = flags.repo ?? (await currentRepo(dir));
    history = await historyEstimates(repo, {
      days: int('days', flags.days, { min: 7, max: 90 }) ?? 30,
      maxRuns: int('max-runs', flags['max-runs'], { min: 20, max: 1000 }) ?? 300,
      maxList: int('max-list', flags['max-list'], { min: 100, max: 50_000 }) ?? 10_000,
    });
  }
  let usage = null;
  if (process.env.CI_ROUTER_API_KEY) {
    try {
      usage = await readUsage(flags.repo ?? (await currentRepo(dir)));
    } catch (error) {
      usage = { error: error.message };
    }
    annotatePins(findings, workflows, usage);
  }
  if (flags.json) return out(JSON.stringify({ findings, history, usage }, null, 2));

  out(`${workflows.length} workflow file${workflows.length === 1 ? '' : 's'}, ${workflows.reduce((n, w) => n + w.jobs.length, 0)} jobs, ${findings.length} finding${findings.length === 1 ? '' : 's'}.`);
  if (history) {
    out(history.window);
    out(`About ${num(history.githubHostedMinutes)} GitHub-hosted, ${num(history.ciRouterMinutes)} CI Router and ${num(history.otherRunnerMinutes)} other-runner job minutes a month.`);
  }
  const grouped = new Map();
  for (const f of findings) (grouped.get(f.rule) ?? grouped.set(f.rule, []).get(f.rule)).push(f);
  const order = [...grouped.keys()].sort((a, b) => (history?.items[b]?.minutes ?? 0) - (history?.items[a]?.minutes ?? 0));
  out();
  for (const rule of order) {
    const list = grouped.get(rule);
    const h = history?.items[rule];
    out(`${RULE_TITLES[rule] ?? rule}  [${rule}]${list.some((f) => f.fix === 'auto') ? '  (apply can fix it)' : ''}${h ? `  ~${num(h.minutes)} min/month (${h.note}${h.dollars ? `, about $${num(Math.round(h.dollars))} at GitHub list price` : ''})` : ''}`);
    for (const f of list.slice(0, 8)) out(`  ${f.file}:${f.line}  ${safe(f.message)}${f.hint ? ` Use \`${f.hint}\`.` : ''}`);
    if (list.length > 8) out(`  and ${list.length - 8} more`);
    out(`  How: references/optimize.md#${rule}`);
    out();
  }
  if (history) {
    const { concurrency: ranOn, 'superseded-cancelled': stopped } = history.items;
    if (ranOn.minutes || stopped.minutes)
      out(`Pull request runs replaced by a newer push: ~${num(ranOn.minutes + stopped.minutes)} min/month, ${num(stopped.minutes)} in runs already cancelled and ${num(ranOn.minutes)} in runs that carried on (a concurrency group saves at most that). See references/optimize.md#concurrency.`);
    const labels = { bots: ['Bot-started runs', 'bots'], failures: ['Failed runs', 'fail-fast'] };
    const extra = Object.keys(labels).filter((k) => history.items[k]?.minutes && !grouped.has(k));
    for (const k of extra) out(`${labels[k][0]}: ~${num(history.items[k].minutes)} min/month (${history.items[k].note}). See references/optimize.md#${labels[k][1]}.`);
    if (extra.length || ranOn.minutes || stopped.minutes) out();
    out('Estimates come from a sample of completed runs and overlap each other: a run can be in two lines. Read them as sizes, not a sum.');
  }
  if (usage) printUsage(usage);
  else if (findings.some((f) => f.rule === 'right-size') || history?.ciRouterMinutes) out('Size against CPU and memory use was not checked: set CI_ROUTER_API_KEY and rerun.\n');
  if (!findings.length) out('No waste found in the workflow files.');
  else out(`Fix timeouts and concurrency now: ${hint('optimize.mjs')} apply --only timeout,concurrency`);
}

await run(main);
