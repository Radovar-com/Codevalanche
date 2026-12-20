-- Creator accounts — privilege narrowing and login-path correctness (additive).
--
-- UNRELEASED migration. It has never shipped, so it may still be corrected in
-- place. If a local database already recorded its checksum, the migration runner
-- will refuse to continue (checksum drift); reset that unreleased local database
-- by dropping/recreating creator_accounts, then rerun 001 -> migrations -> 003.
-- Never delete a migration ledger row to force a changed migration through.
-- Migrations 0001-0003 are released and must never be edited.
--
-- 0003 established the privileged provisioning identity but left real holes:
--
--   1. 0002 granted table-wide UPDATE on app_user. 0003 added column grants on
--      top of it, which narrows nothing until the table grant is revoked.
--   2. creator_app could INSERT straight into audit_event and outbox_event, so
--      the runtime could forge an audit trail or inject work items.
--   3. `creator_outbox_claim(integer)` set processed_at back to NULL — it took
--      no lease at all, so two workers could hold the same event. Adding an
--      overload would not have helped: the old signature stayed callable.
--   4. The login path refreshed last_login_at and email for suspended accounts
--      before refusing them, and tenant suspension never reached admission.
--   5. Purge existed only as a raw DELETE grant.
--
-- Role mechanics: creator_owner is NOINHERIT, so operations on objects owned by
-- creator_provisioner / creator_maintenance_definer need an explicit SET ROLE, and those
-- roles need CREATE on the schema while they own new functions. The grant is
-- given here and taken back at the end.

-- ---------------------------------------------------------------------------
-- 0. Preconditions.
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  v_runtime pg_catalog.pg_roles%ROWTYPE;
  v_provisioner pg_catalog.pg_roles%ROWTYPE;
  v_maintenance pg_catalog.pg_roles%ROWTYPE;
  v_operator pg_catalog.pg_roles%ROWTYPE;
BEGIN
  SELECT * INTO v_runtime
  FROM pg_catalog.pg_roles
  WHERE rolname = 'creator_app';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'role creator_app is missing: run db/admin/001_roles.sql as the instance administrator before applying migrations';
  END IF;

  SELECT * INTO v_provisioner
  FROM pg_catalog.pg_roles
  WHERE rolname = 'creator_provisioner';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'role creator_provisioner is missing: run db/admin/001_roles.sql as the instance administrator before applying migrations';
  END IF;

  SELECT * INTO v_maintenance
  FROM pg_catalog.pg_roles
  WHERE rolname = 'creator_maintenance_definer';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'role creator_maintenance_definer is missing: rebuild via db/admin/001_roles.sql before applying migrations';
  END IF;

  SELECT * INTO v_operator
  FROM pg_catalog.pg_roles
  WHERE rolname = 'creator_maintenance_app';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'role creator_maintenance_app is missing: run db/admin/001_roles.sql as the instance administrator before applying migrations';
  END IF;

  IF v_runtime.rolcanlogin OR v_runtime.rolsuper OR v_runtime.rolinherit
     OR v_runtime.rolbypassrls OR v_runtime.rolcreaterole
     OR v_runtime.rolcreatedb OR v_runtime.rolreplication THEN
    RAISE EXCEPTION 'creator_app has unsafe role attributes: rebuild the fresh Creator accounts database';
  END IF;
  IF v_provisioner.rolcanlogin OR v_provisioner.rolsuper OR v_provisioner.rolinherit
     OR v_provisioner.rolbypassrls OR v_provisioner.rolcreaterole
     OR v_provisioner.rolcreatedb OR v_provisioner.rolreplication THEN
    RAISE EXCEPTION 'creator_provisioner has unsafe role attributes: rebuild the fresh Creator accounts database';
  END IF;
  IF v_maintenance.rolcanlogin OR v_maintenance.rolsuper OR v_maintenance.rolinherit
     OR v_maintenance.rolbypassrls OR v_maintenance.rolcreaterole
     OR v_maintenance.rolcreatedb OR v_maintenance.rolreplication THEN
    RAISE EXCEPTION 'creator_maintenance_definer has unsafe role attributes: rebuild the fresh Creator accounts database';
  END IF;
  IF v_operator.rolcanlogin OR v_operator.rolsuper OR v_operator.rolinherit
     OR v_operator.rolbypassrls OR v_operator.rolcreaterole
     OR v_operator.rolcreatedb OR v_operator.rolreplication THEN
    RAISE EXCEPTION 'creator_maintenance_app has unsafe role attributes: rebuild the fresh Creator accounts database';
  END IF;

  IF NOT pg_catalog.pg_has_role(current_user, 'creator_provisioner', 'SET') THEN
    RAISE EXCEPTION 'migration role % cannot SET ROLE creator_provisioner (see db/admin/001_roles.sql)', current_user;
  END IF;
  IF NOT pg_catalog.pg_has_role(current_user, 'creator_maintenance_definer', 'SET') THEN
    RAISE EXCEPTION 'migration role % cannot SET ROLE creator_maintenance_definer (see db/admin/001_roles.sql)', current_user;
  END IF;
  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_auth_members membership
    JOIN pg_catalog.pg_roles granted ON granted.oid = membership.roleid
    JOIN pg_catalog.pg_roles member_role ON member_role.oid = membership.member
    WHERE granted.rolname IN ('creator_provisioner', 'creator_maintenance_definer')
      AND (
        member_role.rolname <> current_user
        OR membership.admin_option
        OR membership.inherit_option
        OR NOT membership.set_option
      )
  ) THEN
    RAISE EXCEPTION 'privileged definer roles may have only SET-only creator_owner membership';
  END IF;
  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_auth_members membership
    JOIN pg_catalog.pg_roles member_role ON member_role.oid = membership.member
    WHERE member_role.rolname IN ('creator_provisioner', 'creator_maintenance_definer')
  ) THEN
    RAISE EXCEPTION 'privileged definer roles must not be members of any role';
  END IF;
  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_proc procedure
    JOIN pg_catalog.pg_roles owner_role ON owner_role.oid = procedure.proowner
    WHERE owner_role.rolname = 'creator_maintenance_definer'
  ) OR EXISTS (
    SELECT 1
    FROM pg_catalog.pg_class relation
    JOIN pg_catalog.pg_roles owner_role ON owner_role.oid = relation.relowner
    WHERE owner_role.rolname = 'creator_maintenance_definer'
  ) THEN
    RAISE EXCEPTION 'creator_maintenance_definer must own no objects before migration 0004';
  END IF;
  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_proc procedure
    JOIN pg_catalog.pg_namespace namespace ON namespace.oid = procedure.pronamespace
    JOIN pg_catalog.pg_roles owner_role ON owner_role.oid = procedure.proowner
    WHERE owner_role.rolname = 'creator_provisioner'
      AND NOT (
        namespace.nspname = 'public'
        AND procedure.prokind = 'f'
        AND (
          procedure.proname = 'creator_provision_account'
          AND procedure.proargtypes = '25 25 25 25 25 16 25'::oidvector
          OR procedure.proname = 'creator_outbox_claim'
          AND procedure.proargtypes = '23'::oidvector
          OR procedure.proname = 'creator_outbox_ack'
          AND procedure.proargtypes = '20'::oidvector
        )
      )
  ) OR EXISTS (
    SELECT 1
    FROM pg_catalog.pg_class relation
    JOIN pg_catalog.pg_roles owner_role ON owner_role.oid = relation.relowner
    WHERE owner_role.rolname = 'creator_provisioner'
  ) THEN
    RAISE EXCEPTION 'creator_provisioner owns an unexpected object before migration 0004';
  END IF;
  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_auth_members membership
    JOIN pg_catalog.pg_roles member_role ON member_role.oid = membership.member
    WHERE member_role.rolname IN ('creator_app', 'creator_maintenance_app')
  ) THEN
    RAISE EXCEPTION 'creator_app and creator_maintenance_app must not be members of any role';
  END IF;
