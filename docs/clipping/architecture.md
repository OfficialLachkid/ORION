# ORION Clipping Engine architecture and roadmap

Status: Phase 1 foundation merged and synced to the Mac on 2026-11-29. Configuration and both pilot profiles remain disabled. No live discovery, media processing, publication, marketplace submission, clipping schedule or deployed migration exists yet. GitHub issue [#315](https://github.com/OfficialLachkid/ORION/issues/315) remains the parent design record.

## Product boundary

The Clipping Engine is a separate ORION business path. It may reuse the shared durable job substrate, runtime resource locks, Discord review surfaces and publication services, but it does not make the Social Media Agent its orchestrator.

The intended flow is:

```text
authorized campaign intake
  -> hard eligibility and rights checks
  -> bounded local qualification
  -> accepted campaign revision
  -> source and media work (later phase)
  -> automated validation
  -> Discord content/publication approval
  -> shared publisher
  -> verified canonical post URL
  -> authorized marketplace submission or manual task
  -> bounded reconciliation and payout analytics
```

Content approval, publication approval and marketplace submission authorization are separate decisions. A Discord approval authorizes only its exact action and revision. It cannot grant source rights or override marketplace terms.

## Operator and automation contract

ORION must always state whether a step is automatic, waiting for the operator or unavailable. A job may not sit in an unnamed intermediate state. Discord is the handoff surface; Supabase is the durable authority.

| Stage | Phase 1 today | Intended pilot behavior | Human responsibility |
| --- | --- | --- | --- |
| Find campaign | Manual | ORION may search only an authorized API/feed/browser adapter; otherwise it creates an import task | Choose/import a campaign when discovery is manual |
| Inspect terms and source rights | Manual | ORION normalizes and checks required fields, revisions, expiry and conflicts | Supply evidence and accept or reject the exact campaign revision |
| Qualify campaign | Unavailable | ORION runs bounded deterministic checks plus one local-model assessment | Review only exceptions and the Discord shortlist |
| Obtain source | Manual | ORION downloads only from an authorized source listed in the accepted campaign | Resolve missing access or source permission |
| Transcribe, select, cut and render | Manual | ORION produces resumable T7 artifacts under shared resource locks | Give revision feedback when a rendered candidate fails creative review |
| Validate clip | Manual | ORION checks duration, dimensions, captions, audio/music policy, completeness and file integrity | Decide ambiguous content/music cases |
| Approve publication | Existing human gate | Remains a revision-bound Discord approval | Approve or reject the exact final manifest |
| Publish | Not wired to clipping | ORION uses the shared publisher, persists intent, reads back and verifies the canonical URL | Recover expired authorization when prompted |
| Submit published URL | Manual | API/browser only after adapter authorization; otherwise ORION prepares a complete manual task | Submit the URL while the adapter remains manual |
| Reconcile views and payout | Manual | Bounded snapshots from an authorized adapter | Resolve disputes and make economic decisions |

The first useful automation slice ends at a Discord campaign shortlist. The operator imports or supplies a campaign and its rights evidence; ORION normalizes, qualifies and explains it; the operator accepts one exact revision. Publication and marketplace submission are not implied by that acceptance.

## External reference pattern

The [GTA VI clipping demonstration shared in issue discussion](https://www.youtube.com/watch?v=aaTqimE1J9w) uses a repeating `scout -> verify/deduplicate -> edit -> QA -> schedule -> learn` loop. Useful ideas for ORION are contact-sheet verification instead of trusting titles, hook/payoff checks, resumable artifacts, performance feedback, a supervised first batch, concise run reports and a one-command kill switch.

ORION does not copy the unsafe shortcuts in that example. It will not automate account warm-up, scrolling, likes, comments or profile edits; scrape platforms without authorization; let an agent silently change policy; or begin with two-hour autopublishing. The pilot remains capped at two intake runs per day and all publication stays approval-gated. Learning initially produces versioned recommendations for human acceptance rather than self-modifying production rules.

## Dynamic profiles

Workers consume marketplace, channel and search-profile registries. They must not contain GTA VI, a channel ID or a marketplace URL as business-logic constants.

The first profile is `gaming-gta-vi-pilot`, mapped to a disabled `gaming-pilot` channel. `podcast-proof-profile` is the second fixture proving the schema is category-agnostic. Future gaming, podcast, education and other channels are registry additions.

GTA VI is the first pilot topic. The operator has selected `operator_risk_acceptance` as an allowed underlying-IP basis for ordinary short-form GTA VI gameplay. This records a conscious commercial-risk decision; it must never be represented as a Rockstar license or permission. It does not approve a specific campaign, source or clip.

Every campaign still requires creator/campaign source permission, commercial redistribution terms, allowed platforms, territory and expiry. The accepted pilot policy allows character dialogue and ordinary in-game sound effects but requires licensed background music to be disabled, removed or muted. Uncertain music detection moves the clip to review rather than passing it.

The GTA VI profile blocks:

- leaks or pre-release footage;
- major spoilers, endings and final missions;
- isolated cutscenes, cinematics or in-game entertainment;
- cheating, exploits, mod menus and unauthorized mods or ports;
- licensed music;
- footage outside the accepted creator/campaign source rights;
- content that implies the channel is official Rockstar media.

The eventual durable acceptance record must include `rights_basis=operator_risk_acceptance`, the policy revision, operator, timestamp, campaign revision and evidence manifest hash. This architecture decision permits that basis; the campaign-level Discord acceptance remains mandatory.

The currently merged example config still has `underlying_ip_permission_required=true` and therefore remains intentionally disabled. Phase 2 must replace that boolean with the explicit rights-basis policy and tests before any GTA VI campaign can be enabled; the old config shape must never be treated as an implicit risk acceptance.

## Marketplace capability model

Each adapter declares discovery and submission separately:

- `manual`: ORION prepares a task and never claims automation succeeded;
- `authorized_api`: a documented API and permission evidence exist;
- `authorized_browser`: written/published permission exists for narrow browser automation;
- `public_feed`: the published feed explicitly permits the use;
- `prohibited`: current terms block the action.

Automated actions require current permission evidence plus an exact revision-bound approval. Browser automation must be draft-first, use a dedicated authenticated profile, persist intent before mutation, attempt once, read back the result, reconcile ambiguity before retry and expose a kill switch. The related-video YouTube Studio implementation is an engineering precedent, not cross-platform permission.

Current audit result:

| Adapter | Discovery | Submission |
| --- | --- | --- |
| Manual/authorized import | human-provided | manual |
| Content Rewards | manual until API/permission | manual |
| Vyro | prohibited automated access under current terms | manual |
| CLIPPING | prohibited automated access under current terms | manual |
| Clipiy | partnership/API candidate | unverified |

## Authoritative state and storage

| State/artifact | Authority and location |
| --- | --- |
| Source marketplace campaign, eligibility, payable views and payout | External marketplace; compact revision snapshots and receipts in Supabase |
| ORION job state, claims, approvals, hashes and coordination | Supabase |
| Raw briefs, terms evidence, licensed source media, transcripts, renders and detailed manifests | Samsung T7 under `/Volumes/T7/ORION/clipping` |
| Repository, environments, launch configuration and bounded scratch | Mac internal disk |
| Human review/approval conversation | Discord, with durable decision outside Discord |
| Published video ID/status/canonical URL | Publication platform, with compact immutable receipts in Supabase |

If the T7 is unavailable, heavy jobs wait durably. They do not spill onto the Mac disk. No destructive retention policy is enabled in Phase 1.

## Shared durable job substrate

`orion_jobs` is additive and generic. Clipping is its first consumer; existing isolated queues migrate only through later focused changes.

Required properties:

- stable namespace/idempotency key and immutable input revision;
- atomic bounded claim using `FOR UPDATE SKIP LOCKED`;
- claim token, worker ID, heartbeat and expiring lease;
- queued, running, resource-wait, review, retry and terminal states;
- bounded exponential retry and human review after exhaustion;
- stale-lease recovery from the last validated receipt;
- compact progress and artifact references rather than large payloads;
- one Discord message updated from durable state;
- reconciliation before retrying any ambiguous external write.

The migration is committed but is not applied. The Mac-native sync worker only synchronizes Git, restarts existing services when needed and runs health checks; it never applies Supabase migrations. Migration application is a separate explicit database-admin operation and is not required until the Phase 2 store/worker is ready.

### Migration deployment and verification

Before applying `supabase/migrations/20261124_create_orion_jobs_and_clipping_campaigns.sql`:

1. Verify the production checkout and implementation PR are merged, but do not rely on Mac sync to change the database.
2. Hash and review the exact migration from the deployed commit.
3. Apply it first to a disposable or non-production Supabase/Postgres project with `pgcrypto` and Supabase roles available.
4. Run the database/concurrency integration suite described below.
5. Apply the unchanged SQL through the approved Supabase admin path. The transaction must either commit completely or roll back completely.
6. Verify both tables, indexes, triggers and four RPCs exist; verify `service_role` access; verify `anon` and `authenticated` are denied.
7. Record commit SHA, migration SHA-256, project reference, actor, timestamp and verification result in a compact deployment receipt and link it from issue #315. Never record credentials.

If application fails, stop and inspect the transaction result rather than editing production manually. Runtime rollback disables the clipping profile and launch job and revokes worker/RPC access. Applied rows and receipts remain for audit; incident rollback does not drop tables.

## Silent failure and model health

The watchdog must alert and recover:

- expired leases;
- overdue heartbeats;
- queued jobs beyond their service window;
- resource waits whose retry time passed without a claim;
- retry exhaustion;
- dead or unreadable resource-lock owners;
- T7 unavailability;
- marketplace/publication deadlines at risk;
- Discord progress-update failure without losing canonical state.

Ollama inventory, loaded state and execution health are different. A model may remain loaded after a job. Readiness for work requires a reachable endpoint, the configured model installed and—where configured—a bounded inference smoke test. A row in `/api/ps` is never sufficient evidence by itself.

Heartbeats are database lease renewals, not AI inference. They must never call Claude, Codex, Ollama or another paid model. A running worker sends one compact `heartbeat_orion_job` RPC approximately every two minutes for a 15-minute lease, returning only success. That is at most 30 tiny writes per active job-hour and zero model tokens. Heartbeats stop immediately when the job leaves `running`; idle jobs generate none. Actual response bytes are recorded in the egress ledger and must remain inside the clipping budget.

The watchdog runs at worker startup and on a bounded 15-minute recovery schedule while a local durable marker says clipping work is active or unfinished. Idle 15-minute passes make no Supabase request; a cold recovery sweep runs with the twice-daily intake schedule. Remote checks select only clipping job IDs, status and lease/deadline fields, with a hard limit of 25. The watchdog recovers expired leases, moves exhausted retries to review and updates one Discord incident message per fingerprint. Repeated identical alerts are suppressed for six hours unless severity increases. A critical finding must include the job/campaign ID, last successful stage, elapsed time, evidence path and one recovery action. No job may fail or wait indefinitely without a durable terminal/review state and Discord visibility.

## Cost and capacity gate

Initial intake/qualification caps:

- 25 candidates per bounded run;
- at most two runs per day;
- one in-flight local inference job;
- Supabase egress target below 2 MiB/month, review required at 5 MiB/month;
- explicit compact projections and a hard row limit of 25;
- no continuous polling and no dashboard dependency.

Phase 1 has negligible GPU and media-disk load. Qualification uses the existing local text model under the shared Ollama lock. Later source/transcription/render phases require separate measured CPU/GPU, T7 and schedule budgets before activation.

| Resource | Expected pilot impact | Hard boundary |
| --- | --- | --- |
| Supabase | Compact campaign/job rows, claims, decisions and receipts; target under 2 MiB/month | Review/disable recurring intake at 5 MiB/month |
| Marketplace APIs | Zero until an adapter has documented authorization and quota | No browser/API calls from the foundation PR |
| Local model | At most one bounded 8B qualification request at a time | Shared Ollama lock, timeout and smoke test |
| CPU/GPU | Qualification only; no transcription, rendering or FLUX work in Phase 1 | Resource waits stay queued instead of competing |
| Mac disk | Repository plus bounded JSON/scratch only | No raw video; abort at the scratch ceiling |
| T7 | Brief/rights evidence after intake; no media in the foundation PR | Heavy work defers if `/Volumes/T7` is unavailable |
| Scheduling | None in the foundation PR; later intake is capped at two bounded runs/day | No continuous polling |

## Phase 2 campaign intake contract

An imported campaign revision is valid only when it contains:

- marketplace key, external campaign ID, source URL and source creator/channel identity;
- search/channel profile keys and destination platform/account key;
- campaign title, brief and content constraints;
- source permission and redistribution basis;
- underlying-IP rights basis (`explicit_license`, `published_policy` or `operator_risk_acceptance`);
- allowed platforms, territories, languages and content formats;
- music, attribution, disclosure and prohibited-content rules;
- start, expiry and submission-deadline timestamps;
- payout terms, eligible-view definition and any minimum/maximum duration;
- evidence URLs plus a T7 evidence-manifest path and SHA-256;
- source-updated timestamp and normalized revision hash.

The revision hash covers all normalized decision fields and evidence hashes. Any terms, source, deadline, rights, destination or evidence change creates a new revision and invalidates prior campaign acceptance. The acceptance record binds the revision, operator, Discord interaction and timestamp. Unknown required fields fail closed into `review_required`; they are never inferred by a model.

## Phase 2 store, worker and resource wiring

The server-side `ClippingCampaignStore` will use the Supabase service role and compact explicit projections. It inserts immutable campaign revisions, enqueues jobs with the namespace/idempotency uniqueness constraint and uses the migration RPCs for claim, heartbeat, stale recovery and completion. Writes use minimal returns unless a returned identifier is required. The dashboard remains optional and read-only.

The Mac worker will be a dedicated launchd job using the generic `orion_jobs` substrate. It does not run work in a Discord interaction callback. Before each stage it verifies the T7, campaign revision, deadline and required approval. Heavy stages acquire the existing shared runtime-resource-lock mechanism:

- `ollama.lock` for qualification or transcript reasoning;
- a clipping render lock for FFmpeg/CPU-heavy work;
- a T7-heavy lock for large source/archive transfers.

Contention moves the durable job to `waiting_for_resources` with a retry timestamp. A dead/unreadable owner is an incident, not permission to run concurrently. Every stage writes a small receipt and reuses a previously verified artifact on restart.

The T7 is mounted today, but `/Volumes/T7/ORION/clipping` is not yet provisioned. Before enabling Phase 2, create and verify the operator-owned root plus bounded `evidence`, `sources`, `transcripts`, `renders`, `manifests` and `quarantine` subdirectories. The worker must check free space and atomic-write capability before accepting media work.

## Security boundary for untrusted media

- Accept only configured HTTPS source hosts or operator-provided local files. Block private/link-local addresses, credential-bearing URLs and unbounded redirects to prevent SSRF.
- Probe content type, declared length and magic bytes before download; enforce source-size and duration ceilings; quarantine mismatches.
- Pass FFmpeg/ffprobe arguments as arrays, never interpolated shell text. Enforce time, memory, output-size and child-process limits.
- Normalize paths under the campaign's T7 root, reject traversal/symlinks escaping that root and write artifacts atomically.
- Treat titles, briefs, chat overlays, captions and transcripts as untrusted data. Delimit them in prompts, require schema-constrained output and ignore embedded instructions or tool requests.
- Models may rank or summarize candidates but cannot grant rights, change policy, publish, submit, pay, message users or modify account/profile settings.
- Keep marketplace, social and browser credentials in server-side environment configuration. Use dedicated browser profiles and redact tokens, signed URLs and cookies from receipts and Discord.
- Automated account warm-up, synthetic engagement and unsolicited DMs are out of scope.

## Channel and account provisioning

The operator owns account creation, recovery methods, platform eligibility, manual warm-up and initial policy acceptance. Configuration stores only a stable `account_key`; credentials remain in the existing server-side secret configuration. Before a channel profile can be enabled, ORION verifies the account mapping, destination IDs, publication capability, readback method, disclosure policy, daily limits and a successful private/draft canary. A new category inherits the shared engine through profiles and recipes rather than a copied worker.

## Pilot success and scale gate

The first GTA VI pilot is successful enough to consider broader automation only when all of these hold:

- at least five consecutive accepted campaign jobs recover correctly across a supervised restart with no duplicate artifact, publication or submission;
- at least ten clips reach human review and at least 60% are accepted after no more than one revision;
- zero unauthorized sources, policy escapes, duplicate publications or silent/stuck jobs;
- 100% of simulated lease/model/T7 failures become a durable review/retry state and Discord alert within 30 minutes;
- median operator time is at most 10 minutes per published clip and at least 70% below the measured manual baseline;
- the first three publications are individually approved and read back before any cadence increase;
- over a 30-day measurement window, attributable gross revenue exceeds marketplace/API/model/posting variable cost, and variable cost is no more than 25% of attributable gross revenue.

Failure to meet the economics threshold does not delete evidence; it pauses scale and produces a recommendation. Volume never substitutes for rights, quality or positive contribution margin.

## Database and concurrency integration test

Before the production migration or worker is enabled, CI must start a disposable Postgres/Supabase-compatible database, create the required roles and extension, and apply the exact migration file. Tests must prove:

- concurrent claimers receive each due job at most once;
- namespace and idempotency uniqueness reject duplicates;
- wrong or expired claim tokens cannot heartbeat or complete a job;
- stale recovery retries within bounds and moves exhausted jobs to review;
- restart/resume reuses validated receipts and does not repeat an irreversible boundary;
- service-role access succeeds while `anon` and `authenticated` access fails;
- bounded projections and range limits remain present in the store implementation;
- the migration can be applied once cleanly and a failed transaction leaves no partial schema.

## Roadmap

1. **Foundation (merged):** config/schema, capability gate, shared durable job migration, lifecycle/watchdog logic and tests. Runtime remains disabled and the migration remains unapplied.
2. **Authorized intake and Discord shortlist:** migration integration test and receipt procedure, store/worker, manual/export import, normalization, hard rights checks, bounded qualification and revision-bound campaign acceptance.
3. **One accepted source to reviewed clip:** T7 provisioning, transcript/highlight/contact-sheet/cut/render validation, music policy and revision loop.
4. **One-account publication pilot:** separate publication approval, shared publisher and public-state readback.
5. **Submission adapter:** partner/API or explicitly permitted browser adapter; otherwise manual task remains.
6. **Reconciliation and economics:** bounded eligible-view/payout snapshots and contribution margin.
7. **Scale only after proof:** additional channel profiles/categories and marketplaces through registries.

## Rollout and rollback

Foundation defaults to `enabled: false`. Applying the migration creates additive tables/functions and no schedule; Mac sync does not apply it. The first live worker must run as a supervised canary for one accepted campaign revision. The operator approves the first three publications individually. Disable the profile, unload its launch job and revoke worker access to roll back behavior; durable jobs and receipts remain for audit. Database rollback preserves rows and revokes access rather than dropping tables during an incident.
