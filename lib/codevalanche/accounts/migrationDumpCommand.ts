import type { AccountsSqlClient } from "./migrationRunner.ts"

/**
 * The exact commands Codevalanche uses to capture and to reload an accounts dump,
 * plus the content-level comparison that decides whether a reload actually
 * restored the database.
 *
 * These live here rather than inline in scripts/codevalanche-accounts-db-migrate.mts
 * for one reason: nothing in the repo has ever executed `pg_dump`, so a wrong
 * flag would surface for the first time in production. Argv that is built by an
 * exported pure function can be PINNED by a test, which makes a flag change
 * visible in review even while the command itself remains unexercised.
 *
 * Status of this module, stated plainly: the argv/env SHAPES are pinned and
 * verified. The commands themselves are NOT verified against a live PostgreSQL
 * cluster — see tests/codevalanche-accounts-migration-dump-command.test.mts for the
 * gated harness that runs them for real when CODEVALANCHE_ACCOUNTS_PG_TEST_URL is set.
 */

/**
 * pg_dump flags, without the destination. Frozen and pinned: a change to this
 * array is a change to every backup Codevalanche has ever been able to restore, so
 * it must be a deliberate, reviewed edit rather than a drive-by.
 */
export const CODEVALANCHE_PG_DUMP_FLAGS: readonly string[] = Object.freeze([
  "--format=plain",
  "--no-owner",
  "--no-privileges",
])

/**
 * psql flags for reloading a plain dump. `ON_ERROR_STOP=1` is what makes the
 * reload fail-closed: without it psql reports success after skipping every
 * statement that errored, which is precisely the "restored" database that
 * silently holds nothing.
 */
export const CODEVALANCHE_PSQL_RESTORE_FLAGS: readonly string[] = Object.freeze([
  "--set",
  "ON_ERROR_STOP=1",
  "--no-psqlrc",
  "--quiet",
])

export function buildCodevalanchePgDumpArgv(dumpPath: string): string[] {
  if (typeof dumpPath !== "string" || dumpPath.length === 0) {
    throw new Error("pg_dump destination path is required")
  }
  return [...CODEVALANCHE_PG_DUMP_FLAGS, "--file", dumpPath]
}

export function buildCodevalanchePsqlRestoreArgv(dumpPath: string): string[] {
  if (typeof dumpPath !== "string" || dumpPath.length === 0) {
    throw new Error("psql source path is required")
  }
  return [...CODEVALANCHE_PSQL_RESTORE_FLAGS, "--file", dumpPath]
}

/**
 * Environment variables that are forwarded to a PostgreSQL child process when
 * they are set. libpq reads its credential and TLS material through these; on
 * Windows the pgpass file lives under %APPDATA%, so omitting APPDATA makes the
 * password mechanism the operator instructions recommend unusable.
 */
export const CODEVALANCHE_PG_PASSTHROUGH_ENV: readonly string[] = Object.freeze([
  "PATH",
  "SYSTEMROOT",
  "WINDIR",
  "APPDATA",
  "TEMP",
  "TMP",
  "PGPASSFILE",
  "PGSSLROOTCERT",
  "PGSSLCERT",
  "PGSSLKEY",
])

/**
 * libpq settings derived from a connection URL.
 *
 * Two properties matter and are pinned by tests:
 *   1. the connection string NEVER reaches argv, where any local process can
 *      read it out of the process table;
 *   2. the child receives an explicit allowlist, never a spread of this
 *      process's environment, so unrelated secrets do not leak into pg_dump.
 */
