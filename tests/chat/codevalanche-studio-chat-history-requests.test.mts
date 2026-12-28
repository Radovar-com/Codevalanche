import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { registerHooks } from "node:module"
import test, { type TestContext } from "node:test"

import {
  appendStoredStudioChatLocalEntries,
  deleteStudioChatTurn,
  migrateStoredStudioChatLocalEntries,
  persistStudioChatLocalEntries,
  readStoredStudioChatLocalEntries,
} from "../../app/studio/_components/containers/studioChatLocalEntriesStorage.ts"
import type { StudioChatRunLocalEntry } from "../../app/studio/_state/studioReducer.ts"

const workspace = "work /?#% é"
const conversationA = "chat A/one"
const conversationB = "chat B?two"
const routeA = "/api/codevalanche/workspaces/work%20%2F%3F%23%25%20%C3%A9/conversations/chat%20A%2Fone/messages"
const routeB = "/api/codevalanche/workspaces/work%20%2F%3F%23%25%20%C3%A9/conversations/chat%20B%3Ftwo/messages"
const entry: StudioChatRunLocalEntry = {
  id: "local-note",
  role: "assistant",
  title: "Assistant",
  body: "Synthetic answer",
  createdAt: "2026-12-01T10:00:00Z",
  modelId: "test-model",
  runId: "fixture-run",
}
const otherEntry = { ...entry, body: "Another conversation" }
const messages = [{ ...entry }]

/** What the engine really answers: the rows it kept, or how many it removed. */
const appended = (conversationId: string) =>
  Response.json({ ok: true, messages: [{ ...entry, conversationId }] }, { status: 201 })
const removed = () => Response.json({ ok: true, removedCount: 1 })

function useStorage(t: TestContext) {
  const values = new Map<string, string>()
  const previous = Object.getOwnPropertyDescriptor(globalThis, "window")
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { localStorage: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key),
    } },
  })
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, "window", previous)
    else Reflect.deleteProperty(globalThis, "window")
  })
}

test("the history consumer contains no literal messages route", () => {
  const client = new URL("../../app/studio/_components/containers/studioChatLocalEntriesStorage.ts", import.meta.url)
  const literalPath = readFileSync(client, "utf8").match(/\/api\/[^"'\x60]*\/messages/u)?.[0]
  assert.equal(literalPath, undefined)
})

test("the two history writes use the generated path and method through the canonical door", async t => {
  const client = new URL("../../app/studio/_components/containers/studioChatLocalEntriesStorage.ts?history-contract-probe", import.meta.url)
  const generated = new URL("../../lib/generated/contracts/workspace-routes/index.ts", import.meta.url).href
  const probe = "data:text/javascript," + encodeURIComponent([
    "export { codevalancheRoutePath } from " + JSON.stringify(generated),
    "export const codevalancheWorkspaceConversationMessagesRequests = {",
    "  POST: (workspace, conversation) => ({ path: '/probe/append/' + encodeURIComponent(workspace) + '/' + encodeURIComponent(conversation), method: 'PUT' }),",
    "  DELETE: (workspace, conversation) => ({ path: '/probe/delete/' + encodeURIComponent(workspace) + '/' + encodeURIComponent(conversation), method: 'PATCH' }),",
    "}",
  ].join("\n"))
  const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      const resolved = nextResolve(specifier, context)
      return context.parentURL === client.href && resolved.url === generated
        ? { url: probe, shortCircuit: true }
        : resolved
    },
  })
  t.after(() => hook.deregister())

  const calls: unknown[] = []
  t.mock.method(globalThis, "fetch", async (path: string, init?: RequestInit) => {
    assert.ok(init?.signal instanceof AbortSignal)
    assert.equal(new Headers(init.headers).get("Content-Type"), "application/json")
    calls.push([path, init.method, JSON.parse(init.body as string)])
    return calls.length === 1 ? appended(conversationA) : removed()
  })
  const history: typeof import("../../app/studio/_components/containers/studioChatLocalEntriesStorage.ts") = await import(client.href)
  assert.equal(await history.persistStudioChatLocalEntries(workspace, conversationA, [entry]), true)
  assert.equal(await history.deleteStudioChatTurn(workspace, conversationB, "old-turn"), true)
  const encodedWorkspace = "work%20%2F%3F%23%25%20%C3%A9"
  assert.deepEqual(calls, [
    ["/probe/append/" + encodedWorkspace + "/chat%20A%2Fone", "PUT", { messages }],
    ["/probe/delete/" + encodedWorkspace + "/chat%20B%3Ftwo", "PATCH", { runId: "old-turn" }],
  ])
})

test("reopening retries only the pending conversation and clears it after acceptance", async t => {
  useStorage(t)
  appendStoredStudioChatLocalEntries(workspace, conversationB, [otherEntry])
  const calls: unknown[] = []
  t.mock.method(globalThis, "fetch", async (path: string, init?: RequestInit) => {
    calls.push([path, init?.method, JSON.parse(init?.body as string)])
    if (calls.length === 1) throw new TypeError("synthetic disconnect")
    return calls.length === 2 ? appended(conversationA) : new Response(null, { status: 403 })
  })

  assert.equal(await persistStudioChatLocalEntries(workspace, conversationA, [entry]), false)
  const pending = readStoredStudioChatLocalEntries(workspace, conversationA)
  assert.deepEqual(pending.map(({ id, body }) => [id, body]), [[entry.id, entry.body]])
  await migrateStoredStudioChatLocalEntries(workspace, conversationA, pending)
  await migrateStoredStudioChatLocalEntries(workspace, conversationA, pending)
  assert.deepEqual(readStoredStudioChatLocalEntries(workspace, conversationA), [])
  assert.deepEqual(readStoredStudioChatLocalEntries(workspace, conversationB).map(row => row.body), [otherEntry.body])
  assert.equal(await deleteStudioChatTurn(workspace, conversationB, "old-turn"), false)
  assert.deepEqual(calls, [
    [routeA, "POST", { messages }],
    [routeA, "POST", { messages }],
    [routeB, "DELETE", { runId: "old-turn" }],
  ])
})

for (const { method, request } of [
  { method: "POST", request: () => persistStudioChatLocalEntries(workspace, conversationA, [entry]) },
  { method: "DELETE", request: () => deleteStudioChatTurn(workspace, conversationA, "old-turn") },
]) {
  test("history " + method + " retains the five-minute write timeout", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] })
    let signal: AbortSignal | undefined
    t.mock.method(globalThis, "fetch", async (path: string, init?: RequestInit) => {
      assert.equal(path, routeA)
      assert.equal(init?.method, method)
      const current = init?.signal
      assert.ok(current)
      signal = current
      return await new Promise<Response>((_resolve, reject) => {
        current.addEventListener("abort", () => reject(current.reason), { once: true })
      })
    })
    const pending = request()
    t.mock.timers.tick(299_999)
    assert.equal(signal?.aborted, false)
    t.mock.timers.tick(1)
    assert.equal(await pending, false)
    assert.equal(signal?.reason.code, "native_request_timeout")
    assert.equal(signal?.reason.timeoutMs, 300_000)
  })
}
