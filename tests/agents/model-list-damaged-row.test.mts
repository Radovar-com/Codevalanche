import assert from "node:assert/strict"
import test from "node:test"

import { fetchCodevalancheDesktopModels } from "../../lib/desktop/codevalancheDesktopModelPickerClient.ts"

const good = { id: "gpt-6", label: "GPT-6", provider: "codex" }
const other = { id: "opus", label: "Opus", provider: "claude" }
const answer = (body: object) => async () => Response.json({
  source: "live", degraded: false, fallbackReason: null, defaultModelId: "gpt-6", ...body,
})
const ids = (rows: readonly { id: string }[] | undefined) => rows?.map(row => row.id)

test("one damaged model leaves the list alone; the others keep their order and their names", async () => {
  const whole = await fetchCodevalancheDesktopModels(answer({ models: [good, other], catalogModels: [good, other] }))
  for (const damaged of [null, "opus", { id: "x" }, { id: 4, label: "x" }, { label: "x" }]) {
    const read = await fetchCodevalancheDesktopModels(answer({ models: [good, damaged, other], catalogModels: [damaged, good, other] }))
    assert.equal(read.status, "live", JSON.stringify(damaged))
    assert.deepEqual(read.response.models, whole.response.models)
    assert.deepEqual(ids(read.response.catalogModels), ids(whole.response.catalogModels))
  }
})

test("an answer with no readable model at all is still refused, and an empty list stays an empty list", async () => {
  const refused = await fetchCodevalancheDesktopModels(answer({ models: [null, { id: 4 }] }))
  assert.equal(refused.error, "Malformed JSON response from desktop API")
  const empty = await fetchCodevalancheDesktopModels(answer({ models: [] }))
  assert.equal(empty.error, null)
  assert.deepEqual(empty.response.models, [])
})
