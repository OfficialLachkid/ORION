import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

async function readJsonFiles(directory) {
  if (!directory) return [];
  try {
    const names = (await readdir(directory)).filter((name) => name.endsWith('.json'));
    const rows = await Promise.all(names.map(async (name) => {
      try {
        return JSON.parse(await readFile(join(directory, name), 'utf8'));
      } catch {
        return null;
      }
    }));
    return rows.filter(Boolean);
  } catch {
    return [];
  }
}

async function readRecentLedger(ledgerDir, now, windowMs) {
  if (!ledgerDir) return [];
  const dayKeys = new Set([
    now.toISOString().slice(0, 10),
    new Date(now.getTime() - windowMs).toISOString().slice(0, 10),
  ]);
  const rows = [];
  for (const day of dayKeys) {
    try {
      const content = await readFile(join(ledgerDir, `${day}.jsonl`), 'utf8');
      for (const line of content.split(/\r?\n/u)) {
        if (!line.trim()) continue;
        try {
          const row = JSON.parse(line);
          const timestamp = new Date(row.timestamp).getTime();
          if (Number.isFinite(timestamp) && timestamp >= now.getTime() - windowMs) rows.push(row);
        } catch {
          // Ignore a torn final telemetry line; telemetry never controls durable work.
        }
      }
    } catch {
      // Missing telemetry means no local evidence, not a production failure.
    }
  }
  return rows;
}

function percentile(values, ratio) {
  const sorted = values.filter(Number.isFinite).sort((left, right) => left - right);
  if (sorted.length === 0) return 0;
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * ratio))];
}

export async function inspectSupabaseResourceHealth(options = {}) {
  const now = options.now instanceof Date ? options.now : new Date(options.now || Date.now());
  const windowMinutes = Math.max(5, Number(options.windowMinutes || 30));
  const windowMs = windowMinutes * 60 * 1000;
  const [states, ledgerRows] = await Promise.all([
    readJsonFiles(options.stateDir),
    readRecentLedger(options.ledgerDir, now, windowMs),
  ]);
  const currentStates = states.filter((state) => {
    const updatedAt = new Date(state?.updated_at || 0).getTime();
    return Number.isFinite(updatedAt) && updatedAt >= now.getTime() - (2 * windowMs);
  });
  const openStates = currentStates.filter((state) => (
    state?.circuit_state === 'open'
    && new Date(state?.open_until || 0).getTime() > now.getTime()
  ));
  const recentOpenStates = currentStates.filter((state) => state?.circuit_state === 'open');
  const requestCount = ledgerRows.length;
  const errorCount = ledgerRows.filter((row) => (
    row.outcome === 'network_error'
    || row.outcome === 'error'
    || Number(row.status || 0) >= 400
  )).length;
  const retryCount = ledgerRows.filter((row) => Number(row.attempt || 1) > 1).length;
  const errorRate = requestCount > 0 ? errorCount / requestCount : 0;
  const p95DurationMs = percentile(ledgerRows.map((row) => Number(row.duration_ms)), 0.95);
  const queuedRequests = currentStates.reduce((total, state) => total + Number(state.queued_requests || 0), 0);
  const bytes = ledgerRows.reduce((total, row) => total + Number(row.wire_bytes || 0), 0);

  let severity = 'healthy';
  let state = 'normal';
  if (openStates.length > 0) {
    severity = 'critical';
    state = 'circuit_open';
  } else if (requestCount >= 10 && errorRate >= 0.25) {
    severity = 'critical';
    state = 'elevated_errors';
  } else if (recentOpenStates.length > 0 || (requestCount >= 10 && errorRate >= 0.10) || retryCount >= 5 || queuedRequests > 0 || p95DurationMs >= 5_000) {
    severity = 'warning';
    state = recentOpenStates.length > 0
      ? 'recent_circuit_open'
      : p95DurationMs >= 5_000 ? 'slow_requests' : 'request_pressure';
  }
  return {
    action: 'supabase_request_pressure',
    label: 'Supabase request pressure',
    severity,
    state,
    summary: severity === 'healthy'
      ? `Supabase request pressure is normal over the last ${windowMinutes} minutes.`
      : `Supabase request pressure is ${state.replaceAll('_', ' ')} over the last ${windowMinutes} minutes.`,
    details: [
      `Requests: ${requestCount}; errors: ${errorCount}; retries: ${retryCount}`,
      `Error rate: ${(errorRate * 100).toFixed(1)}%; p95 latency: ${Math.round(p95DurationMs)} ms`,
      `Wire bytes: ${bytes}; queued requests: ${queuedRequests}; open circuits: ${openStates.length}`,
      'Remote database memory and swap remain Supabase-dashboard measurements; this check does not query the stressed database.',
    ],
    recoveryCommand: severity === 'healthy'
      ? ''
      : 'node services/discord-bot/index.mjs --health-monitor --dry-run',
    metrics: {
      request_count: requestCount,
      error_count: errorCount,
      retry_count: retryCount,
      error_rate: errorRate,
      p95_duration_ms: p95DurationMs,
      wire_bytes: bytes,
      queued_requests: queuedRequests,
      open_circuits: openStates.length,
    },
  };
}
