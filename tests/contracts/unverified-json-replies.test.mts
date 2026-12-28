import assert from "node:assert/strict"
import test from "node:test"
import { readWebDisplayOptions } from "../../app/account/webDisplayOptions.ts"
import { readEmbeddedBrowserCommands } from "../../app/studio/_components/embeddedBrowserCommands.ts"
import { readGithubTaskPosted, readGithubTaskReply } from "../../app/studio/_components/githubTaskReplies.ts"

const url = "https://github.com/octo/repo/issues/7"
const target = { repository: "octo/repo", kind: "issue", number: 7, url }
const task = { target, title: "Test", context: "text", truncated: false, unavailableFiles: [] }

test("sign-in options: unreadable answers offer nothing, and one odd name hides only itself", () => {
  for (const value of [null, [], "text", { signup: "true", enabledBrokers: "google" }]) {
    assert.deepEqual(readWebDisplayOptions(value), { signup: false, enabledBrokers: [] })
  }
  assert.deepEqual(readWebDisplayOptions({ signup: true, enabledBrokers: ["google", 7], later: 1 }), { signup: true, enabledBrokers: ["google"] })
})

test("a GitHub task is shown only when it can be read whole, and a reason is kept as sent", () => {
  assert.deepEqual(readGithubTaskReply({ ok: true, task: { ...task, later: 1 }, later: 1 }), { task })
  assert.deepEqual(readGithubTaskReply({ ok: false, code: "a_new_reason" }), { task: null, code: "a_new_reason" })
  for (const value of [null, [], { ok: true }, { ok: "true", task }, { ok: true, task: { ...task, context: 7 } },
    { ok: true, task: { ...task, target: { ...target, url: "https://example.com/octo/repo/issues/7" } } }]) {
    assert.deepEqual(readGithubTaskReply(value), { task: null, code: "" })
  }
  assert.deepEqual(readGithubTaskReply({ ok: true, task: { ...task, truncated: undefined, unavailableFiles: ["a.ts", null] } }),
    { task: { ...task, unavailableFiles: ["a.ts"] } })
})

test("a comment counts as posted only on a plain yes", () => {
  assert.equal(readGithubTaskPosted({ ok: true, later: 1 }), true)
  for (const value of [null, [], {}, { ok: "true" }, { ok: 1 }, { ok: false, code: "refused" }]) assert.equal(readGithubTaskPosted(value), false)
})

test("browser work: a row that cannot be answered is left out alone, the rest is still served", () => {
  const row = { id: "c1", workspaceId: "w1", runId: "r1", request: { action: "open", url: "https://example.com" } }
  assert.deepEqual(readEmbeddedBrowserCommands({ ok: true, commands: [null, { id: 7, workspaceId: "w1" }, row, { id: "c2", workspaceId: "w1", runId: null, request: { action: "later" } }] }),
    [row, { id: "c2", workspaceId: "w1", request: { action: "later" } }])
  // Still answered, with an error, instead of leaving the run waiting.
  assert.deepEqual(readEmbeddedBrowserCommands({ commands: [{ ...row, request: "open" }] }), [{ id: "c1", workspaceId: "w1", runId: "r1" }])
  for (const value of [null, [], { commands: "none" }]) assert.deepEqual(readEmbeddedBrowserCommands(value), [])
})
