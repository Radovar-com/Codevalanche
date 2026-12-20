-- Creator accounts — provisioning and privilege hardening (additive).
--
-- Fixes three structural defects in 0001/0002 (which are already versioned and
-- must not be edited):
--
--   1. RLS could be bypassed by the runtime role itself. The policies trusted a
--      `creator.provisioning` GUC, and any role able to run SQL can SET a GUC —
--      so the protection was decorative. Trust now rests on `current_user`,
--      which the runtime cannot change: only a SECURITY DEFINER function owned
--      by a dedicated NOLOGIN role executes as the privileged identity.
--   2. audit_event carried FKs with ON DELETE SET NULL, which attempts an UPDATE
--      that the append-only trigger always rejects — making user deletion
--      impossible. The historical UUIDs stay as plain values.
--   3. The runtime role held broad DELETE/UPDATE and an unusable outbox grant.
--      Provisioning and outbox handling move into narrow, explicitly granted
--      procedures.

-- ---------------------------------------------------------------------------
-- 1. Dedicated provisioning identity (no login, no password, never assumable by
--    the runtime role because membership is never granted).
-- ---------------------------------------------------------------------------
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'creator_provisioner') THEN
    CREATE ROLE creator_provisioner NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
  END IF;
END $$;

GRANT SELECT, INSERT, UPDATE, DELETE ON app_user, auth_identity, email_address,
  tenant, tenant_membership TO creator_provisioner;
GRANT INSERT ON audit_event, outbox_event TO creator_provisioner;
GRANT SELECT, UPDATE ON outbox_event TO creator_provisioner;
GRANT USAGE ON SCHEMA public TO creator_provisioner;

-- ---------------------------------------------------------------------------
-- 2. Replace GUC-based policies with role-based ones.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION creator_provisioning_active() RETURNS boolean LANGUAGE sql STABLE AS $$
  -- Retained for compatibility, but it no longer grants anything: the GUC is not
  -- a trust signal. Only the dedicated provisioning role is privileged.
  SELECT current_user = 'creator_provisioner'
$$;

DROP POLICY IF EXISTS app_user_self ON app_user;
CREATE POLICY app_user_self ON app_user
  USING (id = creator_current_app_user_id() OR current_user = 'creator_provisioner')
  WITH CHECK (current_user = 'creator_provisioner' OR id = creator_current_app_user_id());

DROP POLICY IF EXISTS auth_identity_scope ON auth_identity;
CREATE POLICY auth_identity_scope ON auth_identity
  USING (user_id = creator_current_app_user_id() OR current_user = 'creator_provisioner')
  WITH CHECK (current_user = 'creator_provisioner');

DROP POLICY IF EXISTS email_address_scope ON email_address;
CREATE POLICY email_address_scope ON email_address
  USING (user_id = creator_current_app_user_id() OR current_user = 'creator_provisioner')
  WITH CHECK (current_user = 'creator_provisioner' OR user_id = creator_current_app_user_id());

DROP POLICY IF EXISTS tenant_member_visibility ON tenant;
CREATE POLICY tenant_member_visibility ON tenant
  USING (
    current_user = 'creator_provisioner'
    OR EXISTS (
      SELECT 1 FROM tenant_membership m
      WHERE m.tenant_id = tenant.id
        AND m.user_id = creator_current_app_user_id()
        AND m.status = 'active'
    )
  )
  WITH CHECK (current_user = 'creator_provisioner');

DROP POLICY IF EXISTS tenant_membership_scope ON tenant_membership;
CREATE POLICY tenant_membership_scope ON tenant_membership
  USING (user_id = creator_current_app_user_id() OR current_user = 'creator_provisioner')
  WITH CHECK (current_user = 'creator_provisioner');

DROP POLICY IF EXISTS terms_acceptance_scope ON terms_acceptance;
CREATE POLICY terms_acceptance_scope ON terms_acceptance
  USING (user_id = creator_current_app_user_id() OR current_user = 'creator_provisioner')
  WITH CHECK (current_user = 'creator_provisioner' OR user_id = creator_current_app_user_id());

DROP POLICY IF EXISTS user_consent_scope ON user_consent;
CREATE POLICY user_consent_scope ON user_consent
  USING (user_id = creator_current_app_user_id() OR current_user = 'creator_provisioner')
  WITH CHECK (current_user = 'creator_provisioner' OR user_id = creator_current_app_user_id());

