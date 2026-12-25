import assert from "node:assert/strict"
import test from "node:test"
import { AiConnectionsOperationOwner } from "../../app/studio/settings/_components/aiConnectionsOperationOwner.ts"
import { createAiConnectionsLocalAction } from "../../app/studio/settings/_components/aiConnectionsLocalAction.ts"

const id = "cvconn_11111111-1111-4111-8111-111111111111" as never

test("a deleted local server that is added again is read into the list and can be managed", async () => {
  let refreshes = 0
  const owner = new AiConnectionsOperationOwner(async () => { refreshes++; return true })
  const add = createAiConnectionsLocalAction({ owner, save: async () => undefined,
    fetchImpl: (async () => Response.json({ ok: true, configuredConnectionId: id, detached: false, error: null,
      managedConfiguration: { revision: 1, enabledForNewRuns: true } })) as typeof fetch })
  const row = { providerId: "openai-compatible-local", secretRefName: null, pinnedModelId: null, modelVisibilityOptions: [] } as never
  const save = () => add(row, "http://127.0.0.1:8000/v1", "vLLM")
  assert.equal((await save()).state, "completed")
  const removed = await owner.run({ connectionId: id, allowPendingRecovery: true }, async () => ({ state: "completed", connectionId: id, connectionEffect: "retire_managed" }))
  assert.equal(removed.state, "completed")
  const before = refreshes
  const again = await save()
  assert.deepEqual([again.state, again.connectionId], ["completed", id])
  assert.ok(refreshes > before, "the list is read again")
  const renamed = await owner.run({ connectionId: id }, async () => ({ state: "completed", connectionId: id }))
  assert.equal(renamed.state, "completed", "the added server accepts changes")
})
