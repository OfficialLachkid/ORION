import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { prepareClippingPublicationReview } from '../index.mjs';
import { loadClippingEngineConfig } from '../src/config.mjs';
import {
  buildClippingPublicationReviewManifest,
  buildClippingPublicationReviewTask,
  createClippingPublicationReviewHash,
} from '../src/publication-review.mjs';
import { hashJson, hashMediaFile } from '../src/media-artifacts.mjs';
import { loadPublicationChannelProfiles } from '../../product-video-agent/src/publication-channels.mjs';
import { testCampaign } from './fixtures.mjs';

const SHA = 'a'.repeat(64);
const CAMPAIGN_ID = '11111111-1111-4111-8111-111111111111';
const NOW = new Date('2026-12-14T12:00:00.000Z');

function benchmark(overrides = {}) {
  return {
    schema: 'orion-clipping-media-benchmark.v1',
    benchmark_id: 'benchmark-1234567890abcdef',
    status: 'rendered_review_required',
    campaign_id: CAMPAIGN_ID,
    revision_hash: SHA,
    source_sha256: 'b'.repeat(64),
    source_manifest_sha256: 'c'.repeat(64),
    request_sha256: 'd'.repeat(64),
    recipe_sha256: 'e'.repeat(64),
    campaign_terms_sha256: hashJson(campaignRow().terms_summary),
    recipe_key: 'podcast-canary',
    artifacts: {
      proxy_path: '/Volumes/T7/ORION/clipping/proxies/source.mp4',
      proxy_sha256: '1'.repeat(64),
      proxy_receipt_path: '/Volumes/T7/ORION/clipping/proxies/source.receipt.json',
      proxy_receipt_sha256: '2'.repeat(64),
      transcript_path: '/Volumes/T7/ORION/clipping/transcripts/source.json',
      transcript_sha256: '3'.repeat(64),
      decision_path: '/Volumes/T7/ORION/clipping/manifests/decision.json',
      decision_sha256: '4'.repeat(64),
      render_plan_path: '/Volumes/T7/ORION/clipping/manifests/render-plan.json',
      render_plan_sha256: '5'.repeat(64),
      render_path: '/Volumes/T7/ORION/clipping/renders/clip.mp4',
      render_sha256: '6'.repeat(64),
      render_receipt_path: '/Volumes/T7/ORION/clipping/manifests/render-receipt.json',
      render_receipt_sha256: '7'.repeat(64),
    },
    quality: {
      hard_checks_passed: true,
      checks: [{ code: 'dimensions', passed: true, detail: '1080x1920' }],
    },
    publication_eligible: false,
    blockers: [
      'benchmark_output_never_publication_eligible',
      'operator_render_approval_required',
      'composition_tracking_not_yet_proven',
    ],
    completed_at: NOW.toISOString(),
    ...overrides,
  };
}

function campaignRow(overrides = {}) {
  const campaign = testCampaign({
    title: 'Business podcast clipping campaign',
    search_profile_key: 'podcast-proof-profile',
    rights: {
      ...testCampaign().rights,
      underlying_ip_basis: 'explicit_license',
    },
  });
  return {
    id: CAMPAIGN_ID,
    marketplace_key: campaign.marketplace_key,
    external_campaign_id: campaign.external_campaign_id,
    search_profile_key: campaign.search_profile_key,
    revision_hash: SHA,
    status: 'accepted',
    terms_summary: campaign,
    ...overrides,
  };
}

function request(overrides = {}) {
  return {
    schema: 'orion-clipping-publication-review-request.v1',
    benchmark_manifest_sha256: '8'.repeat(64),
    channel_profile_key: 'podcast-fixture',
    destinations: [{
      platform: 'youtube_shorts',
      copy: {
        title: 'A pricing insight founders miss',
        caption: 'A short business lesson from the accepted campaign source.',
        tags: ['business', 'podcast'],
        disclosure: 'Campaign clip',
      },
    }],
    known_quality_blockers: [],
    ...overrides,
  };
}

