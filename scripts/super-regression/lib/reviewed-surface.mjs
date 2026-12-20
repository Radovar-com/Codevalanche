import { createHash } from "node:crypto"
import { execFileSync } from "node:child_process"
import { lstatSync, readFileSync, readlinkSync } from "node:fs"
import path from "node:path"

const SURFACE_SCHEMA = "codevalanche.super-regression.reviewed-surface@1"
const SOURCE_ROOTS = new Set([
  "app", "campaigns", "components", "data", "desktop", "lib", "scripts", "tests",
])
const EXCLUDED_PATHS = new Set([
  "tests/super-regression/manifest/baseline.known-red.json",
])

const sha256 = (value) => createHash("sha256").update(value).digest("hex")

function toPosix(value) {
  return value.replaceAll(path.sep, "/")
}

function isReviewedSource(relative, classifiedTestFiles, includeAllSourceRoots) {
  // Isolation can opt into every material tracked root instead of the release
  // surface partition. Keep prose reusable and leave default consumers unchanged.
  if (includeAllSourceRoots) return !relative.toLowerCase().endsWith(".md")
  if (EXCLUDED_PATHS.has(relative)) return false
  if (relative.startsWith(".reconcile/") || relative.startsWith("docs/")
      || relative.startsWith("scratchpad/") || relative.endsWith(".md")) return false
  if (classifiedTestFiles.has(relative)) return true
  const [root] = relative.split("/")
  if (SOURCE_ROOTS.has(root)) return true
  // Root configuration and entrypoints affect inventory, compilation or test
  // execution. Root prose and generated artifacts do not.
  return !relative.includes("/") && /\.(c?js|mjs|json|mts|ts|tsx|yml|yaml)$/u.test(relative)
}

function trackedFiles(rootDir) {
  // The tracked list passed 1 MiB (the default buffer) with the 1.1.0 + FN merge.
  const raw = execFileSync("git", ["ls-files", "-z"], { cwd: rootDir, maxBuffer: 256 * 1024 * 1024 })
  return raw.toString("utf8").split("\0").filter(Boolean).map(toPosix).sort()
}

function hashTrackedFile(rootDir, relative) {
  const absolute = path.join(rootDir, relative)
  try {
    const stat = lstatSync(absolute)
    if (stat.isSymbolicLink()) return sha256(`symlink\0${readlinkSync(absolute)}`)
    return sha256(readFileSync(absolute))
  } catch {
    // A tracked deletion in a dirty tree must stale the surface just as surely
    // as a byte edit. The marker is deterministic and contains no host path.
    return sha256("tracked-file-missing")
  }
}

export function buildReviewedSurfaceIdentity({ rootDir, classifiedTestFiles = [], excludedPaths = [], includeAllSourceRoots = false }) {
  const classified = new Set(classifiedTestFiles.map(toPosix))
  const excluded = new Set(excludedPaths.map(toPosix))
  const files = [...new Set([...trackedFiles(rootDir), ...classified])]
    .filter((relative) => !excluded.has(relative) && isReviewedSource(relative, classified, includeAllSourceRoots)).sort()
  const records = files.map((relative) => `${relative}\0${hashTrackedFile(rootDir, relative)}\n`)
  return Object.freeze({
    schema: SURFACE_SCHEMA,
    fileCount: files.length,
    pathsSha256: sha256(files.map((relative) => `${relative}\n`).join("")),
    sha256: sha256(`${SURFACE_SCHEMA}\n${records.join("")}`),
  })
}

export { SURFACE_SCHEMA as REVIEWED_SURFACE_SCHEMA }
