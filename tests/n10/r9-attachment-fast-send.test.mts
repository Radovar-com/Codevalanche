// 1.1.70 Astra #6: a file picked right before Send is never dropped from it.
// The chip exists (uploading) the moment the file is picked, before reading it,
// so the submit plan (which waits for uploading chips) waits for this one too.
import assert from "node:assert/strict"
import { createRequire } from "node:module"
import { mock, test } from "node:test"

const realReact = createRequire(import.meta.url)("react") as Record<string, unknown>
mock.module("react", {
  namedExports: {
    ...realReact,
    useState: (initial: unknown) => [initial, () => {}],
    useRef: (initial: unknown) => ({ current: initial }),
  },
})

const fileReadStarted = Promise.withResolvers<void>()
const fileReadResult = Promise.withResolvers<void>()
class SlowFileReader {
  result: string | null = null
  onload: (() => void) | null = null
  onerror: (() => void) | null = null
  readAsDataURL(_blob: Blob) {
    fileReadStarted.resolve()
    void fileReadResult.promise.then(() => {
      this.result = "data:text/plain;base64,aGk="
      this.onload?.()
    })
  }
}
;(globalThis as Record<string, unknown>).FileReader = SlowFileReader
;(globalThis as Record<string, unknown>).fetch = async () => new Response(JSON.stringify({
  ok: true,
  attachment: { id: "att_1", batchId: "batch_1", fileName: "notes.md", mimeType: "text/markdown", sizeBytes: 2, kind: "document" },
}), { status: 200 })

test("n10_r9_06 the picked file is an uploading chip before it is read", async () => {
  const { useStudioChatAttachments } = await import("../../app/studio/_components/containers/useStudioChatAttachments.ts")
  const actions: Array<{ type: string; localId?: string; attachment?: { localId: string; status: string }; patch?: { status?: string } }> = []
  let draft: Array<{ localId: string; status: string }> = []
  const hook = useStudioChatAttachments({
    conversationKey: "c",
    workspaceId: "ws",
    hasWorkspace: true,
    getAttachmentInputs: () => ({ pendingChatAttachments: [], attachmentBatchId: "batch_1", selectedModelId: null }),
    dispatch: (action) => { actions.push(action as never) },
    setError: () => {},
    updateActiveComposerDraftAttachments: (update) => { draft = update(draft as never) as never },
  })
  const done = hook.handleAddChatAttachmentFiles([new File(["hi"], "notes.md", { type: "text/markdown" })])
  // Synchronously, before the file is read: the chip is there and uploading.
  assert.equal(actions[0]?.type, "chat/addPendingAttachment")
  assert.equal(actions[0]?.attachment?.status, "uploading")
  assert.deepEqual(draft.map((a) => a.status), ["uploading"])
  const localId = actions[0]!.attachment!.localId
  await fileReadStarted.promise
  fileReadResult.resolve()
  await done
  assert.equal(actions.filter((a) => a.type === "chat/addPendingAttachment").length, 1, "one chip, not a second one")
  const last = actions.at(-1)!
  assert.equal(last.type, "chat/updatePendingAttachment")
  assert.equal(last.localId, localId)
  assert.equal(last.patch?.status, "ready")
  assert.deepEqual(draft.map((a) => [a.localId, a.status]), [[localId, "ready"]])
})
