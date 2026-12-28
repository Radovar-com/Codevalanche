import assert from "node:assert/strict"
import test from "node:test"
import { readCodevalancheLimitsUsageAnswer } from "../../lib/desktop/limits/index.ts"
import { readCodevalancheDesktopLocalAiReply } from "../../lib/ui/settings/codevalancheDesktopLocalAiReply.ts"
import { readBootstrapProjects } from "../../lib/generated/contracts/workspace-routes/project-reads.ts"
import { readBootstrapSavedSelection, readBootstrapSubject } from "../../app/studio/_components/boot/codevalancheStudioBootstrapReplies.ts"
import { readCodevalancheRunsARestartWouldStop } from "../../app/studio/_components/codevalancheStudioRestartGateModel.ts"

test("a usage answer keeps its readable parts and an answer that is no object is no answer", () => {
  for (const body of [null, "x", 3, []]) assert.equal(readCodevalancheLimitsUsageAnswer(body), null)
  const answer = readCodevalancheLimitsUsageAnswer({ providers: { codex: { rateLimitWindows: [] } }, connections: { a: { x: 1 }, b: 7 }, local: 3, codexResetCredits: [] })
  assert.deepEqual(answer?.providers, { codex: { rateLimitWindows: [] } })
  assert.deepEqual(answer?.connections, { a: { x: 1 }, b: undefined })
  assert.equal(answer?.local, undefined)
  assert.equal(answer?.codexResetCredits, undefined)
})

test("a local model reply never takes an unreadable acknowledgement for a refusal or a yes", () => {
  assert.equal(readCodevalancheDesktopLocalAiReply(null).ok, undefined)
  assert.equal(readCodevalancheDesktopLocalAiReply({ ok: "true" }).ok, undefined)
  assert.equal(readCodevalancheDesktopLocalAiReply({ ok: false }).ok, false)
  // An older engine's action may carry only its verdict.
  assert.equal(readCodevalancheDesktopLocalAiReply({ ok: true, action: { ok: false } }).action?.ok, false)
})

test("one unreadable local model row hides only itself; a wholly unreadable part leaves the screen as it was", () => {
  const job = { id: "j", modelId: "m", status: "running", percent: 3 }
  const reply = readCodevalancheDesktopLocalAiReply({ ok: true, jobs: [job, null, { id: 4 }], availability: [1], legacyStores: [], runtime: "ready", status: { catalog: {} } })
  assert.deepEqual(reply.jobs, [job])
  assert.equal(reply.availability, undefined)
  assert.deepEqual(reply.legacyStores, [])
  assert.equal(reply.runtime, undefined)
  assert.equal(reply.status, undefined)
})

test("the window starts with the projects it can read, and refuses a list it cannot", () => {
  const good = { id: "a", name: "A" }
  assert.deepEqual(readBootstrapProjects({ ok: true, workspaces: [good, { id: 3 }] }), { listed: [good], unavailable: [] })
  assert.deepEqual(readBootstrapProjects({ ok: true, workspaces: [] }), { listed: [], unavailable: [] })
  assert.equal(readBootstrapProjects({ ok: true, workspaces: [{ id: 3 }] }), null)
  assert.equal(readBootstrapProjects({ ok: true }), null)
  assert.equal(readBootstrapSubject({ session: { tenantId: "t", userId: " " } }), null)
  assert.deepEqual(readBootstrapSavedSelection({ configured: true, plan: { session: { project: { workspaceId: 3 }, conversationId: "c" } } }), { workspaceId: undefined, conversationId: "c" })
})

test("a running row that cannot be read makes the restart ask first", async () => {
  const ask = (runs: unknown) => readCodevalancheRunsARestartWouldStop({ fetchImpl: (async () => Response.json({ ok: true, runs })) as typeof fetch })
  assert.deepEqual(await ask([]), { known: true, count: 0 })
  assert.deepEqual(await ask([{ liveness: "live", status: "running" }]), { known: true, count: 1 })
  assert.deepEqual(await ask([{ liveness: "live" }]), { known: false })
})
