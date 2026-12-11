import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { FIXTURES, runScript } from './helpers.mjs';

function sample() {
  const dir = mkdtempSync(join(tmpdir(), 'cir-skill-'));
  cpSync(join(FIXTURES, 'sample-repo'), dir, { recursive: true });
  const git = (...a) => execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8' });
  git('init', '-q', '-b', 'main');
  git('add', '-A');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init');
  return { dir, git };
}
const ci = (dir) => readFileSync(join(dir, '.github/workflows/ci.yml'), 'utf8');

test('plan separates what moves from what stays, with a reason', async () => {
  const { dir } = sample();
  const r = await runScript('migrate.mjs', ['plan', '--dir', dir]);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /ci\.yml:build\s+ubuntu-latest-8-cores\s+\[ci-router, 8cpu\]/);
  assert.match(r.stdout, /ci\.yml:build-arm\s+ubuntu-24\.04-arm\s+\[ci-router, arm64\]/);
  assert.match(r.stdout, /ci\.yml:mac\s+macos-14\s+-\s+keep\s+macOS runner/);
  assert.match(r.stdout, /release\.yml:deploy-prod\s+ubuntu-latest\s+-\s+keep\s+uses a protected environment/);
  assert.match(r.stdout, /release\.yml:publish\s+ubuntu-latest\s+-\s+keep\s+looks like a deploy or release job/);
  assert.match(r.stdout, /ci\.yml:call\s+-\s+-\s+keep\s+calls a reusable workflow/);
  assert.match(r.stdout, /huge\s+ubuntu-latest-64-cores\s+-\s+keep\s+64 cores/);
  assert.match(r.stdout, /Pilot job: ci\.yml:test/);
});

test('apply moves only the pilot job, and rollback restores the file byte for byte', async () => {
  const { dir, git } = sample();
  const before = ci(dir);
  const applied = await runScript('migrate.mjs', ['apply', '--dir', dir]);
  assert.equal(applied.code, 0, applied.stderr);
  const diff = git('diff', '-U0');
  assert.match(diff, /-\s+runs-on: "ubuntu-24\.04"\n\+\s+runs-on: ci-router\n/);
  assert.equal((diff.match(/^[-+] /gm) ?? []).length, 2, 'exactly one line changes');
  const rolled = await runScript('migrate.mjs', ['rollback', '--dir', dir, '--all']);
  assert.equal(rolled.code, 0, rolled.stderr);
  assert.equal(ci(dir), before);
});

test('apply --all keeps comments, sizes and arch, and leaves the kept jobs untouched', async () => {
  const { dir } = sample();
  const r = await runScript('migrate.mjs', ['apply', '--dir', dir, '--all', '--mode', 'fast']);
  assert.equal(r.code, 0, r.stderr);
  const text = ci(dir);
  assert.match(text, /runs-on: \[ci-router, fast\] # fast checks/);
  assert.match(text, /runs-on: \[ci-router, fast, 8cpu\]/);
  assert.match(text, /runs-on: \[ci-router, fast, arm64\]/);
  assert.match(text, /runs-on: macos-14/);
  assert.match(text, /runs-on: \[self-hosted, linux\]/);
  assert.match(text, /runs-on: \$\{\{ matrix\.os \}\}/);
  const release = readFileSync(join(dir, '.github/workflows/release.yml'), 'utf8');
  assert.match(release, /publish:\n    runs-on: ubuntu-latest/);
});

test('--matrix rewrites Ubuntu entries of a matrix-driven runs-on and nothing else', async () => {
  const { dir } = sample();
  const r = await runScript('migrate.mjs', ['apply', '--dir', dir, '--all', '--matrix']);
  assert.equal(r.code, 0, r.stderr);
  const text = ci(dir);
  assert.match(text, /os: \[ci-router, macos-latest, windows-latest\]/);
  assert.match(text, /- runner: ci-router\n\s+target: x64/);
  assert.match(text, /- runner: ubuntu-24\.04-arm/);
});

test('retag switches mode and size of a job already on CI Router', async () => {
  const { dir } = sample();
  await runScript('migrate.mjs', ['apply', '--dir', dir, '--job', 'ci.yml:test']);
  const r = await runScript('migrate.mjs', ['retag', '--dir', dir, '--job', 'ci.yml:test', '--mode', 'cheap', '--size', '4cpu']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(ci(dir), /runs-on: \[ci-router, cheap, 4cpu\]/);
  const unpinned = await runScript('migrate.mjs', ['retag', '--dir', dir, '--job', 'ci.yml:test', '--size', 'auto']);
  assert.equal(unpinned.code, 0, unpinned.stderr);
  assert.match(ci(dir), /runs-on: \[ci-router, cheap\]/);
  const notYet = await runScript('migrate.mjs', ['retag', '--dir', dir, '--job', 'ci.yml:lint', '--mode', 'fast']);
  assert.equal(notYet.code, 1);
});

test('pr-body lists moved jobs with their old value, and the jobs left alone', async () => {
  const { dir } = sample();
  await runScript('migrate.mjs', ['apply', '--dir', dir]);
  const r = await runScript('migrate.mjs', ['pr-body', '--dir', dir]);
  assert.match(r.stdout, /job `test`: `runs-on: "ubuntu-24\.04"` -> `runs-on: ci-router`/);
  assert.match(r.stdout, /### Left alone/);
  assert.match(r.stdout, /### Roll back/);
});

test('apply refuses a job that stays', async () => {
  const { dir } = sample();
  const r = await runScript('migrate.mjs', ['apply', '--dir', dir, '--job', 'ci.yml:mac']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /stays/);
});
