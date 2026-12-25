import assert from "node:assert/strict"
import test from "node:test"
import { createCodevalancheStudioHub, CodevalancheStudioNewHubError, type CodevalancheStudioNewHubRequest } from "../../app/studio/_components/codevalancheStudioNewHub.ts"

const repository: CodevalancheStudioNewHubRequest = {
  name: "big", goal: "", icon: null, coordinator: false, startRequestId: "csr_big_clone_0001",
  context: { kind: "repository", source: "octo/big", destinationParent: "/work", pickerProof: "proof" },
}
/** A route that answers when told, and fails as `fetch` does when it is stopped. */
function route() {
  let answer = (_name: string) => {}
  const calls: (RequestInit & { timeoutMs?: number | null })[] = []
  const ask = ((_url: string, init: RequestInit) => new Promise<Response>((resolve, reject) => {
    calls.push(init)
    init.signal?.addEventListener("abort", () => reject(init.signal!.reason))
    answer = name => resolve(Response.json({ ok: true, workspace: { id: "cws_big", name } }))
  })) as typeof fetch
  return { ask, calls, answer: (name: string) => answer(name) }
}

test("a clone of a large repository is waited for past thirty seconds", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const { ask, calls, answer } = route()
  const created = createCodevalancheStudioHub(repository, { fetch: ask, openCoordinator: async () => "unused" })
  t.mock.timers.tick(20 * 60_000)
  assert.equal(calls[0]?.timeoutMs, null)
  answer("big")
  assert.equal((await created).workspaceId, "cws_big")
})

test("the steps after the clone, and a project without one, keep their thirty seconds", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const unconfirmed = (error: unknown) => error instanceof CodevalancheStudioNewHubError && error.step !== undefined
  const renamed = route()
  const slowRename = createCodevalancheStudioHub(repository, { fetch: renamed.ask, openCoordinator: async () => "unused" })
  renamed.answer("another name")
  while (renamed.calls.length < 2) await new Promise(resolve => setImmediate(resolve))
  t.mock.timers.tick(30_000)
  await assert.rejects(slowRename, unconfirmed)

  const plain = createCodevalancheStudioHub({ ...repository, context: { kind: "none" } }, { fetch: route().ask, openCoordinator: async () => "unused" })
  t.mock.timers.tick(30_000)
  await assert.rejects(plain, unconfirmed)
})
