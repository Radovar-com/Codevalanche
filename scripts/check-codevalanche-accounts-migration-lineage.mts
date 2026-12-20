/**
 * Migration lineage check — the repo's only migration surface, made checkable by CI.
 *
 * `npm run accounts:db:migrate` already fails closed on checksum drift, but it can only do so
 * against a LIVE database: the drift is detected by comparing each file against the row this
 * cluster recorded in `schema_migrations`. CI has no database and never will, so that guard has
 * never once run in CI. A migration rewritten in a pull request reaches main unchallenged, and
 * the failure surfaces later on somebody's already-migrated cluster — which is the worst place
 * to learn about it, because by then the old SQL has already been applied and the new text
 * never will be.
 *
 * This check needs no database. It compares the migration files against a committed lineage
 * manifest (db/migrations/lineage.json) and enforces the property the live runner assumes but
 * cannot verify ahead of time: migrations form an UNBROKEN, ORDERED, IMMUTABLE chain.
 *
 *   unbroken  — numeric prefixes are dense from 0001 with no gaps and no duplicates, and no
 *               recorded migration has disappeared.
 *   ordered   — the lexicographic order the runner applies (loadCodevalancheAccountsMigrationsFromDir
 *               sorts with .sort()) is identical to numeric order, and the recorded chain is a
 *               prefix of it. A migration inserted between two applied ones fails.
 *   immutable — a recorded migration's checksum may never change. Editing applied SQL fails.
 *
 * The checksum is not computed here: it is imported from the same function the live runner uses
 * (computeCodevalancheAccountsMigrationChecksum, LF-normalised sha256). Defining a second hash here
 * would let CI and the runner disagree about what "unchanged" means, which is exactly the class
 * of drift this file exists to catch. CRLF checkouts hash identically by construction.
 *
 * Adding a migration is a deliberate two-step act: write the .sql, then run this script with
 * --update to append its entry. --update APPENDS ONLY; it refuses to rewrite a recorded
 * checksum, so it can never be used to launder an edit to applied SQL into a green run.
 *
 * Exit 0 when the chain holds, 1 when it does not. Usage:
 *   node --experimental-strip-types scripts/check-codevalanche-accounts-migration-lineage.mts [--update] [--json]
 */

import * as fs from "node:fs"
import * as path from "node:path"
import { fileURLToPath } from "node:url"

import { computeCodevalancheAccountsMigrationChecksum } from "../lib/codevalanche/accounts/migrationRunner.ts"

const LINEAGE_FORMAT = "codevalanche-accounts-migration-lineage/v1"
const CHECKSUM_ALGORITHM = "sha256-of-lf-normalised-sql"
/** The runner applies files in `.sort()` order; the name shape keeps that equal to numeric order. */
const MIGRATION_NAME = /^(\d{4})_[a-z0-9_]+\.sql$/

const repoRoot = fileURLToPath(new URL("..", import.meta.url))
const migrationsDir = process.env.CODEVALANCHE_MIGRATIONS_DIR
  ? path.resolve(process.env.CODEVALANCHE_MIGRATIONS_DIR)
  : path.join(repoRoot, "db", "migrations")
const lineagePath = path.join(migrationsDir, "lineage.json")

export interface MigrationLineageEntry {
  index: number
  name: string
  sha256: string
}

export interface MigrationLineageManifest {
  format: string
  algorithm: string
  migrations: MigrationLineageEntry[]
}

export interface MigrationLineageResult {
  ok: boolean
  violations: string[]
  recorded: number
  present: number
}

/** Every .sql in the directory, in the exact order the live runner would apply them. */
export function readMigrationFiles(dir: string): { name: string; sha256: string }[] {
  return fs.readdirSync(dir)
    .filter((file) => file.endsWith(".sql"))
    .sort()
    .map((name) => ({
      name,
      sha256: computeCodevalancheAccountsMigrationChecksum(fs.readFileSync(path.join(dir, name), "utf8")),
    }))
}

export function parseLineage(raw: string): MigrationLineageManifest | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null
  const candidate = parsed as Partial<MigrationLineageManifest>
  if (candidate.format !== LINEAGE_FORMAT) return null
  if (candidate.algorithm !== CHECKSUM_ALGORITHM) return null
  if (!Array.isArray(candidate.migrations)) return null
  for (const entry of candidate.migrations) {
    if (!entry || typeof entry !== "object") return null
    if (typeof entry.name !== "string" || typeof entry.sha256 !== "string") return null
    if (!Number.isInteger(entry.index)) return null
  }
  return candidate as MigrationLineageManifest
}

/**
 * The whole check, as a pure function over already-read inputs, so a test can drive it with
 * fixtures instead of mutating the real db/migrations directory.
 */
