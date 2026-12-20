import { existsSync, readFileSync, readdirSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { isForbiddenCodevalancheStandalonePath, isRepositoryOnlyCodevalancheBundlePath } from "./codevalanche-desktop-standalone-path-policy.mjs"

const repoRoot = fileURLToPath(new URL("..", import.meta.url))

export const CODEVALANCHE_DESKTOP_TRACE_ROOT_RELATIVE_PATH = ".next/server/app"
export const CODEVALANCHE_DESKTOP_MAX_FILES_PER_TRACE_MANIFEST = 4_000
export const CODEVALANCHE_DESKTOP_INSTRUMENTATION_TRACE_RELATIVE_PATH = ".next/server/instrumentation.js.nft.json"
export const CODEVALANCHE_DESKTOP_MAX_FILES_PER_INSTRUMENTATION_TRACE_MANIFEST = 2_000

const FORBIDDEN_REPOSITORY_SEGMENTS = new Set([
  ".claude",
  ".creator",
  ".creator-workspaces",
  ".git",
  "docs",
  "tests",
  "tooling",
  "wiki",
])

/** Prevents runtime filesystem probes from silently packaging the build host. */
export function buildCodevalancheDesktopStandaloneTraceReport(input = {}) {
  const root = input.repoRoot || repoRoot
  const traceRoot = input.traceRoot || path.join(root, CODEVALANCHE_DESKTOP_TRACE_ROOT_RELATIVE_PATH)
  const errors = []
  const manifests = Object.hasOwn(input, "traceManifests")
    ? input.traceManifests
    : readBuildTraceManifests(root, traceRoot, errors)
  const forbiddenStandaloneTraceEntries = []
  let maxFileCount = 0
  let maxFileCountManifest = null

  if (!Array.isArray(manifests) || manifests.length === 0) {
    errors.push(`missing_trace_manifests:${relative(root, traceRoot)}`)
    return buildReport({
      errors,
      forbiddenStandaloneTraceEntries,
      manifests: [],
      maxFileCount,
      maxFileCountManifest,
      traceRoot,
    })
  }

  for (const manifest of manifests) {
    const manifestPath = normalizeManifestPath(manifest?.path)
    if (!manifestPath || !Array.isArray(manifest?.files)) {
      errors.push(`invalid_trace_manifest:${manifestPath || "unknown"}`)
      continue
    }
    const fileCount = manifest.files.length
    const instrumentation = path.posix.basename(manifestPath) === "instrumentation.js.nft.json"
    const maxFiles = instrumentation
      ? CODEVALANCHE_DESKTOP_MAX_FILES_PER_INSTRUMENTATION_TRACE_MANIFEST
      : CODEVALANCHE_DESKTOP_MAX_FILES_PER_TRACE_MANIFEST
    if (fileCount > maxFileCount) {
      maxFileCount = fileCount
      maxFileCountManifest = manifestPath
    }
    if (fileCount > maxFiles) {
      errors.push(
        `trace_manifest_file_limit:${manifestPath}:${fileCount}:max=${maxFiles}`,
      )
    }

    const invalidEntries = []
    const hostAbsoluteEntries = []
    const forbiddenEntries = []
    const forbiddenStandaloneEntries = []
    for (const entry of manifest.files) {
      if (typeof entry !== "string" || !entry.trim()) {
        invalidEntries.push(String(entry))
        continue
      }
      const normalized = normalizeTraceEntry(entry)
      if (/(?:^|\/)[A-Za-z]:\//u.test(normalized)) {
        hostAbsoluteEntries.push(normalized)
      }
      const segments = normalized.split("/").filter(Boolean)
      const dependencyStart = segments.indexOf("node_modules")
      const privateRepositoryEntry = segments.some((segment) => segment.startsWith(".")
        && isRepositoryOnlyCodevalancheBundlePath(segment.toLowerCase())
        && !isForbiddenCodevalancheStandalonePath(segment.toLowerCase()))
      // Instrumentation also carries complete external packages; a dependency's
      // own tests/docs directory is governed by the existing root-anchored policy.
      const forbiddenRepository = privateRepositoryEntry || (instrumentation
        ? isRepositoryOnlyCodevalancheBundlePath(normalized)
        : segments.some((segment, index) => FORBIDDEN_REPOSITORY_SEGMENTS.has(segment.toLowerCase())
          && !(dependencyStart >= 0 && index > dependencyStart
            && (segment.toLowerCase() === "tests" || segment.toLowerCase() === "docs"))))
      if (
        forbiddenRepository
        || segments.at(-1)?.toLowerCase() === "next.config.mjs"
      ) {
        forbiddenEntries.push(normalized)
      }
      if (isForbiddenCodevalancheStandalonePath(normalized)
        || (instrumentation && isRepositoryOnlyCodevalancheBundlePath(normalized))) {
        forbiddenStandaloneEntries.push(normalized)
      }
    }
    addEntryError(errors, "invalid_trace_entries", manifestPath, invalidEntries)
    addEntryError(errors, "host_absolute_trace_entries", manifestPath, hostAbsoluteEntries)
    addEntryError(errors, "forbidden_repository_trace_entries", manifestPath, forbiddenEntries)
    const sortedForbiddenStandaloneEntries = forbiddenStandaloneEntries.sort(compareCodepoint)
    forbiddenStandaloneTraceEntries.push(
      ...sortedForbiddenStandaloneEntries.map((entry) => `${manifestPath}:${entry}`),
    )
    addEntryError(
      errors,
      "forbidden_standalone_trace_entries",
      manifestPath,
      sortedForbiddenStandaloneEntries,
      Number.POSITIVE_INFINITY,
    )
  }

  return buildReport({
    errors,
    forbiddenStandaloneTraceEntries,
    manifests,
    maxFileCount,
    maxFileCountManifest,
    traceRoot,
  })
}

/** Instrumentation lives beside app/, so walking only route traces misses it. */
function readBuildTraceManifests(root, traceRoot, errors) {
  const manifests = readTraceManifests(traceRoot)
  const instrumentationPath = path.join(root, CODEVALANCHE_DESKTOP_INSTRUMENTATION_TRACE_RELATIVE_PATH)
  if (existsSync(instrumentationPath)) {
    manifests.push(readTraceManifest(instrumentationPath, "instrumentation.js.nft.json"))
  } else {
    const emittedHook = path.join(path.dirname(instrumentationPath), "instrumentation.js")
    const sourceNames = ["instrumentation.ts", "instrumentation.tsx", "instrumentation.js", "instrumentation.jsx"]
    const hasSource = sourceNames.some((name) => existsSync(path.join(root, name))
      || existsSync(path.join(root, "src", name)))
    if (existsSync(emittedHook) || hasSource) {
      errors.push(`missing_instrumentation_trace_manifest:${relative(root, instrumentationPath)}`)
    }
  }
  return manifests.sort((left, right) => compareCodepoint(left.path, right.path))
}

function readTraceManifest(filePath, manifestPath) {
  let parsed = null
  try {
    parsed = JSON.parse(readFileSync(filePath, "utf8"))
  } catch {
    // The report classifies this as an invalid manifest below.
  }
  return { path: manifestPath, files: parsed?.files }
}

function readTraceManifests(traceRoot) {
  if (!existsSync(traceRoot)) return []
  const manifests = []
  walk(traceRoot, (filePath) => {
    if (!filePath.endsWith(".nft.json")) return
    manifests.push(readTraceManifest(filePath, path.relative(traceRoot, filePath).replace(/\\/g, "/")))
  })
  return manifests.sort((left, right) => compareCodepoint(left.path, right.path))
}

function walk(directory, visit) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const entryPath = path.join(directory, entry.name)
    if (entry.isDirectory()) walk(entryPath, visit)
    else if (entry.isFile()) visit(entryPath)
  }
}

