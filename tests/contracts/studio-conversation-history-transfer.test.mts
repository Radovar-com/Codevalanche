import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"

const containers = new URL("../../app/studio/_components/containers/", import.meta.url)
const read = (file: string) => readFileSync(new URL(file, containers), "utf8")

test("the cached Studio slice reads page fields from Workspace and provenance from bootstrap", () => {
  const resource = read("studioConversationResource.ts")
  const bootstrap = read("../boot/loadCodevalancheStudioBootstrap.ts")
  assert.match(resource, /import type \{ CodevalancheWorkspaceConversationSlicePayload \} from .*workspaceConversationSliceTypes\.ts/)
  // Startup reads the slice through the generated reader, never by assertion.
  assert.match(bootstrap, /import \{ readConversationSliceResponse \} from .*generated\/contracts\/workspace-routes\/conversation-report\.ts/)
  for (const source of [resource, bootstrap]) {
    assert.doesNotMatch(source, /from ["'][^"']*workspaceConversationPage\.ts["']/)
  }
  assert.match(resource, /type StudioConversationPayloadSlice = Pick<\s*CodevalancheWorkspaceConversationSlicePayload,\s*\| "selectedConversationId"\s*\| "selectedConversationArchived"\s*\| "conversationReport"\s*\| "agentLoopHistory"\s*> & Pick<StudioSelectedWorkspacePayload, "startProvenance">/)
  assert.match(resource, /export type \{ StudioConversationPayloadSlice \}/)
})

test("the history hook hands off the resource address and slice with the Workspace revision", () => {
  const history = read("useStudioConversationHistory.ts")
  assert.match(history, /import type \{ CodevalancheWorkspaceConversationSliceRevision \} from .*workspaceConversationSliceTypes\.ts/)
  assert.doesNotMatch(history, /from ["'][^"']*workspaceConversationPage\.ts["']/)
  assert.match(history, /type StudioConversationHistoryPageAnswer =\s*Pick<StudioConversationCompletedHistory, "workspaceId" \| "conversationId" \| "slice">/)
  assert.match(history, /revision: CodevalancheWorkspaceConversationSliceRevision \| ""/)
  assert.match(history, /export type \{ StudioConversationHistoryPageAnswer \}/)
})
