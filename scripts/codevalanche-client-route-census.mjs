#!/usr/bin/env node
// Client -> route census.
//
// The existing route census (verify-codevalanche-desktop-route-census.mjs) compares
// SOURCE route files against the BUILT app-paths manifest. It answers "did my
// routes build?" It never reads a call site, so "a client fetches a URL no
// route serves" is invisible to it. That blind spot is why commit 0de444e14
// could delete 34 routes, leave the callers behind, and keep every gate green.
//
// This census asks the other question: does every Codevalanche-owned /api path a
// client names resolve to a route that exists?
//
//   node scripts/codevalanche-client-route-census.mjs            # human report
//   node scripts/codevalanche-client-route-census.mjs --json     # machine report
//   node scripts/codevalanche-client-route-census.mjs --write    # regenerate the baseline
//
// Exit 0 when the dangling set matches the baseline, 1 when it grew or shrank,
// 2 when the census itself could not run.
//
// NOTE on stdout: this script sets `process.exitCode` and never calls
// `process.exit()` after writing. stdout is asynchronous to a pipe, and every
// caller reads it through one — see the r300-gate-census truncation for what
// the other choice costs.

import { execFileSync } from "node:child_process"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { readAdditionalNativeRoutePaths } from "./codevalanche-native-route-sources.mjs"

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(SCRIPT_DIR, "..")
const BASELINE_PATH = path.join(SCRIPT_DIR, "codevalanche-client-route-census.json")
const wantJson = process.argv.includes("--json")
const wantWrite = process.argv.includes("--write")

/**
 * Only Codevalanche's OWN namespaces are censused. `/api/chat`, `/api/tags`,
 * `/api/pull`, `/api/runtime` and `/api/anthropic` belong to local inference
 * engines and provider hosts — they are not served by this app and must never
 * be reported as dangling.
 */
const OWN_NAMESPACE = /^\/api\/(?:codevalanche|codevalanche-desktop)(?:\/|$)/

