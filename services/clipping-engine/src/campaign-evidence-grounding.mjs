function normalizedBody(value) {
  return String(value || '')
    .replace(/\r\n?/gu, '\n')
    .replace(/[\t ]+/gu, ' ')
    .trim();
}

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

function countTokens(value) {
  if (!Number.isInteger(value) || value < 0) return [];
  const tokens = [String(value), value.toLocaleString('en-US')];
  if (value >= 1_000 && value % 1_000 === 0) tokens.push(`${value / 1_000}k`);
  if (value >= 1_000_000 && value % 1_000_000 === 0) tokens.push(`${value / 1_000_000}m`);
  return [...new Set(tokens.map((token) => escapeRegex(token)))];
}

function bodyExplicitlyLabelsCount(body, value, labels) {
  const tokens = countTokens(value);
  if (tokens.length === 0) return false;
  const tokenPattern = `(?:${tokens.join('|')})`;
  const labelPattern = `(?:${labels.join('|')})`;
  return new RegExp(
    `(?:${tokenPattern}[^.!?\\n]{0,50}${labelPattern}|${labelPattern}[^.!?\\n]{0,50}${tokenPattern})`,
    'iu',
  ).test(body);
}

function groundedPerformance(economics, body) {
  const labels = {
    approved_views_total: ['approved\\s+views', 'views\\s+across\\s+(?:all|every)\\s+approved\\s+clips?'],
    approved_clip_count: ['approved\\s+clips?'],
    submitted_clip_count: ['submitted\\s+clips?'],
    pending_clip_count: ['pending\\s+clips?'],
    rejected_clip_count: ['rejected\\s+clips?'],
    participant_count: ['participants?', 'participating\\s+(?:creators?|clippers?)'],
  };
  return Object.fromEntries(Object.entries(labels).map(([field, fieldLabels]) => [
    field,
    bodyExplicitlyLabelsCount(body, economics[field], fieldLabels) ? economics[field] : null,
  ]));
}

function explicitMinimumScope(body, scope, platform) {
  if (scope === 'unknown') return 'unknown';
  const platformLabels = {
    youtube_shorts: '(?:youtube|youtube shorts)',
    instagram_reels: '(?:instagram|instagram reels)',
    tiktok: 'tiktok',
  };
  const patterns = {
    per_clip: /(?:per|for each|each)\s+(?:approved\s+)?(?:clip|post|video|submission)/iu,
    per_platform_total: new RegExp(
      `(?:across|combined|cumulative|total)[^.!?\\n]{0,40}${platformLabels[platform] || 'platform'}`,
      'iu',
    ),
    campaign_total: /(?:across|combined|cumulative|total)[^.!?\n]{0,40}(?:campaign|all\s+(?:campaign\s+)?submissions)/iu,
    account_total: /(?:across|combined|cumulative|total)[^.!?\n]{0,40}(?:account|creator\s+account)/iu,
  };
  return patterns[scope]?.test(body) ? scope : 'unknown';
}

function explicitCurrency(body, currency) {
  if (currency === 'UNK') return 'UNK';
  return new RegExp(`\\b${escapeRegex(currency)}\\b`, 'iu').test(body) ? currency : 'UNK';
}

const PLATFORM_BODY_LABELS = {
  youtube_shorts: 'YouTube(?: Shorts?)?',
  instagram_reels: '(?:Instagram(?: Reels?)?|IG Reels?)',
  tiktok: 'TikTok',
};

function platformBodySegment(body, platform) {
  const label = PLATFORM_BODY_LABELS[platform];
  if (!label) return '';
  const startPattern = new RegExp(`(?:^|\\n)${label}(?:\\n|$)`, 'iu');
  const start = startPattern.exec(body);
  if (!start) return '';
  const offset = start.index + start[0].length;
  const nextPlatform = new RegExp(
    `\\n(?:${Object.values(PLATFORM_BODY_LABELS).join('|')}|X)(?:\\n|$)`,
    'iu',
  ).exec(body.slice(offset));
  return body.slice(start.index, nextPlatform ? offset + nextPlatform.index : body.length);
}

function explicitBodyPlatforms(body) {
  return Object.keys(PLATFORM_BODY_LABELS).filter((platform) => (
    platformBodySegment(body, platform)
  ));
}

function bodyContainsNumber(body, value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return false;
  const tokens = [String(value), value.toLocaleString('en-US')];
  for (const [divisor, suffix] of [[1_000_000, 'm'], [1_000, 'k']]) {
    if (value < divisor) continue;
    const compact = value / divisor;
    if (Number.isInteger(compact) || Number.isInteger(compact * 10)) {
      tokens.push(`${compact}${suffix}`);
    }
  }
  return [...new Set(tokens)].some((token) => new RegExp(
    `(?:^|[^\\d.,])${escapeRegex(token)}(?:$|[^\\d.,])`,
    'iu',
  ).test(body));
}

function groundedBudgetFields(value, body) {
  const result = { ...value };
  const { budget_total: total, budget_spent: spent, remaining_budget: remaining } = result;
  if ([total, spent, remaining].every((item) => typeof item === 'number')) {
    const tolerance = Math.max(1, total * 0.01);
    if (Math.abs(total - spent - remaining) > tolerance) {
      result.budget_total = null;
      result.budget_spent = null;
      result.remaining_budget = null;
    }
  }
  for (const field of ['budget_total', 'budget_spent', 'remaining_budget']) {
    if (result[field] !== null && !bodyContainsNumber(body, result[field])) {
      result[field] = null;
    }
  }
  return result;
}

export function groundCampaignEconomics(economics, snapshot) {
  const body = normalizedBody(snapshot?.body);
  const explicitPlatforms = new Set(explicitBodyPlatforms(body));
  const campaignBudget = groundedBudgetFields(economics, body);
  const payoutTerms = economics.payout_terms.filter((term) => (
    explicitPlatforms.size === 0 || explicitPlatforms.has(term.platform)
  )).map((term) => {
    const budget = groundedBudgetFields(term, platformBodySegment(body, term.platform));
    const minimumViews = typeof budget.minimum_payout === 'number'
      && typeof budget.per_thousand_views === 'number'
      && budget.per_thousand_views > 0
      ? Math.ceil((budget.minimum_payout / budget.per_thousand_views) * 1000)
      : budget.minimum_views;
    return {
      ...budget,
      currency: explicitCurrency(body, budget.currency),
      minimum_views: minimumViews,
      minimum_scope: explicitMinimumScope(body, budget.minimum_scope, budget.platform),
    };
  });
  return {
    ...campaignBudget,
    ...groundedPerformance(economics, body),
    payout_terms: payoutTerms,
  };
}

export function groundAllowedPlatforms(platforms, snapshot) {
  const grounded = explicitBodyPlatforms(normalizedBody(snapshot?.body));
  return grounded.length > 0 ? grounded : platforms;
}
