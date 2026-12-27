import assert from "node:assert/strict"
import fs from "node:fs"
import test from "node:test"

import ts from "typescript"

import { PROJECT_LEDGER_COORDINATION_CODES } from "../../lib/generated/contracts/wire-constants/wire-constants.ts"

/** The real filter of the activity panel, lifted out of its component file. */
function loadFilter() {
  const file = fs.readFileSync(new URL("../../app/studio/_components/CodevalancheStudioAgentActivityLedger.tsx", import.meta.url), "utf8")
  const source = ts.createSourceFile("ledger.tsx", file, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const names = new Set(["filterAgentActivityLedgerEntries", "hasLedgerHunkSnapshot", "isCoordinationActivityLedgerEntry"])
  const functions = source.statements
    .filter((node) => ts.isFunctionDeclaration(node) && node.name && names.has(node.name.text))
    .map((node) => node.getText(source).replace(/^export /, ""))
  assert.equal(functions.length, names.size)
  const js = ts.transpileModule(functions.join("\n"), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } }).outputText
  return new Function(`${js}; return { filter: filterAgentActivityLedgerEntries, coordination: isCoordinationActivityLedgerEntry }`)() as {
    filter: (entries: readonly object[], filter: string) => { id: string }[]
    coordination: (entry: object) => boolean
  }
}

test("the activity filters follow the engine's code, whatever its English titles say", () => {
  const { filter, coordination } = loadFilter()
  const [advisory, recovery] = PROJECT_LEDGER_COORDINATION_CODES
  const entries = [
    { id: "changed", title: "A title reworded in the engine", coordination: advisory },
    { id: "choice", title: "Another reworded title", coordination: recovery },
    { id: "save", title: "Recovery: notes.md" },
  ]
  const ids = (name: string) => filter(entries, name).map((entry) => entry.id)
  assert.deepEqual(ids("coordination"), ["changed"])
  assert.deepEqual(ids("recovery"), ["choice"])
  assert.deepEqual(ids("all"), ["changed", "choice", "save"])
  assert.deepEqual(entries.map(coordination), [true, true, false])
})
