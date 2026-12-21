import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evaluateRemainingBudgetReachability } from '../src/campaign-economics-policy.mjs';

const POLICY = {
  preferred_minimum_amount: 1_000,
  experimental_minimum_amount: 100,
  preferred_minimum_percent: 25,
  experimental_minimum_percent: 5,
};

test('remaining budget combines absolute capacity and percentage without a global cutoff', () => {
  const tenPercent = evaluateRemainingBudgetReachability({
    remainingBudget: 20_000,
    budgetTotal: 200_000,
    policy: POLICY,
  });
  assert.equal(tenPercent.band, 'experimental');
  assert.equal(tenPercent.amount_band, 'preferred');
  assert.equal(tenPercent.percent_band, 'experimental');
  assert.equal(tenPercent.blocker, '');

  const highPercentTinyPool = evaluateRemainingBudgetReachability({
    remainingBudget: 40,
    budgetTotal: 50,
    policy: POLICY,
  });
  assert.equal(highPercentTinyPool.band, 'constrained');
  assert.equal(highPercentTinyPool.amount_band, 'constrained');
  assert.equal(highPercentTinyPool.percent_band, 'preferred');
  assert.equal(highPercentTinyPool.blocker, '');
});

test('only an exhausted visible budget is rejected by this policy', () => {
  const result = evaluateRemainingBudgetReachability({
    remainingBudget: 0,
    budgetTotal: 2_000,
    policy: POLICY,
  });
  assert.equal(result.band, 'exhausted');
  assert.equal(result.blocker, 'campaign_budget_exhausted');
});

test('different niche policies can make the same campaign experimental or preferred', () => {
  const campaign = { remainingBudget: 500, budgetTotal: 1_000 };
  const cautious = evaluateRemainingBudgetReachability({
    ...campaign,
    policy: POLICY,
  });
  const lowCost = evaluateRemainingBudgetReachability({
    ...campaign,
    policy: {
      preferred_minimum_amount: 250,
      experimental_minimum_amount: 50,
      preferred_minimum_percent: 25,
      experimental_minimum_percent: 5,
    },
  });
  assert.equal(cautious.band, 'experimental');
  assert.equal(lowCost.band, 'preferred');
});
