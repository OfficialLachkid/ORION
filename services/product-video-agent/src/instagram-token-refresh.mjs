import { createHash } from 'node:crypto';
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { upsertEnvValues } from '../../lib/env-file.mjs';
import { InstagramGraphClient } from './instagram-publication-executor.mjs';
import { listConfiguredPlatformPublicationTargets } from './social-publication-targets.mjs';

export const INSTAGRAM_TOKEN_REFRESH_ENDPOINT = 'https://graph.instagram.com/refresh_access_token';
export const DEFAULT_INSTAGRAM_TOKEN_STATE_PATH =
  'data/runtime/product-video-agent/instagram-token-refresh-state.json';
export const DEFAULT_INSTAGRAM_TOKEN_ENV_PATH = 'config/product-video/.env';
export const INSTAGRAM_TOKEN_STATE_VERSION = 1;

const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_BOOTSTRAP_REFRESH_DELAY_MS = 26 * 60 * 60 * 1000;
const DEFAULT_ESTIMATED_TOKEN_LIFETIME_MS = 60 * DAY_MS;
const DEFAULT_REFRESH_LEAD_MS = 14 * DAY_MS;
const DEFAULT_RETRY_DELAY_MS = 6 * 60 * 60 * 1000;
const DEFAULT_PERMANENT_RETRY_DELAY_MS = DAY_MS;
const DEFAULT_ALERT_DEDUP_MS = DAY_MS;

function normalizeText(value) {
  return String(value || '').trim();
}

function normalizeUsername(value) {
  return normalizeText(value).replace(/^@/u, '').toLowerCase();
}

function redactSecret(value, secret) {
  const text = normalizeText(value);
  const normalizedSecret = normalizeText(secret);
  return normalizedSecret ? text.replaceAll(normalizedSecret, '[REDACTED]') : text;
}

function toIso(timestamp) {
  return new Date(timestamp).toISOString();
}

function parseTimestamp(value) {
  const timestamp = Date.parse(normalizeText(value));
  return Number.isFinite(timestamp) ? timestamp : null;
}

export function fingerprintInstagramToken(token) {
  return createHash('sha256').update(normalizeText(token)).digest('hex').slice(0, 24);
}

function deterministicJitterMs(accountKey, maxJitterMs = 12 * 60 * 60 * 1000) {
  const digest = createHash('sha256').update(normalizeText(accountKey)).digest();
  return digest.readUInt32BE(0) % Math.max(1, maxJitterMs);
}

export function resolveInstagramTokenAccounts(profiles = []) {
  const byTokenEnv = new Map();
  for (const profile of profiles) {
    for (const target of listConfiguredPlatformPublicationTargets(profile)) {
      if (target.platform !== 'instagram_reels' || target.enabled !== true) continue;
      const tokenEnv = normalizeText(
        target.instagram?.access_token_env || target.instagram?.accessTokenEnv,
      );
      if (!tokenEnv) continue;
      const account = {
        accountKey: normalizeText(target.accountKey),
        displayName: normalizeText(profile.name || target.accountKey),
        tokenEnv,
        expectedUserId: normalizeText(
          target.instagram?.user_id || target.instagram?.userId,
        ),
        expectedUsername: normalizeUsername(
          target.instagram?.expected_username || target.instagram?.expectedUsername,
        ),
      };
      const existing = byTokenEnv.get(tokenEnv);
      if (
        existing
        && (
          existing.expectedUserId !== account.expectedUserId
          || existing.expectedUsername !== account.expectedUsername
        )
      ) {
        throw new Error(`Instagram token env ${tokenEnv} is assigned to conflicting accounts.`);
      }
      byTokenEnv.set(tokenEnv, account);
    }
  }
  return [...byTokenEnv.values()].sort((left, right) => (
    left.accountKey.localeCompare(right.accountKey)
  ));
}

async function readJsonResponse(response) {
  const bodyText = await response.text();
  if (!bodyText) return { payload: {}, bodyText: '' };
  try {
    return { payload: JSON.parse(bodyText), bodyText };
  } catch {
    return { payload: {}, bodyText };
  }
}

function safeGraphError(payload = {}, bodyText = '') {
  return normalizeText(
    payload?.error?.error_user_msg
      || payload?.error?.message
      || payload?.message
      || bodyText,
  ).slice(0, 500);
}

