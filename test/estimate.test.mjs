import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CATALOG, FIXTURES, runScript, stubApi } from './helpers.mjs';

const env = (api) => ({ CI_ROUTER_API_URL: api.url, PATH: `${FIXTURES}/bin:${process.env.PATH}` });

test('manual minutes need no GitHub access and print the pricing page figures', async () => {
  const api = await stubApi({ 'GET /v1/public/providers': CATALOG });
  const r = await runScript('estimate.mjs', ['--minutes', '5000', '--vcpu', '2'], { env: { CI_ROUTER_API_URL: api.url } });
  api.close();
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /GitHub-hosted\s+\$30 a month/);
  assert.match(r.stdout, /CI Router\s+\$25 a month \(Starter plan/);
  assert.match(r.stdout, /1\.2x cheaper/);
  assert.equal(api.requests[0].auth, undefined, 'the public catalog is read without a key');
});

test('repository mode prices GitHub-hosted jobs and lists what it leaves out', async () => {
  const api = await stubApi({ 'GET /v1/public/providers': CATALOG });
  const r = await runScript('estimate.mjs', ['--repo', 'acme/web', '--json'], { env: env(api) });
  api.close();
  assert.equal(r.code, 0, r.stderr);
  const report = JSON.parse(r.stdout);
  // 20 runs, each with 10 min at 2 vCPU, 5 at 4 vCPU, 3 at 8 vCPU
  assert.equal(report.minutesByVcpu['2'], 200);
  assert.equal(report.minutesByVcpu['4'], 100);
  assert.equal(report.minutesByVcpu['8'], 60);
  assert.equal(report.repos[0].notPriced.macos, 140);
  assert.equal(report.repos[0].notPriced.arm64, 80);
  assert.equal(report.repos[0].notPriced.selfHosted, 40);
  assert.equal(report.estimate.github.totalCents, Math.round(200 * 0.6) + Math.round(100 * 1.2) + Math.round(60 * 2.2));
  assert.equal(report.estimate.router.totalCents, 2500);
});

test('a public repository gets no saving claim', async () => {
  const api = await stubApi({ 'GET /v1/public/providers': CATALOG });
  const r = await runScript('estimate.mjs', ['--repo', 'acme/open-source'], { env: env(api) });
  api.close();
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /free on public repositories/);
  assert.doesNotMatch(r.stdout, /You keep/);
});

test('bad input is rejected before any request', async () => {
  const r = await runScript('estimate.mjs', ['--repo', 'not a repo'], {});
  assert.equal(r.code, 1);
  assert.match(r.stderr, /OWNER\/NAME/);
});
