import assert from "node:assert/strict"
import { test } from "node:test"
import { codevalancheStudioQueueText } from "../../app/studio/_components/codevalancheStudioQueueReason.ts"

const t = (key: string, values?: Record<string, string | number>) =>
  key.endsWith("queuedName") ? String(values?.title) : `${key.split(".").at(-1)}:${values?.names ?? ""}`
const after = (...items: [string, string?][]) => items.map(([title, state]) => ({ assignmentId: title, title, ...(state ? { state } : {}) }))

test("N34: a queued task names only the agents its reason is about", () => {
  const all = after(["A", "ready"], ["B", "failed"], ["C", "waiting"], ["D", "undelivered"])
  assert.equal(codevalancheStudioQueueText({ queueReason: "dependency_failed", after: all }, t), "queuedFailed:B")
  assert.equal(codevalancheStudioQueueText({ queueReason: "waiting_dependency", after: all }, t), "queuedDependency:C")
  assert.equal(codevalancheStudioQueueText({ queueReason: "waiting_delivery", after: all }, t), "queuedDelivery:D")
})

test("N34: with no states sent (an older app) every agent is named, as before", () => {
  assert.equal(codevalancheStudioQueueText({ queueReason: "dependency_failed", after: after(["A"], ["B"]) }, t), "queuedFailed:A, B")
})
