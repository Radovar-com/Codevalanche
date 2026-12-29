import assert from "node:assert/strict"
import test from "node:test"
import { startCodevalancheWorkspaceBrowserPreviewSession, waitForCodevalancheWorkspaceBrowserPreviewReady } from "../../app/studio/_components/containers/codevalancheWorkspaceBrowserPreviewClient.ts"
import { codevalancheWorkspacePreviewRequests } from "../../lib/generated/contracts/workspace-routes/index.ts"
import { buildCodevalancheStudioPreviewStartApproval } from "../../lib/codevalanche/studio/codevalancheStudioTechnicalApprovals.ts"

const workspaceId = "project"
const session = {
  workspaceId, status: "running", url: "http://127.0.0.1:3401", port: 3401, pid: null,
  logPath: "preview.log", startedAt: null, updatedAt: "2026-11-07T20:00:00.000Z", error: null,
  diagnostics: [{ code: "future", detail: "fixture" }],
}
const good = { ok: true, workspaceId, session }
const start = () => startCodevalancheWorkspaceBrowserPreviewSession(workspaceId,
  new AbortController().signal, buildCodevalancheStudioPreviewStartApproval({ workspaceId }))

for (const [label, body] of Object.entries({
  confirmation: { ...good, ok: false, error: "Preview was refused." },
  status: { ...good, session: { ...session, status: "future" } },
  shape: { ...good, session: { ...session, url: 3 } },
  owner: { ...good, workspaceId: "other" },
  nested: { ...good, session: { ...session, workspaceId: "other" } },
})) test("preview start refuses inconsistent " + label, async t => {
  t.mock.method(globalThis, "fetch", async () => Response.json(body))
  await assert.rejects(start(), { name: "CodevalancheStudioServerRefusalError" })
})

test("preview start preserves new session diagnostics and a legacy missing workspace echo", async t => {
  t.mock.method(globalThis, "fetch", async () => Response.json({ ok: true, session }))
  assert.deepEqual(await start(), session)
})

test("preview start preserves an unfamiliar server explanation", async t => {
  t.mock.method(globalThis, "fetch", async () => Response.json({ ok: false, error: "A new reason." }, { status: 409 }))
  await assert.rejects(start(), { message: "A new reason." })
})

test("preview poll cannot promote a different project's session to ready", async t => {
  const prior = Object.getOwnPropertyDescriptor(globalThis, "window")
  t.after(() => {
    if (prior) Object.defineProperty(globalThis, "window", prior)
    else Reflect.deleteProperty(globalThis, "window")
  })
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: Object.assign(new EventTarget(), {
      setTimeout(callback: () => void) { queueMicrotask(callback); return 1 },
      clearTimeout() {},
    }),
  })
  const requests: string[] = []
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    // The test window can also trigger a localization read.
    if (url !== codevalancheWorkspacePreviewRequests.GET(workspaceId).path) return new Response(null, { status: 404 })
    requests.push(init?.method ?? "GET")
    return Response.json({ ...good, session: { ...session, workspaceId: "other" } })
  })
  const seen: string[] = []
  await assert.rejects(waitForCodevalancheWorkspaceBrowserPreviewReady({
    workspaceId, initialSession: { ...session, status: "starting", url: null },
    signal: new AbortController().signal, onSession: value => { seen.push(value.workspaceId) },
  }), { code: "preview_read_session_failed" })
  assert.deepEqual(seen, [workspaceId])
  assert.deepEqual(requests, ["GET"])
})
