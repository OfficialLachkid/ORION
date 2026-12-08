# Cloudflare R2 Publication Media

## Purpose

ORION can use Cloudflare R2 for short-lived public MP4 URLs consumed by Instagram Graph and Buffer. The approved T7 file remains canonical. YouTube and Facebook continue using their existing direct-upload paths.

R2 publication media is disabled by default. Supabase remains the active staging provider until `R2_PUBLICATION_ENABLED=true` is deliberately applied after a supervised test.

## Cloudflare resources

- Bucket: `orion-publication-media`
- Public custom domain: `https://media.vbservices.org`
- Minimum TLS: 1.2
- Public object prefix: `orion-r2-publication-media-v1/`
- Standard storage class
- `r2.dev` disabled
- CORS unset
- Lifecycle rule: `delete-temporary-publication-media`, all objects after 30 days
- Rate limit: `/orion-r2-publication-media-v1/*`
- Budget alert: `$1`

The bucket-scoped S3 credential must have only **Object Read & Write** access to `orion-publication-media`. The metrics credential must have only **Account Analytics Read**. Never use a Global API Key, all-bucket token, DNS edit, Workers edit, or billing authority.

## Runtime configuration

Store secrets only in `/Users/Agent/Workspace/ORION/config/product-video/.env` with owner-only permissions. Never put real values in `.env.example`, GitHub, Discord, Obsidian, logs, receipts, or chat.

```dotenv
R2_PUBLICATION_ENABLED=false
R2_PUBLICATION_CANARY_ACCOUNT_KEYS=
R2_PUBLICATION_ACCOUNT_ID=
R2_PUBLICATION_ACCESS_KEY_ID=
R2_PUBLICATION_SECRET_ACCESS_KEY=
R2_PUBLICATION_ANALYTICS_TOKEN=
R2_PUBLICATION_BUCKET=orion-publication-media
R2_PUBLICATION_ENDPOINT=https://<ACCOUNT_ID>.r2.cloudflarestorage.com
R2_PUBLICATION_BASE_URL=https://media.vbservices.org
R2_PUBLICATION_PREFIX=orion-r2-publication-media-v1
R2_PUBLICATION_MAX_FILE_BYTES=50000000
R2_PUBLICATION_USAGE_DIR=data/runtime/product-video-agent/r2-publication
R2_PUBLICATION_ANALYTICS_MAX_AGE_HOURS=6
R2_PUBLICATION_WARNING_RATIO=0.70
R2_PUBLICATION_STOP_RATIO=0.80
R2_PUBLICATION_FREE_STORAGE_BYTES=10000000000
R2_PUBLICATION_FREE_CLASS_A_OPERATIONS=1000000
R2_PUBLICATION_FREE_CLASS_B_OPERATIONS=10000000
R2_PUBLICATION_SUPABASE_FALLBACK_ENABLED=false
R2_PUBLICATION_SUPABASE_FALLBACK_DAILY_MAX_BYTES=0
```

Replace `<ACCOUNT_ID>` with the same account identifier used by the R2 endpoint. Do not surround values with Markdown backticks. Keep `R2_PUBLICATION_ENABLED=false` while entering and validating credentials.

For a bounded rollout, keep the global switch false and set
`R2_PUBLICATION_CANARY_ACCOUNT_KEYS` to a comma-separated list of exact publication
account keys. Only those Instagram Reel, Instagram Story, and Buffer/TikTok rows use
R2 for new staging. Rows outside the allowlist continue using Supabase Storage. An
existing R2 intent always resumes through R2 by its persisted object path, even after
an account is removed from the canary list.

The initial Poke Quizz canary uses:

```dotenv
R2_PUBLICATION_ENABLED=false
R2_PUBLICATION_CANARY_ACCOUNT_KEYS=poke-quizzz-instagram,poke-quizz-tiktok
```

The Story child inherits `poke-quizzz-instagram`, so it does not require a separate
allowlist entry.

