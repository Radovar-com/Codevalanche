import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import * as selection from "../app/studio/_components/containers/agentChatNativeDefaultSelection.ts"

// Owner, 30 Oct 2026: the Projects coordinator ran on codex:gpt-6-luna while its
// composer said "Choose an account, a model and an agent ... then send again".
const a = "63f2ebec1c63e09a1fc10d73f9a2d71c"
const listed = { connectionId: a, driverId: "codex", harnessId: "codex", modelId: "gpt-6-luna", options: { nativeSourceRef: "ns1_" + "a".repeat(64) } }
const entry = { connectionId: a, label: "Own account", driverId: "codex", harnessId: "codex",
  modelSelection: { kind: "agent_default", availability: "available", choice: { kind: "agent_default", connectionId: a, driverId: "codex", harnessId: "codex" }, effectiveModelId: null },
  modelReferences: [{ modelId: "codex:gpt-6-luna", label: "GPT-6-Luna", source: "native", scope: "connection", choice: listed }] }
// The conversation's own binding: same account, harness and model, without the
// inventory row's native source options.
const captured = { connectionId: a, driverId: "codex", harnessId: "codex", modelId: "gpt-6-luna" } as never
const option = (modelChoice: object) => ({ id: "codex:gpt-6-luna", label: "GPT-6-Luna", modelChoice }) as never

test("a captured exact choice the catalog resolves runnable on the same binding is available", () => {
  const inventory = { entries: [entry] } as never
  assert.equal(selection.isAgentChatRunChoiceAvailable(captured, inventory), false)
  assert.equal(selection.isAgentChatSelectedRunChoiceAvailable({ choice: captured, inventory, resolved: { runnable: true, option: option(captured) } }), true)
  assert.equal(selection.isAgentChatSelectedRunChoiceAvailable({ choice: captured, inventory: null, resolved: { runnable: true, option: option(captured) } }), true)
})

test("the catalog door never borrows another account, another model, or a refused row", () => {
  const inventory = { entries: [entry] } as never
  const other = { connectionId: "b".repeat(32), driverId: "codex", harnessId: "codex", modelId: "gpt-6-luna" }
  assert.equal(selection.isAgentChatSelectedRunChoiceAvailable({ choice: captured, inventory, resolved: { runnable: true, option: option(other) } }), false)
  assert.equal(selection.isAgentChatSelectedRunChoiceAvailable({ choice: captured, inventory, resolved: { runnable: true, option: option({ ...other, connectionId: a, modelId: "gpt-6" }) } }), false)
  assert.equal(selection.isAgentChatSelectedRunChoiceAvailable({ choice: captured, inventory, resolved: { runnable: false, option: option(captured) } }), false)
  assert.equal(selection.isAgentChatSelectedRunChoiceAvailable({ choice: captured, inventory, resolved: { runnable: true, option: null } }), false)
  const automatic = { kind: "agent_default", connectionId: "c".repeat(32), driverId: "codex", harnessId: "codex" } as never
  assert.equal(selection.isAgentChatSelectedRunChoiceAvailable({ choice: automatic, inventory, resolved: { runnable: true, option: option(captured) } }), false)
})

test("a working run's composer shows no model refusal; the idle one still does", () => {
  const panel = readFileSync(new URL("../app/studio/_components/CodevalancheStudioChatPanel.tsx", import.meta.url), "utf8")
  assert.match(panel, /const visibleComposerModelReason = input\.isRunningAgent \? null : composerModelReason/u)
  assert.match(panel, /selectedModelReason: visibleComposerModelReason,/u)
  assert.match(panel, /isAgentChatSelectedRunChoiceAvailable\(\{ choice: input\.selectedChatRunModelChoice,/u)
})
