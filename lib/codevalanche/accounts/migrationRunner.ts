import * as crypto from "node:crypto"
import * as fs from "node:fs"
import * as path from "node:path"

export interface AccountsSqlClient {
  query(text: string, params?: unknown[]): Promise<{ rows: Array<Record<string, unknown>>; rowCount: number | null }>
}

export interface CodevalancheAccountsMigration {
  name: string
  sql: string
}

function sha256MigrationText(sql: string): string {
  return crypto.createHash("sha256").update(sql, "utf8").digest("hex")
}

function normalizeCodevalancheAccountsMigrationSql(sql: string): string {
  return sql.replace(/\r\n?/g, "\n")
}

export function computeCodevalancheAccountsMigrationChecksum(sql: string): string {
  return sha256MigrationText(normalizeCodevalancheAccountsMigrationSql(sql))
}

/**
 * Older runner versions hashed checkout-native line endings. Accept the two
 * explicitly known legacy representations while all new records use LF.
 */
function acceptedCodevalancheAccountsMigrationChecksums(sql: string): Set<string> {
  const canonical = normalizeCodevalancheAccountsMigrationSql(sql)
  return new Set([
    sha256MigrationText(canonical),
    sha256MigrationText(sql),
    sha256MigrationText(canonical.replace(/\n/g, "\r\n")),
  ])
}

export function loadCodevalancheAccountsMigrationsFromDir(dir: string): CodevalancheAccountsMigration[] {
  return fs.readdirSync(dir)
    .filter((file) => file.endsWith(".sql"))
    .sort()
    .map((file) => ({ name: file, sql: fs.readFileSync(path.join(dir, file), "utf8") }))
}

/**
 * Applies migrations in lexicographic order, each inside its own transaction.
 * Already-applied migrations are skipped only when their recorded checksum still
 * matches the file content; any drift fails closed before executing anything.
 */
export async function runCodevalancheAccountsMigrations(input: {
  client: AccountsSqlClient
  migrations: CodevalancheAccountsMigration[]
  /**
   * Invoked after each migration's COMMIT is observed, before the next one
   * begins. The runner is transactional per migration, so without a durable
   * record here an interruption in migration k leaves 1..k-1 committed with
   * nothing on disk saying so. A throw from this hook aborts the sequence:
   * losing the progress record is treated as a failure, not as a detail.
   */
  onMigrationApplied?: (name: string) => Promise<void> | void
}): Promise<{ applied: string[]; skipped: string[] }> {
  const { client } = input

  // Serialize concurrent migrators: a session-level advisory lock makes a second
  // migrator wait instead of racing the first one halfway through the sequence.
  // lock_timeout bounds a stuck owner/admin session instead of hanging startup
  // forever. PUBLIC cannot connect to the database in the supported bootstrap.
  let lockAcquired = false
  await client.query(
    "SELECT pg_catalog.set_config('lock_timeout', $1, false)",
    [CODEVALANCHE_ACCOUNTS_MIGRATION_LOCK_TIMEOUT],
  )
  try {
    await client.query(
      "SELECT pg_catalog.pg_advisory_lock($1)",
      [CODEVALANCHE_ACCOUNTS_MIGRATION_LOCK_KEY],
    )
    lockAcquired = true
    return await applyCodevalancheAccountsMigrations(client, input.migrations, input.onMigrationApplied)
  } finally {
    if (lockAcquired) {
      try {
        await client.query(
          "SELECT pg_catalog.pg_advisory_unlock($1)",
          [CODEVALANCHE_ACCOUNTS_MIGRATION_LOCK_KEY],
        )
      } catch {
        // Losing the unlock is harmless: the lock dies with the session.
      }
    }
    await client.query("SELECT pg_catalog.set_config('lock_timeout', '0', false)").catch(() => undefined)
  }
}

/** Stable key so every Codevalanche migrator contends on the same advisory lock. */
const CODEVALANCHE_ACCOUNTS_MIGRATION_LOCK_KEY = 8_417_233_051
const CODEVALANCHE_ACCOUNTS_MIGRATION_LOCK_TIMEOUT = "15s"

async function applyCodevalancheAccountsMigrations(
  client: AccountsSqlClient,
  rawMigrations: CodevalancheAccountsMigration[],
  onMigrationApplied?: (name: string) => Promise<void> | void,
): Promise<{ applied: string[]; skipped: string[] }> {
  const migrations = [...rawMigrations].sort((left, right) => left.name.localeCompare(right.name))
  await client.query(
    "CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())",
  )
  const recorded = await client.query("SELECT name, checksum FROM schema_migrations")
  const recordedChecksums = new Map<string, string>()
  for (const row of recorded.rows) {
    recordedChecksums.set(String(row.name), String(row.checksum))
  }

  // Validate every checksum before executing anything, so drift in migration N
  // cannot be discovered after migration N-1 already ran.
  for (const migration of migrations) {
    const existing = recordedChecksums.get(migration.name)
    if (
      existing !== undefined
      && !acceptedCodevalancheAccountsMigrationChecksums(migration.sql).has(existing)
    ) {
      throw new Error(
        `codevalanche accounts migration checksum drift: ${migration.name} no longer matches its applied version`,
      )
    }
  }

  const applied: string[] = []
  const skipped: string[] = []
  for (const migration of migrations) {
    if (recordedChecksums.has(migration.name)) {
      skipped.push(migration.name)
      continue
    }
    await client.query("BEGIN")
    try {
      await client.query(migration.sql)
      await client.query(
        "INSERT INTO schema_migrations (name, checksum) VALUES ($1, $2)",
        [migration.name, computeCodevalancheAccountsMigrationChecksum(migration.sql)],
      )
      await client.query("COMMIT")
    } catch (error) {
      await client.query("ROLLBACK")
      throw error
    }
    applied.push(migration.name)
    if (onMigrationApplied) await onMigrationApplied(migration.name)
  }
  return { applied, skipped }
}
