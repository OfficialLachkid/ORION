import test from 'node:test';
import assert from 'node:assert/strict';
import { executeProductVideoAction } from '../src/product-video-executor.mjs';

test('manual review generation uses the selected channel config and default review-thread routing', async () => {
  const runCalls = [];
  const normalizePath = (value) => String(value || '').replaceAll('\\', '/');

  const result = await executeProductVideoAction(
    'poke_quizz_generate_review',
    {
      task_id: 'TASK-ORION-PQ-GENERATE-TEST',
      submitted_at: '2026-08-10T09:45:00.000Z',
      poke_quizz_generate_review: {
        templateKey: 'find-the-shiny',
        templateId: 'pokemon.find-the-shiny.v1',
        templateLabel: 'Find the Shiny',
        channelSelector: 'trivamon-youtube',
        channelLabel: 'TrivaMon',
        channelConfigPath: 'services/product-video-agent/config/channels/trivamon-youtube.json',
      },
    },
    { env: {} },
    {
      ensurePreferredPokeQuizzCatalogJsonPath: async () => 'data/runtime/product-video-agent/pokedex/gen1-gen9-localized.json',
      loadPublicationChannelProfiles: async () => ([
        {
          platform: 'youtube_shorts',
          account_key: 'trivamon-youtube',
          metadata: {
            review_thread_id: '1536146358749233222',
          },
        },
      ]),
      findPublicationChannelProfile: (profiles) => profiles[0],
      runProcess: async (options) => {
        runCalls.push(options);
        return {
          stdout: JSON.stringify({
            publication_id: 'publication-trivamon-review-1',
            preview_url: 'https://youtube.com/shorts/manual-preview',
            task_id: 'TASK-ORION-PQ-PUBLISH-MANUAL',
            message_id: '1536308033032945767',
            render_path: 'data/runtime/product-video-agent/poke-quizz/manual-preview.mp4',
          }, null, 2),
        };
      },
    },
  );

  assert.equal(runCalls.length, 1);
  assert.equal(
    normalizePath(runCalls[0].args[0]).endsWith('services/product-video-agent/scripts/generate-poke-quizz-review.mjs'),
    true,
  );
  assert.equal(runCalls[0].args.includes('--catalog-json'), true);
  assert.equal(runCalls[0].args.includes('--channel-config'), true);
  assert.equal(runCalls[0].args.includes('--template-id'), true);
  assert.equal(runCalls[0].args.includes('--channel'), true);
  assert.equal(runCalls[0].args.includes('--thread-id'), true);
  assert.equal(
    normalizePath(runCalls[0].args[runCalls[0].args.indexOf('--catalog-json') + 1]).endsWith('data/runtime/product-video-agent/pokedex/gen1-gen9-localized.json'),
    true,
  );
  assert.equal(
    normalizePath(runCalls[0].args[runCalls[0].args.indexOf('--channel-config') + 1]).endsWith('services/product-video-agent/config/channels/trivamon-find-the-shiny-youtube.json'),
    false,
  );
  assert.equal(
    normalizePath(runCalls[0].args[runCalls[0].args.indexOf('--channel-config') + 1]).endsWith('services/product-video-agent/config/channels/trivamon-youtube.json'),
    true,
  );
  assert.equal(runCalls[0].args[runCalls[0].args.indexOf('--template-id') + 1], 'pokemon.find-the-shiny.v1');
  assert.equal(runCalls[0].args[runCalls[0].args.indexOf('--channel') + 1], 'trivamon-youtube');
  assert.equal(runCalls[0].args[runCalls[0].args.indexOf('--thread-id') + 1], '1536146358749233222');
  assert.equal(result.report.state, 'preview_generated');
  assert.equal(result.report.previewUrl, 'https://youtube.com/shorts/manual-preview');
  assert.equal(result.report.publicationId, 'publication-trivamon-review-1');
});

test('manual long-form Bubble Showdown generation uses its dedicated script and shared review routing', async () => {
  const runCalls = [];
  const normalizePath = (value) => String(value || '').replaceAll('\\', '/');
  const result = await executeProductVideoAction(
    'poke_quizz_generate_review',
    {
      task_id: 'TASK-ORION-PQ-GENERATE-LONG-BUBBLE',
      submitted_at: '2026-11-02T12:00:00.000Z',
      poke_quizz_generate_review: {
        templateKey: 'long-bubble-showdown',
        templateId: 'pokemon.long.bubble-showdown.v1',
        templateLabel: 'Bubble Showdown',
        contentFormat: 'long_form',
        channelSelector: 'poke-quizz-youtube',
        channelLabel: 'Poke Quizz',
        channelConfigPath: 'services/product-video-agent/config/channels/poke-quizz-youtube.json',
      },
    },
    { env: {} },
    {
      ensurePreferredPokeQuizzCatalogJsonPath: async () => 'data/runtime/product-video-agent/pokedex/gen1-gen9-localized.json',
      loadPublicationChannelProfiles: async () => ([{
        platform: 'youtube',
        account_key: 'poke-quizz-youtube',
        metadata: { review_thread_id: 'long-review-thread' },
      }]),
      findPublicationChannelProfile: (profiles) => profiles[0],
      runProcess: async (options) => {
        runCalls.push(options);
        return {
          stdout: JSON.stringify({
            publication_id: 'publication-long-bubble-1',
            preview_url: 'https://youtube.com/watch?v=long-bubble',
            task_id: 'TASK-ORION-PQ-PUBLISH-LONG',
            message_id: 'long-review-message',
            render_path: '/Volumes/T7/bubble-showdown-long.mp4',
          }),
        };
      },
    },
  );

  assert.equal(runCalls.length, 1);
  assert.equal(
    normalizePath(runCalls[0].args[0]).endsWith('services/product-video-agent/scripts/generate-pokemon-bubble-showdown-long-form-review.mjs'),
    true,
  );
  assert.equal(runCalls[0].args.includes('--template-id'), false);
  assert.equal(runCalls[0].timeoutMs, 7_200_000);
  assert.equal(result.report.contentFormat, 'long_form');
  assert.match(result.report.summary, /long-form Bubble Showdown/u);
});

