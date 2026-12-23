/** How CI Router reads a GitHub runner label. Shared by estimate.mjs and migrate.mjs. */

export const SIZES = [1, 2, 4, 8, 16];
const STANDARD = /^ubuntu-(latest|24\.04|22\.04)$/i;
const STANDARD_ARM = /^ubuntu-(latest|24\.04|22\.04)-arm(64)?$/i;
const STANDARD_VCPU = 2;

/** Cores in a larger-runner label name such as ubuntu-latest-8-cores, ubuntu-24.04-4core or my-runner-16cpu. */
export function labelCores(label) {
  const match = /(?:^|[-_ ])(\d{1,3})[-_ ]?(?:cores?|cpus?|vcpus?)(?![a-z])/i.exec(label);
  return match ? Number(match[1]) : null;
}

/**
 * Read one runner label.
 *   family: ci-router | self-hosted | macos | windows | ubuntu | other
 *   for ubuntu: arm (bool), cores (number or null), standard (bool: a plain GitHub image label)
 */
export function describeLabel(label) {
  const text = String(label).trim();
  const lower = text.toLowerCase();
  if (lower === 'ci-router') return { family: 'ci-router' };
  if (lower === 'self-hosted') return { family: 'self-hosted' };
  if (lower.startsWith('macos')) return { family: 'macos' };
  if (lower.startsWith('windows')) return { family: 'windows' };
  if (lower.startsWith('ubuntu')) {
    return {
      family: 'ubuntu',
      arm: /(^|[-_])arm(64)?([-_]|$)/.test(lower),
      cores: labelCores(text),
      standard: STANDARD.test(text) || STANDARD_ARM.test(text),
      version: /22\.04/.test(lower) ? '22.04' : null,
    };
  }
  return { family: 'other' };
}

/**
 * Classify the labels of one GitHub job for the estimate.
 * kind: ciRouter | selfHosted | macos | windows | arm | priced (with vcpu) | larger | other
 */
export function classifyRunnerLabels(labels) {
  const described = labels.map(describeLabel);
  if (labels.some((l) => String(l).toLowerCase() === 'ci-router-macos')) return { kind: 'ciRouter' };
  for (const [family, kind] of [['ci-router', 'ciRouter'], ['self-hosted', 'selfHosted'], ['macos', 'macos'], ['windows', 'windows']])
    if (described.some((d) => d.family === family)) return { kind };
  const ubuntu = described.find((d) => d.family === 'ubuntu');
  if (!ubuntu) return { kind: 'other' };
  if (ubuntu.arm) return { kind: 'arm' };
  if (ubuntu.cores !== null)
    return [2, 4, 8].includes(ubuntu.cores) ? { kind: 'priced', vcpu: ubuntu.cores } : { kind: 'larger', vcpu: ubuntu.cores };
  return ubuntu.standard ? { kind: 'priced', vcpu: STANDARD_VCPU } : { kind: 'other' };
}

/** GitHub-hosted kinds, among those {@link classifyJob} returns. */
export const HOSTED_KINDS = new Set(['priced', 'larger', 'macos', 'windows', 'arm']);

/**
 * Classify one job of the REST API by what ran it. Labels alone can lie: a self-hosted runner may carry
 * `ubuntu-latest`. A job counts as GitHub-hosted only when its runner or runner group says so. A sized
 * label in a custom group may be a GitHub larger runner or your own, so it is `other`, not priced.
 */
export function classifyJob(job) {
  const labels = job.labels ?? [];
  const result = classifyRunnerLabels(labels);
  const { runner_name: name, runner_group_name: group } = job;
  if (!HOSTED_KINDS.has(result.kind) || (!name && !group)) return result;
  if (group === 'GitHub Actions' || group === 'Default Larger Runners' || /^GitHub Actions/.test(name ?? '')) return result;
  const sized = labels.some((l) => labelCores(String(l)) !== null || /-(x?large)$/i.test(String(l)));
  return { kind: sized && group !== 'Default' ? 'other' : 'selfHosted' };
}
