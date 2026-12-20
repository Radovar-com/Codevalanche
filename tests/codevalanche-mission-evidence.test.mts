import assert from "node:assert/strict"
import test from "node:test"
import { codevalancheStudioEvidence } from "../app/studio/_components/codevalancheStudioEvidenceModel.ts"
import { CODEVALANCHE_STUDIO_COORDINATOR_LOCALE_KEYS as keys } from "../lib/localization/codevalancheStudioCoordinatorLocaleKeys.ts"

const t = (key: string) => key
const candidateCommit = "29cd".repeat(10)
const targetSha = "8127".repeat(10)
const evidence = { kind: "command", candidateCommit, targetSha, exitCode: 0,
  testChanges: { removed: ["old.spec.ts"], disabled: ["new.spec.ts"] } } as const
const check = { outcome: "passed", tests: 1, round: 1, note: null, evidence } as const

test("the checked revision and warning paths survive invalidation, with the old success withdrawn", () => {
  for (const verification of ["passed", "stale"] as const) {
    const view = codevalancheStudioEvidence({ ...check, verification, staleReason: "candidate_changed" }, t)!
    assert.equal(view.kind, verification === "passed" ? "command" : "stale")
    const rows = Object.fromEntries(view.rows.map(r => [r.id, r.value]))
    assert.equal(rows.revision, candidateCommit.slice(0, 12))
    assert.equal(rows.base, targetSha.slice(0, 12))
    assert.equal(rows.removed, "old.spec.ts")
    assert.equal(rows.disabled, "new.spec.ts")
    assert.equal(view.testWarning, true)
    if (verification === "stale") assert.ok(String(view.line.values?.reason).endsWith("candidate_changed"))
  }
})

test("no fabricated revision or warning on a legacy receipt, protected edit or pending retry", () => {
  for (const row of [
    { ...check, verification: "passed_legacy" },
    { ...check, verification: "stale", rerunning: true },
    { ...check, evidence: { kind: "read", changedTests: ["tests/fixture"] as string[], candidateCommit: "invalid" } },
  ] as const) {
    const view = codevalancheStudioEvidence(row, t)!
    assert.ok(!view.testWarning)
    assert.ok(!view.rows.some(r => r.id === "revision"))
  }
})

test("a folder check identifies the observed file version without assuming a Git commit", () => {
  const files = [{ path: "one.txt", sha256: "a7".repeat(32) }, { path: "two.txt" }]
  const view = codevalancheStudioEvidence({ ...check, evidence: { kind: "read", files } }, t)!
  assert.equal(view.rows.find(row => row.id === "files")?.value, "one.txt · SHA-256 a7a7a7a7a7a7\ntwo.txt")
})

test("the coordinator has the test warnings and Git version labels in all 17 languages", async () => {
  for (const locale of "ar de en es fr hi id it ja ko ptBR ro ru tr vi zhHans zhHant".split(" ")) {
    const [messages] = Object.values<Record<string, string>>(await import(`../lib/localization/bundles/${locale}Coordinator.ts`))
    for (const name of ["row.revision", "row.base", "row.removed", "row.disabled", "testWarning"]) {
      const key = "studio.coordinator.evidence." + name
      assert.ok(keys.some(item => item === key) && messages[key]?.trim(), locale + " " + key)
    }
  }
})
