import assert from 'node:assert/strict';
import { test } from 'node:test';
import { customerTotal, estimate, planPriceCents, routerRatesFromCatalog } from '../skills/ci-router/scripts/lib/estimator.mjs';
import { CATALOG } from './helpers.mjs';

test('plan prices are compute plus the service fee', () => {
  assert.equal(planPriceCents('starter'), 2500);
  assert.equal(planPriceCents('pro'), 12000);
});

test('customerTotal picks the cheaper plan and prices compute beyond the plan at its fee rate', () => {
  assert.deepEqual(customerTotal(100), { plan: 'starter', totalCents: 2500, feeCents: 500 });
  assert.deepEqual(customerTotal(2000), { plan: 'starter', totalCents: 2500, feeCents: 500 });
  assert.deepEqual(customerTotal(10000), { plan: 'pro', totalCents: 12000, feeCents: 2000 });
  assert.deepEqual(customerTotal(5000), { plan: 'starter', totalCents: 2500 + 3000 + 750, feeCents: 1250 });
});

test('catalog rates take the cheapest x64 price per size from providers that are up', () => {
  assert.deepEqual(routerRatesFromCatalog(CATALOG), { 2: 543, 4: 1049, 8: 2081 });
});

test('estimate matches the pricing page arithmetic', () => {
  const rates = routerRatesFromCatalog(CATALOG);
  const small = estimate({ minutesByVcpu: { 2: 5000 }, routerRates: rates });
  assert.equal(small.github.totalCents, 3000);
  assert.equal(small.router.totalCents, 2500);
  assert.equal(small.savedCents, 500);
  assert.equal(Math.round(small.multiplier * 10), 12);
  const big = estimate({ minutesByVcpu: { 8: 100_000 }, routerRates: rates });
  assert.equal(big.github.totalCents, 220_000);
  assert.equal(big.router.computeCents, 20_810);
  assert.equal(big.router.plan, 'pro');
  assert.equal(big.router.totalCents, 12_000 + 10_810 + 2_162);
});

test('a time factor scales the compute', () => {
  const rates = routerRatesFromCatalog(CATALOG);
  const base = estimate({ minutesByVcpu: { 8: 100_000 }, routerRates: rates });
  const faster = estimate({ minutesByVcpu: { 8: 100_000 }, routerRates: rates, timeFactor: 0.5 });
  assert.ok(faster.router.computeCents < base.router.computeCents);
});

test('no saving is reported when the plan costs more than GitHub-hosted', () => {
  const rates = routerRatesFromCatalog(CATALOG);
  const tiny = estimate({ minutesByVcpu: { 2: 100 }, routerRates: rates });
  assert.equal(tiny.savedCents, 0);
  assert.equal(tiny.multiplier, null);
});
