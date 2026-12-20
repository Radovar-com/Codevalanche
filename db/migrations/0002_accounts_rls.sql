-- Row-Level Security for the Creator accounts schema.
--
-- Layering: the application is the only credential holder, so RLS is the second
-- line of defense against application bugs (cross-tenant/cross-user leakage),
-- not against the server itself. The runtime role (creator_app, created by
-- db/admin/001_roles.sql) is NOBYPASSRLS and owns nothing; FORCE ROW LEVEL
-- SECURITY makes the policies apply to the table owner too.
--
-- Request context is provided per transaction:
--   SELECT set_config('creator.app_user_id', $1, true);
-- Provisioning (the trusted admission path) additionally sets:
--   SELECT set_config('creator.provisioning', 'on', true);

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

CREATE FUNCTION creator_current_app_user_id() RETURNS uuid LANGUAGE sql STABLE AS $$
  SELECT NULLIF(current_setting('creator.app_user_id', true), '')::uuid
$$;

CREATE FUNCTION creator_provisioning_active() RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT current_setting('creator.provisioning', true) = 'on'
$$;

CREATE POLICY app_user_self ON app_user
  USING (id = creator_current_app_user_id() OR creator_provisioning_active())
  WITH CHECK (creator_provisioning_active() OR id = creator_current_app_user_id());

CREATE POLICY auth_identity_scope ON auth_identity
  USING (user_id = creator_current_app_user_id() OR creator_provisioning_active())
  WITH CHECK (creator_provisioning_active());

CREATE POLICY email_address_scope ON email_address
  USING (user_id = creator_current_app_user_id() OR creator_provisioning_active())
  WITH CHECK (creator_provisioning_active() OR user_id = creator_current_app_user_id());

CREATE POLICY tenant_member_visibility ON tenant
  USING (
    creator_provisioning_active()
    OR EXISTS (
      SELECT 1 FROM tenant_membership m
      WHERE m.tenant_id = tenant.id
        AND m.user_id = creator_current_app_user_id()
        AND m.status = 'active'
    )
  )
  WITH CHECK (creator_provisioning_active());

CREATE POLICY tenant_membership_scope ON tenant_membership
  USING (user_id = creator_current_app_user_id() OR creator_provisioning_active())
  WITH CHECK (creator_provisioning_active());

CREATE POLICY terms_acceptance_scope ON terms_acceptance
  USING (user_id = creator_current_app_user_id() OR creator_provisioning_active())
  WITH CHECK (creator_provisioning_active() OR user_id = creator_current_app_user_id());

CREATE POLICY user_consent_scope ON user_consent
  USING (user_id = creator_current_app_user_id() OR creator_provisioning_active())
  WITH CHECK (creator_provisioning_active() OR user_id = creator_current_app_user_id());

CREATE POLICY account_device_scope ON account_device
  USING (user_id = creator_current_app_user_id() OR creator_provisioning_active())
  WITH CHECK (creator_provisioning_active() OR user_id = creator_current_app_user_id());

CREATE POLICY account_deletion_request_scope ON account_deletion_request
  USING (user_id = creator_current_app_user_id() OR creator_provisioning_active())
  WITH CHECK (user_id = creator_current_app_user_id());

-- audit_event / outbox_event carry no direct user visibility requirement for the
-- runtime; they are written by the trusted paths and read by operators.
ALTER TABLE audit_event ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_event FORCE ROW LEVEL SECURITY;
CREATE POLICY audit_event_append ON audit_event
  USING (false)
  WITH CHECK (true);
ALTER TABLE outbox_event ENABLE ROW LEVEL SECURITY;
ALTER TABLE outbox_event FORCE ROW LEVEL SECURITY;
CREATE POLICY outbox_event_append ON outbox_event
  USING (false)
  WITH CHECK (true);

-- Least-privilege grants for the runtime role. The role itself is created by
-- db/admin/001_roles.sql (privileged, run before migrations).
GRANT SELECT, INSERT, UPDATE ON app_user, auth_identity, email_address,
  tenant, tenant_membership, terms_acceptance, user_consent, account_device,
  account_deletion_request TO creator_app;
GRANT INSERT ON audit_event, outbox_event TO creator_app;
GRANT UPDATE (processed_at) ON outbox_event TO creator_app;
GRANT DELETE ON app_user TO creator_app; -- only the same-transaction orphan cleanup during provisioning