END $$;

GRANT CREATE ON SCHEMA public TO creator_provisioner;
GRANT CREATE ON SCHEMA public TO creator_maintenance_definer;

-- ---------------------------------------------------------------------------
-- 1. Reset runtime ACL drift to one exact allowlist (table owner work stays as
--    creator_owner). This removes planted TRUNCATE/DELETE/function grants too,
--    not only the broad legacy grants known when 0004 was written.
-- ---------------------------------------------------------------------------
REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA public FROM creator_app;
REVOKE ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA public FROM creator_app;
REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA public FROM PUBLIC;
REVOKE ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA public FROM PUBLIC;

GRANT SELECT ON app_user, auth_identity, email_address, tenant,
  tenant_membership, terms_acceptance, user_consent, account_device,
  account_deletion_request TO creator_app;
GRANT UPDATE (display_name, locale, timezone, updated_at) ON app_user TO creator_app;
GRANT INSERT, UPDATE ON terms_acceptance, user_consent, account_device TO creator_app;
GRANT SELECT, INSERT, UPDATE ON account_deletion_request TO creator_provisioner;
GRANT USAGE ON SEQUENCE audit_event_id_seq, outbox_event_id_seq TO creator_provisioner;

-- Recreate owner-controlled helpers from known bodies. Merely checking their
-- names/owners would preserve a body planted by a former creator_owner member.
CREATE OR REPLACE FUNCTION creator_current_app_user_id()
RETURNS uuid
LANGUAGE sql
STABLE
SET search_path = pg_catalog
AS $$
  SELECT NULLIF(pg_catalog.current_setting('creator.app_user_id', true), '')::uuid
$$;

CREATE OR REPLACE FUNCTION creator_provisioning_active()
RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = pg_catalog
AS $$
  SELECT current_user = 'creator_provisioner'
$$;

CREATE OR REPLACE FUNCTION audit_event_append_only()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
  RAISE EXCEPTION 'audit_event is append-only';
END
$$;

REVOKE ALL ON FUNCTION creator_current_app_user_id() FROM PUBLIC;
REVOKE ALL ON FUNCTION creator_provisioning_active() FROM PUBLIC;
REVOKE ALL ON FUNCTION audit_event_append_only() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION creator_current_app_user_id(), creator_provisioning_active()
  TO creator_app, creator_provisioner, creator_maintenance_definer;
-- PostgreSQL's built-in PUBLIC EXECUTE is a global function default. A
-- per-schema revoke cannot cancel a planted/global default ACL, so normalize
-- both scopes before any replacement routines are created.
ALTER DEFAULT PRIVILEGES FOR ROLE creator_owner
  REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE creator_owner IN SCHEMA public
  REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;

