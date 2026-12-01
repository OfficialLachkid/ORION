import { createHash, randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import {
  DeleteObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { R2PublicationUsageGuard } from './r2-publication-usage.mjs';

export const DEFAULT_R2_PUBLICATION_BUCKET = 'orion-publication-media';
export const DEFAULT_R2_PUBLICATION_BASE_URL = 'https://media.vbservices.org';
export const DEFAULT_R2_PUBLICATION_PREFIX = 'orion-r2-publication-media-v1';
export const DEFAULT_R2_PUBLICATION_MAX_BYTES = 50_000_000;
export const R2_PUBLICATION_CACHE_CONTROL = 'public, max-age=3600, immutable';

export class R2PublicationUncertainError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'R2PublicationUncertainError';
    this.code = 'r2_write_uncertain';
    this.objectPath = details.objectPath || '';
  }
}
function normalizeText(value) {
  return String(value || '').trim();
}

function normalizeObjectPath(value) {
  const path = normalizeText(value).replace(/^\/+|\/+$/gu, '');
  const segments = path.split('/').filter(Boolean);
  if (!segments.length || segments.some((segment) => segment === '.' || segment === '..')) {
    throw new Error('R2 publication staging requires a safe, non-empty object path.');
  }
  return segments.join('/');
}

function normalizePrefix(value) {
  return normalizeObjectPath(value || DEFAULT_R2_PUBLICATION_PREFIX);
}

async function hashFileSha256(filePath) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(filePath)) hash.update(chunk);
  return hash.digest('hex');
}

function httpsOrigin(value, label) {
  const parsed = new URL(normalizeText(value));
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error(`${label} must be a plain HTTPS URL.`);
  }
  return parsed;
}

export function isR2PublicationObjectPath(
  value,
  prefix = DEFAULT_R2_PUBLICATION_PREFIX,
) {
  const path = normalizeText(value).replace(/^\/+|\/+$/gu, '');
  return path.startsWith(`${normalizePrefix(prefix)}/`);
}

export class R2PublicationStaging {
  constructor(options = {}) {
    this.accountId = normalizeText(options.accountId);
    this.accessKeyId = normalizeText(options.accessKeyId);
    this.secretAccessKey = normalizeText(options.secretAccessKey);
    this.bucketName = normalizeText(options.bucketName) || DEFAULT_R2_PUBLICATION_BUCKET;
    this.endpoint = normalizeText(options.endpoint)
      || (this.accountId ? `https://${this.accountId}.r2.cloudflarestorage.com` : '');
    this.baseUrl = normalizeText(options.baseUrl) || DEFAULT_R2_PUBLICATION_BASE_URL;
    this.objectPrefix = normalizePrefix(options.objectPrefix || DEFAULT_R2_PUBLICATION_PREFIX);
    this.maxFileBytes = Number(options.maxFileBytes || DEFAULT_R2_PUBLICATION_MAX_BYTES);
    this.fetchImpl = options.fetchImpl || globalThis.fetch;
    this.statImpl = options.statImpl || stat;
    this.createReadStreamImpl = options.createReadStreamImpl || createReadStream;
    this.randomBytesImpl = options.randomBytesImpl || randomBytes;
    this.hashFileImpl = options.hashFileImpl || hashFileSha256;
    this.usageGuard = options.usageGuard || new R2PublicationUsageGuard(options);
    this.s3Client = options.s3Client || null;
  }

  assertConfigured() {
    if (!this.accountId || !this.accessKeyId || !this.secretAccessKey) {
      throw new Error(
        'R2 publication staging requires R2_PUBLICATION_ACCOUNT_ID, R2_PUBLICATION_ACCESS_KEY_ID, and R2_PUBLICATION_SECRET_ACCESS_KEY.',
      );
    }
    const endpoint = httpsOrigin(this.endpoint, 'R2 publication endpoint');
    const expectedHost = `${this.accountId}.r2.cloudflarestorage.com`;
    if (endpoint.hostname !== expectedHost || endpoint.pathname !== '/') {
      throw new Error(`R2 publication endpoint must be https://${expectedHost}.`);
    }
    const baseUrl = httpsOrigin(this.baseUrl, 'R2 publication base URL');
    if (baseUrl.pathname !== '/') {
      throw new Error('R2 publication base URL must not contain a path.');
    }
    if (typeof this.fetchImpl !== 'function') throw new Error('R2 publication staging requires fetch support.');
    if (!Number.isFinite(this.maxFileBytes) || this.maxFileBytes <= 0) {
      throw new Error('R2 publication staging requires a positive maximum file size.');
    }
  }

  client() {
    this.assertConfigured();
    if (!this.s3Client) {
      this.s3Client = new S3Client({
        region: 'auto',
        endpoint: this.endpoint,
        forcePathStyle: true,
        maxAttempts: 2,
        credentials: {
          accessKeyId: this.accessKeyId,
          secretAccessKey: this.secretAccessKey,
        },
      });
    }
    return this.s3Client;
  }

