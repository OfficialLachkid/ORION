import { z } from 'zod';
import { CompositionStrategySchema } from './schemas.mjs';

const Sha256Schema = z.string().regex(/^[a-f0-9]{64}$/u);

export const LocalSourcePermissionSchema = z.object({
  basis: z.enum([
    'campaign_supplied_assets',
    'campaign_claimed_scope_operator_accepted',
    'creator_written_permission',
    'operator_owned',
  ]),
  evidence_url: z.string().url(),
  evidence_revision: z.string().min(1).max(200),
  allows_editing: z.literal(true),
  allows_commercial_publication: z.literal(true),
  accepted_by: z.string().min(1).max(100),
  accepted_at: z.string().datetime({ offset: true }),
}).strict();

export const LocalSourceIntakeSchema = z.object({
  campaign_id: z.string().uuid(),
  revision_hash: Sha256Schema,
  local_path: z.string().min(1).max(2000),
  display_name: z.string().min(1).max(300).optional(),
  composition_strategy: CompositionStrategySchema,
  permission: LocalSourcePermissionSchema,
}).strict();

const MediaProbeSchema = z.object({
  duration_seconds: z.number().positive(),
  size_bytes: z.number().int().positive(),
  format_names: z.array(z.string().min(1)).min(1),
  video: z.object({
    codec: z.string().min(1),
    width: z.number().int().positive(),
    height: z.number().int().positive(),
    frame_rate: z.number().positive().nullable(),
  }).strict(),
  audio: z.object({
    codec: z.string().min(1),
    channels: z.number().int().positive().nullable(),
    sample_rate: z.number().int().positive().nullable(),
  }).strict().nullable(),
}).strict();

export const ClippingSourceManifestSchema = z.object({
  schema: z.literal('orion-clipping-source-manifest.v1'),
  campaign_id: z.string().uuid(),
  revision_hash: Sha256Schema,
  source_asset_id: z.string().regex(/^source-[a-f0-9]{16}$/u),
  source_sha256: Sha256Schema,
  source_relative_path: z.string().min(1).max(2000),
  display_name: z.string().min(1).max(300),
  composition_strategy: CompositionStrategySchema,
  permission: LocalSourcePermissionSchema,
  probe: MediaProbeSchema,
  imported_at: z.string().datetime({ offset: true }),
}).strict();

export function normalizeLocalSourceIntake(input) {
  return LocalSourceIntakeSchema.parse(input);
}
