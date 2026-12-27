import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  discoverAndQueueClippingCampaigns,
  discoverClippingCampaigns,
} from '../index.mjs';
import { loadClippingEngineConfig } from '../src/config.mjs';
import {
  extractVisibleCampaignEconomics,
  scoreDiscoveredCampaignCardPriority,
} from '../src/campaign-discovery.mjs';

const PERPLEXITY = {
  source_url: 'https://contentrewards.com/c/campaigns/perplexity',
  title: 'Clip Farm · today Perplexity Rohith x Joe Rogan $0 /$15.8K 0 $2/1K',
  observed_text: 'Clip Farm · today Perplexity Rohith x Joe Rogan $0 /$15.8K 0 $2/1K',
  collection_label: '',
  access_mode: 'unknown',
};

test('broad discovery ranks opaque campaign cards economically before model qualification', async () => {
  const result = await discoverClippingCampaigns({
    execute: true,
    includeDisabledProfiles: true,
    runtimeConfig: { env: {} },
    acquireBrowserLock: () => () => {},
    discoveryRunner: async ({ searchProfile }) => {
      assert.equal(searchProfile, null);
      return {
        status: 'discovered',
        scan: { elapsed_ms: 3300 },
        candidates: [
          {
            source_url: 'https://contentrewards.com/c/campaigns/music',
            title: 'Music promo · today Song campaign $0 /$1K 0 $1/1K',
            observed_text: 'Music promo · today Song campaign $0 /$1K 0 $1/1K',
          },
          PERPLEXITY,
          {
            source_url: 'https://contentrewards.com/c/campaigns/old',
            title: 'Older campaign · 5mo Product clipping $34.8K /$170.1K 1K $2/1K',
            observed_text: 'Older campaign · 5mo Product clipping $34.8K /$170.1K 1K $2/1K',
          },
        ],
      };
    },
  });
  assert.equal(result.status, 'ranked_for_read_only_inspection');
  assert.equal(result.model_used, false);
  assert.equal(result.model_stage, 'after_read_only_detail_or_joined_evidence');
  assert.equal(result.candidates[0].title, PERPLEXITY.title);
  assert.equal(result.candidates[0].routes.length, 0);
  assert.equal(result.candidates[0].priority.priority_score, 70);
});

test('discovery and detail inspection share one lock and defer before browser access', async () => {
  let browserCalled = false;
  const result = await discoverAndQueueClippingCampaigns({
    execute: true,
    includeDisabledProfiles: true,
    runtimeConfig: { env: {} },
    discoveryRunner: async () => { browserCalled = true; return { status: 'discovered' }; },
    acquireBrowserLock: () => { throw new Error('Resource lock is already held: browser.lock'); },
  });
  assert.equal(result.status, 'deferred_resource_busy');
  assert.equal(result.resource, 'content_rewards_browser');
  assert.equal(browserCalled, false);
});

test('visible economics are advisory and do not claim campaign eligibility', () => {
  const economics = extractVisibleCampaignEconomics(PERPLEXITY);
  assert.equal(economics.budget_remaining, 15_800);
  assert.equal(economics.rate_maximum_per_thousand, 2);
  assert.equal(economics.age_label, 'today');
  const priority = scoreDiscoveredCampaignCardPriority(PERPLEXITY);
  assert.equal(priority.eligible, true);
  assert.deepEqual(priority.signals, [
    'visible_title',
    'recent_campaign',
    'strong_visible_rate',
  ]);
  assert.equal(priority.priority_score, 70);
  assert.equal(priority.budget_reachability, null);
});

test('visible remaining budget uses the routed profile policy instead of a global percentage', async () => {
  const config = await loadClippingEngineConfig();
  const profile = config.search_profiles.find((item) => item.key === 'podcast-proof-profile');
  const routed = {
    ...PERPLEXITY,
    routes: [{
      search_profile_key: profile.key,
      channel_profile_key: profile.channel_profile_key,
    }],
  };
  const priority = scoreDiscoveredCampaignCardPriority(routed, {
    searchProfiles: config.search_profiles,
  });

  assert.equal(priority.budget_reachability.band, 'preferred');
  assert.equal(priority.budget_reachability.remaining_budget, 15_800);
  assert.equal(priority.signals.includes('preferred_visible_remaining_budget'), true);
  assert.equal(priority.eligible, true);
});
