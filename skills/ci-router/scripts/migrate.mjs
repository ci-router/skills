#!/usr/bin/env node
/**
 * Move a repository's GitHub Actions jobs to CI Router: plan, apply (one pilot job first), roll back.
 *
 *   node migrate.mjs plan      [--dir .] [--workflow FILE] [--mode cheap|fast] [--matrix]
 *   node migrate.mjs apply     [--job FILE:JOB | --all] [same options]
 *   node migrate.mjs rollback  [--job FILE:JOB | --all]
 *   node migrate.mjs pr-body
 *
 * Only the runs-on lines change. Nothing is committed, pushed or opened. The rollback manifest lives in the
 * git directory, so it is never committed.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { oneOf, parseArgs, run, UsageError } from './lib/args.mjs';
import { hint, out, safe, table } from './lib/format.mjs';
import { describeLabel, SIZES } from './lib/labels.mjs';
import { loadWorkflows } from './lib/repo.mjs';
import { deployReason, matrixEntries, rewriteMatrixEntry, splitComment } from './lib/workflow.mjs';

const HELP = `Move GitHub Actions jobs to CI Router.

  node migrate.mjs plan      Show what would move and what stays, with a reason for each. Changes nothing.
  node migrate.mjs apply     Rewrite runs-on. Moves one pilot job unless --all or --job is given.
  node migrate.mjs rollback  Put the original runs-on lines back (--job FILE:JOB or --all).
  node migrate.mjs retag     Change the routing mode or pin the size of a job already on CI Router:
                             --job FILE:JOB [--mode cheap|fast|auto] [--size 1cpu|2cpu|4cpu|8cpu|16cpu|auto].
  node migrate.mjs pr-body   Markdown for the pull request: jobs moved, jobs kept, how to roll back.

Options: --dir PATH (repository, default .), --workflow FILE (one workflow file name), --job FILE:JOB,
--all, --mode cheap|fast (add a routing tag), --matrix (also rewrite Ubuntu entries of a matrix-driven runs-on).`;

function gitDir(dir) {
  try {
    return resolve(dir, execFileSync('git', ['-C', dir, 'rev-parse', '--git-dir'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim());
  } catch {
    throw new UsageError('run this inside a git checkout of the repository');
  }
}

/** The runs-on value to write for a set of existing labels, or a reason to keep the job. */
export function decide(wf, job, { mode, matrix }) {
  const keep = (reason, status = 'keep') => ({ status, reason });
  if (!job.runsOn) return job.uses ? keep('calls a reusable workflow, the called workflow picks its runner') : keep('no runs-on line');
  const ro = job.runsOn;
  if (ro.form === 'group') return keep('uses a runner group');
  if (ro.form === 'unsupported') return keep('runs-on has a shape this script does not rewrite', 'manual');
  if (ro.form === 'expression') {
    if (!ro.matrixKey) return keep(`runs-on is an expression (${safe(ro.raw)}); decide by hand`, 'manual');
    const entries = matrixEntries(wf.lines, job, ro.matrixKey);
    const movable = entries.filter((e) => isStandardUbuntu(e.text));
    if (!entries.length) return keep(`runs-on comes from matrix.${ro.matrixKey}, which this script cannot find; decide by hand`, 'manual');
    if (!movable.length) return keep(`no standard Ubuntu entry in matrix.${ro.matrixKey}`);
    if (!matrix)
      return keep(
        `runs-on comes from matrix.${ro.matrixKey}; --matrix rewrites its Ubuntu entries (${movable.map((e) => e.text).join(', ')}), which also renames the job's checks`,
        'manual',
      );
    const reason = deployReason(wf.lines, job);
    if (reason) return keep(reason);
    return { status: 'move-matrix', reason: `rewrite ${movable.length} Ubuntu entr${movable.length === 1 ? 'y' : 'ies'} of matrix.${ro.matrixKey}; check names change`, entries: movable };
  }
  const described = ro.items.map(describeLabel);
  if (described.some((d) => d.family === 'ci-router')) return keep('already on CI Router', 'done');
  if (described.some((d) => d.family === 'self-hosted')) return keep('self-hosted runner');
  if (described.some((d) => d.family === 'macos')) return keep('macOS runner');
  if (described.some((d) => d.family === 'windows')) return keep('Windows runner');
  if (described.length !== 1 || described[0].family !== 'ubuntu') return keep(`runner label ${safe(ro.items.join(', '))} is not a GitHub-hosted Ubuntu label`, 'manual');
  const label = described[0];
  if (label.cores !== null && label.cores > 16) return keep(`${label.cores} cores is above the largest CI Router size (16cpu)`);
  if (label.cores !== null && !SIZES.includes(label.cores)) return keep(`${label.cores} cores is not a CI Router size`);
  if (label.cores === null && !label.standard) return keep(`unknown Ubuntu label ${safe(ro.items[0])}`, 'manual');
  const reason = deployReason(wf.lines, job);
  if (reason) return keep(`${reason}; move it after the build and test jobs pass on CI Router`);
  const tags = ['ci-router'];
  if (mode) tags.push(mode);
  if (label.arm) tags.push('arm64');
  if (label.cores !== null) tags.push(`${label.cores}cpu`);
  const notes = [];
  if (label.version === '22.04') notes.push('Ubuntu 22.04 job: CI Router machines run Ubuntu 24.04 on most providers, check it does not depend on 22.04');
  return { status: 'move', reason: notes.join('; ') || (label.cores !== null ? `keeps its ${label.cores} vCPU size` : 'the router picks the size'), tags };
}

