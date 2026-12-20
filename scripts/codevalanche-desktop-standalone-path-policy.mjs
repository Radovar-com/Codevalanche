export const CODEVALANCHE_FORBIDDEN_STANDALONE_SEGMENTS = Object.freeze([
  ".reconcile",
  ".superpowers",
  "scratchpad",
])

/**
 * Repository-only trees that must never ship inside the standalone BUNDLE.
 *
 * Root-anchored prefixes (matched against standalone-root-relative paths), not
 * bare segments, so `node_modules/<pkg>/docs` or a dependency's own `native/`
 * directory is never collateral damage. This list backs the stage-static
 * purge only — `isForbiddenCodevalancheStandalonePath` (the trace verifier's
 * contract) is deliberately unchanged, because route traces legitimately
 * reference stale embedded app copies under `desktop/src-tauri/target` on any
 * machine that has run a Tauri build, and failing the verifier on the state of
 * a cargo target tree would break every installer build that follows one.
 *
 * Why this exists (2026-08-30, Agent F): Turbopack's instrumentation trace
 * ignores outputFileTracingExcludes entirely and carries silent match-anything
 * patterns (proven by manifest forensics after 570+ source-level
 * turbopackIgnore opt-outs took the trace from 19,362 to ~5,300 files and the
 * rest would not move). Whatever the tracer sweeps from these repository-only
 * trees is removed here — the same sanctioned mechanism that already removed
 * `scratchpad` — so the shipped bundle and the neutrality scan see none of it.
 */
export const CODEVALANCHE_REPOSITORY_ONLY_BUNDLE_PREFIXES = Object.freeze([
  ".claude",
  ".codex",
  ".creator",
  ".creator-workspaces",
  ".git",
  ".github",
  "agents",
  "audit",
  "scripts/audit",
  "tools/design-review",
  "scripts/probes",
  "scripts/plan-20260912",
  "scripts/super-regression",
  "scripts/ci",
  "scripts/configuration",
  "scripts/astra-58",
  "scripts/astra102",
  "scripts/astra110",
  "scripts/astra126",
  "scripts/verify-codevalanche-neutrality.mjs",
  "campaigns",
  "dashboards",
  "dist-electron",
  "dist-tauri",
  "docs",
  "eval",
  "graphify-out",
  "logo",
  "qa-live-screenshots",
  // Build and release tooling. Next 16.4 sweeps it into route traces, but a traced
  // boot opens nothing here (desktop/src-tauri/src/prewarm.rs); its verifiers name
  // the very markers the artifact scans refuse.
  "scripts",
  "tests",
  "tmp",
  "tooling",
  "wiki",
  "desktop/harnesses",
  "desktop/native",
  "desktop/src-tauri",
  "desktop/src-tauri-macos-staging",
])

const CODEVALANCHE_REPOSITORY_ONLY_BUNDLE_PREFIX_SEGMENTS = Object.freeze(
  CODEVALANCHE_REPOSITORY_ONLY_BUNDLE_PREFIXES.map((prefix) => prefix.split("/")),
)

/**
 * True when a standalone-bundle path (relative to the standalone root, or a
 * trace entry whose leading `..`/drive segments are stripped) is repository
 * furniture that must be purged from the bundle. Superset of
 * `isForbiddenCodevalancheStandalonePath`.
 */
export function isRepositoryOnlyCodevalancheBundlePath(value) {
  if (isForbiddenCodevalancheStandalonePath(value)) return true
  if (typeof value !== "string" || !value.trim()) return false
  const segments = value
    .trim()
    .replace(/\\/gu, "/")
    .split("/")
    .filter((segment) => segment && segment !== ".")
  while (segments.length > 0 && (segments[0] === ".." || /^[A-Za-z]:$/u.test(segments[0]))) {
    segments.shift()
  }
  // Notes and local dev-server logs at the repository root (Next 16.4 sweeps them in).
  if (segments.length === 1 && /\.(?:md|log)$/iu.test(segments[0])) return true
  return CODEVALANCHE_REPOSITORY_ONLY_BUNDLE_PREFIX_SEGMENTS.some(
    (prefix) => prefix.length <= segments.length
      && prefix.every((segment, index) => segments[index] === segment),
  )
}

const CODEVALANCHE_FORBIDDEN_STANDALONE_SEGMENT_SET = new Set(
  CODEVALANCHE_FORBIDDEN_STANDALONE_SEGMENTS,
)

export function isForbiddenCodevalancheStandalonePath(value) {
  if (typeof value !== "string" || !value.trim()) return false
  const normalized = value.trim().replace(/\\/gu, "/")
  const segments = normalized.split("/").filter((segment) => segment && segment !== ".")
  if (segments.some((segment) => CODEVALANCHE_FORBIDDEN_STANDALONE_SEGMENT_SET.has(segment))) {
    return true
  }

  const basename = segments.at(-1) || ""
  if (basename === ".env" || basename.startsWith(".env.")) return true
  if (!basename.endsWith(".tsbuildinfo")) return false

  const standaloneIndex = segments.lastIndexOf("standalone")
  if (standaloneIndex >= 0) return segments.length === standaloneIndex + 2
  return segments.filter((segment) => segment !== ".." && !/^[A-Za-z]:$/u.test(segment)).length === 1
}
