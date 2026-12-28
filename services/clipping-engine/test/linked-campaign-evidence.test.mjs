import assert from 'node:assert/strict';
import test from 'node:test';
import { createMarketplacePermissionRevision } from '../src/automation-policy.mjs';
import {
  CampaignExtractionSectionError,
  buildCampaignExtractionPrompt,
  extractCampaignWithOllama,
} from '../src/campaign-qualifier.mjs';
import { projectCampaignExtractionEvidence } from '../src/campaign-evidence-projection.mjs';
import { loadClippingEngineConfig } from '../src/config.mjs';
import { runContentRewardsInspection } from '../src/content-rewards-browser.mjs';
import {
  buildGoogleDocumentExportUrl,
  googleDocumentId,
  unwrapGoogleRedirectUrl,
} from '../src/google-doc-evidence.mjs';
import {
  buildLinkedEvidencePageRunCode,
  canonicalizeLinkedEvidenceUrl,
  collectLinkedCampaignEvidence,
  resolveLinkedEvidenceSettings,
} from '../src/linked-campaign-evidence.mjs';

const CAMPAIGN_URL = 'https://contentrewards.com/c/campaigns/canary';

async function marketplaceContext() {
  const config = await loadClippingEngineConfig();
  const marketplace = config.marketplaces.find((item) => item.key === 'content-rewards');
  return {
    marketplace,
    revision: createMarketplacePermissionRevision(marketplace, 'discovery'),
    settings: resolveLinkedEvidenceSettings(marketplace),
  };
}

