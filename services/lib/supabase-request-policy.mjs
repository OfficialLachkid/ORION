import { join } from 'node:path';
import { writeJsonFileAtomic } from './atomic-json-file.mjs';

const sharedPolicies = new Map();

function positiveInteger(value, fallback, maximum = Number.MAX_SAFE_INTEGER) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? Math.min(parsed, maximum) : fallback;
}

function wait(delayMs) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, delayMs));
}

export function isTransientSupabaseFailure(error) {
  const status = Number(error?.status || 0);
  if ([408, 425, 429].includes(status) || status >= 500) return true;
  if (['AbortError', 'TimeoutError'].includes(String(error?.name || ''))) return true;
  return /fetch failed|network|socket|timed? out|aborted due to timeout|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|Supabase (?:request|[^ ]+ request) failed \((?:408|425|429|5\d\d)\)/iu
    .test(String(error?.message || error || ''));
}

export class SupabaseCircuitOpenError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'SupabaseCircuitOpenError';
    this.code = 'supabase_circuit_open';
    this.retryAfterMs = Number(details.retryAfterMs || 0);
  }
}

export class SupabaseRequestPolicy {
  constructor(options = {}) {
    this.maxConcurrency = positiveInteger(options.maxConcurrency, 3, 8);
    this.waitTimeoutMs = positiveInteger(options.waitTimeoutMs, 30_000);
    this.maxReadAttempts = positiveInteger(options.maxReadAttempts, 3, 5);
    this.baseDelayMs = positiveInteger(options.baseDelayMs, 500);
    this.maxDelayMs = positiveInteger(options.maxDelayMs, 10_000);
    this.failureThreshold = positiveInteger(options.failureThreshold, 5);
    this.cooldownMs = positiveInteger(options.cooldownMs, 60_000);
    this.sleep = options.sleep || wait;
    this.random = options.random || Math.random;
    this.now = options.now || (() => new Date());
    this.stateDir = String(options.stateDir || '').trim();
    this.active = 0;
    this.queue = [];
    this.consecutiveFailures = 0;
    this.openUntil = 0;
    this.halfOpenProbeActive = false;
    this.lastError = '';
    this.lastFailureAt = '';
    this.lastSuccessAt = '';
  }

  state() {
    const nowMs = this.now().getTime();
    return {
      pid: process.pid,
      updated_at: this.now().toISOString(),
      circuit_state: this.openUntil > nowMs
        ? 'open'
        : this.halfOpenProbeActive ? 'half_open' : 'closed',
      open_until: this.openUntil ? new Date(this.openUntil).toISOString() : '',
      consecutive_failures: this.consecutiveFailures,
      active_requests: this.active,
      queued_requests: this.queue.length,
      max_concurrency: this.maxConcurrency,
      last_error: this.lastError,
      last_failure_at: this.lastFailureAt,
      last_success_at: this.lastSuccessAt,
    };
  }

  async persistState() {
    if (!this.stateDir) return;
    try {
      await writeJsonFileAtomic(join(this.stateDir, `request-policy-${process.pid}.json`), this.state());
    } catch {
      // Resource telemetry must never interrupt a durable workflow.
    }
  }

  async acquire() {
    if (this.active < this.maxConcurrency) {
      this.active += 1;
      return;
    }
    await new Promise((resolvePromise, rejectPromise) => {
      const entry = { resolvePromise, rejectPromise, timer: null };
      entry.timer = setTimeout(() => {
        const index = this.queue.indexOf(entry);
        if (index >= 0) this.queue.splice(index, 1);
        const error = new Error('Timed out waiting for the Supabase request concurrency budget.');
        error.code = 'supabase_concurrency_wait_timeout';
        rejectPromise(error);
      }, this.waitTimeoutMs);
      this.queue.push(entry);
    });
  }

  release() {
    const next = this.queue.shift();
    if (next) {
      clearTimeout(next.timer);
      next.resolvePromise();
    } else {
      this.active = Math.max(0, this.active - 1);
    }
  }

  assertCircuitAllows(context = {}) {
    if (context.circuitEligible !== true) return;
    const nowMs = this.now().getTime();
    if (this.openUntil > nowMs) {
      throw new SupabaseCircuitOpenError('Supabase background-read circuit is open.', {
        retryAfterMs: this.openUntil - nowMs,
      });
    }
    if (this.openUntil > 0) {
      if (this.halfOpenProbeActive) {
        throw new SupabaseCircuitOpenError('Supabase background-read circuit is awaiting its half-open probe.');
      }
      this.halfOpenProbeActive = true;
    }
  }

  recordSuccess(context = {}) {
    if (this.openUntil > this.now().getTime() && context.circuitEligible !== true) {
      this.lastSuccessAt = this.now().toISOString();
      return;
    }
    const changed = this.consecutiveFailures > 0 || this.openUntil > 0 || this.halfOpenProbeActive;
    this.consecutiveFailures = 0;
    this.openUntil = 0;
    this.halfOpenProbeActive = false;
    this.lastError = '';
    this.lastSuccessAt = this.now().toISOString();
    if (changed) void this.persistState();
  }

  recordFailure(error, context = {}) {
    this.halfOpenProbeActive = false;
    if (!isTransientSupabaseFailure(error)) return;
    this.consecutiveFailures += 1;
    this.lastError = String(error?.message || error || '').slice(0, 400);
    this.lastFailureAt = this.now().toISOString();
    if (context.circuitEligible === true && this.consecutiveFailures >= this.failureThreshold) {
      this.openUntil = this.now().getTime() + this.cooldownMs;
    }
    void this.persistState();
  }

  retryDelay(error, attempt) {
    const retryAfterMs = Number(error?.retryAfterMs || 0);
    if (retryAfterMs > 0) return Math.min(retryAfterMs, this.maxDelayMs);
    const ceiling = Math.min(this.maxDelayMs, this.baseDelayMs * (2 ** Math.max(0, attempt - 1)));
    return Math.max(1, Math.floor(this.random() * ceiling));
  }

  async run(operation, context = {}) {
    const method = String(context.method || 'GET').toUpperCase();
    const retrySafe = context.disableAutomaticRetry !== true
      && (context.retrySafe === true || ['GET', 'HEAD'].includes(method));
    const maxAttempts = retrySafe ? this.maxReadAttempts : 1;
    this.assertCircuitAllows(context);
    let acquired = false;
    try {
      await this.acquire();
      acquired = true;
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        try {
          const result = await operation({ attempt, maxAttempts });
          this.recordSuccess(context);
          return result;
        } catch (error) {
          const transient = isTransientSupabaseFailure(error);
          if (!transient || attempt >= maxAttempts) {
            this.recordFailure(error, context);
            throw error;
          }
          const delayMs = this.retryDelay(error, attempt);
          context.onRetry?.({ attempt, maxAttempts, delayMs, error });
          await this.sleep(delayMs);
        }
      }
    } finally {
      if (acquired) this.release();
      else this.halfOpenProbeActive = false;
    }
    throw new Error('Supabase request policy exhausted without a result.');
  }
}

export function getSharedSupabaseRequestPolicy(key = 'default', options = {}) {
  const normalizedKey = String(key || 'default');
  if (!sharedPolicies.has(normalizedKey)) {
    sharedPolicies.set(normalizedKey, new SupabaseRequestPolicy(options));
  } else if (options.stateDir && !sharedPolicies.get(normalizedKey).stateDir) {
    sharedPolicies.get(normalizedKey).stateDir = String(options.stateDir);
  }
  return sharedPolicies.get(normalizedKey);
}

export function resetSharedSupabaseRequestPolicies() {
  sharedPolicies.clear();
}
