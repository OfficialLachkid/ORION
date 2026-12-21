function finiteNonnegative(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

function classifyValue(value, policy) {
  if (value === null) return 'unknown';
  if (value >= policy.preferred) return 'preferred';
  if (value >= policy.experimental) return 'experimental';
  return 'constrained';
}

export function evaluateRemainingBudgetReachability({
  remainingBudget,
  budgetTotal,
  policy,
} = {}) {
  const remaining = finiteNonnegative(remainingBudget);
  const total = finiteNonnegative(budgetTotal);
  const remainingPercent = remaining !== null && total !== null && total > 0
    ? Math.max(0, Math.min(100, (remaining / total) * 100))
    : null;
  const amountBand = classifyValue(remaining, {
    preferred: policy.preferred_minimum_amount,
    experimental: policy.experimental_minimum_amount,
  });
  const percentBand = classifyValue(remainingPercent, {
    preferred: policy.preferred_minimum_percent,
    experimental: policy.experimental_minimum_percent,
  });

  if (remaining === 0) {
    return {
      band: 'exhausted',
      amount_band: amountBand,
      percent_band: percentBand,
      remaining_budget: remaining,
      budget_total: total,
      remaining_percent: remainingPercent,
      score_adjustment: -30,
      review_reason: '',
      blocker: 'campaign_budget_exhausted',
    };
  }

  const knownBands = [amountBand, percentBand].filter((band) => band !== 'unknown');
  let band = 'unknown';
  if (knownBands.length > 0 && knownBands.every((value) => value === 'preferred')) {
    band = 'preferred';
  } else if (knownBands.length > 0 && knownBands.every((value) => value !== 'constrained')) {
    band = 'experimental';
  } else if (knownBands.includes('constrained')) {
    band = 'constrained';
  }

  const scoreByBand = {
    preferred: 20,
    experimental: 8,
    constrained: -10,
    unknown: -4,
  };
  const reviewByBand = {
    preferred: '',
    experimental: 'campaign_budget_experimental',
    constrained: 'campaign_budget_constrained',
    unknown: 'campaign_budget_unknown',
  };
  return {
    band,
    amount_band: amountBand,
    percent_band: percentBand,
    remaining_budget: remaining,
    budget_total: total,
    remaining_percent: remainingPercent,
    score_adjustment: scoreByBand[band],
    review_reason: reviewByBand[band],
    blocker: '',
  };
}

