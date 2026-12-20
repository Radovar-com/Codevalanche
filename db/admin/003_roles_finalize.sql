-- Codevalanche accounts - enable runtime logins only after migration 0004 committed.
--
-- Run as a PostgreSQL instance administrator connected to creator_accounts.
-- Only a fresh 001 -> migrations 0001..0004 database is supported. Runtime and
-- operator stay NOLOGIN, without CONNECT, until every check below succeeds.
--
--   psql -v ON_ERROR_STOP=1 -d creator_accounts \
--     -f db/admin/003_roles_finalize.sql
--
-- This file is pure SQL so the live verifier executes the exact same
-- finalization contract as an operator. No psql meta-command is required.

BEGIN;

DO $creator_finalize_preflight$
DECLARE
  v_owner pg_catalog.pg_roles%ROWTYPE;
  v_runtime pg_catalog.pg_roles%ROWTYPE;
  v_provisioner pg_catalog.pg_roles%ROWTYPE;
  v_definer pg_catalog.pg_roles%ROWTYPE;
  v_operator pg_catalog.pg_roles%ROWTYPE;
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_roles role
    WHERE role.rolname = session_user
      AND role.rolsuper
      AND current_user = session_user
  ) THEN
    RAISE EXCEPTION
      '003_roles_finalize.sql requires a direct PostgreSQL superuser session';
  END IF;

  IF pg_catalog.current_database() <> 'creator_accounts' THEN
    RAISE EXCEPTION 'finalizer must run in the dedicated creator_accounts database';
  END IF;

  IF pg_catalog.to_regclass('public.schema_migrations') IS NULL THEN
    RAISE EXCEPTION
      'schema_migrations is missing; the migration chain has not run';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM public.schema_migrations
    WHERE name = '0004_accounts_privilege_narrowing.sql'
  ) THEN
    RAISE EXCEPTION
      'migration 0004 must be committed before runtime logins are enabled';
  END IF;

  SELECT * INTO v_owner
  FROM pg_catalog.pg_roles
  WHERE rolname = 'creator_owner';
  SELECT * INTO v_runtime
  FROM pg_catalog.pg_roles
  WHERE rolname = 'creator_app';
  SELECT * INTO v_provisioner
  FROM pg_catalog.pg_roles
  WHERE rolname = 'creator_provisioner';
  SELECT * INTO v_definer
  FROM pg_catalog.pg_roles
  WHERE rolname = 'creator_maintenance_definer';
  SELECT * INTO v_operator
  FROM pg_catalog.pg_roles
  WHERE rolname = 'creator_maintenance_app';

  IF v_owner.rolname IS NULL
     OR v_runtime.rolname IS NULL
     OR v_provisioner.rolname IS NULL
     OR v_definer.rolname IS NULL
     OR v_operator.rolname IS NULL THEN
    RAISE EXCEPTION 'Codevalanche runtime/authority roles are incomplete';
  END IF;

  IF NOT v_owner.rolcanlogin
     OR v_owner.rolsuper
     OR v_owner.rolinherit
     OR v_owner.rolbypassrls
     OR v_owner.rolcreaterole
     OR v_owner.rolcreatedb
     OR v_owner.rolreplication
     OR v_runtime.rolcanlogin
     OR v_runtime.rolsuper
     OR v_runtime.rolinherit
     OR v_runtime.rolbypassrls
     OR v_runtime.rolcreaterole
     OR v_runtime.rolcreatedb
     OR v_runtime.rolreplication
     OR v_operator.rolcanlogin
     OR v_operator.rolsuper
     OR v_operator.rolinherit
     OR v_operator.rolbypassrls
     OR v_operator.rolcreaterole
     OR v_operator.rolcreatedb
     OR v_operator.rolreplication
     OR v_provisioner.rolcanlogin
     OR v_provisioner.rolsuper
     OR v_provisioner.rolinherit
     OR v_provisioner.rolbypassrls
     OR v_provisioner.rolcreaterole
     OR v_provisioner.rolcreatedb
     OR v_provisioner.rolreplication
     OR v_definer.rolcanlogin
     OR v_definer.rolsuper
     OR v_definer.rolinherit
     OR v_definer.rolbypassrls
     OR v_definer.rolcreaterole
     OR v_definer.rolcreatedb
     OR v_definer.rolreplication THEN
    RAISE EXCEPTION 'Codevalanche roles are not in the fenced least-privilege state';
  END IF;

  IF (
       SELECT owner_role.rolname <> 'creator_owner'
       FROM pg_catalog.pg_database database
       JOIN pg_catalog.pg_roles owner_role ON owner_role.oid = database.datdba
       WHERE database.datname = pg_catalog.current_database()
     )
     OR (
       SELECT owner_role.rolname <> 'creator_owner'
       FROM pg_catalog.pg_namespace namespace
       JOIN pg_catalog.pg_roles owner_role ON owner_role.oid = namespace.nspowner
       WHERE namespace.nspname = 'public'
     )
     OR pg_catalog.has_schema_privilege('creator_app', 'public', 'CREATE')
     OR pg_catalog.has_schema_privilege('creator_maintenance_app', 'public', 'CREATE')
     OR pg_catalog.has_schema_privilege('creator_provisioner', 'public', 'CREATE')
     OR pg_catalog.has_schema_privilege('creator_maintenance_definer', 'public', 'CREATE')
     OR EXISTS (
       SELECT 1
       FROM pg_catalog.pg_namespace namespace
       CROSS JOIN LATERAL pg_catalog.aclexplode(
         COALESCE(
           namespace.nspacl,
           pg_catalog.acldefault('n'::"char", namespace.nspowner)
         )
       ) privilege
       WHERE namespace.nspname = 'public'
         AND privilege.grantee = 0
     )
     OR pg_catalog.has_database_privilege(
       'creator_app',
       pg_catalog.current_database(),
       'CREATE'
     )
     OR pg_catalog.has_database_privilege(
       'creator_maintenance_app',
       pg_catalog.current_database(),
       'CREATE'
     )
     OR pg_catalog.has_database_privilege(
       'creator_app',
       pg_catalog.current_database(),
       'TEMPORARY'
     )
     OR pg_catalog.has_database_privilege(
       'creator_maintenance_app',
       pg_catalog.current_database(),
       'TEMPORARY'
     )
     OR pg_catalog.pg_has_role('creator_app', 'creator_provisioner', 'SET')
     OR pg_catalog.pg_has_role('creator_app', 'creator_maintenance_definer', 'SET')
     OR EXISTS (
       SELECT 1
       FROM pg_catalog.pg_auth_members membership
       JOIN pg_catalog.pg_roles member_role ON member_role.oid = membership.member
       JOIN pg_catalog.pg_roles granted_role ON granted_role.oid = membership.roleid
       WHERE member_role.rolname IN ('creator_app', 'creator_maintenance_app')
          OR granted_role.rolname IN ('creator_app', 'creator_maintenance_app')
  ) THEN
    RAISE EXCEPTION 'runtime/operator role can create objects or assume another role';
  END IF;

  IF EXISTS (
       SELECT 1
       FROM pg_catalog.pg_auth_members membership
       JOIN pg_catalog.pg_roles member_role ON member_role.oid = membership.member
       JOIN pg_catalog.pg_roles granted_role ON granted_role.oid = membership.roleid
       WHERE (
         member_role.rolname IN (
           'creator_owner',
           'creator_app',
           'creator_provisioner',
           'creator_maintenance_definer',
           'creator_maintenance_app'
         )
         OR granted_role.rolname IN (
           'creator_owner',
           'creator_app',
           'creator_provisioner',
           'creator_maintenance_definer',
           'creator_maintenance_app'
         )
       )
       AND NOT (
         member_role.rolname = 'creator_owner'
         AND granted_role.rolname IN (
           'creator_provisioner',
           'creator_maintenance_definer'
         )
         AND NOT membership.admin_option
         AND NOT membership.inherit_option
         AND membership.set_option
       )
     )
     OR (
       SELECT pg_catalog.count(*) <> 2
       FROM pg_catalog.pg_auth_members membership
       JOIN pg_catalog.pg_roles member_role ON member_role.oid = membership.member
       JOIN pg_catalog.pg_roles granted_role ON granted_role.oid = membership.roleid
       WHERE member_role.rolname = 'creator_owner'
         AND granted_role.rolname IN (
           'creator_provisioner',
           'creator_maintenance_definer'
         )
         AND NOT membership.admin_option
         AND NOT membership.inherit_option
         AND membership.set_option
     ) THEN
    RAISE EXCEPTION 'Codevalanche role membership graph is not exact';
  END IF;

  IF EXISTS (
       SELECT 1
       FROM pg_catalog.pg_database database
       WHERE database.datallowconn
         AND database.datname <> pg_catalog.current_database()
         AND (
           pg_catalog.has_database_privilege(
             'creator_app',
             database.oid,
             'CONNECT'
           )
           OR pg_catalog.has_database_privilege(
             'creator_maintenance_app',
             database.oid,
             'CONNECT'
           )
         )
     ) THEN
    RAISE EXCEPTION 'Codevalanche login roles can connect outside the dedicated accounts database';
  END IF;

  IF (
       SELECT pg_catalog.count(*) <> 3
         OR pg_catalog.count(DISTINCT auth.rolpassword) <> 3
         OR pg_catalog.bool_or(
           auth.rolpassword IS NULL
           OR auth.rolpassword NOT LIKE 'SCRAM-SHA-256$%'
         )
       FROM pg_catalog.pg_authid auth
       WHERE auth.rolname IN (
         'creator_owner',
         'creator_app',
         'creator_maintenance_app'
       )
     ) THEN
    RAISE EXCEPTION 'Codevalanche owner/runtime/operator need independently stored SCRAM password verifiers';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_proc procedure
    JOIN pg_catalog.pg_namespace namespace ON namespace.oid = procedure.pronamespace
    JOIN pg_catalog.pg_roles owner_role ON owner_role.oid = procedure.proowner
    WHERE namespace.nspname = 'public'
      AND procedure.proname = 'creator_provision_account'
      AND procedure.proargtypes = '25 25 25 25 25 16 25 16'::oidvector
      AND owner_role.rolname = 'creator_provisioner'
      AND procedure.prosecdef
  ) OR NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_proc procedure
    JOIN pg_catalog.pg_namespace namespace ON namespace.oid = procedure.pronamespace
    JOIN pg_catalog.pg_roles owner_role ON owner_role.oid = procedure.proowner
    WHERE namespace.nspname = 'public'
      AND procedure.proname = 'creator_purge_account'
      AND procedure.proargtypes = '2950'::oidvector
      AND owner_role.rolname = 'creator_maintenance_definer'
      AND procedure.prosecdef
  ) THEN
    RAISE EXCEPTION 'protected provisioning/purge routines are missing or mis-owned';
  END IF;

  IF EXISTS (
       SELECT 1
       FROM pg_catalog.pg_proc procedure
       JOIN pg_catalog.pg_namespace namespace ON namespace.oid = procedure.pronamespace
       CROSS JOIN LATERAL pg_catalog.aclexplode(
         COALESCE(
           procedure.proacl,
           pg_catalog.acldefault('f'::"char", procedure.proowner)
         )
       ) privilege
       WHERE namespace.nspname = 'public'
         AND (
           procedure.oid = pg_catalog.to_regprocedure(
             'public.creator_provision_account(text,text,text,text,text,boolean,text,boolean)'
           )
           OR procedure.oid = pg_catalog.to_regprocedure(
             'public.creator_purge_account(uuid)'
           )
         )
         AND privilege.grantee = 0
     )
     OR NOT pg_catalog.has_function_privilege(
       'creator_app',
       'public.creator_provision_account(text,text,text,text,text,boolean,text,boolean)',
       'EXECUTE'
     )
     OR NOT pg_catalog.has_function_privilege(
       'creator_maintenance_app',
       'public.creator_purge_account(uuid)',
       'EXECUTE'
     ) THEN
    RAISE EXCEPTION 'protected routine EXECUTE ACLs are not exact';
  END IF;
