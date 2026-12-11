import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { FIXTURES, runScript } from './helpers.mjs';

const copy = () => {
  const dir = mkdtempSync(join(tmpdir(), 'cir-opt-'));
  cpSync(join(FIXTURES, 'sample-repo'), dir, { recursive: true });
  return dir;
};

test('audit reports each rule with file and line', async () => {
  const r = await runScript('optimize.mjs', ['audit', '--dir', copy(), '--json']);
  assert.equal(r.code, 0, r.stderr);
  const { findings } = JSON.parse(r.stdout);
  const rules = new Set(findings.map((f) => f.rule));
  for (const rule of ['concurrency', 'duplicate-triggers', 'timeout', 'right-size', 'matrix', 'route']) assert.ok(rules.has(rule), rule);
  assert.ok(findings.every((f) => f.file && f.line > 0));
  assert.ok(!findings.some((f) => f.rule === 'timeout' && f.job === 'call'), 'a reusable-workflow caller gets no timeout');
});

test('audit spots Docker builds without a cache, chown -R, node_modules caches and full-history checkouts', async () => {
  const dir = copy();
  const { writeFileSync, mkdirSync } = await import('node:fs');
  writeFileSync(join(dir, 'Dockerfile'), 'FROM node:22\nCOPY . /app\nRUN chown -R app:app /app\n');
  mkdirSync(join(dir, 'docs'));
  writeFileSync(
    join(dir, '.github/workflows/img.yml'),
    `name: Img
on:
  pull_request:
jobs:
  image:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0
      - uses: actions/cache@v4
        with:
          path: node_modules
          key: nm
      - run: docker build -t app .
      - uses: actions/upload-artifact@v4
        with:
          name: x
          path: out
`,
  );
  const r = await runScript('optimize.mjs', ['audit', '--dir', dir, '--json']);
  const { findings } = JSON.parse(r.stdout);
  const rules = new Set(findings.map((f) => f.rule));
  for (const rule of ['docker-cache', 'docker-chown', 'cache-node-modules', 'checkout', 'artifact-retention', 'paths']) assert.ok(rules.has(rule), rule);
});

test('apply writes timeouts and a concurrency group only where safe', async () => {
  const dir = copy();
  const r = await runScript('optimize.mjs', ['apply', '--dir', dir, '--only', 'timeout,concurrency', '--timeout', '15']);
  assert.equal(r.code, 0, r.stderr);
  const ci = readFileSync(join(dir, '.github/workflows/ci.yml'), 'utf8');
  assert.match(ci, /concurrency:\n  group: \$\{\{ github\.workflow \}\}-\$\{\{ github\.event\.pull_request\.number \|\| github\.ref \}\}\n  cancel-in-progress: \$\{\{ github\.event_name == 'pull_request' \}\}\n\njobs:/);
  assert.match(ci, /runs-on: ubuntu-latest # fast checks\n    timeout-minutes: 15/);
  assert.match(ci, /- ubuntu-22\.04\n    timeout-minutes: 15/);
  assert.doesNotMatch(ci, /call:\n    uses: .*\n    timeout-minutes/);
  const release = readFileSync(join(dir, '.github/workflows/release.yml'), 'utf8');
  assert.doesNotMatch(release, /^concurrency:/m, 'a tag-triggered release workflow gets no concurrency group');
  const again = await runScript('optimize.mjs', ['apply', '--dir', dir, '--only', 'timeout,concurrency']);
  assert.match(again.stdout, /Nothing to change/);
});

test('apply rejects fixes it does not guarantee', async () => {
  const r = await runScript('optimize.mjs', ['apply', '--dir', copy(), '--only', 'cache']);
  assert.equal(r.code, 1);
});

test('--history estimates minutes from run history', async () => {
  const dir = copy();
  const r = await runScript('optimize.mjs', ['audit', '--dir', dir, '--history', '--repo', 'acme/web', '--json'], { env: { PATH: `${FIXTURES}/bin:${process.env.PATH}` } });
  assert.equal(r.code, 0, r.stderr);
  const { history } = JSON.parse(r.stdout);
  assert.equal(history.sampledRuns, 20);
  assert.ok(history.items.concurrency.minutes > 0);
  assert.ok(history.items.bots.minutes > 0);
  assert.ok(history.items.paths.minutes > 0);
});
