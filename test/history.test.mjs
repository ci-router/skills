import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { CATALOG, FIXTURES, runScript, stubApi } from './helpers.mjs';

const busy = (extra = {}) => ({ PATH: `${FIXTURES}/bin:${process.env.PATH}`, FAKE_GH: 'busy', ...extra });

function repoWith(workflow, files = []) {
  const dir = mkdtempSync(join(tmpdir(), 'cir-hist-'));
  mkdirSync(join(dir, '.github/workflows'), { recursive: true });
  writeFileSync(join(dir, '.github/workflows/ci.yml'), workflow);
  for (const f of files) writeFileSync(join(dir, f), '');
  return dir;
}

const PINNED = `name: CI
on:
  pull_request:
jobs:
  browser:
    runs-on: [ci-router, 4cpu]
    steps:
      - run: echo hi
`;

const WORKFLOWS = {
  from: '2026-11-24',
  to: '2026-12-23',
  truncated: false,
  projects: [
    {
      repo: 'acme/web',
      costMicroUsd: 12_500_000,
      workflows: [
        {
          workflow: 'CI',
          jobs: [
            { job: 'browser', runs: 400, avgCpuPct: 10, avgMemPct: 22, costMicroUsd: 9_000_000, route: { sizeClass: 'medium' } },
            { job: 'build', runs: 400, avgCpuPct: 80, avgMemPct: 50, costMicroUsd: 3_000_000, route: { sizeClass: 'medium' } },
            { job: 'mem', runs: 400, avgCpuPct: 15, avgMemPct: 70, costMicroUsd: 500_000, route: { sizeClass: 'medium' } },
          ],
        },
      ],
    },
  ],
};

async function history(env, args = [], dir = repoWith(PINNED)) {
  const r = await runScript('optimize.mjs', ['audit', '--dir', dir, '--history', '--repo', 'acme/web', '--json', ...args], { env });
  assert.equal(r.code, 0, r.stderr);
  return JSON.parse(r.stdout).history;
}

test('only jobs on GitHub-hosted runners count as GitHub-hosted, and skipped jobs cost nothing', async () => {
  const none = await history(busy({ FAKE_RUNS: '40' }));
  assert.equal(none.githubHostedMinutes, 0);
  assert.equal(none.ciRouterMinutes, 160);
  assert.equal(none.otherRunnerMinutes, 160, 'a self-hosted runner labelled ubuntu-latest is not GitHub-hosted');
  const some = await history(busy({ FAKE_RUNS: '40', FAKE_HOSTED: '1' }));
  assert.equal(some.githubHostedMinutes, 160);
});

test('history reads past 1,000 runs, and superseded runs are found outside the job sample', async () => {
  const h = await history(busy({ FAKE_RUNS: '3000' }), ['--max-runs', '100']);
  assert.equal(h.listedRuns, 3000);
  assert.equal(h.sampledRuns, 100);
  assert.equal(h.complete, true);
  // Every branch has two overlapping runs: 1,500 superseded runs of 8 job minutes in 30 days.
  assert.equal(h.items.concurrency.runs, 1500);
  assert.equal(h.items.concurrency.minutes, 12_000);
  assert.equal(h.items['superseded-cancelled'].runs, 0);
  assert.match(h.window, /The oldest is only 2 days old/);
});

test('superseded runs that concurrency already cancelled are counted apart', async () => {
  const h = await history(busy({ FAKE_RUNS: '400', FAKE_CANCELLED: '1' }));
  assert.equal(h.items.concurrency.runs, 0);
  assert.equal(h.items['superseded-cancelled'].runs, 200);
  assert.equal(h.items['superseded-cancelled'].minutes, 1600);
});

test('a cut list says how long it really covers and scales by that', async () => {
  const h = await history(busy({ FAKE_RUNS: '3000' }), ['--max-list', '1440', '--max-runs', '100']);
  assert.equal(h.listedRuns, 1440);
  assert.equal(h.complete, false);
  assert.ok(Math.abs(h.coveredDays - 1) < 0.05, String(h.coveredDays));
  assert.match(h.window, /newest 1,440 completed runs, which cover only the last 24 hours of the 30 days/);
  assert.ok(Math.abs(h.items.concurrency.runs - 720 * 30) < 1000, String(h.items.concurrency.runs));
});

test('a list exactly as long as the cap is complete', async () => {
  const h = await history(busy({ FAKE_RUNS: '200' }), ['--max-list', '200', '--max-runs', '20']);
  assert.equal(h.listedRuns, 200);
  assert.equal(h.complete, true);
});

test('a standard label on a runner GitHub does not own is self-hosted', async () => {
  const { classifyJob } = await import('../skills/ci-router/scripts/lib/labels.mjs');
  assert.equal(classifyJob({ labels: ['ubuntu-latest'], runner_name: 'arc-42', runner_group_name: 'Build Fleet' }).kind, 'selfHosted');
  assert.equal(classifyJob({ labels: ['ubuntu-latest'], runner_name: 'GitHub Actions 7', runner_group_name: 'GitHub Actions' }).kind, 'priced');
  assert.equal(classifyJob({ labels: ['ubuntu-latest-8-cores'], runner_name: 'x_1', runner_group_name: 'Default Larger Runners' }).kind, 'priced');
  assert.equal(classifyJob({ labels: ['ubuntu-latest-8-cores'], runner_name: 'arc-42', runner_group_name: 'Build Fleet' }).kind, 'other');
});