DROP POLICY IF EXISTS account_device_scope ON account_device;
CREATE POLICY account_device_scope ON account_device
  USING (user_id = creator_current_app_user_id() OR current_user = 'creator_provisioner')
  WITH CHECK (current_user = 'creator_provisioner' OR user_id = creator_current_app_user_id());

DROP POLICY IF EXISTS account_deletion_request_scope ON account_deletion_request;
CREATE POLICY account_deletion_request_scope ON account_deletion_request
  USING (user_id = creator_current_app_user_id() OR current_user = 'creator_provisioner')
  WITH CHECK (user_id = creator_current_app_user_id());

-- ---------------------------------------------------------------------------
-- 3. audit_event: keep historical actor/tenant ids, drop the impossible FKs.
-- ---------------------------------------------------------------------------
ALTER TABLE audit_event DROP CONSTRAINT IF EXISTS audit_event_actor_user_id_fkey;
ALTER TABLE audit_event DROP CONSTRAINT IF EXISTS audit_event_tenant_id_fkey;
COMMENT ON COLUMN audit_event.actor_user_id IS
  'Historical actor id. Intentionally not a foreign key: audit rows are append-only and must survive account deletion.';

-- ---------------------------------------------------------------------------
-- 4. Narrow the runtime role.
-- ---------------------------------------------------------------------------
REVOKE DELETE ON app_user FROM creator_app;
REVOKE UPDATE ON auth_identity, tenant, tenant_membership FROM creator_app;
REVOKE UPDATE ON outbox_event FROM creator_app;
REVOKE INSERT ON auth_identity, tenant, tenant_membership FROM creator_app;
-- Profile self-service stays available at column granularity.
GRANT UPDATE (display_name, locale, timezone, updated_at) ON app_user TO creator_app;

