import assert from "node:assert/strict"
import fs from "node:fs"
import { createRequire } from "node:module"
import test from "node:test"

const { assertContractStillBound } = createRequire(import.meta.url)("../../scripts/codevalanche-tauri-staged-install-contract.cjs")
const schemas = "lib/desktop/host-contract/codevalancheDesktopHostUpdateSchemas.ts"
const gate = "lib/desktop/codevalancheDesktopUpdaterVerificationGate.cjs"

test("forward response and private refusal bindings name their actual separate authorities", () => {
  const bound = assertContractStillBound().boundTo
  assert.equal(bound.updateResponses, schemas)
  assert.equal(bound.rollbackShape, gate)
})

for (const [label, owner, needle] of [
  ["signed admitted verification", schemas, 'reason: z.literal("rust_gate_admitted")'],
  ["bounded public failure", schemas, 'error: boundedError'],
  ["private refusal law", gate, "version_not_newer: 'version_anti_rollback'"],
] as const) {
  test(`a lost ${label} invariant still refuses the rehearsal binding`, t => {
    const original = fs.readFileSync
    t.mock.method(fs, "readFileSync", (file: fs.PathOrFileDescriptor, options?: Parameters<typeof fs.readFileSync>[1]) => {
      const source = Reflect.apply(original, fs, [file, options]) as string | Buffer
      if (typeof source === "string" && String(file).replace(/\\/gu, "/").endsWith(owner)) {
        assert.ok(source.includes(needle), "the fixture changes a real invariant")
        return source.replace(needle, "removed-by-binding-fixture")
      }
      return source
    })
    assert.throws(() => assertContractStillBound(), /the contract drifted/u)
  })
}