test('a package-manager cache is suggested only when the job installs with it and the lockfile exists', async () => {
  const wf = (run) => `name: CI
on:
  pull_request:
jobs:
  a:
    runs-on: ci-router
    steps:
      - uses: actions/setup-node@v4
      - run: ${run}
`;
  const cacheFindings = async (run, files) => {
    const r = await runScript('optimize.mjs', ['audit', '--dir', repoWith(wf(run), files), '--json']);
    return JSON.parse(r.stdout).findings.filter((f) => f.rule === 'cache');
  };
  assert.equal((await cacheFindings('node scripts/check.mjs', ['pnpm-lock.yaml'])).length, 0);
  assert.equal((await cacheFindings('npm install -g pnpm', ['package-lock.json'])).length, 0);
  assert.equal((await cacheFindings('npm ci', ['pnpm-lock.yaml'])).length, 0);
  assert.equal((await cacheFindings("echo 'npm ci'", ['package-lock.json'])).length, 0);
  assert.equal((await cacheFindings('cd web && npm ci', ['package-lock.json'])).length, 1);
  assert.equal((await cacheFindings("|\n          echo 'To install; npm ci'", ['package-lock.json'])).length, 0);
  assert.equal((await cacheFindings('pnpm install --frozen-lockfile', ['pnpm-lock.yaml']))[0].hint, 'cache: pnpm');
  assert.equal((await cacheFindings('|\n          corepack enable\n          yarn --immutable', ['yarn.lock']))[0].hint, 'cache: yarn');
});

test('without a key a pinned size is a question', async () => {
  const r = await runScript('optimize.mjs', ['audit', '--dir', repoWith(PINNED)]);
  assert.match(r.stdout, /Job browser pins 4cpu\. Does it need that size\?/);
  assert.match(r.stdout, /set CI_ROUTER_API_KEY/);
});

test('with a key the audit shows each job size against its CPU and memory use', async () => {
  const api = await stubApi({ 'GET /v1/workflows': WORKFLOWS });
  const r = await runScript('optimize.mjs', ['audit', '--dir', repoWith(PINNED), '--repo', 'acme/web'], { env: { CI_ROUTER_API_URL: api.url, CI_ROUTER_API_KEY: 'sk-cir_testkey1234' } });
  api.close();
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /Job browser pins a size\. Averaged over its 400 runs: CPU 10%, memory peak 22% \(usual size 4 vCPU\)/);
  assert.match(r.stdout, /browser\s+400\s+4\s+10%\s+22%\s+\$9\.00\s+check a run, then try 2 vCPU/);
  assert.match(r.stdout, /mem\s+400\s+4\s+15%\s+70%.*keep 4 vCPU/);
  assert.doesNotMatch(r.stdout, /build\s+400.*try/);
  assert.doesNotMatch(r.stdout, /sk-cir_testkey1234/);
});

test('mixed routes are flagged, and macOS jobs get no Linux size advice', async () => {
  const job = (name, providerId, runs) => ({ job: name, runs: 100, avgCpuPct: 10, avgMemPct: 20, costMicroUsd: 1, route: { providerId, sizeClass: 'medium', runs } });
  const body = { ...WORKFLOWS, projects: [{ repo: 'acme/web', costMicroUsd: 3, workflows: [{ workflow: 'CI', jobs: [job('mixed', 'briq', 51), job('mac', 'groundbox-macos', 100)] }] }] };
  const api = await stubApi({ 'GET /v1/workflows': body });
  const r = await runScript('optimize.mjs', ['audit', '--dir', repoWith(PINNED), '--repo', 'acme/web'], { env: { CI_ROUTER_API_URL: api.url, CI_ROUTER_API_KEY: 'sk-cir_testkey1234' } });
  api.close();
  assert.match(r.stdout, /mixed\s+100\s+4.*routes are mixed/);
  assert.match(r.stdout, /mac\s+100\s+6\s/);
  assert.doesNotMatch(r.stdout, /mac\s+100.*try/);
});

test('a failed usage read does not fail the audit', async () => {
  const api = await stubApi({ 'GET /v1/workflows': { __status: 401, body: { error: 'unauthorized' } } });
  const r = await runScript('optimize.mjs', ['audit', '--dir', repoWith(PINNED), '--repo', 'acme/web'], { env: { CI_ROUTER_API_URL: api.url, CI_ROUTER_API_KEY: 'sk-cir_testkey1234' } });
  api.close();
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /usage not read: GET \/v1\/workflows answered 401/);
});

test('estimate on a repository already on CI Router says what it needs, and shows spend and size with a key', async () => {
  const api = await stubApi({ 'GET /v1/public/providers': CATALOG, 'GET /v1/workflows': WORKFLOWS });
  const env = busy({ FAKE_RUNS: '40', CI_ROUTER_API_URL: api.url });
  const without = await runScript('estimate.mjs', ['--repo', 'acme/web'], { env });
  const keyed = await runScript('estimate.mjs', ['--repo', 'acme/web'], { env: { ...env, CI_ROUTER_API_KEY: 'sk-cir_testkey1234' } });
  api.close();
  assert.equal(without.code, 0, without.stderr);
  assert.match(without.stdout, /already run on CI Router/);
  assert.match(without.stdout, /set CI_ROUTER_API_KEY/);
  assert.equal(keyed.code, 0, keyed.stderr);
  assert.match(keyed.stdout, /\$12\.50 spent/);
  assert.match(keyed.stdout, /then try 2 vCPU/);
});