  buildObjectPath() {
    const opaqueId = this.randomBytesImpl(32).toString('hex');
    return `${this.objectPrefix}/${opaqueId}.mp4`;
  }

  getPublicUrl(objectPath) {
    const path = normalizeObjectPath(objectPath)
      .split('/')
      .map((segment) => encodeURIComponent(segment))
      .join('/');
    return new URL(`/${path}`, this.baseUrl).toString();
  }

  async stageFile({ publicationId, filePath, objectPath = '', onIntent = null }) {
    this.assertConfigured();
    const normalizedFilePath = normalizeText(filePath);
    if (!normalizedFilePath) throw new Error('R2 publication staging requires an MP4 file path.');
    const fileStats = await this.statImpl(normalizedFilePath);
    const sizeBytes = Number(fileStats?.size || 0);
    if (!Number.isFinite(sizeBytes) || sizeBytes <= 0) {
      throw new Error(`Cannot stage an empty publication file: ${normalizedFilePath}`);
    }
    if (sizeBytes > this.maxFileBytes) {
      throw new Error(
        `Publication file ${sizeBytes} bytes exceeds the R2 staging limit of ${this.maxFileBytes} bytes.`,
      );
    }
    const usage = await this.usageGuard.assertUploadAllowed({ sizeBytes });
    const reusingIntent = Boolean(normalizeText(objectPath));
    const finalObjectPath = normalizeObjectPath(objectPath || this.buildObjectPath(publicationId));
    if (!isR2PublicationObjectPath(finalObjectPath, this.objectPrefix)) {
      throw new Error(`R2 publication object must remain under ${this.objectPrefix}/.`);
    }
    const publicUrl = this.getPublicUrl(finalObjectPath);
    if (typeof onIntent === 'function') {
      await onIntent({
        provider: 'cloudflare_r2',
        bucketName: this.bucketName,
        objectPath: finalObjectPath,
        publicUrl,
        sizeBytes,
      });
    }

    const sha256 = await this.hashFileImpl(normalizedFilePath);
    let head = null;
    let reusedExisting = false;
    if (reusingIntent) {
      try {
        head = await this.client().send(new HeadObjectCommand({
          Bucket: this.bucketName,
          Key: finalObjectPath,
        }));
        await this.usageGuard.recordOperation({
          operation: 'head_object',
          classType: 'class_b',
          objectPath: finalObjectPath,
        });
        reusedExisting = true;
      } catch (error) {
        const status = Number(error?.$metadata?.httpStatusCode || error?.status || 0);
        if (status !== 404 && error?.name !== 'NotFound' && error?.name !== 'NoSuchKey') {
          throw new R2PublicationUncertainError(
            `R2 intent ${finalObjectPath} could not be reconciled safely.`,
            { objectPath: finalObjectPath },
          );
        }
        await this.usageGuard.recordOperation({
          operation: 'head_object',
          classType: 'class_b',
          objectPath: finalObjectPath,
          status: 'not_found',
        });
      }
    }
    if (!head) {
      try {
        await this.client().send(new PutObjectCommand({
          Bucket: this.bucketName,
          Key: finalObjectPath,
          Body: this.createReadStreamImpl(normalizedFilePath),
          ContentLength: sizeBytes,
          ContentType: 'video/mp4',
          CacheControl: R2_PUBLICATION_CACHE_CONTROL,
          IfNoneMatch: '*',
          Metadata: {
            sha256,
            publication: createHash('sha256').update(normalizeText(publicationId)).digest('hex').slice(0, 24),
          },
        }));
      } catch {
        throw new R2PublicationUncertainError(
          `R2 upload outcome for ${finalObjectPath} is uncertain; the same intent must be reconciled before any fallback.`,
          { objectPath: finalObjectPath },
        );
      }
      await this.usageGuard.recordOperation({
        operation: 'put_object',
        classType: 'class_a',
        objectPath: finalObjectPath,
        bytes: sizeBytes,
      });

      try {
        head = await this.client().send(new HeadObjectCommand({
          Bucket: this.bucketName,
          Key: finalObjectPath,
        }));
      } catch {
        throw new R2PublicationUncertainError(
          `R2 upload ${finalObjectPath} could not be read back; the same intent must be reconciled before any fallback.`,
          { objectPath: finalObjectPath },
        );
      }
      await this.usageGuard.recordOperation({
        operation: 'head_object',
        classType: 'class_b',
        objectPath: finalObjectPath,
      });
    }
    if (Number(head.ContentLength || 0) !== sizeBytes) {
      throw new Error(`R2 readback size mismatch for ${finalObjectPath}.`);
    }
    if (normalizeText(head.ContentType).toLowerCase() !== 'video/mp4') {
      throw new Error(`R2 readback content type mismatch for ${finalObjectPath}.`);
    }
    if (normalizeText(head.Metadata?.sha256).toLowerCase() !== sha256.toLowerCase()) {
      throw new Error(`R2 readback SHA-256 metadata mismatch for ${finalObjectPath}.`);
    }

    return {
      provider: 'cloudflare_r2',
      bucketName: this.bucketName,
      objectPath: finalObjectPath,
      publicUrl,
      sizeBytes,
      sha256,
      reused: reusedExisting,
      usageWarning: usage.warning,
      usageAssessment: usage,
    };
  }

