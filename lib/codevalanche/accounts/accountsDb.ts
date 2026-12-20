import { Pool, type PoolClient } from "pg"
import type { AccountsSqlClient } from "./migrationRunner.ts"
import {
  CODEVALANCHE_ACCOUNTS_EXPECTED_SCHEMA_FINGERPRINT,
  CODEVALANCHE_ACCOUNTS_SCHEMA_FINGERPRINT_SQL,
} from "./schemaContract.ts"

class CodevalancheAccountsDbConfigError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "CodevalancheAccountsDbConfigError"
  }
}

type CodevalancheAccountsDbGlobal = typeof globalThis & {
  __codevalancheAccountsPool?: Pool
}

/** Runtime connection: least-privileged role, used to serve requests. */
function resolveCodevalancheDatabaseUrl(
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env,
): string | null {
  const raw = env.CODEVALANCHE_DATABASE_URL
  if (typeof raw !== "string" || raw.trim().length === 0) return null
  return raw.trim()
}

/**
 * Migration connection: a SEPARATE, owner-level credential. Keeping it apart
 * from the runtime URL means the serving process never holds DDL rights, and a
 * compromised runtime cannot reshape the schema.
 */
export function resolveCodevalancheMigrationDatabaseUrl(
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env,
): string | null {
  const raw = env.CODEVALANCHE_DATABASE_MIGRATION_URL
  if (typeof raw !== "string" || raw.trim().length === 0) return null
  return raw.trim()
}

export interface CodevalancheAccountsRoleAssertion {
  ok: boolean
  role: string
  reasons: string[]
}

/**
 * Refuses to serve traffic on an over-privileged credential. A runtime role that
 * is superuser, can bypass RLS, or owns the tables would silently defeat every
 * row-level policy in migration 0002/0003.
 */
export function assertCodevalancheAccountsRuntimeRole(row: {
  current_user?: unknown
  session_user?: unknown
  is_superuser?: unknown
  can_inherit?: unknown
  can_bypass_rls?: unknown
  can_replicate?: unknown
  owns_tables?: unknown
  owns_schemas?: unknown
  can_create_schema_objects?: unknown
  can_create_database_objects?: unknown
  is_provisioner_member?: unknown
  is_maintenance_member?: unknown
  has_any_role_membership?: unknown
  has_inbound_role_membership?: unknown
  can_connect_other_database?: unknown
  can_create_roles?: unknown
  can_create_databases?: unknown
  owns_functions?: unknown
  has_unexpected_direct_privileges?: unknown
  has_invalid_security_contract?: unknown
  schema_fingerprint?: unknown
}): CodevalancheAccountsRoleAssertion {
  const role = String(row.current_user ?? "unknown")
  const sessionRole = String(row.session_user ?? "unknown")
  const reasons: string[] = []
  if (role !== "creator_app") reasons.push("runtime_role_name_unexpected")
  if (sessionRole !== role) reasons.push("runtime_session_role_can_be_restored")
  if (row.is_superuser === true) reasons.push("runtime_role_is_superuser")
  if (row.can_inherit === true) reasons.push("runtime_role_can_inherit")
  if (row.can_bypass_rls === true) reasons.push("runtime_role_can_bypass_rls")
  if (row.can_replicate === true) reasons.push("runtime_role_can_replicate")
  if (row.owns_tables === true) reasons.push("runtime_role_owns_tables")
  if (row.owns_schemas === true) reasons.push("runtime_role_owns_schemas")
  if (row.can_create_schema_objects === true) reasons.push("runtime_role_can_create_schema_objects")
  if (row.can_create_database_objects === true) reasons.push("runtime_role_can_create_database_objects")
  if (row.is_provisioner_member === true) reasons.push("runtime_role_can_assume_provisioner")
  if (row.is_maintenance_member === true) reasons.push("runtime_role_can_assume_maintenance")
  if (row.has_any_role_membership === true) reasons.push("runtime_role_has_role_membership")
  if (row.has_inbound_role_membership === true) reasons.push("runtime_role_has_inbound_membership")
  if (row.can_connect_other_database === true) reasons.push("runtime_role_can_connect_other_database")
  if (row.can_create_roles === true) reasons.push("runtime_role_can_create_roles")
  if (row.can_create_databases === true) reasons.push("runtime_role_can_create_databases")
  if (row.owns_functions === true) reasons.push("runtime_role_owns_functions")
  if (row.has_unexpected_direct_privileges === true) reasons.push("runtime_role_acl_outside_allowlist")
  if (row.has_invalid_security_contract === true) reasons.push("runtime_security_contract_invalid")
  if (row.schema_fingerprint !== CODEVALANCHE_ACCOUNTS_EXPECTED_SCHEMA_FINGERPRINT) {
    reasons.push("runtime_schema_fingerprint_mismatch")
  }
  return { ok: reasons.length === 0, role, reasons }
}

