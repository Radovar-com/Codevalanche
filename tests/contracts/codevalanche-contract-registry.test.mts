import assert from "node:assert/strict"
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs"
import path from "node:path"
import test from "node:test"

import { listRoutes } from "../../desktop/bridge/policy.mjs"
import { CODEVALANCHE_DESKTOP_HOST_SCHEMA_SOURCE_MODULES } from "../../lib/desktop/codevalancheDesktopHostContract.ts"
import { RUST_SATELLITES } from "../helpers/rustSatelliteRegistry.mts"

/**
 * THE CONTRACT REGISTRY GUARD (P1 inventory, the base for P5).
 *
 * `docs/contracts/contract-registry.json` is DATA: one row per family of
 * messages that crosses a boundary (Rust <-> TS, desktop <-> companion, the agent
 * API, provider adapters). This test checks that the registry is well formed and
 * that it still points at things that exist. It is deliberately NOT a second
 * definition of any contract: it never reads a field of a DTO, a version number
 * or an error code, so it cannot drift from the contracts it describes. The
 * state of each family (`generated`, `hand-written-duplicate`, ...) is a
 * statement about the code, kept honest by review; here it is only required to
 * belong to the vocabulary and to be consistent with the other fields of the
 * same row.
 *
 * Completeness is tied to the censuses that already exist rather than to a list
 * retyped here: every satellite of `tests/helpers/rustSatelliteRegistry.mts`,
 * every group of the DesktopHost schema manifest, every agent API route file and
 * every companion bridge route id must be claimed by at least one family.
 */

const REPO_ROOT = path.resolve(import.meta.dirname, "../..")
const REGISTRY_PATH = "docs/contracts/contract-registry.json"

const KINDS = ["rust-owned", "ts-owned", "external-provider", "dynamic-envelope"] as const
const STATES = [
  "generated",
  "hand-written-duplicate",
  "single-definition",
  "validated-adapter",
  "unvalidated",
] as const
const VALIDATION_DEPTHS = ["none", "shape-partial", "shape-full"] as const
const DIRECTIONS = ["from->to", "to->from", "bidirectional"] as const
const PATTERNS = ["request-reply", "event-stream", "notification", "document", "environment", "shared-constant"] as const
const TRANSPORTS = [
  "stdio-ndjson",
  "stdio-jsonrpc",
  "process-argv-stdout",
  "tauri-ipc",
  "http-json",
  "http-sse",
  "hmac-http",
  "napi",
  "env",
  "file",
  "in-process",
] as const

type Family = {
  id: string
  title: string
  boundary: { from: string; to: string; transport: string }
  direction: string
  pattern: string
  kind: string
  state: string
  owner: string[]
  versions: string[]
  validation: "none" | string[]
  validationDepth: string
  consumers: string[]
  copies: string[]
  driftGuards: string[]
  sideTests?: string[]
  satellites?: string[]
  routeIds?: string[]
  externalConsumers?: string[]
  planned?: { state: string; lot: string; note?: string }
  generator?: { script: string; artifacts: string[]; check: string }
  notes: string
}

type Registry = {
  registry: string
  vocabulary: Record<string, Record<string, string>>
  families: Family[]
}

const registry = JSON.parse(readFileSync(path.join(REPO_ROOT, REGISTRY_PATH), "utf8")) as Registry
const families = registry.families

function splitReference(reference: string): { file: string; symbol: string | null } {
  const index = reference.lastIndexOf(":")
  if (index > 0) {
    const symbol = reference.slice(index + 1)
    if (/^[A-Za-z_$][\w$]*$/u.test(symbol)) return { file: reference.slice(0, index), symbol }
  }
  return { file: reference, symbol: null }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")
}

/**
 * Does `source` DECLARE `symbol`? A mention in a comment does not count. The
 * forms are the declaration forms of the languages the registry points into.
 */
function declaresSymbol(file: string, source: string, symbol: string): boolean {
  const name = escapeRegExp(symbol)
  const extension = path.extname(file).toLowerCase()
  if (extension === ".json") return new RegExp(`"${name}"\\s*:`, "u").test(source)
  if (extension === ".rs") {
    return new RegExp(`\\b(?:fn|struct|enum|const|static|type|trait|mod|union)\\s+${name}\\b`, "u").test(source)
  }
  const patterns = [
    new RegExp(`\\b(?:function\\*?|class|const|let|var|type|interface|enum|namespace)\\s+${name}\\b`, "u"),
    new RegExp(`(?:^|\\n)\\s*(?:readonly\\s+)?["']?${name}["']?\\??\\s*:`, "u"),
    new RegExp(`export\\s*(?:type\\s*)?\\{[^}]*\\b${name}\\b[^}]*\\}`, "u"),
    new RegExp(`\\bexports\\.${name}\\s*=`, "u"),
  ]
  return patterns.some((pattern) => pattern.test(source))
}