-- ---------------------------------------------------------------------------
-- 2. FORCE-RLS policy repair and outbox leasing columns (table owner work).
--    SECURITY DEFINER changes current_user to the function owner, but it does
--    not bypass FORCE ROW LEVEL SECURITY. These policies are therefore part of
--    the procedure contract, not optional table grants.
-- ---------------------------------------------------------------------------
ALTER TABLE app_user ENABLE ROW LEVEL SECURITY;
ALTER TABLE app_user FORCE ROW LEVEL SECURITY;
ALTER TABLE auth_identity ENABLE ROW LEVEL SECURITY;
ALTER TABLE auth_identity FORCE ROW LEVEL SECURITY;
ALTER TABLE email_address ENABLE ROW LEVEL SECURITY;
ALTER TABLE email_address FORCE ROW LEVEL SECURITY;
ALTER TABLE tenant ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenant FORCE ROW LEVEL SECURITY;
ALTER TABLE tenant_membership ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenant_membership FORCE ROW LEVEL SECURITY;
ALTER TABLE terms_acceptance ENABLE ROW LEVEL SECURITY;
ALTER TABLE terms_acceptance FORCE ROW LEVEL SECURITY;
ALTER TABLE user_consent ENABLE ROW LEVEL SECURITY;
ALTER TABLE user_consent FORCE ROW LEVEL SECURITY;
ALTER TABLE account_device ENABLE ROW LEVEL SECURITY;
ALTER TABLE account_device FORCE ROW LEVEL SECURITY;
ALTER TABLE account_deletion_request ENABLE ROW LEVEL SECURITY;
ALTER TABLE account_deletion_request FORCE ROW LEVEL SECURITY;
ALTER TABLE audit_event ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_event FORCE ROW LEVEL SECURITY;
ALTER TABLE outbox_event ENABLE ROW LEVEL SECURITY;
ALTER TABLE outbox_event FORCE ROW LEVEL SECURITY;

DO $creator_drop_policies$
DECLARE
  existing_policy record;
BEGIN
  FOR existing_policy IN
    SELECT policy.tablename, policy.policyname
    FROM pg_catalog.pg_policies policy
    WHERE policy.schemaname = 'public'
      AND policy.tablename IN (
        'app_user',
        'auth_identity',
        'email_address',
        'tenant',
        'tenant_membership',
        'terms_acceptance',
        'user_consent',
        'account_device',
        'account_deletion_request',
        'audit_event',
        'outbox_event'
      )
  LOOP
    EXECUTE pg_catalog.format(
      'DROP POLICY %I ON public.%I',
      existing_policy.policyname,
      existing_policy.tablename
    );
  END LOOP;
END
$creator_drop_policies$;

CREATE POLICY app_user_self ON app_user
  USING (
    id = creator_current_app_user_id()
    OR current_user IN ('creator_provisioner', 'creator_maintenance_definer')
  )
  WITH CHECK (
    current_user = 'creator_provisioner'
    OR id = creator_current_app_user_id()
  );

DROP POLICY IF EXISTS auth_identity_scope ON auth_identity;
CREATE POLICY auth_identity_scope ON auth_identity
  USING (
    user_id = creator_current_app_user_id()
    OR current_user IN ('creator_provisioner', 'creator_maintenance_definer')
  )
  WITH CHECK (current_user = 'creator_provisioner');

CREATE POLICY email_address_scope ON email_address
  USING (
    user_id = creator_current_app_user_id()
    OR current_user = 'creator_provisioner'
  )
  WITH CHECK (
    current_user = 'creator_provisioner'
    OR user_id = creator_current_app_user_id()
  );

CREATE POLICY tenant_member_visibility ON tenant
  USING (
    current_user = 'creator_provisioner'
    OR EXISTS (
      SELECT 1
      FROM tenant_membership membership
      WHERE membership.tenant_id = tenant.id
        AND membership.user_id = creator_current_app_user_id()
        AND membership.status = 'active'
    )
  )
  WITH CHECK (current_user = 'creator_provisioner');

CREATE POLICY tenant_membership_scope ON tenant_membership
  USING (
    user_id = creator_current_app_user_id()
    OR current_user = 'creator_provisioner'
  )
  WITH CHECK (current_user = 'creator_provisioner');

CREATE POLICY terms_acceptance_scope ON terms_acceptance
  USING (
    user_id = creator_current_app_user_id()
    OR current_user = 'creator_provisioner'
  )
  WITH CHECK (
    current_user = 'creator_provisioner'
    OR user_id = creator_current_app_user_id()
  );

CREATE POLICY user_consent_scope ON user_consent
  USING (
    user_id = creator_current_app_user_id()
    OR current_user = 'creator_provisioner'
  )
  WITH CHECK (
    current_user = 'creator_provisioner'
    OR user_id = creator_current_app_user_id()
  );

CREATE POLICY account_device_scope ON account_device
  USING (
    user_id = creator_current_app_user_id()
    OR current_user = 'creator_provisioner'
  )
  WITH CHECK (
    current_user = 'creator_provisioner'
    OR user_id = creator_current_app_user_id()
  );

CREATE POLICY account_deletion_request_scope ON account_deletion_request
  USING (
    user_id = creator_current_app_user_id()
    OR current_user IN ('creator_provisioner', 'creator_maintenance_definer')
  )
  WITH CHECK (
    user_id = creator_current_app_user_id()
    OR current_user IN ('creator_provisioner', 'creator_maintenance_definer')
  );