-- ---------------------------------------------------------------------------
-- 5. Provisioning as one narrow SECURITY DEFINER procedure.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION creator_provision_account(
  p_issuer text,
  p_subject text,
  p_provider text,
  p_email text,
  p_email_normalized text,
  p_email_verified boolean,
  p_display_name text
) RETURNS TABLE (
  created boolean,
  user_id uuid,
  tenant_id uuid,
  user_status text,
  display_name text,
  membership_role text,
  membership_status text,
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
  v_created boolean := false;
  v_role text;
  v_membership_status text;
  v_conflicting_user uuid;
BEGIN
  SELECT ai.user_id, u.status, u.display_name
    INTO v_user_id, v_status, v_display
  FROM auth_identity ai
  JOIN app_user u ON u.id = ai.user_id
  WHERE ai.issuer = p_issuer AND ai.subject = p_subject
  FOR UPDATE OF ai;

  IF v_user_id IS NULL THEN
    -- A verified address already bound to a different account must never be
    -- auto-linked: the operator/user has to resolve it explicitly.
    IF p_email_normalized IS NOT NULL AND p_email_verified THEN
      SELECT e.user_id INTO v_conflicting_user
      FROM email_address e
      WHERE e.email_normalized = p_email_normalized AND e.verified_at IS NOT NULL
      LIMIT 1;
      IF v_conflicting_user IS NOT NULL THEN
        RETURN QUERY SELECT false, NULL::uuid, NULL::uuid, NULL::text, NULL::text,
          NULL::text, NULL::text, 'identity_link_required'::text;
        RETURN;
      END IF;
    END IF;

    INSERT INTO app_user (status, display_name) VALUES ('active', p_display_name)
    RETURNING id INTO v_user_id;

    INSERT INTO auth_identity (user_id, issuer, subject, provider, email_verified, last_login_at)
    VALUES (v_user_id, p_issuer, p_subject, p_provider, p_email_verified, now())
    ON CONFLICT (issuer, subject) DO NOTHING;

    IF NOT FOUND THEN
      -- Lost the concurrent race: drop our orphan and adopt the winner.
      DELETE FROM app_user WHERE id = v_user_id;
      SELECT ai.user_id, u.status, u.display_name
        INTO v_user_id, v_status, v_display
      FROM auth_identity ai
      JOIN app_user u ON u.id = ai.user_id
      WHERE ai.issuer = p_issuer AND ai.subject = p_subject;
      IF v_user_id IS NULL THEN
        RETURN QUERY SELECT false, NULL::uuid, NULL::uuid, NULL::text, NULL::text,
          NULL::text, NULL::text, 'provisioning_race_unresolved'::text;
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
      ON CONFLICT (tenant_id, user_id) DO NOTHING;

      IF p_email IS NOT NULL THEN
        INSERT INTO email_address (user_id, email, email_normalized, verified_at, is_primary)
        VALUES (v_user_id, p_email, p_email_normalized,
                CASE WHEN p_email_verified THEN now() ELSE NULL END, true)
        ON CONFLICT (user_id, email_normalized)
        DO UPDATE SET verified_at = COALESCE(email_address.verified_at, EXCLUDED.verified_at);
      END IF;

      INSERT INTO outbox_event (event_type, payload)
      VALUES ('account.created', jsonb_build_object('userId', v_user_id, 'tenantId', v_tenant_id));
    END IF;
  END IF;

  IF NOT v_created THEN
    UPDATE auth_identity
    SET last_login_at = now(),
        -- Verification never regresses on a repeat login.
        email_verified = auth_identity.email_verified OR p_email_verified
    WHERE issuer = p_issuer AND subject = p_subject;

    IF p_email IS NOT NULL THEN
      INSERT INTO email_address (user_id, email, email_normalized, verified_at, is_primary)
      VALUES (v_user_id, p_email, p_email_normalized,
              CASE WHEN p_email_verified THEN now() ELSE NULL END, false)
      ON CONFLICT (user_id, email_normalized)
      DO UPDATE SET verified_at = COALESCE(email_address.verified_at, EXCLUDED.verified_at);
    END IF;

    SELECT t.id INTO v_tenant_id FROM tenant t WHERE t.personal_owner_user_id = v_user_id;
  END IF;

  SELECT m.role, m.status INTO v_role, v_membership_status
  FROM tenant_membership m
  WHERE m.user_id = v_user_id AND m.tenant_id = v_tenant_id;

  -- Only a login that actually succeeds is recorded.
  IF v_status = 'active' AND COALESCE(v_membership_status, 'active') = 'active' THEN
    INSERT INTO audit_event (actor_user_id, tenant_id, event_type, details)
    VALUES (v_user_id, v_tenant_id,
            CASE WHEN v_created THEN 'account.provisioned' ELSE 'account.login' END,
            jsonb_build_object('provider', p_provider, 'issuer', p_issuer));
  END IF;

  RETURN QUERY SELECT v_created, v_user_id, v_tenant_id, v_status, v_display,
    v_role, v_membership_status, 'ok'::text;
END $$;

ALTER FUNCTION creator_provision_account(text, text, text, text, text, boolean, text)
  OWNER TO creator_provisioner;
REVOKE ALL ON FUNCTION creator_provision_account(text, text, text, text, text, boolean, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION creator_provision_account(text, text, text, text, text, boolean, text) TO creator_app;

-- ---------------------------------------------------------------------------
-- 6. Outbox claim/ack as real, least-privilege operations.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION creator_outbox_claim(p_limit integer)
RETURNS TABLE (id bigint, event_type text, payload jsonb)
LANGUAGE sql SECURITY DEFINER SET search_path = public, pg_temp AS $$
  UPDATE outbox_event
  SET processed_at = NULL
  WHERE outbox_event.id IN (
    SELECT o.id FROM outbox_event o
    WHERE o.processed_at IS NULL
    ORDER BY o.created_at
    FOR UPDATE SKIP LOCKED
    LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 10), 100))
  )
  RETURNING outbox_event.id, outbox_event.event_type, outbox_event.payload
$$;

CREATE OR REPLACE FUNCTION creator_outbox_ack(p_id bigint)
RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path = public, pg_temp AS $$
  UPDATE outbox_event SET processed_at = now()
  WHERE id = p_id AND processed_at IS NULL
  RETURNING true
$$;

ALTER FUNCTION creator_outbox_claim(integer) OWNER TO creator_provisioner;
ALTER FUNCTION creator_outbox_ack(bigint) OWNER TO creator_provisioner;
REVOKE ALL ON FUNCTION creator_outbox_claim(integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION creator_outbox_ack(bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION creator_outbox_claim(integer) TO creator_app;
GRANT EXECUTE ON FUNCTION creator_outbox_ack(bigint) TO creator_app;

-- ---------------------------------------------------------------------------
-- 7. Remove the implicit PUBLIC privileges Postgres grants by default.
-- ---------------------------------------------------------------------------
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO creator_app;
GRANT USAGE ON SCHEMA public TO creator_provisioner;
