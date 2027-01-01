import assert from "node:assert/strict"
import test from "node:test"

import { registerRepositoryImportResolution } from "../_helpers/sessionTestHelpers.mts"
import type { StudioAnnotationChip } from "../../app/studio/_components/containers/useStudioAnnotationChips.ts"
import type { StudioChatPendingAttachment } from "../../app/studio/_state/studioReducer.ts"
import type { StudioChatRunPromptDraft } from "../../app/studio/_components/containers/studioComposerRunDraftStorage.ts"
import { buildCodevalanchePreviewAnnotationChip } from "../../lib/codevalanche/workspace/workspacePreviewAnnotationChips.ts"

registerRepositoryImportResolution()
const { createAgentChatPreviewAnnotationActions } = await import("../../app/studio/_components/containers/agentChatPreviewAnnotationActions.ts")

/**
 * With the model on Automatic the composer sends, but every message that left
 * from a page was refused with "choose the model again": a page's comments and
 * its ask bar, the Browser's captures and problems (the side panel's door), and
 * the elements picked with Point or Annotate (the composer's door for chips).
 */
const AUTOMATIC = { kind: "agent_default", connectionId: "60b96aa1-0000-4000-8000-000000000000", driverId: "anthropic", harnessId: "claude-code" } as const
const PERMISSION = { contractId: "claude-code", value: "acceptEdits", native: { permissionMode: "acceptEdits" } }
const KEY = "workspace-1:conversation-a"

function pickedElement(): StudioAnnotationChip {
  const previewKey = "ws|launch-1|http://127.0.0.1:5173"
  const built = buildCodevalanchePreviewAnnotationChip({
    id: "chip-1", previewKey, pageUrl: "http://127.0.0.1:5173/", createdAt: "2026-12-23T10:40:00.000Z",
    evidence: {
      ariaLabel: null, className: "pay", componentId: null, id: null, pageRoute: "/", previewKey,
      rect: { height: 40, left: 10, top: 10, width: 200 }, role: "button", selector: "button.pay", sourceBinding: null,
      style: { backgroundColor: null, color: null, fontFamily: null, fontSize: null, fontWeight: null, lineHeight: null },
      tagName: "button", text: "Pay", viewport: { devicePixelRatio: 1, height: 800, scrollX: 0, scrollY: 0, width: 1280 },
    },
  })
  return { ...built, source: null, image: { file: new File([new Uint8Array([9])], "crop.png", { type: "image/png" }), previewUrl: "blob:crop", askBeforeSending: false } }
}

