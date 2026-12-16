import {
  executeContentRewardsSubmission,
  preflightContentRewardsSubmission,
} from './content-rewards-submission.mjs';

const ADAPTERS = new Map([
  ['content-rewards', {
    preflight: preflightContentRewardsSubmission,
    execute: executeContentRewardsSubmission,
  }],
]);

export function resolveMarketplaceSubmissionAdapter(marketplaceKey) {
  const key = String(marketplaceKey || '').trim();
  const adapter = ADAPTERS.get(key);
  if (!adapter) throw new Error(`No marketplace submission adapter is registered for ${key || '(missing)'}.`);
  return adapter;
}

export function listMarketplaceSubmissionAdapters() {
  return [...ADAPTERS.keys()].sort();
}
