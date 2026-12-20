// Codevalanche Super Regression — the canonical test manifest.
//
// One rule governs this file: EVERY test file the repository owns gets exactly
// one classification, with a reason, or the manifest refuses to build. There is
// no "unknown" bucket and no silent default, because a silent default is how
// 504 test files came to be dark without anyone deciding that they should be.
//
// The manifest is derived, never stored. Its inputs are the live census
// (scripts/r300-gate-census.mjs) and an ordered rule list
// (tests/super-regression/manifest/classification.rules.json). Nothing here
// caches a file list: a cached list is a second source of truth and would go
// stale the first time somebody adds a test.

import { readFileSync } from "node:fs"
import path from "node:path"

import { enumerateCodevalancheProductTests } from "../../codevalanche-product-test-inventory.mjs"
import { readCensus, REPO_ROOT, toPosix } from "./census.mjs"
import { LEVEL_IDS, LEVELS } from "./levels.mjs"

const RULES_PATH = path.join(
  REPO_ROOT, "tests", "super-regression", "manifest", "classification.rules.json",
)

// What a classification can say about a file. `wired` is the only status that
// asserts the file runs in this system; everything else is an explicit, reasoned
// decision NOT to run it, which the report always renders.
export const STATUSES = Object.freeze({
  wired: "wired",
  quarantined: "quarantined",
  platformExcluded: "platform-excluded",
  needsHardware: "needs-hardware",
  retired: "retired",
})

const VALID_STATUSES = new Set(Object.values(STATUSES))

export class ManifestError extends Error {
  constructor(message, detail) {
    super(message)
    this.name = "ManifestError"
    this.detail = detail
  }
}

export function loadRules(rulesPath = RULES_PATH) {
  let parsed
  try {
    parsed = JSON.parse(readFileSync(rulesPath, "utf8"))
  } catch (error) {
    throw new ManifestError(`cannot read classification rules: ${error.message}`, rulesPath)
  }
  if (!Array.isArray(parsed?.rules)) {
    throw new ManifestError("classification rules file has no `rules` array", rulesPath)
  }
  const seen = new Set()
  return parsed.rules.map((rule, index) => {
    const where = `rules[${index}]${rule?.id ? ` (${rule.id})` : ""}`
    if (!rule?.id) throw new ManifestError(`${where}: missing id`, rulesPath)
    if (seen.has(rule.id)) throw new ManifestError(`${where}: duplicate id`, rulesPath)
    seen.add(rule.id)
    if (!rule.match) throw new ManifestError(`${where}: missing match`, rulesPath)
    if (!LEVEL_IDS.includes(rule.level)) {
      throw new ManifestError(`${where}: unknown level ${JSON.stringify(rule.level)}`, rulesPath)
    }
    if (!VALID_STATUSES.has(rule.status)) {
      throw new ManifestError(`${where}: unknown status ${JSON.stringify(rule.status)}`, rulesPath)
    }
    // A classification without a reason is indistinguishable from a guess. This
    // is the whole point of the file, so it is enforced rather than encouraged.
    if (typeof rule.reason !== "string" || rule.reason.trim().length < 12) {
      throw new ManifestError(`${where}: reason is missing or too short to be a reason`, rulesPath)
    }
    return { ...rule, index, matcher: compileMatcher(rule.match, where, rulesPath) }
  })
}

// Prefix/suffix/exact globs cover every rule shape this repo needs; a full glob
// engine would invite rules whose blast radius nobody can predict by reading.
function compileMatcher(match, where, rulesPath) {
  const patterns = Array.isArray(match) ? match : [match]
  const compiled = patterns.map((pattern) => {
    const value = toPosix(pattern)
    if (value.includes("**")) {
      const [prefix] = value.split("**")
      return { source: value, test: (file) => file.startsWith(prefix) }
    }
    if (value.includes("*")) {
      // Interior wildcards matter: "tests/*authority*" is a real rule in this
      // repo covering 26 files. The previous prefix-only compilation turned it
      // into startsWith("tests/*authority"), which matched nothing, and every
      // one of those files quietly fell through to the fast catch-all -- the
      // exact silent default this module exists to abolish.
      const escaped = value.split("*").map(escapeRegExp).join("[^/]*")
      const regex = new RegExp(`^${escaped}$`, "u")
      return { source: value, test: (file) => regex.test(file) }
    }
    return { source: value, test: (file) => file === value }
  })
  if (compiled.length === 0) throw new ManifestError(`${where}: empty match`, rulesPath)
  const matcher = (file) => compiled.some((entry) => entry.test(file))
  matcher.patterns = compiled
  return matcher
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")
}