CREATE POLICY audit_event_provisioner ON audit_event
  USING (current_user = 'creator_provisioner')
  WITH CHECK (current_user = 'creator_provisioner');

CREATE POLICY outbox_event_provisioner ON outbox_event
  USING (current_user = 'creator_provisioner')
  WITH CHECK (current_user = 'creator_provisioner');

DO $creator_drop_triggers$
DECLARE
  existing_trigger record;
BEGIN
  FOR existing_trigger IN
    SELECT relation.relname, trigger.tgname
    FROM pg_catalog.pg_trigger trigger
    JOIN pg_catalog.pg_class relation ON relation.oid = trigger.tgrelid
    JOIN pg_catalog.pg_namespace namespace ON namespace.oid = relation.relnamespace
    WHERE namespace.nspname = 'public'
      AND NOT trigger.tgisinternal
      AND relation.relname IN (
        'app_user',
        'auth_identity',
        'email_address',
        'tenant',
        'tenant_membership',
        'terms_acceptance',
        'user_consent',
        'account_device',
        'account_deletion_request',
        'audit_event',
        'outbox_event'
      )
  LOOP
    EXECUTE pg_catalog.format(
      'DROP TRIGGER %I ON public.%I',
      existing_trigger.tgname,
      existing_trigger.relname
    );
  END LOOP;
END
$creator_drop_triggers$;

CREATE TRIGGER audit_event_no_update_delete
  BEFORE UPDATE OR DELETE ON audit_event
  FOR EACH ROW EXECUTE FUNCTION audit_event_append_only();

ALTER TABLE outbox_event ADD COLUMN IF NOT EXISTS claimed_at timestamptz;
ALTER TABLE outbox_event ADD COLUMN IF NOT EXISTS claim_token uuid;
ALTER TABLE outbox_event ADD COLUMN IF NOT EXISTS claim_expires_at timestamptz;
ALTER TABLE outbox_event ADD COLUMN IF NOT EXISTS attempt_count integer NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS outbox_event_claimable_idx
  ON outbox_event(created_at)
  WHERE processed_at IS NULL;

-- ---------------------------------------------------------------------------
-- 3. Provisioning-owned procedures. These are owned by creator_provisioner, so
--    the migration must actually BE that role to replace them.
-- ---------------------------------------------------------------------------
SET ROLE creator_provisioner;

-- ACLs survive CREATE OR REPLACE. Normalize the known routines owned by this
-- role without attempting to revoke ACLs on creator_owner-owned helpers.
-- Upgrade installations already had arbitrary ACL entries swept by 002.
REVOKE ALL ON FUNCTION creator_provision_account(text, text, text, text, text, boolean, text)
  FROM PUBLIC, creator_app;
REVOKE ALL ON FUNCTION creator_outbox_claim(integer)
  FROM PUBLIC, creator_app;
REVOKE ALL ON FUNCTION creator_outbox_ack(bigint)
  FROM PUBLIC, creator_app;
ALTER DEFAULT PRIVILEGES
  REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;

-- The lease-less API from 0003 is removed outright. Leaving it in place next to
-- a safer overload would let the runtime keep claiming events without a lease.
DROP FUNCTION IF EXISTS creator_outbox_claim(integer);
DROP FUNCTION IF EXISTS creator_outbox_ack(bigint);

CREATE OR REPLACE FUNCTION creator_outbox_claim(p_limit integer, p_lease_seconds integer)
RETURNS TABLE (id bigint, event_type text, payload jsonb, claim_token uuid)
LANGUAGE sql SECURITY DEFINER SET search_path = public, pg_temp AS $$
  UPDATE outbox_event o
  SET claimed_at = now(),
      claim_token = gen_random_uuid(),
      claim_expires_at = now() + make_interval(secs => GREATEST(5, LEAST(COALESCE(p_lease_seconds, 60), 3600))),
      attempt_count = o.attempt_count + 1
  WHERE o.id IN (
    SELECT candidate.id FROM outbox_event candidate
    WHERE candidate.processed_at IS NULL
      AND (candidate.claim_expires_at IS NULL OR candidate.claim_expires_at <= now())
    ORDER BY candidate.created_at
    FOR UPDATE SKIP LOCKED
    LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 10), 100))
  )
  RETURNING o.id, o.event_type, o.payload, o.claim_token
$$;

-- Acknowledging requires the token from the claim, so a worker whose lease
-- lapsed cannot mark work done that someone else has taken over.
CREATE OR REPLACE FUNCTION creator_outbox_ack(p_id bigint, p_claim_token uuid)
RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path = public, pg_temp AS $$
  UPDATE outbox_event
  SET processed_at = now(), claim_expires_at = NULL
  WHERE id = p_id AND processed_at IS NULL AND claim_token = p_claim_token
  RETURNING true
$$;

CREATE OR REPLACE FUNCTION creator_record_audit_event(
  p_actor_user_id uuid,
  p_tenant_id uuid,
  p_event_type text,
  p_details jsonb
) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  -- A fixed vocabulary keeps the runtime from writing arbitrary history.
  IF p_event_type NOT IN (
    'account.provisioned',
    'account.login',
    'account.logout',
    'account.suspended',
    'account.deletion_requested',
    'account.deletion_cancelled',
    'account.purged'
  ) THEN
    RAISE EXCEPTION 'unsupported audit event type';
  END IF;
  INSERT INTO audit_event (actor_user_id, tenant_id, event_type, details)
  VALUES (p_actor_user_id, p_tenant_id, p_event_type, COALESCE(p_details, '{}'::jsonb));
