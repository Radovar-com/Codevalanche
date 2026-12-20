/**
 * Destructive live verification for the dedicated Codevalanche Accounts PostgreSQL
 * cluster. This script intentionally uses the canonical role/database names
 * and executes the documented pure-SQL bootstrap files verbatim.
 *
 * Required environment:
 *   CODEVALANCHE_ACCOUNTS_LIVE_ADMIN_URL
 *     Direct PostgreSQL 16 superuser URL connected to `postgres`.
 *   CODEVALANCHE_ACCOUNTS_LIVE_DISPOSABLE_CLUSTER=1
 *     Explicit acknowledgement that the target is a fresh, disposable,
 *     Codevalanche-only cluster. The bootstrap revokes maintenance-database ACLs and
 *     is not safe for a shared instance.
 *
 * The script leaves the verified database in place. Delete the entire
 * disposable cluster after inspection; do not try to recycle it as a shared
 * PostgreSQL instance.
 */
import { randomBytes, randomUUID } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { Pool, type PoolClient } from "pg"
import {
  setCodevalancheAccountsRequestContext,
  verifyCodevalancheAccountsRuntimeRole,
} from "../lib/codevalanche/accounts/accountsDb.ts"
import {
  CodevalancheAccountIdentityLinkRequiredError,
  provisionCodevalancheAccountFromOidc,
  type CodevalancheAccountProvisioningInput,
} from "../lib/codevalanche/accounts/accountRepository.ts"
import { lockCodevalancheAccountSessionAuthorization } from "../lib/codevalanche/accounts/accountSessionAuthorization.ts"
import {
  CODEVALANCHE_ACCOUNTS_EXPECTED_SCHEMA_FINGERPRINT,
  CODEVALANCHE_ACCOUNTS_SCHEMA_FINGERPRINT_SQL,
} from "../lib/codevalanche/accounts/schemaContract.ts"
import {
  loadCodevalancheAccountsMigrationsFromDir,
  runCodevalancheAccountsMigrations,
} from "../lib/codevalanche/accounts/migrationRunner.ts"

const repoRoot = fileURLToPath(new URL("..", import.meta.url))
const adminUrl = process.env.CODEVALANCHE_ACCOUNTS_LIVE_ADMIN_URL?.trim() ?? ""
const disposableAcknowledged = process.env.CODEVALANCHE_ACCOUNTS_LIVE_DISPOSABLE_CLUSTER === "1"
const results: Array<{ name: string; ok: boolean; detail?: string }> = []

