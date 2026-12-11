begin;

create or replace function public.record_clipping_campaign_decision(
  p_campaign_id uuid,
  p_revision_hash text,
  p_job_id uuid,
  p_decision text,
  p_operator_id text,
  p_discord_channel_id text,
  p_discord_message_id text,
  p_discord_interaction_id text,
  p_reason text default ''
)
returns table (
  id uuid,
  campaign_id uuid,
  revision_hash text,
  decision text,
  operator_id text,
  discord_channel_id text,
  discord_message_id text,
  discord_interaction_id text,
  reason text,
  decided_at timestamptz,
  duplicate boolean,
  campaign_status text,
  job_status text
)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_campaign public.clipping_campaigns%rowtype;
  v_job public.orion_jobs%rowtype;
  v_recorded public.clipping_campaign_decisions%rowtype;
  v_latest_campaign_id uuid;
  v_inserted boolean := false;
  v_campaign_status text;
  v_job_status text;
begin
  if p_decision not in ('accepted', 'rejected') then
    raise exception 'unsupported clipping campaign decision';
  end if;
  if p_revision_hash !~ '^[a-f0-9]{64}$' then
    raise exception 'invalid clipping campaign revision hash';
  end if;
  if p_operator_id is null or btrim(p_operator_id) = '' then
    raise exception 'clipping campaign decision requires an operator';
  end if;
  if p_discord_channel_id is null or btrim(p_discord_channel_id) = ''
      or p_discord_message_id is null or btrim(p_discord_message_id) = ''
      or p_discord_interaction_id is null or btrim(p_discord_interaction_id) = '' then
    raise exception 'clipping campaign decision requires exact Discord receipts';
  end if;

  select campaign.*
  into v_campaign
  from public.clipping_campaigns as campaign
  where campaign.id = p_campaign_id
    and campaign.revision_hash = p_revision_hash
  for update;
  if not found then
    raise exception 'clipping campaign revision no longer exists';
  end if;

  select campaign.id
  into v_latest_campaign_id
  from public.clipping_campaigns as campaign
  where campaign.marketplace_key = v_campaign.marketplace_key
    and campaign.external_campaign_id = v_campaign.external_campaign_id
  order by campaign.source_updated_at desc nulls last, campaign.created_at desc
  limit 1;
  if v_latest_campaign_id is distinct from p_campaign_id then
    raise exception 'clipping campaign approval is stale because a newer revision exists';
  end if;

  select job.*
  into v_job
  from public.orion_jobs as job
  where job.id = p_job_id
    and job.namespace = 'clipping'
    and job.job_type = 'qualify_campaign'
    and job.subject_id = p_campaign_id::text
  for update;
  if not found then
    raise exception 'bound clipping qualification job no longer exists';
  end if;
  if v_job.status not in ('awaiting_review', 'completed') then
    raise exception 'bound clipping qualification job is not awaiting a decision';
  end if;
  if v_job.input_ref->>'campaign_id' is distinct from p_campaign_id::text
      or v_job.input_ref->>'revision_hash' is distinct from p_revision_hash then
    raise exception 'clipping qualification job is bound to a different campaign revision';
  end if;
  if v_job.discord_channel_id is distinct from p_discord_channel_id
      or v_job.discord_message_id is distinct from p_discord_message_id then
    raise exception 'clipping qualification job is bound to a different Discord message';
  end if;

  insert into public.clipping_campaign_decisions (
    campaign_id,
    revision_hash,
    decision,
    operator_id,
    discord_channel_id,
    discord_message_id,
    discord_interaction_id,
    reason
  ) values (
    p_campaign_id,
    p_revision_hash,
    p_decision,
    p_operator_id,
    p_discord_channel_id,
    p_discord_message_id,
    p_discord_interaction_id,
    left(coalesce(p_reason, ''), 2000)
  )
  on conflict on constraint clipping_campaign_decisions_campaign_id_revision_hash_key do nothing
  returning * into v_recorded;
  v_inserted := found;

  if not v_inserted then
    select recorded.*
    into v_recorded
    from public.clipping_campaign_decisions as recorded
    where recorded.campaign_id = p_campaign_id
      and recorded.revision_hash = p_revision_hash
    for update;
  end if;
  if v_recorded.id is null then
    raise exception 'clipping campaign decision was not persisted';
  end if;
  if v_recorded.decision is distinct from p_decision then
    raise exception 'clipping campaign revision was already %', v_recorded.decision;
  end if;

  v_campaign_status := case when p_decision = 'accepted' then 'accepted' else 'rejected' end;
  update public.clipping_campaigns as campaign
  set status = v_campaign_status
  where campaign.id = p_campaign_id
    and campaign.revision_hash = p_revision_hash;

  if v_job.status = 'awaiting_review' then
    update public.orion_jobs as job
    set status = 'completed',
        receipt = coalesce(job.receipt, '{}'::jsonb) || jsonb_build_object(
          'campaign_decision', jsonb_build_object(
            'decision_id', v_recorded.id,
            'decision', v_recorded.decision,
            'operator_id', v_recorded.operator_id,
            'discord_interaction_id', v_recorded.discord_interaction_id,
            'decided_at', v_recorded.decided_at
          )
        ),
        worker_id = null,
        claim_token = null,
        claimed_at = null,
        heartbeat_at = null,
        lease_expires_at = null,
        next_retry_at = null,
        completed_at = timezone('utc', now()),
        last_error = ''
    where job.id = p_job_id
      and job.status = 'awaiting_review';
  end if;

  select job.status
  into v_job_status
  from public.orion_jobs as job
  where job.id = p_job_id;

  return query
  select
    v_recorded.id,
    v_recorded.campaign_id,
    v_recorded.revision_hash,
    v_recorded.decision,
    v_recorded.operator_id,
    v_recorded.discord_channel_id,
    v_recorded.discord_message_id,
    v_recorded.discord_interaction_id,
    v_recorded.reason,
    v_recorded.decided_at,
    not v_inserted,
    v_campaign_status,
    v_job_status;
end;
$$;

update public.clipping_campaigns as campaign
set status = decision.decision
from public.clipping_campaign_decisions as decision
where campaign.id = decision.campaign_id
  and campaign.revision_hash = decision.revision_hash
  and campaign.status is distinct from decision.decision;

update public.orion_jobs as job
set status = 'completed',
    receipt = coalesce(job.receipt, '{}'::jsonb) || jsonb_build_object(
      'campaign_decision', jsonb_build_object(
        'decision_id', decision.id,
        'decision', decision.decision,
        'operator_id', decision.operator_id,
        'discord_interaction_id', decision.discord_interaction_id,
        'decided_at', decision.decided_at
      )
    ),
    worker_id = null,
    claim_token = null,
    claimed_at = null,
    heartbeat_at = null,
    lease_expires_at = null,
    next_retry_at = null,
    completed_at = timezone('utc', now()),
    last_error = ''
from public.clipping_campaign_decisions as decision
where job.namespace = 'clipping'
  and job.job_type = 'qualify_campaign'
  and job.status = 'awaiting_review'
  and job.subject_id = decision.campaign_id::text
  and job.input_ref->>'campaign_id' = decision.campaign_id::text
  and job.input_ref->>'revision_hash' = decision.revision_hash
  and job.discord_channel_id = decision.discord_channel_id
  and job.discord_message_id = decision.discord_message_id;

revoke all on function public.record_clipping_campaign_decision(
  uuid, text, uuid, text, text, text, text, text, text
) from public, anon, authenticated;
grant execute on function public.record_clipping_campaign_decision(
  uuid, text, uuid, text, text, text, text, text, text
) to postgres, service_role;

commit;
