/**
 * Audit 6, point 2 (Astra, 23 Dec 2026): twelve files uploaded, taken out, the
 * draft reopened, and one new file is refused with no file on screen.
 *
 * The two real hooks run together; only React's scheduling, FileReader and the
 * server are substituted. The server below counts as the native one does
 * (`codevalanche-conversations/src/attachments/mod.rs`, `upload`): every unsent
 * file of the batch, except the ones the request names as removed.
 */
import assert from "node:assert/strict"
import test from "node:test"
import { createHookHost, deferred, loadWholeModule } from "../_helpers/repair-r13/searchReplaceHookHarness.mts"

const HOOKS = "app/studio/_components/containers/"
const workspace = { id: "ws", rootDir: "/ws", updatedAt: "2026-12-23T10:00:00.000Z" }

class TestFileReader {
  result = ""
  onload: (() => void) | null = null
  async readAsDataURL(blob: Blob) {
    this.result = `data:${blob.type};base64,${Buffer.from(await blob.arrayBuffer()).toString("base64")}`
    this.onload?.()
  }
}

function studio(t: { after: (fn: () => void) => void }) {
  const saved = new Map<string, string>()
  const globals = globalThis as Record<string, unknown>
  const before = { window: globals.window, FileReader: globals.FileReader }
  t.after(() => { Object.assign(globals, before) })
  globals.FileReader = TestFileReader
  globals.window = {
    localStorage: {
      getItem: (key: string) => saved.get(key) ?? null,
      setItem: (key: string, value: string) => void saved.set(key, value),
      removeItem: (key: string) => void saved.delete(key),
    },
    dispatchEvent: () => true, addEventListener() {}, removeEventListener() {},
  }
  let held: Promise<void> | null = null
  const waiting = new Map<number, () => void>()
  /** Resolves once the server holds this many files. */
  const reached = (count: number) => new Promise<void>(resolve => { if (rows.length >= count) resolve(); else waiting.set(count, resolve) })
  const rows: { id: string; batchId: string }[] = []
  const upload = async (_url: string, init: { body: string }) => {
    const { batchId, fileName, mimeType, removedAttachmentIds } = JSON.parse(init.body)
    if (rows.filter(row => row.batchId === batchId && !removedAttachmentIds.includes(row.id)).length >= 12) {
      return Response.json({ error: "A chat prompt can include at most 12 attachments." }, { status: 400 })
    }
    const attachment = { id: `cwaa_${rows.length + 1}`, batchId, fileName, mimeType, sizeBytes: 1, kind: "document" }
    rows.push(attachment)
    waiting.get(rows.length)?.()
    await held
    return Response.json({ attachment })
  }
  /** One window's composer, opened on the draft as it was last saved. */
  function open(fallbackBatchId: string, conversationId = "c1") {
    const host = createHookHost()
    const errors: string[] = []
    const mocks = {
      react: host.react,
      "../../../../lib/client-runtime/codevalancheRouteRequest.ts": { codevalancheRouteFetchWithin: () => upload },
      "./studioDurableUiStateClient.ts": { saveStudioWorkspaceComposerDraft() {}, toStudioUiComposerDraft: () => null, noteStudioComposerDraftTooLongToSave() {} },
    }
    const drafts = loadWholeModule(`${HOOKS}useStudioComposerDraft.ts`, mocks)
    const files = loadWholeModule(`${HOOKS}useStudioChatAttachments.ts`, mocks)
    const { readStoredComposerRunDraftState } = loadWholeModule(`${HOOKS}studioComposerDraftStorage.ts`, mocks)
    const subject = { tenantId: "t", userId: "u" }
    const stored = readStoredComposerRunDraftState(subject, "ws", conversationId, "rev")
    const batchId = stored?.draft.attachmentBatchId ?? fallbackBatchId
    const show = (conversationId: string) => host.render(() => {
      const draft = drafts.useStudioComposerDraft({
        storageSubject: subject, workspaceId: "ws", conversationId, selectedWorkspace: workspace, workspaceRevisionRef: { current: "rev" },
        getDraftInputs: () => ({ body: "hello", attachments: [], attachmentBatchId: batchId, modelId: "m", reasoningEffort: null, mode: "chat" }),
      })
      if (stored && !draft.composerDraftRef.current) draft.composerDraftRef.current = stored.draft
      const shown = () => draft.composerDraftRef.current?.attachments ?? []
      const attachments = files.useStudioChatAttachments({
        conversationKey: `ws::${conversationId}`, workspaceId: "ws", hasWorkspace: true, dispatch() {}, setError: (error: string | null) => { if (error) errors.push(error) },
        getAttachmentInputs: () => ({ attachmentBatchId: batchId, pendingChatAttachments: shown(), selectedModelId: "m" }),
        updateActiveComposerDraftAttachments: draft.updateActiveComposerDraftAttachments,
      })
      return {
        errors, shown, batchId,
        add: (count: number) => attachments.handleAddChatAttachmentFiles(
          Array.from({ length: count }, (_, index) => new File(["x"], `file-${index}.txt`, { type: "text/plain" }))) as Promise<void>,
        /** Its box becomes another conversation's while files are still uploading. */
        moveTo: (next: string) => { const moving = shown(), moved = show(next); moved.adopt(moving); return moved },
        adopt: (moving: { localId: string }[]) => {
          draft.patchActiveComposerDraft({ attachments: moving, attachmentBatchId: batchId })
          attachments.adoptChatAttachments(moving.map((file) => file.localId), (text: string) => text)
        },
        remove: (count: number) => { for (const file of shown().slice(0, count)) attachments.handleRemoveChatAttachment(file.localId) },
      }
    })
    return show(conversationId)
  }
  return { open, reached, holdAnswers() { const gate = deferred<void>(); held = gate.promise; return () => { held = null; gate.resolve() } } }
}

