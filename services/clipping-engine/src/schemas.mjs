import { z } from 'zod';
import { AccountRequirementsPolicySchema } from './campaign-account-requirements.mjs';

const KeySchema = z.string().regex(/^[a-z0-9][a-z0-9-]*$/u);
const AutomationModeSchema = z.enum([
  'manual',
  'authorized_api',
  'authorized_browser',
  'operator_authorized_browser',
  'operator_supervised_browser',
  'public_feed',
  'prohibited',
]);
const AuthorizationSchema = z.enum([
  'operator_provided',
  'unverified',
  'written_permission',
  'published_api',
  'published_feed',
  'operator_authorized',
  'prohibited_by_terms',
]);

const PermissionEvidenceSchema = z.object({
  source_url: z.string().url(),
  verified_at: z.string().datetime({ offset: true }),
  expires_at: z.string().datetime({ offset: true }).optional(),
  note: z.string().min(1).max(500),
}).strict();

const StandingAuthorizationSchema = z.object({
  approved: z.literal(true),
  approved_by: z.string().min(1).max(100),
  approved_at: z.string().datetime({ offset: true }),
  revision: KeySchema,
  note: z.string().min(1).max(500),
}).strict();

const CapabilitySchema = z.object({
  mode: AutomationModeSchema,
  authorization: AuthorizationSchema,
  permission_evidence: PermissionEvidenceSchema.optional(),
  standing_authorization: StandingAuthorizationSchema.optional(),
}).strict();

const InspectionJoinCapabilitySchema = z.object({
  mode: z.literal('operator_authorized_browser'),
  authorization: z.literal('operator_authorized'),
  permission_evidence: PermissionEvidenceSchema,
  standing_authorization: StandingAuthorizationSchema,
}).strict();

const MarketplaceSchema = z.object({
  key: KeySchema,
  label: z.string().min(1),
  discovery: CapabilitySchema,
  inspection_join: InspectionJoinCapabilitySchema.optional(),
  submission: CapabilitySchema,
  discovery_settings: z.object({
    start_url: z.string().url(),
    allowed_origins: z.array(z.string().url()).min(1).max(5),
    profile_dir_env: z.string().regex(/^[A-Z][A-Z0-9_]+$/u),
    max_pages_per_run: z.number().int().min(1).max(5),
    max_scroll_passes_per_run: z.number().int().min(1).max(100).optional(),
    max_runtime_seconds_per_run: z.number().int().min(10).max(600).optional(),
  }).strict().optional(),
  linked_evidence_settings: z.object({
    allowed_url_prefixes: z.array(z.string().url()).min(1).max(10),
    max_pages_per_inspection: z.number().int().min(1).max(20),
    max_depth: z.number().int().min(0).max(3),
    max_response_bytes_per_page: z.number().int().min(100_000).max(16_000_000),
    max_total_response_bytes: z.number().int().min(500_000).max(64_000_000),
    max_chars_per_page: z.number().int().min(1000).max(30_000),
    max_total_chars: z.number().int().min(5000).max(200_000),
  }).strict().superRefine((settings, context) => {
    if (settings.max_total_response_bytes < settings.max_response_bytes_per_page) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Total linked-evidence response bytes must cover at least one maximum-size page.',
        path: ['max_total_response_bytes'],
      });
    }
  }).optional(),
  submission_settings: z.object({
    campaign_url_template: z.string().url(),
    submissions_url: z.string().url(),
    allowed_origins: z.array(z.string().url()).min(1).max(5),
    profile_dir_env: z.string().regex(/^[A-Z][A-Z0-9_]+$/u),
    supported_platforms: z.array(z.enum([
      'youtube_shorts',
      'instagram_reels',
      'tiktok',
    ])).min(1).max(3),
    recent_post_max_age_minutes: z.number().int().min(1).max(1440),
    max_runtime_seconds: z.number().int().min(10).max(300),
  }).strict().optional(),
}).strict();

const DestinationSchema = z.object({
  platform: z.enum(['youtube_shorts', 'instagram_reels', 'tiktok']),
  account_key: z.string().min(1),
  publication_adapter: z.enum(['youtube_api', 'instagram_graph_api', 'buffer', 'manual']),
  enabled: z.boolean(),
  unavailable_reason: z.string().max(300).optional(),
}).strict();

