import { getStringOption } from './ruflo-wrapper-utils.mjs';
import { dirname, join } from 'node:path';
import { createSupabaseApiHeaders } from '../../services/lib/supabase-api-headers.mjs';
import { recordSupabaseEgress } from '../../services/lib/supabase-egress-ledger.mjs';
import {
  getSharedSupabaseRequestPolicy,
  isTransientSupabaseFailure,
} from '../../services/lib/supabase-request-policy.mjs';

export const DEFAULT_MEMORY_TABLE = 'orion_memory_records';
export const DEFAULT_SYNC_RUNS_TABLE = 'orion_memory_sync_runs';

export function createHeaders(apiKey, extraHeaders = {}) {
  return createSupabaseApiHeaders(apiKey, {
    'Content-Type': 'application/json',
    ...extraHeaders,
  });
}

export function getRuntimeApiKey(env) {
  return env.SUPABASE_SECRET_KEY || env.SUPABASE_PUBLISHABLE_KEY || '';
}

export function getSourceDevice(env, options = {}) {
  return getStringOption(options, 'source-device')
    || env.ORION_SOURCE_DEVICE
    || env.HOSTNAME
    || env.COMPUTERNAME
    || 'unknown-device';
}

export function isTransientSupabaseError(error) {
  return isTransientSupabaseFailure(error);
}

export async function retryTransientSupabaseOperation(operation, options = {}) {
  const attempts = Math.max(1, Number(options.attempts || 3));
  const baseDelayMs = Math.max(0, Number(options.baseDelayMs ?? 500));
  const sleep = options.sleep || ((delayMs) => new Promise((resolvePromise) => {
    setTimeout(resolvePromise, delayMs);
  }));

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      if (attempt === attempts || !isTransientSupabaseError(error)) {
        throw error;
      }
      await sleep(baseDelayMs * attempt);
    }
  }

  throw new Error('Supabase operation exhausted its retry attempts.');
}

export async function fetchJson(url, options = {}) {
  const {
    egressTelemetry = null,
    fetchImpl = globalThis.fetch,
    backgroundRead = false,
    requestPolicy = null,
    requestTimeoutMs = 30_000,
    automaticRetry = false,
    ...fetchOptions
  } = options;
  const method = String(fetchOptions.method || 'GET').toUpperCase();
  const policy = requestPolicy || getSharedSupabaseRequestPolicy(new URL(url).origin, {
    stateDir: egressTelemetry?.ledgerDir
      ? join(dirname(egressTelemetry.ledgerDir), 'supabase-resource-guard')
      : '',
  });
  return policy.run(async ({ attempt }) => {
    const startedAt = Date.now();
    let response;
    let text = '';
    let body = null;
    try {
      response = await fetchImpl(url, {
        ...fetchOptions,
        signal: fetchOptions.signal || AbortSignal.timeout(requestTimeoutMs),
      });
      text = await response.text();
      if (text) {
        try {
          body = JSON.parse(text);
        } catch {
          body = text;
        }
      }
      await recordSupabaseEgress({
        ...egressTelemetry,
        url,
        method,
        response,
        responseText: text,
        body,
        durationMs: Date.now() - startedAt,
        attempt,
        outcome: response.ok ? 'success' : 'error',
        circuitState: policy.state().circuit_state,
      });
    } catch (error) {
      await recordSupabaseEgress({
        ...egressTelemetry,
        url,
        method,
        response: null,
        responseText: '',
        body: null,
        durationMs: Date.now() - startedAt,
        attempt,
        outcome: 'network_error',
        errorCode: error?.code || error?.name || 'network_error',
        circuitState: policy.state().circuit_state,
      });
      throw error;
    }
    if (!response.ok) {
      const error = new Error(`Supabase request failed (${response.status}): ${text}`);
      error.status = response.status;
      const retryAfter = Number(response.headers?.get?.('retry-after'));
      error.retryAfterMs = Number.isFinite(retryAfter) ? retryAfter * 1000 : 0;
      throw error;
    }
    return body;
  }, {
    method,
    circuitEligible: backgroundRead === true,
    disableAutomaticRetry: automaticRetry !== true,
  });
}

export async function fetchBridgeRecords(supabaseUrl, tableName, apiKey, options = {}) {
  const url = new URL(`/rest/v1/${tableName}`, supabaseUrl);
  url.searchParams.set('select', options.select || 'id,record_key,source_sha256,version');
  url.searchParams.set('source_kind', 'eq.vault_bridge_note');
  url.searchParams.set('memory_namespace', 'eq.bridge');
  url.searchParams.set('limit', String(options.limit || 500));
  url.searchParams.set('order', options.order || 'topic.asc');

  return fetchJson(url.toString(), {
    headers: createHeaders(apiKey),
  });
}

export async function upsertBridgeRecords(supabaseUrl, tableName, apiKey, records) {
  const url = new URL(`/rest/v1/${tableName}`, supabaseUrl);
  url.searchParams.set('on_conflict', 'record_key');

  return fetchJson(url.toString(), {
    method: 'POST',
    headers: createHeaders(apiKey, {
      Prefer: 'resolution=merge-duplicates,return=representation',
    }),
    body: JSON.stringify(records),
  });
}

export async function insertSyncRun(supabaseUrl, tableName, apiKey, syncRun) {
  const url = new URL(`/rest/v1/${tableName}`, supabaseUrl);
  return fetchJson(url.toString(), {
    method: 'POST',
    headers: createHeaders(apiKey, {
      Prefer: 'return=minimal',
    }),
    body: JSON.stringify(syncRun),
  });
}
