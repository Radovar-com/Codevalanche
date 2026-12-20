-- Codevalanche accounts cluster roles and fresh-cluster preflight.
-- Pure SQL: execute as a direct PostgreSQL superuser connected to postgres.

DO $creator_bootstrap_preflight$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_roles role
    WHERE role.rolname = session_user
      AND role.rolsuper
      AND current_user = session_user
  ) THEN
    RAISE EXCEPTION 'Codevalanche bootstrap requires a direct PostgreSQL superuser session';
  END IF;

  IF EXISTS (
       SELECT 1
       FROM pg_catalog.pg_roles
       WHERE rolname IN (
         'creator_owner',
         'creator_app',
         'creator_provisioner',
         'creator_maintenance_definer',
         'creator_maintenance_app'
       )
     )
     OR EXISTS (
       SELECT 1
       FROM pg_catalog.pg_database
       WHERE datname = 'creator_accounts'
     )
     OR EXISTS (
       SELECT 1
       FROM pg_catalog.pg_database
       WHERE datallowconn
         AND datname NOT IN ('postgres', 'template1')
     )
     OR EXISTS (
       SELECT 1
       FROM pg_catalog.pg_stat_activity
       WHERE backend_type = 'client backend'
         AND pid <> pg_catalog.pg_backend_pid()
     ) THEN
    RAISE EXCEPTION
      'Codevalanche bootstrap needs an otherwise-empty dedicated cluster with no peer sessions';
  END IF;
END
$creator_bootstrap_preflight$;

-- Codevalanche login credentials must not roam through maintenance databases in a
-- shared cluster via PUBLIC CONNECT. The only supported topology is a
-- dedicated Codevalanche Accounts cluster/managed instance.
REVOKE CONNECT, CREATE, TEMPORARY ON DATABASE postgres FROM PUBLIC;
REVOKE CONNECT, CREATE, TEMPORARY ON DATABASE template1 FROM PUBLIC;
REVOKE CONNECT, CREATE, TEMPORARY ON DATABASE template0 FROM PUBLIC;

BEGIN;

CREATE ROLE creator_owner
  LOGIN
  NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS NOREPLICATION;

CREATE ROLE creator_app
  NOLOGIN
  NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS NOREPLICATION;

CREATE ROLE creator_provisioner
  NOLOGIN
  NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS NOREPLICATION;

CREATE ROLE creator_maintenance_definer
  NOLOGIN
  NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS NOREPLICATION;

CREATE ROLE creator_maintenance_app
  NOLOGIN
  NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS NOREPLICATION;

-- creator_owner needs SET-only membership because PostgreSQL requires the
-- migration owner to assume the target SECURITY DEFINER owner while replacing
-- or transferring protected routines. Runtime/operator roles are excluded.
GRANT creator_provisioner TO creator_owner
  WITH INHERIT FALSE, SET TRUE;
GRANT creator_maintenance_definer TO creator_owner
  WITH INHERIT FALSE, SET TRUE;

COMMIT;