const ReviewRouteSchema = z.object({
  discord_thread_id: z.string().regex(/^\d{17,20}$/u),
  preview: z.object({
    transport: z.literal('youtube_unlisted'),
    account_key: z.string().min(1).nullable(),
    enabled: z.boolean(),
    unavailable_reason: z.string().min(1).max(300).optional(),
    require_campaign_destination: z.boolean(),
    reuse_as_publication_if_approved: z.literal(true),
    delete_on_reject: z.literal(true),
    delete_after_verified_external_submission: z.boolean().default(false),
    operator_risk_acceptance: z.object({
      approved: z.literal(true),
      accepted_by: z.string().min(1).max(200),
      accepted_at: z.string().datetime({ offset: true }),
      revision: z.string().min(1).max(200),
      rationale: z.string().min(1).max(1000),
    }).strict().optional(),
  }).strict(),
}).strict().superRefine((route, context) => {
  if (route.preview.enabled && !route.preview.account_key) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'An enabled preview route requires an account key.',
      path: ['preview', 'account_key'],
    });
  }
  if (!route.preview.enabled && !route.preview.unavailable_reason) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'A disabled preview route requires an unavailable reason.',
      path: ['preview', 'unavailable_reason'],
    });
  }
  if (!route.preview.require_campaign_destination
      && !route.preview.operator_risk_acceptance?.approved) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'A review-only YouTube transport outside campaign destinations requires explicit operator risk acceptance.',
      path: ['preview', 'operator_risk_acceptance'],
    });
  }
});

const ChannelProfileSchema = z.object({
  key: KeySchema,
  category: KeySchema,
  destinations: z.array(DestinationSchema).min(1).max(5),
  review: ReviewRouteSchema,
  enabled: z.boolean(),
}).strict();

const UnderlyingIpBasisSchema = z.enum([
  'explicit_license',
  'campaign_claimed_scope',
  'published_policy',
  'operator_risk_acceptance',
]);

const AudioRightsBasisSchema = z.enum([
  'original',
  'creator_owned',
  'campaign_provided_license',
  'platform_music_library',
  'game_dialogue_and_sfx',
]);

const PayoutReachabilitySchema = z.object({
  preferred_per_clip_maximum_views: z.number().int().positive().max(10_000_000),
  experimental_per_clip_maximum_views: z.number().int().positive().max(10_000_000),
  remaining_budget: z.object({
    preferred_minimum_amount: z.number().nonnegative().max(100_000_000),
    experimental_minimum_amount: z.number().nonnegative().max(100_000_000),
    preferred_minimum_percent: z.number().nonnegative().max(100),
    experimental_minimum_percent: z.number().nonnegative().max(100),
  }).strict(),
}).strict().superRefine((policy, context) => {
  if (policy.experimental_per_clip_maximum_views < policy.preferred_per_clip_maximum_views) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Experimental per-clip views must be greater than or equal to preferred views.',
      path: ['experimental_per_clip_maximum_views'],
    });
  }
  if (policy.remaining_budget.experimental_minimum_amount
      > policy.remaining_budget.preferred_minimum_amount) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Experimental remaining amount must not exceed the preferred amount.',
      path: ['remaining_budget', 'experimental_minimum_amount'],
    });
  }
  if (policy.remaining_budget.experimental_minimum_percent
      > policy.remaining_budget.preferred_minimum_percent) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Experimental remaining percentage must not exceed the preferred percentage.',
      path: ['remaining_budget', 'experimental_minimum_percent'],
    });
  }
});

export const CompositionStrategySchema = z.enum([
  'talking_head',
  'multi_speaker',
  'gameplay',
  'mixed',
  'unknown',
]);

const ConfiguredUnderlyingIpPolicySchema = z.object({
  basis: z.literal('operator_risk_acceptance'),
  applies_to_terms: z.array(z.string().min(1).max(200)).min(1).max(50),
  accepted_by: z.string().min(1).max(100),
  accepted_at: z.string().datetime({ offset: true }),
  revision: KeySchema,
  evidence_url: z.string().url().optional(),
  rationale: z.string().min(1).max(1000),
}).strict();

const SearchProfileSchema = z.object({
  key: KeySchema,
  channel_profile_key: KeySchema,
  enabled: z.boolean(),
  topic: z.object({
    label: z.string().min(1),
    include_terms: z.array(z.string().min(1)).min(1).max(50),
    preferred_terms: z.array(z.string().min(1)).max(50),
    exclude_terms: z.array(z.string().min(1)).max(50),
  }).strict(),
  rights: z.object({
    commercial_use_required: z.literal(true),
    campaign_source_license_required: z.literal(true),
    allowed_underlying_ip_bases: z.array(UnderlyingIpBasisSchema).min(1),
    allowed_audio_rights_bases: z.array(AudioRightsBasisSchema).min(1),
    incidental_game_music_action: z.literal('mute_or_remove'),
    unknown_rights_action: z.literal('block'),
    configured_underlying_ip_policy: ConfiguredUnderlyingIpPolicySchema.optional(),
  }).strict(),
  payout_reachability: PayoutReachabilitySchema,
  account_requirements_policy: AccountRequirementsPolicySchema,
  composition_strategy: CompositionStrategySchema,
}).strict();

