/**
 * Applies db/insights-migrations to the SEPARATE insights database.
 *
 *   CODEVALANCHE_INSIGHTS_MIGRATION_URL=postgresql://<insights schema owner>@host/codevalanche_insights
 *   node --experimental-strip-types scripts/codevalanche-insights-db-migrate.mts
 *
 * The URL must name the role that owns the insights schema (the role that ran
 * db/insights.sql). The web runtime login (codevalanche_insights_app), the
 * erasure maintenance login and superusers are refused. Supply the password
 * through a protected pgpass/secret manager; it is never printed.
 *
 * Migrations in this chain only add indexes and functions; none changes or
 * removes rows, so no dump is taken first. A future migration that rewrites
 * data must add a verified backup step before it is introduced.
 */
import path from "node:path"
import { fileURLToPath } from "node:url"

import { loadCodevalancheAccountsMigrationsFromDir } from "../lib/codevalanche/accounts/migrationRunner.ts"
import {
  CODEVALANCHE_INSIGHTS_MIGRATIONS_RELATIVE_DIR,
  CodevalancheInsightsMigrationRefusal,
  runCodevalancheInsightsMigrations,
} from "../lib/codevalanche/accounts/insightsMigrationRunner.ts"

const repoRoot = fileURLToPath(new URL("..", import.meta.url))

async function main() {
  const databaseUrl = process.env.CODEVALANCHE_INSIGHTS_MIGRATION_URL?.trim()
  if (!databaseUrl) {
    console.error(
      "[insights:db:migrate] CODEVALANCHE_INSIGHTS_MIGRATION_URL is not set.\n"
      + "Use the insights schema owner's credential (the role that applied db/insights.sql),\n"
      + "never CODEVALANCHE_INSIGHTS_DATABASE_URL (runtime) or the maintenance login.",
    )
    process.exit(2)
  }
  if (/(^|[:/@])codevalanche_insights_(app|maintenance)([:@]|$)/.test(databaseUrl)) {
    console.error("[insights:db:migrate] refusing to migrate with a runtime or maintenance login.")
    process.exit(2)
  }
  const { Pool } = await import("pg")
  const pool = new Pool({ connectionString: databaseUrl, max: 1 })
  try {
    const client = await pool.connect()
    try {
      const migrations = loadCodevalancheAccountsMigrationsFromDir(path.join(repoRoot, CODEVALANCHE_INSIGHTS_MIGRATIONS_RELATIVE_DIR))
      const result = await runCodevalancheInsightsMigrations({ client, migrations })
      console.log(JSON.stringify({ insightsMigrationsOk: true, applied: result.applied, skipped: result.skipped }, null, 2))
    } finally {
      client.release()
    }
  } finally {
    await pool.end()
  }
}

main().catch((error) => {
  // Never print the connection string: surface only the failure class.
  if (error instanceof CodevalancheInsightsMigrationRefusal) {
    console.error(`[insights:db:migrate] refused before migrating: ${error.code}. ${error.message} Nothing was applied.`)
    process.exit(2)
  }
  console.error(
    `[insights:db:migrate] failed: ${error instanceof Error ? error.message : "unknown error"}. `
    + "The failing migration was rolled back; later ones were not attempted.",
  )
  process.exit(1)
})
