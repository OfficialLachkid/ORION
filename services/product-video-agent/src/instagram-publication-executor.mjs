import { stat } from 'node:fs/promises';
import { createPublicationStagingClient } from './publication-staging.mjs';
import {
  InstagramPublicationValidationError,
  resolveInstagramReelApproval,
} from './instagram-publication.mjs';
import { hashFileSha256 } from './tiktok-publication-executor.mjs';
import {
  buildPublicationRenderPathCandidates,
  resolveAvailablePublicationRender,
} from './publication-render-path.mjs';

export const DEFAULT_INSTAGRAM_GRAPH_ENDPOINT = 'https://graph.instagram.com';
export const INSTAGRAM_MEDIA_TYPE_REELS = 'REELS';
export const INSTAGRAM_MEDIA_TYPE_STORIES = 'STORIES';

const SUPPORTED_INSTAGRAM_PUBLISHING_MEDIA_TYPES = new Set([
  INSTAGRAM_MEDIA_TYPE_REELS,
  INSTAGRAM_MEDIA_TYPE_STORIES,
]);

export class InstagramGraphApiError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'InstagramGraphApiError';
    this.code = details.code || 'instagram_graph_api_error';
    this.status = details.status || 0;
    this.payload = details.payload || null;
  }
}

export class InstagramPublicationUncertainError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'InstagramPublicationUncertainError';
    this.code = 'instagram_publish_uncertain';
    this.details = details;
  }
}

function normalizeText(value) {
  return String(value || '').trim();
}

function normalizeVersion(value) {
  return normalizeText(value).replace(/^\/+|\/+$/gu, '');
}

