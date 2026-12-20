import { existsSync, lstatSync, readdirSync } from "node:fs"
import path from "node:path"

const TEST_FILE_PATTERN = /\.(test|spec)\.(mts|cts|ts|tsx|mjs|cjs|js|jsx)$/u
const PRODUCT_TEST_ROOTS = Object.freeze([
  "tests",
  "desktop/bridge/__tests__",
])
/**
 * Product-test owners that form the release partition. Broad diagnostic lanes
 * remain useful when run directly, but they are projections over this set and
 * must not make a file disappear from the release complement.
 */
const AUTHORITATIVE_PRODUCT_TEST_LANES = Object.freeze([
  "pretest",
  "test",
  "test:power",
  "test:accounts",
  "test:coverage-contracts",
  "test:e2e:host-tmpdir-contract",
  "test:e2e:browser-onboarding",
  "test:browser-remote:pure",
  "test:platform-secrets:native",
  "test:platform-processes:native",
  "test:platform-inventory",
])
// These owners remain in the census partition, but require an explicit operator
// invocation with external test tools. They are never automatic gate phases.
const OPT_IN_PRODUCT_TEST_LANES = Object.freeze(["test:platform-secrets:native", "test:platform-processes:native", "test:platform-inventory"])
const EXCLUDED_PRODUCT_TEST_PREFIXES = Object.freeze([
  "tests/fixtures/",
])
const SKIPPED_DIRECTORY_NAMES = new Set([
  ".git",
  ".next",
  "build",
  "coverage",
  "dist",
  "node_modules",
  "out",
  "target",
])

export function toCodevalancheProductTestPosixPath(value) {
  return String(value).replace(/\\/gu, "/").replace(/^\.\//u, "")
}

export function isCodevalancheProductTestPath(relativePath) {
  const raw = String(relativePath)
  const slashNormalized = raw.replace(/\\/gu, "/")
  if (!slashNormalized || path.posix.isAbsolute(slashNormalized) || path.win32.isAbsolute(raw)) return false
  const segments = slashNormalized.split("/")
  if (segments.some((segment) => !segment || segment === "." || segment === "..")) return false
  const normalized = toCodevalancheProductTestPosixPath(slashNormalized)
  if (!TEST_FILE_PATTERN.test(path.posix.basename(normalized))) return false
  if (EXCLUDED_PRODUCT_TEST_PREFIXES.some((prefix) => normalized.startsWith(prefix))) return false
  return normalized.startsWith("tests/")
    || normalized.startsWith("desktop/bridge/__tests__/")
}

export function enumerateCodevalancheProductTests(root) {
  const resolvedRoot = path.resolve(root)
  const found = []

  const walk = (absolute) => {
    let entries
    try {
      entries = readdirSync(absolute, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const child = path.join(absolute, entry.name)
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) {
        if (entry.name.startsWith(".") || SKIPPED_DIRECTORY_NAMES.has(entry.name)) continue
        if (existsSync(path.join(child, ".git"))) continue
        walk(child)
        continue
      }
      if (!entry.isFile()) continue
      const relative = toCodevalancheProductTestPosixPath(path.relative(resolvedRoot, child))
      if (isCodevalancheProductTestPath(relative)) found.push(relative)
    }
  }

  for (const relativeRoot of PRODUCT_TEST_ROOTS) {
    const absoluteRoot = path.join(resolvedRoot, ...relativeRoot.split("/"))
    try {
      if (lstatSync(absoluteRoot).isSymbolicLink()) continue
    } catch {
      continue
    }
    walk(absoluteRoot)
  }
  return found.sort()
}

export { AUTHORITATIVE_PRODUCT_TEST_LANES, OPT_IN_PRODUCT_TEST_LANES, PRODUCT_TEST_ROOTS, TEST_FILE_PATTERN }