async function enabledProfiles() {
  const config = await loadClippingEngineConfig();
  const channelProfile = structuredClone(
    config.channel_profiles.find((profile) => profile.key === 'podcast-fixture'),
  );
  channelProfile.enabled = true;
  channelProfile.destinations[0].enabled = true;
  channelProfile.review.preview.enabled = true;
  const profiles = await loadPublicationChannelProfiles(
    'services/product-video-agent/publication-channels.example.json',
  );
  const publicationProfile = structuredClone(
    profiles.find((profile) => profile.account_key === 'rovlix-youtube'),
  );
  publicationProfile.status = 'active';
  return { channelProfile, publicationProfile };
}

test('Rovlix registry is paused and bound to the business review thread', async () => {
  const profiles = await loadPublicationChannelProfiles(
    'services/product-video-agent/publication-channels.example.json',
  );
  const profile = profiles.find((item) => item.account_key === 'rovlix-youtube');
  assert.ok(profile);
  assert.equal(profile.status, 'paused');
  assert.equal(profile.youtube.channel_id, 'UCFE_33B2Ea4mnl-_aPfSdIQ');
  assert.equal(profile.youtube.oauth_refresh_token_env, 'YOUTUBE_ROVLIX_REFRESH_TOKEN');
  assert.equal(profile.metadata.review_thread_id, '1581993003495587911');
  assert.equal(profile.metadata.related_video_enabled, false);
  assert.equal(profile.workflow.preview_visibility, 'unlisted');
  assert.equal(profile.workflow.delete_preview_on_reject, true);
  const envExample = await readFile('config/product-video/.env.example', 'utf8');
  assert.match(envExample, /^YOUTUBE_ROVLIX_REFRESH_TOKEN=$/mu);
});

test('exact manifest can approve the same YouTube preview as the public upload', async () => {
  const { channelProfile, publicationProfile } = await enabledProfiles();
  const manifest = buildClippingPublicationReviewManifest({
    request: request(),
    benchmarkManifest: benchmark(),
    campaignRow: campaignRow(),
    campaignIsLatest: true,
    channelProfile,
    publicationProfile,
    previewCredentialsAvailable: true,
    engineEnabled: true,
    mediaProductionEnabled: true,
    now: NOW,
  });

  assert.equal(manifest.status, 'review_ready');
  assert.equal(manifest.approval.action, 'publish_exact_youtube_preview');
  assert.deepEqual(manifest.preview_blockers, []);
  assert.deepEqual(manifest.approval.publication_blockers, []);
  assert.deepEqual(manifest.approval.operator_review_notes, [
    'benchmark_output_never_publication_eligible',
    'operator_render_approval_required',
    'composition_tracking_not_yet_proven',
  ]);
  assert.equal(manifest.route.discord_thread_id, '1581993003495587911');
  assert.equal(manifest.preview.reuse_as_publication_if_approved, true);
  assert.equal(manifest.preview.delete_after_verified_external_submission, true);
  assert.equal(manifest.destinations[0].account_key, 'rovlix-youtube');

  const task = buildClippingPublicationReviewTask(manifest);
  assert.equal(task.runtime_action, 'clipping_preview_decision');
  assert.match(task.task_id, /^TASK-ORION-CLIP-PREVIEW-/u);
  assert.equal(task.clipping_publication_review.render_sha256, '6'.repeat(64));
  assert.equal(task.clipping_publication_review.discord_thread_id, '1581993003495587911');
  assert.equal(task.clipping_publication_review.caption_correction.status, 'not_run');
  assert.equal(task.clipping_publication_review.manifest_sha256, createClippingPublicationReviewHash(manifest));
  assert.equal(createClippingPublicationReviewHash({
    ...manifest,
    created_at: '2026-12-14T13:00:00.000Z',
  }), createClippingPublicationReviewHash(manifest));
});

