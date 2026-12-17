#!/usr/bin/env node

import { readdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadRuntimeConfig } from '../services/lib/runtime-config.mjs';

function optionValue(name, fallback = '') {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] || fallback : fallback;
}

function percentile(values, ratio) {
  const sorted = values.filter(Number.isFinite).sort((left, right) => left - right);
  if (sorted.length === 0) return 0;
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * ratio))];
}

export function summarizeSupabaseEgressRows(rows = []) {
  const groups = new Map();
  for (const row of rows) {
    const key = `${row.job || 'unknown'}::${row.query_class || 'unspecified'}`;
    const group = groups.get(key) || {
      job: row.job || 'unknown',
      query_class: row.query_class || 'unspecified',
      requests: 0,
      rows_returned: 0,
      wire_bytes: 0,
      errors: 0,
      retries: 0,
      durations: [],
    };
    group.requests += 1;
    group.rows_returned += Number(row.rows_returned || 0);
    group.wire_bytes += Number(row.wire_bytes || 0);
    if (row.outcome === 'error' || row.outcome === 'network_error' || Number(row.status || 0) >= 400) group.errors += 1;
    if (Number(row.attempt || 1) > 1) group.retries += 1;
    if (Number.isFinite(Number(row.duration_ms))) group.durations.push(Number(row.duration_ms));
    groups.set(key, group);
  }
  return [...groups.values()].map(({ durations, ...group }) => ({
    ...group,
    p50_duration_ms: percentile(durations, 0.50),
    p95_duration_ms: percentile(durations, 0.95),
  })).sort((left, right) => right.wire_bytes - left.wire_bytes);
}

export async function loadSupabaseEgressRows({ ledgerDir, from, to }) {
  const fromMs = new Date(from).getTime();
  const toMs = new Date(to).getTime();
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || fromMs >= toMs) {
    throw new Error('Provide a valid --from and --to ISO range where from < to.');
  }
  const names = (await readdir(ledgerDir)).filter((name) => name.endsWith('.jsonl')).sort();
  const rows = [];
  for (const name of names) {
    const content = await readFile(resolve(ledgerDir, name), 'utf8');
    for (const line of content.split(/\r?\n/u)) {
      if (!line.trim()) continue;
      try {
        const row = JSON.parse(line);
        const timestamp = new Date(row.timestamp).getTime();
        if (timestamp >= fromMs && timestamp < toMs) rows.push(row);
      } catch {
        // Ignore a torn final telemetry line.
      }
    }
  }
  return rows;
}

async function main() {
  const config = loadRuntimeConfig();
  const ledgerDir = optionValue('--ledger-dir', config.runtimePaths.supabaseEgressLedgerDir);
  const from = optionValue('--from');
  const to = optionValue('--to');
  if (!ledgerDir || !from || !to || process.argv.includes('--help')) {
    process.stdout.write('Usage: node scripts/summarize-supabase-egress.mjs --from <ISO> --to <ISO> [--ledger-dir <path>]\n');
    return;
  }
  const rows = await loadSupabaseEgressRows({ ledgerDir, from, to });
  process.stdout.write(`${JSON.stringify({
    from,
    to,
    ledger_dir: ledgerDir,
    request_count: rows.length,
    groups: summarizeSupabaseEgressRows(rows),
  }, null, 2)}\n`);
}

if (resolve(process.argv[1] || '') === resolve(fileURLToPath(import.meta.url))) {
  main().catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