export class InstagramTokenRefreshError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'InstagramTokenRefreshError';
    this.code = details.code || 'instagram_token_refresh_failed';
    this.status = Number(details.status || 0);
    this.classification = details.classification || 'transient';
  }
}

export async function refreshInstagramLongLivedToken(accessToken, options = {}) {
  const token = normalizeText(accessToken);
  if (!token) {
    throw new InstagramTokenRefreshError('Instagram access token is missing.', {
      code: 'instagram_token_missing',
      classification: 'reauth_required',
    });
  }
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    throw new InstagramTokenRefreshError('Instagram token refresh requires fetch support.');
  }
  const url = new URL(options.endpoint || INSTAGRAM_TOKEN_REFRESH_ENDPOINT);
  url.searchParams.set('grant_type', 'ig_refresh_token');
  url.searchParams.set('access_token', token);

  let response;
  try {
    response = await fetchImpl(url, { method: 'GET', headers: { Accept: 'application/json' } });
  } catch (error) {
    throw new InstagramTokenRefreshError(
      `Instagram token refresh request failed: ${redactSecret(error?.message, token) || 'network error'}`,
    );
  }
  const { payload, bodyText } = await readJsonResponse(response);
  if (!response.ok || payload?.error) {
    const permanent = [400, 401, 403].includes(Number(response.status));
    const detail = redactSecret(safeGraphError(payload, bodyText), token);
    throw new InstagramTokenRefreshError(
      `Instagram token refresh failed (${response.status}): ${detail || 'unknown error'}`,
      {
        status: response.status,
        classification: permanent ? 'reauth_required' : 'transient',
      },
    );
  }
  const refreshedToken = normalizeText(payload.access_token);
  const expiresIn = Number(payload.expires_in || 0);
  if (!refreshedToken || !Number.isFinite(expiresIn) || expiresIn <= 0) {
    throw new InstagramTokenRefreshError(
      'Instagram token refresh returned no usable access_token or expires_in.',
    );
  }
  return { accessToken: refreshedToken, expiresIn };
}

export async function verifyInstagramTokenIdentity(account, token, runtimeEnv, options = {}) {
  const client = new InstagramGraphClient({
    accessToken: token,
    apiVersion: runtimeEnv.INSTAGRAM_GRAPH_API_VERSION,
    endpoint: runtimeEnv.INSTAGRAM_GRAPH_ENDPOINT,
    fetchImpl: options.fetchImpl,
  });
  const profile = await client.fetchAuthenticatedProfile();
  if (
    !profile.userId
    || profile.userId !== account.expectedUserId
    || profile.username !== account.expectedUsername
  ) {
    throw new InstagramTokenRefreshError(
      `Instagram identity mismatch for ${account.accountKey}: expected @${account.expectedUsername} (${account.expectedUserId}), received @${profile.username || 'unknown'} (${profile.userId || 'unknown'}).`,
      {
        code: 'instagram_token_identity_mismatch',
        classification: 'reauth_required',
      },
    );
  }
  return profile;
}

function emptyState() {
  return { version: INSTAGRAM_TOKEN_STATE_VERSION, accounts: {} };
}

export async function loadInstagramTokenState(statePath) {
  try {
    const parsed = JSON.parse(await readFile(statePath, 'utf8'));
    if (parsed?.version !== INSTAGRAM_TOKEN_STATE_VERSION || typeof parsed.accounts !== 'object') {
      return emptyState();
    }
    return parsed;
  } catch {
    return emptyState();
  }
}

