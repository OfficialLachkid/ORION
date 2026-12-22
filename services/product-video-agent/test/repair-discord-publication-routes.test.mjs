import test from 'node:test';
import assert from 'node:assert/strict';
import {
  loadDiscordRouteRepairCandidates,
  repairDiscordPublicationRoutes,
  selectDiscordRouteRepairCandidates,
} from '../scripts/publication/repair-discord-publication-routes.mjs';

const queueThreadId = 'publish-queue-thread';

function buildPublication({ id, state, threadId = 'review-thread', messageId = 'review-message' }) {
  return {
    id,
    video_id: `video-${id}`,
    platform: 'youtube_shorts',
    account_key: 'poke-quizz-youtube',
    status: state,
    scheduled_for: state === 'scheduled' ? '2026-12-22T08:00:00.000Z' : null,
    published_at: state === 'published' ? '2026-12-21T08:00:00.000Z' : null,
    metadata: {
      workflow_state: state,
      review_thread_id: threadId,
      review_message_id: messageId,
      ...(threadId === queueThreadId ? {
        publish_queue_thread_id: queueThreadId,
        publish_queue_message_id: messageId,
      } : {}),
    },
  };
}

test('route repair selects missing scheduled and recent published bindings but skips converged cards', () => {
  const selected = selectDiscordRouteRepairCandidates([
    buildPublication({ id: 'scheduled-missing', state: 'scheduled' }),
    buildPublication({ id: 'published-missing', state: 'published' }),
    buildPublication({
      id: 'scheduled-converged',
      state: 'scheduled',
      threadId: queueThreadId,
      messageId: 'queue-message',
    }),
  ], { queueThreadId, limit: 25 });

  assert.deepEqual(selected.map((row) => row.id), [
    'scheduled-missing',
    'published-missing',
  ]);
});

test('route repair defaults to a write-free dry run', async () => {
  let writeCalls = 0;
  const result = await repairDiscordPublicationRoutes({}, {
    runtimeConfig: {
      env: {},
      channelIds: { publishQueueAllChannels: queueThreadId },
    },
    profiles: [{
      id: 'video-channel-poke-quizz-youtube',
      account_key: 'poke-quizz-youtube',
      platform: 'youtube_shorts',
      status: 'active',
    }],
    publications: [buildPublication({ id: 'scheduled-missing', state: 'scheduled' })],
    store: {
      async updatePublication() {
        writeCalls += 1;
      },
    },
    syncPublicationReviewMessageImpl: async () => {
      writeCalls += 1;
    },
  });

  assert.equal(result.apply, false);
  assert.equal(result.candidate_count, 1);
  assert.equal(result.results[0].action, 'route_repair_due');
  assert.equal(writeCalls, 0);
});

test('route repair applies the published lookback on the server-side candidate query', async () => {
  const calls = [];
  await loadDiscordRouteRepairCandidates({
    store: {
      async fetchPublicationsByChannel(options) {
        calls.push(options);
        return [];
      },
    },
    profiles: [{
      platform: 'youtube_shorts',
      account_key: 'poke-quizz-youtube',
    }],
    asOf: '2026-12-21T12:00:00.000Z',
    lookbackHours: 48,
    limit: 25,
  });

  const publishedCall = calls.find((call) => call.status === 'eq.published');
  assert.ok(publishedCall);
  assert.equal(publishedCall.publishedAfter, '2026-12-19T12:00:00.000Z');
  assert.equal(publishedCall.queryClass, 'discord_route_repair_recent_published_candidates');
});

test('route repair force-routes only the bounded published repair rows on apply', async () => {
  const scheduled = buildPublication({ id: 'scheduled-missing', state: 'scheduled' });
  const published = buildPublication({ id: 'published-missing', state: 'published' });
  const forceFlags = [];
  const result = await repairDiscordPublicationRoutes({ apply: true }, {
    runtimeConfig: {
      env: {},
      channelIds: { publishQueueAllChannels: queueThreadId },
    },
    profiles: [{
      id: 'video-channel-poke-quizz-youtube',
      account_key: 'poke-quizz-youtube',
      platform: 'youtube_shorts',
      status: 'active',
    }],
    publications: [scheduled, published],
    store: {
      async fetchPublicationsByIds() {
        return [scheduled, published];
      },
      async fetchVideosByIds() {
        return [
          { id: scheduled.video_id },
          { id: published.video_id },
        ];
      },
    },
    syncPublicationReviewMessageImpl: async (options) => {
      forceFlags.push(options.forcePublishQueueRouteForRepair);
      return {
        publication: options.publication,
        moved: true,
        routeAction: 'to_publish_queue',
        threadId: queueThreadId,
        messageId: `queue-${options.publication.id}`,
      };
    },
  });

  assert.equal(result.apply, true);
  assert.deepEqual(forceFlags, [false, true]);
  assert.deepEqual(result.results.map((row) => row.action), ['repaired', 'repaired']);
});
