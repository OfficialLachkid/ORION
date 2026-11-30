begin;

create table if not exists public.clipping_campaign_decisions (
  id uuid primary key default gen_random_uuid(),
  campaign_id uuid not null references public.clipping_campaigns(id) on delete restrict,
  revision_hash text not null,
  decision text not null check (decision in ('accepted', 'rejected')),
  operator_id text not null,
  discord_channel_id text,
  discord_message_id text,
  discord_interaction_id text,
  reason text not null default '',
  decided_at timestamptz not null default timezone('utc', now()),
  unique (campaign_id, revision_hash),
  check (revision_hash ~ '^[a-f0-9]{64}$'),
  check (btrim(operator_id) <> '')
);

create index if not exists clipping_campaign_decisions_operator_idx
  on public.clipping_campaign_decisions (operator_id, decided_at desc);

alter table public.clipping_campaign_decisions enable row level security;

revoke all on public.clipping_campaign_decisions from anon, authenticated, service_role;
grant all on public.clipping_campaign_decisions to postgres;
grant select, insert on public.clipping_campaign_decisions to service_role;

commit;
