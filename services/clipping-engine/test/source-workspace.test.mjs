import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { prepareClippingSource } from '../index.mjs';
import { loadClippingEngineConfig } from '../src/config.mjs';
import { LocalSourceIntakeSchema } from '../src/source-contract.mjs';
import {
  CLIPPING_WORKSPACE_DIRECTORIES,
  inspectClippingWorkspace,
  prepareLocalClippingSource,
} from '../src/source-workspace.mjs';
import { emptyCampaignAccountRequirements } from '../src/campaign-account-requirements.mjs';

const CAMPAIGN_ID = '5f94f0cc-e64b-4a89-8246-6a10e77d1125';
const REVISION_HASH = 'a'.repeat(64);

function sourceInput(localPath) {
  return {
    campaign_id: CAMPAIGN_ID,
    revision_hash: REVISION_HASH,
    local_path: localPath,
    display_name: 'GTA VI campaign source.mp4',
    composition_strategy: 'gameplay',
    permission: {
      basis: 'campaign_supplied_assets',
      evidence_url: 'https://contentrewards.com/c/campaigns/example',
      evidence_revision: REVISION_HASH,
      allows_editing: true,
      allows_commercial_publication: true,
      accepted_by: 'operator',
      accepted_at: '2026-12-11T12:00:00.000Z',
    },
  };
}

async function testConfig(archiveRoot) {
  const config = await loadClippingEngineConfig();
  return {
    ...config,
    archive_root: archiveRoot,
    media: {
      ...config.media,
      minimum_free_bytes: 0,
      maximum_source_bytes: 1_000_000,
      maximum_source_duration_seconds: 600,
    },
  };
}

function validProbe(sizeBytes) {
  return {
    duration_seconds: 95.25,
    size_bytes: sizeBytes,
    format_names: ['mov', 'mp4'],
    video: { codec: 'h264', width: 1920, height: 1080, frame_rate: 30 },
    audio: { codec: 'aac', channels: 2, sample_rate: 48_000 },
  };
}

test('source intake requires explicit editing and commercial-publication permission', () => {
  const input = sourceInput('/tmp/source.mp4');
  input.permission.allows_commercial_publication = false;
  assert.throws(() => LocalSourceIntakeSchema.parse(input), /expected true/u);
});

test('CLI enqueue remains disabled behind both engine and media kill switches', async () => {
  await assert.rejects(() => prepareClippingSource({
    inputPath: 'not-read-while-disabled.json',
    enqueue: true,
    runtimeConfig: { env: {} },
    store: {},
  }), /both engine and media production/u);
});