const isStandardUbuntu = (text) => {
  const d = describeLabel(text);
  return d.family === 'ubuntu' && d.standard && !d.arm && d.cores === null;
};

const formatRunsOn = (tags) => (tags.length === 1 ? tags[0] : `[${tags.join(', ')}]`);
const currentValue = (job) => (job.runsOn ? (job.runsOn.items ? (job.runsOn.items.length === 1 ? job.runsOn.items[0] : `[${job.runsOn.items.join(', ')}]`) : safe(job.runsOn.raw ?? '')) : '-');

const SCORE_NAME = /(^|[-_ ])(test|tests|unit|ci|build|check|lint|verify|spec)([-_ ]|$)/i;
function pilotScore(job) {
  const label = `${job.id} ${job.name ?? ''}`;
  return (SCORE_NAME.test(label) ? 3 : 0) + (/test/i.test(label) ? 1 : 0);
}

function buildPlan(workflows, options) {
  const rows = [];
  for (const wf of workflows)
    for (const job of wf.jobs) rows.push({ wf, job, key: `${wf.file}:${job.id}`, ...decide(wf, job, options) });
  const movable = rows.filter((r) => r.status === 'move' || r.status === 'move-matrix');
  const pilot = [...movable].sort((a, b) => pilotScore(b.job) - pilotScore(a.job))[0] ?? null;
  return { rows, movable, pilot };
}

/** The edits (line replacements) that move one planned job. */
function editsFor(row) {
  const { wf, job } = row;
  const ro = job.runsOn;
  if (row.status === 'move-matrix') {
    return row.entries.map((entry) => ({ line: entry.line, before: [wf.lines[entry.line]], after: [rewriteMatrixEntry(wf.lines[entry.line], entry, 'ci-router')] }));
  }
  const value = formatRunsOn(row.tags);
  if (ro.form === 'scalar' || ro.form === 'flow') {
    const original = wf.lines[ro.line];
    const head = /^(\s*runs-on:\s*)/.exec(original)[1];
    return [{ line: ro.line, before: [original], after: [`${head}${value}${ro.comment ? ` ${ro.comment}` : ''}`] }];
  }
  if (ro.form === 'block' && ro.itemLines.every((l, i) => l === ro.itemLines[0] + i)) {
    const first = ro.itemLines[0];
    const original = wf.lines.slice(first, first + ro.itemLines.length);
    const indent = /^(\s*-\s+)/.exec(original[0])[1];
    const { comment } = splitComment(original[0].replace(/^\s*-\s+/, ''));
    return [{ line: first, before: original, after: row.tags.map((tag, i) => `${indent}${tag}${i === 0 && comment ? ` ${comment}` : ''}`) }];
  }
  throw new Error(`cannot edit runs-on of ${row.key}`);
}

function applyEdits(lines, edits) {
  const next = [...lines];
  for (const edit of [...edits].sort((a, b) => b.line - a.line)) next.splice(edit.line, edit.before.length, ...edit.after);
  return next;
}

const manifestPath = (dir) => join(gitDir(dir), 'ci-router-migration.json');
const readManifest = (dir) => {
  const path = manifestPath(dir);
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : { version: 1, entries: [] };
};

function printPlan(plan, workflows, { apply: selected } = {}) {
  const body = plan.rows.map((r) => [
    r.key,
    currentValue(r.job),
    r.status === 'move' ? formatRunsOn(r.tags) : r.status === 'move-matrix' ? 'matrix entries -> ci-router' : '-',
    r.status === 'move' || r.status === 'move-matrix' ? (selected?.has(r.key) ? 'MOVE' : 'can move') : r.status === 'done' ? 'on CI Router' : r.status === 'manual' ? 'decide by hand' : 'keep',
    safe(r.reason),
  ]);
  out(table(['Job', 'runs-on now', 'runs-on after', 'Decision', 'Why'], body));
}

