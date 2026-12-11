import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classifyRunnerLabels, describeLabel, labelCores } from '../skills/ci-router/scripts/lib/labels.mjs';

test('core counts are read from larger runner names', () => {
  assert.equal(labelCores('ubuntu-latest-8-cores'), 8);
  assert.equal(labelCores('ubuntu-24.04-4core'), 4);
  assert.equal(labelCores('linux-16cpu'), 16);
  assert.equal(labelCores('ubuntu-latest'), null);
  assert.equal(labelCores('ubuntu-24.04'), null);
});

test('labels are classified for the estimate', () => {
  assert.deepEqual(classifyRunnerLabels(['ubuntu-latest']), { kind: 'priced', vcpu: 2 });
  assert.deepEqual(classifyRunnerLabels(['ubuntu-22.04']), { kind: 'priced', vcpu: 2 });
  assert.deepEqual(classifyRunnerLabels(['ubuntu-latest-4-cores']), { kind: 'priced', vcpu: 4 });
  assert.deepEqual(classifyRunnerLabels(['ubuntu-latest-16-cores']), { kind: 'larger', vcpu: 16 });
  assert.deepEqual(classifyRunnerLabels(['ubuntu-24.04-arm']), { kind: 'arm' });
  assert.deepEqual(classifyRunnerLabels(['macos-14']), { kind: 'macos' });
  assert.deepEqual(classifyRunnerLabels(['windows-latest']), { kind: 'windows' });
  assert.deepEqual(classifyRunnerLabels(['self-hosted', 'linux']), { kind: 'selfHosted' });
  assert.deepEqual(classifyRunnerLabels(['ci-router', '4cpu']), { kind: 'ciRouter' });
  assert.deepEqual(classifyRunnerLabels(['my-gpu-box']), { kind: 'other' });
});

test('describeLabel flags 22.04 and arm', () => {
  assert.equal(describeLabel('ubuntu-22.04').version, '22.04');
  assert.equal(describeLabel('ubuntu-22.04-arm').arm, true);
  assert.equal(describeLabel('ubuntu-latest').arm, false);
});
