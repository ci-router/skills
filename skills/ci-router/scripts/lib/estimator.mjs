/**
 * The CI Router cost estimate, the same arithmetic as the pricing page estimator (apps/web/lib/cost-estimate.ts):
 *
 *   GitHub-hosted = minutes x GitHub's list rate per minute
 *   CI Router     = compute = minutes x time factor x the live list price per minute (cheapest provider that is up),
 *                   total   = the cheaper of Starter and Pro for that compute: the plan price, plus the
 *                             plan's service fee on compute beyond what the plan includes.
 *
 * Money is micro-USD per minute for rates and whole cents for totals. No Node built-ins.
 */

export const PLANS = {
  starter: { computeCents: 2_000, feeBps: 2_500 },
  pro: { computeCents: 10_000, feeBps: 2_000 },
};

/** GitHub's published per-minute list prices for Linux x64 runners, micro-USD, rounded up per started minute. */
export const GITHUB_HOSTED_RATES = {
  2: { microUsdPerMinute: 6_000, verifiedOn: '2026-12-09' },
  4: { microUsdPerMinute: 12_000, verifiedOn: '2026-11-26' },
  8: { microUsdPerMinute: 22_000, verifiedOn: '2026-12-09' },
};
export const GITHUB_PRICING_URL = 'https://docs.github.com/en/billing/reference/actions-runner-pricing';
export const ESTIMATOR_VCPUS = [2, 4, 8];

const MICRO_PER_CENT = 10_000;

export const serviceFeeCents = (computeCents, feeBps) =>
  computeCents <= 0 || feeBps <= 0 ? 0 : Math.max(1, Math.floor((computeCents * feeBps) / 10_000));
export const planPriceCents = (plan) => PLANS[plan].computeCents + serviceFeeCents(PLANS[plan].computeCents, PLANS[plan].feeBps);
export const topupChargeCents = (computeCents, plan) => computeCents + serviceFeeCents(computeCents, PLANS[plan].feeBps);

/** The cheaper of Starter and Pro for `computeCents` of compute. */
export function customerTotal(computeCents) {
  const priced = (plan) => {
    const beyond = Math.max(0, computeCents - PLANS[plan].computeCents);
    const totalCents = planPriceCents(plan) + topupChargeCents(beyond, plan);
    return { plan, totalCents, feeCents: totalCents - Math.max(computeCents, PLANS[plan].computeCents) };
  };
  const starter = priced('starter');
  const pro = priced('pro');
  return pro.totalCents < starter.totalCents ? pro : starter;
}

export const lineCents = (minutes, microUsdPerMinute) => Math.round((minutes * microUsdPerMinute) / MICRO_PER_CENT);

/**
 * @param minutesByVcpu GitHub-hosted minutes per month, by size: { 2: n, 4: n, 8: n }
 * @param routerRates   CI Router list price per minute at each size, micro-USD: { 2: n, 4: n, 8: n }
 * @param timeFactor    CI Router job time over GitHub-hosted job time. 1 means the same time.
 */
export function estimate({ minutesByVcpu, routerRates, timeFactor = 1 }) {
  let minutes = 0;
  let githubCents = 0;
  let routerMicro = 0;
  for (const vcpu of ESTIMATOR_VCPUS) {
    const m = minutesByVcpu[vcpu] ?? 0;
    if (m <= 0) continue;
    if (routerRates[vcpu] == null) throw new Error(`no CI Router price for ${vcpu} vCPU`);
    minutes += m;
    githubCents += lineCents(m, GITHUB_HOSTED_RATES[vcpu].microUsdPerMinute);
    routerMicro += m * timeFactor * routerRates[vcpu];
  }
  const computeCents = Math.ceil(routerMicro / MICRO_PER_CENT);
  const total = customerTotal(minutes > 0 ? computeCents : 0);
  const saved = githubCents - total.totalCents;
  return {
    minutes,
    github: { totalCents: githubCents },
    router: { plan: total.plan, computeCents, feeCents: total.feeCents, totalCents: total.totalCents },
    savedCents: Math.max(0, saved),
    multiplier: saved > 0 ? githubCents / total.totalCents : null,
  };
}

/** The cheapest list price per minute at each estimator size, over the providers that are up (x64 only). */
export function routerRatesFromCatalog(catalog) {
  const rates = {};
  for (const vcpu of ESTIMATOR_VCPUS) {
    const prices = [];
    for (const provider of catalog.providers ?? []) {
      if (provider.status !== 'up') continue;
      for (const size of provider.sizes ?? []) {
        const price = size.listPriceMicroUsdPerMinute;
        if (size.vcpu === vcpu && size.arch !== 'arm64' && Number.isFinite(price) && price > 0) prices.push(price);
      }
    }
    rates[vcpu] = prices.length ? Math.min(...prices) : null;
  }
  return rates;
}