function conversation(options: { isRunning: boolean; choice?: unknown }) {
  const errors: unknown[] = []
  const enqueued: StudioChatRunPromptDraft[] = []
  const started: StudioChatRunPromptDraft[] = []
  let chips = [pickedElement()]
  const actions = createAgentChatPreviewAnnotationActions({
    input: { conversationId: "conversation-a", setError: (message) => { if (message) errors.push(message) } },
    chat: { pendingChatAttachments: [], attachmentBatchId: "batch-x", agentPrompt: "Make it larger", pendingPrompt: null },
    selectedHarnessId: "claude-code",
    nativePermission: PERMISSION as never,
    permissionDiscovery: { isPolicyCurrent: () => true },
    nativePermissionAdmission: { read: () => "admitted" } as never,
    captureCurrentModelAuthorityTicket: () => ({ ticket: 1 }) as never,
    // What the container's resolver answers while the picker reads "Automatic": a binding, no model, no effort.
    resolveChatModelSelectionForSubmit: () => ({
      chat: { selectedChatRunChoice: options.choice ?? AUTOMATIC }, selectedChatModel: null,
      selectedModelChoice: options.choice ?? AUTOMATIC, selectedChatModelIntelligence: null,
    }) as never,
    activeStudioRunRegistry: { isActive: () => options.isRunning, hasBlocking: () => false } as never,
    activeConversationKey: KEY,
    agentChatRunActivity: { isRunning: options.isRunning },
    getActiveComposerDraftWorkspaceRevision: () => "revision-1",
    uploadTransientChatAttachmentFile: async (picture: File, batchId: string) => ({
      localId: "picture", id: "id-picture", batchId, fileName: picture.name, mimeType: "image/png", sizeBytes: 1, kind: "image",
      previewUrl: null, status: "ready", error: null,
    }) as unknown as StudioChatPendingAttachment,
    getActiveRunContext: () => ({ workspaceId: "workspace-1", conversationKey: KEY }) as never,
    dispatch: () => undefined,
    readQueuedPrompts: () => [],
    queueAuthority: { enqueue: async (draft: StudioChatRunPromptDraft) => { enqueued.push(draft); return true } } as never,
    sendIntoLiveRun: () => undefined,
    runWithCurrentModelAuthority: ((_ticket: unknown, run: () => unknown) => ({ started: true, value: run() })) as never,
    runMaterializedChatDraft: (run) => { started.push(run.draft); return true },
    chatInputRef: { current: null },
    annotationChips: {
      read: () => chips, readIncludePictures: () => true,
      clear: (_key: string, ids: string[]) => { chips = chips.filter((chip) => !ids.includes(chip.id)) },
    } as never,
    annotatedTurnInFlightRef: { current: new Set() },
    activeConversationKeyRef: { current: KEY },
    submitDraftAfterPermission: async (submission) => { started.push(submission.draft); return true },
    dispatchChatActionForConversation: () => undefined,
    patchActiveComposerDraft: () => undefined,
  })
  const picture = () => new File([new Uint8Array([1])], "page-comment-1.png", { type: "image/png" })
  const doors = {
    // useAgentChatSidePanel hands this one to Pages (comments, ask bar) and to the Browser.
    "a page or the Browser": async () => {
      const verdict = await actions.handleSubmitPreviewEvidencePrompt("Make it larger", [picture()])
      return Boolean(verdict && verdict.accepted)
    },
    "the elements picked with Point": async () => await actions.submitAnnotatedComposerTurn({
      message: "Make it larger", modelAuthorityTicket: { ticket: 1 } as never, isPermissionPolicyCurrent: () => true,
    }) === "accepted",
  }
  return { doors, errors, enqueued, started, chipsLeft: () => chips.length }
}

function assertRunsOnAutomatic(draft: StudioChatRunPromptDraft | undefined) {
  assert.ok(draft)
  assert.deepEqual(draft.modelChoice, AUTOMATIC)
  assert.equal("modelId" in draft, false, "a model beside Automatic is refused by the server")
  assert.equal(draft.reasoningEffort, null)
  assert.deepEqual(draft.nativePermission, PERMISSION)
  assert.match(draft.body, /Make it larger/)
  assert.equal(draft.attachments.length, 1, "the picture travels, as a file from the composer does on Automatic")
}

for (const door of ["a page or the Browser", "the elements picked with Point"] as const) {
  test(`on Automatic, a message from ${door} starts`, async () => {
    const h = conversation({ isRunning: false })
    assert.equal(await h.doors[door](), true, JSON.stringify(h.errors))
    assert.equal(h.started.length, 1)
    assertRunsOnAutomatic(h.started[0])
  })

  test(`on Automatic, a message from ${door} waits in the queue while the agent works`, async () => {
    const h = conversation({ isRunning: true })
    assert.equal(await h.doors[door](), true, JSON.stringify(h.errors))
    assert.equal(h.started.length, 0)
    assert.equal(h.enqueued.length, 1)
    assertRunsOnAutomatic(h.enqueued[0])
  })

  test(`an Automatic that names no account sends nothing from ${door}, and says why`, async () => {
    const h = conversation({ isRunning: false, choice: { ...AUTOMATIC, connectionId: "" } })
    assert.equal(await h.doors[door](), false)
    assert.equal(h.started.length + h.enqueued.length, 0)
    assert.equal(h.chipsLeft(), 1)
    assert.deepEqual(h.errors, ["Choose an account, a model and an agent for this conversation, then send again."])
  })
}
