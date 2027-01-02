import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve as resolvePath } from 'node:path';
import {
  BufferApiClient,
  BufferPublicationApiError,
  BufferPublicationUncertainError,
  fetchBufferPublicationStatus,
  prepareBufferPublication,
  publishBufferVideo,
} from '../src/buffer-publication-executor.mjs';

const publication = {
  id: 'publication-target-buffer',
  video_id: 'video-1',
  platform: 'tiktok_video',
  account_key: 'poke-quizz-tiktok',
  title: 'Guess the Pokemon!',
  metadata: {
    render_path: 'renders/video.mp4',
    tiktok_direct_post_approval: {
      approved: true,
      account_key: 'poke-quizz-tiktok',
      delivery_provider: 'buffer',
      buffer_organization_id: 'organization-1',
      buffer_channel_id: 'channel-1',
      creator_username: 'pokequizz7',
      video_size_bytes: 6_638_795,
      video_sha256: 'a'.repeat(64),
      caption: 'Guess the Pokemon!\n\n#pokemon',
      is_aigc: false,
      video_cover_timestamp_ms: 1000,
    },
  },
};

const target = {
  platform: 'tiktok_video',
  accountKey: 'poke-quizz-tiktok',
  deliveryProvider: 'buffer',
  buffer: {
    organization_id: 'organization-1',
    channel_id: 'channel-1',
    expected_service: 'tiktok',
    expected_username: 'pokequizz7',
  },
};