test('manual review generation supports the type-speed-quiz channel config for TrivaMon', async () => {
  const runCalls = [];
  const normalizePath = (value) => String(value || '').replaceAll('\\', '/');

  await executeProductVideoAction(
    'poke_quizz_generate_review',
    {
      task_id: 'TASK-ORION-PQ-GENERATE-TEST-2',
      submitted_at: '2026-08-11T11:10:00.000Z',
      poke_quizz_generate_review: {
        templateKey: 'type-speed-quiz',
        templateId: 'pokemon.type-quiz.v1',
        templateLabel: 'Type Speed Quiz',
        channelSelector: 'trivamon-youtube',
        channelLabel: 'TrivaMon',
        channelConfigPath: 'services/product-video-agent/config/channels/trivamon-youtube.json',
      },
    },
    { env: {} },
    {
      ensurePreferredPokeQuizzCatalogJsonPath: async () => 'data/runtime/product-video-agent/pokedex/gen1-gen9-localized.json',
      loadPublicationChannelProfiles: async () => ([{
        platform: 'youtube_shorts',
        account_key: 'trivamon-youtube',
        metadata: {
          review_thread_id: '1536146358749233222',
        },
      }]),
      findPublicationChannelProfile: (profiles) => profiles[0],
      runProcess: async (options) => {
        runCalls.push(options);
        return {
          stdout: JSON.stringify({
            publication_id: 'publication-trivamon-speed-quiz-1',
            preview_url: 'https://youtube.com/shorts/manual-preview-speed-quiz',
            task_id: 'TASK-ORION-PQ-PUBLISH-MANUAL-2',
            message_id: '1536308033032945768',
            render_path: 'data/runtime/product-video-agent/poke-quizz/manual-preview-speed-quiz.mp4',
          }, null, 2),
        };
      },
    },
  );

  assert.equal(runCalls.length, 1);
  assert.equal(
    normalizePath(runCalls[0].args[runCalls[0].args.indexOf('--channel-config') + 1]).endsWith('services/product-video-agent/config/channels/trivamon-youtube.json'),
    true,
  );
  assert.equal(runCalls[0].args[runCalls[0].args.indexOf('--template-id') + 1], 'pokemon.type-quiz.v1');
  assert.equal(runCalls[0].args[runCalls[0].args.indexOf('--channel') + 1], 'trivamon-youtube');
});

test('manual review generation supports the type-speed-quiz channel config for Poke Guess', async () => {
  const runCalls = [];
  const normalizePath = (value) => String(value || '').replaceAll('\\', '/');

  await executeProductVideoAction(
    'poke_quizz_generate_review',
    {
      task_id: 'TASK-ORION-PQ-GENERATE-TEST-3',
      submitted_at: '2026-08-11T15:10:00.000Z',
      poke_quizz_generate_review: {
        templateKey: 'type-speed-quiz',
        templateId: 'pokemon.type-quiz.v1',
        templateLabel: 'Type Speed Quiz',
        channelSelector: 'poke-guess-youtube',
        channelLabel: 'Poke Guess',
        channelConfigPath: 'services/product-video-agent/config/channels/poke-guess-youtube.json',
      },
    },
    { env: {} },
    {
      ensurePreferredPokeQuizzCatalogJsonPath: async () => 'data/runtime/product-video-agent/pokedex/gen1-gen9-localized.json',
      loadPublicationChannelProfiles: async () => ([{
        platform: 'youtube_shorts',
        account_key: 'poke-guess-youtube',
        metadata: {
          review_thread_id: '1536721345440780339',
        },
      }]),
      findPublicationChannelProfile: (profiles) => profiles[0],
      runProcess: async (options) => {
        runCalls.push(options);
        return {
          stdout: JSON.stringify({
            publication_id: 'publication-poke-guess-speed-quiz-1',
            preview_url: 'https://youtube.com/shorts/manual-preview-poke-guess-speed-quiz',
            task_id: 'TASK-ORION-PQ-PUBLISH-MANUAL-3',
            message_id: '1536721345440780340',
            render_path: 'data/runtime/product-video-agent/poke-quizz/manual-preview-poke-guess-speed-quiz.mp4',
          }, null, 2),
        };
      },
    },
  );

  assert.equal(runCalls.length, 1);
  assert.equal(
    normalizePath(runCalls[0].args[runCalls[0].args.indexOf('--channel-config') + 1]).endsWith('services/product-video-agent/config/channels/poke-guess-youtube.json'),
    true,
  );
  assert.equal(runCalls[0].args[runCalls[0].args.indexOf('--template-id') + 1], 'pokemon.type-quiz.v1');
  assert.equal(runCalls[0].args[runCalls[0].args.indexOf('--channel') + 1], 'poke-guess-youtube');
  assert.equal(runCalls[0].args[runCalls[0].args.indexOf('--thread-id') + 1], '1536721345440780339');
});

test('manual review generation supports the dual-type channel config for DexGuess', async () => {
  const runCalls = [];
  const normalizePath = (value) => String(value || '').replaceAll('\\', '/');

  await executeProductVideoAction(
    'poke_quizz_generate_review',
    {
      task_id: 'TASK-ORION-PQ-GENERATE-TEST-4',
      submitted_at: '2026-08-13T15:10:00.000Z',
      poke_quizz_generate_review: {
        templateKey: 'dual-type-reveal',
        templateId: 'pokemon.dual-type-reveal.v1',
        templateLabel: 'Type Combination',
        channelSelector: 'dexguess-youtube',
        channelLabel: 'DexGuess',
        channelConfigPath: 'services/product-video-agent/config/channels/dexguess-youtube.json',
      },
    },
    { env: {} },
    {
      ensurePreferredPokeQuizzCatalogJsonPath: async () => 'data/runtime/product-video-agent/pokedex/gen1-gen9-localized.json',
      loadPublicationChannelProfiles: async () => ([{
        platform: 'youtube_shorts',
        account_key: 'dexguess-youtube',
        metadata: {
          review_thread_id: '1537438092338798684',
        },
      }]),
      findPublicationChannelProfile: (profiles) => profiles[0],
      runProcess: async (options) => {
        runCalls.push(options);
        return {
          stdout: JSON.stringify({
            publication_id: 'publication-dexguess-dual-type-1',
            preview_url: 'https://youtube.com/shorts/manual-preview-dexguess',
            task_id: 'TASK-ORION-PQ-PUBLISH-MANUAL-4',
            message_id: '1537438092338798685',
            render_path: 'data/runtime/product-video-agent/poke-quizz/manual-preview-dexguess.mp4',
          }, null, 2),
        };
      },
    },
  );

  assert.equal(runCalls.length, 1);
  assert.equal(
    normalizePath(runCalls[0].args[runCalls[0].args.indexOf('--channel-config') + 1]).endsWith('services/product-video-agent/config/channels/dexguess-youtube.json'),
    true,
  );
  assert.equal(runCalls[0].args[runCalls[0].args.indexOf('--template-id') + 1], 'pokemon.dual-type-reveal.v1');
  assert.equal(runCalls[0].args[runCalls[0].args.indexOf('--channel') + 1], 'dexguess-youtube');
  assert.equal(runCalls[0].args[runCalls[0].args.indexOf('--thread-id') + 1], '1537438092338798684');
});