export const CODEVALANCHE_ACCOUNTS_RUNTIME_ROLE_PROBE_SQL = `SELECT current_user AS current_user,
  session_user AS session_user,
  (SELECT rolsuper FROM pg_catalog.pg_roles WHERE rolname = current_user) AS is_superuser,
  (SELECT rolinherit FROM pg_catalog.pg_roles WHERE rolname = current_user) AS can_inherit,
  (SELECT rolbypassrls FROM pg_catalog.pg_roles WHERE rolname = current_user) AS can_bypass_rls,
  (SELECT rolreplication FROM pg_catalog.pg_roles WHERE rolname = current_user) AS can_replicate,
  (SELECT rolcreaterole FROM pg_catalog.pg_roles WHERE rolname = current_user) AS can_create_roles,
  (SELECT rolcreatedb FROM pg_catalog.pg_roles WHERE rolname = current_user) AS can_create_databases,
  pg_catalog.has_schema_privilege(current_user, 'public', 'CREATE') AS can_create_schema_objects,
  pg_catalog.has_database_privilege(
    current_user,
    pg_catalog.current_database(),
    'CREATE'
  ) AS can_create_database_objects,
  pg_catalog.pg_has_role(current_user, 'creator_provisioner', 'SET') AS is_provisioner_member,
  pg_catalog.pg_has_role(current_user, 'creator_maintenance_definer', 'SET') AS is_maintenance_member,
  EXISTS (
    SELECT 1
    FROM pg_catalog.pg_auth_members membership
    JOIN pg_catalog.pg_roles member_role ON member_role.oid = membership.member
    WHERE member_role.rolname = current_user
  ) AS has_any_role_membership,
  EXISTS (
    SELECT 1
    FROM pg_catalog.pg_auth_members membership
    JOIN pg_catalog.pg_roles granted_role ON granted_role.oid = membership.roleid
    WHERE granted_role.rolname = current_user
  ) AS has_inbound_role_membership,
  EXISTS (
    SELECT 1
    FROM pg_catalog.pg_database database
    WHERE database.datallowconn
      AND database.datname <> pg_catalog.current_database()
      AND pg_catalog.has_database_privilege(current_user, database.oid, 'CONNECT')
  ) AS can_connect_other_database,
  EXISTS (
    SELECT 1
    FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
    WHERE p.proowner = (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = current_user)
      AND n.nspname NOT LIKE 'pg\\_%' ESCAPE '\\'
      AND n.nspname <> 'information_schema'
  ) AS owns_functions,
  EXISTS (
    SELECT 1
    FROM pg_catalog.pg_class relation
    JOIN pg_catalog.pg_namespace namespace ON namespace.oid = relation.relnamespace
    WHERE relation.relowner = (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = current_user)
      AND relation.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
      AND namespace.nspname NOT LIKE 'pg\\_%' ESCAPE '\\'
      AND namespace.nspname <> 'information_schema'
  ) AS owns_tables,
  EXISTS (
    SELECT 1
    FROM pg_catalog.pg_namespace namespace
    JOIN pg_catalog.pg_roles owner_role ON owner_role.oid = namespace.nspowner
    WHERE owner_role.rolname = current_user
      AND namespace.nspname NOT LIKE 'pg\\_%' ESCAPE '\\'
      AND namespace.nspname <> 'information_schema'
  ) AS owns_schemas,
  (
    EXISTS (
      SELECT 1
      FROM pg_catalog.pg_class relation
      JOIN pg_catalog.pg_namespace namespace ON namespace.oid = relation.relnamespace
      CROSS JOIN LATERAL pg_catalog.aclexplode(
        COALESCE(
          relation.relacl,
          pg_catalog.acldefault(
            CASE WHEN relation.relkind = 'S' THEN 'S'::"char" ELSE 'r'::"char" END,
            relation.relowner
          )
        )
      ) privilege
      CROSS JOIN pg_catalog.pg_roles runtime_role
      WHERE namespace.nspname NOT LIKE 'pg\\_%' ESCAPE '\\'
        AND namespace.nspname <> 'information_schema'
        AND runtime_role.rolname = current_user
        AND privilege.grantee IN (0, runtime_role.oid)
        AND (
          privilege.grantee = 0
          OR privilege.is_grantable
          OR NOT (
            namespace.nspname = 'public'
            AND privilege.privilege_type = 'SELECT'
            AND relation.relkind IN ('r', 'p')
            AND relation.relname IN (
              'app_user', 'auth_identity', 'email_address', 'tenant',
              'tenant_membership', 'terms_acceptance', 'user_consent',
              'account_device', 'account_deletion_request'
            )
            OR namespace.nspname = 'public'
            AND privilege.privilege_type IN ('INSERT', 'UPDATE')
            AND relation.relkind IN ('r', 'p')
            AND relation.relname IN (
              'terms_acceptance', 'user_consent', 'account_device'
            )
          )
        )
    )
    OR EXISTS (
      SELECT 1
      FROM pg_catalog.pg_attribute attribute
      JOIN pg_catalog.pg_class relation ON relation.oid = attribute.attrelid
      JOIN pg_catalog.pg_namespace namespace ON namespace.oid = relation.relnamespace
      CROSS JOIN LATERAL pg_catalog.aclexplode(attribute.attacl) privilege
      CROSS JOIN pg_catalog.pg_roles runtime_role
      WHERE namespace.nspname NOT LIKE 'pg\\_%' ESCAPE '\\'
        AND namespace.nspname <> 'information_schema'
        AND runtime_role.rolname = current_user
        AND privilege.grantee IN (0, runtime_role.oid)
        AND (
          privilege.grantee = 0
          OR privilege.is_grantable
          OR NOT (
            namespace.nspname = 'public'
            AND relation.relname = 'app_user'
            AND attribute.attname IN ('display_name', 'locale', 'timezone', 'updated_at')
            AND privilege.privilege_type = 'UPDATE'
          )
        )
    )
    OR EXISTS (
      SELECT 1
      FROM pg_catalog.pg_proc procedure
      JOIN pg_catalog.pg_namespace namespace ON namespace.oid = procedure.pronamespace
      CROSS JOIN LATERAL pg_catalog.aclexplode(
        COALESCE(
          procedure.proacl,
          pg_catalog.acldefault('f'::"char", procedure.proowner)
        )
      ) privilege
      CROSS JOIN pg_catalog.pg_roles runtime_role
      WHERE namespace.nspname NOT LIKE 'pg\\_%' ESCAPE '\\'
        AND namespace.nspname <> 'information_schema'
        AND runtime_role.rolname = current_user
        AND privilege.grantee IN (0, runtime_role.oid)
        AND (
          privilege.grantee = 0
          OR privilege.is_grantable
          OR NOT (
            namespace.nspname = 'public'
            AND privilege.privilege_type = 'EXECUTE'
            AND (
              procedure.proname = 'creator_current_app_user_id'
              AND procedure.pronargs = 0
              OR procedure.proname = 'creator_provisioning_active'
              AND procedure.pronargs = 0
              OR procedure.proname = 'creator_provision_account'
              AND procedure.proargtypes = '25 25 25 25 25 16 25 16'::oidvector
              OR procedure.proname = 'creator_outbox_claim'
              AND procedure.proargtypes = '23 23'::oidvector
              OR procedure.proname = 'creator_outbox_ack'
              AND procedure.proargtypes = '20 2950'::oidvector
              OR procedure.proname = 'creator_request_account_deletion'
              AND procedure.pronargs = 0
              OR procedure.proname = 'creator_cancel_account_deletion'
              AND procedure.pronargs = 0
              OR procedure.proname = 'creator_lock_session_authorization'
              AND procedure.proargtypes = '2950 2950'::oidvector
            )
          )
        )
    )
    OR EXISTS (
      SELECT 1
      FROM pg_catalog.pg_namespace namespace
      CROSS JOIN LATERAL pg_catalog.aclexplode(
        COALESCE(
          namespace.nspacl,
          pg_catalog.acldefault('n'::"char", namespace.nspowner)
        )
      ) privilege
      CROSS JOIN pg_catalog.pg_roles runtime_role
      WHERE namespace.nspname NOT LIKE 'pg\\_%' ESCAPE '\\'
        AND namespace.nspname <> 'information_schema'
        AND runtime_role.rolname = current_user
        AND privilege.grantee IN (0, runtime_role.oid)
        AND (
          privilege.grantee = 0
          OR privilege.is_grantable
          OR namespace.nspname <> 'public'
          OR privilege.privilege_type <> 'USAGE'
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
      CROSS JOIN pg_catalog.pg_roles runtime_role
      WHERE database.datallowconn
        AND runtime_role.rolname = current_user
        AND privilege.grantee IN (0, runtime_role.oid)
        AND (
          privilege.grantee = 0
          OR privilege.is_grantable
          OR database.datname <> pg_catalog.current_database()
          OR privilege.privilege_type <> 'CONNECT'
        )
    )
  ) AS has_unexpected_direct_privileges,
  (
    EXISTS (
      SELECT 1
      FROM (
        VALUES
          ('account_deletion_request'),
          ('account_device'),
          ('app_user'),
          ('audit_event'),
          ('auth_identity'),
          ('email_address'),
          ('outbox_event'),
          ('tenant'),
          ('tenant_membership'),
          ('terms_acceptance'),
          ('user_consent')
      ) expected(name)
      LEFT JOIN pg_catalog.pg_class relation
        ON relation.relname = expected.name
       AND relation.relnamespace = 'public'::pg_catalog.regnamespace
      LEFT JOIN pg_catalog.pg_roles owner_role
        ON owner_role.oid = relation.relowner
      WHERE relation.oid IS NULL
         OR relation.relkind <> 'r'
         OR owner_role.rolname <> 'creator_owner'
         OR NOT relation.relrowsecurity
         OR NOT relation.relforcerowsecurity
    )
    OR (
      SELECT pg_catalog.count(*) <> 11
      FROM pg_catalog.pg_policy policy
      JOIN pg_catalog.pg_class relation ON relation.oid = policy.polrelid
      WHERE relation.relnamespace = 'public'::pg_catalog.regnamespace
        AND policy.polname IN (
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
        )
        AND policy.polpermissive
        AND policy.polcmd = '*'
        AND policy.polroles = ARRAY[0::oid]
    )
    OR (
      SELECT pg_catalog.count(*) <> 1
      FROM pg_catalog.pg_trigger trigger
      JOIN pg_catalog.pg_class relation ON relation.oid = trigger.tgrelid
      WHERE relation.relnamespace = 'public'::pg_catalog.regnamespace
        AND NOT trigger.tgisinternal
        AND relation.relname = 'audit_event'
        AND trigger.tgname = 'audit_event_no_update_delete'
        AND trigger.tgenabled = 'O'
    )
    OR EXISTS (
      SELECT 1
      FROM pg_catalog.pg_proc procedure
      JOIN pg_catalog.pg_roles owner_role ON owner_role.oid = procedure.proowner
      WHERE procedure.oid IN (
        pg_catalog.to_regprocedure(
          'public.creator_provision_account(text,text,text,text,text,boolean,text,boolean)'
        ),
        pg_catalog.to_regprocedure('public.creator_request_account_deletion()'),
        pg_catalog.to_regprocedure('public.creator_cancel_account_deletion()'),
        pg_catalog.to_regprocedure('public.creator_lock_session_authorization(uuid,uuid)')
      )
        AND (
          owner_role.rolname <> 'creator_provisioner'
          OR NOT procedure.prosecdef
          OR procedure.proconfig IS DISTINCT FROM ARRAY['search_path=public, pg_temp']
        )
    )
    OR (
      SELECT pg_catalog.count(*) <> 4
      FROM pg_catalog.pg_proc procedure
      WHERE procedure.oid IN (
        pg_catalog.to_regprocedure(
          'public.creator_provision_account(text,text,text,text,text,boolean,text,boolean)'
        ),
        pg_catalog.to_regprocedure('public.creator_request_account_deletion()'),
        pg_catalog.to_regprocedure('public.creator_cancel_account_deletion()'),
        pg_catalog.to_regprocedure('public.creator_lock_session_authorization(uuid,uuid)')
      )
    )
  ) AS has_invalid_security_contract,
  (${CODEVALANCHE_ACCOUNTS_SCHEMA_FINGERPRINT_SQL}) AS schema_fingerprint`