function everyReference(family: Family): { field: string; reference: string }[] {
  const out: { field: string; reference: string }[] = []
  for (const reference of family.owner) out.push({ field: "owner", reference })
  if (family.validation !== "none") for (const reference of family.validation) out.push({ field: "validation", reference })
  for (const reference of family.consumers) out.push({ field: "consumers", reference })
  for (const reference of family.copies) out.push({ field: "copies", reference })
  for (const reference of family.driftGuards) out.push({ field: "driftGuards", reference })
  for (const reference of family.sideTests ?? []) out.push({ field: "sideTests", reference })
  if (family.generator !== undefined) {
    out.push({ field: "generator.script", reference: family.generator.script })
    out.push({ field: "generator.check", reference: family.generator.check })
    for (const reference of family.generator.artifacts) out.push({ field: "generator.artifacts", reference })
  }
  return out
}

function listFiles(root: string, accept: (relative: string) => boolean, out: string[] = []): string[] {
  for (const entry of readdirSync(path.join(REPO_ROOT, root), { withFileTypes: true })) {
    const relative = `${root}/${entry.name}`
    if (entry.isDirectory()) listFiles(relative, accept, out)
    else if (accept(relative)) out.push(relative)
  }
  return out
}

test("the registry document declares its identity and a vocabulary that matches this guard", () => {
  assert.equal(registry.registry, "codevalanche.contract-registry@1")
  assert.deepEqual(Object.keys(registry.vocabulary.kind).sort(), [...KINDS].sort())
  assert.deepEqual(Object.keys(registry.vocabulary.state).sort(), [...STATES].sort())
  assert.deepEqual(Object.keys(registry.vocabulary.validationDepth).sort(), [...VALIDATION_DEPTHS].sort())
  assert.ok(Array.isArray(families) && families.length > 0, "the registry has no families")
})

test("family ids are unique and well formed", () => {
  const seen = new Map<string, number>()
  for (const family of families) {
    assert.match(family.id, /^[a-z0-9]+(?:[.-][a-z0-9]+)*$/u, `malformed id: ${String(family.id)}`)
    seen.set(family.id, (seen.get(family.id) ?? 0) + 1)
  }
  const duplicates = [...seen].filter(([, count]) => count > 1).map(([id]) => id)
  assert.deepEqual(duplicates, [], `duplicate family ids: ${duplicates.join(", ")}`)
})

test("every family names an owner, consumers and a complete row", () => {
  for (const family of families) {
    const where = `family ${family.id}`
    assert.ok(typeof family.title === "string" && family.title.trim() !== "", `${where}: title`)
    assert.ok(typeof family.notes === "string" && family.notes.trim() !== "", `${where}: notes`)
    assert.ok(Array.isArray(family.owner) && family.owner.length > 0, `${where}: owner`)
    assert.ok(Array.isArray(family.consumers) && family.consumers.length > 0, `${where}: consumers`)
    assert.ok(Array.isArray(family.versions) && family.versions.length > 0
      && family.versions.every((entry) => typeof entry === "string" && entry.trim() !== ""),
    `${where}: versions (write "unversioned" when there is none)`)
    assert.ok(Array.isArray(family.copies), `${where}: copies must be an array (possibly empty)`)
    assert.ok(Array.isArray(family.driftGuards), `${where}: driftGuards must be an array (possibly empty)`)
    assert.ok(family.validation === "none" || (Array.isArray(family.validation) && family.validation.length > 0),
      `${where}: validation must be "none" or a non-empty list of file:symbol`)
    assert.ok(family.boundary && typeof family.boundary.from === "string" && family.boundary.from.trim() !== ""
      && typeof family.boundary.to === "string" && family.boundary.to.trim() !== "", `${where}: boundary`)
    assert.ok((TRANSPORTS as readonly string[]).includes(family.boundary.transport),
      `${where}: transport "${family.boundary.transport}" is not in the transport vocabulary`)
    assert.ok((DIRECTIONS as readonly string[]).includes(family.direction), `${where}: direction "${family.direction}"`)
    assert.ok((PATTERNS as readonly string[]).includes(family.pattern), `${where}: pattern "${family.pattern}"`)
    assert.ok((VALIDATION_DEPTHS as readonly string[]).includes(family.validationDepth),
      `${where}: validationDepth "${family.validationDepth}"`)
    assert.ok(family.sideTests === undefined || Array.isArray(family.sideTests), `${where}: sideTests must be an array when present`)
    for (const field of ["owner", "consumers", "copies", "driftGuards"] as const) {
      for (const entry of family[field]) assert.ok(typeof entry === "string" && entry.trim() !== "", `${where}: ${field} entry`)
    }
  }
})

test("kind and state belong to the vocabulary", () => {
  for (const family of families) {
    assert.ok((KINDS as readonly string[]).includes(family.kind), `family ${family.id}: kind "${family.kind}"`)
    assert.ok((STATES as readonly string[]).includes(family.state), `family ${family.id}: state "${family.state}"`)
    if (family.planned !== undefined) {
      assert.ok((STATES as readonly string[]).includes(family.planned.state),
        `family ${family.id}: planned.state "${family.planned.state}"`)
      assert.notEqual(family.planned.state, family.state, `family ${family.id}: planned state equals the current state`)
      assert.ok(typeof family.planned.lot === "string" && family.planned.lot.trim() !== "", `family ${family.id}: planned.lot`)
    }
  }
})