test('manual review generation supports the memory channel config for Poke Quizz', async () => {
  const runCalls = [];
  const normalizePath = (value) => String(value || '').replaceAll('\\', '/');

  await executeProductVideoAction(
    'poke_quizz_generate_review',
    {
      task_id: 'TASK-ORION-PQ-GENERATE-TEST-MEMORY',
      submitted_at: '2026-08-14T10:10:00.000Z',
      poke_quizz_generate_review: {
        templateKey: 'memory',
        templateId: 'pokemon.memory.v1',
        templateLabel: 'Memory',
        channelSelector: 'poke-quizz-youtube',
        channelLabel: 'Poke Quizz',
        channelConfigPath: 'services/product-video-agent/config/channels/poke-quizz-youtube.json',
      },
    },
    { env: {} },
    {
      ensurePreferredPokeQuizzCatalogJsonPath: async () => 'data/runtime/product-video-agent/pokedex/gen1-gen9-localized.json',
      loadPublicationChannelProfiles: async () => ([{
        platform: 'youtube_shorts',
        account_key: 'poke-quizz-youtube',
        metadata: {
          review_thread_id: '1532709429902839810',
        },
      }]),
      findPublicationChannelProfile: (profiles) => profiles[0],
      runProcess: async (options) => {
        runCalls.push(options);
        return {
          stdout: JSON.stringify({
            publication_id: 'publication-poke-quizz-memory-1',
            preview_url: 'https://youtube.com/shorts/manual-preview-memory',
            task_id: 'TASK-ORION-PQ-PUBLISH-MANUAL-MEMORY',
            message_id: '1537500000000000001',
            render_path: 'data/runtime/product-video-agent/poke-quizz/manual-preview-memory.mp4',
          }, null, 2),
        };
      },
    },
  );

  assert.equal(runCalls.length, 1);
  assert.equal(
    normalizePath(runCalls[0].args[runCalls[0].args.indexOf('--channel-config') + 1]).endsWith('services/product-video-agent/config/channels/poke-quizz-youtube.json'),
    true,
  );
  assert.equal(runCalls[0].args[runCalls[0].args.indexOf('--template-id') + 1], 'pokemon.memory.v1');
  assert.equal(runCalls[0].args[runCalls[0].args.indexOf('--channel') + 1], 'poke-quizz-youtube');
  assert.equal(runCalls[0].args[runCalls[0].args.indexOf('--thread-id') + 1], '1532709429902839810');
});

test('manual review generation supports the stat-clash channel config for Poke Quizz', async () => {
  const runCalls = [];
  const normalizePath = (value) => String(value || '').replaceAll('\\', '/');

  await executeProductVideoAction(
    'poke_quizz_generate_review',
    {
      task_id: 'TASK-ORION-PQ-GENERATE-TEST-STAT-CLASH',
      submitted_at: '2026-08-31T10:10:00.000Z',
      poke_quizz_generate_review: {
        templateKey: 'stat-clash',
        templateId: 'pokemon.stat-clash.v1',
        templateLabel: 'Stat Clash',
        channelSelector: 'poke-quizz-youtube',
        channelLabel: 'Poke Quizz',
        channelConfigPath: 'services/product-video-agent/config/channels/poke-quizz-youtube.json',
      },
    },
    { env: {} },
    {
      ensurePreferredPokeQuizzCatalogJsonPath: async () => 'data/runtime/product-video-agent/pokedex/gen1-gen9-localized.json',
      loadPublicationChannelProfiles: async () => ([{
        platform: 'youtube_shorts',
        account_key: 'poke-quizz-youtube',
        metadata: {
          review_thread_id: '1532709429902839810',
        },
      }]),
      findPublicationChannelProfile: (profiles) => profiles[0],
      runProcess: async (options) => {
        runCalls.push(options);
        return {
          stdout: JSON.stringify({
            publication_id: 'publication-poke-quizz-stat-clash-1',
            preview_url: 'https://youtube.com/shorts/manual-preview-stat-clash',
            task_id: 'TASK-ORION-PQ-PUBLISH-MANUAL-STAT-CLASH',
            message_id: '1537500000000000002',
            render_path: 'data/runtime/product-video-agent/poke-quizz/manual-preview-stat-clash.mp4',
          }, null, 2),
        };
      },
    },
  );

  assert.equal(runCalls.length, 1);
  assert.equal(
    normalizePath(runCalls[0].args[runCalls[0].args.indexOf('--channel-config') + 1]).endsWith('services/product-video-agent/config/channels/poke-quizz-youtube.json'),
    true,
  );
  assert.equal(runCalls[0].args[runCalls[0].args.indexOf('--template-id') + 1], 'pokemon.stat-clash.v1');
  assert.equal(runCalls[0].args[runCalls[0].args.indexOf('--channel') + 1], 'poke-quizz-youtube');
  assert.equal(runCalls[0].args[runCalls[0].args.indexOf('--thread-id') + 1], '1532709429902839810');
});

test('publish approval triggers an immediate scheduling pass and returns the scheduled slot', async () => {
  const initialPublication = {
    id: 'publication-bug-ground',
    video_id: 'video-bug-ground',
    platform: 'youtube_shorts',
    account_key: 'poke-quizz-youtube',
    status: 'pending',
    preview_url: 'https://youtube.com/shorts/TeDQp0JgAdg',
    metadata: {
      workflow_state: 'preview_uploaded',
      review_thread_id: 'review-thread-1',
      review_message_id: 'review-message-1',
    },
  };
  const scheduledPublication = {
    ...initialPublication,
    status: 'scheduled',
    scheduled_for: '2026-08-03T06:00:00.000Z',
    metadata: {
      ...initialPublication.metadata,
      workflow_state: 'scheduled',
    },
  };

  let fetchCount = 0;
  const updateCalls = [];
  const runCalls = [];
  const queueSyncCalls = [];
  const reviewSyncCalls = [];
  const publicationStore = {
    async fetchPublicationById(id) {
      assert.equal(id, 'publication-bug-ground');
      fetchCount += 1;
      return fetchCount === 1 ? initialPublication : scheduledPublication;
    },
    async fetchVideoById(id) {
      assert.equal(id, 'video-bug-ground');
      return {
        id,
        render: {
          output_path: 'data/runtime/product-video-agent/poke-quizz/bug-ground.mp4',
        },
      };
    },
    async updatePublication(id, patch) {
      updateCalls.push({ id, patch });
      return {
        ...initialPublication,
        status: patch.status || initialPublication.status,
        metadata: {
          ...initialPublication.metadata,
          ...(patch.metadata || {}),
        },
      };
    },
  };

  const result = await executeProductVideoAction(
    'poke_quizz_publish_preview',
    {
      task_id: 'TASK-ORION-PQ-PUBLISH-TEST',
      approved_by: 'Lachkid',
      approved_by_id: '374565340644114433',
      poke_quizz_publication_review: {
        publicationId: 'publication-bug-ground',
        channelSelector: 'poke-quizz-youtube',
      },
    },
    { env: {} },
    {
      publicationStore,
      runProcess: async (options) => {
      runCalls.push(options);
      return {
        stdout: [
            '[info] Scheduled publication publication-bug-ground for 2026-08-03T06:00:00.000Z',
            JSON.stringify([
              {
                publication_id: 'publication-bug-ground',
                action: 'schedule_update',
                scheduled_for: '2026-08-03T06:00:00.000Z',
              },
            ], null, 2),
          ].join('\n'),
        };
      },
      syncQueueStatusMessage: async (options) => {
        queueSyncCalls.push(options);
        return { posted: true };
      },
      syncPublicationReviewMessage: async (options) => {
        reviewSyncCalls.push(options);
        return {
          updated: true,
          moved: true,
          routeAction: 'to_publish_queue',
          publication: options.publication,
        };
      },
      upsertAdditionalPlatformPublicationTargets: async () => [],
      queueStatusChannelProfile: {
        platform: 'youtube_shorts',
        account_key: 'poke-quizz-youtube',
      },
      executePublicationScriptPath: '/tmp/execute-youtube-publication.mjs',
    },
  );

  assert.equal(updateCalls.length, 1);
  assert.equal(updateCalls[0].patch.status, 'approved');
  assert.equal(updateCalls[0].patch.metadata.workflow_state, 'preview_approved');
  assert.equal(runCalls.length, 1);
  assert.deepEqual(runCalls[0].args.slice(0, 5), [
    '/tmp/execute-youtube-publication.mjs',
    '--channel',
    'poke-quizz-youtube',
    '--schedule-approved',
    '--as-of',
  ]);
  assert.equal(result.report.state, 'scheduled');
  assert.equal(result.report.workflowState, 'scheduled');
  assert.equal(result.report.scheduledFor, '2026-08-03T06:00:00.000Z');
  assert.equal(queueSyncCalls.length, 1);
  assert.equal(queueSyncCalls[0].channelSelector, 'poke-quizz-youtube');
  assert.equal(reviewSyncCalls.length, 1);
  assert.equal(reviewSyncCalls[0].publication.id, 'publication-bug-ground');
});

