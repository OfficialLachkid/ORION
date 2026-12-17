import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { preflightClippingMarketplaceSubmission } from '../index.mjs';
import { createMarketplacePermissionRevision } from '../src/automation-policy.mjs';
import { loadClippingEngineConfig } from '../src/config.mjs';
import {
  buildContentRewardsSubmissionExecuteRunCode,
  buildContentRewardsSubmissionPreflightRunCode,
  executeContentRewardsSubmission,
  preflightContentRewardsSubmission,
} from '../src/content-rewards-submission.mjs';
import { listMarketplaceSubmissionAdapters } from '../src/marketplace-submission-registry.mjs';
import {
  assertMarketplaceDestinationUrl,
  createMarketplaceSubmissionRequestHash,
} from '../src/marketplace-submission-contract.mjs';
import { ClippingCampaignStore } from '../src/campaign-store.mjs';
import { buildYoutubePublishNowUpdatePlan } from '../../product-video-agent/src/youtube-publication.mjs';
import { publishYoutubeVideoNow } from '../../product-video-agent/src/youtube-publication-executor.mjs';

const NOW = new Date('2026-12-15T17:15:00.000Z');
const CAMPAIGN_ID = '11111111-1111-4111-8111-111111111111';
const REVISION = 'a'.repeat(64);
const REVIEW = 'b'.repeat(64);
const RENDER = 'c'.repeat(64);
const EXTERNAL_CAMPAIGN_ID = '0c325871-d6b5-48e5-a19b-1f8f75a4839c';

function request(permissionRevision, overrides = {}) {
  return {
    schema: 'orion-marketplace-submission-request.v1',
    marketplace_key: 'content-rewards',
    marketplace_permission_revision: permissionRevision,
    campaign: {
      id: CAMPAIGN_ID,
      revision_hash: REVISION,
      external_campaign_id: EXTERNAL_CAMPAIGN_ID,
      url: `https://contentrewards.com/c/campaigns/${EXTERNAL_CAMPAIGN_ID}`,
    },
    destination: {
      platform: 'youtube_shorts',
      account_key: 'rovlix-youtube',
    },
    publication: {
      id: 'clip-preview-1370e766e4d9a673',
      external_id: '4wGrQmL6QCA',
      public_url: 'https://youtube.com/shorts/4wGrQmL6QCA',
      channel_id: 'UCFE_33B2Ea4mnl-_aPfSdIQ',
      render_sha256: RENDER,
      review_manifest_sha256: REVIEW,
    },
    ...overrides,
  };
}

function readyPayload() {
  return {
    status: 'ready',
    campaign_status: 'joined_accepting',
    budget_text: '$943 still up for grabs',
    submit_control_count: 1,
    link_field_count: 1,
    compliance_checkbox_count: 1,
    final_submit_count: 1,
    form: {
      dialog_heading: 'Submit clip',
      link_field_label: 'Clip link',
      compliance_label: "I've read the requirements and accept that non-compliant clips may be auto-rejected.",
      submit_label: 'Submit clip',
    },
  };
}

async function fixture() {
  const config = await loadClippingEngineConfig();
  const marketplace = config.marketplaces.find((item) => item.key === 'content-rewards');
  const permissionRevision = createMarketplacePermissionRevision(marketplace, 'submission');
  return { marketplace, permissionRevision };
}

test('Content Rewards submission is dynamic across exact campaigns, accounts, and supported platforms', async () => {
  const { marketplace, permissionRevision } = await fixture();
  assert.deepEqual(listMarketplaceSubmissionAdapters(), ['content-rewards']);
  assert.equal(marketplace.submission.mode, 'operator_authorized_browser');
  assert.equal(marketplace.submission_settings.recent_post_max_age_minutes, 30);
  assert.deepEqual(marketplace.submission_settings.supported_platforms, [
    'youtube_shorts', 'instagram_reels', 'tiktok',
  ]);

  const rovlix = request(permissionRevision);
  const secondYoutubeAccount = request(permissionRevision, {
    destination: { platform: 'youtube_shorts', account_key: 'another-youtube-account' },
  });
  assert.notEqual(
    createMarketplaceSubmissionRequestHash(rovlix),
    createMarketplaceSubmissionRequestHash(secondYoutubeAccount),
  );
});