async function main() {
  const { flags, positionals } = parseArgs(process.argv.slice(2), { booleans: ['all', 'matrix', 'help'] });
  const command = positionals[0] ?? 'plan';
  if (flags.help || command === 'help') return out(HELP);
  if (!['plan', 'apply', 'rollback', 'retag', 'pr-body'].includes(command)) throw new UsageError(`unknown command ${safe(command)}. Use plan, apply, rollback, retag or pr-body`);
  const dir = resolve(flags.dir ?? '.');
  const mode = oneOf('mode', flags.mode, command === 'retag' ? ['cheap', 'fast', 'auto'] : ['cheap', 'fast']);
  const options = { mode, matrix: Boolean(flags.matrix) };

  if (command === 'rollback') return rollback(dir, flags);
  if (command === 'retag') return retag(dir, flags, mode);

  const workflows = loadWorkflows(dir, flags.workflow);
  const plan = buildPlan(workflows, options);

  if (command === 'plan') {
    out(`${workflows.length} workflow file${workflows.length === 1 ? '' : 's'}, ${plan.rows.length} jobs, ${plan.movable.length} can move.`);
    out();
    printPlan(plan, workflows);
    out();
    if (!plan.movable.length) return out('Nothing to move.');
    out(`Pilot job: ${plan.pilot.key}. Move it first: ${hint('migrate.mjs')} apply   (or pick one with --job FILE:JOB; --all moves every job marked can move).`);
    out('Before the first run: install the CI Router GitHub App on this repository and subscribe to a plan (docs: https://ci-router.com/docs/quickstart). Jobs on a repository the App cannot see stay queued on GitHub.');
    return;
  }

  if (command === 'pr-body') return out(prBody(dir, plan));

  let selected;
  if (flags.all) selected = plan.movable;
  else if (flags.job) {
    const row = plan.rows.find((r) => r.key === flags.job);
    if (!row) throw new UsageError(`no job ${safe(flags.job)}. Run plan to see FILE:JOB names`);
    if (row.status !== 'move' && row.status !== 'move-matrix') throw new UsageError(`${row.key} stays: ${safe(row.reason)}`);
    selected = [row];
  } else {
    if (!plan.pilot) return out('Nothing to move.');
    selected = [plan.pilot];
  }
  const manifest = readManifest(dir);
  for (const wf of workflows) {
    const mine = selected.filter((r) => r.wf === wf);
    if (!mine.length) continue;
    const edits = mine.flatMap((row) => editsFor(row).map((e) => ({ ...e, job: row.job.id })));
    writeFileSync(wf.path, applyEdits(wf.lines, edits).join(wf.eol));
    for (const e of edits) manifest.entries.push({ file: relative(dir, wf.path), job: e.job, line: e.line, before: e.before, after: e.after });
  }
  writeFileSync(manifestPath(dir), `${JSON.stringify(manifest, null, 2)}\n`);
  out(`Moved ${selected.length} job${selected.length === 1 ? '' : 's'}:`);
  for (const row of selected) out(`  ${row.key}: ${currentValue(row.job)} -> ${row.status === 'move' ? formatRunsOn(row.tags) : 'matrix entries -> ci-router'}`);
  const rest = plan.movable.length - selected.length;
  if (rest > 0 && !flags.all) out(`\n${rest} more job${rest === 1 ? '' : 's'} can move. Move them after this one's first runs pass: ${hint('migrate.mjs')} apply --all`);
  out(`\nNext: review with git diff, commit on a branch, open a pull request (${hint('migrate.mjs')} pr-body writes its description). Undo with: ${hint('migrate.mjs')} rollback --all (it also undoes retag edits)`);
}