function addDuplicateIssues(items, path, context) {
  const seen = new Set();
  for (const [index, item] of items.entries()) {
    if (seen.has(item.key)) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Duplicate key: ${item.key}`,
        path: [path, index, 'key'],
      });
    }
    seen.add(item.key);
  }
}

export const ClippingEngineConfigSchema = z.object({
  schema_version: z.enum(['1.6', '1.7', '1.8', '1.9', '1.10', '1.11', '1.12', '1.13']),
  enabled: z.boolean(),
  archive_root: z.string().min(1),
  scratch_root: z.string().min(1),
  media: z.object({
    production_enabled: z.boolean(),
    maximum_source_bytes: z.number().int().positive().max(100_000_000_000),
    maximum_source_duration_seconds: z.number().positive().max(86_400),
    minimum_free_bytes: z.number().int().nonnegative().max(1_000_000_000_000),
    ffprobe_timeout_seconds: z.number().int().min(5).max(300),
  }).strict(),
  budgets: z.object({
    max_candidates_per_run: z.number().int().min(1).max(1000),
    local_model_batch_size: z.number().int().min(1).max(100),
    max_inspection_joins_per_run: z.number().int().min(1).max(100),
    max_runs_per_day: z.number().int().min(1).max(24),
    max_in_flight_inference_jobs: z.literal(1),
    supabase_egress_target_mb_per_month: z.number().positive().max(25),
    supabase_egress_review_mb_per_month: z.number().positive().max(50),
  }).strict(),
  discovery_allocator: z.object({
    cache_directory: z.string().min(1).max(500),
    maximum_cache_entries: z.number().int().min(500).max(50_000),
    retention_days: z.number().int().min(7).max(365),
    backlog_age_boost_per_hour: z.number().nonnegative().max(20),
    maximum_backlog_age_boost: z.number().int().nonnegative().max(1000),
    cooldown_hours: z.object({
      inspected: z.number().positive().max(720),
      join_required: z.number().positive().max(720),
      application_only: z.number().positive().max(2160),
      private: z.number().positive().max(2160),
      unknown: z.number().positive().max(720),
      login_required: z.number().positive().max(168),
      inspection_error: z.number().positive().max(168),
    }).strict(),
    outcome_cooldown_hours: z.object({
      qualification_queued: z.number().positive().max(2160),
      not_shortlisted: z.number().positive().max(8760),
      inspection_blocked: z.number().positive().max(2160),
      review_required: z.number().positive().max(2160),
    }).strict(),
  }).strict(),
  models: z.object({
    qualification: z.object({
      provider: z.literal('ollama'),
      endpoint: z.string().url(),
      model: z.string().min(1),
      keep_alive: z.union([z.string().min(1), z.number().int().nonnegative()]),
      request_timeout_seconds: z.number().int().min(30).max(600),
      max_output_tokens: z.number().int().min(128).max(4096),
      require_smoke_test: z.boolean(),
    }).strict(),
  }).strict(),
  marketplaces: z.array(MarketplaceSchema).min(1),
  channel_profiles: z.array(ChannelProfileSchema).min(2),
  search_profiles: z.array(SearchProfileSchema).min(2),
}).strict().superRefine((config, context) => {
  addDuplicateIssues(config.marketplaces, 'marketplaces', context);
  addDuplicateIssues(config.channel_profiles, 'channel_profiles', context);
  addDuplicateIssues(config.search_profiles, 'search_profiles', context);

  const channelKeys = new Set(config.channel_profiles.map((profile) => profile.key));
  for (const [index, profile] of config.search_profiles.entries()) {
    if (!channelKeys.has(profile.channel_profile_key)) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Unknown channel profile: ${profile.channel_profile_key}`,
        path: ['search_profiles', index, 'channel_profile_key'],
      });
    }
    if (profile.payout_reachability.preferred_per_clip_maximum_views
        > profile.payout_reachability.experimental_per_clip_maximum_views) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Preferred payout reachability must not exceed the experimental ceiling.',
        path: ['search_profiles', index, 'payout_reachability'],
      });
    }
    const includeTerms = new Set(profile.topic.include_terms.map((term) => term.toLowerCase()));
    for (const [termIndex, term] of profile.topic.preferred_terms.entries()) {
      if (!includeTerms.has(term.toLowerCase())) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'A preferred topic term must also be an included topic term.',
          path: ['search_profiles', index, 'topic', 'preferred_terms', termIndex],
        });
      }
    }
    const policy = profile.rights.configured_underlying_ip_policy;
    for (const [termIndex, term] of (policy?.applies_to_terms || []).entries()) {
      if (!includeTerms.has(term.toLowerCase())) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'An underlying-IP policy term must also be an included topic term.',
          path: [
            'search_profiles',
            index,
            'rights',
            'configured_underlying_ip_policy',
            'applies_to_terms',
            termIndex,
          ],
        });
      }
    }
  }

  if (config.budgets.supabase_egress_target_mb_per_month
      > config.budgets.supabase_egress_review_mb_per_month) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Supabase egress target must not exceed the review threshold.',
      path: ['budgets', 'supabase_egress_target_mb_per_month'],
    });
  }
});

export {
  AuthorizationSchema,
  AutomationModeSchema,
  CapabilitySchema,
};
