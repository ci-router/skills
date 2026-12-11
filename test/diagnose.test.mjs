import assert from 'node:assert/strict';
import { test } from 'node:test';
import { adviseJob } from '../skills/ci-router/scripts/lib/advice.mjs';
import { apiBase } from '../skills/ci-router/scripts/lib/api.mjs';
import { runScript, stubApi } from './helpers.mjs';

const why = (cls) => ({
  version: 1,
  githubRunId: '42',
  truncated: false,
  jobs: [{ githubJobId: '7', jobName: 'test', labels: ['ci-router'], routerJobId: 'job_1', class: cls, summary: 'The job ran out of memory on 4cpu.', evidence: [{ kind: 'mem_peak_pct', value: 99, threshold: 90, source: 'vm' }], action: { code: 'raise_size', summary: 'Add a size tag: runs-on: [ci-router, 8cpu].', command: null, docs: '/docs/runs-on' } }],
});
const time = { version: 1, githubRunId: '42', truncated: false, run: { wallSec: 600, blockingJob: { githubJobId: '7', wallSec: 600, largestPhase: 'steps' } }, jobs: [{ githubJobId: '7', jobName: 'test', wallSec: 600, phases: { queue_wait: 3, provision: 25, runner_start: 12, setup: 60, steps: 490, post: 10 }, stepTimes: [{ name: 'Run tests', phase: 'steps', sec: 480, conclusion: 'failure' }] }] };
const placement = { version: 1, jobs: [{ githubJobId: '7', machine: { provider: 'provider-a', size: 'medium', vcpus: 4, memoryGb: 16, arch: 'x64' }, reason: { code: 'first_run_default', summary: 'First run.' }, explanation: { mode: 'auto', sizePinned: false } }] };
const receipt = { jobs: [{ githubJobId: '7', jobName: 'test', runs: [{ routerRunId: 'run_9', placement: { provider: 'provider-a', sizeClass: 'medium' }, terminal: { startedAt: 'x', outcomeClass: 'oom', durationSec: 600, settlement: { customerChargeMicroUsd: 38000 } } }] }] };
const profile = { cpu: { avgPct: 62, peakPct: 100 }, memory: { peakPct: 99, above90Sec: 120 }, disk: { peakPct: 40 }, cohort: { runs: 12, cpuAvgPct: 58, memPeakPct: 69 } };

async function api(overrides = {}) {
  return stubApi({
    'GET /v1/diagnostics/why': why('oom'),
    'GET /v1/diagnostics/time': time,
    'GET /v1/diagnostics/placement': placement,
    'GET /v1/jobs/receipt': receipt,
    'GET /v1/diagnostics/profile': profile,
    ...overrides,
  });
}

test('why explains an out-of-memory job with evidence, action, phases and a size suggestion', async () => {
  const stub = await api();
  const r = await runScript('diagnose.mjs', ['why', 'https://github.com/acme/web/actions/runs/42'], { env: { CI_ROUTER_API_URL: stub.url, CI_ROUTER_API_KEY: 'sk-cir_testkey123' } });
  stub.close();
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /== test \(job 7\) \[oom\]/);
  assert.match(r.stdout, /evidence: mem_peak_pct = 99 \(threshold 90\) \[vm\]/);
  assert.match(r.stdout, /action \(raise_size\)/);
  assert.match(r.stdout, /slowest steps: Run tests 8m 00s/);
  assert.match(r.stdout, /machine: 4 vCPU, 16 GB/);
  assert.match(r.stdout, /use: CPU 62% avg \/ 100% peak, memory peak 99%/);
  assert.match(r.stdout, /suggestion: Memory peaked at 99%\. Raise the size: `runs-on: \[ci-router, 8cpu\]`/);
  assert.match(r.stdout, /cost: \$0\.0380/);
  const call = stub.requests.find((q) => q.path === '/v1/diagnostics/why');
  assert.deepEqual(call.query, { githubRunId: '42' });
  assert.equal(call.auth, 'Bearer sk-cir_testkey123');
  assert.equal(stub.requests.find((q) => q.path === '/v1/diagnostics/profile').query.runId, 'run_9');
});