test('publish approval fans out scheduled publications to configured additional platforms', async () => {
  const initialPublication = {
    id: 'publication-platform-fanout',
    video_id: 'video-platform-fanout',
    platform: 'youtube_shorts',
    account_key: 'poke-quizz-youtube',
    status: 'pending',
    preview_url: 'https://youtube.com/shorts/fanout-preview',
    metadata: {
      workflow_state: 'preview_uploaded',
    },
  };
  const scheduledPublication = {
    ...initialPublication,
    status: 'scheduled',
    scheduled_for: '2026-09-08T10:00:00.000Z',
    metadata: {
      ...initialPublication.metadata,
      workflow_state: 'scheduled',
    },
  };
  let fetchCount = 0;
  const fanOutCalls = [];
  const publicationStore = {
    async fetchPublicationById() {
      fetchCount += 1;
      return fetchCount === 1 ? initialPublication : scheduledPublication;
    },
    async fetchVideoById(id) {
      return {
        id,
        render: {
          output_path: 'data/runtime/product-video-agent/poke-quizz/fanout.mp4',
        },
      };
    },
    async updatePublication(_id, patch) {
      return {
        ...initialPublication,
        status: patch.status || initialPublication.status,
        metadata: {
          ...initialPublication.metadata,
          ...(patch.metadata || {}),
        },
      };
    },
  };

  const result = await executeProductVideoAction(
    'poke_quizz_publish_preview',
    {
      task_id: 'TASK-ORION-PQ-PUBLISH-FANOUT',
      approved_by: 'Lachkid',
      approved_by_id: '374565340644114433',
      poke_quizz_publication_review: {
        publicationId: 'publication-platform-fanout',
        channelSelector: 'poke-quizz-youtube',
        tiktokDirectPost: {
          accountKey: 'poke-quizz-tiktok',
          creatorUsername: 'pokequizz7',
          privacyLevel: 'SELF_ONLY',
        },
        facebookReels: [{
          accountKey: 'poke-quizz-facebook',
          pageId: '1352400344631205',
          expectedPageName: 'Poke Quizz',
        }],
      },
    },
    { env: {} },
    {
      publicationStore,
      loadPublicationChannelProfiles: async () => ([{
        platform: 'youtube_shorts',
        account_key: 'poke-quizz-youtube',
        metadata: {
          publisher: {
            targets: [{
              platform: 'tiktok_video',
              account_key: 'poke-quizz-tiktok',
              enabled: true,
            }],
          },
        },
      }]),
      findPublicationChannelProfile: (profiles) => profiles[0],
      runProcess: async () => ({
        stdout: JSON.stringify([{
          publication_id: 'publication-platform-fanout',
          action: 'schedule_update',
          scheduled_for: '2026-09-08T10:00:00.000Z',
        }], null, 2),
      }),
      syncQueueStatusMessage: async () => ({ posted: true }),
      syncPublicationReviewMessage: async () => ({ updated: true, moved: true }),
      upsertAdditionalPlatformPublicationTargets: async (options) => {
        fanOutCalls.push(options);
        return [{
          platform: 'tiktok_video',
          account_key: 'poke-quizz-tiktok',
          publication_id: 'publication-target-tiktok',
          workflow_state: 'scheduled',
          scheduled_for: options.scheduledFor,
        }];
      },
      queueStatusChannelProfile: {
        platform: 'youtube_shorts',
        account_key: 'poke-quizz-youtube',
      },
      executePublicationScriptPath: '/tmp/execute-youtube-publication.mjs',
    },
  );

  assert.equal(fanOutCalls.length, 1);
  assert.equal(fanOutCalls[0].sourcePublication.id, 'publication-platform-fanout');
  assert.equal(fanOutCalls[0].scheduledFor, '2026-09-08T10:00:00.000Z');
  assert.equal(fanOutCalls[0].approval.approvedBy, 'Lachkid');
  assert.equal(fanOutCalls[0].approval.reviewTaskId, 'TASK-ORION-PQ-PUBLISH-FANOUT');
  assert.equal(fanOutCalls[0].approval.tiktokDirectPost.privacyLevel, 'SELF_ONLY');
  assert.equal(fanOutCalls[0].approval.facebookReels.length, 1);
  assert.equal(fanOutCalls[0].approval.facebookReels[0].accountKey, 'poke-quizz-facebook');
  assert.deepEqual(result.report.platformPublicationResults, [{
    platform: 'tiktok_video',
    account_key: 'poke-quizz-tiktok',
    publication_id: 'publication-target-tiktok',
    workflow_state: 'scheduled',
    scheduled_for: '2026-09-08T10:00:00.000Z',
  }]);
  assert.equal(result.report.severity, 'success');
});

