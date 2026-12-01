import test from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { R2PublicationStaging } from '../src/r2-publication-staging.mjs';

function usageGuard() {
  const operations = [];
  return {
    operations,
    async assertUploadAllowed() {
      return { allowed: true, warning: false, highestRatio: 0.01 };
    },
    async recordOperation(event) {
      operations.push(event);
    },
  };
}

test('R2 staging uploads an opaque immutable MP4 and verifies private readback', async () => {
  const commands = [];
  const guard = usageGuard();
  const s3Client = {
    async send(command) {
      commands.push(command);
      if (command.constructor.name === 'HeadObjectCommand') {
        return {
          ContentLength: 4,
          ContentType: 'video/mp4',
          Metadata: { sha256: 'abc123' },
        };
      }
      return {};
    },
  };
  const intents = [];
  const staging = new R2PublicationStaging({
    accountId: 'account-id',
    accessKeyId: 'access-key',
    secretAccessKey: 'secret-key',
    bucketName: 'orion-publication-media',
    endpoint: 'https://account-id.r2.cloudflarestorage.com',
    baseUrl: 'https://media.vbservices.org',
    s3Client,
    usageGuard: guard,
    statImpl: async () => ({ size: 4 }),
    createReadStreamImpl: () => new Uint8Array([1, 2, 3, 4]),
    hashFileImpl: async () => 'abc123',
    randomBytesImpl: () => Buffer.alloc(32, 1),
  });

  const result = await staging.stageFile({
    publicationId: 'publication-sensitive-id',
    filePath: '/tmp/video.mp4',
    onIntent: async (intent) => intents.push(intent),
  });

  assert.match(
    result.objectPath,
    /^orion-r2-publication-media-v1\/[0-9a-f]{64}\.mp4$/u,
  );
  assert.equal(result.objectPath.includes('publication-sensitive-id'), false);
  assert.equal(result.publicUrl, `https://media.vbservices.org/${result.objectPath}`);
  assert.equal(intents[0].objectPath, result.objectPath);
  assert.deepEqual(commands.map((command) => command.constructor.name), [
    'PutObjectCommand',
    'HeadObjectCommand',
  ]);
  assert.equal(commands[0].input.CacheControl, 'public, max-age=3600, immutable');
  assert.equal(commands[0].input.ContentType, 'video/mp4');
  assert.equal(commands[0].input.IfNoneMatch, '*');
  assert.equal(guard.operations[0].operation, 'put_object');
});
test('R2 public verification refuses another host before fetch', async () => {
  let fetchCalls = 0;
  const staging = new R2PublicationStaging({
    accountId: 'account-id',
    accessKeyId: 'access-key',
    secretAccessKey: 'secret-key',
    baseUrl: 'https://media.vbservices.org',
    usageGuard: usageGuard(),
    fetchImpl: async () => {
      fetchCalls += 1;
      return new Response(null, { status: 200 });
    },
  });

  await assert.rejects(
    () => staging.verifyPublicObject(
      'https://attacker.example/orion-r2-publication-media-v1/object.mp4',
    ),
    /unexpected URL/u,
  );
  assert.equal(fetchCalls, 0);
});

test('R2 staging reconciles a persisted intent without overwriting an existing object', async () => {
  const commands = [];
  const staging = new R2PublicationStaging({
    accountId: 'account-id',
    accessKeyId: 'access-key',
    secretAccessKey: 'secret-key',
    usageGuard: usageGuard(),
    statImpl: async () => ({ size: 4 }),
    hashFileImpl: async () => 'abc123',
    s3Client: {
      async send(command) {
        commands.push(command.constructor.name);
        return {
          ContentLength: 4,
          ContentType: 'video/mp4',
          Metadata: { sha256: 'abc123' },
        };
      },
    },
  });

  const result = await staging.stageFile({
    publicationId: 'publication-1',
    filePath: '/tmp/video.mp4',
    objectPath: `orion-r2-publication-media-v1/${'a'.repeat(64)}.mp4`,
  });

  assert.equal(result.reused, true);
  assert.deepEqual(commands, ['HeadObjectCommand']);
});

test('R2 deletion is confined to the publication prefix', async () => {
  const staging = new R2PublicationStaging({
    accountId: 'account-id',
    accessKeyId: 'access-key',
    secretAccessKey: 'secret-key',
    usageGuard: usageGuard(),
    s3Client: { send: async () => ({}) },
  });

  await assert.rejects(
    () => staging.removeObject('unrelated/object.mp4'),
    /outside the publication prefix/u,
  );
});

test('R2 removal verification uses the private endpoint and accepts only not-found', async () => {
  const staging = new R2PublicationStaging({
    accountId: 'account-id',
    accessKeyId: 'access-key',
    secretAccessKey: 'secret-key',
    usageGuard: usageGuard(),
    s3Client: {
      async send() {
        const error = new Error('not found');
        error.name = 'NotFound';
        error.$metadata = { httpStatusCode: 404 };
        throw error;
      },
    },
  });

  const result = await staging.verifyObjectRemoved(
    `orion-r2-publication-media-v1/${'b'.repeat(64)}.mp4`,
  );
  assert.equal(result.removed, true);
});