test('quality blockers keep a preview review-only and bind a new exact review id', async () => {
  const { channelProfile, publicationProfile } = await enabledProfiles();
  const base = {
    benchmarkManifest: benchmark(),
    campaignRow: campaignRow(),
    campaignIsLatest: true,
    channelProfile,
    publicationProfile,
    previewCredentialsAvailable: true,
    engineEnabled: true,
    mediaProductionEnabled: true,
    now: NOW,
  };
  const clean = buildClippingPublicationReviewManifest({ request: request(), ...base });
  const blocked = buildClippingPublicationReviewManifest({
    request: request({ known_quality_blockers: ['caption_semantics_require_correction'] }),
    ...base,
  });

  assert.equal(blocked.status, 'review_ready');
  assert.equal(blocked.approval.action, 'review_only');
  assert.deepEqual(blocked.approval.publication_blockers, ['caption_semantics_require_correction']);
  assert.notEqual(blocked.review_id, clean.review_id);
  assert.equal(buildClippingPublicationReviewTask(blocked).runtime_action, 'clipping_review_only');
});

test('caption correction stays inside the single exact-preview approval gate', async () => {
  const { channelProfile, publicationProfile } = await enabledProfiles();
  const manifest = buildClippingPublicationReviewManifest({
    request: request(),
    benchmarkManifest: benchmark({
      caption_correction: {
        status: 'unavailable',
        selected_word_count: 106,
        proposed_word_count: 0,
        proposed_word_ratio: 0,
        proposals: [],
        detail: 'Raw captions were rendered after a bounded local correction failure.',
      },
      blockers: [
        'benchmark_output_never_publication_eligible',
        'operator_render_approval_required',
        'caption_correction_unavailable',
        'qa_caption_correction',
      ],
    }),
    campaignRow: campaignRow(),
    campaignIsLatest: true,
    channelProfile,
    publicationProfile,
    previewCredentialsAvailable: true,
    engineEnabled: true,
    mediaProductionEnabled: true,
    now: NOW,
  });
  assert.equal(manifest.status, 'review_ready');
  assert.equal(manifest.approval.action, 'publish_exact_youtube_preview');
  assert.deepEqual(manifest.approval.publication_blockers, []);
  assert.ok(manifest.approval.operator_review_notes.includes('caption_correction_unavailable'));
  assert.equal(manifest.media.caption_correction.status, 'unavailable');
  assert.match(manifest.media.caption_correction.detail, /Raw captions/u);
});

test('unknown caption requirement is visible operator review context, not a circular preview blocker', async () => {
  const { channelProfile, publicationProfile } = await enabledProfiles();
  const manifest = buildClippingPublicationReviewManifest({
    request: request(),
    benchmarkManifest: benchmark({
      blockers: [
        'benchmark_output_never_publication_eligible',
        'operator_render_approval_required',
        'caption_requirement_unknown',
      ],
    }),
    campaignRow: campaignRow(),
    campaignIsLatest: true,
    channelProfile,
    publicationProfile,
    previewCredentialsAvailable: true,
    engineEnabled: true,
    mediaProductionEnabled: true,
    now: NOW,
  });
  assert.equal(manifest.approval.action, 'publish_exact_youtube_preview');
  assert.deepEqual(manifest.approval.publication_blockers, []);
  assert.ok(manifest.approval.operator_review_notes.includes('caption_requirement_unknown'));
});

test('disabled routes, missing credentials and stale campaigns fail closed before preview', async () => {
  const config = await loadClippingEngineConfig();
  const channelProfile = config.channel_profiles.find((profile) => profile.key === 'podcast-fixture');
  const profiles = await loadPublicationChannelProfiles(
    'services/product-video-agent/publication-channels.example.json',
  );
  const publicationProfile = profiles.find((profile) => profile.account_key === 'rovlix-youtube');
  const manifest = buildClippingPublicationReviewManifest({
    request: request(),
    benchmarkManifest: benchmark(),
    campaignRow: campaignRow(),
    campaignIsLatest: false,
    channelProfile,
    publicationProfile,
    previewCredentialsAvailable: false,
    now: NOW,
  });

  assert.equal(manifest.status, 'preview_blocked');
  assert.equal(manifest.approval.action, 'review_only');
  assert.ok(manifest.preview_blockers.includes('campaign_revision_not_latest'));
  assert.ok(manifest.preview_blockers.includes('destination_disabled:youtube_shorts'));
  assert.ok(manifest.preview_blockers.includes('preview_route_disabled'));
  assert.ok(manifest.preview_blockers.includes('preview_credentials_unavailable'));
  assert.ok(manifest.preview_blockers.includes('preview_account_paused'));
});