test('publish approval: night-shift auto task (empty per-platform fields) rebuilds them from the publication so fan-out works', async () => {
  // Regression guard for the 2026-10-19 bug: buildNightShiftAutoPublishTask
  // creates a minimal task payload with no tiktokDirectPost / instagramReels / facebookReels.
  // Before the fix, that resulted in a stored social_publication_approval
  // with empty per-platform settings, which made addTikTokDirectPostApproval
  // addInstagramReelApproval, and addFacebookReelApproval throw during fan-out
  // (reconcileScheduledAdditionalPlatformTargets caught + swallowed, so
  // zero TikTok/Instagram/Facebook publication rows got created).
  // Fix: when the task doesn't carry per-platform settings, synthesise
  // them from buildPublicationReviewTaskAndPayload — same source the
  // manual Discord-click flow uses.
  const initialPublication = {
    id: 'publication-auto-fanout',
    video_id: 'video-auto-fanout',
    platform: 'youtube_shorts',
    account_key: 'trivamon-youtube',
    status: 'pending',
    metadata: { workflow_state: 'preview_uploaded' },
  };
  const scheduledPublication = {
    ...initialPublication, status: 'scheduled', scheduled_for: '2026-10-21T06:00:00.000Z',
    metadata: { ...initialPublication.metadata, workflow_state: 'scheduled' },
  };
  let fetchCount = 0;
  const fanOutCalls = [];
  const rebuildCalls = [];
  const publicationStore = {
    async fetchPublicationById() { fetchCount += 1; return fetchCount === 1 ? initialPublication : scheduledPublication; },
    async fetchVideoById(id) { return { id, render: { output_path: 'data/.../auto.mp4' } }; },
    async updatePublication(_id, patch) {
      return { ...initialPublication, status: patch.status || initialPublication.status, metadata: { ...initialPublication.metadata, ...(patch.metadata || {}) } };
    },
  };
  await executeProductVideoAction(
    'poke_quizz_publish_preview',
    {
      // Mirror what buildNightShiftAutoPublishTask produces — NO tiktokDirectPost / instagramReels
      task_id: 'TASK-ORION-PQ-AUTO-PUBLISH-publication-auto-fanout',
      approved_by: 'Night Shift Auto',
      approved_by_id: 'night-shift-auto',
      poke_quizz_publication_review: {
        publicationId: 'publication-auto-fanout',
        channelSelector: 'trivamon-youtube',
        scheduleMaxDays: 3,
      },
    },
    { env: {} },
    {
      publicationStore,
      loadPublicationChannelProfiles: async () => ([{
        platform: 'youtube_shorts', account_key: 'trivamon-youtube',
        metadata: { publisher: { targets: [
          { platform: 'tiktok_video', account_key: 'trivamon-tiktok', enabled: true },
          { platform: 'instagram_reels', account_key: 'trivamon-instagram', enabled: true },
          { platform: 'facebook_reels', account_key: 'trivamon-facebook', enabled: true },
        ] } },
      }]),
      findPublicationChannelProfile: (profiles) => profiles[0],
      // Mock the rebuilder — proves the executor invoked it and passed its output through
      buildPublicationReviewTaskAndPayload: async (opts) => {
        rebuildCalls.push(opts);
        // Shape matches buildPokeQuizzPublicationReviewTask's actual
        // output: per-platform fields are NESTED under
        // `poke_quizz_publication_review` (same place
        // assertPublicationReviewTask unwraps for the manual flow).
        return {
          reviewTask: {
            poke_quizz_publication_review: {
              tiktokDirectPost: { accountKey: 'trivamon-tiktok', creatorUsername: 'trivamon', privacyLevel: 'PUBLIC' },
              instagramReels: [{ accountKey: 'trivamon-instagram', instagramUserId: '17841449539714324', creatorUsername: 'trivamon' }],
              facebookReels: [{ accountKey: 'trivamon-facebook', pageId: '1507742829080633', expectedPageName: 'TrivaMon' }],
            },
          },
        };
      },
      runProcess: async () => ({ stdout: JSON.stringify([{ publication_id: 'publication-auto-fanout', action: 'schedule_update', scheduled_for: '2026-10-21T06:00:00.000Z' }]) }),
      syncQueueStatusMessage: async () => ({ posted: true }),
      syncPublicationReviewMessage: async () => ({ updated: true, moved: true }),
      upsertAdditionalPlatformPublicationTargets: async (options) => {
        fanOutCalls.push(options);
        return [
          { platform: 'tiktok_video', account_key: 'trivamon-tiktok', publication_id: 'publication-target-tt', workflow_state: 'scheduled', scheduled_for: options.scheduledFor },
          { platform: 'instagram_reels', account_key: 'trivamon-instagram', publication_id: 'publication-target-ig', workflow_state: 'scheduled', scheduled_for: options.scheduledFor },
          { platform: 'facebook_reels', account_key: 'trivamon-facebook', publication_id: 'publication-target-fb', workflow_state: 'scheduled', scheduled_for: options.scheduledFor },
        ];
      },
      queueStatusChannelProfile: { platform: 'youtube_shorts', account_key: 'trivamon-youtube' },
      executePublicationScriptPath: '/tmp/execute-youtube-publication.mjs',
    },
  );

  // The rebuilder MUST have been called (task was missing per-platform fields)
  assert.equal(rebuildCalls.length, 1, 'auto-publish task missing per-platform settings → rebuilder must be invoked');
  assert.equal(rebuildCalls[0].publication.id, 'publication-auto-fanout');
  assert.equal(rebuildCalls[0].channelSelector, 'trivamon-youtube');

  // And the fan-out MUST have received the rebuilt settings
  assert.equal(fanOutCalls.length, 1);
  const approval = fanOutCalls[0].approval;
  assert.equal(approval.tiktokDirectPost?.accountKey, 'trivamon-tiktok');
  assert.equal(approval.instagramReels?.length, 1);
  assert.equal(approval.instagramReels[0].accountKey, 'trivamon-instagram');
  assert.equal(approval.facebookReels?.length, 1);
  assert.equal(approval.facebookReels[0].accountKey, 'trivamon-facebook');
  assert.equal(approval.approvedBy, 'Night Shift Auto', 'approvedBy reflects the auto path identity');
});