END
$creator_finalize_preflight$;

DO $creator_schema_contract$
DECLARE
  v_expected_tables constant text[] := ARRAY[
    'account_deletion_request',
    'account_device',
    'app_user',
    'audit_event',
    'auth_identity',
    'email_address',
    'outbox_event',
    'schema_migrations',
    'tenant',
    'tenant_membership',
    'terms_acceptance',
    'user_consent'
  ];
  v_expected_sequences constant text[] := ARRAY[
    'audit_event_id_seq',
    'outbox_event_id_seq'
  ];
  v_expected_rls_tables constant text[] := ARRAY[
    'account_deletion_request',
    'account_device',
    'app_user',
    'audit_event',
    'auth_identity',
    'email_address',
    'outbox_event',
    'tenant',
    'tenant_membership',
    'terms_acceptance',
    'user_consent'
  ];
  v_expected_policies constant text[] := ARRAY[
    'account_deletion_request_scope',
    'account_device_scope',
    'app_user_self',
    'audit_event_provisioner',
    'auth_identity_scope',
    'email_address_scope',
    'outbox_event_provisioner',
    'tenant_member_visibility',
    'tenant_membership_scope',
    'terms_acceptance_scope',
    'user_consent_scope'
  ];
  v_expected_schema_fingerprint constant text :=
    'edf59ba6bfcb78a010da2d7c562b1a85bfbe2033847a97f90bf77b1555d68fb9';
  v_actual_schema_fingerprint text;