function git(args) {
  return execFileSync("git", args, { cwd: ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
    .split("\n")
    .filter(Boolean)
}

/**
 * The route surface the native shell serves. L9b (515141478, 2026-11-04)
 * deleted every Next route file under app/api once Rust answered all of them,
 * and froze that surface in audit/FN-final/routes.json, one row per route,
 * each with a native owner (the strict native census proved it before it was
 * retired). The shell keeps most routes spread over its owners with no single
 * table to read, so the frozen list stands for them; the agent runtime does
 * keep one table (`ROUTES` in its http/bindings.rs), and it is read live, so a
 * route added there after L9b (workspace-close) counts as served. A route the
 * shell drops later has to leave these sources too, or this census cannot see it.
 */
const NATIVE_ROUTES_PATH = path.join(ROOT, "audit", "FN-final", "routes.json")
const AGENT_RUNTIME_ROUTES_PATH = path.join(
  ROOT, "desktop", "native", "rust", "codevalanche-agent-runtime", "src", "http", "bindings.rs",
)

function nativeRoutePaths() {
  const frozen = JSON.parse(readFileSync(NATIVE_ROUTES_PATH, "utf8"))
  if (!Array.isArray(frozen?.routes)) throw new Error(`${NATIVE_ROUTES_PATH} has no routes array`)
  return frozen.routes.map((row) => {
    if (typeof row?.route !== "string" || !row.route.startsWith("/")) {
      throw new Error(`${NATIVE_ROUTES_PATH} has a row without an absolute route path: ${JSON.stringify(row)}`)
    }
    return row.route
  })
}

function agentRuntimeRoutePaths() {
  const source = readFileSync(AGENT_RUNTIME_ROUTES_PATH, "utf8")
  const table = source.slice(source.indexOf("pub const ROUTES"))
  const paths = [...table.matchAll(/\bpath:\s*"(\/[^"]+)"/gu)].map((match) => match[1])
  // A table this census can no longer read must stop the census, not shrink it.
  if (!source.includes("pub const ROUTES") || paths.length < 10) {
    throw new Error(`${AGENT_RUNTIME_ROUTES_PATH}: the ROUTES table was not found (${paths.length} paths read)`)
  }
  return paths
}

/**
 * n10 U1a: the Missions routes of the shell (`route_of` in its
 * native_route_extensions/missions.rs) are read live too, so a project route
 * added after L9b (S3's read-only `projects/approvals`) counts as served, and
 * one dropped there stops counting.
 */
/**
 * The tails `route_of` matches: each `"projects/…" => Kind::…` arm (hyphens included: A3 0005's
 * `projects/owner-cards`), and each arm that takes an id between a prefix and a suffix
 * (`strip_prefix("projects/owner-cards/")?.strip_suffix("/retry")`), as `projects/owner-cards/[id]/retry`.
 * RETIRED HERE: `[a-z/]*` read neither, so a client of a served route was reported as calling nothing.
 */
function readMissionsRouteTails(body) {
  const arms = [...body.matchAll(/"(projects[a-z/-]*)"\s*=>\s*Kind::/gu)].map((match) => match[1])
  const withId = [...body.matchAll(/strip_prefix\("(projects[a-z/-]*\/)"\)\?\s*\.strip_suffix\("(\/[a-z/-]+)"\)/gu)]
    .map((match) => `${match[1]}[id]${match[2]}`)
  return [...arms, ...withId]
}
const MISSIONS_ROUTES_PATH = path.join(ROOT, "desktop", "src-tauri", "src", "native_route_extensions", "missions.rs")
function missionsRoutePaths() {
  const source = readFileSync(MISSIONS_ROUTES_PATH, "utf8")
  const start = source.indexOf("pub fn route_of")
  const body = source.slice(start, source.indexOf("\n}", start))
  const tails = readMissionsRouteTails(body)
  if (start < 0 || !tails.includes("projects")) {
    throw new Error(`${MISSIONS_ROUTES_PATH}: route_of was not found (${tails.length} routes read)`)
  }
  return tails.flatMap((tail) => ["codevalanche", "creator"].map((alias) => `/api/${alias}/workspaces/[workspaceId]/${tail}`))
}

/** Every route path the app actually serves, as a matcher. */
function servedRoutes() {
  // A new route is served before it is staged, just like a new caller. Use
  // the same worktree inventory on both sides of the comparison.
  const nextRoutes = git(["ls-files", "--cached", "--others", "--exclude-standard", "app/api/**/route.ts"])
    .filter((file) => existsSync(path.join(ROOT, file)))
    .map((file) => "/" + file.replace(/^app\//, "").replace(/\/route\.ts$/, ""))
  return [...new Set([...nextRoutes, ...nativeRoutePaths(), ...agentRuntimeRoutePaths(), ...missionsRoutePaths(), ...readAdditionalNativeRoutePaths(ROOT)])]
    .sort()
    .map((routePath) => {
      const source = routePath
        .split("/")
        .map((segment) =>
          /^\[\.\.\..*\]$/.test(segment)
            ? ".*"
            : /^\[.*\]$/.test(segment)
              ? "[^/]+"
              : segment.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
        )
        .join("/")
      return { routePath, matcher: new RegExp(`^${source}$`) }
    })
}

/**
 * Strip comments before scanning. Doc comments in this repo quote retired
 * routes while explaining why they were retired — counting those as live
 * references is the single easiest way to make this census cry wolf.
 */
function stripComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/(^|[^:])\/\/[^\n]*/g, "$1 ")
}

/** The stand-in for a template hole. Never appears in a real path. */
const HOLE = "\u0001"

/** Normalise a fetched path: template holes become one opaque segment. */
function normalize(raw) {
  const withoutQuery = raw.replace(/[?#].*$/, "")
  const withHoles = withoutQuery.replace(/\$\{[^}]*\}/g, HOLE)
  // The literal part of a segment is KEPT. `runs${query}` must stay
  // distinguishable from `${id}`: the first is a suffix on a known segment,
  // the second is a whole segment. Collapsing both to a bare hole loses the
  // only evidence that tells them apart.
  return withHoles.replace(/\/+$/, "")
}

/**
 * Concrete paths to test a normalised literal against. A hole is usually a
 * whole path segment (`runs/${id}/input`), but it can also be a suffix on the
 * last segment — `runs${query}` is a query string being appended, not a child
 * route. Both readings are offered, and the literal counts as served if EITHER
 * resolves; a census that reported `runs?limit=10` as a missing route would be
 * wrong in the direction that gets censuses switched off.
 */
function toProbes(normalized) {
  const asSegments = normalized.split(HOLE).join("x")
  const withoutTrailingHole = normalized.endsWith(HOLE)
    ? normalized.slice(0, -HOLE.length).replace(/\/+$/, "")
    : null
  // A third reading: the hole contributes nothing at all, which is what a
  // query string does to a path.
  const holesDropped = normalized.split(HOLE).join("").replace(/\/+$/, "")
  return [
    asSegments,
    ...(withoutTrailingHole ? [withoutTrailingHole.split(HOLE).join("x")] : []),
    holesDropped,
  ]
}

function collectClientPaths() {
  const files = git([
    "ls-files",
    // --others --exclude-standard so a NEW, not-yet-committed caller is censused
    // too. Without it the gate is blind exactly when it is most useful: while
    // the developer who added the bad call is still at the keyboard.
    "--cached",
    "--others",
    "--exclude-standard",
    "lib/**/*.ts",
    "lib/**/*.tsx",
    "app/**/*.ts",
    "app/**/*.tsx",
    "desktop/**/*.cjs",
    "desktop/**/*.mjs",
  ]).filter(
    (file) =>
      !file.includes("/api/")
      && !/\.d\.[cm]?ts$/.test(file)
      // Tests name deliberately-invalid paths (traversal probes, retired doors
      // asserted to be refused). Censusing them would report the guard's own
      // fixtures as defects.
      && !/(^|\/)(tests|__tests__)\//.test(file)
      && !/\.test\.[cm]?[jt]sx?$/.test(file),
  )

  const found = new Map()
  for (const file of files) {
    let source
    try {
      source = stripComments(readFileSync(path.join(ROOT, file), "utf8"))
    } catch {
      continue
    }
    for (const match of source.matchAll(/["'`](\/api\/[^"'`\s]*)["'`]/g)) {
      // A literal being COMPARED is a guard constant, not a request target.
      // `startsWith("/api/codevalanche/auth/")` describes a namespace to protect;
      // reporting it as a missing route would make the census cry wolf about
      // the very guards that keep the surface honest.
      const preceding = source.slice(Math.max(0, match.index - 24), match.index)
      if (/(?:startsWith|endsWith|includes|match|test|===|!==|==|!=)\s*\(?\s*$/.test(preceding)) continue

      const normalized = normalize(match[1])
      if (!OWN_NAMESPACE.test(normalized)) continue
      const segments = normalized.split("/").filter(Boolean)
      if (segments.length < 3) continue
      if (!found.has(normalized)) found.set(normalized, new Set())
      found.get(normalized).add(file)
    }
  }
  return found
}

let report
try {
  const routes = servedRoutes()
  const clientPaths = collectClientPaths()
  const dangling = []
  for (const [normalized, files] of [...clientPaths].sort(([a], [b]) => a.localeCompare(b))) {
    const probes = toProbes(normalized)
    if (probes.some((probe) => routes.some(({ matcher }) => matcher.test(probe)))) continue
    dangling.push({ path: normalized.split(HOLE).join("{}"), callers: [...files].sort() })
  }
  report = {
    format: "codevalanche-client-route-census/v1",
    note:
      "Codevalanche-owned /api paths named by a client for which no served route exists "
      + "(app/api routes, the native surface frozen in audit/FN-final/routes.json and the "
      + "agent runtime's live ROUTES table). "
      + "This set may only SHRINK. Regenerate deliberately with --write.",
    routesServed: routes.length,
    clientPathsSeen: clientPaths.size,
    dangling,
  }
} catch (error) {
  process.stderr.write(`codevalanche-client-route-census: census failed: ${error?.message ?? error}\n`)
  process.exitCode = 2
}

if (report) {
  if (wantWrite) {
    writeFileSync(BASELINE_PATH, `${JSON.stringify(report, null, 2)}\n`, "utf8")
    process.stdout.write(`codevalanche-client-route-census: wrote ${report.dangling.length} entries\n`)
  } else if (wantJson) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
  } else {
    let baseline
    try {
      baseline = JSON.parse(readFileSync(BASELINE_PATH, "utf8"))
    } catch {
      process.stderr.write("codevalanche-client-route-census: no baseline. Generate it once with --write.\n")
      process.exitCode = 2
    }
    if (baseline) {
      const now = new Set(report.dangling.map((entry) => entry.path))
      const then = new Set(baseline.dangling.map((entry) => entry.path))
      const added = [...now].filter((entry) => !then.has(entry))
      const fixed = [...then].filter((entry) => !now.has(entry))
      const problems = []
      if (added.length > 0) {
        problems.push(
          "A client names a route that does not exist. Either restore the route or stop calling it:\n"
          + added
            .map((entry) => {
              const callers = report.dangling.find((row) => row.path === entry)?.callers ?? []
              return `  + ${entry}\n      called from ${callers.join(", ")}`
            })
            .join("\n"),
        )
      }
      if (fixed.length > 0) {
        problems.push(
          "Baseline entries that no longer dangle — progress! Remove them so they cannot blanket a "
          + "future regression: node scripts/codevalanche-client-route-census.mjs --write\n"
          + fixed.map((entry) => `  - ${entry}`).join("\n"),
        )
      }
      if (problems.length > 0) {
        process.stderr.write(`codevalanche-client-route-census: CENSUS BROKEN\n\n${problems.join("\n\n")}\n`)
        process.exitCode = 1
      } else {
        process.stdout.write(
          `codevalanche-client-route-census: ok — ${report.routesServed} routes served, `
          + `${report.clientPathsSeen} client paths, ${report.dangling.length} known dangling (baseline)\n`,
        )
      }
    }
  }
}