export function buildCodevalanchePostgresEnvironment(input: {
  databaseUrl: string
  processEnv?: NodeJS.ProcessEnv
  connectTimeoutSeconds?: number
}): NodeJS.ProcessEnv {
  const source = input.processEnv ?? process.env
  const url = new URL(input.databaseUrl)
  // Deliberately PG-only: the env-purity pin asserts every non-PG key comes
  // from the allowlist, so the repo's augmented ProcessEnv (which demands
  // NODE_ENV) is satisfied by assertion, not by adding a key pg_dump never
  // reads and the pin would refuse.
  const environment = {} as NodeJS.ProcessEnv
  for (const key of CODEVALANCHE_PG_PASSTHROUGH_ENV) {
    const value = source[key]
    if (typeof value === "string" && value.length > 0) environment[key] = value
  }
  environment.PGHOST = url.hostname
  environment.PGPORT = url.port || "5432"
  environment.PGDATABASE = decodeURIComponent(url.pathname.replace(/^\//, ""))
  environment.PGCONNECT_TIMEOUT = String(input.connectTimeoutSeconds ?? 10)
  if (url.username) environment.PGUSER = decodeURIComponent(url.username)
  if (url.password) environment.PGPASSWORD = decodeURIComponent(url.password)
  const sslmode = url.searchParams.get("sslmode")
  if (sslmode) environment.PGSSLMODE = sslmode
  return environment
}

// ---------------------------------------------------------------------------
// Content-level comparison
// ---------------------------------------------------------------------------

/**
 * Lists the user tables whose content participates in a restore comparison.
 * System schemas are excluded by prefix: PostgreSQL reserves `pg_`, so this
 * also removes pg_toast and every per-backend pg_temp_N schema.
 */
const CODEVALANCHE_ACCOUNTS_CONTENT_TABLES_SQL = `
SELECT n.nspname AS schema_name, c.relname AS table_name
FROM pg_catalog.pg_class c
JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
WHERE c.relkind IN ('r', 'p')
  AND n.nspname <> 'information_schema'
  AND left(n.nspname, 3) <> 'pg_'
ORDER BY n.nspname, c.relname
`.trim()

interface CodevalancheAccountsTableDigest {
  schema: string
  table: string
  rows: number
  digest: string
}

export interface CodevalancheAccountsContentDigest {
  tables: CodevalancheAccountsTableDigest[]
}

/** Doubles embedded quotes, the only escape a quoted SQL identifier needs. */
export function quotePostgresIdentifier(name: string): string {
  if (typeof name !== "string" || name.length === 0) {
    throw new Error("identifier must be a non-empty string")
  }
  return `"${name.replace(/"/g, '""')}"`
}

/**
 * Row-order-independent content digest for one table. The whole row is cast to
 * text and the aggregate is taken over a sorted list, so two databases holding
 * the same rows in different physical order digest identically — which is the
 * normal outcome of a dump/reload cycle.
 */
export function buildCodevalancheAccountsTableDigestSql(schema: string, table: string): string {
  const qualified = `${quotePostgresIdentifier(schema)}.${quotePostgresIdentifier(table)}`
  return `SELECT count(*)::bigint AS row_count,`
    + ` coalesce(md5(string_agg(row_text, E'\\n' ORDER BY row_text)), '') AS digest`
    + ` FROM (SELECT t::text AS row_text FROM ONLY ${qualified} t) s`
}

/** bigint arrives from node-postgres as a string; accept every honest shape. */
export function coerceCodevalancheAccountsCount(value: unknown): number | null {
  if (typeof value === "number") return Number.isInteger(value) && value >= 0 ? value : null
  if (typeof value === "bigint") return value >= BigInt(0) ? Number(value) : null
  if (typeof value === "string" && /^\d+$/.test(value)) return Number.parseInt(value, 10)
  return null
}

export async function computeCodevalancheAccountsContentDigest(
  client: AccountsSqlClient,
): Promise<CodevalancheAccountsContentDigest> {
  const listed = await client.query(CODEVALANCHE_ACCOUNTS_CONTENT_TABLES_SQL)
  const tables: CodevalancheAccountsTableDigest[] = []
  for (const row of listed.rows) {
    const schema = String(row.schema_name)
    const table = String(row.table_name)
    const digested = await client.query(buildCodevalancheAccountsTableDigestSql(schema, table))
    const first = digested.rows[0]
    const rows = coerceCodevalancheAccountsCount(first?.row_count)
    if (rows === null) {
      throw new Error(`content digest for ${schema}.${table} returned no usable row count`)
    }
    tables.push({ schema, table, rows, digest: String(first?.digest ?? "") })
  }
  tables.sort((left, right) =>
    left.schema === right.schema
      ? left.table.localeCompare(right.table)
      : left.schema.localeCompare(right.schema))
  return { tables }
}

export interface CodevalancheAccountsContentDifference {
  schema: string
  table: string
  reason: "missing_in_restored" | "unexpected_in_restored" | "row_count" | "digest"
  source?: CodevalancheAccountsTableDigest
  restored?: CodevalancheAccountsTableDigest
}

/**
 * Compares two content digests. Equality here means the restored database holds
 * the same tables with the same rows — not that a command exited 0.
 */
export function compareCodevalancheAccountsContentDigests(
  source: CodevalancheAccountsContentDigest,
  restored: CodevalancheAccountsContentDigest,
): { equal: boolean; differences: CodevalancheAccountsContentDifference[] } {
  const key = (entry: CodevalancheAccountsTableDigest) => `${entry.schema}.${entry.table}`
  const restoredByKey = new Map(restored.tables.map((entry) => [key(entry), entry]))
  const differences: CodevalancheAccountsContentDifference[] = []
  for (const entry of source.tables) {
    const match = restoredByKey.get(key(entry))
    if (!match) {
      differences.push({ schema: entry.schema, table: entry.table, reason: "missing_in_restored", source: entry })
      continue
    }
    restoredByKey.delete(key(entry))
    if (match.rows !== entry.rows) {
      differences.push({
        schema: entry.schema,
        table: entry.table,
        reason: "row_count",
        source: entry,
        restored: match,
      })
      continue
    }
    if (match.digest !== entry.digest) {
      differences.push({
        schema: entry.schema,
        table: entry.table,
        reason: "digest",
        source: entry,
        restored: match,
      })
    }
  }
  for (const leftover of restoredByKey.values()) {
    differences.push({
      schema: leftover.schema,
      table: leftover.table,
      reason: "unexpected_in_restored",
      restored: leftover,
    })
  }
  differences.sort((left, right) =>
    `${left.schema}.${left.table}`.localeCompare(`${right.schema}.${right.table}`))
  return { equal: differences.length === 0, differences }
}