  async verifyPublicObject(publicUrl) {
    this.assertConfigured();
    const expectedOrigin = httpsOrigin(this.baseUrl, 'R2 publication base URL').origin;
    const parsed = new URL(publicUrl);
    if (parsed.origin !== expectedOrigin || !isR2PublicationObjectPath(parsed.pathname, this.objectPrefix)) {
      throw new Error('R2 public verification refused an unexpected URL.');
    }
    const response = await this.fetchImpl(parsed, { method: 'HEAD', redirect: 'error' });
    await this.usageGuard.recordOperation({
      operation: 'head_public_object',
      classType: 'class_b',
      objectPath: parsed.pathname,
    });
    if (!response.ok) {
      throw new Error(`R2 publication URL is not publicly reachable (${response.status}).`);
    }
    const contentType = normalizeText(response.headers.get('content-type')).toLowerCase();
    if (contentType && !contentType.startsWith('video/mp4')) {
      throw new Error(`R2 publication URL returned unexpected content type ${contentType}.`);
    }
    return {
      reachable: true,
      status: response.status,
      cacheStatus: normalizeText(response.headers.get('cf-cache-status')),
    };
  }

  async removeObject(objectPath) {
    const normalizedPath = normalizeObjectPath(objectPath);
    if (!isR2PublicationObjectPath(normalizedPath, this.objectPrefix)) {
      throw new Error('R2 publication deletion refused an object outside the publication prefix.');
    }
    await this.client().send(new DeleteObjectCommand({
      Bucket: this.bucketName,
      Key: normalizedPath,
    }));
    await this.usageGuard.recordOperation({
      operation: 'delete_object',
      classType: 'class_a',
      objectPath: normalizedPath,
    });
    return { removed: true, objectPath: normalizedPath };
  }

  async verifyObjectRemoved(objectPath) {
    const normalizedPath = normalizeObjectPath(objectPath);
    if (!isR2PublicationObjectPath(normalizedPath, this.objectPrefix)) {
      throw new Error('R2 removal verification refused an object outside the publication prefix.');
    }
    try {
      await this.client().send(new HeadObjectCommand({
        Bucket: this.bucketName,
        Key: normalizedPath,
      }));
      await this.usageGuard.recordOperation({
        operation: 'head_object',
        classType: 'class_b',
        objectPath: normalizedPath,
      });
    } catch (error) {
      const status = Number(error?.$metadata?.httpStatusCode || error?.status || 0);
      if (status === 404 || error?.name === 'NotFound' || error?.name === 'NoSuchKey') {
        await this.usageGuard.recordOperation({
          operation: 'head_object',
          classType: 'class_b',
          objectPath: normalizedPath,
          status: 'not_found',
        });
        return { removed: true, objectPath: normalizedPath };
      }
      throw error;
    }
    throw new Error(`R2 object ${normalizedPath} still exists after deletion.`);
  }

  async listObjects() {
    const objects = [];
    let continuationToken;
    for (let page = 0; page < 10; page += 1) {
      const response = await this.client().send(new ListObjectsV2Command({
        Bucket: this.bucketName,
        Prefix: `${this.objectPrefix}/`,
        MaxKeys: 1000,
        ...(continuationToken ? { ContinuationToken: continuationToken } : {}),
      }));
      await this.usageGuard.recordOperation({ operation: 'list_objects', classType: 'class_a' });
      objects.push(...(response.Contents || []).map((object) => ({
        name: normalizeText(object.Key),
        created_at: object.LastModified instanceof Date
          ? object.LastModified.toISOString()
          : normalizeText(object.LastModified),
        size: Number(object.Size || 0),
      })));
      if (!response.IsTruncated || !response.NextContinuationToken) break;
      continuationToken = response.NextContinuationToken;
    }
    return objects;
  }

  async cleanupStaleObjects({ olderThan, protectedPaths = [] }) {
    const cutoff = new Date(olderThan);
    if (Number.isNaN(cutoff.getTime())) {
      throw new Error('R2 staging cleanup requires a valid olderThan timestamp.');
    }
    const protectedSet = new Set(protectedPaths.map((path) => normalizeObjectPath(path)));
    const objects = await this.listObjects();
    const removedPaths = [];
    for (const object of objects) {
      const createdAt = new Date(object.created_at || '');
      if (Number.isNaN(createdAt.getTime()) || createdAt.getTime() >= cutoff.getTime()) continue;
      if (!object.name || protectedSet.has(object.name)) continue;
      await this.removeObject(object.name);
      removedPaths.push(object.name);
    }
    return { removedPaths, scannedCount: objects.length };
  }
}
