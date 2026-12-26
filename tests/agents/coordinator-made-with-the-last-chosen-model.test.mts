import assert from "node:assert/strict"
import test from "node:test"
import { STUDIO_UI_STATE_SCHEMA_VERSION } from "../../lib/codevalanche/studio/studioUiStateDocument.ts"
import { openProjectCoordinatorConversation } from "../../app/studio/_components/codevalancheStudioOpenProjectCoordinator.ts"

/** Makes a Coordinator in a page whose own storage is empty, as after every restart. */
async function madeWith(t: import("node:test").TestContext, saved: object | null): Promise<Record<string, unknown>> {
  let created: Record<string, unknown> | null = null
  const storage = { getItem: () => null, setItem: () => {}, removeItem: () => {} }
  const before = { window: Reflect.get(globalThis, "window"), fetch: globalThis.fetch }
  t.after(() => { Object.assign(globalThis, before) })
  Object.assign(globalThis, {
    window: { localStorage: storage, sessionStorage: storage, location: { origin: "http://127.0.0.1" }, setTimeout, clearTimeout },
    fetch: async (url: string, init?: RequestInit) => {
      const path = String(url)
      if (path.endsWith("/conversations")) {
        created = JSON.parse(String(init?.body))
        return Response.json({ ok: true, conversation: { id: "coordinator" } })
      }
      if (path.endsWith("/projects")) return Response.json({ ok: true, state: {} })
      return saved ? Response.json({ ok: true, studioUiState: saved }) : Response.json({ ok: false }, { status: 503 })
    },
  })
  assert.equal(await openProjectCoordinatorConversation("w1", undefined, { knownWithout: true }), "coordinator")
  assert.ok(created)
  return created
}

const base = { schemaVersion: STUDIO_UI_STATE_SCHEMA_VERSION, tenantId: "t", userId: "u", updatedAt: "2026-12-23T10:00:00.000Z" }

test("N80: after a restart a new Coordinator is made with the model last chosen, not without one", async t => {
  assert.deepEqual(await madeWith(t, { ...base, lastModelPreference: { modelId: "claude:claude-sonnet-5-5", reasoningEffort: "high" } }),
    { coordinator: true, modelId: "claude:claude-sonnet-5-5", reasoningEffort: "high" })
})

test("N80: a choice made on an account keeps the account", async t => {
  const modelPreference = { modelChoice: { connectionId: "cvconn_00000000-0000-4000-8000-000000000001", driverId: "anthropic-cli", harnessId: "claude-code", modelId: "claude-sonnet-5-5" }, reasoningEffort: null }
  assert.deepEqual(await madeWith(t, { ...base, lastModelChoicePreference: modelPreference }), { coordinator: true, modelPreference })
})

test("a saved state that cannot be read never stops the Coordinator", async t => {
  assert.deepEqual(await madeWith(t, null), { coordinator: true })
})
