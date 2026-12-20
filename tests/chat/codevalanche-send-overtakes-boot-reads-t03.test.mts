/**
 * Probe T03 (1.1.85.2): a Send's words go ahead of the reads a reloaded page queues.
 *
 * Diag t03b-all: a conversation opened again issued about forty reads in its first 300 ms; the
 * WebView served its six loopback connections first come, first served, so the reads started
 * 100-160 ms after they were made and the Send's draft write, made at the click, had no answer
 * 309 ms later, when the app was killed. Reads that name no priority are now `low`; the draft
 * write and the run start say `high`; reads that name a priority keep it.
 */
import "../_helpers/codevalancheTestSandboxIsolate.mts"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import test from "node:test"

const root = path.resolve(import.meta.dirname, "../..")
const seen: Array<{ url: string; method: string; priority: unknown }> = []
const originalFetch = globalThis.fetch
globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
  seen.push({ url: String(input), method: (init?.method ?? "GET").toUpperCase(), priority: init?.priority })
  return new Response(JSON.stringify({ ok: true, composerDrafts: {} }), { status: 200, headers: { "content-type": "application/json" } })
}) as typeof fetch
test.after(() => { globalThis.fetch = originalFetch })

const route = await import("../../lib/client-runtime/codevalancheRouteRequest.ts")
const studio = await import("../../lib/client-runtime/studioRequest.ts")

test("the route door: a read without a priority waits, a change and a named priority do not", async () => {
  seen.length = 0
  await route.requestCodevalancheRoute("/api/codevalanche/workspaces")
  await route.requestCodevalancheRoute("/api/codevalanche/x", { method: "HEAD" })
  await route.requestCodevalancheRoute("/api/codevalanche-desktop/permissions", { priority: "high" })
  await route.requestCodevalancheRoute("/api/codevalanche/workspaces/w/studio-ui-state", { method: "PATCH", body: "{}" })
  await route.codevalancheRouteFetchWithin(1_000)("/api/codevalanche/workspaces/w/git")
  assert.deepEqual(seen.map(r => [r.method, r.priority]), [["GET", "low"], ["HEAD", "low"], ["GET", "high"], ["PATCH", undefined], ["GET", "low"]])
})

test("studioRequest and studioFetch follow the same rule", async () => {
  seen.length = 0
  await studio.studioRequest("/api/codevalanche/studio-ui-state")
  await studio.studioRequest("/api/codevalanche/studio-ui-state", { method: "PATCH", json: {} })
  await studio.studioRequest("/api/codevalanche/a", { priority: "high" })
  await studio.studioFetch("/api/codevalanche/b")
  await studio.studioFetch("/api/codevalanche/c", { method: "POST", body: "{}" })
  assert.deepEqual(seen.map(r => [r.method, r.priority]), [["GET", "low"], ["PATCH", undefined], ["GET", "high"], ["GET", "low"], ["POST", undefined]])
})

test("the Send's draft write leaves with high priority", async () => {
  ;(globalThis as unknown as { window: unknown }).window ??= { dispatchEvent: () => true, addEventListener: () => {}, removeEventListener: () => {} }
  const client = await import("../../app/studio/_components/containers/studioDurableUiStateClient.ts")
  seen.length = 0
  client.saveStudioWorkspaceComposerDraft({ workspaceId: "cws_t03", conversationId: "cwc_t03", immediate: true,
    draft: client.toStudioUiComposerDraft({ body: "T03-A: reply", modelId: "m", updatedAt: new Date().toISOString() }) })
  await new Promise(resolve => setImmediate(resolve))
  const write = seen.find(r => r.method === "PATCH")
  assert.equal(write?.priority, "high")
})

test("the Send's run start asks for high priority", () => {
  const source = readFileSync(path.join(root, "lib/agent/codevalancheAgentProtocolClient.ts"), "utf8")
  const builder = source.slice(source.indexOf("export function buildCodevalancheAgentStudioSend("))
  assert.match(builder.slice(0, builder.indexOf("\n}\n")), /priority: "high" as const/u)
})
