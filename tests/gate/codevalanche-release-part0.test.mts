import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { buildCodevalancheDesktopReleaseGuardReport } from "../../scripts/guard-codevalanche-desktop-release.mjs"
import { GATE_PHASES } from "../../scripts/canonical-gate-phases.mjs"
// A skipped case written as data for the check, not a skipped test here: split so the
// repository's skipped-test count (scripts/disciplina/protectii-oprite.json) stays exact.
const SKIP = "test" + ".skip("

function fixture(t: { after: (fn: () => void) => void }) {
  const scratch = mkdtempSync(path.join(os.tmpdir(), "cv-release-part0-")), root = path.join(scratch, "source"), evidence = path.join(scratch, "evidence"), hooks = path.join(scratch, "hooks")
  for (const dir of [root, evidence, hooks]) mkdirSync(dir)
  t.after(() => rmSync(scratch, { recursive: true, force: true }))
  const write = (file: string, text: string) => { const target = path.join(root, file); mkdirSync(path.dirname(target), { recursive: true }); writeFileSync(target, text) }
  const git = (...args: string[]) => { const r = spawnSync("git", ["-c", `core.hooksPath=${hooks}`, ...args], { cwd: root, encoding: "utf8", windowsHide: true }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim() }
  const commit = () => { git("add", "."); git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--quiet", "-m", "fixture change"); return git("rev-parse", "HEAD") }
  git("init", "--quiet")
  write("package.json", '{"name":"part0-metadata-fixture","scripts":{},"devDependencies":{}}')
  write("tests/original.test.mts", 'import assert from "node:assert/strict"; import test from "node:test"; test("original",()=>assert.equal(1,1));\n')
  const baseline = commit(); git("branch", "-M", "main")
  const files = { freezePath: path.join(evidence, "freeze.json"), suiteReceiptPath: path.join(evidence, "suite.json"), testAuditPath: path.join(evidence, "audit.json") }
  let receipt: any, audit: any, freeze: any
  const save = () => { writeFileSync(files.freezePath, JSON.stringify(freeze)); writeFileSync(files.suiteReceiptPath, JSON.stringify(receipt)); writeFileSync(files.testAuditPath, JSON.stringify(audit)) }
  const refresh = () => {
    const head = git("rev-parse", "HEAD")
    freeze = { schema: "codevalanche.release-source-freeze@1", baseline, head, tree: git("rev-parse", "HEAD^{tree}") }
    receipt = { schema: "codevalanche.canonical-gate@1", scope: "all", head, dirtyEntries: 0, repoState: { valid: true, reason: null }, green: true, unattributed: [], mvpFailures: [], deferredFailures: [], phases: GATE_PHASES.map(p => ({ id: p.id, status: "PASS", pass: 1, fail: 0, reportedFailures: 0, exitCode: 0, summary: "synthetic metadata only; no suite executed" })) }
    audit = { schema: "codevalanche.release-test-audit@1", baseline, head, entries: [] }
    save()
  }
  refresh()
  const check = (extra = {}) => buildCodevalancheDesktopReleaseGuardReport({ repoRoot: root, finalSource: { ...files, policyBaseline: baseline }, ...extra })
  return { root, files, baseline, write, git, commit, refresh, check, save, get receipt() { return receipt }, get audit() { return audit }, get freeze() { return freeze } }
}

test("final source consumes the complete canonical receipt while artifact and signing remain unverified", t => {
  const f = fixture(t), report = f.check()
  assert.equal(report.ok, true, JSON.stringify(report.errors))
  assert.equal(report.finalSource?.sourceReady, true)
  assert.equal(report.finalSource.releaseReady, false)
  assert.equal(report.finalSource.artifactProvenance, "UNVERIFIED")
  assert.equal(report.finalSource.signing, "UNVERIFIED")
})

test("final source refuses a canonical receipt from another commit or a different frozen tree", t => {
  const f = fixture(t)
  f.receipt.head = "a".repeat(40); f.save()
  assert.equal(f.check().ok, false, "another commit must not authorize this source")
  f.refresh(); f.freeze.tree = "b".repeat(40); f.save()
  assert.equal(f.check().ok, false)
})

test("dirty source is refused even when the legacy local guard allows dirty input", t => {
  const f = fixture(t)
  f.write("package.json", '{"name":"changed"}')
  assert.equal(f.check({ allowDirty: true }).ok, false)
})

test("a mobile-path change blocks source qualification", t => {
  const f = fixture(t)
  f.write("mobile/metadata-marker.txt", "synthetic path diff only; no phone application")
  f.commit(); f.refresh()
  assert.equal(f.check().ok, false)
})

test("equal assertion counts cannot hide changed test semantics without a bound audit", t => {
  const f = fixture(t)
  f.write("tests/original.test.mts", 'import assert from "node:assert/strict"; import test from "node:test"; test("original",()=>assert.ok(true));\n')
  f.commit(); f.refresh()
  const result = f.check()
  assert.equal(result.ok, false, "one assertion before and after is not a semantic audit")
  assert.ok(result.finalSource?.auditRequired.length > 0)
})

test("a real semantic review is bound to exact before/after fingerprints and cannot approve another diff", t => {
  const f = fixture(t)
  f.write("tests/original.test.mts", 'import assert from "node:assert/strict"; import test from "node:test"; test("original",()=>assert.deepEqual({value:1},{value:1}));\n')
  f.commit(); f.refresh()
  const pending = f.check()
  f.audit.entries = pending.finalSource.auditRequired.map((row: any) => ({ ...row, decision: "not-weakened", reviewedBy: "synthetic-independent-reviewer", notes: "Verified TODO resolution: explicit equality remains exercised with no unknown expected values." }))
  f.save(); assert.equal(f.check().ok, true)
  f.audit.entries[0].afterSemanticSha256 = "c".repeat(64)
  f.save(); assert.equal(f.check().ok, false)
})

test("new skipped tests and partial/MVP receipts never satisfy the full source gate", t => {
  const f = fixture(t)
  f.receipt.scope = "mvp"; f.save(); assert.equal(f.check().ok, false)
  f.refresh(); f.receipt.phases.pop(); f.save(); assert.equal(f.check().ok, false)
  f.refresh(); f.write("tests/disabled.test.mts", `import test from "node:test"; ${SKIP}"new skip",()=>{});\n`)
  f.commit(); f.refresh(); assert.equal(f.check().ok, false)
})

test("placeholder provenance or signing claims are not promoted to release acceptance", t => {
  const f = fixture(t)
  f.freeze.provenance = { status: "PASS", evidence: "placeholder" }
  f.freeze.signing = { status: "PASS", certificate: "PENDING" }
  f.save()
  const result = f.check()
  assert.equal(result.finalSource?.releaseReady, false)
  assert.equal(result.finalSource.artifactProvenance, "UNVERIFIED")
  assert.equal(result.finalSource.signing, "UNVERIFIED")
  assert.equal(result.finalSource.authenticodeException.status, "DEFERRED_WITH_EXPLICIT_HUMAN_RELEASE_EXCEPTION")
  assert.equal(result.finalSource.authenticodeException.resultIsPass, false)
  assert.equal(result.finalSource.authenticodeException.updaterSignatureWaived, false)
})

test("the Sol6 phase-session schema is consumed without turning checkpoint reuse into release authority", t => {
  const f = fixture(t)
  f.receipt.phaseSession = { schema: "codevalanche.canonical-phase-session@1", requiredPhases: GATE_PHASES.map(p => p.id), missingPhases: [], releaseAuthority: false,
    rows: GATE_PHASES.map(p => ({ phase: p.id, evidence: { kind: "reused", status: "passed", reusable: true } })) }
  f.save(); assert.equal(f.check().ok, true)
  f.receipt.phaseSession.rows[0].evidence = { kind: "executed", status: "unknown", reusable: false }
  f.save(); const fresh = f.check()
  assert.equal(fresh.ok, true, "fresh canonical execution is distinct from checkpoint reuse eligibility")
  assert.equal(fresh.finalSource.checkpointEvidence[0].status, "unknown")
  assert.equal(fresh.finalSource.releaseReady, false)
  f.receipt.phaseSession.rows[0].evidence.kind = "reused"
  f.save(); assert.equal(f.check().ok, false, "unknown evidence cannot be reused")
  f.receipt.phaseSession.rows[0].evidence = { kind: "reused", status: "passed", reusable: true }
  f.receipt.phaseSession.releaseAuthority = true
  f.save(); assert.equal(f.check().ok, false)
  f.receipt.phaseSession.releaseAuthority = false
  f.receipt.phaseSession.rows.pop()
  f.save(); assert.equal(f.check().ok, false)
})

test("a PASS label cannot hide a failed canonical process", t => {
  const f = fixture(t)
  f.receipt.phases[0].exitCode = 1
  f.save(); assert.equal(f.check().ok, false)
})

test("the publish build entrypoint consumes the final-source guard and leaves the canonical runner with its owner", () => {
  const source = readFileSync("scripts/build-codevalanche-desktop-tauri-windows.mjs", "utf8")
  assert.match(source, /guard-codevalanche-desktop-release\.mjs["'],\s*["']--final-source["']/u)
})