test('campaign, destination and Discord route drift cannot reuse an approval binding', async () => {
  const { channelProfile, publicationProfile } = await enabledProfiles();
  assert.throws(() => buildClippingPublicationReviewManifest({
    request: request(),
    benchmarkManifest: benchmark(),
    campaignRow: campaignRow({ revision_hash: '9'.repeat(64) }),
    campaignIsLatest: true,
    channelProfile,
    publicationProfile,
    previewCredentialsAvailable: true,
    engineEnabled: true,
    mediaProductionEnabled: true,
    now: NOW,
  }), /Campaign revision does not match/u);

  const driftedPublication = structuredClone(publicationProfile);
  driftedPublication.metadata.review_thread_id = '1581992877427269815';
  assert.throws(() => buildClippingPublicationReviewManifest({
    request: request(),
    benchmarkManifest: benchmark(),
    campaignRow: campaignRow(),
    campaignIsLatest: true,
    channelProfile,
    publicationProfile: driftedPublication,
    previewCredentialsAvailable: true,
    engineEnabled: true,
    mediaProductionEnabled: true,
    now: NOW,
  }), /Review thread mismatch/u);

  assert.throws(() => buildClippingPublicationReviewManifest({
    request: request(),
    benchmarkManifest: benchmark(),
    campaignRow: campaignRow({
      terms_summary: { ...campaignRow().terms_summary, title: 'Changed campaign terms' },
    }),
    campaignIsLatest: true,
    channelProfile,
    publicationProfile,
    previewCredentialsAvailable: true,
    engineEnabled: true,
    mediaProductionEnabled: true,
    now: NOW,
  }), /Campaign terms do not match/u);

  const wrongDestination = structuredClone(channelProfile);
  wrongDestination.destinations[0].account_key = 'another-youtube-account';
  const accountMismatch = buildClippingPublicationReviewManifest({
    request: request(),
    benchmarkManifest: benchmark(),
    campaignRow: campaignRow(),
    campaignIsLatest: true,
    channelProfile: wrongDestination,
    publicationProfile,
    previewCredentialsAvailable: true,
    engineEnabled: true,
    mediaProductionEnabled: true,
    now: NOW,
  });
  assert.ok(accountMismatch.preview_blockers.includes('youtube_preview_destination_account_mismatch'));
});

test('campaign platform terms and cross-post limits gate the exact destination set', async () => {
  const { channelProfile, publicationProfile } = await enabledProfiles();
  const instagram = {
    platform: 'instagram_reels',
    account_key: 'rovlix-instagram',
    publication_adapter: 'instagram_graph_api',
    enabled: true,
  };
  channelProfile.destinations.push(instagram);
  const campaign = campaignRow();
  campaign.terms_summary.distribution.allowed_platforms = ['instagram_reels'];
  campaign.terms_summary.distribution.cross_posting = 'unknown';
  campaign.terms_summary.distribution.max_platform_submissions_per_asset = 1;

  const manifest = buildClippingPublicationReviewManifest({
    request: request({
      destinations: [
        request().destinations[0],
        {
          platform: 'instagram_reels',
          copy: {
            title: 'Pricing insight',
            caption: 'Business podcast clip',
            tags: [],
            disclosure: '',
          },
        },
      ],
    }),
    benchmarkManifest: benchmark({ campaign_terms_sha256: hashJson(campaign.terms_summary) }),
    campaignRow: campaign,
    campaignIsLatest: true,
    channelProfile,
    publicationProfile,
    previewCredentialsAvailable: true,
    engineEnabled: true,
    mediaProductionEnabled: true,
    now: NOW,
  });

  assert.equal(manifest.status, 'preview_blocked');
  assert.ok(manifest.preview_blockers.includes('campaign_destination_not_allowed:youtube_shorts'));
  assert.ok(manifest.preview_blockers.includes('campaign_destination_count_exceeded'));
  assert.ok(manifest.preview_blockers.includes('cross_posting_not_authorized'));
  assert.equal(manifest.preview.operator_risk_accepted, true);
});

