import "../_helpers/declareTestRuntime.mts"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import test, { mock } from "node:test"
import { createCodevalancheStageObservations } from "../../lib/runtime/codevalancheStageObservations.ts"

type KernelInput = Parameters<typeof import("../../lib/desktop/codevalancheNativeKernelHostPool.ts").requestFromKernelHost>[0]
let now = 0, requests = 0, reads = 0, refuse = false
mock.module("../../lib/desktop/codevalancheNativeKernelHostPool.ts", { namedExports: {
  requestFromKernelHost: async (input: KernelInput) => {
    assert.equal(input.request.type, "indexConversationSearch")
    if (input.request.type !== "indexConversationSearch") throw new Error("unexpected request")
    assert.deepEqual(input.capabilities, ["index_read"])
    assert.equal(input.timeoutMs, 60_000)
    requests += 1
    now += 4
    if (refuse) throw new Error("synthetic private transport detail")
    const message = input.request.messages[0]
    return { result: "conversationSearch", results: message ? [{ conversationId: message.conversationId, messageId: message.id,
      role: message.role, createdAt: message.createdAt, snippet: "needle", snippetMatchStart: 0, snippetMatchLength: 6 }] : [],
      totalMatches: message ? 1 : 0, nextOffset: null }
  },
} })
mock.module("../../lib/codevalanche/workspace/workspaceStore.ts", { namedExports: { getCodevalancheWorkspace: async (id: string) => ({ id, rootDir: "fixture-root" }) } })
mock.module("../../lib/codevalanche/workspace/workspaceConversationSearchIndex.ts", { namedExports: {
  readConversationSearchIndexPage: async (input: { workspaceId: string }) => {
    assert.equal(input.workspaceId, "fixture-workspace")
    reads += 1
    now += 2
    return { messages: [], totalMatches: 0 }
  },
} })
const search = await import("../_helpers/workspaceConversationSearch.ts")
const messages: Parameters<typeof search.searchConversationMessagesWithHost>[0]["messages"] = [{ id: "message", conversationId: "conversation", role: "user",
  createdAt: "2026-10-15T00:00:00.000Z", title: "private fixture title", body: "needle private fixture body" }]
const observe = () => createCodevalancheStageObservations({ identity: { variant: "search-fixture", nodeVersion: process.version },
  clock: () => ({ at: new Date(now).toISOString(), monotonicMs: now }) })

test("conversation search observations separate materialization, roundtrip and reply without changing the page", async () => {
  now = 0; requests = 0; refuse = false
  const observer = observe()
  const input = { hostPath: "fixture-host", messages, query: "needle", offset: 0, limit: 5 }
  const plain = await search.searchConversationMessagesWithHost(input)
  const measured = await search.searchConversationMessagesWithHost({ ...input, observations: observer })
  assert.deepEqual(measured, plain)
  assert.equal(requests, 2, "observing must not reissue a native request")
  const receipt = observer.finish("passed")
  for (const name of ["search:host-page", "search:materialize-wire", "search:transport-native", "search:validate-reply"]) {
    assert.ok(receipt.stages.some((stage) => stage.name === name), name)
  }
  assert.equal(receipt.stages.find((stage) => stage.name === "search:materialize-wire")?.itemCount, 1)
  assert.equal(JSON.stringify(receipt).includes("private fixture"), false)
})

test("public conversation search exposes read and end-to-end wall with measured empty input", async () => {
  now = 0; requests = 0; reads = 0; refuse = false
  const observer = observe()
  const scratch = mkdtempSync(path.join(os.tmpdir(), "cv-a12-search-observation-"))
  try {
    const host = path.join(scratch, "synthetic-host.exe")
    writeFileSync(host, "not an executable; RPC port is controlled")
    const page = await search.searchWorkspaceConversationMessages({ workspaceId: "fixture-workspace", query: "sensitive-no-match",
      env: { NODE_ENV: "test", CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH: host }, observations: observer })
    assert.deepEqual(page, { results: [], nextCursor: null, totalMatches: 0 })
    assert.equal(reads, 1)
    assert.equal(requests, 1)
    const receipt = observer.finish("passed")
    assert.ok(receipt.stages.some((stage) => stage.name === "search:end-to-end"))
    assert.equal(receipt.stages.find((stage) => stage.name === "search:read-decode")?.itemCount, 0)
    assert.equal(JSON.stringify(receipt).includes("sensitive-no-match"), false)
  } finally { rmSync(scratch, { recursive: true, force: true }) }
})

test("refused native search stays failed and does not copy transport content into observations", async () => {
  now = 0; requests = 0; refuse = true
  const observer = observe()
  try {
    await assert.rejects(search.searchConversationMessagesWithHost({ hostPath: "fixture-host", messages, query: "needle", offset: 0, limit: 5, observations: observer }), /Rust conversation search refused/)
    const receipt = observer.finish("failed")
    assert.equal(receipt.outcome, "failed")
    assert.equal(receipt.stages.find((stage) => stage.name === "search:transport-native")?.status, "failed")
    assert.equal(JSON.stringify(receipt).includes("synthetic private transport detail"), false)
  } finally { refuse = false }
})

test("chunked observed search preserves the existing merge order and request count", async () => {
  now = 0; requests = 0; refuse = false
  const observer = observe()
  const first = messages[0]
  assert.ok(first)
  const expanded = [first, { ...first, id: "message-b", createdAt: "2026-10-15T00:00:01.000Z" }, { ...first, id: "message-c", createdAt: "2026-10-15T00:00:02.000Z" }]
  const page = await search.searchConversationMessagesWithHost({ hostPath: "fixture-host", messages: expanded, query: "needle", offset: 0, limit: 3, chunkSize: 1, observations: observer })
  assert.deepEqual(page.results.map((hit) => hit.messageId), ["message-c", "message-b", "message"])
  assert.equal(page.totalMatches, 3)
  assert.equal(page.nextCursor, null)
  assert.equal(requests, 3)
  const receipt = observer.finish("passed")
  assert.ok(receipt.stages.some((stage) => stage.name === "search:merge-sort"))
  assert.equal(receipt.totalWallMs, 12)
  assert.equal(receipt.measuredWallMs, 12)
})

test("malformed cursor observation refuses before either external reader or native port", async () => {
  now = 0; requests = 0; reads = 0; refuse = false
  const observer = observe()
  for (const cursor of ["%%%not-base64%%%", Buffer.from("garbage").toString("base64"), Buffer.from("wcs1:-1").toString("base64"),
    Buffer.from("wcs1:1.5").toString("base64"), Buffer.from("wcs1:007").toString("base64"), Buffer.from("wcs2:0").toString("base64")]) {
    await assert.rejects(search.searchWorkspaceConversationMessages({ workspaceId: "fixture-workspace", query: "unused", cursor, observations: observer }), search.CodevalancheWorkspaceConversationSearchCursorError)
  }
  assert.equal(reads, 0)
  assert.equal(requests, 0)
  assert.equal(observer.finish("failed").outcome, "failed")
})