export async function saveInstagramTokenState(statePath, state) {
  await mkdir(dirname(statePath), { recursive: true });
  const temporaryPath = `${statePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    await writeFile(temporaryPath, `${JSON.stringify(state, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
    await chmod(temporaryPath, 0o600);
    await rename(temporaryPath, statePath);
    await chmod(statePath, 0o600);
  } catch (error) {
    await rm(temporaryPath, { force: true });
    throw error;
  }
}

function buildObservedState(account, fingerprint, nowMs) {
  return {
    account_key: account.accountKey,
    display_name: account.displayName,
    token_env: account.tokenEnv,
    expected_user_id: account.expectedUserId,
    expected_username: account.expectedUsername,
    token_fingerprint: fingerprint,
    first_observed_at: toIso(nowMs),
    last_verified_at: toIso(nowMs),
    last_refreshed_at: '',
    expires_at: toIso(nowMs + DEFAULT_ESTIMATED_TOKEN_LIFETIME_MS),
    expiry_source: 'estimated_from_first_observation',
    next_refresh_at: toIso(nowMs + DEFAULT_BOOTSTRAP_REFRESH_DELAY_MS),
    next_attempt_at: '',
    failure_count: 0,
    last_error_code: '',
    last_error: '',
    last_alerted_at: '',
    last_alert_fingerprint: '',
  };
}

function buildRefreshedState(account, fingerprint, nowMs, expiresIn) {
  const expiresAt = nowMs + (expiresIn * 1000);
  const jitter = deterministicJitterMs(account.accountKey);
  const desiredRefreshAt = expiresAt - DEFAULT_REFRESH_LEAD_MS - jitter;
  return {
    ...buildObservedState(account, fingerprint, nowMs),
    last_refreshed_at: toIso(nowMs),
    expires_at: toIso(expiresAt),
    expiry_source: 'instagram_refresh_response',
    next_refresh_at: toIso(Math.max(nowMs + DAY_MS, desiredRefreshAt)),
  };
}

function safeErrorDetails(error) {
  return normalizeText(error?.message || error).slice(0, 500);
}

function shouldAlert(entry, classification, nowMs) {
  if (classification !== 'reauth_required' && Number(entry.failure_count || 0) < 3) {
    return false;
  }
  const lastAlertedAt = parseTimestamp(entry.last_alerted_at);
  return lastAlertedAt === null || nowMs - lastAlertedAt >= DEFAULT_ALERT_DEDUP_MS;
}

export function buildInstagramTokenAlert(account, entry) {
  const username = account.expectedUsername ? `@${account.expectedUsername}` : account.accountKey;
  return [
    '**Instagram access token needs attention**',
    '',
    `ORION could not automatically refresh **${username}** (${account.accountKey}).`,
    'The existing token was not replaced. Publications will continue only while that token remains valid.',
    '',
    `Reason: \`${normalizeText(entry.last_error_code) || 'instagram_token_refresh_failed'}\``,
    `Detail: \`${normalizeText(entry.last_error).slice(0, 300)}\``,
    '',
    'Recovery:',
    `Generate a new token in the Meta App Dashboard and replace \`${account.tokenEnv}\` in \`config/product-video/.env\` on the Mac.`,
  ].join('\n');
}

async function postInstagramTokenAlert(runtimeConfig, account, entry, options = {}) {
  if (typeof options.alertImpl === 'function') {
    return options.alertImpl({ account, entry, body: buildInstagramTokenAlert(account, entry) });
  }
  const channelId = normalizeText(runtimeConfig?.channelIds?.alerts);
  const botToken = normalizeText(runtimeConfig?.env?.DISCORD_BOT_TOKEN);
  if (!channelId || !botToken) return { posted: false, reason: 'discord_not_configured' };
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const response = await fetchImpl(`https://discord.com/api/v10/channels/${channelId}/messages`, {
    method: 'POST',
    headers: {
      Authorization: `Bot ${botToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ content: buildInstagramTokenAlert(account, entry) }),
  });
  if (!response.ok) return { posted: false, reason: `discord_http_${response.status}` };
  return { posted: true };
}

function failureState(account, previous, fingerprint, error, nowMs) {
  const classification = error?.classification || 'transient';
  const delay = classification === 'reauth_required'
    ? DEFAULT_PERMANENT_RETRY_DELAY_MS
    : DEFAULT_RETRY_DELAY_MS;
  const initial = previous || {
    ...buildObservedState(account, fingerprint, nowMs),
    last_verified_at: '',
    next_refresh_at: '',
  };
  return {
    ...initial,
    account_key: account.accountKey,
    display_name: account.displayName,
    token_env: account.tokenEnv,
    expected_user_id: account.expectedUserId,
    expected_username: account.expectedUsername,
    token_fingerprint: fingerprint,
    next_attempt_at: toIso(nowMs + delay),
    failure_count: Number(previous?.failure_count || 0) + 1,
    last_error_code: normalizeText(error?.code) || 'instagram_token_refresh_failed',
    last_error: safeErrorDetails(error),
  };
}

export async function maintainInstagramAccessTokens({
  profiles = [],
  runtimeConfig,
  projectRoot = process.cwd(),
  asOf = new Date().toISOString(),
  force = false,
} = {}, options = {}) {
  const runtimeEnv = runtimeConfig?.env || {};
  const accounts = resolveInstagramTokenAccounts(profiles);
  if (accounts.length === 0) return [];

  const nowMs = Date.parse(asOf);
  if (!Number.isFinite(nowMs)) throw new Error(`Invalid Instagram token maintenance time: ${asOf}`);
  const statePath = options.statePath
    || resolve(projectRoot, DEFAULT_INSTAGRAM_TOKEN_STATE_PATH);
  const envPath = options.envPath
    || resolve(projectRoot, DEFAULT_INSTAGRAM_TOKEN_ENV_PATH);
  const loadState = options.loadState || loadInstagramTokenState;
  const saveState = options.saveState || saveInstagramTokenState;
  const verifyIdentity = options.verifyIdentity || verifyInstagramTokenIdentity;
  const refreshToken = options.refreshToken || refreshInstagramLongLivedToken;
  const persistEnvValues = options.persistEnvValues || upsertEnvValues;
  const state = await loadState(statePath);
  const results = [];

  for (const account of accounts) {
    const token = normalizeText(runtimeEnv[account.tokenEnv]);
    const fingerprint = token ? fingerprintInstagramToken(token) : '';
    const previous = state.accounts[account.tokenEnv];
    const tokenChanged = Boolean(token) && previous?.token_fingerprint !== fingerprint;
    try {
      if (!token) {
        throw new InstagramTokenRefreshError(`Missing ${account.tokenEnv}.`, {
          code: 'instagram_token_missing',
          classification: 'reauth_required',
        });
      }

      if (!previous || tokenChanged) {
        await verifyIdentity(account, token, runtimeEnv, { fetchImpl: options.fetchImpl });
        state.accounts[account.tokenEnv] = buildObservedState(account, fingerprint, nowMs);
        await saveState(statePath, state);
        results.push({ account_key: account.accountKey, action: 'token_registered' });
        continue;
      }

      const nextAttemptAt = parseTimestamp(previous.next_attempt_at);
      if (!force && nextAttemptAt !== null && nextAttemptAt > nowMs) {
        results.push({ account_key: account.accountKey, action: 'retry_deferred' });
        continue;
      }
      const nextRefreshAt = parseTimestamp(previous.next_refresh_at);
      if (!force && nextRefreshAt !== null && nextRefreshAt > nowMs) {
        results.push({ account_key: account.accountKey, action: 'token_fresh' });
        continue;
      }

      const refreshed = await refreshToken(token, { fetchImpl: options.fetchImpl });
      await verifyIdentity(account, refreshed.accessToken, runtimeEnv, {
        fetchImpl: options.fetchImpl,
      });
      persistEnvValues(envPath, { [account.tokenEnv]: refreshed.accessToken });
      runtimeEnv[account.tokenEnv] = refreshed.accessToken;
      state.accounts[account.tokenEnv] = buildRefreshedState(
        account,
        fingerprintInstagramToken(refreshed.accessToken),
        nowMs,
        refreshed.expiresIn,
      );
      await saveState(statePath, state);
      results.push({
        account_key: account.accountKey,
        action: 'token_refreshed',
        expires_at: state.accounts[account.tokenEnv].expires_at,
        next_refresh_at: state.accounts[account.tokenEnv].next_refresh_at,
      });
    } catch (error) {
      const failed = failureState(account, previous, fingerprint, error, nowMs);
      state.accounts[account.tokenEnv] = failed;
      let alert = { posted: false, reason: 'not_due' };
      if (shouldAlert(failed, error?.classification || 'transient', nowMs)) {
        try {
          alert = await postInstagramTokenAlert(runtimeConfig, account, failed, options);
          if (alert?.posted) {
            failed.last_alerted_at = toIso(nowMs);
            failed.last_alert_fingerprint = createHash('sha256')
              .update(`${failed.last_error_code}|${failed.last_error}`)
              .digest('hex')
              .slice(0, 24);
          }
        } catch (alertError) {
          alert = { posted: false, reason: safeErrorDetails(alertError) };
        }
      }
      await saveState(statePath, state);
      results.push({
        account_key: account.accountKey,
        action: 'token_refresh_failed',
        classification: error?.classification || 'transient',
        error_code: failed.last_error_code,
        alerted: alert?.posted === true,
      });
    }
  }

  return results;
}