test('platform URL contracts bind the exact external publication and reject unsafe or mismatched links', () => {
  assert.equal(assertMarketplaceDestinationUrl({
    platform: 'youtube_shorts',
    publicUrl: 'https://youtube.com/shorts/abc123',
    externalId: 'abc123',
  }), 'https://youtube.com/shorts/abc123');
  assert.equal(assertMarketplaceDestinationUrl({
    platform: 'instagram_reels',
    publicUrl: 'https://www.instagram.com/reel/ig123/',
    externalId: '17890000000001',
    urlIdentity: 'ig123',
  }), 'https://www.instagram.com/reel/ig123/');
  assert.equal(assertMarketplaceDestinationUrl({
    platform: 'tiktok',
    publicUrl: 'https://www.tiktok.com/@creator/video/12345',
    externalId: '12345',
  }), 'https://www.tiktok.com/@creator/video/12345');
  assert.throws(() => assertMarketplaceDestinationUrl({
    platform: 'youtube_shorts',
    publicUrl: 'https://youtube.com/shorts/different',
    externalId: 'abc123',
  }), /does not match/u);
  assert.throws(() => assertMarketplaceDestinationUrl({
    platform: 'youtube_shorts',
    publicUrl: 'http://youtube.com/shorts/abc123',
    externalId: 'abc123',
  }), /clean HTTPS/u);
});

test('preflight fingerprints the live form without filling the link, checking consent, or final-submitting', async () => {
  const { marketplace, permissionRevision } = await fixture();
  const calls = [];
  const cliRunner = (_executable, args) => {
    calls.push(args);
    if (args[2] === 'run-code') {
      return { ok: true, stdout: JSON.stringify({ result: JSON.stringify(readyPayload()) }) };
    }
    return { ok: true, stdout: '{}' };
  };
  const result = await preflightContentRewardsSubmission({
    marketplace,
    request: request(permissionRevision),
    expectedRevision: permissionRevision,
    env: { CLIPPING_CONTENT_REWARDS_PROFILE_DIR: '/runtime/content-rewards' },
    fsExists: () => true,
    cliRunner,
    asOf: NOW,
  });

  assert.equal(result.status, 'ready');
  assert.match(result.form_fingerprint, /^[a-f0-9]{64}$/u);
  assert.equal(result.observed.linked_account_validation, 'url_ownership_checked_by_marketplace');
  const runCode = calls.find((args) => args[2] === 'run-code')[3];
  assert.match(runCode, /submitControls\.click/u);
  assert.doesNotMatch(runCode, /linkField\.fill/u);
  assert.doesNotMatch(runCode, /checkbox\.check/u);
  assert.doesNotMatch(runCode, /finalButton\.click/u);
});

