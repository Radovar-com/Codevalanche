import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import test from "node:test"
import { scanCodevalancheSharedUi } from "../../scripts/verify-codevalanche-shared-ui.mjs"

test("Astra129 bootstrap recovery controls conform to the canonical shared UI contract", () => {
  const root = path.resolve(import.meta.dirname, "../..")
  const contract = JSON.parse(readFileSync(path.join(root, "scripts/codevalanche-shared-ui-contract.json"), "utf8"))
  const report = scanCodevalancheSharedUi({ root, contract })
  assert.deepEqual(report.findings.filter((finding: { path: string }) => finding.path === "app/studio/_components/boot/CodevalancheStudioClientBootstrap.tsx"), [])
})
