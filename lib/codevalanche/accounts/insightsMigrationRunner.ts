import * as path from "node:path"

import {
  type AccountsSqlClient,
  type CodevalancheAccountsMigration,
  runCodevalancheAccountsMigrations,
} from "./migrationRunner.ts"

/**
 * Forward-only migrations for the SEPARATE insights database.
 *
 * db/insights.sql is the one-time baseline (schema, tables, documented grants).
 * Changes after it live in db/insights-migrations as NNNN_name.sql files with a
 * lineage.json manifest, exactly like db/migrations for the accounts database,
 * and are applied by the same runner: one transaction per migration, an
 * advisory lock, checksum drift fails closed before anything runs.
 *
 * The runner's bookkeeping table is created as insights.schema_migrations, so
 * the insights database's public schema stays untouched.
 */
export const CODEVALANCHE_INSIGHTS_MIGRATIONS_RELATIVE_DIR = path.join("db", "insights-migrations")

const RUNTIME_LOGINS = new Set(["codevalanche_insights_app", "codevalanche_insights_maintenance"])

export class CodevalancheInsightsMigrationRefusal extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.code = code
  }
}

export async function runCodevalancheInsightsMigrations(input: {
  client: AccountsSqlClient
  migrations: CodevalancheAccountsMigration[]
}): Promise<{ applied: string[]; skipped: string[] }> {
  const { client } = input
  const preflight = await client.query(
    `SELECT current_user AS role, r.rolsuper AS superuser,
       pg_catalog.to_regclass('insights.rate_limit') IS NOT NULL AS baseline,
       EXISTS (SELECT 1 FROM pg_catalog.pg_namespace n WHERE n.nspname = 'insights' AND n.nspowner = r.oid) AS owns_schema,
       pg_catalog.current_setting('search_path') AS search_path
     FROM pg_catalog.pg_roles r WHERE r.rolname = current_user`,
  )
  const row = preflight.rows[0]
  if (!row) throw new CodevalancheInsightsMigrationRefusal("role_unknown", "The connected role could not be inspected.")
  if (RUNTIME_LOGINS.has(String(row.role))) {
    throw new CodevalancheInsightsMigrationRefusal("runtime_role", "Refusing to migrate with a runtime login; connect as the insights schema owner.")
  }
  if (row.superuser !== false) {
    // A SECURITY DEFINER function created by a superuser would run as one.
    throw new CodevalancheInsightsMigrationRefusal("superuser", "Refusing to migrate as a superuser; connect (or SET ROLE) as the insights schema owner.")
  }
  if (row.baseline !== true) {
    throw new CodevalancheInsightsMigrationRefusal("baseline_missing", "The insights baseline is missing; apply db/insights.sql first.")
  }
  if (row.owns_schema !== true) {
    throw new CodevalancheInsightsMigrationRefusal("not_schema_owner", "The connected role does not own the insights schema.")
  }
  const previousSearchPath = String(row.search_path ?? "")
  await client.query("SELECT pg_catalog.set_config('search_path', 'insights', false)")
  try {
    return await runCodevalancheAccountsMigrations({ client, migrations: input.migrations })
  } finally {
    await client.query("SELECT pg_catalog.set_config('search_path', $1, false)", [previousSearchPath]).catch(() => undefined)
  }
}