export function buildManifest({ rulesPath = RULES_PATH, census = null } = {}) {
  const resolvedCensus = census ?? readCensus()
  const rules = loadRules(rulesPath)
  const files = enumerateCodevalancheProductTests(REPO_ROOT)

  // Cross-check against the census before classifying anything. If the two
  // disagree about which files exist, every count downstream is fiction.
  const censusDark = resolvedCensus.darkSet
  const enumerated = new Set(files)
  const censusOnly = [...censusDark].filter((file) => !enumerated.has(file))
  if (files.length !== resolvedCensus.totals.testFiles || censusOnly.length > 0) {
    throw new ManifestError(
      "manifest and census disagree about which test files exist",
      {
        enumerated: files.length,
        censusTestFiles: resolvedCensus.totals.testFiles,
        darkFilesNotEnumerated: censusOnly.slice(0, 20),
      },
    )
  }

  const entries = []
  const unclassified = []
  const ruleHits = new Map(rules.map((rule) => [rule.id, 0]))

  for (const file of files) {
    const lanes = [...(resolvedCensus.laneByFile.get(file) ?? [])].sort()
    const rule = rules.find((candidate) => candidate.matcher(file))
    if (!rule) {
      unclassified.push(file)
      continue
    }
    ruleHits.set(rule.id, ruleHits.get(rule.id) + 1)
    entries.push({
      file,
      level: rule.level,
      status: rule.status,
      reason: rule.reason,
      rule: rule.id,
      // Carried from the rule, not re-derived. assertSupersetInvariant filters
      // on this flag; while it was missing from the entry the security-critical
      // half of the invariant filtered an empty list and proved nothing.
      securityCritical: rule.securityCritical === true,
      lanes,
      darkBeforeManifest: censusDark.has(file),
    })
  }

  // The refusal that makes the rest of the system trustworthy.
  if (unclassified.length > 0) {
    throw new ManifestError(
      `${unclassified.length} test file(s) match no classification rule; `
        + "every test file must be classified explicitly",
      { unclassified: unclassified.slice(0, 40), total: unclassified.length },
    )
  }

  const byLevel = {}
  for (const levelId of LEVEL_IDS) {
    const levelEntries = entries.filter((entry) => entry.level === levelId)
    byLevel[levelId] = {
      level: levelId,
      title: LEVELS[levelId].title,
      total: levelEntries.length,
      wired: levelEntries.filter((entry) => entry.status === STATUSES.wired).length,
      files: levelEntries.filter((entry) => entry.status === STATUSES.wired).map((e) => e.file),
      excluded: levelEntries
        .filter((entry) => entry.status !== STATUSES.wired)
        .map(({ file, status, reason }) => ({ file, status, reason })),
    }
  }

  const unusedRules = [...ruleHits.entries()]
    .filter(([, hits]) => hits === 0)
    .map(([id]) => id)

  // Per-RULE "unused" was not enough: a rule with four patterns where three
  // match nothing still counts as used, so three dead patterns stayed invisible.
  // Report per PATTERN. These are surfaced rather than thrown so that a rule
  // written ahead of the files it will cover is possible, but never silent.
  const deadPatterns = []
  for (const rule of rules) {
    for (const pattern of rule.matcher.patterns ?? []) {
      if (!files.some((file) => pattern.test(file))) {
        deadPatterns.push({ rule: rule.id, pattern: pattern.source })
      }
    }
  }

  return {
    schema: "codevalanche.super-regression.manifest@1",
    gitHead: resolvedCensus.gitHead,
    generatedAt: resolvedCensus.generatedAt,
    totals: {
      testFiles: files.length,
      classified: entries.length,
      wired: entries.filter((entry) => entry.status === STATUSES.wired).length,
      darkBefore: resolvedCensus.totals.dark,
      // How many files this manifest rescues from darkness: dark in the census,
      // wired here. This is the number that must go up, and the report says so.
      rescuedFromDark: entries.filter(
        (entry) => entry.darkBeforeManifest && entry.status === STATUSES.wired,
      ).length,
      stillNotRun: entries.filter((entry) => entry.status !== STATUSES.wired).length,
    },
    byLevel,
    entries,
    unusedRules,
    deadPatterns,
    census: {
      totals: resolvedCensus.totals,
      workflowGaps: resolvedCensus.workflowGaps,
      playwrightNote: resolvedCensus.playwright?.note ?? null,
    },
  }
}

// `regression` is advertised as a superset of fast + contract + every
// security-critical test. Advertising is not evidence, so this computes it.
// Because a level in this manifest is a partition (one file, one level), the
// superset property is expressed by the RUN PLAN — the regression level runs its
// own files plus everything cheaper — and this asserts the plan says so.
export function assertSupersetInvariant(manifest, runPlan) {
  const failures = []
  const wiredIn = (levelId) => new Set(
    manifest.byLevel[levelId]?.files ?? [],
  )
  const regressionFiles = new Set(runPlan.regression ?? [])
  for (const levelId of ["fast", "contract"]) {
    for (const file of wiredIn(levelId)) {
      if (!regressionFiles.has(file)) {
        failures.push({ level: levelId, file, why: "present in level but absent from regression run plan" })
      }
    }
  }
  const securityCritical = manifest.entries.filter((entry) => entry.securityCritical === true)
  for (const entry of securityCritical) {
    if (entry.status === STATUSES.wired && !regressionFiles.has(entry.file)) {
      failures.push({ level: entry.level, file: entry.file, why: "security-critical but absent from regression run plan" })
    }
  }
  return { ok: failures.length === 0, failures }
}

export { RULES_PATH }