async function readResponse(response) {
  const text = await response.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function graphErrorMessage(payload) {
  if (typeof payload === 'string') return payload;
  return normalizeText(
    payload?.error?.error_user_msg
      || payload?.error?.message
      || payload?.message
      || JSON.stringify(payload || {}),
  );
}

export class InstagramGraphClient {
  constructor(options = {}) {
    this.accessToken = normalizeText(options.accessToken);
    this.apiVersion = normalizeVersion(options.apiVersion);
    this.endpoint = normalizeText(options.endpoint || DEFAULT_INSTAGRAM_GRAPH_ENDPOINT)
      .replace(/\/+$/u, '');
    this.fetchImpl = options.fetchImpl || globalThis.fetch;
  }

  assertConfigured() {
    if (!this.accessToken || !this.apiVersion) {
      throw new InstagramPublicationValidationError(
        'Instagram Graph delivery requires an access token and explicit API version.',
        { code: 'instagram_auth_required' },
      );
    }
    if (typeof this.fetchImpl !== 'function') {
      throw new Error('Instagram Graph delivery requires fetch support.');
    }
  }

  buildUrl(pathname, query = {}) {
    const path = `${this.apiVersion}/${String(pathname || '').replace(/^\/+/, '')}`;
    const url = new URL(path, `${this.endpoint}/`);
    for (const [key, value] of Object.entries(query)) {
      if (value === undefined || value === null || value === '') continue;
      url.searchParams.set(key, String(value));
    }
    return url;
  }

  async request(pathname, options = {}) {
    this.assertConfigured();
    const response = await this.fetchImpl(this.buildUrl(pathname, options.query), {
      method: options.method || 'GET',
      headers: {
        Authorization: `Bearer ${this.accessToken}`,
        ...(options.body ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
      },
      ...(options.body ? { body: new URLSearchParams(options.body) } : {}),
    });
    const payload = await readResponse(response);
    if (!response.ok || payload?.error) {
      throw new InstagramGraphApiError(
        `Instagram Graph request failed (${response.status}): ${graphErrorMessage(payload).slice(0, 500)}`,
        { status: response.status, payload },
      );
    }
    return payload || {};
  }

  async createMediaContainer({
    instagramUserId,
    mediaType,
    videoUrl = '',
    imageUrl = '',
    caption = '',
    shareToFeed = false,
  }) {
    const normalizedMediaType = normalizeText(mediaType).toUpperCase();
    if (!SUPPORTED_INSTAGRAM_PUBLISHING_MEDIA_TYPES.has(normalizedMediaType)) {
      throw new InstagramPublicationValidationError(
        `Unsupported Instagram publishing media type: ${normalizedMediaType || 'missing'}.`,
        { code: 'instagram_media_type_unsupported' },
      );
    }
    const normalizedVideoUrl = normalizeText(videoUrl);
    const normalizedImageUrl = normalizeText(imageUrl);
    if (normalizedMediaType === INSTAGRAM_MEDIA_TYPE_REELS && !normalizedVideoUrl) {
      throw new InstagramPublicationValidationError(
        'Instagram Reels require a public video URL.',
        { code: 'instagram_video_url_required' },
      );
    }
    if (
      normalizedMediaType === INSTAGRAM_MEDIA_TYPE_STORIES
      && Boolean(normalizedVideoUrl) === Boolean(normalizedImageUrl)
    ) {
      throw new InstagramPublicationValidationError(
        'Instagram Stories require exactly one public image or video URL.',
        { code: 'instagram_story_media_url_required' },
      );
    }
    const body = {
      media_type: normalizedMediaType,
      ...(normalizedVideoUrl ? { video_url: normalizedVideoUrl } : {}),
      ...(normalizedImageUrl ? { image_url: normalizedImageUrl } : {}),
      ...(normalizedMediaType === INSTAGRAM_MEDIA_TYPE_REELS ? {
        caption,
        share_to_feed: shareToFeed ? 'true' : 'false',
      } : {}),
    };
    const payload = await this.request(`${instagramUserId}/media`, {
      method: 'POST',
      body,
    });
    const containerId = normalizeText(payload.id);
    if (!containerId) {
      throw new InstagramGraphApiError('Instagram did not return a media container id.', {
        code: 'instagram_container_id_missing',
        payload,
      });
    }
    return { containerId, payload };
  }

  async createReelContainer({ instagramUserId, videoUrl, caption, shareToFeed }) {
    return this.createMediaContainer({
      instagramUserId,
      mediaType: INSTAGRAM_MEDIA_TYPE_REELS,
      videoUrl,
      caption,
      shareToFeed,
    });
  }

  async createStoryContainer({ instagramUserId, videoUrl = '', imageUrl = '' }) {
    return this.createMediaContainer({
      instagramUserId,
      mediaType: INSTAGRAM_MEDIA_TYPE_STORIES,
      videoUrl,
      imageUrl,
    });
  }

  async fetchContainerStatus(containerId) {
    const payload = await this.request(containerId, {
      query: { fields: 'status_code,status' },
    });
    return {
      containerId: normalizeText(payload.id || containerId),
      statusCode: normalizeText(payload.status_code).toUpperCase(),
      status: normalizeText(payload.status),
      payload,
    };
  }

  async publishMedia({ instagramUserId, containerId }) {
    const payload = await this.request(`${instagramUserId}/media_publish`, {
      method: 'POST',
      body: { creation_id: containerId },
    });
    const mediaId = normalizeText(payload.id);
    if (!mediaId) {
      throw new InstagramGraphApiError('Instagram did not return a published media id.', {
        code: 'instagram_media_id_missing',
        payload,
      });
    }
    return { mediaId, payload };
  }

  async publishReel({ instagramUserId, containerId }) {
    return this.publishMedia({ instagramUserId, containerId });
  }

  async publishStory({ instagramUserId, containerId }) {
    return this.publishMedia({ instagramUserId, containerId });
  }

  async fetchMedia(mediaId) {
    const payload = await this.request(mediaId, {
      query: { fields: 'id,media_type,permalink,timestamp' },
    });
    return {
      mediaId: normalizeText(payload.id || mediaId),
      mediaType: normalizeText(payload.media_type),
      permalink: normalizeText(payload.permalink),
      timestamp: normalizeText(payload.timestamp),
      payload,
    };
  }

  async fetchMediaComments(mediaId, options = {}) {
    const payload = await this.request(`${mediaId}/comments`, {
      query: {
        fields: 'id,text,timestamp,username',
        limit: Number(options.limit || 50),
      },
    });
    return (Array.isArray(payload?.data) ? payload.data : []).map((comment) => ({
      commentId: normalizeText(comment?.id),
      text: normalizeText(comment?.text),
      timestamp: normalizeText(comment?.timestamp),
      username: normalizeText(comment?.username).replace(/^@/u, '').toLowerCase(),
      payload: comment,
    }));
  }

  async createTopLevelComment({ mediaId, message }) {
    const normalizedMessage = normalizeText(message);
    if (!normalizedMessage) {
      throw new InstagramPublicationValidationError(
        'Instagram comment text cannot be empty.',
        { code: 'instagram_comment_text_required' },
      );
    }
    const payload = await this.request(`${mediaId}/comments`, {
      method: 'POST',
      body: { message: normalizedMessage },
    });
    const commentId = normalizeText(payload?.id);
    if (!commentId) {
      throw new InstagramGraphApiError('Instagram did not return a comment id.', {
        code: 'instagram_comment_id_missing',
        payload,
      });
    }
    return { commentId, payload };
  }

  async fetchAuthenticatedProfile() {
    const payload = await this.request('me', {
      query: { fields: 'id,user_id,username,account_type' },
    });
    return {
      userId: normalizeText(payload.user_id),
      appScopedId: normalizeText(payload.id),
      username: normalizeText(payload.username).replace(/^@/u, '').toLowerCase(),
      accountType: normalizeText(payload.account_type),
      payload,
    };
  }
}

function resolveStoredTarget(publication = {}, target = {}) {
  const stored = publication.metadata?.publisher_target || {};
  return Object.keys(target).length > 0 ? target : stored;
}

function resolveConfiguredRenderPath(publication = {}, videoRow = {}) {
  const configuredPath = normalizeText(
    publication.metadata?.instagram_reel_approval?.render_path
      || publication.metadata?.render_path
      || videoRow.render?.output_path,
  );
  if (!configuredPath) {
    throw new InstagramPublicationValidationError(
      'Instagram publication is missing the approved MP4 render path.',
      { code: 'instagram_render_path_missing' },
    );
  }
  return configuredPath;
}

export function createInstagramGraphClient(runtimeEnv = {}, target = {}, options = {}) {
  const accessTokenEnv = normalizeText(
    target.instagram?.access_token_env || target.instagram?.accessTokenEnv,
  );
  return new InstagramGraphClient({
    accessToken: accessTokenEnv ? runtimeEnv[accessTokenEnv] : '',
    apiVersion: runtimeEnv.INSTAGRAM_GRAPH_API_VERSION || '',
    endpoint: runtimeEnv.INSTAGRAM_GRAPH_ENDPOINT || DEFAULT_INSTAGRAM_GRAPH_ENDPOINT,
    fetchImpl: options.fetchImpl,
  });
}

export function createInstagramStagingClient(runtimeEnv = {}, options = {}) {
  return createPublicationStagingClient(runtimeEnv, {
    ...options,
    supabaseBucketName: runtimeEnv.INSTAGRAM_STAGING_BUCKET
      || runtimeEnv.BUFFER_STAGING_BUCKET,
    maxFileBytes: runtimeEnv.INSTAGRAM_STAGING_MAX_FILE_BYTES
      || runtimeEnv.BUFFER_STAGING_MAX_FILE_BYTES,
  });
}

export async function prepareInstagramReelPublication({
  publication,
  videoRow,
  target = {},
  runtimeEnv = {},
  projectRoot = process.cwd(),
  statImpl = stat,
  hashFileImpl = hashFileSha256,
}) {
  const resolvedTarget = resolveStoredTarget(publication, target);
  const configuredRenderPath = resolveConfiguredRenderPath(publication, videoRow);
  const [approvedRenderPath] = buildPublicationRenderPathCandidates(
    configuredRenderPath,
    projectRoot,
  );
  const { renderPath, fileStats } = await resolveAvailablePublicationRender({
    configuredPath: configuredRenderPath,
    projectRoot,
    statImpl,
  });
  const videoSizeBytes = Number(fileStats?.size || 0);
  const videoSha256 = await hashFileImpl(renderPath);
  const approval = resolveInstagramReelApproval({
    publication,
    target: resolvedTarget,
    renderPath: approvedRenderPath,
    videoSizeBytes,
    videoSha256,
  });
  if (!approval.accessTokenEnv || !normalizeText(runtimeEnv[approval.accessTokenEnv])) {
    throw new InstagramPublicationValidationError(
      `Instagram access token is missing from ${approval.accessTokenEnv || 'the target configuration'}.`,
      { code: 'instagram_auth_required' },
    );
  }
  if (!normalizeText(runtimeEnv.INSTAGRAM_GRAPH_API_VERSION)) {
    throw new InstagramPublicationValidationError(
      'INSTAGRAM_GRAPH_API_VERSION must be set explicitly before live delivery.',
      { code: 'instagram_api_version_required' },
    );
  }
  return {
    approval,
    target: resolvedTarget,
    renderPath,
    videoSizeBytes,
    videoSha256,
  };
}

export async function publishInstagramReel({
  publication,
  videoRow,
  target = {},
  runtimeEnv = {},
  projectRoot = process.cwd(),
  asOf = new Date().toISOString(),
  statImpl = stat,
  hashFileImpl = hashFileSha256,
  stagingClient = null,
  graphClient = null,
  onStagingIntent = null,
  onStaged = null,
  onInitialized = null,
  onPublished = null,
}) {
  const prepared = await prepareInstagramReelPublication({
    publication,
    videoRow,
    target,
    runtimeEnv,
    projectRoot,
    statImpl,
    hashFileImpl,
  });
  const client = graphClient || createInstagramGraphClient(runtimeEnv, prepared.target);
  const staging = stagingClient || createInstagramStagingClient(runtimeEnv, {
    accountKey: publication.account_key,
  });
  const existingMediaId = normalizeText(publication.metadata?.instagram_media_id);
  if (existingMediaId) {
    const media = await client.fetchMedia(existingMediaId);
    const existingObjectPath = normalizeText(
      publication.metadata?.instagram_staging_object_path,
    );
    let stagingRemoved = Boolean(publication.metadata?.instagram_staging_removed_at);
    if (existingObjectPath && !stagingRemoved) {
      await staging.removeObject(existingObjectPath);
      stagingRemoved = true;
    }
    return {
      workflowState: 'published',
      status: 'published',
      externalId: existingMediaId,
      mediaId: existingMediaId,
      publicUrl: media.permalink,
      publishedAt: media.timestamp || asOf,
      stagingRemoved,
    };
  }

  let containerId = normalizeText(publication.external_id);
  let staged = {
    objectPath: normalizeText(publication.metadata?.instagram_staging_object_path),
    publicUrl: normalizeText(publication.metadata?.instagram_staging_public_url),
  };
  if (!containerId) {
    const stagedAt = normalizeText(publication.metadata?.instagram_staged_at);
    if (!staged.objectPath || !staged.publicUrl || !stagedAt) {
      staged = await staging.stageFile({
        publicationId: publication.id,
        filePath: prepared.renderPath,
        objectPath: staged.objectPath,
        pathPrefix: 'instagram',
        onIntent: async (intent) => {
          staged = { ...staged, ...intent };
          if (typeof onStagingIntent === 'function') {
            await onStagingIntent({ ...intent, intentAt: asOf });
          }
        },
      });
    }
    if (typeof onStaged === 'function') {
      await onStaged({
        ...staged,
        stagedAt: asOf,
        videoSha256: prepared.videoSha256,
      });
    }
    await staging.verifyPublicObject(staged.publicUrl);
    const initialized = await client.createReelContainer({
      instagramUserId: prepared.approval.instagramUserId,
      videoUrl: staged.publicUrl,
      caption: prepared.approval.caption,
      shareToFeed: prepared.approval.shareToFeed,
    });
    containerId = initialized.containerId;
    if (typeof onInitialized === 'function') {
      try {
        await onInitialized({
          externalId: containerId,
          containerId,
          initializedAt: asOf,
        });
      } catch (error) {
        throw new InstagramPublicationUncertainError(
          `Instagram container ${containerId} exists but could not be persisted.`,
          { containerId, cause: error },
        );
      }
    }
    return {
      workflowState: 'publishing',
      status: 'IN_PROGRESS',
      externalId: containerId,
      containerId,
      uploadedAt: asOf,
      stagingObjectPath: staged.objectPath,
      stagingPublicUrl: staged.publicUrl,
      stagingRemoved: false,
    };
  }

  const container = await client.fetchContainerStatus(containerId);
  if (container.statusCode === 'ERROR' || container.statusCode === 'EXPIRED') {
    throw new InstagramGraphApiError(
      `Instagram Reel container ${containerId} failed: ${container.status || container.statusCode}.`,
      { code: 'instagram_container_failed', payload: container.payload },
    );
  }
  if (container.statusCode !== 'FINISHED') {
    return {
      workflowState: 'publishing',
      status: container.statusCode || 'IN_PROGRESS',
      rawStatus: container.status,
      externalId: containerId,
      containerId,
      stagingRemoved: false,
    };
  }

  let published;
  try {
    published = await client.publishReel({
      instagramUserId: prepared.approval.instagramUserId,
      containerId,
    });
  } catch (error) {
    if (error instanceof InstagramGraphApiError && error.status >= 400 && error.status < 500) {
      throw error;
    }
    throw new InstagramPublicationUncertainError(
      `Instagram publish outcome for container ${containerId} is uncertain; automatic retry is blocked.`,
      { containerId, cause: error },
    );
  }
  if (typeof onPublished === 'function') {
    try {
      await onPublished({ mediaId: published.mediaId, publishedAt: asOf });
    } catch (error) {
      throw new InstagramPublicationUncertainError(
        `Instagram media ${published.mediaId} exists but could not be persisted.`,
        { containerId, mediaId: published.mediaId, cause: error },
      );
    }
  }
  const media = await client.fetchMedia(published.mediaId);
  let stagingRemoved = false;
  if (staged.objectPath) {
    await staging.removeObject(staged.objectPath);
    stagingRemoved = true;
  }
  return {
    workflowState: 'published',
    status: 'published',
    externalId: published.mediaId,
    containerId,
    mediaId: published.mediaId,
    publicUrl: media.permalink,
    publishedAt: media.timestamp || asOf,
    stagingRemoved,
  };
}