test('publish approval: manual task (populated per-platform fields) does NOT trigger the rebuilder', async () => {
  // Flip-side regression guard: the rebuilder is a fallback, not a
  // mandatory step. Manual approvals already carry the fields.
  const initialPublication = {
    id: 'publication-manual-fanout',
    video_id: 'video-manual-fanout',
    platform: 'youtube_shorts',
    account_key: 'poke-quizz-youtube',
    status: 'pending',
    metadata: { workflow_state: 'preview_uploaded' },
  };
  const scheduledPublication = { ...initialPublication, status: 'scheduled', scheduled_for: '2026-10-21T06:00:00.000Z', metadata: { ...initialPublication.metadata, workflow_state: 'scheduled' } };
  let fetchCount = 0;
  const rebuildCalls = [];
  const publicationStore = {
    async fetchPublicationById() { fetchCount += 1; return fetchCount === 1 ? initialPublication : scheduledPublication; },
    async fetchVideoById(id) { return { id, render: { output_path: 'data/.../manual.mp4' } }; },
    async updatePublication(_id, patch) { return { ...initialPublication, status: patch.status || initialPublication.status, metadata: { ...initialPublication.metadata, ...(patch.metadata || {}) } }; },
  };
  await executeProductVideoAction(
    'poke_quizz_publish_preview',
    {
      task_id: 'TASK-ORION-PQ-PUBLISH-MANUAL',
      approved_by: 'Lachkid',
      approved_by_id: '374565340644114433',
      poke_quizz_publication_review: {
        publicationId: 'publication-manual-fanout',
        channelSelector: 'poke-quizz-youtube',
        tiktokDirectPost: { accountKey: 'poke-quizz-tiktok', creatorUsername: 'pokequizz7', privacyLevel: 'PUBLIC' },
        instagramReels: [{ accountKey: 'poke-quizzz-instagram', creatorUsername: 'pokequizzz', instagramUserId: '17841467563066221' }],
        facebookReels: [{ accountKey: 'poke-quizz-facebook', pageId: '1352400344631205', expectedPageName: 'Poke Quizz' }],
      },
    },
    { env: {} },
    {
      publicationStore,
      loadPublicationChannelProfiles: async () => ([{ platform: 'youtube_shorts', account_key: 'poke-quizz-youtube', metadata: { publisher: { targets: [] } } }]),
      findPublicationChannelProfile: (profiles) => profiles[0],
      buildPublicationReviewTaskAndPayload: async (opts) => { rebuildCalls.push(opts); return { reviewTask: { poke_quizz_publication_review: {} } }; },
      runProcess: async () => ({ stdout: JSON.stringify([{ publication_id: 'publication-manual-fanout', action: 'schedule_update', scheduled_for: '2026-10-21T06:00:00.000Z' }]) }),
      syncQueueStatusMessage: async () => ({ posted: true }),
      syncPublicationReviewMessage: async () => ({ updated: true, moved: true }),
      upsertAdditionalPlatformPublicationTargets: async () => [],
      queueStatusChannelProfile: { platform: 'youtube_shorts', account_key: 'poke-quizz-youtube' },
      executePublicationScriptPath: '/tmp/execute-youtube-publication.mjs',
    },
  );
  assert.equal(rebuildCalls.length, 0, 'manual task carries settings → rebuilder must NOT be invoked');
});

test('publish approval forwards an optional max-scheduled-days cap to the scheduler', async () => {
  const initialPublication = {
    id: 'publication-auto-publish-window',
    video_id: 'video-auto-publish-window',
    platform: 'youtube_shorts',
    account_key: 'poke-quizz-youtube',
    status: 'pending',
    preview_url: 'https://youtube.com/shorts/window-preview',
    metadata: {
      workflow_state: 'preview_uploaded',
    },
  };
  const scheduledPublication = {
    ...initialPublication,
    status: 'scheduled',
    scheduled_for: '2026-08-13T08:00:00.000Z',
    metadata: {
      ...initialPublication.metadata,
      workflow_state: 'scheduled',
    },
  };

  const runCalls = [];
  let fetchCount = 0;
  const publicationStore = {
    async fetchPublicationById() {
      fetchCount += 1;
      return fetchCount === 1 ? initialPublication : scheduledPublication;
    },
    async fetchVideoById(id) {
      return {
        id,
        render: {
          output_path: 'data/runtime/product-video-agent/poke-quizz/window-preview.mp4',
        },
      };
    },
    async updatePublication(_id, patch) {
      return {
        ...initialPublication,
        status: patch.status || initialPublication.status,
        metadata: {
          ...initialPublication.metadata,
          ...(patch.metadata || {}),
        },
      };
    },
  };

  await executeProductVideoAction(
    'poke_quizz_publish_preview',
    {
      task_id: 'TASK-ORION-PQ-PUBLISH-AUTO-WINDOW',
      approved_by: 'Night Shift Auto',
      approved_by_id: 'night-shift-auto',
      poke_quizz_publication_review: {
        publicationId: 'publication-auto-publish-window',
        channelSelector: 'poke-quizz-youtube',
        scheduleMaxDays: 3,
      },
    },
    { env: {} },
    {
      publicationStore,
      runProcess: async (options) => {
        runCalls.push(options);
        return {
          stdout: JSON.stringify([
            {
              publication_id: 'publication-auto-publish-window',
              action: 'schedule_update',
              scheduled_for: '2026-08-13T08:00:00.000Z',
            },
          ], null, 2),
        };
      },
      syncQueueStatusMessage: async () => ({ posted: true }),
      upsertAdditionalPlatformPublicationTargets: async () => [],
      queueStatusChannelProfile: {
        platform: 'youtube_shorts',
        account_key: 'poke-quizz-youtube',
      },
      executePublicationScriptPath: '/tmp/execute-youtube-publication.mjs',
    },
  );

  assert.equal(runCalls.length, 1);
  assert.equal(runCalls[0].args.includes('--max-scheduled-days'), true);
  assert.equal(
    runCalls[0].args[runCalls[0].args.indexOf('--max-scheduled-days') + 1],
    '3',
  );
});