export async function verifyCodevalancheAccountsRuntimeRole(client: AccountsSqlClient): Promise<CodevalancheAccountsRoleAssertion> {
  const probe = await client.query(CODEVALANCHE_ACCOUNTS_RUNTIME_ROLE_PROBE_SQL)
  const assertion = assertCodevalancheAccountsRuntimeRole(probe.rows[0] ?? {})
  if (!assertion.ok) {
    throw new CodevalancheAccountsDbConfigError(
      `Codevalanche account store refuses an over-privileged runtime role: ${assertion.reasons.join(", ")}`,
    )
  }
  return assertion
}

/**
 * Lazy singleton pool. The connection string is read from CODEVALANCHE_DATABASE_URL,
 * is never logged, and never reaches the renderer or the packaged config.
 */
function getCodevalancheAccountsPool(): Pool {
  const url = resolveCodevalancheDatabaseUrl()
  if (!url) {
    throw new CodevalancheAccountsDbConfigError(
      "CODEVALANCHE_DATABASE_URL is required for the Codevalanche account store. The value must never be logged.",
    )
  }
  const accountsGlobal = globalThis as CodevalancheAccountsDbGlobal
  if (!accountsGlobal.__codevalancheAccountsPool) {
    const pool = new Pool({ connectionString: url, max: 5 })
    // An idle client failure (server restart, network drop) emits on the pool.
    // Without a listener Node treats it as an unhandled 'error' event and kills
    // the process; the message is deliberately not echoed since it can embed
    // connection details.
    pool.on("error", () => {})
    accountsGlobal.__codevalancheAccountsPool = pool
  }
  return accountsGlobal.__codevalancheAccountsPool
}