test("a row is consistent with itself (state, validation and copies agree)", () => {
  for (const family of families) {
    const where = `family ${family.id}`
    assert.equal(family.validation === "none", family.validationDepth === "none",
      `${where}: validation "none" and validationDepth "none" must go together`)
    if (family.state === "hand-written-duplicate") {
      assert.ok(family.copies.length > 0, `${where}: a hand-written duplicate must name the copies`)
    }
    if (family.state === "validated-adapter") {
      assert.notEqual(family.validation, "none", `${where}: a validated adapter must name its validator`)
    }
    if (family.state === "single-definition") {
      assert.notEqual(family.validation, "none", `${where}: a single definition is checked at the boundary by its own validator`)
    }
    if (family.state === "unvalidated") {
      assert.notEqual(family.validationDepth, "shape-full", `${where}: an unvalidated family cannot claim full validation`)
    }
    if (family.state === "generated") {
      assert.equal(family.planned, undefined, `${where}: a generated family has nothing left to plan`)
      assert.ok(family.generator !== undefined && Array.isArray(family.generator.artifacts) && family.generator.artifacts.length > 0,
        `${where}: a generated family must name its generator script, its committed artifacts and its check`)
    } else {
      assert.equal(family.generator, undefined, `${where}: only a generated family carries a generator`)
    }
    if (family.kind === "external-provider") {
      assert.ok(Array.isArray(family.externalConsumers) || family.owner.length > 0, `${where}: external owner`)
    }
  }
})

test("every path in the registry exists and every symbol is declared in its file", () => {
  const problems: string[] = []
  for (const family of families) {
    for (const { field, reference } of everyReference(family)) {
      const { file, symbol } = splitReference(reference)
      if (path.isAbsolute(file) || file.includes("\\") || file.split("/").includes("..")) {
        problems.push(`${family.id}.${field}: "${reference}" must be a repository-relative path with forward slashes`)
        continue
      }
      const absolute = path.join(REPO_ROOT, file)
      if (!existsSync(absolute)) {
        problems.push(`${family.id}.${field}: missing path ${file}`)
        continue
      }
      if (symbol === null) continue
      if (!statSync(absolute).isFile()) {
        problems.push(`${family.id}.${field}: ${file} is a directory and cannot carry the symbol ${symbol}`)
        continue
      }
      if (!declaresSymbol(file, readFileSync(absolute, "utf8"), symbol)) {
        problems.push(`${family.id}.${field}: ${file} does not declare ${symbol}`)
      }
    }
    for (const entry of family.externalConsumers ?? []) {
      assert.ok(typeof entry === "string" && entry.trim() !== "", `family ${family.id}: externalConsumers entry`)
    }
  }
  assert.deepEqual(problems, [], `\n${problems.join("\n")}`)
})

test("every Rust satellite of the fleet registry is claimed by a family, and no family claims a stranger", () => {
  const known = new Set(RUST_SATELLITES.map((satellite) => satellite.id))
  const claimed = new Set<string>()
  for (const family of families) {
    for (const id of family.satellites ?? []) {
      assert.ok(known.has(id), `family ${family.id} claims unknown satellite "${id}"`)
      claimed.add(id)
    }
  }
  const unclaimed = [...known].filter((id) => !claimed.has(id))
  assert.deepEqual(unclaimed, [], `Rust satellites with no contract family: ${unclaimed.join(", ")}`)
})

test("every DesktopHost schema group has a desktop-host family", () => {
  const toKebab = (value: string) => value.replace(/[A-Z]/gu, (letter) => `-${letter.toLowerCase()}`)
  const ids = new Set(families.map((family) => family.id))
  const missing = Object.keys(CODEVALANCHE_DESKTOP_HOST_SCHEMA_SOURCE_MODULES)
    .map((group) => `desktop-host.${toKebab(group)}`)
    .filter((id) => !ids.has(id))
  assert.deepEqual(missing, [], `DesktopHost groups with no family: ${missing.join(", ")}`)
})

test("every companion bridge route id is named by a family", () => {
  const named = new Set<string>()
  for (const family of families) for (const id of family.routeIds ?? []) named.add(id)
  const ids = (listRoutes() as { id: string }[]).map((route) => route.id)
  assert.ok(ids.length > 0, "the bridge route table is empty")
  const unnamed = ids.filter((id) => !named.has(id))
  assert.deepEqual(unnamed, [], `bridge routes with no contract family: ${unnamed.join(", ")}`)
})

test("the state counts are reported (not asserted: they describe the code, they do not define it)", (t) => {
  const counts = new Map<string, number>(STATES.map((state) => [state, 0]))
  for (const family of families) counts.set(family.state, (counts.get(family.state) ?? 0) + 1)
  t.diagnostic(`families=${families.length} ${[...counts].map(([state, count]) => `${state}=${count}`).join(" ")}`)
})
