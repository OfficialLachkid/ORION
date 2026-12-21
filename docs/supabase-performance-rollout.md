# Supabase performance rollout

This rollout preserves Supabase as durable truth. Local/T7 files are rebuildable caches and telemetry only; they never replace publication state, approvals, analytics snapshots, or recovery receipts.

## Implemented priority order

1. Terminal social-publication lifecycle scans use a versioned incremental catalog with a five-minute overlap and a bounded 24-hour full rebuild. Active due publications remain uncached and authoritative.
2. YouTube related-video and analytics publication catalogs update incrementally. Stable video metadata is fetched only when missing, with a 24-hour rebuild. Missing or corrupt cache state causes a bounded Supabase rebuild; a transient database outage may use an existing stale catalog for background analysis only.
3. Publication PATCH behavior remains backward compatible. Callers with an authoritative current row can skip an exact no-op and opt into `return=minimal`; claims, clipping decisions, and other compare-and-set transitions retain representation responses.
4. Analytics snapshots are upserted in idempotent chunks of 50 with `return=minimal`. A failed batch is isolated to individual rows, preserving partial progress and restart recovery.
5. Index or infrastructure changes are deferred until the 48-hour observation window completes.

## First-window follow-up hardening

The first equal-length post-deployment sample exposed two callers that were not covered by the original catalog rollout:

- normal YouTube scheduling recalculated related-video metadata once per scheduled row, reloading the complete channel catalog and analytics each time;
- the TikTok executor constructed its store directly and therefore did not receive the shared incremental terminal-lifecycle cache directory.

Normal scheduling now lazily loads one channel-scoped related-video catalog and one analytics map per process, updates that context in memory as rows are handled, and uses exact change detection with `return=minimal` for related-video planning writes. TikTok now uses the same social-publication store factory as Instagram and Facebook. No durable state moved out of Supabase; the catalogs remain rebuildable T7/Mac caches with a 24-hour bounded rebuild.

YouTube reconciliation also no longer converts one `videos.list` miss into durable deletion. The first miss records compact evidence while preserving the remote ID and URL. A second miss at least 15 minutes later is required before deletion. A successful readback clears the pending observation. This protects downstream Instagram, TikTok, and Facebook lifecycle state from a transient empty YouTube response.

Verified false deletions can be repaired only from an explicit ID list. The command is dry-run by default, rechecks every remote ID through the authenticated YouTube API, restores only videos that read back as public, and resolves affected child lifecycle flags through the existing reconciler:

```bash
npm run product-video:repair-youtube-false-missing -- \
  --channel poke-quizz-youtube \
  --publication-ids publication-a1b2c3,publication-d4e5f6

# Repeat with mutation enabled only after reviewing the dry-run output.
npm run product-video:repair-youtube-false-missing -- \
  --channel poke-quizz-youtube \
  --publication-ids publication-a1b2c3,publication-d4e5f6 \
  --apply true
```

## Shared resource protection

- The shared Supabase request policy bounds each process to three concurrent requests.
- Safe reads use bounded Retry-After-aware exponential jitter. Mutations are not retried unless the caller explicitly marks an idempotent upsert.
- The circuit applies only to rebuildable background/history reads. Durable publication transitions and reconciliation writes are never silently reported as successful or discarded by the circuit.
- The existing egress ledger now records latency, attempts, outcome, error class, and circuit state.
- The existing Discord health monitor reads local request/circuit telemetry. It keeps its two-check alert and recovery suppression and posts through the existing `#alerts` route. It does not query an already stressed database.
- Existing launch schedules and `runtime-resource-lock` remain the cross-process bulk-job coordination mechanism. A second queue, daemon, or alert sender was intentionally not added.

## Baseline and 48-hour gate

The pre-change audit found cumulative statistics whose reset timestamps predated the incident, so cumulative totals must not be attributed to one worker. The post-restart sample was approximately 34.7 MB / 14.4 hours (roughly 50-60 MB/day), with delivered lifecycle history, publication catalogs, and repeated video hydration as the largest measured product-video reads. Publication updates were also a major WAL source, and the related-video candidate query had measurable temporary writes.

Capture read-only snapshots with [supabase-performance-snapshot.sql](diagnostics/supabase-performance-snapshot.sql) immediately before deployment and at +1h, +24h, and +48h. Record each statistics reset timestamp. If PostgreSQL restarts or a reset timestamp changes, close that segment and establish a new baseline; never compare across resets.

Summarize local request traffic for the exact same windows:

```bash
node scripts/summarize-supabase-egress.mjs \
  --from 2026-12-17T12:00:00Z \
  --to 2026-12-19T12:00:00Z
```

Compare:

- requests, rows, wire bytes, retries, errors, and p50/p95 latency by job/query class;
- `pg_stat_statements` calls, rows, execution time, temporary blocks, and WAL bytes for affected query IDs;
- `pg_stat_database`, `pg_stat_wal`, table updates/HOT updates/dead tuples, and long transactions;
- Supabase dashboard memory commitment, swap, CPU, Disk I/O/IOPS, and connections at matching timestamps;
- workload-normalized counts per publication and analytics snapshot.

Functional canaries during the window must include exact-time publication and reconciliation, Instagram Reel and Story, TikTok, weekly and on-demand analytics digests, dashboard reads, and clipping lease/recovery. Require zero duplicate publications, no missed durable transition, no cache corruption, and no digest falsely marked complete.

Do not recommend indexes, a paid database tier, or a new service until the full 48-hour deltas are available.

## Reconciliation-efficiency follow-up

The exact post-rollout ledger showed that YouTube reconciliation remained the dominant request and WAL path. The follow-up keeps the same external behavior while narrowing the work:

- scheduled times compare as epoch milliseconds, so equivalent PostgreSQL and ISO serializations do not cause false `youtube_publish_time_changed` writes;
- selected compact rows hydrate in one batch and state writes use exact no-op detection plus `return=minimal` when no returned database representation is consumed;
- compact YouTube comment snapshots preserve retry reason, attempts, pending time, variant, error and remote comment fields;
- the +5/+15 passes inspect only near-term scheduled, recent published, missing-confirmation and retry-relevant rows;
- a separate LaunchAgent performs a rotating, bounded 25-row-per-channel visibility/deletion audit daily at 06:30 local time;
- related-video catalogs and latest analytics remain incremental, while recovery rebuilds move from daily to every seven days;
- Discord review cards store a deterministic visible-payload fingerprint. Unchanged cards skip edits for 24 hours, then perform one existence-verifying edit; routing changes and 404 recreation remain fail-safe and durable.

Supabase remains authoritative for publication, approval, comment, playlist and recovery state. Local/T7 catalogs and analytics maps are rebuildable. Discord fingerprints are compact durable optimization receipts; losing one only causes a safe card refresh.
