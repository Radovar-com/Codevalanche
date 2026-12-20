import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import test from "node:test"
import ts from "typescript"

import * as live from "../../app/studio/_components/containers/agentChatWatchedRunLive.ts"

// P09 P5: the watch of a run ends on the engine's verdict in the read, never on
// lifecycle events seen in a page of the journal.
const isComplete = (live as Record<string, unknown>).isAgentChatWatchedRunReadComplete as
  ((result: { ok: boolean; nativeRunStatus?: string }) => boolean) | undefined

test("a read with no terminal event but a terminal engine verdict completes the watch", () => {
  assert.equal(typeof isComplete, "function", "the watched read exposes its completion rule")
  assert.equal(isComplete!({ ok: true, nativeRunStatus: "cancelled" }), true)
  assert.equal(isComplete!({ ok: true, nativeRunStatus: "finished" }), true)
  assert.equal(isComplete!({ ok: true, nativeRunStatus: "failed" }), true)
})

test("a page holding run.cancelled while the engine still says cancel_requested does not complete the watch", () => {
  assert.equal(typeof isComplete, "function", "the watched read exposes its completion rule")
  assert.equal(isComplete!({ ok: true, nativeRunStatus: "cancel_requested" }), false)
  assert.equal(isComplete!({ ok: true, nativeRunStatus: "running" }), false)
  assert.equal(isComplete!({ ok: true }), false, "a read without the engine's verdict does not complete the watch")
  assert.equal(isComplete!({ ok: false, nativeRunStatus: "cancelled" }), false, "a refused read does not complete the watch")
})

test("the run observation marks completion from the read's verdict, not from drawn events", () => {
  const file = path.join(import.meta.dirname, "..", "..", "app", "studio", "_components", "containers", "useAgentChatRunObservation.ts")
  const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  let drawer = ""
  ;(function find(node: ts.Node) {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === "drawWatchedRunEvents" && node.initializer) {
      drawer = node.initializer.getText(source)
    }
    ts.forEachChild(node, find)
  })(source)
  assert.ok(drawer, "the poll still draws watched events")
  assert.doesNotMatch(drawer, /completedWatchedRunRef/u, "drawing events does not decide that the run ended")
  assert.doesNotMatch(drawer, /run\.(?:finished|failed|cancelled)/u, "no lifecycle event kind decides completion")
  assert.match(source.getFullText(), /isAgentChatWatchedRunReadComplete\(result\)/u, "the read's verdict decides completion")
})