BEGIN
  IF EXISTS (
       SELECT 1
       FROM pg_catalog.pg_namespace namespace
       WHERE namespace.nspname NOT LIKE 'pg\_%' ESCAPE '\'
         AND namespace.nspname <> 'information_schema'
         AND namespace.nspname <> 'public'
     ) THEN
    RAISE EXCEPTION 'unexpected user schema exists in Codevalanche accounts database';
  END IF;

  IF EXISTS (
       SELECT 1
       FROM pg_catalog.unnest(v_expected_tables) expected(name)
       WHERE NOT EXISTS (
         SELECT 1
         FROM pg_catalog.pg_class relation
         JOIN pg_catalog.pg_namespace namespace
           ON namespace.oid = relation.relnamespace
         WHERE namespace.nspname = 'public'
           AND relation.relname = expected.name
           AND relation.relkind = 'r'
       )
     )
     OR EXISTS (
       SELECT 1
       FROM pg_catalog.pg_class relation
       JOIN pg_catalog.pg_namespace namespace
         ON namespace.oid = relation.relnamespace
       WHERE namespace.nspname = 'public'
         AND relation.relkind IN ('r', 'p', 'v', 'm', 'f')
         AND NOT (relation.relname = ANY(v_expected_tables))
     )
     OR EXISTS (
       SELECT 1
       FROM pg_catalog.unnest(v_expected_sequences) expected(name)
       WHERE NOT EXISTS (
         SELECT 1
         FROM pg_catalog.pg_class relation
         JOIN pg_catalog.pg_namespace namespace
           ON namespace.oid = relation.relnamespace
         WHERE namespace.nspname = 'public'
           AND relation.relname = expected.name
           AND relation.relkind = 'S'
       )
     )
     OR EXISTS (
       SELECT 1
       FROM pg_catalog.pg_class relation
       JOIN pg_catalog.pg_namespace namespace
         ON namespace.oid = relation.relnamespace
       WHERE namespace.nspname = 'public'
         AND relation.relkind = 'S'
         AND NOT (relation.relname = ANY(v_expected_sequences))
     ) THEN
    RAISE EXCEPTION 'Codevalanche relation/sequence set is not exact';
  END IF;

  IF EXISTS (
       SELECT 1
       FROM pg_catalog.pg_class relation
       JOIN pg_catalog.pg_namespace namespace
         ON namespace.oid = relation.relnamespace
       JOIN pg_catalog.pg_roles owner_role
         ON owner_role.oid = relation.relowner
       WHERE namespace.nspname = 'public'
         AND relation.relkind IN ('r', 'S')
         AND owner_role.rolname <> 'creator_owner'
     ) THEN
    RAISE EXCEPTION 'Codevalanche tables/sequences are not owned by creator_owner';
  END IF;

  IF EXISTS (
       SELECT 1
       FROM pg_catalog.unnest(v_expected_rls_tables) expected(name)
       LEFT JOIN pg_catalog.pg_class relation
         ON relation.relname = expected.name
        AND relation.relnamespace = 'public'::pg_catalog.regnamespace
       WHERE relation.oid IS NULL
          OR NOT relation.relrowsecurity
          OR NOT relation.relforcerowsecurity
     )
     OR EXISTS (
       SELECT 1
       FROM pg_catalog.pg_class relation
       WHERE relation.relnamespace = 'public'::pg_catalog.regnamespace
         AND relation.relkind = 'r'
         AND relation.relname <> 'schema_migrations'
         AND NOT (relation.relname = ANY(v_expected_rls_tables))
     ) THEN
    RAISE EXCEPTION 'Codevalanche FORCE RLS contract is incomplete';
  END IF;

  IF (
       SELECT pg_catalog.count(*) <> pg_catalog.array_length(v_expected_policies, 1)
       FROM pg_catalog.pg_policy policy
       JOIN pg_catalog.pg_class relation ON relation.oid = policy.polrelid
       WHERE relation.relnamespace = 'public'::pg_catalog.regnamespace
     )
     OR EXISTS (
       SELECT 1
       FROM pg_catalog.pg_policy policy
       JOIN pg_catalog.pg_class relation ON relation.oid = policy.polrelid
       WHERE relation.relnamespace = 'public'::pg_catalog.regnamespace
         AND (
           NOT (policy.polname = ANY(v_expected_policies))
           OR NOT policy.polpermissive
           OR policy.polcmd <> '*'
           OR policy.polroles IS DISTINCT FROM ARRAY[0::oid]
         )
     )
     OR EXISTS (
       SELECT 1
       FROM pg_catalog.unnest(v_expected_policies) expected(name)
       WHERE NOT EXISTS (
         SELECT 1
         FROM pg_catalog.pg_policy policy
         JOIN pg_catalog.pg_class relation ON relation.oid = policy.polrelid
         WHERE relation.relnamespace = 'public'::pg_catalog.regnamespace
           AND policy.polname = expected.name
       )
     ) THEN
    RAISE EXCEPTION 'Codevalanche RLS policy set is not exact';
  END IF;

  IF (
       SELECT pg_catalog.count(*) <> 1
       FROM pg_catalog.pg_trigger trigger
       JOIN pg_catalog.pg_class relation ON relation.oid = trigger.tgrelid
       WHERE relation.relnamespace = 'public'::pg_catalog.regnamespace
         AND NOT trigger.tgisinternal
     )
     OR NOT EXISTS (
       SELECT 1
       FROM pg_catalog.pg_trigger trigger
       JOIN pg_catalog.pg_class relation ON relation.oid = trigger.tgrelid
       JOIN pg_catalog.pg_proc procedure ON procedure.oid = trigger.tgfoid
       WHERE relation.relnamespace = 'public'::pg_catalog.regnamespace
         AND relation.relname = 'audit_event'
         AND trigger.tgname = 'audit_event_no_update_delete'
         AND trigger.tgenabled = 'O'
         AND procedure.oid = pg_catalog.to_regprocedure(
           'public.audit_event_append_only()'
         )
     ) THEN
    RAISE EXCEPTION 'Codevalanche audit trigger set is not exact';
  END IF;

  IF (
       SELECT pg_catalog.count(*) <> 11
       FROM pg_catalog.pg_proc procedure
       WHERE procedure.pronamespace = 'public'::pg_catalog.regnamespace
         AND procedure.prokind = 'f'
     )
     OR EXISTS (
       SELECT 1
       FROM pg_catalog.pg_proc procedure
       JOIN pg_catalog.pg_roles owner_role ON owner_role.oid = procedure.proowner
       WHERE procedure.pronamespace = 'public'::pg_catalog.regnamespace
         AND procedure.prokind = 'f'
         AND (
           (procedure.proname, procedure.proargtypes::text) NOT IN (
             ('audit_event_append_only', ''),
             ('creator_cancel_account_deletion', ''),
             ('creator_current_app_user_id', ''),
             ('creator_lock_session_authorization', '2950 2950'),
             ('creator_outbox_ack', '20 2950'),
             ('creator_outbox_claim', '23 23'),
             ('creator_provision_account', '25 25 25 25 25 16 25 16'),
             ('creator_provisioning_active', ''),
             ('creator_purge_account', '2950'),
             ('creator_record_audit_event', '2950 2950 25 3802'),
             ('creator_request_account_deletion', '')
           )
           OR (
             procedure.proname IN (
               'audit_event_append_only',
               'creator_current_app_user_id',
               'creator_provisioning_active'
             )
             AND (
               owner_role.rolname <> 'creator_owner'
               OR procedure.prosecdef
               OR procedure.proconfig IS DISTINCT FROM ARRAY['search_path=pg_catalog']
             )
           )
           OR (
             procedure.proname IN (
               'creator_cancel_account_deletion',
               'creator_lock_session_authorization',
               'creator_outbox_ack',
               'creator_outbox_claim',
               'creator_provision_account',
               'creator_record_audit_event',
               'creator_request_account_deletion'
             )
             AND (
               owner_role.rolname <> 'creator_provisioner'
               OR NOT procedure.prosecdef
               OR procedure.proconfig IS DISTINCT FROM ARRAY['search_path=public, pg_temp']
             )
           )
           OR (
             procedure.proname = 'creator_purge_account'
             AND (
               owner_role.rolname <> 'creator_maintenance_definer'
               OR NOT procedure.prosecdef
               OR procedure.proconfig IS DISTINCT FROM ARRAY['search_path=public, pg_temp']
             )
           )
           OR procedure.proleakproof
         )
     ) THEN
    RAISE EXCEPTION 'Codevalanche routine signatures/owners/security settings are not exact';
  END IF;

  IF EXISTS (
       SELECT 1
       FROM (
         VALUES
           (
             '0001_accounts_core.sql',
             '833bfa0703539fbfaf6e3e664172cdd6ab6de12cc1223e951a9c5ea97a68960e'
           ),
           (
             '0002_accounts_rls.sql',
             'af95d827a2562f517bbdd5326ad4213ad8cfa55e68a660dbec38d41fe5a971c0'
           ),
           (
             '0003_accounts_provisioning_hardening.sql',
             '6c6d4a3ddd8b3348c7044ea5cf9d890052b4c4256b5ea867329ecac0d693846e'
           ),
           (
              '0004_accounts_privilege_narrowing.sql',
              '9786b85438ccb9a10385c4fec3c869cecec3ccc01a8a7e143eeaeec23eeb4de8'
           )
       ) AS expected(name, checksum)
       FULL JOIN public.schema_migrations migration
         ON migration.name = expected.name
        AND migration.checksum = expected.checksum
       WHERE expected.name IS NULL
          OR migration.name IS NULL
     ) THEN
    RAISE EXCEPTION 'Codevalanche migration ledger is not the exact fresh chain';
  END IF;

  IF EXISTS (
       SELECT 1
       FROM pg_catalog.pg_default_acl default_acl
       CROSS JOIN LATERAL pg_catalog.aclexplode(default_acl.defaclacl) privilege
       WHERE privilege.grantee <> default_acl.defaclrole
     ) THEN
    RAISE EXCEPTION 'Codevalanche default privileges grant access outside each object owner';
  END IF;

  IF EXISTS (
       SELECT 1
       FROM pg_catalog.pg_class relation
       CROSS JOIN LATERAL pg_catalog.aclexplode(
         COALESCE(
           relation.relacl,
           pg_catalog.acldefault(
             CASE WHEN relation.relkind = 'S' THEN 'S'::"char" ELSE 'r'::"char" END,
             relation.relowner
           )
         )
       ) privilege
       WHERE relation.relnamespace = 'public'::pg_catalog.regnamespace
         AND relation.relkind IN ('r', 'S')
         AND (
           privilege.grantee = 0
           OR NOT EXISTS (
             SELECT 1
             FROM pg_catalog.pg_roles grantee_role
             WHERE grantee_role.oid = privilege.grantee
               AND grantee_role.rolname IN (
                 'creator_owner',
                 'creator_app',
                 'creator_provisioner',
                 'creator_maintenance_definer',
                 'creator_maintenance_app'
               )
           )
         )
     )
     OR EXISTS (
       SELECT 1
       FROM pg_catalog.pg_proc procedure
       CROSS JOIN LATERAL pg_catalog.aclexplode(
         COALESCE(
           procedure.proacl,
           pg_catalog.acldefault('f'::"char", procedure.proowner)
         )
       ) privilege
       WHERE procedure.pronamespace = 'public'::pg_catalog.regnamespace
         AND (
           privilege.grantee = 0
           OR NOT EXISTS (
             SELECT 1
             FROM pg_catalog.pg_roles grantee_role
             WHERE grantee_role.oid = privilege.grantee
               AND grantee_role.rolname IN (
                 'creator_owner',
                 'creator_app',
                 'creator_provisioner',
                 'creator_maintenance_definer',
                 'creator_maintenance_app'
               )
           )
         )
     ) THEN
    RAISE EXCEPTION 'Codevalanche object ACL names an unexpected grantee or PUBLIC';
  END IF;

  IF EXISTS (
       SELECT 1
       FROM pg_catalog.pg_namespace namespace
       CROSS JOIN LATERAL pg_catalog.aclexplode(
         COALESCE(
           namespace.nspacl,
           pg_catalog.acldefault('n'::"char", namespace.nspowner)
         )
       ) privilege
       WHERE namespace.nspname = 'public'
         AND (
           privilege.grantee = 0
           OR NOT EXISTS (
             SELECT 1
             FROM pg_catalog.pg_roles grantee_role
             WHERE grantee_role.oid = privilege.grantee
               AND grantee_role.rolname IN (
                 'creator_owner',
                 'creator_app',
                 'creator_provisioner',
                 'creator_maintenance_definer',
                 'creator_maintenance_app'
               )
           )
           OR privilege.is_grantable
             AND privilege.grantee <> namespace.nspowner
           OR privilege.privilege_type = 'CREATE'
             AND privilege.grantee <> namespace.nspowner
         )
     )
     OR EXISTS (
       SELECT 1
       FROM pg_catalog.pg_database database
       CROSS JOIN LATERAL pg_catalog.aclexplode(
         COALESCE(
           database.datacl,
           pg_catalog.acldefault('d'::"char", database.datdba)
         )
       ) privilege
       WHERE database.datname = pg_catalog.current_database()
         AND (
           privilege.grantee = 0
           OR NOT EXISTS (
             SELECT 1
             FROM pg_catalog.pg_roles grantee_role
             WHERE grantee_role.oid = privilege.grantee
               AND grantee_role.rolname IN (
                 'creator_owner',
                 'creator_app',
                 'creator_maintenance_app'
               )
           )
           OR privilege.is_grantable
             AND privilege.grantee <> database.datdba
           OR privilege.privilege_type <> 'CONNECT'
             AND privilege.grantee <> database.datdba
         )
     ) THEN
    RAISE EXCEPTION 'Codevalanche schema/database ACL is outside the exact allowlist';
  END IF;

  IF EXISTS (
       SELECT 1
       FROM pg_catalog.pg_class relation
       CROSS JOIN LATERAL pg_catalog.aclexplode(
         COALESCE(
           relation.relacl,
           pg_catalog.acldefault(
             CASE WHEN relation.relkind = 'S' THEN 'S'::"char" ELSE 'r'::"char" END,
             relation.relowner
           )
         )
       ) privilege
       CROSS JOIN pg_catalog.pg_roles grantee_role
       WHERE relation.relnamespace = 'public'::pg_catalog.regnamespace
         AND relation.relkind IN ('r', 'S')
         AND grantee_role.oid = privilege.grantee
         AND grantee_role.rolname IN ('creator_app', 'creator_maintenance_app')
         AND (
           grantee_role.rolname = 'creator_maintenance_app'
           OR privilege.is_grantable
           OR NOT (
             relation.relkind = 'r'
             AND privilege.privilege_type = 'SELECT'
             AND relation.relname IN (
               'account_deletion_request',
               'account_device',
               'app_user',
               'auth_identity',
               'email_address',
               'tenant',
               'tenant_membership',
               'terms_acceptance',
               'user_consent'
             )
             OR relation.relkind = 'r'
             AND privilege.privilege_type IN ('INSERT', 'UPDATE')
             AND relation.relname IN (
               'account_device',
               'terms_acceptance',
               'user_consent'
             )
           )
         )
     )
     OR EXISTS (
       SELECT 1
       FROM pg_catalog.pg_attribute attribute
       JOIN pg_catalog.pg_class relation ON relation.oid = attribute.attrelid
       CROSS JOIN LATERAL pg_catalog.aclexplode(attribute.attacl) privilege
       CROSS JOIN pg_catalog.pg_roles grantee_role
       WHERE relation.relnamespace = 'public'::pg_catalog.regnamespace
         AND grantee_role.oid = privilege.grantee
         AND grantee_role.rolname IN ('creator_app', 'creator_maintenance_app')
         AND (
           grantee_role.rolname = 'creator_maintenance_app'
           OR privilege.is_grantable
           OR NOT (
             relation.relname = 'app_user'
             AND attribute.attname IN (
               'display_name',
               'locale',
               'timezone',
               'updated_at'
             )
             AND privilege.privilege_type = 'UPDATE'
           )
         )
     ) THEN
    RAISE EXCEPTION 'Codevalanche runtime/operator table ACL is outside the exact allowlist';
  END IF;

  IF EXISTS (
       SELECT 1
       FROM pg_catalog.pg_proc procedure
       CROSS JOIN LATERAL pg_catalog.aclexplode(
         COALESCE(
           procedure.proacl,
           pg_catalog.acldefault('f'::"char", procedure.proowner)
         )
       ) privilege
       CROSS JOIN pg_catalog.pg_roles grantee_role
       WHERE procedure.pronamespace = 'public'::pg_catalog.regnamespace
         AND grantee_role.oid = privilege.grantee
         AND grantee_role.rolname IN ('creator_app', 'creator_maintenance_app')
         AND (
           privilege.is_grantable
           OR privilege.privilege_type <> 'EXECUTE'
           OR NOT (
             grantee_role.rolname = 'creator_app'
             AND (
               procedure.oid = pg_catalog.to_regprocedure(
                 'public.creator_current_app_user_id()'
               )
               OR procedure.oid = pg_catalog.to_regprocedure(
                 'public.creator_provisioning_active()'
               )
               OR procedure.oid = pg_catalog.to_regprocedure(
                 'public.creator_provision_account(text,text,text,text,text,boolean,text,boolean)'
               )
               OR procedure.oid = pg_catalog.to_regprocedure(
                 'public.creator_outbox_claim(integer,integer)'
               )
               OR procedure.oid = pg_catalog.to_regprocedure(
                 'public.creator_outbox_ack(bigint,uuid)'
               )
               OR procedure.oid = pg_catalog.to_regprocedure(
                 'public.creator_request_account_deletion()'
               )
               OR procedure.oid = pg_catalog.to_regprocedure(
                 'public.creator_cancel_account_deletion()'
               )
               OR procedure.oid = pg_catalog.to_regprocedure(
                 'public.creator_lock_session_authorization(uuid,uuid)'
               )
             )
             OR grantee_role.rolname = 'creator_maintenance_app'
             AND procedure.oid = pg_catalog.to_regprocedure(
               'public.creator_purge_account(uuid)'
             )
           )
         )
     ) THEN
    RAISE EXCEPTION 'Codevalanche runtime/operator routine ACL is outside the exact allowlist';
  END IF;

  IF NOT pg_catalog.has_table_privilege(
       'creator_app',
       'public.account_deletion_request',
       'SELECT'
     )
     OR NOT pg_catalog.has_table_privilege(
       'creator_app',
       'public.account_device',
       'SELECT'
     )
     OR NOT pg_catalog.has_table_privilege(
       'creator_app',
       'public.account_device',
       'INSERT'
     )
     OR NOT pg_catalog.has_table_privilege(
       'creator_app',
       'public.account_device',
       'UPDATE'
     )
     OR NOT pg_catalog.has_table_privilege(
       'creator_app',
       'public.app_user',
       'SELECT'
     )
     OR NOT pg_catalog.has_table_privilege(
       'creator_app',
       'public.auth_identity',
       'SELECT'
     )
     OR NOT pg_catalog.has_table_privilege(
       'creator_app',
       'public.email_address',
       'SELECT'
     )
     OR NOT pg_catalog.has_table_privilege(
       'creator_app',
       'public.tenant',
       'SELECT'
     )
     OR NOT pg_catalog.has_table_privilege(
       'creator_app',
       'public.tenant_membership',
       'SELECT'
     )
     OR NOT pg_catalog.has_table_privilege(
       'creator_app',
       'public.terms_acceptance',
       'SELECT'
     )
     OR NOT pg_catalog.has_table_privilege(
       'creator_app',
       'public.terms_acceptance',
       'INSERT'
     )
     OR NOT pg_catalog.has_table_privilege(
       'creator_app',
       'public.terms_acceptance',
       'UPDATE'
     )
     OR NOT pg_catalog.has_table_privilege(
       'creator_app',
       'public.user_consent',
       'SELECT'
     )
     OR NOT pg_catalog.has_table_privilege(
       'creator_app',
       'public.user_consent',
       'INSERT'
     )
     OR NOT pg_catalog.has_table_privilege(
       'creator_app',
       'public.user_consent',
       'UPDATE'
     )
     OR NOT pg_catalog.has_column_privilege(
       'creator_app',
       'public.app_user',
       'display_name',
       'UPDATE'
     )
     OR NOT pg_catalog.has_column_privilege(
       'creator_app',
       'public.app_user',
       'locale',
       'UPDATE'
     )
     OR NOT pg_catalog.has_column_privilege(
       'creator_app',
       'public.app_user',
       'timezone',
       'UPDATE'
     )
     OR NOT pg_catalog.has_column_privilege(
       'creator_app',
       'public.app_user',
       'updated_at',
       'UPDATE'
     ) THEN
    RAISE EXCEPTION 'Codevalanche runtime table ACL is missing a required narrow grant';
  END IF;

  IF NOT pg_catalog.has_function_privilege(
       'creator_app',
       'public.creator_current_app_user_id()',
       'EXECUTE'
     )
     OR NOT pg_catalog.has_function_privilege(
       'creator_app',
       'public.creator_provisioning_active()',
       'EXECUTE'
     )
     OR NOT pg_catalog.has_function_privilege(
       'creator_app',
       'public.creator_provision_account(text,text,text,text,text,boolean,text,boolean)',
       'EXECUTE'
     )
     OR NOT pg_catalog.has_function_privilege(
       'creator_app',
       'public.creator_outbox_claim(integer,integer)',
       'EXECUTE'
     )
     OR NOT pg_catalog.has_function_privilege(
       'creator_app',
       'public.creator_outbox_ack(bigint,uuid)',
       'EXECUTE'
     )
     OR NOT pg_catalog.has_function_privilege(
       'creator_app',
       'public.creator_request_account_deletion()',
       'EXECUTE'
     )
     OR NOT pg_catalog.has_function_privilege(
       'creator_app',
       'public.creator_cancel_account_deletion()',
       'EXECUTE'
     )
     OR NOT pg_catalog.has_function_privilege(
       'creator_app',
       'public.creator_lock_session_authorization(uuid,uuid)',
       'EXECUTE'
     )
     OR NOT pg_catalog.has_function_privilege(
       'creator_maintenance_app',
       'public.creator_purge_account(uuid)',
       'EXECUTE'
     )
     OR NOT pg_catalog.has_function_privilege(
       'creator_maintenance_definer',
       'public.creator_record_audit_event(uuid,uuid,text,jsonb)',
       'EXECUTE'
  ) THEN
    RAISE EXCEPTION 'Codevalanche routine ACL is missing a required narrow grant';
  END IF;

  -- Names and counts alone can accept a policy rewritten to USING (true), a
  -- weakened UNIQUE constraint, or a definer routine with a hostile body. Hash
  -- a deterministic PostgreSQL 16 catalog manifest so those semantic changes
  -- fail before runtime LOGIN/CONNECT is enabled.
  WITH public_relations AS (
    SELECT relation.oid,
           namespace.nspname,
           relation.relname,
           relation.relkind,
           relation.relowner,
           relation.relrowsecurity,
           relation.relforcerowsecurity,
           relation.relreplident,
           relation.relpersistence
    FROM pg_catalog.pg_class relation
    JOIN pg_catalog.pg_namespace namespace
      ON namespace.oid = relation.relnamespace
    WHERE namespace.nspname = 'public'
      AND relation.relkind IN ('r', 'p', 'S')
  ),
  manifest(kind, identity, payload) AS (
    SELECT
      'relation'::text,
      pg_catalog.format('%I.%I', relation.nspname, relation.relname),
      pg_catalog.jsonb_build_object(
        'kind', relation.relkind::text,
        'owner', owner_role.rolname,
        'persistence', relation.relpersistence::text,
        'replica_identity', relation.relreplident::text,
        'rls_enabled', relation.relrowsecurity,
        'rls_forced', relation.relforcerowsecurity
      )
    FROM public_relations relation
    JOIN pg_catalog.pg_roles owner_role
      ON owner_role.oid = relation.relowner

    UNION ALL

    SELECT
      'column',
      pg_catalog.format(
        '%I.%I.%s',
        relation.nspname,
        relation.relname,
        attribute.attnum
      ),
      pg_catalog.jsonb_build_object(
        'name', attribute.attname,
        'type', pg_catalog.format_type(
          attribute.atttypid,
          attribute.atttypmod
        ),
        'not_null', attribute.attnotnull,
        'identity', attribute.attidentity::text,
        'generated', attribute.attgenerated::text,
        'collation', CASE
          WHEN attribute.attcollation = 0 THEN NULL
          ELSE pg_catalog.format(
            '%I.%I',
            collation_namespace.nspname,
            collation_row.collname
          )
        END,
        'storage', attribute.attstorage::text,
        'compression', attribute.attcompression::text,
        'default', pg_catalog.pg_get_expr(
          attribute_default.adbin,
          attribute_default.adrelid,
          false
        )
      )
    FROM public_relations relation
    JOIN pg_catalog.pg_attribute attribute
      ON attribute.attrelid = relation.oid
     AND attribute.attnum > 0
     AND NOT attribute.attisdropped
    LEFT JOIN pg_catalog.pg_attrdef attribute_default
      ON attribute_default.adrelid = attribute.attrelid
     AND attribute_default.adnum = attribute.attnum
    LEFT JOIN pg_catalog.pg_collation collation_row
      ON collation_row.oid = attribute.attcollation
    LEFT JOIN pg_catalog.pg_namespace collation_namespace
      ON collation_namespace.oid = collation_row.collnamespace
    WHERE relation.relkind IN ('r', 'p')

    UNION ALL

    SELECT
      'sequence',
      pg_catalog.format('%I.%I', relation.nspname, relation.relname),
      pg_catalog.jsonb_build_object(
        'type', pg_catalog.format_type(sequence_row.seqtypid, -1),
        'start', sequence_row.seqstart,
        'increment', sequence_row.seqincrement,
        'minimum', sequence_row.seqmin,
        'maximum', sequence_row.seqmax,
        'cache', sequence_row.seqcache,
        'cycle', sequence_row.seqcycle
      )
    FROM public_relations relation
    JOIN pg_catalog.pg_sequence sequence_row
      ON sequence_row.seqrelid = relation.oid

    UNION ALL

    SELECT
      'constraint',
      pg_catalog.format(
        '%I.%I.%I',
        namespace.nspname,
        relation.relname,
        constraint_row.conname
      ),
      pg_catalog.jsonb_build_object(
        'type', constraint_row.contype::text,
        'definition', pg_catalog.pg_get_constraintdef(
          constraint_row.oid,
          false
        ),
        'deferrable', constraint_row.condeferrable,
        'initially_deferred', constraint_row.condeferred,
        'validated', constraint_row.convalidated,
        'no_inherit', constraint_row.connoinherit
      )
    FROM pg_catalog.pg_constraint constraint_row
    JOIN pg_catalog.pg_class relation
      ON relation.oid = constraint_row.conrelid
    JOIN pg_catalog.pg_namespace namespace
      ON namespace.oid = relation.relnamespace
    WHERE namespace.nspname = 'public'

    UNION ALL

    SELECT
      'index',
      pg_catalog.format(
        '%I.%I',
        index_namespace.nspname,
        index_relation.relname
      ),
      pg_catalog.jsonb_build_object(
        'table', pg_catalog.format(
          '%I.%I',
          table_namespace.nspname,
          table_relation.relname
        ),
        'owner', owner_role.rolname,
        'definition', pg_catalog.pg_get_indexdef(
          index_row.indexrelid,
          0,
          false
        ),
        'unique', index_row.indisunique,
        'primary', index_row.indisprimary,
        'exclusion', index_row.indisexclusion,
        'immediate', index_row.indimmediate,
        'valid', index_row.indisvalid,
        'ready', index_row.indisready,
        'live', index_row.indislive,
        'replica_identity', index_row.indisreplident
      )
    FROM pg_catalog.pg_index index_row
    JOIN pg_catalog.pg_class index_relation
      ON index_relation.oid = index_row.indexrelid
    JOIN pg_catalog.pg_namespace index_namespace
      ON index_namespace.oid = index_relation.relnamespace
    JOIN pg_catalog.pg_class table_relation
      ON table_relation.oid = index_row.indrelid
    JOIN pg_catalog.pg_namespace table_namespace
      ON table_namespace.oid = table_relation.relnamespace
    JOIN pg_catalog.pg_roles owner_role
      ON owner_role.oid = index_relation.relowner
    WHERE table_namespace.nspname = 'public'

    UNION ALL

    SELECT
      'policy',
      pg_catalog.format(
        '%I.%I.%I',
        namespace.nspname,
        relation.relname,
        policy.polname
      ),
      pg_catalog.jsonb_build_object(
        'permissive', policy.polpermissive,
        'command', policy.polcmd::text,
        'roles', COALESCE((
          SELECT pg_catalog.jsonb_agg(
            policy_role.role_name
            ORDER BY policy_role.role_name COLLATE "C"
          )
          FROM (
            SELECT CASE
              WHEN role_id.oid = 0 THEN 'PUBLIC'
              ELSE role_row.rolname
            END AS role_name
            FROM pg_catalog.unnest(policy.polroles) AS role_id(oid)
            LEFT JOIN pg_catalog.pg_roles role_row
              ON role_row.oid = role_id.oid
          ) policy_role
        ), '[]'::jsonb),
        'using', pg_catalog.pg_get_expr(
          policy.polqual,
          policy.polrelid,
          false
        ),
        'with_check', pg_catalog.pg_get_expr(
          policy.polwithcheck,
          policy.polrelid,
          false
        )
      )
    FROM pg_catalog.pg_policy policy
    JOIN pg_catalog.pg_class relation
      ON relation.oid = policy.polrelid
    JOIN pg_catalog.pg_namespace namespace
      ON namespace.oid = relation.relnamespace
    WHERE namespace.nspname = 'public'

    UNION ALL

    SELECT
      'trigger',
      pg_catalog.format(
        '%I.%I.%I',
        namespace.nspname,
        relation.relname,
        trigger_row.tgname
      ),
      pg_catalog.jsonb_build_object(
        'enabled', trigger_row.tgenabled::text,
        'definition', pg_catalog.pg_get_triggerdef(
          trigger_row.oid,
          false
        )
      )
    FROM pg_catalog.pg_trigger trigger_row
    JOIN pg_catalog.pg_class relation
      ON relation.oid = trigger_row.tgrelid
    JOIN pg_catalog.pg_namespace namespace
      ON namespace.oid = relation.relnamespace
    WHERE namespace.nspname = 'public'
      AND NOT trigger_row.tgisinternal

    UNION ALL

    SELECT
      'function',
      pg_catalog.format(
        '%I.%I(%s)',
        namespace.nspname,
        procedure_row.proname,
        pg_catalog.pg_get_function_identity_arguments(procedure_row.oid)
      ),
      pg_catalog.jsonb_build_object(
        'kind', procedure_row.prokind::text,
        'language', language_row.lanname,
        'arguments', pg_catalog.pg_get_function_arguments(procedure_row.oid),
        'returns', pg_catalog.pg_get_function_result(procedure_row.oid),
        'body', procedure_row.prosrc,
        'definition', pg_catalog.pg_get_functiondef(procedure_row.oid),
        'config', COALESCE((
          SELECT pg_catalog.jsonb_agg(
            setting
            ORDER BY setting COLLATE "C"
          )
          FROM pg_catalog.unnest(procedure_row.proconfig)
            configured(setting)
        ), '[]'::jsonb),
        'owner', owner_role.rolname,
        'security_definer', procedure_row.prosecdef,
        'volatility', procedure_row.provolatile::text,
        'strict', procedure_row.proisstrict,
        'leakproof', procedure_row.proleakproof,
        'parallel', procedure_row.proparallel::text,
        'cost', procedure_row.procost,
        'rows', procedure_row.prorows
      )
    FROM pg_catalog.pg_proc procedure_row
    JOIN pg_catalog.pg_namespace namespace
      ON namespace.oid = procedure_row.pronamespace
    JOIN pg_catalog.pg_language language_row
      ON language_row.oid = procedure_row.prolang
    JOIN pg_catalog.pg_roles owner_role
      ON owner_role.oid = procedure_row.proowner
    WHERE namespace.nspname = 'public'
      AND procedure_row.prokind IN ('f', 'p')
  )
  SELECT pg_catalog.encode(
    pg_catalog.sha256(
      pg_catalog.convert_to(
        COALESCE(
          pg_catalog.jsonb_agg(
            pg_catalog.jsonb_build_array(kind, identity, payload)
            ORDER BY
              kind COLLATE "C",
              identity COLLATE "C",
              payload::text COLLATE "C"
          )::text,
          '[]'
        ),
        'UTF8'
      )
    ),
    'hex'
  )
  INTO v_actual_schema_fingerprint
  FROM manifest;

  IF v_actual_schema_fingerprint IS DISTINCT FROM v_expected_schema_fingerprint THEN
    RAISE EXCEPTION
      'Codevalanche semantic schema fingerprint mismatch (expected %, received %)',
      v_expected_schema_fingerprint,
      v_actual_schema_fingerprint;
  END IF;
END
$creator_schema_contract$;

REVOKE CONNECT, CREATE, TEMPORARY ON DATABASE creator_accounts FROM PUBLIC;
GRANT CONNECT ON DATABASE creator_accounts
  TO creator_owner, creator_app, creator_maintenance_app;

ALTER ROLE creator_app
  LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS NOREPLICATION;
ALTER ROLE creator_maintenance_app
  LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS NOREPLICATION;

COMMIT;