test('linked campaign evidence is bounded by configured public URL prefixes', async () => {
  const { settings } = await marketplaceContext();
  assert.equal(settings.enabled, true);
  assert.equal(settings.maxPages, 12);
  assert.equal(settings.maxResponseBytesPerPage, 8_000_000);
  assert.equal(settings.maxTotalResponseBytes, 16_000_000);
  assert.equal(
    canonicalizeLinkedEvidenceUrl(
      'https://app.notion.com/p/RULES-abc?source=copy_link#section',
      settings,
    ),
    'https://app.notion.com/p/RULES-abc',
  );
  assert.equal(canonicalizeLinkedEvidenceUrl('https://attacker.example/p/rules', settings), null);
  assert.equal(canonicalizeLinkedEvidenceUrl('https://user:pass@app.notion.com/p/rules', settings), null);
  const code = buildLinkedEvidencePageRunCode({
    targetUrl: 'https://app.notion.com/p/RULES-abc',
    settings,
  });
  assert.match(code, /page\.goto/u);
  assert.match(code, /maximumBytes = 8000000/u);
  assert.match(code, /response_bytes: responseBytes/u);
  assert.doesNotMatch(code, /\.click\(|\.fill\(|submit\(/u);
});

test('public Google Docs evidence uses a bounded inert HTML export reader', async () => {
  const { settings } = await marketplaceContext();
  const documentUrl = 'https://docs.google.com/document/d/Doc_123-abc/edit?usp=sharing';
  assert.equal(googleDocumentId(documentUrl), 'Doc_123-abc');
  assert.equal(
    canonicalizeLinkedEvidenceUrl(documentUrl, settings),
    'https://docs.google.com/document/d/Doc_123-abc/edit',
  );
  assert.equal(
    buildGoogleDocumentExportUrl(documentUrl),
    'https://docs.google.com/document/d/Doc_123-abc/export?format=html',
  );
  assert.equal(googleDocumentId('https://docs.google.com/spreadsheets/d/Doc_123/edit'), null);
  const code = buildLinkedEvidencePageRunCode({ targetUrl: documentUrl, settings });
  assert.match(code, /maximumBytes = 8000000/u);
  assert.match(code, /context\(\)\.request\.get\(exportUrl/u);
  assert.match(code, /maxRedirects: 5/u);
  assert.match(code, /timeout: 30000/u);
  assert.match(code, /docs\\\.google\\\.com/u);
  assert.match(code, /DOMParser/u);
  assert.match(code, /response_too_large/u);
  assert.doesNotMatch(code, /AbortController/u);
  assert.doesNotMatch(code, /new URL\(response\.url\(\)\)/u);
  assert.doesNotMatch(code, /page\.goto|\.click\(|\.fill\(|submit\(/u);
});

test('linked evidence enforces a cumulative raw-response budget before later pages are trusted', async () => {
  const { settings } = await marketplaceContext();
  const rulesUrl = 'https://app.notion.com/p/Rules';
  const formatsUrl = 'https://app.notion.com/p/Formats';
  const result = await collectLinkedCampaignEvidence({
    initialLinks: [
      { label: 'Rules', url: rulesUrl },
      { label: 'Formats', url: formatsUrl },
    ],
    settings: {
      ...settings,
      maxResponseBytesPerPage: 8_000_000,
      maxTotalResponseBytes: 10_000_000,
    },
    readPage: async (url) => ({
      status: 'captured',
      url,
      title: url.endsWith('/Rules') ? 'Rules' : 'Formats',
      body: 'Bounded campaign evidence.',
      body_truncated: false,
      response_bytes: 6_000_000,
      links: [],
    }),
  });
  assert.equal(result.status, 'incomplete');
  assert.equal(result.truncated, true);
  assert.equal(result.sections.length, 1);
  assert.equal(result.total_response_bytes, 6_000_000);
  assert.deepEqual(result.errors, [{
    url: formatsUrl,
    reason: 'response_budget_exhausted',
  }]);
});

test('Google redirect links unwrap to bounded source evidence without being followed', async () => {
  const { settings } = await marketplaceContext();
  const documentUrl = 'https://docs.google.com/document/d/Doc_123-abc/edit';
  const sourceUrl = 'https://drive.google.com/file/d/source-id/view?usp=sharing';
  const redirect = `https://www.google.com/url?q=${encodeURIComponent(sourceUrl)}&sa=D`;
  assert.equal(unwrapGoogleRedirectUrl(redirect), sourceUrl);
  assert.equal(unwrapGoogleRedirectUrl('https://www.google.com/url?q=javascript%3Aalert(1)'), null);
  const result = await collectLinkedCampaignEvidence({
    initialLinks: [{ label: 'Google Doc', url: documentUrl }],
    settings,
    readPage: async () => ({
      status: 'captured',
      url: documentUrl,
      title: 'Podcast campaign brief',
      body: 'Anything from the supplied episode is fair game for an original edit.',
      body_truncated: false,
      links: [{ label: 'Full Episode Download', url: redirect }],
    }),
  });
  assert.equal(result.status, 'complete');
  assert.equal(result.sections.length, 1);
  assert.deepEqual(result.supporting_links, [{
    label: 'Full Episode Download',
    url: 'https://drive.google.com/file/d/source-id/view',
  }]);
});

test('plain-text media URLs inherit a nearby source heading without collecting form links', async () => {
  const { settings } = await marketplaceContext();
  const documentUrl = 'https://docs.google.com/document/d/Doc_123-abc/edit';
  const result = await collectLinkedCampaignEvidence({
    initialLinks: [{ label: 'Google Doc', url: documentUrl }],
    settings,
    readPage: async () => ({
      status: 'captured',
      url: documentUrl,
      title: 'Campaign requirements',
      body: [
        'Episode / campaign footage',
        'https://youtu.be/video-id?si=tracking',
        'Or',
        'https://drive.google.com/file/d/source-id/view?usp=drive_link',
        'Instagram analytics form',
        'https://forms.gle/form-id',
      ].join('\n'),
      body_truncated: false,
      links: [],
    }),
  });
  assert.deepEqual(result.supporting_links, [
    { label: 'Episode / campaign footage', url: 'https://youtu.be/video-id' },
    {
      label: 'Episode / campaign footage',
      url: 'https://drive.google.com/file/d/source-id/view',
    },
  ]);
});

test('linked evidence collection follows bounded guideline pages and retains safe source links', async () => {
  const { settings } = await marketplaceContext();
  const pages = new Map([
    ['https://app.notion.com/p/Main', {
      status: 'captured',
      url: 'https://app.notion.com/p/Main',
      title: 'Campaign guide',
      body: 'Main campaign brief.',
      links: [
        { label: 'RULES', url: 'https://app.notion.com/p/Rules?source=copy' },
        { label: 'Account setup', url: 'https://app.notion.com/p/Setup' },
        { label: 'Unrelated', url: 'https://attacker.example/steal' },
      ],
    }],
    ['https://app.notion.com/p/Rules', {
      status: 'captured',
      url: 'https://app.notion.com/p/Rules',
      title: 'Rules',
      body: 'Post 8 to 20 seconds and submit within 30 minutes.',
      links: [
        { label: 'Source clips', url: 'https://drive.google.com/drive/folders/source-id?usp=sharing' },
        { label: 'Warmup guide', url: 'https://app.notion.com/p/Warmup' },
      ],
    }],
    ['https://app.notion.com/p/Setup', {
      status: 'captured',
      url: 'https://app.notion.com/p/Setup',
      title: 'Account setup',
      body: 'Use a gaming account and platform-specific bio.',
      links: [],
    }],
    ['https://app.notion.com/p/Warmup', {
      status: 'captured',
      url: 'https://app.notion.com/p/Warmup',
      title: 'Warmup',
      body: 'Warm up a new account before posting.',
      links: [],
    }],
  ]);
  const result = await collectLinkedCampaignEvidence({
    initialLinks: [{ label: 'Campaign guide', url: 'https://app.notion.com/p/Main?source=copy' }],
    settings,
    readPage: async (url) => pages.get(url) || { status: 'missing_fixture' },
  });
  assert.equal(result.status, 'complete');
  assert.equal(result.sections.length, 4);
  assert.deepEqual(result.sections.map((item) => item.depth), [0, 1, 1, 2]);
  assert.deepEqual(result.supporting_links, [{
    label: 'Source clips',
    url: 'https://drive.google.com/drive/folders/source-id',
  }]);
  assert.equal(JSON.stringify(result).includes('attacker.example'), false);
});

test('truncated or unreadable linked guidelines fail closed', async () => {
  const { settings } = await marketplaceContext();
  const result = await collectLinkedCampaignEvidence({
    initialLinks: [
      { label: 'Rules', url: 'https://app.notion.com/p/Rules' },
      { label: 'Formats', url: 'https://app.notion.com/p/Formats' },
    ],
    settings,
    readPage: async (url) => (url.endsWith('/Rules')
      ? {
        status: 'captured', url, title: 'Rules', body: 'partial', body_truncated: true, links: [],
      }
      : { status: 'browser_run_failed' }),
  });
  assert.equal(result.status, 'incomplete');
  assert.equal(result.truncated, true);
  assert.deepEqual(result.errors, [{
    url: 'https://app.notion.com/p/Formats',
    reason: 'browser_run_failed',
  }]);
});

test('linked evidence follows profile and bio requirement pages for deterministic account review', async () => {
  const { settings } = await marketplaceContext();
  const pages = new Map([
    ['https://app.notion.com/p/Main', {
      status: 'captured',
      url: 'https://app.notion.com/p/Main',
      title: 'Campaign guide',
      body: 'Read every operational requirement.',
      links: [{ label: 'Bio and profile requirements', url: 'https://app.notion.com/p/Profile' }],
    }],
    ['https://app.notion.com/p/Profile', {
      status: 'captured',
      url: 'https://app.notion.com/p/Profile',
      title: 'Profile requirements',
      body: 'Keep the campaign link in your bio for 30 days.',
      links: [],
    }],
  ]);
  const result = await collectLinkedCampaignEvidence({
    initialLinks: [{ label: 'Campaign guide', url: 'https://app.notion.com/p/Main' }],
    settings,
    readPage: async (url) => pages.get(url) || { status: 'missing_fixture' },
  });
  assert.equal(result.status, 'complete');
  assert.deepEqual(result.sections.map((item) => item.title), [
    'Campaign guide',
    'Profile requirements',
  ]);
});

test('Content Rewards inspection collects linked evidence before returning inspected', async () => {
  const { marketplace, revision } = await marketplaceContext();
  let runCodeCalls = 0;
  const cliRunner = (_executable, args) => {
    if (args.includes('open') || args.includes('close')) return { ok: true, stdout: '{}' };
    runCodeCalls += 1;
    const payload = runCodeCalls === 1
      ? {
        status: 'inspected',
        url: CAMPAIGN_URL,
        title: 'Canary campaign',
        body: 'Campaign body',
        links: [{ label: 'Full guide', url: 'https://app.notion.com/p/Guide' }],
        hiddenEvidence: false,
      }
      : {
        status: 'captured',
        url: 'https://app.notion.com/p/Guide',
        title: 'Full guide',
        body: 'Every clip must include the campaign message.',
        body_truncated: false,
        links: [],
      };
    return { ok: true, stdout: JSON.stringify({ result: JSON.stringify(payload) }) };
  };
  const result = await runContentRewardsInspection({
    marketplace,
    campaignUrl: CAMPAIGN_URL,
    expectedRevision: revision,
    env: { CLIPPING_CONTENT_REWARDS_PROFILE_DIR: '/tmp/content-rewards-profile' },
    fsExists: () => true,
    asOf: new Date('2026-12-10T12:00:00.000Z'),
    cliRunner,
  });
  assert.equal(result.status, 'inspected');
  assert.equal(result.linkedEvidence.status, 'complete');
  assert.equal(result.evidenceSections.length, 1);
  assert.equal(result.evidenceSections[0].source_url, 'https://app.notion.com/p/Guide');
  assert.equal(runCodeCalls, 2);
});

test('campaign extraction projects linked evidence per section and reports exact timeout stage', async () => {
  const longNoise = 'irrelevant navigation '.repeat(400);
  const snapshot = {
    title: 'Canary',
    url: CAMPAIGN_URL,
    body: longNoise,
    links: [],
    evidenceSections: [
      {
        source_url: 'https://app.notion.com/p/Rules',
        title: 'Rules and timing',
        body: 'TikTok and Instagram. Submit within 30 minutes. Music permission is unknown.',
        depth: 1,
      },
      {
        source_url: 'https://app.notion.com/p/Pay',
        title: 'Payout and review',
        body: '$1.50 per 1,000 views. Minimum payout $1.50. Campaign team approves clips.',
        depth: 1,
      },
      {
        source_url: 'https://app.notion.com/p/Format',
        title: 'Formats',
        body: 'Videos must be 8 to 20 seconds and include on-screen AI text.',
        depth: 1,
      },
    ],
  };
  const rights = projectCampaignExtractionEvidence(snapshot, 'rights_distribution_timing');
  const economics = projectCampaignExtractionEvidence(snapshot, 'economics_review_performance');
  assert.ok(rights.body.length <= 7000);
  assert.ok(economics.body.length <= 7000);
  assert.ok(rights.body.indexOf('Submit within 30 minutes') < rights.body.indexOf('Minimum payout'));
  assert.ok(economics.body.indexOf('Minimum payout') < economics.body.indexOf('Submit within 30 minutes'));
  const prompt = buildCampaignExtractionPrompt({
    snapshot,
    defaults: { source_url: CAMPAIGN_URL },
    section: 'constraints_evidence_gaps',
  });
  assert.match(prompt, /8 to 20 seconds/u);
  assert.ok(prompt.length < 20_000);

  const abort = new Error('timed out');
  abort.name = 'AbortError';
  await assert.rejects(() => extractCampaignWithOllama({
    snapshot,
    defaults: {
      marketplace_key: 'content-rewards',
      external_campaign_id: 'canary',
      search_profile_key: 'gaming-gta-vi-pilot',
      source_url: CAMPAIGN_URL,
    },
    modelConfig: {
      endpoint: 'http://127.0.0.1:11434', model: 'test-model', keep_alive: 0,
    },
    fetchImpl: async () => { throw abort; },
  }), (error) => {
    assert.ok(error instanceof CampaignExtractionSectionError);
    assert.equal(error.section, 'identity_source');
    assert.equal(error.attempt, 1);
    assert.equal(error.code, 'timeout');
    return true;
  });
});
