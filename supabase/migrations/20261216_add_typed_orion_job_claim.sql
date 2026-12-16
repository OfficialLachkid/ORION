create or replace function public.claim_orion_jobs_by_type(
  p_namespace text,
  p_worker_id text,
  p_job_types text[],
  p_limit integer default 1,
  p_lease_seconds integer default 900
)
returns setof public.orion_jobs
language plpgsql
security definer
set search_path = public
as $$
begin
  if p_namespace is null or btrim(p_namespace) = '' then
    raise exception 'namespace is required';
  end if;
  if p_worker_id is null or btrim(p_worker_id) = '' then
    raise exception 'worker id is required';
  end if;
  if p_job_types is null or cardinality(p_job_types) < 1
      or exists (select 1 from unnest(p_job_types) as value where value is null or btrim(value) = '') then
    raise exception 'at least one non-empty job type is required';
  end if;
  if p_limit < 1 or p_limit > 25 then
    raise exception 'claim limit must be between 1 and 25';
  end if;
  if p_lease_seconds < 30 or p_lease_seconds > 14400 then
    raise exception 'lease must be between 30 and 14400 seconds';
  end if;

  return query
  with candidates as (
    select id
    from public.orion_jobs
    where namespace = p_namespace
      and job_type = any(p_job_types)
      and status in ('queued', 'retry', 'waiting_for_resources')
      and attempt_count < max_attempts
      and (next_retry_at is null or next_retry_at <= timezone('utc', now()))
    order by priority desc, created_at asc
    for update skip locked
    limit p_limit
  )
  update public.orion_jobs as job
  set status = 'running',
      attempt_count = job.attempt_count + 1,
      worker_id = p_worker_id,
      claim_token = gen_random_uuid(),
      claimed_at = timezone('utc', now()),
      heartbeat_at = timezone('utc', now()),
      lease_expires_at = timezone('utc', now()) + make_interval(secs => p_lease_seconds),
      next_retry_at = null,
      last_error = ''
  from candidates
  where job.id = candidates.id
  returning job.*;
end;
$$;

revoke all on function public.claim_orion_jobs_by_type(text, text, text[], integer, integer)
from public, anon, authenticated;
grant execute on function public.claim_orion_jobs_by_type(text, text, text[], integer, integer)
to service_role;