test('publish approval remains durable when scheduling fails before a slot is assigned', async () => {
  const initialPublication = {
    id: 'publication-trivamon-review-2',
    video_id: 'video-trivamon-review-2',
    platform: 'youtube_shorts',
    account_key: 'trivamon-youtube',
    status: 'pending',
    preview_url: 'https://youtube.com/shorts/trivamon-preview',
    metadata: {
      workflow_state: 'preview_uploaded',
      review_thread_id: '',
      review_message_id: '',
    },
  };
  const videoRow = {
    id: 'video-trivamon-review-2',
    render: {
      output_path: 'data/runtime/product-video-agent/poke-quizz/trivamon-preview.mp4',
    },
  };
  const updateCalls = [];
  const queueSyncCalls = [];
  const fanOutCalls = [];
  let currentPublication = structuredClone(initialPublication);
  const publicationStore = {
    async fetchPublicationById(id) {
      assert.equal(id, 'publication-trivamon-review-2');
      return currentPublication;
    },
    async fetchVideoById(id) {
      assert.equal(id, 'video-trivamon-review-2');
      return videoRow;
    },
    async updatePublication(id, patch) {
      assert.equal(id, 'publication-trivamon-review-2');
      updateCalls.push({ id, patch });
      currentPublication = {
        ...currentPublication,
        ...patch,
        metadata: {
          ...(currentPublication.metadata || {}),
          ...(patch.metadata || {}),
        },
      };
      return currentPublication;
    },
  };

  const result = await executeProductVideoAction(
      'poke_quizz_publish_preview',
      {
        task_id: 'TASK-ORION-PQ-PUBLISH-TRIVAMON',
        approved_by: 'Lachkid',
        approved_by_id: '374565340644114433',
        poke_quizz_publication_review: {
          publicationId: 'publication-trivamon-review-2',
          channelSelector: 'trivamon-youtube',
          tiktokDirectPost: {
            accountKey: 'trivamon-tiktok',
            creatorUsername: 'trivamon',
            privacyLevel: 'PUBLIC_TO_EVERYONE',
          },
        },
      },
      { env: {} },
      {
        publicationStore,
        loadPublicationChannelProfiles: async () => ([
          {
            platform: 'youtube_shorts',
            account_key: 'trivamon-youtube',
            youtube: {
              oauth_client_secret_path: 'config/youtube/client-secret.json',
              oauth_refresh_token_env: 'YOUTUBE_TRIVAMON_REFRESH_TOKEN',
            },
            metadata: {
              publisher: {
                targets: [{
                  platform: 'tiktok_video',
                  account_key: 'trivamon-tiktok',
                  enabled: true,
                }],
              },
            },
          },
        ]),
        findPublicationChannelProfile: (profiles) => profiles[0],
        runProcess: async () => {
          throw new Error('schedule sync crashed');
        },
        syncQueueStatusMessage: async (options) => {
          queueSyncCalls.push(options);
          return { posted: true };
        },
        upsertAdditionalPlatformPublicationTargets: async (options) => {
          fanOutCalls.push(options);
          return [{
            platform: 'tiktok_video',
            account_key: 'trivamon-tiktok',
            publication_id: 'publication-target-trivamon-tiktok',
            workflow_state: 'queued',
            scheduled_for: '',
          }];
        },
        queueStatusChannelProfile: {
          platform: 'youtube_shorts',
          account_key: 'trivamon-youtube',
        },
        executePublicationScriptPath: '/tmp/execute-youtube-publication.mjs',
      },
  );

  assert.equal(updateCalls.length, 2);
  assert.equal(updateCalls[0].patch.metadata.workflow_state, 'preview_approved');
  assert.equal(updateCalls[1].patch.metadata.workflow_state, 'preview_approved');
  assert.equal(currentPublication.metadata.workflow_state, 'preview_approved');
  assert.equal(currentPublication.status, 'approved');
  assert.equal(currentPublication.metadata.publish_attempt_error, 'schedule sync crashed');
  assert.equal(
    currentPublication.metadata.social_publication_approval.version,
    'social-publication-approval.v1',
  );
  assert.equal(result.report.state, 'approved_pending_schedule');
  assert.equal(result.report.severity, 'warning');
  assert.equal(fanOutCalls.length, 1);
  assert.equal(fanOutCalls[0].scheduledFor, '');
  assert.equal(fanOutCalls[0].approval.tiktokDirectPost.accountKey, 'trivamon-tiktok');
  assert.equal(queueSyncCalls.length, 1);
  assert.equal(queueSyncCalls[0].channelSelector, 'trivamon-youtube');
});

test('delete action refreshes the Poke Quizz queue status message after removal', async () => {
  const initialPublication = {
    id: 'publication-delete-test',
    video_id: 'video-delete-test',
    platform: 'youtube_shorts',
    account_key: 'poke-quizz-youtube',
    status: 'approved',
    visibility: 'unlisted',
    preview_url: 'https://youtube.com/shorts/delete-me',
    external_id: 'delete-me',
    uploaded_at: '2026-08-03T10:00:00.000Z',
    metadata: {
      workflow_state: 'preview_uploaded',
      render_path: '',
      review_thread_id: '',
      review_message_id: '',
    },
  };
  const updateCalls = [];
  const queueSyncCalls = [];
  const publicationStore = {
    async fetchPublicationById(id) {
      assert.equal(id, 'publication-delete-test');
      return initialPublication;
    },
    async fetchVideoById(id) {
      assert.equal(id, 'video-delete-test');
      return null;
    },
    async updatePublication(id, patch) {
      updateCalls.push({ id, patch });
      return {
        ...initialPublication,
        ...patch,
        metadata: {
          ...initialPublication.metadata,
          ...(patch.metadata || {}),
        },
      };
    },
  };

  const result = await executeProductVideoAction(
    'poke_quizz_delete_preview',
    {
      task_id: 'TASK-ORION-PQ-DELETE-TEST',
      poke_quizz_delete: {
        publicationId: 'publication-delete-test',
        channelSelector: 'poke-quizz-youtube',
      },
    },
    {
      env: {
        YOUTUBE_POKE_QUIZZ_REFRESH_TOKEN: 'refresh-token',
      },
    },
    {
      publicationStore,
      loadPublicationChannelProfiles: async () => ([
        {
          platform: 'youtube_shorts',
          account_key: 'poke-quizz-youtube',
          youtube: {
            oauth_client_secret_path: 'config/youtube/client-secret.json',
            oauth_refresh_token_env: 'YOUTUBE_POKE_QUIZZ_REFRESH_TOKEN',
          },
        },
      ]),
      findPublicationChannelProfile: (profiles) => profiles[0],
      loadYoutubeClientCredentials: async () => ({
        clientId: 'client-id',
        clientSecret: 'client-secret',
      }),
      deleteYoutubeVideo: async () => ({
        externalId: 'delete-me',
        deletedAt: '2026-08-03T12:00:00.000Z',
      }),
      syncQueueStatusMessage: async (options) => {
        queueSyncCalls.push(options);
        return { posted: true };
      },
      queueStatusChannelProfile: {
        platform: 'youtube_shorts',
        account_key: 'poke-quizz-youtube',
      },
    },
  );

  assert.equal(updateCalls.length, 1);
  assert.equal(updateCalls[0].patch.status, 'deleted');
  assert.equal(updateCalls[0].patch.metadata.workflow_state, 'deleted');
  assert.equal(queueSyncCalls.length, 1);
  assert.equal(queueSyncCalls[0].channelSelector, 'poke-quizz-youtube');
  assert.equal(result.report.state, 'deleted');
  assert.equal(result.report.workflowState, 'deleted');
});

