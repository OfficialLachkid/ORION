-- Read-only ORION Supabase performance snapshot.
-- Run at t0, +1h, +24h, and +48h. Never reset statistics during the window.

select now() as captured_at, datname, stats_reset, xact_commit, xact_rollback,
       blks_read, blks_hit, temp_files, temp_bytes, deadlocks,
       sessions, sessions_abandoned, sessions_fatal, sessions_killed
from pg_stat_database
where datname = current_database();

select now() as captured_at, stats_reset
from pg_stat_statements_info;

select now() as captured_at, queryid, calls, rows,
       total_exec_time, mean_exec_time,
       shared_blks_hit, shared_blks_read,
       temp_blks_read, temp_blks_written,
       wal_records, wal_fpi, wal_bytes,
       left(regexp_replace(query, '\s+', ' ', 'g'), 240) as query_sample
from pg_stat_statements
where query ilike '%video_publications%'
   or query ilike '%video_analytics%'
order by wal_bytes desc nulls last, total_exec_time desc
limit 100;

select now() as captured_at, wal_records, wal_fpi, wal_bytes,
       wal_buffers_full, wal_write, wal_sync, stats_reset
from pg_stat_wal;

select now() as captured_at, relname,
       n_live_tup, n_dead_tup,
       n_tup_ins, n_tup_upd, n_tup_hot_upd, n_tup_del,
       vacuum_count, autovacuum_count, analyze_count, autoanalyze_count,
       pg_total_relation_size(relid) as total_relation_bytes
from pg_stat_user_tables
where relname in ('video_publications', 'video_analytics')
order by relname;

select now() as captured_at, state, wait_event_type, wait_event,
       count(*) as connections,
       max(now() - xact_start) filter (where xact_start is not null) as longest_transaction
from pg_stat_activity
where datname = current_database()
group by state, wait_event_type, wait_event
order by connections desc;
