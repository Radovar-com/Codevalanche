-- Run once in a SEPARATE insights database as its migration owner.
-- Does not alter the fingerprint-protected public accounts schema.
-- This is the baseline only. Every later change is a forward-only migration in
-- db/insights-migrations, applied afterwards (still as the schema owner) by
-- scripts/codevalanche-insights-db-migrate.mts.
BEGIN;
CREATE SCHEMA IF NOT EXISTS insights;
REVOKE ALL ON SCHEMA insights FROM PUBLIC;
CREATE TABLE insights.event (
 id uuid PRIMARY KEY, installation_id uuid NOT NULL, user_id uuid,
 event_name text NOT NULL, platform text NOT NULL, app_version text NOT NULL DEFAULT '',
 occurred_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON insights.event (occurred_at);
CREATE INDEX ON insights.event (installation_id,event_name,occurred_at);
CREATE TABLE insights.feedback (
 id uuid PRIMARY KEY, user_id uuid, description text NOT NULL CHECK(length(description)<=5000),
 category text NOT NULL, platform text NOT NULL, app_version text NOT NULL DEFAULT '',
 screen text NOT NULL DEFAULT '', error_code text NOT NULL DEFAULT '',
 status text NOT NULL DEFAULT 'new' CHECK(status IN ('new','reviewing','resolved','dismissed')),
 created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON insights.feedback (user_id,created_at);
CREATE TABLE insights.audit (
 id uuid PRIMARY KEY, action text NOT NULL, user_id uuid, outcome text NOT NULL,
 actor text NOT NULL DEFAULT 'admin', created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE insights.rate_limit (bucket text PRIMARY KEY, window_start timestamptz NOT NULL, requests integer NOT NULL);
-- A verified cross-reference, not a second user directory. Created only after
-- signed authentication resolves/provisions the canonical product account.
CREATE TABLE insights.account_reference (subject uuid PRIMARY KEY, app_user_id uuid NOT NULL UNIQUE);
CREATE TABLE insights.deletion_job (
 subject uuid PRIMARY KEY, app_user_id uuid NOT NULL, due_at timestamptz,
 state text NOT NULL DEFAULT 'requested' CHECK(state IN ('requested','scheduled','identity_deleted','completed')),
 created_at timestamptz NOT NULL DEFAULT now()
);
-- This is written only by the separate erasure maintenance role. A writable
-- web deletion_job is never sufficient authority to erase an identity after
-- its core account has disappeared. Retain this minimal recovery record with
-- the deletion job until the documented erasure-audit retention deadline.
CREATE TABLE insights.erasure_receipt (
 subject uuid PRIMARY KEY, app_user_id uuid NOT NULL UNIQUE,
 canonical_due_at timestamptz NOT NULL,
 authorized_at timestamptz NOT NULL DEFAULT now()
);
REVOKE ALL ON insights.erasure_receipt FROM PUBLIC;
-- Create a distinct LOGIN role externally with a generated password. Never use
-- the schema owner, account migration credential, or a superuser in the server.
-- GRANT USAGE ON SCHEMA insights TO codevalanche_insights_app;
-- GRANT SELECT, INSERT ON insights.event, insights.audit TO codevalanche_insights_app;
-- GRANT SELECT, INSERT, UPDATE ON insights.feedback, insights.rate_limit TO codevalanche_insights_app;
-- GRANT SELECT, INSERT ON insights.account_reference TO codevalanche_insights_app;
-- GRANT SELECT, INSERT, UPDATE ON insights.deletion_job TO codevalanche_insights_app;
-- After db/insights-migrations/0001 (granted there when the login already exists):
-- GRANT EXECUTE ON FUNCTION insights.prune_expired_rate_limit(integer) TO codevalanche_insights_app;
-- A separate scheduled maintenance role should expire events after 90 days and
-- feedback after the documented support retention window. Expired rate buckets
-- are removed by the runtime through that bounded function, not by DELETE.
COMMIT;

-- Provision codevalanche_insights_maintenance as a separate LOGIN role with
-- no role memberships, ownership, SUPERUSER, BYPASSRLS, CREATEROLE or CREATEDB.
-- Keep its password only in CODEVALANCHE_INSIGHTS_MAINTENANCE_URL for the CLI.
-- GRANT USAGE ON SCHEMA insights TO codevalanche_insights_maintenance;
-- GRANT SELECT, UPDATE ON insights.deletion_job TO codevalanche_insights_maintenance;
-- GRANT SELECT, INSERT ON insights.erasure_receipt TO codevalanche_insights_maintenance;
-- GRANT DELETE ON insights.event, insights.feedback, insights.account_reference TO codevalanche_insights_maintenance;
-- GRANT SELECT (user_id) ON insights.event, insights.feedback TO codevalanche_insights_maintenance;
-- GRANT SELECT (subject,app_user_id) ON insights.account_reference TO codevalanche_insights_maintenance;
-- NEVER grant receipt access or DELETE to codevalanche_insights_app.
-- Queue rows are untrusted hints. The worker must not create canonical account
-- deletion requests from them: it only reconciles already-pending core requests.
-- A requested job left behind before the authenticated core request committed
-- stays blocked until the user retries that authenticated operation.
