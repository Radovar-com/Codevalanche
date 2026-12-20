import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"

const components = new URL("../../app/studio/_components/", import.meta.url)
const resource = readFileSync(new URL("containers/studioConversationResource.ts", components), "utf8")
const owner = readFileSync(new URL("useStudioConversationResourceOwner.ts", components), "utf8")

test("the navigation owner uses the resource cache's factory type", () => {
  assert.doesNotMatch(resource, /type StudioConversationStore = \{/)
  assert.match(resource, /type StudioConversationStore = ReturnType<typeof createStudioConversationStore>/)
  assert.match(owner, /useRef<ReturnType<typeof createStudioConversationStore>>\(null\)/)
})

test("the older-page planner supplies its own result type", () => {
  assert.doesNotMatch(resource, /type StudioConversationHistoryPagePlan\b/)
  assert.match(resource, /planStudioConversationHistoryPage\(input: \{[^}]+\}\) \{/)
})