for (const [uploaded, removed] of [[12, 12], [12, 11], [12, 1], [11, 10]] as const) {
  test(`${uploaded} files, ${removed} taken out, the draft reopened: a new file has its place`, async t => {
    const { open } = studio(t)
    const first = open("batch_1")
    await first.add(uploaded)
    first.remove(removed)
    const again = open("batch_other")
    assert.equal(again.batchId, "batch_1", "the reopened draft keeps its batch")
    assert.equal(again.shown().length, uploaded - removed)
    await again.add(1)
    assert.deepEqual(again.errors, [])
    assert.deepEqual(again.shown().map((file: { status: string }) => file.status), Array(uploaded - removed + 1).fill("ready"))
    // And the places left are exactly the ones on screen, through another reopening.
    again.remove(1)
    const third = open("batch_other")
    await third.add(12 - third.shown().length)
    assert.deepEqual(third.errors, [])
    assert.equal(third.shown().length, 12)
  })
}

test("a file taken out before its upload is answered gives its place back after reopening", async t => {
  const { open, holdAnswers } = studio(t)
  const first = open("batch_1")
  await first.add(11)
  const answer = holdAnswers()
  const adding = first.add(1)
  first.remove(12)
  answer()
  await adding
  assert.equal(first.shown().length, 0)
  const again = open("batch_other")
  await again.add(12)
  assert.deepEqual(again.errors, [])
  assert.equal(again.shown().length, 12)
})

test("an upload whose answer never came still holds its place", async t => {
  const { open, holdAnswers, reached } = studio(t)
  const first = open("batch_1")
  await first.add(11)
  const answer = holdAnswers()
  void first.add(1)
  await reached(12)
  const again = open("batch_other")
  assert.equal(again.shown().length, 11)
  await again.add(1)
  assert.equal(again.errors.length, 1)
  answer()
})

test("a file taken out of the conversation its box moved to gives its place back there", async t => {
  const { open, holdAnswers, reached } = studio(t)
  const first = open("batch_1")
  const answer = holdAnswers()
  const adding = first.add(12)
  await reached(1)
  const moved = first.moveTo("c2")
  assert.equal(moved.shown().length, 12)
  moved.remove(12)
  answer()
  await adding
  const again = open("batch_other", "c2")
  assert.equal(again.batchId, "batch_1")
  await again.add(12)
  assert.deepEqual(again.errors, [])
  assert.equal(again.shown().length, 12)
})