## Durable flow

1. Claim the exact approved publication row.
2. Resolve and verify the T7 MP4, file size, and SHA-256.
3. Generate an opaque 256-bit object key under the fixed public prefix.
4. Persist the staging intent before the first R2 write.
5. Upload through the private S3 endpoint with `Content-Type: video/mp4` and `Cache-Control: public, max-age=3600, immutable`.
6. Perform a private `HEAD` readback and compare size, type, and SHA-256 metadata.
7. Persist the completed staging receipt before creating a remote platform container/post.
8. Verify the public URL with a host- and prefix-constrained `HEAD` request.
9. Persist the remote platform identifier immediately after creation.
10. Reconcile platform state before retrying ambiguous writes.
11. Delete the R2 object after every URL-dependent destination has a durable success receipt or terminal skip.
12. Keep the 30-day lifecycle as an orphan cleanup backstop only.

The public key contains no channel, title, publication ID, account name, or secret. An irreversible platform call never occurs before the staging receipt is durable.

## Usage guard

The guard combines an append-only local operation ledger with the Cloudflare GraphQL R2 metrics. The analytics snapshot is refreshed at most every six hours.

- Below 70%: proceed normally.
- At 70%: proceed and post one deduplicated warning per monthly usage band to `#alerts`.
- At 80%: stop new R2 uploads.
- Missing current analytics and no same-month snapshot: fail closed.
- Stale same-month analytics: combine the stale remote value with the stricter local ledger and mark the warning accordingly.

The guard projects the next upload, private readback, and public verification before allowing the write. It never grants the worker Cloudflare DNS, custom-domain, billing, or token-management authority.

## Supabase fallback

Emergency fallback is disabled and has a zero-byte daily budget by default. It becomes eligible only when both settings are deliberately configured:

```dotenv
R2_PUBLICATION_SUPABASE_FALLBACK_ENABLED=true
R2_PUBLICATION_SUPABASE_FALLBACK_DAILY_MAX_BYTES=<approved-positive-byte-budget>
```

Only a circuit-open condition, request timeout, connection failure, HTTP 408/429, or HTTP 5xx is eligible. R2 authentication, permission, and unsafe-path errors do not silently fall back. The normal publication lateness window, exact-file validation, receipt persistence, and cleanup rules still apply.

An upload whose outcome is ambiguous never falls back to Supabase. ORION preserves the opaque R2 object intent and reconciles that same key first, preventing duplicate temporary uploads or two competing media URLs for one publication.

## Supervised activation

1. Keep the feature flag false after credentials are entered.
2. Run an isolated disposable MP4 test: upload, private `HEAD`, public `HEAD`, delete, and private not-found verification:

   ```bash
   npm run product-video:test-r2-publication-media -- --file /absolute/path/to/disposable.mp4
   ```

   The command bypasses only the feature flag for its isolated canary; it does not enable scheduled R2 publication.
3. Confirm unauthenticated write/delete is rejected and `n8n1.vbservices.org` remains unaffected.
4. Enable the exact Poke Quizz Instagram and TikTok account keys through
   `R2_PUBLICATION_CANARY_ACCOUNT_KEYS`, while keeping `R2_PUBLICATION_ENABLED=false`.
5. Verify the remote publication, durable receipt, R2 deletion, metrics, cache headers, and Discord behavior.
6. Observe for 24–48 hours.
7. Expand through the shared configuration; never hardcode account names in the staging engine.
8. Compare Supabase Storage egress for at least seven days.

Canary rollback is an empty `R2_PUBLICATION_CANARY_ACCOUNT_KEYS` value. Global rollback
is `R2_PUBLICATION_ENABLED=false`. New staging immediately returns to Supabase, while
persisted R2 intents and cleanup continue to route to R2 by their provider path.
Preserve the R2 credentials until those active receipts are reconciled, preserve T7
sources and durable receipts, and delete only verified temporary objects.