test('operator-accepted YouTube review transport does not reject an Instagram-only campaign', async () => {
  const { channelProfile, publicationProfile } = await enabledProfiles();
  channelProfile.destinations.push({
    platform: 'instagram_reels',
    account_key: 'rovlix-instagram',
    publication_adapter: 'instagram_graph_api',
    enabled: true,
  });
  const campaign = campaignRow();
  campaign.terms_summary.distribution.allowed_platforms = ['instagram_reels'];
  const manifest = buildClippingPublicationReviewManifest({
    request: request({
      destinations: [{
        platform: 'instagram_reels',
        copy: {
          title: 'Pricing insight',
          caption: 'Business podcast clip',
          tags: ['business'],
          disclosure: 'Campaign clip',
        },
      }],
    }),
    benchmarkManifest: benchmark({ campaign_terms_sha256: hashJson(campaign.terms_summary) }),
    campaignRow: campaign,
    campaignIsLatest: true,
    channelProfile,
    publicationProfile,
    previewCredentialsAvailable: true,
    engineEnabled: true,
    mediaProductionEnabled: true,
    now: NOW,
  });
  assert.equal(manifest.status, 'review_ready');
  assert.equal(manifest.approval.action, 'approve_exact_destinations');
  assert.equal(manifest.preview.campaign_destination_authorized, false);
  assert.equal(manifest.preview.operator_risk_accepted, true);
  assert.equal(manifest.preview.operator_risk_revision, 'youtube-review-transport-v1');
  assert.equal(manifest.preview.reuse_as_publication_if_approved, false);
  assert.deepEqual(manifest.preview_blockers, []);
  assert.equal(buildClippingPublicationReviewTask(manifest).runtime_action, 'clipping_preview_decision');
});

test('supervised preparation verifies the benchmark file and reads OAuth presence without uploading', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'orion-clipping-review-'));
  const benchmarkPath = join(directory, 'benchmark.json');
  const requestPath = join(directory, 'request.json');
  const campaign = campaignRow();
  const benchmarkManifest = benchmark({ campaign_terms_sha256: hashJson(campaign.terms_summary) });
  await writeFile(benchmarkPath, `${JSON.stringify(benchmarkManifest, null, 2)}\n`, 'utf8');
  const benchmarkManifestSha256 = await hashMediaFile(benchmarkPath);
  await writeFile(requestPath, `${JSON.stringify(request({ benchmark_manifest_sha256: benchmarkManifestSha256 }), null, 2)}\n`, 'utf8');
  const store = {
    async getCampaignRevision() { return campaign; },
    async getLatestCampaignRevision() { return campaign; },
  };

  try {
    const manifest = await prepareClippingPublicationReview({
      inputPath: requestPath,
      benchmarkManifestPath: benchmarkPath,
      projectRoot: process.cwd(),
      runtimeConfig: { env: { YOUTUBE_ROVLIX_REFRESH_TOKEN: 'present-but-never-returned' } },
      store,
      now: NOW,
    });
    assert.equal(manifest.status, 'preview_blocked');
    assert.equal(manifest.preview.credentials_available, true);
    assert.ok(manifest.preview_blockers.includes('clipping_engine_disabled'));
    assert.ok(manifest.preview_blockers.includes('media_production_disabled'));
    assert.ok(manifest.preview_blockers.includes('channel_profile_disabled'));
    assert.ok(manifest.preview_blockers.includes('preview_route_disabled'));
    assert.equal(JSON.stringify(manifest).includes('present-but-never-returned'), false);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
