// Point 7 (25 Dec 2026): what decides whether the session record's words come back into the box after the page died.
import assert from "node:assert/strict"
import test, { beforeEach } from "node:test"
type RecoveredWords = typeof import("../../app/studio/_components/containers/studioRecoveredSessionDraft.ts")

// A page loads the module once; every page here is a fresh copy of it.
let page: RecoveredWords, pages = 0
const openPage = async () => { page = await import(`../../app/studio/_components/containers/studioRecoveredSessionDraft.ts?page=${++pages}`) as RecoveredWords }

const at = "2026-12-25T19:33:53.700Z"
const record = (body = "Words", conversationId = "conv_1") => ({
  project: { workspaceId: "cws_1", workspaceRoot: "/p", label: "p" }, conversationId,
  draft: { draftId: "d", body, updatedAt: at, modelId: "", mode: "chat", attachmentIds: [], references: [] },
})
const place = { workspaceId: "cws_1", conversationId: "conv_1", savedUpdatedAt: null, savedRevision: null as string | null | undefined }
const words = async (over: Partial<typeof place> & { savedUpdatedAt?: string | null } = {}) => (await page.readRecoveredSessionDraft({ ...place, ...over } as typeof place))?.body ?? null
beforeEach(openPage)

test("a read before the record's answer waits for it", async () => {
  const read = words()
  page.keepRecoveredSessionDraft(record())
  assert.equal(await read, "Words")
})
test("only what the first read brought counts: a later one may show this page's own empty box", async () => {
  page.keepRecoveredSessionDraft(record())
  page.keepRecoveredSessionDraft(record(""))
  assert.equal(await words(), "Words")
  await openPage()
  page.keepRecoveredSessionDraft(null)
  page.keepRecoveredSessionDraft(record())
  assert.equal(await words(), null)
})
test("another conversation or project never gets them", async () => {
  page.keepRecoveredSessionDraft(record())
  assert.equal(await words({ conversationId: "conv_2" }), null)
  assert.equal(await words({ workspaceId: "cws_2" }), null)
})
test("a file as new, a later clear, or no answer from the file keeps them out", async () => {
  page.keepRecoveredSessionDraft(record())
  assert.equal(await words({ savedUpdatedAt: at, savedRevision: "draft:1" } as never), null)
  assert.equal(await words({ savedRevision: `clear:${Date.parse(at)}` }), null)
  assert.equal(await words({ savedRevision: undefined }), null)
  assert.equal(await words({ savedRevision: `clear:${Date.parse(at) - 1}` }), "Words")
})