test('CLI preflight resolves the configured adapter and current permission revision', async () => {
  const { permissionRevision } = await fixture();
  const directory = await mkdtemp(join(tmpdir(), 'orion-submission-preflight-'));
  const inputPath = join(directory, 'request.json');
  await writeFile(inputPath, JSON.stringify(request(permissionRevision)), 'utf8');
  try {
    const result = await preflightClippingMarketplaceSubmission({
      inputPath,
      projectRoot: process.cwd(),
      env: { CLIPPING_CONTENT_REWARDS_PROFILE_DIR: '/runtime/content-rewards' },
      fsExists: () => true,
      cliRunner: (_executable, args) => args[2] === 'run-code'
        ? { ok: true, stdout: JSON.stringify({ result: JSON.stringify(readyPayload()) }) }
        : { ok: true, stdout: '{}' },
      now: NOW,
    });
    assert.equal(result.status, 'ready');
    assert.equal(result.request_sha256, createMarketplaceSubmissionRequestHash(request(permissionRevision)));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('preflight blocks changed forms and expired authorization before mutation', async () => {
  const { marketplace, permissionRevision } = await fixture();
  const formChanged = await preflightContentRewardsSubmission({
    marketplace,
    request: request(permissionRevision),
    expectedRevision: permissionRevision,
    env: { CLIPPING_CONTENT_REWARDS_PROFILE_DIR: '/runtime/content-rewards' },
    fsExists: () => true,
    cliRunner: (_executable, args) => args[2] === 'run-code'
      ? { ok: true, stdout: JSON.stringify({ result: JSON.stringify({
        status: 'submission_form_ambiguous',
        campaign_status: 'joined',
        submit_control_count: 1,
      }) }) }
      : { ok: true, stdout: '{}' },
    asOf: NOW,
  });
  assert.equal(formChanged.status, 'blocked');
  assert.equal(formChanged.reason, 'submission_form_ambiguous');

  const expired = await preflightContentRewardsSubmission({
    marketplace,
    request: request(permissionRevision),
    expectedRevision: permissionRevision,
    env: { CLIPPING_CONTENT_REWARDS_PROFILE_DIR: '/runtime/content-rewards' },
    fsExists: () => true,
    cliRunner: () => { throw new Error('browser must not open'); },
    asOf: new Date('2027-04-01T00:00:00.000Z'),
  });
  assert.equal(expired.status, 'blocked');
  assert.equal(expired.reason, 'permission_evidence_missing_or_expired');
});

test('an almost-full campaign remains eligible only when the page explicitly says submission is still open', async () => {
  const { marketplace, permissionRevision } = await fixture();
  const payload = {
    ...readyPayload(),
    campaign_status: 'joined_almost_full',
    budget_text: '$64 remaining',
  };
  const result = await preflightContentRewardsSubmission({
    marketplace,
    request: request(permissionRevision),
    expectedRevision: permissionRevision,
    env: { CLIPPING_CONTENT_REWARDS_PROFILE_DIR: '/runtime/content-rewards' },
    fsExists: () => true,
    cliRunner: (_executable, args) => args[2] === 'run-code'
      ? { ok: true, stdout: JSON.stringify({ result: JSON.stringify(payload) }) }
      : { ok: true, stdout: '{}' },
    asOf: NOW,
  });
  assert.equal(result.status, 'ready');
  assert.equal(result.reason, 'submission_form_verified_campaign_almost_full');
  assert.equal(result.observed.budget_text, '$64 remaining');
});

test('execution requires a claimed exact intent and never retries an ambiguous submission', async () => {
  const { marketplace, permissionRevision } = await fixture();
  const exactRequest = request(permissionRevision);
  const preflight = await preflightContentRewardsSubmission({
    marketplace,
    request: exactRequest,
    expectedRevision: permissionRevision,
    env: { CLIPPING_CONTENT_REWARDS_PROFILE_DIR: '/runtime/content-rewards' },
    fsExists: () => true,
    cliRunner: (_executable, args) => args[2] === 'run-code'
      ? { ok: true, stdout: JSON.stringify({ result: JSON.stringify(readyPayload()) }) }
      : { ok: true, stdout: '{}' },
    asOf: NOW,
  });
  const intent = {
    job_type: 'publish_and_submit_clip',
    status: 'running',
    claim_token: 'claim-token',
    idempotency_key: 'idempotency-key',
    input_ref: {
      campaign_id: CAMPAIGN_ID,
      campaign_revision_hash: REVISION,
      publication_id: exactRequest.publication.id,
      submission_request_sha256: preflight.request_sha256,
    },
  };
  let executeCalls = 0;
  const result = await executeContentRewardsSubmission({
    marketplace,
    request: exactRequest,
    preflight,
    expectedRevision: permissionRevision,
    intent,
    env: { CLIPPING_CONTENT_REWARDS_PROFILE_DIR: '/runtime/content-rewards' },
    fsExists: () => true,
    cliRunner: (_executable, args) => {
      if (args[2] === 'run-code') {
        executeCalls += 1;
        return { ok: true, stdout: JSON.stringify({ result: JSON.stringify({
          status: 'submission_outcome_uncertain',
          submit_attempted: true,
          submissions_url: 'https://contentrewards.com/c/submissions',
        }) }) };
      }
      return { ok: true, stdout: '{}' };
    },
    asOf: NOW,
  });
  assert.equal(result.status, 'submission_outcome_uncertain');
  assert.equal(result.submit_attempted, true);
  assert.equal(result.retry_without_reconciliation, false);
  assert.equal(executeCalls, 1);

  await assert.rejects(() => executeContentRewardsSubmission({
    marketplace,
    request: exactRequest,
    preflight,
    expectedRevision: permissionRevision,
    intent: { ...intent, input_ref: { ...intent.input_ref, publication_id: 'different' } },
    env: { CLIPPING_CONTENT_REWARDS_PROFILE_DIR: '/runtime/content-rewards' },
    fsExists: () => true,
    cliRunner: () => { throw new Error('browser must not open'); },
    asOf: NOW,
  }), /does not match/u);
});

test('browser execution code verifies the exact form before one final click and then reads submissions', () => {
  const code = buildContentRewardsSubmissionExecuteRunCode({
    allowedOrigins: ['https://contentrewards.com'],
    campaignUrl: `https://contentrewards.com/c/campaigns/${EXTERNAL_CAMPAIGN_ID}`,
    submissionsUrl: 'https://contentrewards.com/c/submissions',
    publicUrl: 'https://youtube.com/shorts/4wGrQmL6QCA',
    expectedForm: readyPayload().form,
  });
  assert.match(code, /JSON\.stringify\(actualForm\) !== JSON\.stringify\(expectedForm\)/u);
  assert.equal((code.match(/finalButton\.click/g) || []).length, 1);
  assert.match(code, /page\.goto\(submissionsUrl/u);
  assert.match(buildContentRewardsSubmissionPreflightRunCode({
    allowedOrigins: ['https://contentrewards.com'],
    campaignUrl: `https://contentrewards.com/c/campaigns/${EXTERNAL_CAMPAIGN_ID}`,
    recentPostMaxAgeMinutes: 30,
  }), /recentPostMaxAgeMinutes = 30/u);
});

test('publish-and-submit enqueue is idempotent and binds exact campaign, publication, and approval hashes', async () => {
  const requests = [];
  const store = new ClippingCampaignStore({
    supabaseUrl: 'https://example.supabase.co',
    serviceRoleKey: 'secret',
    fetchImpl: async (url, options) => {
      requests.push({ url: String(url), options });
      return {
        status: 201,
        ok: true,
        json: async () => [{ id: 'job-id', status: 'queued' }],
      };
    },
  });
  await store.enqueuePublishAndSubmit({
    campaignId: CAMPAIGN_ID,
    campaignRevisionHash: REVISION,
    publicationId: 'clip-preview-1370e766e4d9a673',
    publicationExternalId: '4wGrQmL6QCA',
    submissionRequestSha256: 'd'.repeat(64),
    formFingerprint: 'e'.repeat(64),
    approvalManifestPath: '/Volumes/T7/ORION/clipping/manifests/approval.json',
    approvalManifestSha256: 'f'.repeat(64),
    discordThreadId: '1581993003495587911',
    discordMessageId: 'message-1',
  });
  const body = JSON.parse(requests[0].options.body)[0];
  assert.equal(body.job_type, 'publish_and_submit_clip');
  assert.equal(body.max_attempts, 1);
  assert.equal(body.input_ref.publication_id, 'clip-preview-1370e766e4d9a673');
  assert.equal(body.input_ref.approval_manifest_path, '/Volumes/T7/ORION/clipping/manifests/approval.json');
  assert.equal(body.input_ref.discord_message_id, 'message-1');
  assert.match(requests[0].url, /on_conflict=namespace,idempotency_key/u);
});

test('YouTube immediate publication changes only status and reports the external id', async () => {
  assert.deepEqual(buildYoutubePublishNowUpdatePlan('video-id').body, {
    id: 'video-id',
    status: { privacyStatus: 'public' },
  });
  const calls = [];
  const result = await publishYoutubeVideoNow({
    externalId: 'video-id',
    clientConfig: { clientId: 'client', clientSecret: 'secret' },
    refreshToken: 'refresh',
    fetchImpl: async (url, options) => {
      calls.push({ url: String(url), options });
      const payload = String(url).includes('oauth2.googleapis.com')
        ? { access_token: 'access', expires_in: 3600 }
        : { id: 'video-id', status: { privacyStatus: 'public' } };
      return { ok: true, status: 200, text: async () => JSON.stringify(payload) };
    },
  });
  assert.equal(result.externalId, 'video-id');
  assert.equal(result.privacyStatus, 'public');
  assert.equal(calls.length, 2);
  assert.deepEqual(JSON.parse(calls[1].options.body), {
    id: 'video-id', status: { privacyStatus: 'public' },
  });
});
