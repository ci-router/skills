/**
 * Turn the diagnostics numbers into plain next steps. Deterministic: the same numbers always give the same text.
 * Thresholds are heuristics, listed in references/diagnosis.md. Every figure quoted comes from an API response.
 */
import { hint, sec } from './format.mjs';

const NEXT_SIZE = { 1: 2, 2: 4, 4: 8, 8: 16 };

const share = (part, whole) => (whole > 0 && part != null ? part / whole : 0);

/**
 * @param job { wallSec, phases, vcpus, sizePinned, mode, cpuAvgPct, cpuPeakPct, memPeakPct, memAbove90Sec }
 * @returns string[] of suggestions, most useful first
 */
export function adviseJob(job) {
  const tips = [];
  const wall = job.wallSec;
  const p = job.phases ?? {};
  if (!(wall > 0)) return tips;
  const wait = p.queue_wait ?? 0;
  const start = (p.provision ?? 0) + (p.runner_start ?? 0);
  const setup = p.setup ?? 0;
  const steps = p.steps ?? 0;
  if (share(wait, wall) >= 0.25 && wait >= 20)
    tips.push(`Waiting for a machine took ${sec(wait)} of ${sec(wall)}. Run \`${hint('diagnose.mjs')} status\` to check for refused jobs or low credit. Mode \`fast\` prefers faster providers.`);
  if (share(start, wall) >= 0.35 && start >= 20)
    tips.push(`Starting the machine took ${sec(start)} of ${sec(wall)}. Every job pays it once, so merge short jobs that run back to back.`);
  if (share(setup, wall) >= 0.3 && setup >= 30)
    tips.push(`Setup (checkout, toolchains, cache restore) took ${sec(setup)} of ${sec(wall)}. Turn on the dependency cache and use the \`cache:\` input of the setup-* actions.`);
  if (share(steps, wall) >= 0.55) {
    const next = NEXT_SIZE[job.vcpus];
    const bigger = next ? `\`runs-on: [ci-router, ${next}cpu]\`` : 'a larger size';
    if ((job.memAbove90Sec ?? 0) > 0 || (job.memPeakPct ?? 0) >= 90)
      tips.push(`Memory peaked at ${Math.round(job.memPeakPct)}%. Raise the size: ${bigger}.${job.sizePinned ? '' : ' The router also moves the next run up on its own after an out-of-memory kill.'}`);
    else if ((job.cpuAvgPct ?? 0) >= 75)
      tips.push(`The job is CPU-bound: ${Math.round(job.cpuAvgPct)}% average, ${Math.round(job.cpuPeakPct ?? job.cpuAvgPct)}% peak, ${sec(steps)} in steps. A bigger size shortens it: ${bigger}, or add the \`fast\` tag.`);
    else if (job.cpuAvgPct != null && job.cpuAvgPct < 35 && (job.memPeakPct ?? 100) < 60)
      tips.push(`The machine is mostly idle: CPU ${Math.round(job.cpuAvgPct)}% average, memory peak ${Math.round(job.memPeakPct ?? 0)}%. ${job.sizePinned ? 'Remove the size tag so the router can size it down, or add the `cheap` tag. ' : 'Add the `cheap` tag to pay less at the same speed. '}To cut time, split independent steps into parallel jobs.`);
    else if (job.cpuAvgPct == null) tips.push(`Steps took ${sec(steps)} of ${sec(wall)}. Run \`${hint('diagnose.mjs')} why RUN_ID\` on a recent run for its slowest steps and its CPU and memory use.`);
  }
  return tips;
}

/** The same phase rules on typical (p50) numbers for one job of `time/repo`; CPU and memory are not in that response. */
export function adviseRow(row) {
  const p50 = (name) => row.phases?.[name]?.p50 ?? 0;
  return adviseJob({
    wallSec: row.wall?.p50,
    phases: { queue_wait: p50('queue_wait'), provision: p50('provision'), runner_start: p50('runner_start'), setup: p50('setup'), steps: p50('steps') },
  });
}

export const largestPhase = (phases) =>
  Object.entries(phases ?? {})
    .filter(([, v]) => v != null)
    .sort((a, b) => b[1] - a[1])[0] ?? null;