/** Change the routing mode or the size pin of a job that already runs on CI Router. */
function retag(dir, flags, mode) {
  if (!flags.job) throw new UsageError('retag needs --job FILE:JOB');
  const size = flags.size === undefined ? undefined : flags.size === 'auto' ? 'auto' : oneOf('size', flags.size, SIZES.map((n) => `${n}cpu`));
  if (mode === undefined && size === undefined) throw new UsageError('retag needs --mode cheap|fast|auto or --size Ncpu|auto');
  const workflows = loadWorkflows(dir, flags.workflow ?? flags.job.split(':')[0]);
  const wf = workflows[0];
  const job = wf.jobs.find((j) => `${wf.file}:${j.id}` === flags.job);
  if (!job) throw new UsageError(`no job ${safe(flags.job)}. Run plan to see FILE:JOB names`);
  const ro = job.runsOn;
  if (!ro || !ro.items || !ro.items.some((i) => i.toLowerCase() === 'ci-router')) throw new UsageError(`${flags.job} is not on CI Router yet. Use apply first`);
  let tags = ro.items.filter((tag) => !(mode !== undefined && /^(cheap|fast|eco)$/i.test(tag)) && !(size !== undefined && /^\d+cpu$/i.test(tag)));
  if (mode && mode !== 'auto') tags.push(mode);
  if (size && size !== 'auto') tags.push(size);
  const edits = editsFor({ wf, job, status: 'move', key: flags.job, tags });
  const lines = applyEdits(wf.lines, edits);
  writeFileSync(wf.path, lines.join(wf.eol));
  const manifest = readManifest(dir);
  for (const e of edits) manifest.entries.push({ file: relative(dir, wf.path), job: job.id, line: e.line, before: e.before, after: e.after });
  writeFileSync(manifestPath(dir), `${JSON.stringify(manifest, null, 2)}\n`);
  out(`${flags.job}: runs-on is now ${formatRunsOn(tags)}. Undo with: ${hint('migrate.mjs')} rollback --job ${flags.job}`);
}

function rollback(dir, flags) {
  const manifest = readManifest(dir);
  if (!manifest.entries.length) return out('No recorded migration to roll back. Set each moved job\'s runs-on back to the value it had (the pull request description lists them), or revert the commit.');
  if (!flags.all && !flags.job) throw new UsageError('rollback needs --all or --job FILE:JOB');
  const keep = [];
  let restored = 0;
  const byFile = new Map();
  for (const entry of manifest.entries) {
    const match = flags.all || flags.job === `${entry.file.split('/').pop()}:${entry.job}`;
    if (!match) keep.push(entry);
    else (byFile.get(entry.file) ?? byFile.set(entry.file, []).get(entry.file)).push(entry);
  }
  for (const [file, entries] of byFile) {
    const path = join(dir, file);
    const text = readFileSync(path, 'utf8');
    const eol = text.includes('\r\n') ? '\r\n' : '\n';
    let lines = text.split(/\r?\n/);
    for (const entry of [...entries].reverse()) {
      const at = findBlock(lines, entry.after, entry.line);
      if (at === -1) {
        out(`Could not find the moved lines of ${file}:${entry.job} (changed since). Restore by hand: ${entry.before.join(' | ').trim()}`);
        keep.push(entry);
        continue;
      }
      lines.splice(at, entry.after.length, ...entry.before);
      restored++;
    }
    writeFileSync(path, lines.join(eol));
  }
  writeFileSync(manifestPath(dir), `${JSON.stringify({ version: 1, entries: keep }, null, 2)}\n`);
  out(`Restored ${restored} edit${restored === 1 ? '' : 's'}. Review with git diff.`);
}

function findBlock(lines, block, near) {
  let best = -1;
  for (let i = 0; i + block.length <= lines.length; i++)
    if (block.every((l, k) => lines[i + k] === l) && (best === -1 || Math.abs(i - near) < Math.abs(best - near))) best = i;
  return best;
}

function prBody(dir, plan) {
  const manifest = readManifest(dir);
  const moved = manifest.entries;
  const kept = plan.rows.filter((r) => r.status === 'keep' || r.status === 'manual');
  const lines = ['## Run these jobs on CI Router', '', 'Changes `runs-on` only. Steps, secrets, logs and check names stay the same.', ''];
  lines.push('### Moved', '');
  if (!moved.length) lines.push('_None recorded. Run `apply` first._');
  for (const m of moved) lines.push(`- \`${m.file}\` job \`${m.job}\`: \`${m.before.map((l) => l.trim()).join(' ')}\` -> \`${m.after.map((l) => l.trim()).join(' ')}\``);
  lines.push('', '### Left alone', '');
  if (!kept.length) lines.push('_None._');
  for (const r of kept) lines.push(`- \`${r.key}\` (\`${currentValue(r.job)}\`): ${safe(r.reason)}`);
  lines.push('', '### Roll back', '', 'Set a job\'s `runs-on` back to the value in the Moved list and push. The next run uses the previous runner. Nothing else changes.', '');
  lines.push('A missing tool is the usual first failure: CI Router machines start from a small image, so add the job\'s `setup-*` step. See https://ci-router.com/docs/runners/tools');
  return lines.join('\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await run(main);