test('delete action normalizes an already-deleted preview without another YouTube call', async () => {
  const initialPublication = {
    id: 'publication-already-deleted',
    video_id: 'video-already-deleted',
    platform: 'youtube_shorts',
    account_key: 'poke-quizz-youtube',
    status: 'deleted',
    visibility: 'unlisted',
    preview_url: 'https://youtube.com/shorts/already-gone',
    external_id: null,
    uploaded_at: '2026-08-03T10:00:00.000Z',
    metadata: {
      workflow_state: 'delete_failed',
      delete_attempted_at: '2026-08-03T12:00:00.000Z',
      deleted_preview_delete_error: 'Preview has no YouTube video id to delete.',
      render_path: '',
      review_thread_id: '',
      review_message_id: '',
    },
  };
  const updateCalls = [];
  const publicationStore = {
    async fetchPublicationById() {
      return initialPublication;
    },
    async fetchVideoById() {
      return null;
    },
    async updatePublication(id, patch) {
      updateCalls.push({ id, patch });
      return {
        ...initialPublication,
        ...patch,
        metadata: { ...initialPublication.metadata, ...(patch.metadata || {}) },
      };
    },
  };
  let youtubeDeleteCalls = 0;

  const result = await executeProductVideoAction(
    'poke_quizz_delete_preview',
    {
      task_id: 'TASK-ORION-PQ-DELETE-ALREADY-DELETED',
      poke_quizz_delete: {
        publicationId: initialPublication.id,
        channelSelector: 'poke-quizz-youtube',
      },
    },
    { env: {} },
    {
      publicationStore,
      deleteYoutubeVideo: async () => {
        youtubeDeleteCalls += 1;
        throw new Error('YouTube should not be called.');
      },
      syncQueueStatusMessage: async () => ({ posted: true }),
      queueStatusChannelProfile: {
        platform: 'youtube_shorts',
        account_key: 'poke-quizz-youtube',
      },
    },
  );

  assert.equal(youtubeDeleteCalls, 0);
  assert.equal(updateCalls[0].patch.status, 'deleted');
  assert.equal(updateCalls[0].patch.metadata.workflow_state, 'deleted');
  assert.equal(updateCalls[0].patch.metadata.deleted_preview_delete_error, '');
  assert.equal(updateCalls[0].patch.metadata.deleted_preview_already_absent, true);
  assert.equal(result.report.state, 'deleted');
});

test('feedback regeneration falls back to the preferred localized catalog when the rehydrated task has no plan path', async () => {
  const runCalls = [];
  const callSequence = [];
  const normalizePath = (value) => String(value || '').replaceAll('\\', '/');

  const result = await executeProductVideoAction(
    'poke_quizz_feedback_regenerate',
    {
      task_id: 'TASK-ORION-PQ-REGENERATE-TEST',
      submitted_at: '2026-08-04T13:54:40.000Z',
      poke_quizz_feedback: {
        publicationId: 'publication-rock-ground',
        reviewThreadId: '1532709429902839810',
        channelSelector: 'poke-quizz-youtube',
        typePair: ['rock', 'ground'],
        feedback: 'Use a different background.',
        planPath: '',
        catalogJsonPath: '',
        templatePath: '',
        configPath: '',
      },
    },
    { env: {} },
    {
      ensurePreferredPokeQuizzCatalogJsonPath: async () => 'data/runtime/product-video-agent/pokedex/gen1-gen9-localized.json',
      runProcess: async (options) => {
        callSequence.push(`run:${normalizePath(options.args[0]).split('/').at(-1)}`);
        runCalls.push(options);
        return {
          stdout: JSON.stringify({
            publication_id: 'publication-rock-ground-v2',
            preview_url: 'https://youtube.com/shorts/revised-preview',
            task_id: 'TASK-ORION-PQ-PUBLISH-NEW',
            message_id: '1533600000000000000',
            render_path: 'data/runtime/product-video-agent/poke-quizz/revised.mp4',
          }, null, 2),
        };
      },
      updatePriorPublicationForRevision: async () => {
        callSequence.push('update-prior');
      },
    },
  );

  assert.equal(runCalls.length, 2);
  assert.equal(
    normalizePath(runCalls[0].args[0]).endsWith('services/product-video-agent/scripts/plan-pokemon-type-challenge.mjs'),
    true,
  );
  assert.deepEqual(runCalls[0].args.slice(-2), [
    '--type-pair',
    'rock,ground',
  ]);
  assert.equal(
    normalizePath(runCalls[1].args[0]).endsWith('services/product-video-agent/scripts/generate-poke-quizz-review.mjs'),
    true,
  );
  assert.equal(runCalls[1].args.includes('--catalog-json'), true);
  assert.equal(
    normalizePath(runCalls[1].args[runCalls[1].args.indexOf('--catalog-json') + 1]).endsWith('data/runtime/product-video-agent/pokedex/gen1-gen9-localized.json'),
    true,
  );
  assert.deepEqual(callSequence, [
    'run:plan-pokemon-type-challenge.mjs',
    'run:generate-poke-quizz-review.mjs',
    'update-prior',
  ]);
  assert.equal(result.report.state, 'preview_regenerated');
  assert.equal(result.report.previewUrl, 'https://youtube.com/shorts/revised-preview');
});

test('feedback regeneration rebuilds from the localized catalog even when the original review task still has a plan path', async () => {
  const runCalls = [];
  const normalizePath = (value) => String(value || '').replaceAll('\\', '/');

  const result = await executeProductVideoAction(
    'poke_quizz_feedback_regenerate',
    {
      task_id: 'TASK-ORION-PQ-REGENERATE-PLAN-REBUILD',
      submitted_at: '2026-08-04T14:12:00.000Z',
      poke_quizz_feedback: {
        publicationId: 'publication-rock-fairy',
        reviewThreadId: '1532709429902839810',
        channelSelector: 'poke-quizz-youtube',
        typePair: ['rock', 'fairy'],
        feedback: 'Use the latest spacing changes.',
        planPath: 'data/runtime/product-video-agent/poke-quizz/old-review.plan.json',
        catalogJsonPath: '',
        templatePath: 'services/product-video-agent/config/templates/pokemon/find-the-shiny.v1.json',
        configPath: 'services/product-video-agent/config.example.json',
      },
    },
    { env: {} },
    {
      ensurePreferredPokeQuizzCatalogJsonPath: async () => 'data/runtime/product-video-agent/pokedex/gen1-gen9-localized.json',
      runProcess: async (options) => {
        runCalls.push(options);
        return {
          stdout: JSON.stringify({
            publication_id: 'publication-rock-fairy-v2',
            preview_url: 'https://youtube.com/shorts/rebuilt-preview',
            task_id: 'TASK-ORION-PQ-PUBLISH-NEWER',
            message_id: '1533600000000001234',
            render_path: 'data/runtime/product-video-agent/poke-quizz/rebuilt.mp4',
          }, null, 2),
        };
      },
      updatePriorPublicationForRevision: async () => {},
    },
  );

  assert.equal(runCalls.length, 2);
  assert.equal(
    normalizePath(runCalls[0].args[0]).endsWith('services/product-video-agent/scripts/plan-pokemon-type-challenge.mjs'),
    true,
  );
  assert.equal(
    normalizePath(runCalls[0].args[runCalls[0].args.indexOf('--template') + 1]).endsWith('services/product-video-agent/config/templates/pokemon/find-the-shiny.v1.json'),
    true,
  );
  assert.equal(
    normalizePath(runCalls[1].args[runCalls[1].args.indexOf('--plan') + 1]).includes('/data/runtime/product-video-agent/poke-quizz/reviews/'),
    true,
  );
  assert.equal(
    normalizePath(runCalls[1].args[runCalls[1].args.indexOf('--plan') + 1]).endsWith('/old-review.plan.json'),
    false,
  );
  assert.equal(result.report.state, 'preview_regenerated');
  assert.equal(result.report.previewUrl, 'https://youtube.com/shorts/rebuilt-preview');
});
