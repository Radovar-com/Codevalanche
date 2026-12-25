// Point 7 (25 Dec 2026): what decides whether the session record's words come back into the box after the page died.
import assert from "node:assert/strict"
import test, { beforeEach } from "node:test"
import { keepRecoveredSessionDraft, readRecoveredSessionDraft, resetRecoveredSessionDraftForTests } from "../../app/studio/_components/containers/studioRecoveredSessionDraft.ts"

const at = "2026-12-25T19:33:53.700Z"
const record = (body = "Words", conversationId = "conv_1") => ({
  project: { workspaceId: "cws_1", workspaceRoot: "/p", label: "p" }, conversationId,
  draft: { draftId: "d", body, updatedAt: at, modelId: "", mode: "chat", attachmentIds: [], references: [] },
})
const place = { workspaceId: "cws_1", conversationId: "conv_1", savedUpdatedAt: null, savedRevision: null as string | null | undefined }
const words = async (over: Partial<typeof place> & { savedUpdatedAt?: string | null } = {}) => (await readRecoveredSessionDraft({ ...place, ...over } as typeof place))?.body ?? null
beforeEach(resetRecoveredSessionDraftForTests)

test("a read before the record's answer waits for it", async () => {
  const read = words()
  keepRecoveredSessionDraft(record())
  assert.equal(await read, "Words")
})
test("only what the first read brought counts: a later one may show this page's own empty box", async () => {
  keepRecoveredSessionDraft(record())
  keepRecoveredSessionDraft(record(""))
  assert.equal(await words(), "Words")
  resetRecoveredSessionDraftForTests()
  keepRecoveredSessionDraft(null)
  keepRecoveredSessionDraft(record())
  assert.equal(await words(), null)
})
test("another conversation or project never gets them", async () => {
  keepRecoveredSessionDraft(record())
  assert.equal(await words({ conversationId: "conv_2" }), null)
  assert.equal(await words({ workspaceId: "cws_2" }), null)
})
test("a file as new, a later clear, or no answer from the file keeps them out", async () => {
  keepRecoveredSessionDraft(record())
  assert.equal(await words({ savedUpdatedAt: at, savedRevision: "draft:1" } as never), null)
  assert.equal(await words({ savedRevision: `clear:${Date.parse(at)}` }), null)
  assert.equal(await words({ savedRevision: undefined }), null)
  assert.equal(await words({ savedRevision: `clear:${Date.parse(at) - 1}` }), "Words")
})