test('BufferApiClient creates an automatic share-now video post without an AI label', async () => {
  let requestBody;
  const client = new BufferApiClient({
    apiKey: 'buffer-key',
    fetchImpl: async (_url, options) => {
      requestBody = JSON.parse(options.body);
      return new Response(JSON.stringify({
        data: {
          createPost: {
            __typename: 'PostActionSuccess',
            post: {
              id: 'buffer-post-1',
              status: 'sending',
              externalLink: null,
              sentAt: null,
              createdAt: '2026-10-08T12:00:00.000Z',
              assets: [{ source: 'https://project.supabase.co/video.mp4' }],
            },
          },
        },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  });

  const result = await client.createVideoPost({
    channelId: 'channel-1',
    text: 'Guess the Pokemon!\n\n#pokemon',
    videoUrl: 'https://project.supabase.co/video.mp4',
    thumbnailOffset: 1000,
    isAiGenerated: false,
  });

  assert.equal(result.id, 'buffer-post-1');
  assert.deepEqual(requestBody.variables.input, {
    text: 'Guess the Pokemon!\n\n#pokemon',
    channelId: 'channel-1',
    schedulingType: 'automatic',
    mode: 'shareNow',
    source: 'orion',
    aiAssisted: false,
    metadata: { tiktok: { isAiGenerated: false } },
    assets: [{
      video: {
        url: 'https://project.supabase.co/video.mp4',
        metadata: { thumbnailOffset: 1000 },
      },
    }],
  });
});

test('publishBufferVideo validates the exact approved file before staging and creating a post', async () => {
  const calls = [];
  const result = await publishBufferVideo({
    publication,
    videoRow: { id: 'video-1' },
    target,
    projectRoot: '/workspace',
    asOf: '2026-10-08T12:00:00.000Z',
    statImpl: async (filePath) => {
      assert.equal(filePath, resolvePath('/workspace', 'renders/video.mp4'));
      return { size: 6_638_795 };
    },
    hashFileImpl: async () => 'a'.repeat(64),
    stagingClient: {
      async stageFile(input) {
        calls.push(['stage', input]);
        return {
          objectPath: 'buffer/publication-target-buffer/random.mp4',
          publicUrl: 'https://project.supabase.co/video.mp4',
          sizeBytes: 6_638_795,
        };
      },
      async verifyPublicObject(url) {
        calls.push(['verify-public', url]);
        return { reachable: true };
      },
    },
    bufferClient: {
      async createVideoPost(input) {
        calls.push(['create', input]);
        return { id: 'buffer-post-1', status: 'sending', createdAt: '2026-10-08T12:00:00.000Z' };
      },
    },
    onStaged: async (staged) => calls.push(['persist-stage', staged]),
    onInitialized: async (initialized) => calls.push(['persist-id', initialized]),
  });

  assert.deepEqual(
    calls.map(([name]) => name),
    ['stage', 'persist-stage', 'verify-public', 'create', 'persist-id'],
  );
  assert.equal(result.externalId, 'buffer-post-1');
  assert.equal(result.workflowState, 'publishing');
  assert.equal(result.stagingObjectPath, 'buffer/publication-target-buffer/random.mp4');
});

test('prepareBufferPublication accepts the known relocated preview only after hash verification', async () => {
  const checked = [];
  const prepared = await prepareBufferPublication({
    publication,
    videoRow: { id: 'video-1' },
    target,
    projectRoot: '/workspace',
    statImpl: async (filePath) => {
      checked.push(filePath);
      if (!filePath.includes('Older Generated Videos')) {
        const error = new Error('missing');
        error.code = 'ENOENT';
        throw error;
      }
      return { size: 6_638_795 };
    },
    hashFileImpl: async (filePath) => {
      assert.match(filePath, /Older Generated Videos[/\\]video\.mp4$/u);
      return 'a'.repeat(64);
    },
  });

  assert.equal(checked.length, 2);
  assert.match(prepared.renderPath, /Older Generated Videos[/\\]video\.mp4$/u);
  assert.equal(prepared.videoSha256, 'a'.repeat(64));
});

test('publishBufferVideo fails closed when the file no longer matches shared approval', async () => {
  let staged = false;
  await assert.rejects(
    () => publishBufferVideo({
      publication,
      videoRow: { id: 'video-1' },
      target,
      projectRoot: '/workspace',
      statImpl: async () => ({ size: 6_638_796 }),
      hashFileImpl: async () => 'a'.repeat(64),
      stagingClient: {
        async stageFile() { staged = true; },
      },
      bufferClient: {},
    }),
    /size no longer matches/u,
  );
  assert.equal(staged, false);
});

test('publishBufferVideo reports an uncertain write when create times out and recovery finds no post', async () => {
  await assert.rejects(
    () => publishBufferVideo({
      publication,
      videoRow: { id: 'video-1' },
      target,
      projectRoot: '/workspace',
      asOf: '2026-10-08T12:00:00.000Z',
      statImpl: async () => ({ size: 6_638_795 }),
      hashFileImpl: async () => 'a'.repeat(64),
      stagingClient: {
        async stageFile() {
          return {
            objectPath: 'buffer/publication-target-buffer/random.mp4',
            publicUrl: 'https://project.supabase.co/video.mp4',
            sizeBytes: 6_638_795,
          };
        },
      },
      bufferClient: {
        async createVideoPost() { throw new TypeError('fetch failed'); },
        async recoverVideoPost() { return null; },
      },
    }),
    BufferPublicationUncertainError,
  );
});

test('publishBufferVideo recovers a server-side post when Buffer returns HTTP 200 + "operation was aborted due to timeout"', async () => {
  // Real error payload observed repeatedly on live TikTok publications
  // (2026-12-22 → 2027-01-02): Buffer returned HTTP 200 with a GraphQL
  // errors[] carrying "The operation was aborted due to timeout". The
  // post often DID get created server-side — previous classifier treated
  // this as a DEFINITE failure and skipped recoverVideoPost, marking the
  // publication `failed` while the post was live on TikTok.
  const bufferTimeoutPayload = JSON.stringify([
    {
      message: 'The operation was aborted due to timeout',
      path: ['createPost'],
    },
  ]);
  let recoverCalled = false;
  const result = await publishBufferVideo({
    publication,
    videoRow: { id: 'video-1' },
    target,
    projectRoot: '/workspace',
    asOf: '2027-01-02T12:00:00.000Z',
    statImpl: async () => ({ size: 6_638_795 }),
    hashFileImpl: async () => 'a'.repeat(64),
    stagingClient: {
      async stageFile() {
        return {
          objectPath: 'buffer/publication-target-buffer/random.mp4',
          publicUrl: 'https://project.supabase.co/video.mp4',
          sizeBytes: 6_638_795,
        };
      },
      async removeObject() {},
    },
    bufferClient: {
      async createVideoPost() {
        throw new BufferPublicationApiError(
          `Buffer API request failed (200): ${bufferTimeoutPayload}`,
          { status: 200, payload: { errors: [{ message: 'The operation was aborted due to timeout', path: ['createPost'] }] } },
        );
      },
      async recoverVideoPost() {
        recoverCalled = true;
        return {
          id: 'buffer-post-recovered-1',
          status: 'sent',
          externalLink: 'https://www.tiktok.com/@pokequizz7/video/recovered',
          sentAt: '2027-01-02T12:00:30.000Z',
          createdAt: '2027-01-02T12:00:00.000Z',
        };
      },
    },
  });

  assert.equal(recoverCalled, true, 'classifier must let timeout fall through to recoverVideoPost');
  assert.equal(result.status, 'published');
  assert.equal(result.externalId, 'buffer-post-recovered-1');
  assert.equal(result.recovered, true);
});

test('publishBufferVideo still rejects a genuine Buffer API failure as definite', async () => {
  // Guardrail: the transport-timeout carve-out must NOT relax classification
  // for other Buffer errors (auth, validation, mutation errors). Those stay
  // DEFINITE and re-throw immediately without touching recoverVideoPost.
  let recoverCalled = false;
  await assert.rejects(
    () => publishBufferVideo({
      publication,
      videoRow: { id: 'video-1' },
      target,
      projectRoot: '/workspace',
      asOf: '2027-01-02T12:00:00.000Z',
      statImpl: async () => ({ size: 6_638_795 }),
      hashFileImpl: async () => 'a'.repeat(64),
      stagingClient: {
        async stageFile() {
          return {
            objectPath: 'buffer/publication-target-buffer/random.mp4',
            publicUrl: 'https://project.supabase.co/video.mp4',
            sizeBytes: 6_638_795,
          };
        },
      },
      bufferClient: {
        async createVideoPost() {
          throw new BufferPublicationApiError(
            'Buffer API request failed (401): {"errors":[{"message":"Unauthorized"}]}',
            { status: 401, payload: { errors: [{ message: 'Unauthorized' }] } },
          );
        },
        async recoverVideoPost() { recoverCalled = true; return null; },
      },
    }),
    BufferPublicationApiError,
  );
  assert.equal(recoverCalled, false, 'non-timeout API errors must NOT reach recoverVideoPost');
});

test('fetchBufferPublicationStatus removes staging only after Buffer reports sent', async () => {
  const removed = [];
  const result = await fetchBufferPublicationStatus({
    postId: 'buffer-post-1',
    publication: {
      ...publication,
      external_id: 'buffer-post-1',
      metadata: {
        ...publication.metadata,
        buffer_staging_object_path: 'buffer/publication-target-buffer/random.mp4',
      },
    },
    target,
    bufferClient: {
      async fetchPost() {
        return {
          id: 'buffer-post-1',
          status: 'sent',
          externalLink: 'https://www.tiktok.com/@pokequizz7/video/123',
          sentAt: '2026-10-08T12:01:00.000Z',
          error: null,
        };
      },
    },
    stagingClient: {
      async removeObject(path) { removed.push(path); },
    },
  });

  assert.equal(result.status, 'published');
  assert.equal(result.publicUrl, 'https://www.tiktok.com/@pokequizz7/video/123');
  assert.deepEqual(removed, ['buffer/publication-target-buffer/random.mp4']);
  assert.equal(result.stagingRemoved, true);
});
