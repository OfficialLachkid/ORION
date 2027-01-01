begin;

-- The existing exact-revision decision RPC inserts this row inside its transaction.
-- An accepted decision and its first media job therefore commit or roll back together.
create or replace function public.enqueue_clipping_source_after_acceptance()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_input jsonb;
  v_revision text;
  v_key text;
begin
  if new.decision <> 'accepted' then
    return new;
  end if;

  v_input := jsonb_build_object(
    'campaign_id', new.campaign_id,
    'revision_hash', new.revision_hash,
    'decision_id', new.id,
    'source_contract_revision', 'clipping-source-acquisition-v1'
  );
  v_revision := encode(digest(v_input::text, 'sha256'), 'hex');
  v_key := encode(digest(concat_ws(E'\n', 'clipping', 'acquire_campaign_source',
    new.campaign_id::text, v_revision), 'sha256'), 'hex');

  insert into public.orion_jobs (
    namespace, job_type, subject_id, idempotency_key, input_revision,
    status, priority, max_attempts, input_ref,
    discord_channel_id, discord_message_id
  ) values (
    'clipping', 'acquire_campaign_source', new.campaign_id::text, v_key, v_revision,
    'queued', 80, 3, v_input,
    new.discord_channel_id, new.discord_message_id
  ) on conflict (namespace, idempotency_key) do nothing;
  return new;
end;
$$;

drop trigger if exists enqueue_clipping_source_after_acceptance
  on public.clipping_campaign_decisions;
create trigger enqueue_clipping_source_after_acceptance
after insert on public.clipping_campaign_decisions
for each row execute function public.enqueue_clipping_source_after_acceptance();

revoke all on function public.enqueue_clipping_source_after_acceptance()
  from public, anon, authenticated;
grant execute on function public.enqueue_clipping_source_after_acceptance()
  to postgres, service_role;

commit;
