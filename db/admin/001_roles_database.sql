-- Codevalanche accounts database-local privileges.
-- Pure SQL: execute as a direct superuser connected to creator_accounts.

DO $creator_database_bootstrap_preflight$
BEGIN
  IF pg_catalog.current_database() <> 'creator_accounts' THEN
    RAISE EXCEPTION 'Codevalanche database bootstrap must run in creator_accounts';
  END IF;
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_roles role
    WHERE role.rolname = session_user
      AND role.rolsuper
      AND current_user = session_user
  ) THEN
    RAISE EXCEPTION 'Codevalanche database bootstrap requires a direct PostgreSQL superuser session';
  END IF;
END
$creator_database_bootstrap_preflight$;

REVOKE CREATE ON SCHEMA public FROM PUBLIC;
ALTER SCHEMA public OWNER TO creator_owner;
GRANT USAGE ON SCHEMA public TO creator_app;
GRANT USAGE ON SCHEMA public TO creator_provisioner;
GRANT USAGE ON SCHEMA public TO creator_maintenance_definer;
GRANT USAGE ON SCHEMA public TO creator_maintenance_app;

-- Frozen migration 0003 transfers a routine to creator_provisioner. PostgreSQL
-- requires the new owner to hold CREATE at transfer time. Migration 0004
-- revokes this temporary capability after the chain is complete.
GRANT CREATE ON SCHEMA public TO creator_provisioner;

-- Frozen migrations create unqualified public objects. Runtime identities use
-- pg_catalog first and cannot CREATE, preventing function-shadow attacks.
ALTER ROLE creator_owner IN DATABASE creator_accounts
  SET search_path = public, pg_catalog;
ALTER ROLE creator_app IN DATABASE creator_accounts
  SET search_path = pg_catalog, public;
ALTER ROLE creator_provisioner IN DATABASE creator_accounts
  SET search_path = pg_catalog, public;
ALTER ROLE creator_maintenance_definer IN DATABASE creator_accounts
  SET search_path = pg_catalog, public;
ALTER ROLE creator_maintenance_app IN DATABASE creator_accounts
  SET search_path = pg_catalog, public;