test('workspace provisioning creates bounded T7 artifact directories and proves atomic writes', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'orion-clipping-workspace-'));
  try {
    const config = await testConfig(join(directory, 'archive'));
    const result = inspectClippingWorkspace(config, { provision: true, allowNonT7Root: true });
    assert.equal(result.ready, true);
    assert.deepEqual(Object.keys(result.paths), [...CLIPPING_WORKSPACE_DIRECTORIES]);
    assert.equal(Object.values(result.paths).every((path) => existsSync(path)), true);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
test('accepted local source import is hash-bound, manifest-backed and idempotently enqueued', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'orion-clipping-source-'));
  const localPath = join(directory, 'input.mp4');
  await writeFile(localPath, Buffer.from('synthetic-video-fixture'));
  const enqueueCalls = [];
  const acceptedCampaign = {
    id: CAMPAIGN_ID,
    revision_hash: REVISION_HASH,
    status: 'accepted',
    marketplace_key: 'content-rewards',
    external_campaign_id: 'campaign-example',
    terms_summary: {
      account_requirements: emptyCampaignAccountRequirements('not_stated'),
    },
  };
  const store = {
    async getCampaignRevision() { return acceptedCampaign; },
    async getLatestCampaignRevision() { return acceptedCampaign; },
    async enqueueClipProduction(input) {
      enqueueCalls.push(input);
      return { id: 'produce-clip-job', status: 'queued' };
    },
  };

  try {
    const config = await testConfig(join(directory, 'archive'));
    inspectClippingWorkspace(config, { provision: true, allowNonT7Root: true });
    const options = {
      input: sourceInput(localPath),
      config,
      store,
      enqueue: true,
      allowNonT7Root: true,
      now: new Date('2026-12-11T13:00:00.000Z'),
      probeVideo: async (_path, sizeBytes) => validProbe(sizeBytes),
    };
    const first = await prepareLocalClippingSource(options);
    const second = await prepareLocalClippingSource({
      ...options,
      now: new Date('2026-12-11T14:00:00.000Z'),
    });

    assert.equal(first.status, 'queued');
    assert.equal(first.manifest_path, second.manifest_path);
    assert.equal(first.manifest_sha256, second.manifest_sha256);
    assert.equal(enqueueCalls.length, 2);
    assert.deepEqual(enqueueCalls[0], enqueueCalls[1]);
    const manifest = JSON.parse(await readFile(first.manifest_path, 'utf8'));
    assert.equal(manifest.imported_at, '2026-12-11T13:00:00.000Z');
    assert.equal(manifest.composition_strategy, 'gameplay');
    assert.equal(manifest.permission.allows_commercial_publication, true);
    assert.equal(manifest.probe.video.width, 1920);
    assert.equal(manifest.source_relative_path.startsWith('sources'), true);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
test('source import fails before workspace mutation for a non-accepted revision', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'orion-clipping-rejected-source-'));
  const localPath = join(directory, 'input.mp4');
  const archiveRoot = join(directory, 'archive');
  await writeFile(localPath, Buffer.from('synthetic-video-fixture'));
  try {
    const config = await testConfig(archiveRoot);
    await assert.rejects(() => prepareLocalClippingSource({
      input: sourceInput(localPath),
      config,
      store: {
        getCampaignRevision: async () => ({ status: 'rejected' }),
        getLatestCampaignRevision: async () => null,
      },
      allowNonT7Root: true,
    }), /exact accepted campaign revision/u);
    assert.equal(existsSync(archiveRoot), false);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('source import fails before workspace mutation for a stale accepted revision', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'orion-clipping-stale-source-'));
  const localPath = join(directory, 'input.mp4');
  const archiveRoot = join(directory, 'archive');
  await writeFile(localPath, Buffer.from('synthetic-video-fixture'));
  const accepted = {
    id: CAMPAIGN_ID,
    revision_hash: REVISION_HASH,
    status: 'accepted',
    marketplace_key: 'content-rewards',
    external_campaign_id: 'campaign-example',
    terms_summary: {
      account_requirements: emptyCampaignAccountRequirements('not_stated'),
    },
  };
  try {
    const config = await testConfig(archiveRoot);
    await assert.rejects(() => prepareLocalClippingSource({
      input: sourceInput(localPath),
      config,
      store: {
        getCampaignRevision: async () => accepted,
        getLatestCampaignRevision: async () => ({
          ...accepted,
          id: 'newer-revision-id',
          revision_hash: 'b'.repeat(64),
        }),
      },
      allowNonT7Root: true,
    }), /stale accepted campaign revision/u);
    assert.equal(existsSync(archiveRoot), false);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('source import fails before workspace mutation when account obligations were never assessed', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'orion-clipping-legacy-source-'));
  const localPath = join(directory, 'input.mp4');
  const archiveRoot = join(directory, 'archive');
  await writeFile(localPath, Buffer.from('synthetic-video-fixture'));
  const accepted = {
    id: CAMPAIGN_ID,
    revision_hash: REVISION_HASH,
    status: 'accepted',
    marketplace_key: 'content-rewards',
    external_campaign_id: 'campaign-example',
    terms_summary: {},
  };
  try {
    const config = await testConfig(archiveRoot);
    await assert.rejects(() => prepareLocalClippingSource({
      input: sourceInput(localPath),
      config,
      store: {
        getCampaignRevision: async () => accepted,
        getLatestCampaignRevision: async () => accepted,
      },
      allowNonT7Root: true,
    }), /account obligations to be assessed/u);
    assert.equal(existsSync(archiveRoot), false);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
