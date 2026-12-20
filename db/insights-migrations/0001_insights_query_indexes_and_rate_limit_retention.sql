-- Codevalanche insights database, migration 0001 (forward-only).
-- Applies on top of the db/insights.sql baseline, in the separate insights
-- database, as the insights schema owner (never a superuser, never the
-- codevalanche_insights_app or maintenance logins), through
--   node --experimental-strip-types scripts/codevalanche-insights-db-migrate.mts
-- which runs it inside one transaction and records its checksum in
-- insights.schema_migrations. Recorded in db/insights-migrations/lineage.json:
-- once applied anywhere this file is immutable; change schema with 0002.
--
-- Every statement is idempotent. On a large populated table an operator may
-- build the same index names beforehand with CREATE INDEX CONCURRENTLY; this
-- migration then only records them instead of holding a write lock while it
-- builds them.
--
-- No row is changed or removed by this migration.

-- Funnel and active-installation reads filter on event_name and a 30-day
-- occurred_at window and read installation_id
-- (lib/codevalanche/accounts/accountInsightsStore.ts, insightsAnalytics).
-- The existing (occurred_at) and (installation_id, event_name, occurred_at)
-- indexes cover the 30-day aggregate and the funnel joins.
CREATE INDEX IF NOT EXISTS event_name_occurred_at_installation_idx
  ON insights.event (event_name, occurred_at, installation_id);

-- Account erasure removes a subject's identified events
-- (scripts/codevalanche-account-erasure.mts: DELETE ... WHERE user_id = $1).
-- Most events are anonymous, so only identified rows are indexed.
CREATE INDEX IF NOT EXISTS event_user_id_idx
  ON insights.event (user_id) WHERE user_id IS NOT NULL;

-- The admin feedback list without a user filter reads the newest 200 rows
-- (ORDER BY created_at DESC LIMIT 200). The existing (user_id, created_at)
-- index serves the per-user list and the erasure delete.
CREATE INDEX IF NOT EXISTS feedback_created_at_idx
  ON insights.feedback (created_at);

-- Bounded pruning takes the oldest expired windows first.
CREATE INDEX IF NOT EXISTS rate_limit_window_start_idx
  ON insights.rate_limit (window_start);

-- Rate-limit buckets are per client address and per account, so expired rows
-- must be removed continuously. The web runtime role is never granted DELETE
-- (db/insights.sql); it may only call this function, which removes at most 500
-- rows whose one-minute window ended more than a minute ago, skipping rows a
-- concurrent request holds. A deleted bucket behaves exactly like an expired
-- one: the next request starts a fresh window.
CREATE OR REPLACE FUNCTION insights.prune_expired_rate_limit(p_max_rows integer)
RETURNS integer
LANGUAGE sql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  WITH doomed AS (
    SELECT r.bucket
    FROM insights.rate_limit r
    WHERE r.window_start < date_trunc('minute', now()) - interval '1 minute'
    ORDER BY r.window_start
    LIMIT LEAST(GREATEST(COALESCE(p_max_rows, 0), 0), 500)
    FOR UPDATE SKIP LOCKED
  ), removed AS (
    DELETE FROM insights.rate_limit r
    USING doomed d
    WHERE r.bucket = d.bucket
    RETURNING 1
  )
  SELECT count(*)::integer FROM removed
$$;

REVOKE ALL ON FUNCTION insights.prune_expired_rate_limit(integer) FROM PUBLIC;

-- The runtime login is created outside SQL files (db/insights.sql). Grant it
-- when it already exists; otherwise the operator grants it with the others:
--   GRANT EXECUTE ON FUNCTION insights.prune_expired_rate_limit(integer) TO codevalanche_insights_app;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'codevalanche_insights_app') THEN
    GRANT EXECUTE ON FUNCTION insights.prune_expired_rate_limit(integer) TO codevalanche_insights_app;
  END IF;
END $$;
