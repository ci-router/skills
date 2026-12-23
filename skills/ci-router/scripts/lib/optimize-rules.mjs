/**
 * Static checks for the optimize audit. Each finding names a rule id that references/optimize.md explains
 * with the YAML change and when not to apply it. A finding says what the file does today, never a guess about
 * what the repository needs: a rule that cannot see enough stays silent.
 */
import { describeLabel } from './labels.mjs';
import { deployReason, indentOf, isBlank, splitComment, unquote } from './workflow.mjs';

const HISTORY_WORDS = /\b(git\s+(describe|log|diff|tag|rev-list|merge-base|blame)|changelog|semantic-release|release-please|standard-version|lerna|nx\s+affected|turbo\b.*--filter|--since|fetch-tags|github\.event\.before)\b/i;

/** The workflow's top-level `on:` triggers: { events: Set, pushFiltered, pathFiltered, crons }. */
export function readTriggers(lines) {
  const at = lines.findIndex((l) => /^(on|"on"|'on'):/.test(l));
  const result = { events: new Set(), pushFiltered: false, pathFiltered: false, crons: [], line: at };
  if (at === -1) return result;
  const rest = splitComment(lines[at].replace(/^(on|"on"|'on'):/, '')).value.trim();
  if (rest.startsWith('[')) {
    for (const e of rest.slice(1, -1).split(',')) result.events.add(unquote(e));
    return result;
  }
  if (rest) {
    result.events.add(unquote(rest));
    return result;
  }
  let childIndent = null;
  let current = null;
  for (let i = at + 1; i < lines.length; i++) {
    if (isBlank(lines[i])) continue;
    const ind = indentOf(lines[i]);
    if (ind === 0) break;
    childIndent ??= ind;
    if (ind === childIndent) {
      const m = /^\s*([A-Za-z_]+):/.exec(lines[i]);
      current = m ? m[1] : null;
      if (current) result.events.add(current);
      continue;
    }
    if (current === 'push' && /^\s*(branches|branches-ignore|tags|tags-ignore):/.test(lines[i])) result.pushFiltered = true;
    if (/^\s*(paths|paths-ignore):/.test(lines[i])) result.pathFiltered = true;
    if (current === 'schedule') {
      const m = /cron:\s*['"]?([^'"#]+?)['"]?\s*(#.*)?$/.exec(lines[i]);
      if (m) result.crons.push({ cron: m[1].trim(), line: i });
    }
  }
  return result;
}

/** A command at the start of a line or after `&&`, `;` or `|`, so a quoted or echoed one does not count. */
const command = (pattern) => new RegExp(`(?:^|[;&|])[ \\t]*(?:sudo[ \\t]+|corepack[ \\t]+)?${pattern}`, 'm');
const NPM = command('npm[ \\t]+(ci|install|i)\\b(?![^\\n]*[ \\t](-g|--global)\\b)');
const YARN = command('yarn([ \\t]+install\\b|([ \\t]+--[\\w-]+)*[ \\t]*($|[;&|]))');
const PNPM = command('pnpm[ \\t]+(-{1,2}[\\w-]+(=\\S+)?[ \\t]+)*(install|i)\\b');
const MAVEN = command('(\\./)?mvnw?[ \\t][^\\n]*\\b(compile|test|package|verify|install|deploy|dependency:[\\w-]+)\\b');
// A task name, not only options: `gradlew --help` resolves nothing.
const GRADLE = command('(\\./)?gradlew?([ \\t]+-\\S+)*[ \\t]+(?!help\\b)[A-Za-z:]');

/** [lockfile, value for the hint, a command that installs with that package manager] */
const SETUP_CACHE = [
  { re: /actions\/setup-node@/, name: 'setup-node', lock: [['package-lock.json', 'cache: npm', NPM], ['yarn.lock', 'cache: yarn', YARN], ['pnpm-lock.yaml', 'cache: pnpm', PNPM]] },
  { re: /actions\/setup-python@/, name: 'setup-python', lock: [
    ['requirements.txt', 'cache: pip', command('(python3?[ \\t]+-m[ \\t]+)?pip3?[ \\t]+install\\b')],
    ['Pipfile.lock', 'cache: pipenv', command('pipenv[ \\t]+(install|sync)\\b')],
    ['poetry.lock', 'cache: poetry', command('poetry[ \\t]+install\\b')],
  ] },
  { re: /actions\/setup-java@/, name: 'setup-java', lock: [['pom.xml', 'cache: maven', MAVEN], ['build.gradle', 'cache: gradle', GRADLE], ['build.gradle.kts', 'cache: gradle', GRADLE]] },
  { re: /actions\/setup-ruby@|ruby\/setup-ruby@/, name: 'setup-ruby', lock: [['Gemfile.lock', 'bundler-cache: true', command('bundle[ \\t]+(install|exec)\\b')]] },
  { re: /actions\/setup-dotnet@/, name: 'setup-dotnet', lock: [['packages.lock.json', 'cache: true', command('dotnet[ \\t]+(restore|build|test|publish)\\b')]] },
];

/** The shell text of a job's `run:` steps, without comment lines. */
function runText(lines, job) {
  const commands = [];
  for (let i = job.start; i < job.end; i++) {
    const m = /^(\s*(?:-\s+)?)run:\s*(.*)$/.exec(lines[i]);
    if (!m) continue;
    if (!/^[|>]/.test(m[2])) {
      commands.push(unquote(splitComment(m[2]).value.trim()));
      continue;
    }
    while (i + 1 < job.end && (isBlank(lines[i + 1]) || indentOf(lines[i + 1]) > m[1].length)) commands.push(lines[++i].trim());
  }
  // Quoted text is data, so a `;` or a command name inside it starts nothing.
  return commands.filter((c) => !c.startsWith('#')).join('\n').replace(/'[^'\n]*'|"(?:\\.|[^"\\\n])*"/g, '""');
}

/**
 * @param wf { file, lines, jobs }  a workflow from migrate's loader
 * @param repo { has(path): boolean, dockerfiles: [{ path, lines }], hasDocs: boolean }
 */
export function auditWorkflow(wf, repo) {
  const findings = [];
  const add = (rule, line, message, extra = {}) => findings.push({ rule, file: wf.file, line: line + 1, message, ...extra });
  const triggers = readTriggers(wf.lines);
  const onPr = triggers.events.has('pull_request') || triggers.events.has('pull_request_target');
  const hasConcurrency = wf.lines.some((l) => /^concurrency:/.test(l));
  const shipsSomething = wf.jobs.some((j) => deployReason(wf.lines, j));
  const jobText = (job) => wf.lines.slice(job.start, job.end).join('\n');

  const jobsAt = wf.lines.findIndex((l) => /^jobs:/.test(l));
  if (jobsAt !== -1 && onPr && !hasConcurrency && !wf.jobs.some((j) => j.keys.concurrency)) {
    add('concurrency', jobsAt, 'No concurrency group: every push to a pull request keeps the older run going.', { fix: shipsSomething ? null : 'auto' });
  }
  if (triggers.events.has('push') && onPr && !triggers.pushFiltered)
    add('duplicate-triggers', triggers.line, 'Runs on every push and on pull_request: a commit on a pull request branch is tested twice.');
  if (onPr && !triggers.pathFiltered && repo.hasDocs)
    add('paths', triggers.line, 'No path filter, and the repository has documentation: docs-only changes run every job.');
  for (const c of triggers.crons) {
    const minute = c.cron.split(/\s+/)[0];
    if (/^\*(\/([1-9]|1[0-4]))?$/.test(minute)) add('schedule', c.line, `Scheduled every ${minute === '*' ? 'minute' : `${minute.slice(2)} minutes`}.`);
  }

  for (const job of wf.jobs) {
    const text = jobText(job);
    if (job.uses) continue;
    if (!job.keys['timeout-minutes'] && job.runsOn) {
      const ships = deployReason(wf.lines, job);
      add('timeout', job.start, `Job ${job.id} has no timeout-minutes: a hung job runs for up to 6 hours.${ships ? ' It ships something: set its timeout by hand, from its p95 time.' : ''}`, { job: job.id, fix: ships ? null : 'auto' });
    }
    const ro = job.runsOn;
    if (ro?.items) {
      const labels = ro.items.map(describeLabel);
      const big = labels.find((l) => l.family === 'ubuntu' && l.cores !== null && l.cores >= 8);
      const onCiRouter = labels.some((l) => l.family === 'ci-router') || ro.items.some((t) => /^ci-router-macos$/i.test(t));
      if (big) add('right-size', ro.line, `Job ${job.id} runs on a larger runner (${big.cores} cores). Check its CPU use before paying for that size.`, { job: job.id });
      if (onCiRouter && ro.items.some((t) => /^\d+cpu$/i.test(t))) add('right-size', ro.line, `Job ${job.id} pins ${ro.items.find((t) => /^\d+cpu$/i.test(t))}. Does it need that size? A pin stops the router from sizing the job down.`, { job: job.id, pinned: true });
      if (labels.some((l) => l.family === 'ubuntu') && !onCiRouter && !labels.some((l) => l.family === 'self-hosted') && !deployReason(wf.lines, job)) add('route', ro.line, `Job ${job.id} runs on a GitHub-hosted runner.`, { job: job.id });
    }
    if (/fetch-depth:\s*0\b/.test(text) && !HISTORY_WORDS.test(text)) {
      const idx = wf.lines.findIndex((l, i) => i >= job.start && i < job.end && /fetch-depth:\s*0\b/.test(l));
      add('checkout', idx, `Job ${job.id} clones the full history and shows no step that reads it.`, { job: job.id });
    }
    for (const spec of SETUP_CACHE) {
      const m = wf.lines.findIndex((l, i) => i >= job.start && i < job.end && spec.re.test(l));
      if (m === -1) continue;
      let end = m + 1;
      while (end < job.end && indentOf(wf.lines[end]) > indentOf(wf.lines[m]) - 2 && !/^\s*-\s/.test(wf.lines[end])) end++;
      const block = wf.lines.slice(m, end).join('\n');
      if (/\bcache\b|bundler-cache/.test(block) || /actions\/cache@/.test(text)) continue;
      const hit = spec.lock.find(([file, , install]) => repo.has(file) && install.test(runText(wf.lines, job)));
      if (hit) add('cache', m, `Job ${job.id} uses ${spec.name} with no cache, installs dependencies, and the repository has ${hit[0]}.`, { job: job.id, hint: hit[1] });
    }
    const nm = wf.lines.findIndex((l, i) => i >= job.start && i < job.end && /^\s*(-\s+)?path:\s*.*node_modules/.test(l));
    if (nm !== -1) add('cache-node-modules', nm, `Job ${job.id} caches node_modules: cache the package manager's download store instead.`, { job: job.id });
    if (/\bdocker\s+build\b|docker\/build-push-action@/.test(text) && !/cache-from|--cache-from|type=gha|type=registry|buildx.*cache/.test(text)) {
      const idx = wf.lines.findIndex((l, i) => i >= job.start && i < job.end && /docker\s+build|docker\/build-push-action@/.test(l));
      add('docker-cache', idx, `Job ${job.id} builds an image with no layer cache: every run rebuilds every layer.`, { job: job.id });
    }
    const up = wf.lines.findIndex((l, i) => i >= job.start && i < job.end && /actions\/upload-artifact@/.test(l));
    if (up !== -1) {
      let end = up + 1;
      while (end < job.end && !/^\s*-\s/.test(wf.lines[end])) end++;
      if (!/retention-days/.test(wf.lines.slice(up, end).join('\n'))) add('artifact-retention', up, `Job ${job.id} uploads an artifact with the default 90-day retention.`, { job: job.id });
    }
    const mx = wf.lines.findIndex((l, i) => i >= job.start && i < job.end && /^\s*matrix:\s*$/.test(l));
    if (mx !== -1 && onPr) {
      let combos = 1;
      let axes = 0;
      const indent = indentOf(wf.lines[mx]);
      for (let i = mx + 1; i < job.end; i++) {
        if (isBlank(wf.lines[i])) continue;
        if (indentOf(wf.lines[i]) <= indent) break;
        const m = /^\s*([A-Za-z0-9_-]+):\s*\[(.*)\]\s*(#.*)?$/.exec(wf.lines[i]);
        if (m && m[1] !== 'include' && m[1] !== 'exclude') {
          combos *= Math.max(1, m[2].split(',').length);
          axes++;
        }
      }
      if (axes && combos >= 6) add('matrix', mx, `Job ${job.id} runs ${combos} matrix legs on every pull request.`, { job: job.id, combos });
    }
  }
  return findings;
}

/** Dockerfile lines that rewrite ownership of whole trees: each makes a layer as big as the tree. */
export function auditDockerfile(file, lines) {
  const out = [];
  lines.forEach((l, i) => {
    if (/^\s*RUN\s+.*\b(chown|chmod)\s+(-[A-Za-z]*R[A-Za-z]*)\b/.test(l)) out.push({ rule: 'docker-chown', file, line: i + 1, message: 'chown -R or chmod -R copies every touched file into a new layer.' });
  });
  return out;
}

export const RULE_TITLES = {
  concurrency: 'Cancel superseded pull request runs',
  'duplicate-triggers': 'Stop testing the same commit twice',
  paths: 'Skip CI for docs-only changes',
  schedule: 'Run scheduled workflows less often',
  timeout: 'Set a timeout on every job',
  'right-size': 'Right-size the runner',
  route: 'Route the job to CI Router',
  checkout: 'Shallow checkout',
  cache: 'Cache dependencies',
  'cache-node-modules': 'Cache the package store, not node_modules',
  'docker-cache': 'Cache Docker layers',
  'docker-chown': 'Remove recursive chown from Dockerfiles',
  'artifact-retention': 'Shorten artifact retention',
  matrix: 'Trim the pull request matrix',
};