test('a missing key stops with the one step the user needs, and sends nothing', async () => {
  const stub = await api();
  const r = await runScript('diagnose.mjs', ['why', '42'], { env: { CI_ROUTER_API_URL: stub.url } });
  stub.close();
  assert.equal(r.code, 2);
  assert.match(r.stderr, /CI_ROUTER_API_KEY is not set/);
  assert.equal(stub.requests.length, 0);
});

test('errors map to exit codes and never echo the key', async () => {
  const stub = await stubApi({ 'GET /v1/diagnostics/why': { __status: 401, body: { error: 'unauthorized', message: 'unknown or revoked key' } }, 'GET /v1/diagnostics/time': time, 'GET /v1/diagnostics/placement': placement, 'GET /v1/jobs/receipt': receipt });
  const r = await runScript('diagnose.mjs', ['why', '42'], { env: { CI_ROUTER_API_URL: stub.url, CI_ROUTER_API_KEY: 'sk-cir_secretvalue99' } });
  stub.close();
  assert.equal(r.code, 2);
  assert.match(r.stderr, /answered 401 unauthorized/);
  assert.doesNotMatch(r.stdout + r.stderr, /secretvalue99/);
});

test('the key only goes to a CI Router host or a local server', () => {
  assert.equal(apiBase({}), 'https://api.ci-router.com');
  assert.equal(apiBase({ CI_ROUTER_API_URL: 'https://api.stg.ci-router.com/' }), 'https://api.stg.ci-router.com');
  assert.equal(apiBase({ CI_ROUTER_API_URL: 'http://127.0.0.1:3001' }), 'http://127.0.0.1:3001');
  assert.throws(() => apiBase({ CI_ROUTER_API_URL: 'https://evil.example.com' }), /ci-router\.com host/);
  assert.throws(() => apiBase({ CI_ROUTER_API_URL: 'https://ci-router.com.evil.test' }), /ci-router\.com host/);
  assert.throws(() => apiBase({ CI_ROUTER_API_URL: 'http://api.ci-router.com' }), /ci-router\.com host/);
});

test('bad targets are rejected locally', async () => {
  const r = await runScript('diagnose.mjs', ['why', 'https://evil.example/actions/runs/1'], { env: { CI_ROUTER_API_KEY: 'sk-cir_testkey123' } });
  assert.equal(r.code, 1);
  assert.match(r.stderr, /numeric run id or/);
});

test('reset-route writes only with --yes', async () => {
  const stub = await stubApi({ 'DELETE /v1/routing/policies': { ok: true } });
  const env = { CI_ROUTER_API_URL: stub.url, CI_ROUTER_API_KEY: 'sk-cir_testkey123' };
  const no = await runScript('diagnose.mjs', ['reset-route', '--repo', 'a/b', '--workflow', 'CI', '--job', 'test'], { env });
  assert.equal(no.code, 1);
  assert.equal(stub.requests.length, 0);
  const yes = await runScript('diagnose.mjs', ['reset-route', '--repo', 'a/b', '--workflow', 'CI', '--job', 'test', '--yes'], { env });
  stub.close();
  assert.equal(yes.code, 0, yes.stderr);
  assert.deepEqual(stub.requests[0].query, { repo: 'a/b', workflow: 'CI', job: 'test' });
});

test('advice is deterministic and quotes its numbers', () => {
  const idle = adviseJob({ wallSec: 600, phases: { steps: 500, setup: 20 }, vcpus: 8, sizePinned: true, cpuAvgPct: 8, memPeakPct: 20 });
  assert.match(idle[0], /mostly idle: CPU 8% average, memory peak 20%.*Remove the size tag/);
  const cpu = adviseJob({ wallSec: 600, phases: { steps: 500 }, vcpus: 4, cpuAvgPct: 92, cpuPeakPct: 100, memPeakPct: 50 });
  assert.match(cpu[0], /CPU-bound: 92% average.*\[ci-router, 8cpu\]/);
  const setup = adviseJob({ wallSec: 300, phases: { setup: 150, steps: 120 }, vcpus: 2 });
  assert.match(setup[0], /Setup .* took 2m 30s of 5m 00s/);
  assert.deepEqual(adviseJob({ wallSec: 0, phases: {} }), []);
});