function check(name: string, ok: boolean, detail?: string) {
  results.push({ name, ok, detail })
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail && !ok ? ` - ${detail}` : ""}`)
}

function errorDetail(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

function errorCode(error: unknown): string | null {
  if (typeof error !== "object" || error === null || !("code" in error)) return null
  return typeof error.code === "string" ? error.code : null
}

async function assertRejects(
  name: string,
  run: () => Promise<unknown>,
  expectedCode?: string,
) {
  try {
    await run()
    check(name, false, "operation unexpectedly succeeded")
  } catch (error) {
    const code = errorCode(error)
    check(
      name,
      expectedCode === undefined || code === expectedCode,
      expectedCode !== undefined && code !== expectedCode
        ? `expected SQLSTATE ${expectedCode}, received ${code ?? "none"}: ${errorDetail(error)}`
        : undefined,
    )
  }
}

function requireEnvironment() {
  if (!adminUrl || !disposableAcknowledged) {
    console.error(
      "[accounts:verify:live] BLOCKED - live verification needs BOTH:\n"
      + "  CODEVALANCHE_ACCOUNTS_LIVE_ADMIN_URL=postgresql://postgres@127.0.0.1:<port>/postgres\n"
      + "  CODEVALANCHE_ACCOUNTS_LIVE_DISPOSABLE_CLUSTER=1\n"
      + "The target must be a fresh PostgreSQL 16 cluster dedicated to Codevalanche Accounts.",
    )
    process.exit(2)
  }
}

function readAdminSql(name: string): string {
  return fs.readFileSync(path.join(repoRoot, "db", "admin", name), "utf8")
}

function databaseUrl(baseUrl: string, username?: string, password?: string): string {
  const parsed = new URL(baseUrl)
  parsed.pathname = "/creator_accounts"
  if (username !== undefined) parsed.username = username
  if (password !== undefined) parsed.password = password
  return parsed.toString()
}

function temporarySecret(): string {
  return randomBytes(32).toString("base64url")
}

async function setTemporaryScramPassword(
  admin: Pool,
  role: "creator_owner" | "creator_app" | "creator_maintenance_app",
  password: string,
) {
  const statement = await admin.query<{ sql: string }>(
    "SELECT pg_catalog.format('ALTER ROLE %I PASSWORD %L', $1::text, $2::text) AS sql",
    [role, password],
  )
  const sql = statement.rows[0]?.sql
  if (!sql) throw new Error(`could not prepare temporary password for ${role}`)
  await admin.query(sql)
}

async function withTransaction<T>(
  pool: Pool,
  run: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect()
  try {
    await client.query("BEGIN")
    const value = await run(client)
    await client.query("COMMIT")
    return value
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined)
    throw error
  } finally {
    client.release()
  }
}

async function provisionAsRuntime(
  pool: Pool,
  input: CodevalancheAccountProvisioningInput,
) {
  return withTransaction(pool, (client) =>
    provisionCodevalancheAccountFromOidc(client, input))
}

async function callWithUserContext<T>(
  pool: Pool,
  userId: string,
  run: (client: PoolClient) => Promise<T>,
): Promise<T> {
  return withTransaction(pool, async (client) => {
    await setCodevalancheAccountsRequestContext(client, { appUserId: userId })
    return run(client)
  })
}

function identity(
  subject: string,
  verified = true,
  email = `${subject}@example.test`,
): CodevalancheAccountProvisioningInput {
  return {
    issuer: "https://id.example.test/realms/creator",
    subject,
    provider: "keycloak",
    email,
    emailVerified: verified,
    displayName: "Live User",
  }
}

async function main() {
  requireEnvironment()

  const ownerPassword = temporarySecret()
  const appPassword = temporarySecret()
  const maintenancePassword = temporarySecret()
  const admin = new Pool({ connectionString: adminUrl, max: 1 })
  admin.on("error", () => undefined)

  let adminDb: Pool | null = null
  let ownerPool: Pool | null = null
  let appPool: Pool | null = null
  let maintenancePool: Pool | null = null

  try {
    const server = await admin.query<{
      current_database: string
      session_user: string
      direct_superuser: boolean
      server_version_num: string
    }>(
      `SELECT current_database() AS current_database,
              session_user AS session_user,
              current_user = session_user
                AND (SELECT rolsuper
                     FROM pg_catalog.pg_roles
                     WHERE rolname = session_user) AS direct_superuser,
              current_setting('server_version_num') AS server_version_num`,
    )
    const serverRow = server.rows[0]
    const serverMajor = Math.floor(Number(serverRow?.server_version_num ?? 0) / 10000)
    check(
      "preflight: direct PostgreSQL 16 superuser connected to postgres",
      serverRow?.current_database === "postgres"
        && serverRow?.direct_superuser === true
        && serverMajor === 16,
      JSON.stringify(serverRow),
    )
    if (results.some((result) => !result.ok)) return report()

    await admin.query(readAdminSql("001_roles_cluster.sql"))
    await admin.query(readAdminSql("001_database_create.sql"))
    await admin.query(readAdminSql("001_database_acl.sql"))
    check("bootstrap: canonical fenced roles and database created", true)

    await admin.query("SET password_encryption = 'scram-sha-256'")
    await setTemporaryScramPassword(admin, "creator_owner", ownerPassword)
    await setTemporaryScramPassword(admin, "creator_app", appPassword)
    await setTemporaryScramPassword(admin, "creator_maintenance_app", maintenancePassword)
    check("bootstrap: three temporary SCRAM credentials installed without argv secrets", true)

    adminDb = new Pool({ connectionString: databaseUrl(adminUrl), max: 3 })
    adminDb.on("error", () => undefined)
    await adminDb.query(readAdminSql("001_roles_database.sql"))
    check("bootstrap: database-local schema and search-path fence applied", true)

    ownerPool = new Pool({
      connectionString: databaseUrl(adminUrl, "creator_owner", ownerPassword),
      max: 2,
    })
    ownerPool.on("error", () => undefined)
    const migrations = loadCodevalancheAccountsMigrationsFromDir(
      path.join(repoRoot, "db", "migrations"),
    )
    const ownerClient = await ownerPool.connect()
    try {
      const applied = await runCodevalancheAccountsMigrations({
        client: ownerClient,
        migrations,
      })
      check(
        "migrations: exact 0001..0004 chain applies as NOCREATEROLE owner",
        applied.applied.length === migrations.length && applied.skipped.length === 0,
        `applied=${applied.applied.join(",")} skipped=${applied.skipped.join(",")}`,
      )
    } finally {
      ownerClient.release()
    }

    await adminDb.query(readAdminSql("003_roles_finalize.sql"))
    check("finalizer: exact contract accepted before runtime LOGIN/CONNECT", true)

    appPool = new Pool({
      connectionString: databaseUrl(adminUrl, "creator_app", appPassword),
      max: 6,
    })
    maintenancePool = new Pool({
      connectionString: databaseUrl(
        adminUrl,
        "creator_maintenance_app",
        maintenancePassword,
      ),
      max: 2,
    })
    appPool.on("error", () => undefined)
    maintenancePool.on("error", () => undefined)

    const runtimeClient = await appPool.connect()
    try {
      const roleAssertion = await verifyCodevalancheAccountsRuntimeRole(runtimeClient)
      check(
        "runtime: production role verifier accepts the finalized creator_app",
        roleAssertion.ok,
        roleAssertion.reasons.join(","),
      )
    } finally {
      runtimeClient.release()
    }

    const runtimeFingerprint = await appPool.query<{ schema_fingerprint: string }>(
      CODEVALANCHE_ACCOUNTS_SCHEMA_FINGERPRINT_SQL,
    )
    check(
      "contract: runtime observes the exact semantic schema fingerprint",
      runtimeFingerprint.rows[0]?.schema_fingerprint
        === CODEVALANCHE_ACCOUNTS_EXPECTED_SCHEMA_FINGERPRINT,
      runtimeFingerprint.rows[0]?.schema_fingerprint,
    )

    const tamperClient = await adminDb.connect()
    try {
      await tamperClient.query("BEGIN")
      await tamperClient.query(
        "ALTER POLICY app_user_self ON public.app_user USING (true)",
      )
      const tampered = await tamperClient.query<{ schema_fingerprint: string }>(
        CODEVALANCHE_ACCOUNTS_SCHEMA_FINGERPRINT_SQL,
      )
      check(
        "contract: a weakened RLS expression changes the fingerprint",
        tampered.rows[0]?.schema_fingerprint
          !== CODEVALANCHE_ACCOUNTS_EXPECTED_SCHEMA_FINGERPRINT,
      )
    } finally {
      await tamperClient.query("ROLLBACK").catch(() => undefined)
      tamperClient.release()
    }

    const suffix = randomUUID().replaceAll("-", "")
    const first = await provisionAsRuntime(appPool, identity(`live-${suffix}`))
    check(
      "provisioning: verified signup creates one active user and personal tenant",
      first.created
        && first.userStatus === "active"
        && first.tenantStatus === "active"
        && first.memberships.length === 1
        && first.memberships[0]?.role === "owner",
      JSON.stringify(first),
    )

    const repeat = await provisionAsRuntime(appPool, {
      ...identity(`live-${suffix}`),
      isRefresh: true,
    })
    check(
      "provisioning: repeat/refresh login reuses the authoritative account",
      !repeat.created && repeat.userId === first.userId && repeat.tenantId === first.tenantId,
    )

    const raceIdentity = identity(`race-${suffix}`)
    const [raceA, raceB] = await Promise.all([
      provisionAsRuntime(appPool, raceIdentity),
      provisionAsRuntime(appPool, raceIdentity),
    ])
    check(
      "provisioning: concurrent duplicate signup converges on one account",
      raceA.userId === raceB.userId && Number(raceA.created) + Number(raceB.created) === 1,
    )

    const contestedEmail = `contested-${suffix}@example.test`
    const contested = await Promise.allSettled([
      provisionAsRuntime(
        appPool,
        identity(`contested-a-${suffix}`, true, contestedEmail),
      ),
      provisionAsRuntime(
        appPool,
        identity(`contested-b-${suffix}`, true, contestedEmail),
      ),
    ])
    const contestedOwners = await adminDb.query<{ count: number }>(
      `SELECT count(*)::int AS count
         FROM public.email_address
        WHERE email_normalized = $1
          AND verified_at IS NOT NULL`,
      [contestedEmail],
    )
    check(
      "provisioning: verified-email ownership race creates one owner and one typed refusal",
      contested.filter((entry) => entry.status === "fulfilled").length === 1
        && contested.filter(
          (entry) =>
            entry.status === "rejected"
            && entry.reason instanceof CodevalancheAccountIdentityLinkRequiredError,
        ).length === 1
        && contestedOwners.rows[0]?.count === 1,
    )

    const unverifiedSubject = `unverified-${suffix}`
    const unverified = await appPool.query<{ outcome: string }>(
      `SELECT outcome
         FROM public.creator_provision_account(
           $1, $2, $3, $4, $5, $6, $7, $8
         )`,
      [
        identity(unverifiedSubject, false).issuer,
        unverifiedSubject,
        "keycloak",
        `${unverifiedSubject}@example.test`,
        `${unverifiedSubject}@example.test`,
        false,
        "Unverified Live User",
        false,
      ],
    )
    const unverifiedWrites = await adminDb.query<{ count: number }>(
      "SELECT count(*)::int AS count FROM public.auth_identity WHERE subject = $1",
      [unverifiedSubject],
    )
    check(
      "provisioning: unverified email returns typed refusal and writes nothing",
      unverified.rows[0]?.outcome === "email_verification_required"
        && unverifiedWrites.rows[0]?.count === 0,
    )

    await assertRejects(
      "provisioning: NULL refresh intent is rejected by the database",
      () => appPool!.query(
        `SELECT *
           FROM public.creator_provision_account(
             $1, $2, $3, $4, $5, $6, $7, $8
           )`,
        [
          "https://id.example.test/realms/creator",
          `null-refresh-${suffix}`,
          "keycloak",
          `null-refresh-${suffix}@example.test`,
          `null-refresh-${suffix}@example.test`,
          true,
          "Null Refresh",
          null,
        ],
      ),
      "22004",
    )
    await assertRejects(
      "provisioning: caller-supplied noncanonical email is rejected",
      () => appPool!.query(
        `SELECT *
           FROM public.creator_provision_account(
             $1, $2, $3, $4, $5, $6, $7, $8
           )`,
        [
          "https://id.example.test/realms/creator",
          `bad-email-${suffix}`,
          "keycloak",
          `Person-${suffix}@Example.TEST`,
          `different-${suffix}@example.test`,
          true,
          "Bad Email",
          false,
        ],
      ),
      "22023",
    )

    const lockedSession = await callWithUserContext(
      appPool,
      first.userId,
      (client) => lockCodevalancheAccountSessionAuthorization(client, {
        userId: first.userId,
        tenantId: first.tenantId!,
        groups: ["owner"],
      }),
    )
    check(
      "session: authoritative account/tenant/membership lock admits exact role",
      lockedSession.ok && lockedSession.role === "owner",
      JSON.stringify(lockedSession),
    )

    const admissionClient = await appPool.connect()
    const transitionClient = await adminDb.connect()
    try {
      await admissionClient.query("BEGIN")
      await setCodevalancheAccountsRequestContext(admissionClient, { appUserId: first.userId })
      const held = await lockCodevalancheAccountSessionAuthorization(admissionClient, {
        userId: first.userId,
        tenantId: first.tenantId!,
        groups: ["owner"],
      })
      check("session: admission transaction obtains the authorization lock", held.ok)

      await transitionClient.query("SET lock_timeout = '350ms'")
      await assertRejects(
        "session: suspension cannot commit between authorization and session issue",
        () => transitionClient.query(
          "UPDATE public.app_user SET status = 'suspended' WHERE id = $1",
          [first.userId],
        ),
        "55P03",
      )
      await admissionClient.query("ROLLBACK")

      await transitionClient.query("SET lock_timeout = '0'")
      await transitionClient.query(
        "UPDATE public.app_user SET status = 'suspended' WHERE id = $1",
        [first.userId],
      )
      const refusedAfterSuspension = await callWithUserContext(
        appPool,
        first.userId,
        (client) => lockCodevalancheAccountSessionAuthorization(client, {
          userId: first.userId,
          tenantId: first.tenantId!,
          groups: ["owner"],
        }),
      )
      check(
        "session: a committed suspension blocks the next authorization",
        !refusedAfterSuspension.ok
          && refusedAfterSuspension.reason === "account_inactive",
        JSON.stringify(refusedAfterSuspension),
      )
      await transitionClient.query(
        "UPDATE public.app_user SET status = 'active' WHERE id = $1",
        [first.userId],
      )
    } finally {
      await admissionClient.query("ROLLBACK").catch(() => undefined)
      await transitionClient.query("SET lock_timeout = '0'").catch(() => undefined)
      admissionClient.release()
      transitionClient.release()
    }

    await assertRejects(
      "privileges: runtime cannot forge audit rows",
      () => appPool!.query(
        "INSERT INTO public.audit_event (event_type) VALUES ('account.login')",
      ),
      "42501",
    )
    await assertRejects(
      "privileges: runtime cannot create account rows directly",
      () => appPool!.query("INSERT INTO public.app_user (status) VALUES ('active')"),
      "42501",
    )
    await assertRejects(
      "privileges: runtime cannot delete an account directly",
      () => appPool!.query("DELETE FROM public.app_user WHERE id = $1", [first.userId]),
      "42501",
    )
    await assertRejects(
      "privileges: runtime cannot call the removed lease-less outbox API",
      () => appPool!.query("SELECT * FROM public.creator_outbox_claim($1)", [5]),
      "42883",
    )

    const claimA = await appPool.query<{
      id: string
      claim_token: string
    }>("SELECT * FROM public.creator_outbox_claim($1, $2)", [100, 60])
    const claimB = await appPool.query<{ id: string }>(
      "SELECT * FROM public.creator_outbox_claim($1, $2)",
      [100, 60],
    )
    const claimedIds = [...claimA.rows, ...claimB.rows].map((row) => String(row.id))
    check(
      "outbox: an active lease is never returned to a second worker",
      claimA.rows.length > 0 && new Set(claimedIds).size === claimedIds.length,
    )
    const heldEvent = claimA.rows[0]
    if (!heldEvent) {
      check("outbox: lease acknowledgement requires the exact token", false, "no event claimed")
    } else {
      const wrongAck = await appPool.query<{ ok: boolean }>(
        "SELECT public.creator_outbox_ack($1, $2) AS ok",
        [heldEvent.id, randomUUID()],
      )
      const rightAck = await appPool.query<{ ok: boolean }>(
        "SELECT public.creator_outbox_ack($1, $2) AS ok",
        [heldEvent.id, heldEvent.claim_token],
      )
      check(
        "outbox: lease acknowledgement requires the exact token",
        wrongAck.rows[0]?.ok !== true && rightAck.rows[0]?.ok === true,
      )
    }

    const maintenanceAcl = await maintenancePool.query<{
      app_user_select: boolean
      app_user_delete: boolean
      request_select: boolean
      request_update: boolean
    }>(
      `SELECT
         has_table_privilege(current_user, 'public.app_user', 'SELECT')
           AS app_user_select,
         has_table_privilege(current_user, 'public.app_user', 'DELETE')
           AS app_user_delete,
         has_table_privilege(
           current_user,
           'public.account_deletion_request',
           'SELECT'
         ) AS request_select,
         has_table_privilege(
           current_user,
           'public.account_deletion_request',
           'UPDATE'
         ) AS request_update`,
    )
    check(
      "privileges: maintenance login has EXECUTE only and no raw table access",
      maintenanceAcl.rows[0]?.app_user_select === false
        && maintenanceAcl.rows[0]?.app_user_delete === false
        && maintenanceAcl.rows[0]?.request_select === false
        && maintenanceAcl.rows[0]?.request_update === false,
      JSON.stringify(maintenanceAcl.rows[0]),
    )

    const firstDeletion = await callWithUserContext(
      appPool,
      first.userId,
      (client) => client.query<{
        request_status: string
        purge_after: Date
      }>("SELECT * FROM public.creator_request_account_deletion()"),
    )
    const firstDeadline = firstDeletion.rows[0]?.purge_after
    const deadlineMs = firstDeadline instanceof Date ? firstDeadline.getTime() : Number.NaN
    const remainingMs = deadlineMs - Date.now()
    check(
      "deletion: request sets server-owned 30-day retention",
      firstDeletion.rows[0]?.request_status === "pending"
        && remainingMs >= 29 * 24 * 60 * 60 * 1000
        && remainingMs <= 31 * 24 * 60 * 60 * 1000,
      JSON.stringify(firstDeletion.rows[0]),
    )

    const repeatedDeletion = await callWithUserContext(
      appPool,
      first.userId,
      (client) => client.query<{ purge_after: Date }>(
        "SELECT * FROM public.creator_request_account_deletion()",
      ),
    )
    check(
      "deletion: repeated pending request preserves the original deadline",
      repeatedDeletion.rows[0]?.purge_after?.getTime() === deadlineMs,
    )

    const cancelled = await callWithUserContext(
      appPool,
      first.userId,
      (client) => client.query<{ cancelled: boolean }>(
        "SELECT public.creator_cancel_account_deletion() AS cancelled",
      ),
    )
    const activeAfterCancel = await adminDb.query<{ status: string }>(
      "SELECT status FROM public.app_user WHERE id = $1",
      [first.userId],
    )
    check(
      "deletion: cancellation restores the active account through the definer API",
      cancelled.rows[0]?.cancelled === true
        && activeAfterCancel.rows[0]?.status === "active",
    )

    await callWithUserContext(
      appPool,
      first.userId,
      (client) => client.query("SELECT * FROM public.creator_request_account_deletion()"),
    )
    const earlyPurge = await maintenancePool.query<{ purged: boolean }>(
      "SELECT public.creator_purge_account($1) AS purged",
      [first.userId],
    )
    check("purge: account cannot be removed before retention is due", earlyPurge.rows[0]?.purged === false)

    await adminDb.query(
      `UPDATE public.account_deletion_request
          SET scheduled_purge_at = now() - interval '1 second'
        WHERE user_id = $1
          AND status = 'pending'`,
      [first.userId],
    )
    const purgeAuditBefore = await adminDb.query<{ count: number }>(
      "SELECT count(*)::int AS count FROM public.audit_event WHERE event_type = 'account.purged'",
    )
    const duePurge = await maintenancePool.query<{ purged: boolean }>(
      "SELECT public.creator_purge_account($1) AS purged",
      [first.userId],
    )
    const remainingAccount = await adminDb.query<{ count: number }>(
      "SELECT count(*)::int AS count FROM public.app_user WHERE id = $1",
      [first.userId],
    )
    const purgeAuditAfter = await adminDb.query<{ count: number }>(
      "SELECT count(*)::int AS count FROM public.audit_event WHERE event_type = 'account.purged'",
    )
    check(
      "purge: due request removes account while preserving append-only audit",
      duePurge.rows[0]?.purged === true
        && remainingAccount.rows[0]?.count === 0
        && purgeAuditAfter.rows[0]?.count === (purgeAuditBefore.rows[0]?.count ?? 0) + 1,
    )
    const repeatedPurge = await maintenancePool.query<{ purged: boolean }>(
      "SELECT public.creator_purge_account($1) AS purged",
      [first.userId],
    )
    check("purge: repeated execution is idempotent", repeatedPurge.rows[0]?.purged === false)
  } catch (error) {
    check("live verification completed without an unexpected error", false, errorDetail(error))
  } finally {
    await Promise.all(
      [maintenancePool, appPool, ownerPool, adminDb, admin]
        .filter((pool): pool is Pool => pool !== null)
        .map((pool) => pool.end().catch(() => undefined)),
    )
  }

  report()
}

function report(): never {
  const failed = results.filter((result) => !result.ok)
  console.log(`\n[accounts:verify:live] ${results.length - failed.length}/${results.length} checks passed`)
  if (failed.length > 0) {
    console.error("[accounts:verify:live] FAILED")
    process.exit(1)
  }
  console.log("[accounts:verify:live] PASSED")
  process.exit(0)
}

main().catch((error) => {
  console.error(`[accounts:verify:live] failed: ${errorDetail(error)}`)
  process.exit(1)
})
