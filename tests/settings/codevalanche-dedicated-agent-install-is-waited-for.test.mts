import assert from "node:assert/strict"
import test from "node:test"
import { aiConnectionsAcpSetupInit } from "../../app/studio/settings/_components/aiConnectionsAcpSetupFlow.ts"
import { codevalancheRouteFetch } from "../../lib/client-runtime/codevalancheRouteRequest.ts"

const request = { requestId: "11111111-1111-4111-8111-111111111111", label: "Agent" }

test("a dedicated agent's large download is waited for, and a registry setup keeps the five minutes", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  let answer = (_response: Response) => {}
  t.mock.method(globalThis, "fetch", (_url: unknown, init?: RequestInit) => new Promise<Response>((resolve, reject) => {
    init?.signal?.addEventListener("abort", () => reject(init.signal!.reason))
    answer = resolve
  }))
  const slow = codevalancheRouteFetch("/setup", aiConnectionsAcpSetupInit({ ...request, kind: "dedicated", agentId: "antigravity" }))
  t.mock.timers.tick(20 * 60_000)
  answer(Response.json({ ok: true }))
  assert.equal((await slow).ok, true)

  const registry = codevalancheRouteFetch("/setup", aiConnectionsAcpSetupInit({ ...request, kind: "registry", agentId: "example" }))
  t.mock.timers.tick(5 * 60_000)
  await assert.rejects(registry)
})