export function checkMigrationLineage(input: {
  files: { name: string; sha256: string }[]
  lineage: MigrationLineageManifest | null
}): MigrationLineageResult {
  const violations: string[] = []
  const { files, lineage } = input

  if (!lineage) {
    return { ok: false, violations: ["lineage_manifest_invalid"], recorded: 0, present: files.length }
  }
  if (files.length === 0) violations.push("migrations_missing")

  // ---- shape and density: the chain must be unbroken.
  const seen = new Map<number, string>()
  for (const file of files) {
    const match = MIGRATION_NAME.exec(file.name)
    if (!match) {
      violations.push(`migration_name_invalid:${file.name}`)
      continue
    }
    const ordinal = Number(match[1])
    const duplicate = seen.get(ordinal)
    if (duplicate) violations.push(`migration_order_duplicate:${duplicate}+${file.name}`)
    seen.set(ordinal, file.name)
  }
  const ordinals = [...seen.keys()].sort((a, b) => a - b)
  ordinals.forEach((ordinal, position) => {
    if (ordinal !== position + 1) violations.push(`migration_order_gap:${String(ordinal).padStart(4, "0")}`)
  })
  // The runner sorts lexicographically. If that ever stops agreeing with numeric order, the
  // order CI verified is not the order the database would receive.
  const numericOrder = ordinals.map((ordinal) => seen.get(ordinal)!)
  const lexicographicOrder = files.map((file) => file.name)
  if (seen.size === files.length && numericOrder.join("|") !== lexicographicOrder.join("|")) {
    violations.push("migration_order_ambiguous")
  }

  // ---- the recorded chain must survive intact as a PREFIX of what is on disk.
  if (lineage.migrations.length > files.length) {
    violations.push(`migration_removed:${lineage.migrations.length - files.length}`)
  }
  lineage.migrations.forEach((entry, position) => {
    if (entry.index !== position + 1) violations.push(`lineage_index_invalid:${entry.name}`)
    const file = files[position]
    if (!file) {
      violations.push(`migration_removed:${entry.name}`)
      return
    }
    if (file.name !== entry.name) {
      // Renamed, reordered, or a new migration inserted ahead of an applied one.
      violations.push(`migration_reordered:${entry.name}->${file.name}`)
      return
    }
    if (file.sha256 !== entry.sha256) violations.push(`migration_rewritten:${entry.name}`)
  })

  // ---- a new migration must be recorded deliberately, never merely present.
  files.slice(lineage.migrations.length).forEach((file) => {
    violations.push(`migration_unrecorded:${file.name}`)
  })

  return { ok: violations.length === 0, violations, recorded: lineage.migrations.length, present: files.length }
}

/** Append-only. Refuses to rewrite a recorded checksum, so it cannot launder an edit. */
export function appendToLineage(input: {
  files: { name: string; sha256: string }[]
  lineage: MigrationLineageManifest | null
}): { manifest: MigrationLineageManifest; appended: string[] } {
  const existing = input.lineage?.migrations ?? []
  existing.forEach((entry, position) => {
    const file = input.files[position]
    if (!file || file.name !== entry.name || file.sha256 !== entry.sha256) {
      throw new Error(
        `refusing to update: recorded migration ${entry.name} changed. ` +
          "Applied SQL is immutable — add a new migration instead.",
      )
    }
  })
  const appended = input.files.slice(existing.length)
  return {
    manifest: {
      format: LINEAGE_FORMAT,
      algorithm: CHECKSUM_ALGORITHM,
      migrations: input.files.map((file, position) => ({
        index: position + 1,
        name: file.name,
        sha256: file.sha256,
      })),
    },
    appended: appended.map((file) => file.name),
  }
}

function main(): void {
  const update = process.argv.includes("--update")
  const asJson = process.argv.includes("--json")

  if (!fs.existsSync(migrationsDir)) {
    console.error(`[migration-lineage] migrations directory not found: ${migrationsDir}`)
    process.exit(1)
  }
  const files = readMigrationFiles(migrationsDir)
  const lineage = fs.existsSync(lineagePath) ? parseLineage(fs.readFileSync(lineagePath, "utf8")) : null

  if (update) {
    const { manifest, appended } = appendToLineage({ files, lineage })
    fs.writeFileSync(lineagePath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8")
    console.log(`[migration-lineage] recorded ${manifest.migrations.length} migrations` +
      (appended.length > 0 ? `; appended ${appended.join(", ")}` : "; no change"))
    return
  }

  const result = checkMigrationLineage({ files, lineage })
  if (asJson) {
    console.log(JSON.stringify({ ...result, migrationsDir, lineagePath }, null, 2))
  } else if (result.ok) {
    console.log(`[migration-lineage] OK — ${result.present} migrations form an unbroken, ordered, immutable chain.`)
  } else {
    console.error("[migration-lineage] FAILED — the migration chain is broken:")
    for (const violation of result.violations) console.error(`  - ${violation}`)
    console.error(
      "\nA migration that has already been applied is immutable. To change schema, add a NEW\n" +
        "migration and record it with:\n" +
        "  node --experimental-strip-types scripts/check-codevalanche-accounts-migration-lineage.mts --update",
    )
  }
  if (!result.ok) process.exit(1)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
}
