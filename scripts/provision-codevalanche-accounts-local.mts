/**
 * One-time provisioning for two already-initialized local PostgreSQL 16
 * clusters:
 *   - port 5432: Codevalanche Accounts (fresh-only canonical bootstrap)
 *   - port 5433: Keycloak identity storage (separate trust boundary)
 *
 * Secrets are read from one ACL-protected JSON file. Plaintext passwords never
 * appear in argv or generated SQL: role SQL receives locally-computed SCRAM
 * verifiers.
 */
import {
  createHash,
  createHmac,
  pbkdf2Sync,
  randomBytes,
} from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { Pool } from "pg"
import {
  verifyCodevalancheAccountsRuntimeRole,
} from "../lib/codevalanche/accounts/accountsDb.ts"
import {
  loadCodevalancheAccountsMigrationsFromDir,
  runCodevalancheAccountsMigrations,
} from "../lib/codevalanche/accounts/migrationRunner.ts"

const repoRoot = fileURLToPath(new URL("..", import.meta.url))
const secretsPath = process.env.CODEVALANCHE_LOCAL_SECRETS_FILE?.trim() ?? ""
const accountsPort = Number(process.env.CODEVALANCHE_LOCAL_ACCOUNTS_PG_PORT ?? "5432")
const keycloakPort = Number(process.env.CODEVALANCHE_LOCAL_KEYCLOAK_PG_PORT ?? "5433")

type LocalSecrets = {
  accountsPostgresPassword: string
  codevalancheOwnerPassword: string
  codevalancheAppPassword: string
  codevalancheMaintenancePassword: string
  keycloakPostgresPassword: string
  keycloakDbPassword: string
  keycloakBootstrapAdminUsername: string
  keycloakBootstrapAdminPassword: string
}

function requirePort(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 1024 || value > 65535) {
    throw new Error(`${name} must be an unprivileged TCP port`)
  }
  return value
}

function loadSecrets(): LocalSecrets {
  if (!secretsPath || !path.isAbsolute(secretsPath)) {
    throw new Error("CODEVALANCHE_LOCAL_SECRETS_FILE must be an absolute protected JSON path")
  }
  const parsed = JSON.parse(
    fs.readFileSync(secretsPath, "utf8").replace(/^\uFEFF/, ""),
  ) as Record<string, unknown>
  const required: Array<keyof LocalSecrets> = [
    "accountsPostgresPassword",
    "codevalancheOwnerPassword",
    "codevalancheAppPassword",
    "codevalancheMaintenancePassword",
    "keycloakPostgresPassword",
    "keycloakDbPassword",
    "keycloakBootstrapAdminUsername",
    "keycloakBootstrapAdminPassword",
  ]
  const result = {} as LocalSecrets
  for (const key of required) {
    const value = parsed[key]
    if (typeof value !== "string" || value.length < 12) {
      throw new Error(`protected local secret ${key} is missing or too short`)
    }
    result[key] = value
  }
  for (const key of required.filter((candidate) => candidate !== "keycloakBootstrapAdminUsername")) {
    if (result[key].length < 32) {
      throw new Error(`protected local secret ${key} must contain at least 32 characters`)
    }
  }
  return result
}

function postgresUrl(input: {
  port: number
  database: string
  username: string
  password: string
}): string {
  const url = new URL(`postgresql://127.0.0.1:${input.port}/${input.database}`)
  url.username = input.username
  url.password = input.password
  return url.toString()
}

function scramSha256Verifier(password: string): string {
  const iterations = 4096
  const salt = randomBytes(16)
  const saltedPassword = pbkdf2Sync(
    Buffer.from(password, "utf8"),
    salt,
    iterations,
    32,
    "sha256",
  )
  const clientKey = createHmac("sha256", saltedPassword)
    .update("Client Key", "utf8")
    .digest()
  const storedKey = createHash("sha256").update(clientKey).digest()
  const serverKey = createHmac("sha256", saltedPassword)
    .update("Server Key", "utf8")
    .digest()
  return `SCRAM-SHA-256$${iterations}:${salt.toString("base64")}`
    + `$${storedKey.toString("base64")}:${serverKey.toString("base64")}`
}

function sqlLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`
}

async function installScramVerifier(
  pool: Pool,
  role: "creator_owner" | "creator_app" | "creator_maintenance_app" | "creator_keycloak",
  password: string,
) {
  const verifier = scramSha256Verifier(password)
  await pool.query(`ALTER ROLE ${role} PASSWORD ${sqlLiteral(verifier)}`)
}

function readAdminSql(name: string): string {
  return fs.readFileSync(path.join(repoRoot, "db", "admin", name), "utf8")
}

async function provisionAccounts(secrets: LocalSecrets, port: number) {
  const admin = new Pool({
    connectionString: postgresUrl({
      port,
      database: "postgres",
      username: "postgres",
      password: secrets.accountsPostgresPassword,
    }),
    max: 1,
  })
  admin.on("error", () => undefined)

  let adminDb: Pool | null = null
  let owner: Pool | null = null
  let runtime: Pool | null = null
  try {
    const versionPreflight = await admin.query<{ major: number }>(
      "SELECT current_setting('server_version_num')::int / 10000 AS major",
    )
    if (versionPreflight.rows[0]?.major !== 16) {
      throw new Error(
        "Codevalanche Accounts provisioning requires a fresh PostgreSQL 16 cluster",
      )
    }
    await admin.query(readAdminSql("001_roles_cluster.sql"))
    await admin.query(readAdminSql("001_database_create.sql"))
    await admin.query(readAdminSql("001_database_acl.sql"))
    await installScramVerifier(admin, "creator_owner", secrets.codevalancheOwnerPassword)
    await installScramVerifier(admin, "creator_app", secrets.codevalancheAppPassword)
    await installScramVerifier(
      admin,
      "creator_maintenance_app",
      secrets.codevalancheMaintenancePassword,
    )

    adminDb = new Pool({
      connectionString: postgresUrl({
        port,
        database: "creator_accounts",
        username: "postgres",
        password: secrets.accountsPostgresPassword,
      }),
      max: 2,
    })
    adminDb.on("error", () => undefined)
    await adminDb.query(readAdminSql("001_roles_database.sql"))

    owner = new Pool({
      connectionString: postgresUrl({
        port,
        database: "creator_accounts",
        username: "creator_owner",
        password: secrets.codevalancheOwnerPassword,
      }),
      max: 1,
    })
    owner.on("error", () => undefined)
    const ownerClient = await owner.connect()
    try {
      const migrations = loadCodevalancheAccountsMigrationsFromDir(
        path.join(repoRoot, "db", "migrations"),
      )
      const result = await runCodevalancheAccountsMigrations({
        client: ownerClient,
        migrations,
      })
      if (result.applied.length !== migrations.length || result.skipped.length !== 0) {
        throw new Error("Codevalanche Accounts local provisioning did not apply one exact fresh chain")
      }
    } finally {
      ownerClient.release()
    }

    await adminDb.query(readAdminSql("003_roles_finalize.sql"))

    runtime = new Pool({
      connectionString: postgresUrl({
        port,
        database: "creator_accounts",
        username: "creator_app",
        password: secrets.codevalancheAppPassword,
      }),
      max: 1,
    })
    runtime.on("error", () => undefined)
    const runtimeClient = await runtime.connect()
    try {
      await verifyCodevalancheAccountsRuntimeRole(runtimeClient)
    } finally {
      runtimeClient.release()
    }
  } finally {
    await Promise.all(
      [runtime, owner, adminDb, admin]
        .filter((pool): pool is Pool => pool !== null)
        .map((pool) => pool.end().catch(() => undefined)),
    )
  }
}

async function provisionKeycloak(secrets: LocalSecrets, port: number) {
  const admin = new Pool({
    connectionString: postgresUrl({
      port,
      database: "postgres",
      username: "postgres",
      password: secrets.keycloakPostgresPassword,
    }),
    max: 1,
  })
  admin.on("error", () => undefined)

  let keycloak: Pool | null = null
  try {
    const preflight = await admin.query<{
      direct_superuser: boolean
      role_exists: boolean
      database_exists: boolean
      unexpected_database: boolean
      peer_session: boolean
      major: number
    }>(
      `SELECT
         current_user = session_user
           AND (SELECT rolsuper
                FROM pg_catalog.pg_roles
                WHERE rolname = session_user) AS direct_superuser,
         EXISTS (
           SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'creator_keycloak'
         ) AS role_exists,
         EXISTS (
           SELECT 1 FROM pg_catalog.pg_database WHERE datname = 'keycloak'
         ) AS database_exists,
         EXISTS (
           SELECT 1
             FROM pg_catalog.pg_database
            WHERE datallowconn
              AND datname NOT IN ('postgres', 'template1')
         ) AS unexpected_database,
         EXISTS (
           SELECT 1
             FROM pg_catalog.pg_stat_activity
            WHERE backend_type = 'client backend'
              AND pid <> pg_catalog.pg_backend_pid()
         ) AS peer_session,
         current_setting('server_version_num')::int / 10000 AS major`,
    )
    const row = preflight.rows[0]
    if (
      !row
      || !row.direct_superuser
      || row.role_exists
      || row.database_exists
      || row.unexpected_database
      || row.peer_session
      || row.major !== 16
    ) {
      throw new Error("Keycloak provisioning requires its own fresh PostgreSQL 16 cluster")
    }

    await admin.query("REVOKE CONNECT, CREATE, TEMPORARY ON DATABASE postgres FROM PUBLIC")
    await admin.query("REVOKE CONNECT, CREATE, TEMPORARY ON DATABASE template1 FROM PUBLIC")
    await admin.query("REVOKE CONNECT, CREATE, TEMPORARY ON DATABASE template0 FROM PUBLIC")
    await admin.query(
      `CREATE ROLE creator_keycloak
         LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE
         NOINHERIT NOBYPASSRLS NOREPLICATION`,
    )
    await installScramVerifier(admin, "creator_keycloak", secrets.keycloakDbPassword)
    await admin.query(
      `CREATE DATABASE keycloak
         WITH OWNER = creator_keycloak
              TEMPLATE = template0
              ENCODING = 'UTF8'`,
    )
    await admin.query("REVOKE CONNECT, CREATE, TEMPORARY ON DATABASE keycloak FROM PUBLIC")
    await admin.query("GRANT CONNECT ON DATABASE keycloak TO creator_keycloak")
    await admin.query(
      "ALTER ROLE creator_keycloak IN DATABASE keycloak SET search_path = public, pg_catalog",
    )

    keycloak = new Pool({
      connectionString: postgresUrl({
        port,
        database: "keycloak",
        username: "creator_keycloak",
        password: secrets.keycloakDbPassword,
      }),
      max: 1,
    })
    keycloak.on("error", () => undefined)
    const verification = await keycloak.query<{
      current_database: string
      current_user: string
      superuser: boolean
      can_create_schema: boolean
    }>(
      `SELECT current_database() AS current_database,
              current_user AS current_user,
              (SELECT rolsuper
                 FROM pg_catalog.pg_roles
                WHERE rolname = current_user) AS superuser,
              pg_catalog.has_schema_privilege(
                current_user,
                'public',
                'CREATE'
              ) AS can_create_schema`,
    )
    const rowAfter = verification.rows[0]
    if (
      rowAfter?.current_database !== "keycloak"
      || rowAfter.current_user !== "creator_keycloak"
      || rowAfter.superuser
      || !rowAfter.can_create_schema
    ) {
      throw new Error("Keycloak database role verification failed")
    }
  } finally {
    await Promise.all(
      [keycloak, admin]
        .filter((pool): pool is Pool => pool !== null)
        .map((pool) => pool.end().catch(() => undefined)),
    )
  }
}

async function main() {
  const secrets = loadSecrets()
  const safeAccountsPort = requirePort(accountsPort, "CODEVALANCHE_LOCAL_ACCOUNTS_PG_PORT")
  const safeKeycloakPort = requirePort(keycloakPort, "CODEVALANCHE_LOCAL_KEYCLOAK_PG_PORT")
  if (safeAccountsPort === safeKeycloakPort) {
    throw new Error("Codevalanche Accounts and Keycloak PostgreSQL ports must differ")
  }

  await provisionAccounts(secrets, safeAccountsPort)
  await provisionKeycloak(secrets, safeKeycloakPort)
  console.log(JSON.stringify({
    ok: true,
    accountsDatabase: `127.0.0.1:${safeAccountsPort}/creator_accounts`,
    keycloakDatabase: `127.0.0.1:${safeKeycloakPort}/keycloak`,
    secretsPrinted: false,
  }))
}

main().catch((error) => {
  console.error(
    `[accounts:local:provision] failed: ${
      error instanceof Error ? error.message : "unknown error"
    }`,
  )
  process.exit(1)
})
