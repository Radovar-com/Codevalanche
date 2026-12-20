import { spawn } from "node:child_process"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { loadCodevalancheAccountsMigrationsFromDir } from "../lib/codevalanche/accounts/migrationRunner.ts"
import { resolveCodevalancheMigrationDatabaseUrl } from "../lib/codevalanche/accounts/accountsDb.ts"
import {
  CodevalancheAccountsMigrationBackupRefusal,
  migrateCodevalancheAccountsWithBackup,
} from "../lib/codevalanche/accounts/migrationBackup.ts"
import {
  buildCodevalanchePgDumpArgv,
  buildCodevalanchePostgresEnvironment,
} from "../lib/codevalanche/accounts/migrationDumpCommand.ts"

const repoRoot = fileURLToPath(new URL("..", import.meta.url))
const DEFAULT_BACKUP_KEEP = 5

function resolveBackupRoot(): string {
  const configured = process.env.CODEVALANCHE_ACCOUNTS_BACKUP_DIR
  if (typeof configured === "string" && configured.trim().length > 0) {
    return path.resolve(configured.trim())
  }
  return path.join(repoRoot, ".creator", "accounts-backups")
}

function resolveBackupKeep(): number {
  const raw = process.env.CODEVALANCHE_ACCOUNTS_BACKUP_KEEP
  if (typeof raw !== "string" || raw.trim().length === 0) return DEFAULT_BACKUP_KEEP
  const parsed = Number.parseInt(raw.trim(), 10)
  // Fail closed rather than silently falling back to a retention the operator
  // did not choose.
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new Error("CODEVALANCHE_ACCOUNTS_BACKUP_KEEP must be an integer >= 1")
  }
  return parsed
}

async function runPgDump(databaseUrl: string, dumpPath: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn(
      process.env.CODEVALANCHE_PG_DUMP_PATH || "pg_dump",
      buildCodevalanchePgDumpArgv(dumpPath),
      {
        env: buildCodevalanchePostgresEnvironment({ databaseUrl }),
        stdio: ["ignore", "ignore", "pipe"],
      },
    )
    let stderr = ""
    child.stderr.setEncoding("utf8")
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk
    })
    child.on("error", (error) => {
      reject(new Error(
        `pg_dump could not be started (${error.message}). Install PostgreSQL client tools or set `
        + "CODEVALANCHE_PG_DUMP_PATH.",
      ))
    })
    child.on("exit", (code) => {
      if (code === 0) resolve()
      else reject(new Error(`pg_dump exited ${String(code)}: ${stderr.trim().slice(0, 500)}`))
    })
  })
}

async function readRecordedMigrations(
  client: { query: (text: string, params?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }> },
): Promise<string[] | null> {
  // `null` means "no schema_migrations relation": a genuinely fresh database.
  const present = await client.query(
    "SELECT to_regclass('public.schema_migrations') IS NOT NULL AS present",
  )
  if (present.rows[0]?.present !== true) return null
  const rows = await client.query("SELECT name FROM schema_migrations ORDER BY name")
  return rows.rows.map((row) => String(row.name))
}

async function main() {
  const databaseUrl = resolveCodevalancheMigrationDatabaseUrl()
  if (!databaseUrl) {
    console.error(
      "[accounts:db:migrate] CODEVALANCHE_DATABASE_MIGRATION_URL is not set.\n"
      + "Migrations use a SEPARATE owner-level credential; the runtime URL has no DDL rights.\n"
      + "Fresh-only operator sequence:\n"
      + "  1. psql -d postgres -f db/admin/001_roles.sql\n"
      + "     (answer its three interactive password prompts; never pass secrets with -v)\n"
      + "  2. set CODEVALANCHE_DATABASE_MIGRATION_URL=postgresql://creator_owner@127.0.0.1:5432/creator_accounts\n"
      + "     (supply its password through a protected pgpass/secret manager)\n"
      + "  3. npm run accounts:db:migrate\n"
      + "  4. psql -v ON_ERROR_STOP=1 -d creator_accounts -f db/admin/003_roles_finalize.sql\n"
      + "There is no supported in-place 002 upgrade; use a fresh cluster and reviewed data-only import.",
    )
    process.exit(2)
  }
  // The runtime credential must never be able to reshape the schema.
  if (/(^|[:/@])creator_app([:@]|$)/.test(databaseUrl)) {
    console.error(
      "[accounts:db:migrate] refusing to migrate with the runtime role creator_app. "
      + "Use the owner credential in CODEVALANCHE_DATABASE_MIGRATION_URL.",
    )
    process.exit(2)
  }

  const backupRoot = resolveBackupRoot()
  const backupKeep = resolveBackupKeep()
  const { Pool } = await import("pg")
  const pool = new Pool({ connectionString: databaseUrl, max: 1 })
  try {
    const migrations = loadCodevalancheAccountsMigrationsFromDir(path.join(repoRoot, "db", "migrations"))
    const client = await pool.connect()
    try {
      const recorded = await readRecordedMigrations(client)
      const sizeRow = await client.query(
        "SELECT pg_catalog.pg_database_size(current_database()) AS bytes",
      )

      // The order (backup -> verify -> intent -> apply -> clear -> prune) is
      // owned and pinned in lib/codevalanche/accounts/migrationBackup.ts, not here.
      const result = await migrateCodevalancheAccountsWithBackup({
        backupRoot,
        client,
        migrations,
        recordedMigrations: recorded,
        databaseLabel: new URL(databaseUrl).pathname.replace(/^\//, "") || "creator_accounts",
        estimatedDumpBytes: Number(sizeRow.rows[0]?.bytes ?? 0),
        capture: (dumpPath) => runPgDump(databaseUrl, dumpPath),
        keep: backupKeep,
      })
      if (result.resumedFrom) {
        console.error(
          "[accounts:db:migrate] resumed an interrupted migration; "
          + `${result.resumedFrom.length} migrations remained and the recorded backup verified.`,
        )
      }
      console.log(JSON.stringify({
        migrationsOk: true,
        runtimeEnabled: false,
        applied: result.applied,
        skipped: result.skipped,
        backupId: result.backupId,
        backupRoot: result.backupId ? backupRoot : null,
        backupSkippedReason: result.backupSkippedReason,
        // The evidence behind a skipped backup, so an operator can see WHY the
        // database was considered empty rather than taking the word for it.
        emptinessProbe: result.emptinessProbe,
        sweptPendingCaptures: result.sweptPendingCaptures,
        retainedBackups: result.retainedBackups,
        requiredNextStep:
          "Run db/admin/003_roles_finalize.sql as a direct PostgreSQL superuser before starting Codevalanche.",
      }, null, 2))
    } finally {
      client.release()
    }
  } finally {
    await pool.end()
  }
}

main().catch((error) => {
  // Never print the connection string: surface only the failure class.
  if (error instanceof CodevalancheAccountsMigrationBackupRefusal) {
    console.error(
      `[accounts:db:migrate] refused before migrating: ${error.code}. ${error.message}\n`
      + "Nothing was applied. Resolve the refusal and re-run; the database is unchanged.",
    )
    process.exit(2)
  }
  console.error(`[accounts:db:migrate] failed: ${error instanceof Error ? error.message : "unknown error"}`)
  process.exit(1)
})
