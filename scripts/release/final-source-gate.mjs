/** Part0 source consumer. The canonical runner/Sol6 remain the test producer. */
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { lstatSync, readFileSync, realpathSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import ts from "typescript"
import { canonicalTestsGate } from "./production-readiness-internal.mjs"
import { GATE_PHASES } from "../canonical-gate-phases.mjs"
import { WINDOWS_AUTHENTICODE_EXCEPTION } from "./windows-authenticode-policy.mjs"

export const FINAL_RELEASE_BASELINE = "252daaf3e7ca7355603153cf963bee16c3a910cb"
// Literal phone application boundaries. Desktop notification/bridge obligations remain.
export const PHONE_APPLICATION_PATHS = Object.freeze([
  "mobile/", "android/", "ios/", "apps/mobile/", "apps/android/", "apps/ios/",
  "app/companion/", "codevalanche-companion/",
])
const OID = /^[a-f0-9]{40}$/u
const hash = bytes => createHash("sha256").update(bytes).digest("hex")
const inside = (root, file) => { const rel = path.relative(root, file); return rel === "" || !rel.startsWith(`..${path.sep}`) && rel !== ".." && !path.isAbsolute(rel) }
const split = value => value.split("\0").filter(Boolean)

function git(root, args, { missing = false } = {}) {
  const r = spawnSync("git", args, { cwd: root, windowsHide: true, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
  if (r.status !== 0) { if (missing) return null; throw Error("final_source_git_failed") }
  return r.stdout
}
function source(root) {
  const top = git(root, ["rev-parse", "--show-toplevel"]).trim()
  if (realpathSync(top) !== realpathSync(root)) throw Error("final_source_root_mismatch")
  return { head: git(root, ["rev-parse", "HEAD"]).trim(), tree: git(root, ["rev-parse", "HEAD^{tree}"]).trim(), branch: git(root, ["branch", "--show-current"]).trim(), dirtyEntries: split(git(root, ["status", "--porcelain=v1", "-z"])).length }
}
function readEvidence(root, file) {
  if (typeof file !== "string" || !path.isAbsolute(file)) throw Error("final_source_evidence_path_required")
  const stat = lstatSync(file)
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 8 * 1024 * 1024 || inside(realpathSync(root), realpathSync(file))) throw Error("final_source_evidence_not_external_regular_file")
  const bytes = readFileSync(file)
  const after = lstatSync(file)
  if (!after.isFile() || after.isSymbolicLink() || ["dev", "ino", "size", "mtimeMs", "ctimeMs"].some(key => stat[key] !== after[key]) || bytes.length !== after.size) throw Error("final_source_evidence_changed")
  return { value: JSON.parse(bytes.toString("utf8")), sha256: hash(bytes), path: file }
}
function semantic(file, text) {
  if (text === null) return null
  if (/\.[cm]?[jt]sx?$/u.test(file)) {
    const kind = /\.[jt]sx$/u.test(file) ? ts.ScriptKind.TSX : ts.ScriptKind.TS
    const tree = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, kind)
    if (tree.parseDiagnostics.length) throw Error("final_source_test_parse_failed")
    return hash(ts.createPrinter({ removeComments: true, newLine: ts.NewLineKind.LineFeed }).printFile(tree))
  }
  // Rust has no JS AST. Any changed test-bearing Rust file requires human audit.
  return hash(text)
}
function testBearing(file, before, after) {
  return /(^|\/)(?:tests|__tests__)(\/|$)|\.(?:test|spec)\.[cm]?[jt]sx?$/u.test(file)
    || /\.rs$/u.test(file) && /#\s*\[\s*(?:[\w:]+::)?test(?:\s|\]|\()/u.test((before || "") + (after || ""))
}
export function collectReleaseTestSemanticChanges(root, baseline, head) {
  const revisions = git(root, ["rev-list", "--reverse", `${baseline}..${head}`]).trim().split(/\r?\n/u).filter(Boolean)
  const changes = []
  for (const revision of revisions) {
    for (const file of split(git(root, ["diff", "--name-only", "--no-renames", "-z", `${revision}^`, revision, "--"]))) {
      if (!/\.[cm]?[jt]sx?$|\.rs$/u.test(file) || !/\.rs$/u.test(file) && !testBearing(file, "", "")) continue
      const before = git(root, ["show", `${revision}^:${file}`], { missing: true })
      if (before === null) continue // New tests still go through the existing disable/removal guard.
      const after = git(root, ["show", `${revision}:${file}`], { missing: true })
      if (!testBearing(file, before, after)) continue
      const oldHash = semantic(file, before), newHash = semantic(file, after)
      if (oldHash !== newHash) changes.push({ revision, file, beforeSemanticSha256: oldHash, afterSemanticSha256: newHash })
    }
  }
  return changes
}

export function evaluateFinalReleaseSource(input) {
  const errors = [], auditRequired = []
  const facts = { sourceReady: false, releaseReady: false, qualification: "source-only-prebuild", artifactProvenance: "UNVERIFIED", signing: "UNVERIFIED", errors, auditRequired, canonicalProducer: "scripts/canonical-gate.mjs (Sol6 adapter owner)", checkpointGrantsReleaseAuthority: false }
  facts.authenticodeException = WINDOWS_AUTHENTICODE_EXCEPTION
  facts.updaterSignature = "UNVERIFIED"
  try {
    const root = realpathSync(input.repoRoot)
    const before = source(root)
    if (before.branch !== "main") errors.push("final_source_requires_main")
    if (before.dirtyEntries !== 0) errors.push("final_source_dirty")
    const freeze = readEvidence(root, input.freezePath), suite = readEvidence(root, input.suiteReceiptPath), audit = readEvidence(root, input.testAuditPath)
    // CLI uses the mandate baseline. The explicit policy argument supports tiny metadata fixtures.
    const baseline = input.policyBaseline ?? FINAL_RELEASE_BASELINE
    if (!OID.test(baseline) || freeze.value.schema !== "codevalanche.release-source-freeze@1" || freeze.value.baseline !== baseline) errors.push("final_source_freeze_baseline_invalid")
    if (freeze.value.head !== before.head || !OID.test(freeze.value.head) || freeze.value.tree !== before.tree || !OID.test(freeze.value.tree)) errors.push("final_source_freeze_mismatch")
    git(root, ["merge-base", "--is-ancestor", baseline, before.head])
    const canonical = canonicalTestsGate({ sourceCommit: before.head }, before, { value: suite.value, blockers: [], evidence: [] })
    errors.push(...canonical.blockers.map(b => b.code))
    const expected = GATE_PHASES.map(p => p.id).sort()
    const phases = Array.isArray(suite.value.phases) ? suite.value.phases.map(p => p.id).sort() : []
    if (JSON.stringify(expected) !== JSON.stringify(phases)) errors.push("final_source_canonical_inventory_mismatch")
    if (suite.value.phases?.some(phase => phase.exitCode !== 0 || phase.fail != null && phase.fail !== 0 || phase.reportedFailures != null && phase.reportedFailures !== 0 || phase.failures?.length || phase.failureDetails?.length)) errors.push("final_source_canonical_process_failed")
    const session = suite.value.phaseSession
    if (session !== undefined) {
      if (session.schema !== "codevalanche.canonical-phase-session@1" || session.releaseAuthority !== false || !Array.isArray(session.missingPhases) || session.missingPhases.length || JSON.stringify([...(session.requiredPhases || [])].sort()) !== JSON.stringify(expected)) errors.push("final_source_checkpoint_session_invalid")
      const rows = Array.isArray(session.rows) ? session.rows : []
      if (JSON.stringify(rows.map(row => row.phase).sort()) !== JSON.stringify(expected) || rows.some(row => !["executed", "reused"].includes(row.evidence?.kind) || row.evidence.kind === "reused" && (row.evidence.reusable !== true || !["passed", "passed-empty-complement"].includes(row.evidence.status)))) errors.push("final_source_checkpoint_evidence_incomplete")
      // Unknown fresh checkpoint evidence stays unknown. Only the canonical producer
      // qualifies the fresh execution; checkpoint admission governs reuse separately.
      facts.checkpointEvidence = rows.map(row => ({ phase: row.phase, ...row.evidence }))
    }
    const changed = split(git(root, ["diff", "--name-only", "--no-renames", "-z", baseline, before.head, "--"]))
    const mobile = changed.filter(file => PHONE_APPLICATION_PATHS.some(prefix => file.toLowerCase().startsWith(prefix)))
    if (mobile.length) errors.push("final_source_mobile_paths_changed")
    facts.mobilePathsChanged = mobile
    const surface = spawnSync(process.execPath, [fileURLToPath(new URL("./verify-codevalanche-test-surface-diff.mjs", import.meta.url)), "--base", baseline, "--head", before.head], { cwd: root, encoding: "utf8", windowsHide: true, maxBuffer: 64 * 1024 * 1024 })
    let testSurface
    try { testSurface = JSON.parse(surface.stdout) } catch { throw Error("final_source_test_surface_unavailable") }
    if (surface.status !== 0 || testSurface.failures?.length) errors.push("final_source_test_surface_refused")
    if (testSurface.results?.some(r => r.addedDisabled > 0)) errors.push("final_source_tests_newly_disabled")
    if (audit.value.schema !== "codevalanche.release-test-audit@1" || audit.value.baseline !== baseline || audit.value.head !== before.head || !Array.isArray(audit.value.entries)) errors.push("final_source_test_audit_scope_invalid")
    const semanticChanges = collectReleaseTestSemanticChanges(root, baseline, before.head)
    for (const change of semanticChanges) {
      const approved = (Array.isArray(audit.value.entries) ? audit.value.entries : []).find(row => row.revision === change.revision && row.file === change.file && row.beforeSemanticSha256 === change.beforeSemanticSha256 && row.afterSemanticSha256 === change.afterSemanticSha256)
      if (!approved || approved.decision !== "not-weakened" || typeof approved.reviewedBy !== "string" || !approved.reviewedBy.trim() || /^(?:pending|placeholder|unreviewed|unknown|todo)$/iu.test(approved.reviewedBy.trim()) || typeof approved.notes !== "string" || approved.notes.trim().length < 16) auditRequired.push(change)
    }
    if (auditRequired.length) errors.push("final_source_test_semantic_audit_required")
    for (const item of [freeze, suite, audit]) if (readEvidence(root, item.path).sha256 !== item.sha256) errors.push("final_source_evidence_changed_during_gate")
    const after = source(root)
    if (JSON.stringify(before) !== JSON.stringify(after)) errors.push("final_source_changed_during_gate")
    facts.source = before
    facts.baseline = baseline
    facts.evidence = { freeze: { path: freeze.path, sha256: freeze.sha256 }, canonicalReceipt: { path: suite.path, sha256: suite.sha256 }, testAudit: { path: audit.path, sha256: audit.sha256 } }
    facts.semanticChanges = semanticChanges
    facts.sourceReady = errors.length === 0
  } catch (error) {
    const code = String(error?.message || "")
    errors.push(/^final_source_[a-z0-9_]+$/u.test(code) ? code : "final_source_evidence_invalid")
  }
  return facts
}