END $$;

-- Runtime callers never receive INSERT/UPDATE on the deletion table and cannot
-- choose a retention timestamp. The definer computes the fixed 30-day window,
-- preserves an already-pending deadline, and follows the same lock order as
-- login/purge (identities -> account -> deletion request).
CREATE OR REPLACE FUNCTION creator_request_account_deletion()
RETURNS TABLE (request_status text, purge_after timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_user_id uuid;
  v_user_status text;
BEGIN
  v_user_id := creator_current_app_user_id();
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION USING
      ERRCODE = '22023',
      MESSAGE = 'creator.app_user_id is required';
  END IF;

  PERFORM identity.user_id
  FROM auth_identity identity
  WHERE identity.user_id = v_user_id
  ORDER BY identity.issuer, identity.subject
  FOR UPDATE;

  SELECT account.status
    INTO v_user_status
  FROM app_user account
  WHERE account.id = v_user_id
  FOR UPDATE;

  IF v_user_status IS NULL THEN
    RAISE EXCEPTION USING
      ERRCODE = '42501',
      MESSAGE = 'account is unavailable';
  END IF;
  IF v_user_status NOT IN ('active', 'deletion_pending') THEN
    RAISE EXCEPTION USING
      ERRCODE = '55000',
      MESSAGE = 'account cannot request deletion';
  END IF;

  INSERT INTO account_deletion_request (
    user_id,
    requested_at,
    scheduled_purge_at,
    status
  )
  VALUES (
    v_user_id,
    pg_catalog.now(),
    pg_catalog.now() + interval '30 days',
    'pending'
  )
  ON CONFLICT (user_id) DO UPDATE
  SET requested_at = CASE
        WHEN account_deletion_request.status = 'cancelled'
          THEN pg_catalog.now()
        ELSE account_deletion_request.requested_at
      END,
      scheduled_purge_at = CASE
        WHEN account_deletion_request.status = 'cancelled'
          THEN pg_catalog.now() + interval '30 days'
        ELSE account_deletion_request.scheduled_purge_at
      END,
      status = 'pending'
  WHERE account_deletion_request.status IN ('pending', 'cancelled')
  RETURNING account_deletion_request.status,
            account_deletion_request.scheduled_purge_at
    INTO request_status, purge_after;

  IF request_status IS NULL OR purge_after IS NULL THEN
    RAISE EXCEPTION USING
      ERRCODE = '55000',
      MESSAGE = 'deletion request cannot be reopened';
  END IF;

  UPDATE app_user
  SET status = 'deletion_pending',
      updated_at = pg_catalog.now()
  WHERE id = v_user_id;

  PERFORM creator_record_audit_event(
    v_user_id,
    NULL,
    'account.deletion_requested',
    pg_catalog.jsonb_build_object('scheduledPurgeAt', purge_after)
  );

  RETURN NEXT;
END $$;

CREATE OR REPLACE FUNCTION creator_cancel_account_deletion()
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_user_id uuid;
  v_user_status text;
  v_cancelled boolean := false;
BEGIN
  v_user_id := creator_current_app_user_id();
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION USING
      ERRCODE = '22023',
      MESSAGE = 'creator.app_user_id is required';
  END IF;

  PERFORM identity.user_id
  FROM auth_identity identity
  WHERE identity.user_id = v_user_id
  ORDER BY identity.issuer, identity.subject
  FOR UPDATE;

  SELECT account.status
    INTO v_user_status
  FROM app_user account
  WHERE account.id = v_user_id
  FOR UPDATE;

  IF v_user_status <> 'deletion_pending' THEN
    RETURN false;
  END IF;

  UPDATE account_deletion_request
  SET status = 'cancelled'
  WHERE user_id = v_user_id
    AND status = 'pending';
  v_cancelled := FOUND;
  IF NOT v_cancelled THEN
    RETURN false;
  END IF;

  UPDATE app_user
  SET status = 'active',
      updated_at = pg_catalog.now()
  WHERE id = v_user_id
    AND status = 'deletion_pending';

  PERFORM creator_record_audit_event(
    v_user_id,
    NULL,
    'account.deletion_cancelled',
    '{}'::jsonb
  );
  RETURN true;
END $$;

CREATE OR REPLACE FUNCTION creator_lock_session_authorization(
  p_user_id uuid,
  p_tenant_id uuid
)
RETURNS TABLE (
  user_status text,
  tenant_status text,
  membership_status text,
  membership_role text
)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF p_user_id IS NULL
     OR p_tenant_id IS NULL
     OR p_user_id IS DISTINCT FROM creator_current_app_user_id() THEN
    RAISE EXCEPTION USING
      ERRCODE = '42501',
      MESSAGE = 'session authorization context mismatch';
  END IF;

  -- Admission/purge/deletion use the same global order. These locks remain held
  -- by the caller's transaction until the one-time grant is consumed and the
  -- signed session is prepared.
  PERFORM identity.user_id
  FROM auth_identity identity
  WHERE identity.user_id = p_user_id
  ORDER BY identity.issuer, identity.subject
  FOR UPDATE;

  RETURN QUERY
  SELECT account.status,
         tenant_record.status,
         membership.status,
         membership.role
  FROM app_user account
  JOIN tenant_membership membership
    ON membership.user_id = account.id
   AND membership.tenant_id = p_tenant_id
  JOIN tenant tenant_record
    ON tenant_record.id = membership.tenant_id
  WHERE account.id = p_user_id
  FOR UPDATE OF account, tenant_record, membership;
END $$;

DROP FUNCTION IF EXISTS creator_provision_account(text, text, text, text, text, boolean, text);
DROP FUNCTION IF EXISTS creator_provision_account(text, text, text, text, text, boolean, text, boolean);

CREATE OR REPLACE FUNCTION creator_provision_account(
  p_issuer text,
  p_subject text,
  p_provider text,
  p_email text,
  p_email_normalized text,
  p_email_verified boolean,
  p_display_name text,
  p_is_refresh boolean
) RETURNS TABLE (
  created boolean,
  user_id uuid,
  tenant_id uuid,
  user_status text,
  display_name text,
  account_email text,
  membership_role text,
  membership_status text,
  tenant_status text,
  outcome text
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_user_id uuid;
  v_tenant_id uuid;
  v_status text;
  v_display text;
  v_email text;
  v_created boolean := false;
  v_role text;
  v_membership_status text;
  v_tenant_status text;
  v_conflicting_user uuid;
  v_input_email text;
  v_input_email_normalized text;
BEGIN
  IF p_is_refresh IS NULL THEN
    RAISE EXCEPTION USING
      ERRCODE = '22004',
      MESSAGE = 'p_is_refresh must not be null';
  END IF;

  IF p_issuer IS NULL
     OR pg_catalog.btrim(p_issuer) = ''
     OR p_issuer <> pg_catalog.btrim(p_issuer)
     OR pg_catalog.length(p_issuer) > 2048
     OR p_subject IS NULL
     OR pg_catalog.btrim(p_subject) = ''
     OR p_subject <> pg_catalog.btrim(p_subject)
     OR pg_catalog.length(p_subject) > 512
     OR p_provider IS NULL
     OR pg_catalog.btrim(p_provider) = ''
     OR p_provider <> pg_catalog.btrim(p_provider)
     OR pg_catalog.length(p_provider) > 100
     OR pg_catalog.length(COALESCE(p_display_name, '')) > 200 THEN
    RAISE EXCEPTION USING
      ERRCODE = '22023',
      MESSAGE = 'invalid Creator identity input';
  END IF;

  v_input_email := NULLIF(pg_catalog.btrim(p_email), '');
  v_input_email_normalized := CASE
    WHEN v_input_email IS NULL THEN NULL
    ELSE pg_catalog.lower(v_input_email)
  END;
  IF (p_email IS NULL) <> (p_email_normalized IS NULL)
     OR (p_email IS NOT NULL AND v_input_email IS NULL)
     OR pg_catalog.length(COALESCE(v_input_email, '')) > 320
     OR p_email_normalized IS DISTINCT FROM v_input_email_normalized THEN
    RAISE EXCEPTION USING
      ERRCODE = '22023',
      MESSAGE = 'email and email_normalized must be the same non-blank canonical address';
  END IF;

  -- First login requires a verified address. A refresh is bound to an existing
  -- issuer/subject and OIDC does not require refreshed ID tokens to repeat the
  -- optional email claims.
  IF p_is_refresh IS FALSE
     AND (
       v_input_email IS NULL
       OR v_input_email_normalized IS NULL
       OR p_email_verified IS DISTINCT FROM true
     ) THEN
    RETURN QUERY SELECT false, NULL::uuid, NULL::uuid, NULL::text, NULL::text,
      NULL::text, NULL::text, NULL::text, NULL::text, 'email_verification_required'::text;
    RETURN;
  END IF;

  -- Serialize ownership decisions for one normalized address. Without this,
  -- two different subjects racing with the same verified email can both pass
  -- the pre-check and make the loser surface a raw unique-index error instead
  -- of the stable identity_link_required outcome.
  IF v_input_email_normalized IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(
      pg_catalog.hashtextextended(v_input_email_normalized, 0)
    );
  END IF;

  -- Lock order is identity -> account everywhere (purge uses the same order),
  -- preventing login-vs-purge deadlocks.
  SELECT ai.user_id
    INTO v_user_id
  FROM auth_identity ai
  WHERE ai.issuer = p_issuer AND ai.subject = p_subject
  FOR UPDATE OF ai;

  IF v_user_id IS NOT NULL THEN
    SELECT u.status, u.display_name
      INTO v_status, v_display
    FROM app_user u
    WHERE u.id = v_user_id
    FOR UPDATE;

    SELECT e.email
      INTO v_email
    FROM email_address e
    WHERE e.user_id = v_user_id AND e.verified_at IS NOT NULL
    ORDER BY e.is_primary DESC, e.created_at ASC
    LIMIT 1;
  END IF;

  -- A dead or suspended account is reported as-is. Nothing about it is touched:
  -- no last_login_at, no email reconciliation, no audit row.
  IF v_user_id IS NOT NULL AND v_status <> 'active' THEN
    RETURN QUERY SELECT false, v_user_id, NULL::uuid, v_status, v_display,
      v_email, NULL::text, NULL::text, NULL::text, 'ok'::text;
    RETURN;
  END IF;

  IF p_is_refresh IS TRUE AND v_user_id IS NULL THEN
    RETURN QUERY SELECT false, NULL::uuid, NULL::uuid, NULL::text, NULL::text,
      NULL::text, NULL::text, NULL::text, NULL::text, 'account_not_found'::text;
    RETURN;
  END IF;

  -- A verified address can belong to only one Creator identity, including when
  -- an existing IdP identity changes its email on a later interactive login.
  IF v_input_email_normalized IS NOT NULL THEN
    SELECT e.user_id INTO v_conflicting_user
    FROM email_address e
    WHERE e.email_normalized = v_input_email_normalized
      AND e.verified_at IS NOT NULL
    LIMIT 1;
    IF v_conflicting_user IS NOT NULL
       AND v_conflicting_user IS DISTINCT FROM v_user_id THEN
      RETURN QUERY SELECT false, NULL::uuid, NULL::uuid, NULL::text, NULL::text,
        NULL::text, NULL::text, NULL::text, NULL::text, 'identity_link_required'::text;
      RETURN;
    END IF;
  END IF;

  IF v_user_id IS NULL THEN
    INSERT INTO app_user (status, display_name) VALUES ('active', p_display_name)
    RETURNING id INTO v_user_id;

    INSERT INTO auth_identity (user_id, issuer, subject, provider, email_verified, last_login_at)
    VALUES (v_user_id, p_issuer, p_subject, p_provider, true, now())
    ON CONFLICT (issuer, subject) DO NOTHING;

    IF NOT FOUND THEN
      DELETE FROM app_user WHERE id = v_user_id;
      SELECT ai.user_id
        INTO v_user_id
      FROM auth_identity ai
      WHERE ai.issuer = p_issuer AND ai.subject = p_subject
      FOR UPDATE OF ai;
      IF v_user_id IS NULL THEN
        RETURN QUERY SELECT false, NULL::uuid, NULL::uuid, NULL::text, NULL::text,
          NULL::text, NULL::text, NULL::text, NULL::text, 'provisioning_race_unresolved'::text;
        RETURN;
      END IF;
      SELECT u.status, u.display_name
        INTO v_status, v_display
      FROM app_user u
      WHERE u.id = v_user_id
      FOR UPDATE;
      SELECT e.email
        INTO v_email
      FROM email_address e
      WHERE e.user_id = v_user_id AND e.verified_at IS NOT NULL
      ORDER BY e.is_primary DESC, e.created_at ASC
      LIMIT 1;
      IF v_status <> 'active' THEN
        RETURN QUERY SELECT false, v_user_id, NULL::uuid, v_status, v_display,
          v_email, NULL::text, NULL::text, NULL::text, 'ok'::text;
        RETURN;
      END IF;
    ELSE
      v_created := true;
      v_status := 'active';
      v_display := p_display_name;

      INSERT INTO tenant (type, name, personal_owner_user_id)
      VALUES ('personal', COALESCE(p_display_name || '''s workspace', 'Personal workspace'), v_user_id)
      ON CONFLICT (personal_owner_user_id) DO NOTHING;

      SELECT t.id INTO v_tenant_id FROM tenant t WHERE t.personal_owner_user_id = v_user_id;

      INSERT INTO tenant_membership (tenant_id, user_id, role)
      VALUES (v_tenant_id, v_user_id, 'owner')
      ON CONFLICT ON CONSTRAINT tenant_membership_pkey DO NOTHING;
      v_role := 'owner';
      v_membership_status := 'active';
      v_tenant_status := 'active';

      INSERT INTO email_address (user_id, email, email_normalized, verified_at, is_primary)
      VALUES (v_user_id, v_input_email, v_input_email_normalized, now(), true)
      ON CONFLICT ON CONSTRAINT email_address_user_email_unique
      DO UPDATE SET verified_at = COALESCE(email_address.verified_at, EXCLUDED.verified_at);
      v_email := v_input_email;

      INSERT INTO outbox_event (event_type, payload)
      VALUES ('account.created', jsonb_build_object('userId', v_user_id, 'tenantId', v_tenant_id));
    END IF;
  END IF;

  IF NOT v_created THEN
    -- Lock authorization state before recording a successful login. A tenant or
    -- membership suspension racing this call therefore serializes on these rows
    -- and can never be followed by a misleading last_login_at/email mutation.
    SELECT t.id, m.role, m.status, t.status
      INTO v_tenant_id, v_role, v_membership_status, v_tenant_status
    FROM tenant t
    JOIN tenant_membership m
      ON m.tenant_id = t.id AND m.user_id = v_user_id
    WHERE t.personal_owner_user_id = v_user_id
    FOR UPDATE OF t, m;

    IF v_tenant_id IS NULL
       OR v_membership_status <> 'active'
       OR v_tenant_status <> 'active' THEN
      RETURN QUERY SELECT false, v_user_id, v_tenant_id, v_status, v_display,
        v_email, v_role, v_membership_status, v_tenant_status, 'ok'::text;
      RETURN;
    END IF;

    UPDATE auth_identity
    SET last_login_at = now(),
        email_verified = CASE WHEN p_is_refresh IS TRUE THEN email_verified ELSE true END
    WHERE issuer = p_issuer AND subject = p_subject;

    IF p_is_refresh IS FALSE THEN
      INSERT INTO email_address (user_id, email, email_normalized, verified_at, is_primary)
      VALUES (v_user_id, v_input_email, v_input_email_normalized, now(), false)
      ON CONFLICT ON CONSTRAINT email_address_user_email_unique
      DO UPDATE SET verified_at = COALESCE(email_address.verified_at, EXCLUDED.verified_at);
      v_email := COALESCE(v_input_email, v_email);
    END IF;
  END IF;

  PERFORM creator_record_audit_event(
    v_user_id, v_tenant_id,
    CASE WHEN v_created THEN 'account.provisioned' ELSE 'account.login' END,
    jsonb_build_object('provider', p_provider, 'issuer', p_issuer));

  RETURN QUERY SELECT v_created, v_user_id, v_tenant_id, v_status, v_display,
    v_email, v_role, v_membership_status, v_tenant_status, 'ok'::text;
END $$;

REVOKE ALL ON FUNCTION creator_record_audit_event(uuid, uuid, text, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION creator_request_account_deletion() FROM PUBLIC;
REVOKE ALL ON FUNCTION creator_cancel_account_deletion() FROM PUBLIC;
REVOKE ALL ON FUNCTION creator_lock_session_authorization(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION creator_provision_account(text, text, text, text, text, boolean, text, boolean) FROM PUBLIC;
REVOKE ALL ON FUNCTION creator_outbox_claim(integer, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION creator_outbox_ack(bigint, uuid) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION creator_provision_account(text, text, text, text, text, boolean, text, boolean) TO creator_app;
GRANT EXECUTE ON FUNCTION creator_request_account_deletion() TO creator_app;
GRANT EXECUTE ON FUNCTION creator_cancel_account_deletion() TO creator_app;
GRANT EXECUTE ON FUNCTION creator_lock_session_authorization(uuid, uuid) TO creator_app;
GRANT EXECUTE ON FUNCTION creator_outbox_claim(integer, integer) TO creator_app;
GRANT EXECUTE ON FUNCTION creator_outbox_ack(bigint, uuid) TO creator_app;

RESET ROLE;

-- ---------------------------------------------------------------------------
-- 4. Purge belongs to the maintenance identity, and only removes an account the
--    user actually asked to delete, after its retention window.
-- ---------------------------------------------------------------------------
SET ROLE creator_maintenance_definer;

ALTER DEFAULT PRIVILEGES
  REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;

CREATE OR REPLACE FUNCTION creator_purge_account(p_user_id uuid)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_status text;
BEGIN
  -- Match the login lock order (identities -> account -> request) so a refresh
  -- racing scheduled purge cannot deadlock on opposite row-lock order.
  PERFORM ai.user_id
  FROM auth_identity ai
  WHERE ai.user_id = p_user_id
  ORDER BY ai.issuer, ai.subject
  FOR UPDATE;

  -- Lock the account and its request together, so two maintenance runs cannot
  -- both decide to purge, and a status change mid-flight cannot be missed.
  SELECT u.status INTO v_status
  FROM app_user u
  JOIN account_deletion_request r ON r.user_id = u.id
  WHERE u.id = p_user_id
    AND u.status = 'deletion_pending'
    AND r.status = 'pending'
    AND r.scheduled_purge_at IS NOT NULL
    AND r.scheduled_purge_at <= now()
  FOR UPDATE OF u, r;

  IF v_status IS NULL THEN
    -- Idempotent and safe: an active account, a request that is not due, or an
    -- account already purged all return false rather than deleting anything.
    RETURN false;
  END IF;

  UPDATE account_deletion_request SET status = 'completed' WHERE user_id = p_user_id;
  PERFORM creator_record_audit_event(p_user_id, NULL, 'account.purged', '{}'::jsonb);
  DELETE FROM app_user WHERE id = p_user_id;
  RETURN true;
END $$;

REVOKE ALL ON FUNCTION creator_purge_account(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION creator_purge_account(uuid) FROM creator_maintenance_app;
GRANT EXECUTE ON FUNCTION creator_purge_account(uuid) TO creator_maintenance_app;

RESET ROLE;

-- The purge procedure needs to write the append-only audit trail, which is owned
-- by creator_provisioner.
SET ROLE creator_provisioner;
GRANT EXECUTE ON FUNCTION creator_record_audit_event(uuid, uuid, text, jsonb) TO creator_maintenance_definer;
RESET ROLE;

GRANT SELECT ON account_deletion_request TO creator_maintenance_definer;
GRANT UPDATE (status) ON account_deletion_request TO creator_maintenance_definer;
-- SELECT ... FOR UPDATE takes the UPDATE privilege even though the procedure
-- never changes app_user before its final DELETE. This role is NOLOGIN; the
-- operator login still receives only EXECUTE on the guarded procedure.
GRANT SELECT, DELETE ON app_user TO creator_maintenance_definer;
GRANT UPDATE (id) ON app_user TO creator_maintenance_definer;
GRANT SELECT ON auth_identity TO creator_maintenance_definer;
GRANT UPDATE (id) ON auth_identity TO creator_maintenance_definer;
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM creator_maintenance_app;

-- ---------------------------------------------------------------------------
-- 5. Give the elevation back. A later migration that needs to own new functions
--    must grant CREATE around its own work, exactly as this one does.
-- ---------------------------------------------------------------------------
REVOKE CREATE ON SCHEMA public FROM creator_provisioner;
REVOKE CREATE ON SCHEMA public FROM creator_maintenance_definer;
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO creator_app;
GRANT USAGE ON SCHEMA public TO creator_provisioner;
GRANT USAGE ON SCHEMA public TO creator_maintenance_definer;
GRANT USAGE ON SCHEMA public TO creator_maintenance_app;
