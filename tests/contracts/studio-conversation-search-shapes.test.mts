import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"

const studio = new URL("../../app/studio/_components/", import.meta.url)
const read = (file: string) => readFileSync(new URL(file, studio), "utf8")

test("body search derives its page and hit collection from the Workspace search contract", () => {
  const data = read("codevalancheStudioConversationData.ts")
  assert.match(data, /import type \{ CodevalancheWorkspaceConversationSearchHit, CodevalancheWorkspaceConversationSearchPage \} from .*workspaceConversationSearchText\.ts/)
  assert.doesNotMatch(data, /from ["'][^"']*workspaceConversationSearch\.ts["']/)
  assert.match(data, /Partial<Pick<CodevalancheWorkspaceConversationSearchPage, "results" \| "nextCursor">>/)
  assert.match(data, /type WorkspaceSearchHits = CodevalancheWorkspaceConversationSearchPage\["results"\]/)
  assert.match(data, /studioRequest<WorkspaceSearchPageResponse>/)
  assert.match(data, /hits: Readonly<WorkspaceSearchHits>/)
})

test("title search and sidebar composition share the fetched workspace conversation group", () => {
  const data = read("codevalancheStudioConversationData.ts")
  const model = read("codevalancheStudioSidebarSearchModel.ts")
  const hook = read("useCodevalancheStudioSidebarSearchResults.ts")
  assert.match(data, /conversations: Awaited<ReturnType<typeof fetchWorkspaceConversationList>>/)
  assert.match(data, /workspaceConversations: WorkspaceConversationsForSearch\[\]/)
  assert.match(data, /conversations: Readonly<WorkspaceConversationsForSearch\["conversations"\]>/)
  assert.match(model, /type WorkspaceConversations = Parameters<typeof buildCrossWorkspaceSearchResults>\[0\]\["workspaceConversations"\]/)
  assert.match(hook, /const CLOSED_MATCHING_INPUT: Parameters<typeof buildSidebarConversationSearchResults>\[0\]/)
  assert.match(hook, /const result: typeof CLOSED_MATCHING_INPUT\.workspaceConversations/)
})
