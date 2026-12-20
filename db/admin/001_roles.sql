-- Codevalanche accounts - fresh-cluster bootstrap. PRIVILEGED: run as a direct
-- PostgreSQL superuser BEFORE applying db/migrations/*.sql.
\set ON_ERROR_STOP on
--
-- Usage:
--   psql -d postgres -f db/admin/001_roles.sql
--
-- This psql wrapper deliberately delegates every non-interactive operation to
-- pure-SQL files. The same files are executed verbatim by the live verifier, so
-- the tested bootstrap and the operator bootstrap cannot drift.
--
-- The script prompts with psql \password after the fenced roles/database are
-- created. Cleartext secrets therefore never appear in argv, shell history, or
-- generic SQL logs. Use three distinct random secrets of at least 32 characters.

\ir 001_roles_cluster.sql
\ir 001_database_create.sql
\ir 001_database_acl.sql
\connect creator_accounts
\ir 001_roles_database.sql

-- psql's \password command avoids placing cleartext in SQL. The finalizer
-- verifies that SCRAM verifiers exist before enabling runtime/operator LOGIN.
SET password_encryption = 'scram-sha-256';
\echo 'Enter a distinct 32+ character password for creator_owner (migration only).'
\password creator_owner
\echo 'Enter a distinct 32+ character password for creator_app (runtime).'
\password creator_app
\echo 'Enter a distinct 32+ character password for creator_maintenance_app (operator).'
\password creator_maintenance_app
