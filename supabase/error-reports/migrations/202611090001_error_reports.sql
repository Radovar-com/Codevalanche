-- Opt-in error reports from the desktop app (Maintainer, 8 Nov 2026).
-- Additive only: one table, two service-role-only functions, no change to
-- the account tables. Rows carry no user id, no installation id, no IP and no
-- free text: every column is checked against a closed list or a fixed shape.
begin;

create table public.codevalanche_error_reports (
 id bigint generated always as identity primary key,
 app_version text not null check (app_version ~ '^[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,4}$'),
 os text not null check (os ~ '^(windows|macos|linux)( [0-9]{1,2})?$'),
 code text not null check (code in ('AGENT_START_FAILED','AGENT_RUN_FAILED','PROVIDER_CONNECTION_LOST','PROVIDER_SIGN_IN_REQUIRED','PROVIDER_USAGE_LIMIT','LOCAL_MODEL_UNREACHABLE','UPDATE_CHECK_FAILED','UPDATE_INSTALL_FAILED','UPDATE_ROLLED_BACK','MISSION_FAILED','SCREEN_CRASHED','APP_SCRIPT_ERROR','APP_UNHANDLED_REJECTION','UNKNOWN')),
 screen text not null check (screen in ('home','new_task','conversation','projects','missions','tasks','settings','settings_ais','updates','sign_in','other')),
 step text not null check (step in ('start_app','load_screen','start_agent','send_message','receive_answer','connect_ai','sign_in','check_update','install_update','run_mission','other')),
 ai text not null check (ai in ('codex','claude_code','gemini','local_model','api_key','none')),
 occurred_hour timestamptz not null check (date_trunc('hour', occurred_hour) = occurred_hour),
 received_at timestamptz not null default now()
);
create index codevalanche_error_reports_received_at on public.codevalanche_error_reports (received_at);

-- Same rule as the account tables: RLS on, no anon/authenticated grants or
-- policies; only the Edge Function (service role) writes and reads.
alter table public.codevalanche_error_reports enable row level security;
revoke all on public.codevalanche_error_reports from public, anon, authenticated;
grant select, insert, delete on public.codevalanche_error_reports to service_role;

-- "Erori principale": the most frequent errors in the last p_days days, with
-- the previous period of the same length for the trend.
create function public.codevalanche_error_top(p_days integer default 7)
returns table(code text, screen text, step text, ai text, reports bigint, previous_reports bigint, versions text[], first_seen timestamptz, last_seen timestamptz)
language sql stable security definer set search_path = '' as $$
 with bounds as (select least(greatest(coalesce(p_days, 7), 1), 90) as days),
 current_rows as (
  select r.* from public.codevalanche_error_reports r, bounds b
  where r.received_at >= now() - make_interval(days => b.days)
 ),
 previous_rows as (
  select r.code, r.screen, r.step, r.ai, count(*) as n from public.codevalanche_error_reports r, bounds b
  where r.received_at >= now() - make_interval(days => b.days * 2) and r.received_at < now() - make_interval(days => b.days)
  group by 1,2,3,4
 )
 select c.code, c.screen, c.step, c.ai, count(*)::bigint as reports,
  coalesce(max(p.n), 0)::bigint as previous_reports,
  array_agg(distinct c.app_version order by c.app_version) as versions,
  (select min(a.received_at) from public.codevalanche_error_reports a where a.code=c.code and a.screen=c.screen and a.step=c.step and a.ai=c.ai) as first_seen,
  max(c.received_at) as last_seen
 from current_rows c
 left join previous_rows p on p.code=c.code and p.screen=c.screen and p.step=c.step and p.ai=c.ai
 group by c.code, c.screen, c.step, c.ai
 order by reports desc, last_seen desc
 limit 50
$$;
revoke all on function public.codevalanche_error_top(integer) from public, anon, authenticated;
grant execute on function public.codevalanche_error_top(integer) to service_role;

-- 90-day retention, run by the Edge Function and by pg_cron where present.
create function public.codevalanche_error_reports_purge()
returns bigint language plpgsql security definer set search_path = '' as $$
declare v_deleted bigint;
begin
 delete from public.codevalanche_error_reports where received_at < now() - interval '90 days';
 get diagnostics v_deleted = row_count;
 return v_deleted;
end;
$$;
revoke all on function public.codevalanche_error_reports_purge() from public, anon, authenticated;
grant execute on function public.codevalanche_error_reports_purge() to service_role;

do $$
begin
 if exists (select 1 from pg_extension where extname = 'pg_cron') then
  perform cron.schedule('codevalanche-error-reports-purge', '17 3 * * *', 'select public.codevalanche_error_reports_purge()');
 end if;
end;
$$;

commit;
