# ORION Clipping Engine architecture and roadmap

Status: Campaign discovery, ranked multi-candidate inspection queuing, standing-authorized join-for-inspection, exact acceptance, T7 source intake, local clip benchmarking, caption correction, unlisted YouTube review transport and exact Discord decisions are implemented while all production switches and schedules remain disabled. One explicit supervised cycle can now continue through discovery, safe pre-mutation join recovery, join, intake and qualification until it produces one acceptance card or exhausts its bounded useful work. Every Content Rewards browser entry shares one Mac-local lock, and deterministic rejection reasons remain in durable job output/receipts. Content Rewards publication/submission supports either the already-reviewed YouTube upload or one exact Instagram Reels destination through the shared Instagram Graph publisher. Both paths persist intent, verify the canonical public URL, submit only that URL and stop on ambiguity. A YouTube review upload outside the campaign destination set is an explicit operator-risk exception: it stays unlisted during review, is never submitted as the campaign post and, for an Instagram-only manifest, is deleted only after the Instagram publication and marketplace submission are both verified. The permanent `produce_clip` worker, accepted-campaign-to-source handoff, active-speaker/gameplay-subject tracking, multi-destination fan-out and scheduling remain unwired. GitHub issue [#315](https://github.com/OfficialLachkid/ORION/issues/315) remains the parent design record.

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
| Find campaign | `campaign-cycle`; explicit supervised execution, no schedule | ORION performs one broad bounded marketplace scan, routes candidates into all matching niche/channel profiles and continues typed join/intake/qualification work until one acceptance card is ready or useful work is exhausted | Invoke a supervised cycle until the end-to-end workflow is proven |
| Join to reveal hidden terms | Durable autonomous worker, disabled | Under the versioned standing authorization, ORION may join only an explicitly `open` campaign after deterministic public-card prequalification; local-model output is advisory and every mutation has intent, one attempt and readback | Re-authenticate or review ambiguous UI/results; handle application-only/private campaigns; no per-campaign open-join approval |
| Inspect terms and source rights | Durable autonomous worker, disabled | A verified join enqueues one idempotent intake job per matched profile; the intake worker normalizes and stores the exact revision, then enqueues qualification | Resolve inaccessible or ambiguous evidence |
| Qualify campaign | Supervised one-job command | `qualify-once --post-to-discord` claims one job, runs bounded deterministic and local-model checks and posts one card | Accept or reject the exact revision in `#clipping` |
| Obtain source | Manual | ORION downloads only from an authorized source listed in the accepted campaign | Resolve missing access or source permission |
| Transcribe, select, cut and render | Disabled explicit benchmark; no worker | ORION produces resumable T7 artifacts under shared resource locks | Supply a rights-cleared benchmark source and give revision feedback; do not treat a benchmark as publishable |
| Validate clip | Disabled explicit benchmark; deterministic QA is implemented | ORION checks duration, dimensions, codecs, audio presence, black/frozen/silent intervals and file integrity | Decide creative quality, composition and ambiguous content/music cases |
| Approve publication | Existing human gate | Remains a revision-bound Discord approval | Approve or reject the exact final manifest |
| Publish | YouTube and Instagram paths implemented, disabled | One exact approval uses the shared publisher, persists intent, reads back and verifies the destination URL | Recover expired authorization when prompted |
| Submit published URL | Content Rewards adapter implemented, disabled | After publication readback, ORION submits the exact verified destination URL and reconciles ambiguity before any retry | Resolve ambiguous submission outcomes or use the prepared manual fallback |
| Reconcile views and payout | Manual | Bounded snapshots from an authorized adapter | Resolve disputes and make economic decisions |

The first useful automation slice ends at a Discord campaign shortlist. ORION may discover and join a prequalified campaign to reveal its hidden terms without another operator click. This authority comes from a versioned operator policy, not from the model: the model may rank a candidate but cannot authorize the external mutation. ORION then normalizes, qualifies and explains the full campaign; the operator's only campaign-level gate is accepting or rejecting that exact revision. Publication and marketplace submission are not implied by that acceptance.

## External reference pattern

The [GTA VI clipping demonstration shared in issue discussion](https://www.youtube.com/watch?v=aaTqimE1J9w) uses a repeating `scout -> verify/deduplicate -> edit -> QA -> schedule -> learn` loop. Useful ideas for ORION are contact-sheet verification instead of trusting titles, hook/payoff checks, resumable artifacts, performance feedback, a supervised first batch, concise run reports and a one-command kill switch.

ORION does not copy the unsafe shortcuts in that example. It will not automate account warm-up, likes, comments or profile edits; scrape platforms without authorization; let an agent silently change policy; or begin with autopublishing. Marketplace page scrolling is allowed only inside the bounded discovery adapter. All publication stays approval-gated. Learning initially produces versioned recommendations for human acceptance rather than self-modifying production rules.

## Dynamic profiles

Workers consume marketplace, channel and search-profile registries. They must not contain GTA VI, a channel ID or a marketplace URL as business-logic constants. Discovery is marketplace-wide first: one public scan is deduplicated and routed to every matching search profile. Routing uses the card text plus the marketplace's own collection label/URL; this allows an opaque title such as “Turning GTA Characters Into Cash” to inherit verifiable `GTA 6 campaigns` context without asking a model to invent the niche. A profile may define `preferred_terms` as a soft, configurable trend signal. Matching one improves inspection order but is never required for the category route, never bypasses rights or economics checks and may be changed without worker code. The initial gaming profile therefore routes broad gaming evidence while GTA VI receives the current preference boost. A change in preference match is part of the compact card fingerprint so a newly relevant cached campaign becomes eligible for reinspection. Deterministic public-card scoring requires a niche route plus visible campaign evidence such as economics, destinations, source material, timing or performance history before inspection join. The local model evaluates only routed survivors in bounded batches and may improve ordering, but a weak or malformed model opinion cannot veto or authorize a join. This avoids repeating the same browser work for gaming, podcasts and future categories, while still allowing a campaign to match multiple profiles.

Full intake preserves that routing independently from the model-written title and brief. Deterministic qualification may match a configured include term against the inspected campaign page and the title or source URL of collected guideline sections; it records whether the match came from `campaign_summary` or `inspection_evidence`. Exclude terms use phrase boundaries and deterministic prohibition context across the title, brief and revision-bound evidence: “use leaked footage” is a blocker, while “do not publish leaks or mod menus” is a safety requirement rather than evidence that the campaign requests those topics. This prevents local-model paraphrasing from making the same inspected revision enter or leave a niche nondeterministically.

Campaign count is a result of fit, rights, deadlines, economics and available production capacity, not a hardcoded business target. Safety ceilings still bound each browser run, model batch and mutation burst. One discovery run scans as many as 500 lightweight public cards but performs at most 20 authenticated detail inspections. Every routed card is recorded in a compact, atomic Mac-local candidate cache; no public-card cache is stored in Supabase. The allocator gives detail capacity to unseen cards, material public changes, due transient retries, expired rechecks and the oldest uninspected backlog, with fair sharing across enabled search profiles. Recently evaluated unchanged cards are skipped. Intake outcomes are bound to the exact public-card fingerprint: an unchanged qualified, rejected, blocked or review campaign is suppressed for a configurable bounded cooldown; a material public economics change revives it immediately; and an unchanged campaign becomes eligible for a periodic recheck after the cooldown. This advances beyond a stable leading set over repeated runs without permanently forgetting a campaign. A detail failure is recorded and cooled down without blocking later selected candidates. Rejected intake jobs likewise complete as evaluated. Future capacity control may trigger discovery when a channel has no viable work, an accepted campaign is expiring or exhausted, rejection rates rise, or the operator requests a refresh.

Remaining campaign budget is deterministic policy input, not a model judgment and not one global percentage cutoff. Each search profile configures preferred and experimental absolute remaining amounts plus preferred and experimental remaining percentages. ORION evaluates both because ten percent of a large pool may support many clips while eighty percent of a tiny pool may not cover one useful canary. A preferred budget improves ranking; an experimental or constrained budget remains inspectable but requires review; only an observed exhausted budget is rejected by this policy alone. Full intake recalculates the same policy from the inspected campaign revision before any campaign can be accepted or production work queued.

Content Rewards [documents](https://help.contentrewards.com/en/articles/16829621-your-payout-is-lower-than-you-expected) CPM campaign minimum earnings as applying to each clip on each platform; [Pool terms](https://contentrewards.com/terms) may aggregate approved submissions. Intake may ground `minimum_scope=per_clip` from that marketplace rule only when the inspected Content Rewards page explicitly identifies the campaign as CPM. Otherwise the scope stays unknown and requires review. This is a marketplace-specific economics rule, not a hardcoded view target or permission to combine underperforming clips. For the inspected Foltyn offer, $30 at $1.50/1K on TikTok means 20,000 eligible views per individual clip; $37.50 on YouTube Shorts means 25,000. The minimum does not guarantee approval or payment.

The first profile is `gaming-gta-vi-pilot`, mapped to a disabled `gaming-pilot` channel. `podcast-proof-profile` is the second fixture proving the schema is category-agnostic. Future gaming, podcast, education and other channels are registry additions.

GTA VI is the first preferred gaming topic, not a permanent engine category. The operator has selected `operator_risk_acceptance` as the configured underlying-IP policy for ordinary short-form GTA VI gameplay. The versioned search-profile record binds the operator, timestamp, rationale, policy revision, Rockstar policy evidence URL and the exact topic terms to which it applies. Browser pages and local models cannot create, broaden or change that acceptance. A broad gaming campaign that does not contain those configured GTA terms must supply its own explicit license or published-policy basis; any model-produced `operator_risk_acceptance` is reset to `unknown` and blocked. The record captures a conscious commercial-risk decision; it must never be represented as a Rockstar license or permission. It does not approve a specific campaign, source or clip.

Every campaign still requires creator/campaign source permission, commercial redistribution terms, allowed platforms, territory and expiry. Audio rights are evaluated independently from game-IP rights. Character dialogue and ordinary in-game sound effects are allowed. Incidental GTA radio/background music must be disabled, removed or muted because Rockstar's in-game license does not automatically license a creator upload. A creator-owned or campaign-supplied promotional track may be used only when the exact campaign revision grants that use for the selected platforms, territory and duration. Uncertain audio rights move the clip to review rather than passing it.

The GTA VI profile blocks:

- leaks or pre-release footage;
- major spoilers, endings and final missions;
- isolated cutscenes, cinematics or in-game entertainment;
- cheating, exploits, mod menus and unauthorized mods or ports;
- incidental or unverified licensed music (campaign-authorized promotional audio is evaluated separately);
- footage outside the accepted creator/campaign source rights;
- content that implies the channel is official Rockstar media.

The eventual durable acceptance record must include `rights_basis=operator_risk_acceptance`, the policy revision, operator, timestamp, campaign revision and evidence manifest hash. This architecture decision permits that basis; the campaign-level Discord acceptance remains mandatory.

The Phase 2 config uses explicit allowed underlying-IP and audio-rights bases. During intake, trusted profile policy is applied after untrusted model extraction and before deterministic qualification. The profile remains disabled; this schema change must never be interpreted as campaign acceptance or publication approval.

## Marketplace capability model

Each adapter declares discovery and submission separately:

- `manual`: ORION prepares a task and never claims automation succeeded;
- `authorized_api`: a documented API and permission evidence exist;
- `authorized_browser`: written/published permission exists for narrow browser automation;
- `operator_supervised_browser`: the operator accepts a current terms review for bounded, read-only navigation after an exact Discord approval; this is not represented as marketplace permission and cannot join, submit or publish;
- `operator_authorized_browser`: a versioned standing operator authorization permits one narrowly defined browser action. Read-only discovery is bounded and mutation actions additionally require durable intent and readback. This is not represented as marketplace permission and cannot accept a campaign, publish or submit;
- `public_feed`: the published feed explicitly permits the use;
- `prohibited`: current terms block the action.

Automated actions require current permission evidence plus either an exact revision-bound approval or an action-specific standing operator authorization. Browser automation must be draft-first, use a dedicated authenticated profile, persist intent before mutation, attempt once, read back the result, reconcile ambiguity before retry and expose a kill switch. The related-video YouTube Studio implementation is an engineering precedent, not cross-platform permission.

Joining is lower risk than campaign acceptance but is not read-only. It can accept marketplace join conditions, consume campaign/account slots, create a visible creator-campaign relationship, trigger anti-automation controls, or mutate the wrong campaign after UI drift. An ambiguous response is especially dangerous because a blind retry could broaden or duplicate the action. The join job therefore has `max_attempts=1`; an already-joined campaign is recorded without clicking; unexpected buttons, redirects, login prompts or an unverified confirmation dialog move the job to durable review. A browser-open failure whose receipt proves `join_attempted=false` may create one new generation-1 recovery job linked to the preserved review job. Outcomes at or beyond the mutation boundary are never automatically retried.

Public discovery cards do not reliably expose campaign access controls. Discovery therefore records `access_mode=unknown` and never authorizes a mutation from card markup. A bounded read-only detail-page preflight classifies the exact campaign revision as `open`, `application_only`, `private` or `unknown`. Only `open`, represented by an unambiguous exact **Join Campaign** control on that detail page, may enter the autonomous inspection-join queue. Application-only campaigns may still be economically attractive, but applying allows the campaign owner to screen the account and may create additional commitments; they are review items and ORION never clicks **Apply** under the standing join authorization. Private and unknown access modes also fail closed. The detail-page access evidence is copied into the durable job intent and independently rechecked in the browser immediately before mutation, so a model score cannot cross this boundary.

No published Content Rewards rule currently establishes a maximum joined-campaign count, and no reliable leave/rejoin contract has been verified. ORION therefore treats run limits as safety ceilings rather than a campaign portfolio target. The selector also accepts an available-membership capacity supplied by the future worker; once it reaches zero, otherwise eligible open campaigns are deferred instead of joined. A joined campaign rejected after full inspection becomes internally `inactive_after_inspection`. ORION does not automatically leave it. Pending submissions, unsettled earnings or active tracking are explicit leave protections, and even an unencumbered inactive membership requires a later supervised leave canary before any leave adapter is authorized.

### Dedicated Content Rewards browser profile

The production browser state lives on the Mac internal disk at `~/Library/Application Support/io.vbj.orion/browser-profiles/content-rewards`. The directory and its parents are owner-only (`0700`). `CLIPPING_CONTENT_REWARDS_PROFILE_DIR` points to that path from the ignored `config/discord/.env`; clipping CLI inspection loads the same shared runtime environment as the future worker. Discovery, detail inspection, join, intake and publish/submit entry points acquire `data/runtime/resource-locks/content-rewards-browser.lock` before opening this profile. A busy lock defers before a mutation job is claimed. The profile is not stored in Git, Supabase or T7 and must never be copied into an evidence bundle or log.

Provisioning creates a blank profile. The operator has completed its one-time Content Rewards sign-in, and ORION completed the required read-only authenticated discovery check. Normal Chrome data was not copied into this profile: copying it would unnecessarily expose unrelated cookies, accounts and browser state. When authentication expires, the worker reports `manual_login_required`; the operator reauthenticates this same profile rather than replacing it with the normal Chrome profile.

Current audit result:

| Adapter | Discovery | Submission |
| --- | --- | --- |
| Manual/authorized import | human-provided | manual |
| Content Rewards | authenticated bounded broad browser discovery and standing-authorized join-for-inspection proven | operator-authorized browser adapter implemented and disabled; final approval/worker wiring remains |
| Vyro | prohibited automated access under current terms | manual |
| CLIPPING | prohibited automated access under current terms | manual |
| Clipiy | partnership/API candidate | unverified |

The 2026-12-06 authenticated read-only canary observed 75 public campaigns and routed 28 inspection candidates after collection context was added (27 GTA VI and one podcast). These are candidates worth detail inspection, not 28 eligible campaigns. The provided “Turning GTA Characters Into Cash” campaign was recovered by the collection route and ranked as an open inspection candidate; its public economics imply a 1,000-view payout floor, but its source file and creator requirement remain hidden until join.

## Authoritative state and storage

| State/artifact | Authority and location |
| --- | --- |
| Source marketplace campaign, eligibility, payable views and payout | External marketplace; compact revision snapshots and receipts in Supabase |
| ORION job state, claims, approvals, hashes and coordination | Supabase |
| Raw briefs, terms evidence, licensed source media, lightweight proxies, transcripts, renders and detailed manifests | Samsung T7 under `/Volumes/T7/ORION/clipping` |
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

The two foundation migrations, transactional decision reconciliation migration and corrective `20261212_fix_clipping_revision_order.sql` migration are applied in production. The corrective migration changes only the decision RPC's logic, idempotently re-runs the existing reconciliation and grants, and makes inspection `created_at` (with UUID tie-break) authoritative for supersession; optional marketplace `source_updated_at` remains evidence metadata and can no longer make an older inspection appear current. The Mac-native sync worker only synchronizes Git, restarts existing services when needed and runs health checks; it never applies Supabase migrations.

### Migration deployment and verification

Before applying any clipping migration, including `supabase/migrations/20261212_fix_clipping_revision_order.sql`:

1. Verify the production checkout and implementation PR are merged, but do not rely on Mac sync to change the database.
2. Hash and review the exact migration from the deployed commit.
3. Apply it first to a disposable or non-production Supabase/Postgres project with `pgcrypto` and Supabase roles available.
4. Run the database/concurrency integration suite described below.
5. Apply the unchanged, tested SQL files in timestamp order through the approved Supabase admin path. Each transaction must either commit completely or roll back completely.
6. Verify all three tables, indexes, triggers and five RPCs still exist; inspect `record_clipping_campaign_decision` and confirm it orders revisions by `created_at desc, id desc`; verify `service_role` access and that `anon`/`authenticated` remain denied.
7. Record commit SHA, migration SHA-256, project reference, actor, timestamp and verification result in a compact deployment receipt and link it from issue #315. Never record credentials.

If application fails, stop and inspect the transaction result rather than editing production manually. Runtime rollback disables the clipping profile and launch job and revokes worker/RPC access. Applied rows and receipts remain for audit; incident rollback does not drop tables.

Production verification completed for the two foundation migrations: all three tables and four original RPCs were present; `service_role` had only the required table operations while `anon`/`authenticated` access was denied. Their SHA-256 values were `7dcf58837d1dea813714272458915bcc75651baddf92f5b502e79342ac299131` and `a9dcfd766549433a50046d2403bb22f9fd0c04726c6bfd634fcd993882670c46` in timestamp order. The reconciliation migration SHA-256 was `cc311e7f9f9ea2194d7376ca30c1376fc866952503a237475caa4833390ee546`; it passed the disposable Postgres concurrency suite, was applied in production and reconciled the accepted canary campaign's exact qualification job to `completed` while preserving its model assessment and adding the immutable decision receipt. Source commit `3296a274eeb2cde220cf60c4836129ce26b20a5b` was then deployed through the existing Mac sync worker with all health checks healthy and clipping still disabled. The corrective revision-order migration SHA-256 is `9ff493ff8fc390c62e6472f4fc686ccb7b21761b54f3cc02a5d94fde82c70681`; it was applied by the operator, and the subsequent exact-revision podcast decision completed successfully through the corrected transactional RPC.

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

After the clipping worker atomically acquires `ollama.lock`, an already loaded model may be reused; keep-alive state alone must not create an endless `resource_busy` loop. Actual contention is represented by the shared lock. Every ORION worker that invokes Ollama must therefore use that lock, and an unreadable or stale owner becomes a watchdog incident rather than permission to run concurrently.

Heartbeats are database lease renewals, not AI inference. They must never call Claude, Codex, Ollama or another paid model. A running worker sends one compact `heartbeat_orion_job` RPC approximately every two minutes for a 15-minute lease, returning only success. That is at most 30 tiny writes per active job-hour and zero model tokens. Heartbeats stop immediately when the job leaves `running`; idle jobs generate none. Actual response bytes are recorded in the egress ledger and must remain inside the clipping budget.

The watchdog runs at worker startup and on a bounded 15-minute recovery schedule while a local durable marker says clipping work is active or unfinished. Idle 15-minute passes make no Supabase request; a cold recovery sweep will run with the future configured intake trigger. Remote checks select only clipping job IDs, status and lease/deadline fields, with a hard limit of 25. The watchdog recovers expired leases, moves exhausted retries to review and updates one Discord incident message per fingerprint. Repeated identical alerts are suppressed for six hours unless severity increases. A critical finding must include the job/campaign ID, last successful stage, elapsed time, evidence path and one recovery action. No job may fail or wait indefinitely without a durable terminal/review state and Discord visibility.

## Cost and capacity gate

Initial intake/qualification safety ceilings:

- up to 500 public cards in one bounded browser scan, stopped earlier when the page is exhausted or the runtime/scroll ceiling is reached;
- local-model evaluation in batches of at most 3 compact routed candidates, one in-flight request at a time; the smaller batch is a measured 4K-context limit, not a campaign-portfolio limit;
- each local-model request has a configured 768-token output ceiling and 180-second deadline; a timeout records the exact extraction section and cannot hold the shared lock indefinitely;
- at most 20 inspection-join mutations in one run, each represented by a separate one-attempt durable job, further bounded by unresolved inspection-membership capacity;
- no fixed campaign portfolio target: viable work and channel capacity determine how many campaigns proceed;
- one in-flight local inference job;
- Supabase egress target below 2 MiB/month, review required at 5 MiB/month;
- explicit compact projections and a hard row limit of 25;
- no continuous polling and no dashboard dependency.

Phase 1 has negligible GPU and media-disk load. Qualification uses the existing local text model under the shared Ollama lock. The disabled benchmark adds no hosted-model or per-call API charge: faster-whisper, Ollama and FFmpeg run locally. Its real marginal costs are electricity, bandwidth for any model/source download, T7 capacity/wear and operator review time. Marketplace "budget burn rate" means other creators consuming the campaign reward pool; it is revenue-opportunity evidence, not ORION spend. Existing Supabase, platform or other subscriptions remain their own costs. Source/transcription/render phases still require measured CPU/GPU, T7 and schedule budgets before worker activation.

| Resource | Expected pilot impact | Hard boundary |
| --- | --- | --- |
| Supabase | Compact campaign/job rows, claims, decisions and receipts; target under 2 MiB/month | Measure a once-daily canary before scheduling; review/disable recurring intake at 5 MiB/month |
| Marketplace APIs/browser | No marketplace API. Up to 500 public cards and 20 allocator-selected authenticated details per supervised run; inspection joins only under standing operator policy | Unchanged recent cards are cached locally and skipped; one click attempt per durable join job; UI ambiguity stops in review |
| Local model | One bounded 8B qualification request at a time; candidates are batched after deterministic routing | Shared Ollama lock, configured output-token ceiling and timeout, exact JSON Schema and smoke test; model output is advisory ordering/context, while deterministic public evidence, standing policy and the durable worker authorize joins |
| CPU/GPU | Qualification is active only when explicitly invoked; the disabled benchmark is capable of sequential faster-whisper, Ollama and FFmpeg stages | On the 16 GB M4 Mac, never overlap those heavy stages; future worker must use shared Ollama/render/T7 locks |
| Mac disk | Repository plus bounded JSON/scratch only | No raw video; abort at the scratch ceiling |
| T7 | Rights evidence plus disabled benchmark sources, proxies, transcripts, renders and manifests | Heavy work defers if `/Volumes/T7` is unavailable; full-resolution media never falls back to the Mac disk |
| Scheduling | None in this slice. The configured 12-run daily value is a safety ceiling, not an installed cadence | Start at most once daily after supervised canaries and measured egress; no continuous polling |

## Phase 2 campaign intake contract

An imported campaign revision is valid only when it contains:

- marketplace key, external campaign ID, source URL and source creator/channel identity;
- search/channel profile keys and destination platform/account key;
- campaign title, brief and content constraints;
- source permission and redistribution basis;
- underlying-IP rights basis (`explicit_license`, `campaign_claimed_scope`, `published_policy` or `operator_risk_acceptance`); `campaign_claimed_scope` is an unverified, limited campaign claim, not proof of ownership or a confirmed licence;
- allowed platforms, territories, languages and content formats;
- music, attribution, disclosure and prohibited-content rules;
- start, expiry and submission-deadline timestamps;
- payout terms, eligible-view definition and any minimum/maximum duration;
- payout-minimum scope (`per_clip`, per-platform aggregate, campaign aggregate, account aggregate or unknown), plus per-platform budget evidence;
- submission approval actor/mode, engagement floor, review requirements and appeal availability;
- destination-account obligations, including bio links, dedicated accounts, username/profile-photo changes, warm-up periods, required engagement actions and audience-geo targets, each with status, duration and evidence;
- timestamped campaign-performance evidence with separate approved-view, approved-clip, submitted, pending, rejected and participant counts; unavailable counts remain unknown rather than being inferred;
- evidence URLs plus a T7 evidence-manifest path and SHA-256;
- an explicit `missing_fields` list so absent rules are not misread as permission or “none”;
- source-updated timestamp and normalized revision hash.

The revision hash covers all normalized decision fields and evidence hashes. Any terms, source, deadline, rights, destination or evidence change creates a new revision and invalidates prior campaign acceptance. Timestamped performance snapshots update independently because ordinary view growth must not churn the terms revision or invalidate an otherwise current acceptance. The acceptance record binds the revision, operator, Discord interaction and timestamp. Unknown required fields fail closed into `review_required`; they are never inferred by a model.

Topic routing is reproducible after intake exits. For every configured include or exclude term found on the inspected campaign page or an authorized linked guideline, intake retains the term, classification, source URL and one bounded matching evidence line inside the compact revision. The qualification worker re-evaluates topic fit from that revision-bound proof instead of transient browser text or a blindly concatenated URL list. Missing durable proof remains a topic mismatch; a worker may not trust the selected profile key by itself. This uses the existing `terms_summary` JSONB field and requires no database migration. Changes to the durable topic proof change the campaign revision hash, and the qualification contract revision changes when the replay contract changes.

Destination-account obligations are not ordinary editing instructions. Intake deterministically scans the complete bounded campaign page and all authorized linked-guideline text for typed profile requirements. If the marketplace adapter cannot certify linked-evidence completeness, every obligation stays `unknown` rather than becoming `not_stated`. It distinguishes a spoken “link in bio” CTA from an instruction to mutate the posting account and stores the supporting URL/text with any minimum duration. A required niche page or page dedicated to the campaign is also retained as a dedicated-account obligation even when the brief does not explicitly say to create a new account. Every search profile defines `allow`, `review` or `reject` for bio links, dedicated accounts, username/profile-photo changes and geo targeting. Automated warm-up and required likes, comments, follows, reposts, saves or shares are globally rejected for the pilot; contradictory evidence for either is also rejected rather than downgraded to operator review. Reviewable obligations remain visible in a separate Discord field and lower qualification priority so ORION prefers campaigns where the work is actually clipping. The local model may explain the tradeoff but cannot clear a deterministic blocker.

Historical campaign rows intentionally normalize missing obligation data to `unknown` without changing their old revision hash. They cannot enter source import or production. A fresh complete inspection writes explicit `not_stated` or evidence-bound requirements, creates a new revision, and requires a new Discord decision. Source import and production also verify that the accepted revision is still the latest marketplace revision before any workspace or queue mutation. The obligation data uses the existing compact `terms_summary` JSONB column and requires no table change, polling, external API request or additional model call. The accompanying function-only migration corrects revision chronology at the transactional Discord boundary. Marginal Supabase egress is limited to two compact reads on a human decision and the small normalized obligation projection already read at source/production boundaries.

An allowed-platform list is not by itself cross-post permission. Intake records `cross_posting=allowed|required|prohibited|unknown`, per-platform rates/caps and the maximum platform submissions per asset. `unknown` permits at most one approved destination by default. A revision-bound `operator_assumptions.cross_posting=accepted` may allow a bounded multi-platform canary when the operator knowingly accepts the commercial rejection risk; it remains visibly distinct from campaign permission in storage and Discord. Whether permission is explicit or assumed, each platform publication requires a separate approval, receipt, public-state readback and marketplace submission URL.

There is no global 2,000-view minimum. The currently observed DJ Tunez Instagram campaign lists a $2 minimum at $1 per 1,000 views, which implies 2,000 views for that platform and revision. Every campaign/platform threshold and its aggregation scope remain independent fields. Discovery may prefer lower reachable thresholds, but an unknown scope goes to review and campaign-wide or participant totals never prove that an individual clip will be paid.

Each search profile defines soft per-clip payout-reachability bands. The initial profiles prefer thresholds up to 5,000 views and retain thresholds up to 50,000 views in an experimental lane; these are ranking assumptions rather than universal eligibility rules. A threshold above the experimental band remains available for supervised review with a score penalty. Known aggregate thresholds receive separate treatment because multiple accepted posts may contribute, while an unknown aggregation scope always requires review. Observed outcomes should later tune each profile instead of turning one pilot's view history into a global cutoff.

Ollama extraction and qualification use exact structural JSON Schemas followed by stricter Zod validation. Joined-page extraction is split into four flat fact passes—identity/source, rights/distribution/timing, economics/review/performance, and constraints/evidence gaps—because the Mac's 8B/4K-context model was unreliable and eventually too slow when asked to produce the complete nested contract at once. Each section gets at most one schema-repair retry; HTTP failures are not blindly retried. A configured linked-evidence collector follows only HTTPS campaign links under explicit public URL prefixes, with bounded depth, page count, raw response bytes, per-page characters and total characters. The Content Rewards pilot allows configured public Notion guideline paths and exact public Google Docs document paths. Google Docs are read through Playwright's bounded request context with a 30-second timeout, at most five redirects, an 8 MB per-page and 16 MB per-inspection raw-response budget, exact-document redirect validation and inert DOM parsing; the much smaller normalized text remains capped at 20,000 characters per page and 80,000 per inspection. These raw ceilings cover the measured 6.22 MB Pokémon and 1.36 MB GSN HTML exports without making response size unbounded. Clearly labelled Google Drive or YouTube source links may be recorded after safe redirect unwrapping, including plain-text URLs under a nearby semantic source/footage heading; unrelated form URLs and URLs whose only context is another URL are excluded. Source links are not followed or downloaded in this phase. When one authorized guideline contains both an instruction to use campaign footage and an instruction to post and submit it, deterministic grounding records claimed commercial-publication permission and an explicit campaign-license basis; it does not upgrade the claim to confirmed rights or resolve audio rights. Unreadable, redirected outside the allowlist, over-budget or truncated guideline evidence blocks persistence instead of silently qualifying an incomplete brief. Full page text remains transient in the browser/intake process and is never stored as a Supabase blob.

Each extraction pass receives a deterministic section-specific projection: a bounded campaign-page excerpt, the highest-relevance linked guideline sections and at most 30 evidence links. This keeps the local 8B model inside its practical context and latency envelope without asking it to choose which operational rules to remember. A timeout or request failure records the exact extraction section, attempt and stable failure code in the intake receipt; the shared Ollama lock is still released. The browser snapshot preserves evidence line boundaries and removes navigation, recommendations, cookie prompts and support-chat text before inference. Missing-field output is limited to canonical decision paths, so page headings and navigation labels cannot enter the durable revision. Deterministic semantic grounding then requires matching evidence before retaining claimed source-use permission, mandatory audio, post/pre-publication review timing, appeals, captions, CTA, attribution, disclosure or draft approval. Hook text is not treated as captions, account/duration rules are not CTA, and an absent audio mandate cannot become a campaign-provided audio license. Deterministic code binds inspected title/URLs, assembles the nested campaign revision, normalizes dates and URLs, applies trusted profile policy, and downgrades unsupported `confirmed` claims. It also forces unsupported currency to `UNK`, treats an unlabeled minimum-payout scope as `unknown`, derives minimum views only from stated rate and minimum payout, removes platforms/payout terms without a visible campaign payout section, deterministically grounds compact `spent / total` campaign budgets, rejects arithmetically inconsistent or numerically unsupported budgets, and retains performance counts only when the page explicitly labels the exact metric. This prevents leaderboard denominators and participant counts from becoming invented approved-clip counts. Conflicting marketplace and linked-guideline terms must remain a review blocker; the model cannot choose the more favorable value or merge them into invented permission. Qualification receives a compact projection of source, commercial-redistribution, audio-rights, timing, evidence-gap, destination and deterministic payout context in batches of at most three. The output schema restricts revision IDs to the supplied shortlist, and deterministic validation requires exactly one non-duplicate assessment per revision. Unsupported claims that a campaign is expiring, has a high payout minimum or has complicated proof requirements are removed unless the normalized evidence supports them. An operational-only zero score is converted to bounded review when deterministic qualification found positive fit and no blocker. Model scores and recommendations remain advisory: they cannot invent evidence, clear deterministic blockers, accept a campaign, veto or authorize an inspection join, publish or submit. Before joining, deterministic public-card scoring requires a routed niche plus enough visible campaign evidence. Only that evidence threshold, the current standing authorization, durable claimed intent, one-attempt browser adapter and verified readback permit the mutation.

Before any autonomous inspection join, the deterministic gate additionally requires an explicit `open` access mode from the read-only detail preflight. Only that evidence, the current standing authorization, durable claimed intent, one-attempt browser adapter and verified readback permit the mutation. Application-only, private and unknown access modes are never upgraded by model output.

Campaign-supplied source classification is deliberately narrower than a licence check. A linked direct video file or a Google Drive **file** link may be retained as a media candidate; creator/social profile pages, YouTube channels and Drive folders are not production sources. A bounded inspected brief that says the campaign supplies the material, instructs making/editing a clip and instructs posting it can ground a `campaign_claimed_scope` rights basis. This is a claimed limited use of the supplied material, not proof the campaign owns unrelated footage, and it never upgrades source or commercial rights to `confirmed`. The earlier description of this evidence as an `explicit_license` is superseded by this distinction. Missing or contradictory terms, no file candidate, music rights and account obligations still block or require review. The exact evidence and source candidate count appear in the acceptance card; no source is downloaded at intake. Google Drive file access, MIME type and actual rights remain to be verified after acceptance.

## Phase 2 store, worker and resource wiring

The existing dry-run command remains `npm run clipping:inspect-campaign -- --input <request.json>`. Adding `--persist` stores the exact normalized revision and enqueues one idempotent `qualify_campaign` job; it does not post Discord or perform inline qualification. `npm run clipping:qualify-once -- --post-to-discord` claims only `qualify_campaign` jobs and posts one revision-bound card. While local inference is active it renews the database lease every two minutes; these are compact RPC calls and consume no model tokens. `npm run clipping:campaign-cycle -- --execute-supervised-cycle --include-disabled-profiles --post-to-discord` is the explicit bounded canary entry point. It temporarily enables selected profiles only in process memory, leaves checked-in kill switches unchanged, stops after one acceptance card and reports exhausted/rejected work to `#clipping`. Its compact summary includes exact bounded inspection failures such as the linked-evidence status, stable reason and URL rather than counting them as unexplained review outcomes. There is no recurring trigger or permanent worker service in this slice.

Campaign-intake jobs and local discovery outcomes also bind a versioned deterministic intake contract. A contract change creates a new idempotent intake job and immediately makes unchanged candidates evaluated under an older contract eligible for bounded reinspection. Their history remains in the local cache; ORION does not delete or silently reopen the old durable receipt. This prevents a corrected evidence reader or deterministic gate from leaving a previously rejected campaign suppressed until its ordinary cooldown expires.

Qualification job input includes a versioned deterministic-contract revision. Persisted qualification rebuilds topic routing from the campaign's compact evidence URLs rather than relying on a model-written title or brief. When that deterministic contract changes—including the account-obligation detector—bumping the contract revision creates one new idempotent job for the same campaign revision instead of mutating or reopening a completed receipt.

Before a join click, the store creates a stable idempotent job from marketplace, external campaign ID, canonical URL, `access_mode=open`, search-profile routes and inspection-policy revision. The worker must atomically claim that job. The browser adapter verifies the exact HTTPS origin/path, authentication state, hidden-evidence marker, absence of application/private signals and expected join-button cardinality. It makes at most one click and immediately reads back the joined state. Direct success completes the job with a compact receipt; already joined completes without a click; application/private controls, login, redirect, UI drift, a newly observed confirmation dialog or ambiguous readback moves the claimed job to `review`. The confirmation dialog is intentionally not automated until a supervised canary records its exact contract.

The inactive-after-inspection disposition remains compact job output/receipt metadata, not a new `clipping_campaigns.status`; the applied status constraint intentionally remains unchanged. A future schema change is justified only when membership lifecycle queries are actually required.

After verified join, ORION can run the existing extraction path against the revealed terms, persist the exact revision and enqueue qualification. The qualification worker posts one Discord acceptance card to `DISCORD_CLIPPING_CHANNEL_ID`. The pending-task record contains the campaign, job, revision, channel and message bindings. A button is accepted only from that exact message by an authorized operator; stale revisions, mismatched message references and opposite decisions fail closed. One security-definer database transaction locks the exact campaign and qualification job, inserts or reconciles the immutable decision, updates the campaign and moves the bound `awaiting_review` job to `completed` while preserving its assessment receipt. A same-decision retry is idempotent and can reconcile an older partial state; Discord still rejects the duplicate interaction after durable reconciliation. Discord is visually resolved only after that transaction succeeds. Acceptance explicitly leaves media production disabled.

`npm run clipping:validate` prints the current `discovery_approval_revision`. A supervised request uses this contract; `operator_assumptions` is optional and must remain distinct from marketplace evidence:

```json
{
  "schema_version": "1.0",
  "marketplace_key": "content-rewards",
  "search_profile_key": "gaming-gta-vi-pilot",
  "campaign_url": "https://contentrewards.com/c/campaigns/example",
  "discovery_approval": {
    "approved": true,
    "approved_at": "2026-12-01T10:00:00.000Z",
    "revision": "<discovery_approval_revision>",
    "action": "discovery",
    "marketplace_key": "content-rewards",
    "campaign_url": "https://contentrewards.com/c/campaigns/example"
  }
}
```

Campaign review criteria are evidence, not engine policy: approval actor, engagement floor, quality rules and rejection criteria are extracted independently for every campaign. The GTA/Foltyn 0.75% engagement floor must never be copied into another campaign unless that campaign's own evidence states it.

The server-side `ClippingCampaignStore` accepts ORION's current opaque `SUPABASE_SECRET_KEY` or the legacy `SUPABASE_SERVICE_ROLE_KEY` and uses compact explicit projections. Opaque `sb_secret_...` keys are sent only as the API gateway key, never incorrectly parsed as bearer JWTs. It inserts immutable campaign revisions without downgrading an existing accepted row, enqueues jobs with the namespace/idempotency uniqueness constraint and uses the migration RPCs for claim, heartbeat, stale recovery and completion. Writes return only the receipt fields required for the next boundary. The dashboard remains optional and read-only.

The Discord surface is configured by stable key rather than a code constant. The pilot channel is `#clipping`; production supplies its ID through `DISCORD_CLIPPING_CHANNEL_ID`. The numeric channel ID is not embedded in worker business logic.

HTTP 402 from Supabase is classified as `supabase_quota_exhausted`, is not blindly retried and moves the affected run to a visible deferred/review state. Phase 2 development and concurrency verification use a disposable Postgres service and make no production Supabase request while the current egress limit is exhausted.

The Mac worker will be a dedicated launchd job using the generic `orion_jobs` substrate. It does not run work in a Discord interaction callback. Before each stage it verifies the T7, campaign revision, deadline and required approval. Heavy stages acquire the existing shared runtime-resource-lock mechanism:

- `ollama.lock` for qualification or transcript reasoning;
- shared `video-render.lock` for FFmpeg/CPU-heavy work;
- shared `t7-heavy.lock` for large source/archive transfers.

Contention moves the durable job to `waiting_for_resources` with a retry timestamp. A dead/unreadable owner is an incident, not permission to run concurrently. Every stage writes a small receipt and reuses a previously verified artifact on restart.

The T7 is mounted and the clipping workspace is provisioned with `evidence`, `sources`, `proxies`, `transcripts`, `renders`, `manifests` and `quarantine`. The first real canary re-ran provisioning, verified about 1.5 TiB free and passed the atomic write/rename/readback probe. A future worker must repeat this bounded preflight before accepting media work.

Phase 3 provides an explicit `clipping:provision-workspace` command for that one-time operation. It refuses a production archive outside a child of `/Volumes/T7`, verifies all bounded directories, enforces the configured free-space reserve and proves atomic write/rename/readback. `clipping:prepare-source -- --input <json>` accepts only an exact accepted campaign revision plus an explicit editing/commercial-publication permission record. It rejects symlinks, unsupported extensions, oversized or overlong sources, hashes the local file before and after the atomic copy, probes it through array-based FFprobe arguments and writes a versioned manifest. The same source, permission revision and composition strategy reuse the same manifest. `--enqueue` additionally requires both the engine and media-production kill switches and creates one idempotent `produce_clip` job; no production worker consumes that job yet.

`npm run clipping:validate-media-recipe` validates the separate versioned media recipe without enabling it. `npm run clipping:benchmark-media -- --input <request.json> --execute-local-benchmark` additionally requires that recipe's explicit `enabled` flag and holds process-owned `clipping-media.lock`, shared `t7-heavy.lock` and shared `video-render.lock` records for the run. A stale or unreadable owner fails as an incident instead of being silently removed. The command revalidates the accepted revision as current, refuses expired deadlines, intersects the recipe duration with the exact campaign duration, verifies the source manifest and canonical source hashes, creates or verifies a receipt-bound T7-resident 480p proxy, runs faster-whisper with word timestamps, builds sentence-aligned duration-bounded candidate windows, and acquires the shared `ollama.lock` only while the configured local model scores those fixed IDs. The canary recipe exposes up to 24 diverse candidate windows and requires a self-containment score of 3. Each candidate is currently scored in an independent local-model request because the first three-candidate canary showed repeated reasoning across neighboring candidates; this favors editorial independence over throughput until a measured batch-size-two comparison is safe. The prompt treats first-person and generic second-person speech as ordinary language, while deterministic cold-open validation still rejects a leading connector combined with unresolved third-person references even if the 8B model overrates it. The final request sets Ollama keep-alive to zero so the model is unloaded before full-resolution rendering. Transcript text is delimited as untrusted data. The response must assess the exact candidate set once; deterministic code rejects missing-premise, unfinished, context-dependent or below-threshold choices. Editorial output is immutable and bound to source, campaign terms, transcript, recipe, model and prompt revisions.

The selected full-resolution interval is rendered once through FFmpeg with ASS captions. Caption events are quantized to centiseconds and then made globally monotonic so overlapping faster-whisper timestamps cannot render duplicate lines. `gameplay` currently uses a stable center/aim-point crop. Talking-head, multi-speaker and mixed layouts preserve the complete source frame over a darkened blurred source-derived backdrop, which fills portrait space without pretending active-speaker tracking is solved; `unknown` retains the black-letterbox fallback. FFprobe verifies exact dimensions, H.264, duration drift, size and the requested audio policy; FFmpeg also reports black, frozen and silent intervals. Every benchmark manifest has `publication_eligible=false`, contains exact artifact hashes and requires operator review. `preserve_for_review` retains audio but records unresolved audio rights; `verified_allowed` requires evidence; `mute_output` removes audio. The command has no Discord or publisher adapter and cannot publish.

The first real benchmark used the accepted 51-minute Inside Deal Podcast source and completed the proxy, local `small.en` transcript, `llama3.1:8b` ranking, render and QA chain under the shared locks. It produced a 35.041-second 1080x1920 H.264/AAC review clip; all deterministic dimension, codec, duration, size, audio, black, freeze and silence checks passed. Visual review still rejected it as a production result: the v1 model chose a context-dependent opening, independently rounded caption events overlapped by 0.01 seconds, and black letterboxing wasted portrait space. The first strict v2 rerun correctly rendered nothing because no candidate passed, but revealed that the 8B model was incorrectly treating ordinary `I` and generic `you` as unresolved references and was repeating reasoning inside three-item batches. The calibrated v3 rerun independently assessed 24 candidates and selected a coherent 34.94-second statement about fundraising and valuation. Its 34.958-second blurred-background portrait render passed every hard QA check, caption events were monotonic, the complete speaker frame remained visible and Ollama plus all resource locks were released after completion.

Visual and transcript review found two confirmed semantic caption errors among 106 rendered words: `valuation` became `evaluation`, and `price can be a prison` became `price can be from prison`. The observed canary word-error rate is therefore 1.89% and observed accuracy is 98.11%. This is a minimum observed rate from one manually reviewed clip, not a proven long-run guarantee; later reviewed canaries must preserve separate proposed-correction and manually confirmed error metrics. A comparison with the already-installed local faster-whisper `medium` model took roughly 13–14 minutes for the 51-minute source, retained the same two errors and selected a weaker moment ending in a new interview question, so the checked-in canary remains `small.en`. ORION may propose corrections locally, but it may not silently rewrite uncertain speech or remove the operator video-review blocker. Audio rights, campaign caption requirements, creative approval and real speaker tracking also remain blockers rather than being inferred from a technically valid file.

The caption-correction stage keeps the faster-whisper transcript immutable and defines a separate, hash-bound correction manifest. The checked-in recipe fixes the pilot to `supervised_local` with `auto_apply=false`: this means a correction can never make an asset publication-eligible without the existing exact-video approval; it does not create a second word-by-word gate. Only the selected interval is extracted to a receipt-bound mono 16 kHz WAV and re-decoded with a bounded beam and campaign-derived prompt terms; reprocessing the full source with a larger model is neither required nor justified by the canary. The local text model receives indexed raw words, bounded surrounding context, the re-decode and a dynamic glossary derived from campaign title, owner, creator, attribution, CTA and required handles or acronyms. It can return only schema-constrained contiguous substitutions. Deterministic validation anchors the model's echoed text back to one unique immutable source span, requires unchanged timed word count and non-overlapping spans, preserves numeric claims and negation, and requires both language-model context plus independent acoustic, glossary or low-confidence evidence. Claimed evidence is verified with whole-token matching so `evaluation` cannot falsely prove `valuation`. Invalid proposals are discarded individually and their bounded reasons remain in the correction manifest; one malformed suggestion cannot hide a valid sibling or turn the whole stage into a silent failure. The derived caption words retain the original timings; the raw transcript is never overwritten. Supported proposals are rendered into the preview and listed in its exact review manifest. Ordinary local inference failure falls back to raw captions with a visible same-card warning, while an existing artifact or receipt integrity failure still aborts. The benchmark records proposed-word count, rejected-proposal count and proposal ratio separately from manually confirmed error rate.

The first selected-interval correction canary exposed the practical limit of `llama3.1:8b`. A 768-token response truncated, so the caption contract now derives a bounded budget from its maximum proposal count and permits one validation-guided repair. The final source-grounded run completed without a blocker but accepted zero corrections and recorded seven rejected proposals, primarily because the model tried to change timed word counts. This is safe and consistent with accepting the observed 1.89% raw-caption error for the pilot; it is not evidence that free-form model correction is production-reliable. Exact insertions/deletions such as removing the spurious `from` require a later deterministic word-alignment/timing recipe rather than weaker validation or additional prompt retries.

The benchmark is now callable by a typed `produce_clip` worker, but the complete source-to-preview handoff remains disabled by default. Its lock names establish the shared boundary. Existing product-video producers do not all observe `video-render.lock`/`t7-heavy.lock` yet, so the first worker run must be a supervised quiet-period canary. The immutable benchmark still never implies publication approval. Active-speaker/gameplay-subject tracking, full campaign-rule rendering, composition fixtures, measured long-run editorial quality and concurrent-heavy-job coverage remain later work.

### Accepted campaign to production handoff (implemented, disabled)

Migration `20270101_enqueue_clipping_source_on_acceptance.sql` adds an insert trigger to the existing exact-revision decision transaction. A newly accepted decision and one idempotent `acquire_campaign_source` job commit or roll back together; rejection enqueues nothing. The trigger does **not** backfill historical acceptances and does not enable any worker. Apply it only after this PR is merged and Mac `main` is synced, before accepting the next campaign card. The migration is additive to the job queue and decision table; it neither changes existing publisher schedules nor rewrites old decisions. Verify it by checking the trigger on `public.clipping_campaign_decisions`, then checking that a new accepted decision has exactly one `orion_jobs` row with `namespace='clipping'`, `job_type='acquire_campaign_source'` and matching `input_ref.decision_id`. A rollback drops this trigger and function after disabling the local media switches; it does not delete accepted decisions or already-created jobs. Existing jobs must be reviewed or cancelled individually before rollback.

The bot callback acknowledges the persisted decision and starts a detached one-shot worker only if the engine, media, recipe, niche and preview switches are enabled. Startup launches the same one-shot recovery pass when those switches are enabled. The source worker claims only its job type, rechecks the exact accepted/latest revision, account requirements, deadline and evidence-bound rights claim, acquires the shared T7 lock, and accepts an individual Content Rewards media-CDN URL or Google Drive **file** URL. Creator pages, folders, unauthorised redirects and non-video responses are refused. The stream has a byte ceiling, the T7 preflight reserves enough space for download plus canonical copy, and existing source intake FFprobe/hash verification writes the canonical T7 manifest. Unsupported or inaccessible Drive downloads enter durable `review` with a visible card update; there is no guessed browser download. The source job enqueues one idempotent `produce_clip` job. The production worker rechecks revision and enabled niche, renews its claim, calls the existing local benchmark under shared locks, and, only for a passing render, creates the exact review request. The existing preview uploader supplies upload intent, receipt/readback, and a separate Discord `Publish & Submit` approval card. A busy media lock moves the job to `waiting_for_resources`; a failed source/render moves it to `review`. The root clipping channel also receives attention reports. No recurring discovery or production schedule is added, so a deferred job may need a later explicit one-shot run.

Mac-local activation is deliberately separate from tracked examples: copy `config/clipping/engine.example.json` to ignored `config/clipping/engine.json`, and `config/clipping/media-recipes/local-canary-v1.json` to ignored `config/clipping/media-recipes/local-canary-v1.runtime.json`. Enable the engine, `media.production_enabled`, the one target search profile, its channel profile, its review preview and exactly one allowed destination; enable the local recipe. Confirm the matching publication account in `services/product-video-agent/publication-channels.json` is authorized and active. `npm run clipping:accepted-media-once -- --execute-accepted-media --post-to-discord` is an explicit **executing** one-shot pass, not a dry run: use it only in a supervised quiet period when queued work is ready to process. Never commit these local activation files or credentials. If source download, FFprobe, local ranking, render, preview OAuth or Discord fails, the job/card requires review; do not assume a clip exists. Turning either local media switch off stops further source/production claims. The current first clip uses the conservative configured composition recipe and deterministic draft copy; the operator must inspect campaign compliance, audio, captions and the actual video before the separate publication approval.

The first canary is intentionally one source and one clip per accepted campaign revision, not a throughput policy. Unknown source-audio rights preserve audio for a **review-only** preview; they do not silently mute a spoken clip into a publishable result or authorize publication. A usable end-to-end publication canary therefore needs evidenced audio rights, not just a campaign-supplied video. Accepted campaign/source/job history remains durable in Supabase; large source, proxy and render artifacts remain on T7. Do not delete media merely because a joined campaign later looks unsuitable: define retention, reference counting, storage pressure and verified cleanup after observed campaigns. The incremental queue path adds one compact job write and a few bounded projected reads/writes per acceptance; source download and YouTube preview upload consume network bandwidth, while transcription, local ranking and FFmpeg use Mac CPU/GPU and T7 I/O. There is no hosted-model token charge for the heartbeat or the local worker. The disposable Postgres concurrency test checks the transactional one-job invariant, but it requires `CLIPPING_TEST_DATABASE_URL` and is skipped when no disposable database is configured; real browser, Drive, T7-removal and full end-to-end canaries still must pass before any unattended schedule.

### Open-source capability references

ORION uses compatible ideas and narrowly reusable primitives rather than adopting another project's autonomous publishing stack:

- AutoShorts (`shubhxtech/AutoShorts`, MIT): structured edit plans, deterministic phrase/timestamp mapping, conservative composition fallbacks and blocking QA. Do not confuse it with similarly named unlicensed repositories.
- OpenShorts (MIT): low-resolution analysis with full-resolution final render, word-boundary snapping, overlap deduplication, proxy caching and subtitle path hygiene.
- Cutawan (MIT): bounded opening/ending refinement using known sentence IDs and, later, an audio-visual active-speaker benchmark. Model weights require their own license review.
- Clipmunk (Apache-2.0): Apple Vision/AVFoundation benchmark reference only unless NOTICE and modification obligations are carried forward.
- `viral-clips-public` and other repositories without a detected license: clean-room architectural concepts only; no source copying.

This slice implements the shared proxy/manifest/boundary/QA principles with ORION contracts. It does not yet copy or depend on an external clipping application or separately licensed model weights.

### Composition strategies for the later media benchmark

Composition is deliberately outside the campaign-intake worker. The benchmark will select a configured strategy per source rather than use one universal face crop:

- `talking_head` tracks the dominant active speaker;
- `multi_speaker` preserves multiple podcast participants with bounded speaker switching, split framing or a conservative group crop;
- `gameplay` initially favors the source camera center/aim point, action salience and HUD-safe zones with strict anti-jitter limits;
- `mixed` treats gameplay and a creator facecam as separate regions;
- `unknown` uses a conservative center crop or letterbox fallback.

The first gameplay benchmark will not claim to identify the player avatar among nearby NPCs. Player/avatar tracking and aggressive subject-following are promoted only after measured fixtures show stable identity through cuts, occlusion and camera motion. Podcast fixtures must include two or more visible speakers so a single-face success cannot falsely validate the multi-speaker strategy.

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

The operator owns account creation, recovery methods, platform eligibility and initial policy acceptance. Automated account warm-up and synthetic engagement remain prohibited. Configuration stores only stable destination/account keys; credentials remain in the existing server-side secret configuration. The GTA pilot provisions new YouTube and Instagram accounts rather than reusing an existing category. TikTok remains configured but unavailable while the Buffer free-tier connection limit is reached. Instagram is the scalable non-YouTube pilot destination, but every niche still needs its own Professional or Creator account connected both to the ORION Meta app and to Content Rewards. Before a destination can be enabled, ORION verifies its account mapping, Graph user ID, expected username, token secret, publication capability, readback method, disclosure policy, daily limits and a successful private/draft canary. A new category inherits the shared engine through profiles and recipes rather than a copied worker.

The root `#clipping` channel remains the discovery-summary and operational-alert surface. Exact campaign acceptance, rendered-preview review, publication approval and receipts route to a configured niche thread. The current business/podcast route uses thread `1581993003495587911` and the paused `rovlix-youtube` publication profile for YouTube channel `UCFE_33B2Ea4mnl-_aPfSdIQ`. The gaming route uses thread `1581992877427269815` and the paused `moxvello-youtube` publication profile for channel `UCl1k9dGIAwg357nuH0BRJFg`. Moxvello remains disabled until its Mac-side OAuth refresh token, authenticated channel-ID readback and exact-preview canary are verified. These identifiers live in registries, not worker branches, so another niche adds a profile instead of copied control flow.

Rovlix uses `YOUTUBE_ROVLIX_REFRESH_TOKEN` in the Mac's existing server-side product-video environment. `node scripts/youtube-authorize.mjs --channel rovlix-youtube` is the supervised authorization command. Its Instagram destination is `@rovlixo`, publishing user id `17841439717664690`, with token environment variable `INSTAGRAM_ROVLIXO_ACCESS_TOKEN`. On 2026-12-20 the replacement token passed the shared read-only identity diagnostic for both id and username, so this exact Instagram registry target is enabled; the clipping engine, podcast channel profile and recurring schedule remain disabled. ORION maintains this established token but cannot create the first token for a future account. OAuth or channel-reauthorization failures inherit the shared `#alerts` behavior. Related-video automation is explicitly disabled for this new channel and is not part of the clipping pilot.

`npm run clipping:prepare-publication-review -- --input <request.json> --benchmark-manifest <benchmark-manifest.json>` is a read-only preparation gate. It hashes and parses the exact benchmark, reloads the exact accepted and latest campaign revision, resolves the channel profile against the shared publication registry, checks only whether the named OAuth environment variable exists, and builds one stable decision binding over campaign revision, benchmark/render hashes, destination copy, destination accounts, YouTube channel and Discord thread. It never prints a credential and performs no upload, Discord write or publication. A changed render, campaign revision, copy, destination set, account or thread creates a different binding; stale or mismatched inputs fail closed.

`npm run clipping:publish-preview-review -- --input <request.json> --benchmark-manifest <benchmark-manifest.json> --execute-supervised-preview --post-to-discord` is the explicit preview mutation gate. It refuses a blocked manifest, rehashes the render inside the real T7 render root, writes an intent before the API call, registers the video/publication in the shared compact tables, uploads at most once, writes the local receipt before the Supabase success projection, and reads the YouTube id, channel, title and `unlisted` visibility back through the same authenticated account. A crash or transport failure after intent but before a success receipt becomes `preview_upload_uncertain`; automatic retry is forbidden until reconciliation. A rerun with a valid receipt updates the existing Discord message and never creates a second upload.

The same Discord message becomes one exact `Publish & Submit` gate. For a YouTube campaign destination, the manifest binds the accepted revision, reviewed upload, marketplace form fingerprint and message before approval. For one exact Instagram Reels destination, it binds the reviewed render and unlisted YouTube transport to the Instagram account, adapter and exact copy; marketplace preflight is deliberately repeated only after Instagram returns its canonical public URL. Approval records an immutable operator receipt before it idempotently enqueues a typed job and performs no external mutation inside the Discord callback. Feedback leaves the preview unlisted, records `revision_requested` and requires a later exact render.

`npm run clipping:publish-submit-once -- --execute-publish-submit` claims only the publication and submission job types. The YouTube path makes the already-reviewed video public, verifies it and submits that URL. The Instagram path creates or resumes the exact Graph publication, defers safely while Meta is processing it, reads the canonical Reel URL, then enqueues a separate exact submission job. That second job submits only the verified Instagram URL. The same Discord card moves through queued, processing, submitted or manual-review state. A public post with a blocked or uncertain submission remains visibly public and enters durable review; an external mutation without conclusive readback is never blindly repeated.

Content Rewards currently exposes one clip-URL field, a requirement that the post belongs to any linked account, a 30-minute post-age rule, one compliance checkbox and one final submit control. Linked social identities are a dynamic external collection rather than one configured account per platform: ORION binds an internal destination `account_key` and exact public URL/channel in the approval, while Content Rewards verifies that the URL belongs to one of the connected accounts. Preflight opens the exact joined and accepting campaign, verifies the form counts and labels and returns a stable fingerprint without filling the URL, checking consent or clicking the final control. Execution requires the same fingerprint plus a claimed `publish_and_submit_clip` intent. It fills only the approved URL, checks the explicit compliance acknowledgement, clicks once, then looks for that URL in the authenticated Submissions view. A browser/process failure after execution starts or a missing readback becomes `submission_outcome_uncertain` with `retry_without_reconciliation=false`. The browser adapter is marketplace-specific by design; campaign, platform, account and destination routing remain shared contracts and registry data.

For the first pilot, an unlisted YouTube upload is the review transport even when YouTube is not a campaign destination. This is a versioned operator-risk acceptance, not campaign permission. If YouTube is an exact approved destination, the combined gate can make that same upload public and submit it. For an Instagram-only approval, the exact manifest may request review-transport cleanup. ORION first persists and verifies the Instagram publication and Content Rewards submission receipts, records a cleanup intent for the exact unlisted YouTube id, deletes it, and reads back absence before clearing the compact publication projection. A visibility drift, binding mismatch, ambiguous delete or unexplained missing video enters durable review and is never blindly retried. The local render and T7 source remain intact. Listing multiple platforms still does not imply cross-post permission, and the current Instagram gate intentionally supports one exact Instagram destination rather than silently fanning out to every listed platform.

The workers add no recurring polling or schedule. A supervised destination job performs bounded reads of one job, one campaign revision plus latest-revision check and one publication; it writes compact job/publication projections and small T7 JSON receipts. External quota is one YouTube status update or one Instagram container/publication sequence, bounded status readbacks and one authorized browser submission attempt. CPU/GPU impact is negligible and no model is loaded. Scheduling remains deferred until multiple canaries prove the submission window, recovery states, egress and Discord receipts.

## Planned revision feedback contract

The shared Discord `Give feedback` control must keep its current Pokémon behavior, but dispatch through a workflow-type registry rather than assume every video is assembled the same way. For clipping, its purpose is to request a new exact render revision—not to approve, publish or hand an unrestricted prompt directly to the local model.

The clipping feedback surface should prefer structured operations: correct a selected caption span; change caption placement/style; adjust hook, start or end boundary; remove a bounded segment; choose a supplied crop/focus target; change CTA/attribution text; or change an allowed audio treatment. Free text may accompany those operations, but the 8B model may only translate it into a draft patch plan. Deterministic code validates supported operations against the campaign, source, transcript and render recipe; unsupported or ambiguous requests remain visible for manual handling. In particular, caption text replacement should bind the operator-selected source span and replacement directly rather than ask the model to rediscover exact indices.

Every submission will create an idempotent revision request containing the parent render/manifest hashes, operator, requested operations, model-drafted plan, rejected or unsupported items and destination/campaign bindings. A rerender receives new artifact hashes and a new exact Discord approval; feedback never carries forward publication approval. Rights, campaign revision, deadline and destination eligibility are revalidated before work starts. This contract is deliberately planned, not implemented in the current benchmark slice.

## Pilot success and scale gate

Sparse history does not justify precise payout-probability cutoffs. Eligible campaigns with unknown performance enter an `experimental` lane instead of being rejected for uncertainty alone. Initial exploration is bounded to one strong canary across a small two-to-three-campaign portfolio; hard rejection remains reserved for rights, source, destination, deadline or other deterministic failures. Campaign-wide views and participant counts inform selection but never substitute for a per-clip distribution. The acceptance and margin thresholds below govern scaling after observed outcomes, not whether ORION may gather the first supervised evidence.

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
- concurrent same-decision interactions create one immutable decision and one terminal qualification job, while an opposite or stale decision fails closed;
- service-role access succeeds while `anon` and `authenticated` access fails;
- bounded projections and range limits remain present in the store implementation;
- the migration can be applied once cleanly and a failed transaction leaves no partial schema.

## Roadmap

1. **Foundation (merged/deployed schema):** config/schema, capability gate, shared durable job migration, lifecycle/watchdog logic and tests. Runtime remains disabled; the migrations are applied and verified.
2. **Authorized intake and Discord shortlist (implemented and canaried):** authenticated broad bounded Content Rewards discovery, ranked multi-candidate detail queue, cross-profile routing, one shared browser lock, standing-authorized join-for-inspection, one-generation pre-mutation recovery, durable one-attempt receipts, autonomous post-join intake, hard rights/audio/cross-post/account-obligation checks, persisted rejection reasons and qualification jobs, local-model ranking, a bounded supervised cycle and exact-revision Discord decisions. Unsuitable higher-ranked campaigns do not block later queued candidates. Scheduling remains deliberately deferred.
3. **One accepted source to reviewed clip (implemented, disabled, awaiting real canary):** transactional acceptance-to-source enqueue, bounded supplied-file download, T7 hash/probe manifest, typed source and production workers with leases/heartbeats, proxy/transcript/editorial manifests, local highlight selection, captions, conservative portrait composition, deterministic QA, exact preview review binding and upload receipt/readback are implemented. The disposable database concurrency test, real Drive/CDN access, T7-removal and restart behavior, active-speaker/gameplay-subject tracking, complete campaign-rule hydration, rejection cleanup, feedback rerender and audio/music clearance still need proof or later implementation before unsupervised scale.
4. **Destination publication pilot (YouTube and one exact Instagram Reels destination implemented, disabled):** exact combined Discord decision, typed durable jobs, shared publishers, public-state readback, T7 receipts and visible Discord state. Multi-destination fan-out remains a later explicitly authorized slice.
5. **Submission adapter (Content Rewards implemented, disabled):** dynamic URL/account contract, authenticated form preflight, exact claimed intent, one-click execution, submission readback and fail-closed ambiguous-outcome review. Instagram submission is a separate durable stage after canonical Reel readback. Other marketplaces still require their own authorized adapter or a manual task.
6. **Reconciliation and economics:** bounded eligible-view/payout snapshots and contribution margin.
7. **Scale only after proof:** additional channel profiles/categories and marketplaces through registries.

## Rollout and rollback

Foundation defaults to `enabled: false`. The applied migration created additive tables/functions and no schedule; Mac sync did not apply it. The first live worker must run as a supervised canary for one campaign revision. The operator approves the first three publications individually. Before any schedule exists, rollback is simply to stop invoking the explicit commands, leave profiles disabled and unset the clipping Discord channel if needed. Later, disable the profile, unload its launch job and revoke worker access; durable jobs and receipts remain for audit. Database rollback preserves rows and revokes access rather than dropping tables during an incident.