function addEntryError(errors, kind, manifestPath, entries, maxReportedEntries = 3) {
  if (entries.length === 0) return
  errors.push(`${kind}:${manifestPath}:${entries.length}:${entries.slice(0, maxReportedEntries).join("|")}`)
}

function buildReport(input) {
  return {
    ok: input.errors.length === 0,
    errors: [...new Set(input.errors)].sort(compareCodepoint),
    forbiddenStandaloneTraceEntries: [...input.forbiddenStandaloneTraceEntries].sort(compareCodepoint),
    manifestCount: input.manifests.length,
    maxFileCount: input.maxFileCount,
    maxFileCountManifest: input.maxFileCountManifest,
    traceRoot: input.traceRoot,
  }
}

function normalizeManifestPath(value) {
  return typeof value === "string" ? value.trim().replace(/\\/g, "/") : ""
}

function normalizeTraceEntry(value) {
  return path.posix.normalize(value.trim().replace(/\\/g, "/"))
}

function compareCodepoint(left, right) {
  return left < right ? -1 : left > right ? 1 : 0
}

function relative(root, target) {
  return path.relative(root, target).replace(/\\/g, "/") || "."
}

const invokedAsCli = process.argv[1]
  ? path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
  : false

if (invokedAsCli) {
  const report = buildCodevalancheDesktopStandaloneTraceReport()
  for (const error of report.errors) {
    console.error(`[standalone-trace-verify] ${error}`)
  }
  console.log(
    `[standalone-trace-verify] manifests=${report.manifestCount} maxFiles=${report.maxFileCount} maxManifest=${report.maxFileCountManifest || "none"}`,
  )
  if (!report.ok) process.exit(1)
}