/**
 * Runs `fn` inside a single BEGIN/COMMIT transaction, rolling back on any error.
 * If the rollback itself fails the connection is destroyed rather than returned
 * to the pool: a client left mid-transaction would poison the next borrower.
 */
export async function withCodevalancheAccountsTransaction<T>(
  fn: (client: AccountsSqlClient) => Promise<T>,
  deps: { pool?: { connect(): Promise<PoolClient> }; verifyRole?: boolean } = {},
): Promise<T> {
  const pool = deps.pool ?? getCodevalancheAccountsPool()
  const client = await pool.connect()
  let poisoned = false
  try {
    if (deps.verifyRole !== false) {
      await verifyCodevalancheAccountsRuntimeRole(client)
    }
    await client.query("BEGIN")
    const result = await fn(client)
    await client.query("COMMIT")
    return result
  } catch (error) {
    try {
      await client.query("ROLLBACK")
    } catch {
      poisoned = true
    }
    throw error
  } finally {
    client.release(poisoned)
  }
}

/**
 * Sets the per-transaction RLS context for user-scoped reads. Parametrized —
 * set_config is the safe channel for GUCs.
 */
export async function setCodevalancheAccountsRequestContext(
  client: AccountsSqlClient,
  input: { appUserId: string },
): Promise<void> {
  await client.query("SELECT pg_catalog.set_config('creator.app_user_id', $1, true)", [input.appUserId])
}
