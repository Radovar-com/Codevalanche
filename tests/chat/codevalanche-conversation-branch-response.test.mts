import "../_helpers/declareTestRuntime.mts"
import assert from "node:assert/strict"
import { setImmediate } from "node:timers/promises"
import test from "node:test"
import secretShapes from "../../contracts/redaction/shapes.json" with { type: "json" }
import { loadCodevalancheLocaleBundle } from "../../lib/localization/codevalancheLocaleBundleRegistry.ts"
import { translateCodevalancheStudio as studioT } from "../../lib/localization/codevalancheStudioLocalization.ts"
import { loadWholeModule } from "../_helpers/repair-r13/searchReplaceHookHarness.mts"

await loadCodevalancheLocaleBundle("en")

function branchHarness() {
  const ticket = { id: "current-model-authority" }
  let current = true
  const drafts: unknown[][] = []
  const visits: string[] = []
  const errors: unknown[] = []
  const actions: unknown[] = []
  const { createAgentChatConversationActions } = loadWholeModule(
    "app/studio/_components/containers/agentChatConversationActions.ts",
    {
      "../../../contracts/redaction/shapes.json": secretShapes,
      "./studioComposerDraftContinuityActions.ts": {},
      "@/app/studio/_components/codevalancheStudioNewChatEvent": {},
      "./studioChatAttachmentModel": { buildStudioChatAttachmentBatchId: () => "attachment-batch" },
      "./studioComposerDraftStorage": {
        buildStudioChatComposerDraft: (draft: unknown) => draft,
        writeStoredComposerDraftState: (...args: unknown[]) => drafts.push(args),
      },
      "./agentChatContainerHelpers": {
        buildBranchConversationTitle: (body: string) => body,
        buildStudioConversationHref: (workspace: string, conversation: string) => workspace + "/" + conversation,
      },
      "./agentChatLifecycleDraft": { buildAgentChatBranchPromptDraft: () => ({ body: "branch draft" }) },
    },
  )
  const controller = createAgentChatConversationActions({
    input: {
      selectedWorkspace: { id: "workspace" }, conversationId: "original",
      composerDraftStorageSubject: { tenantId: "tenant", userId: "user" },
      setError: (error: unknown) => errors.push(error),
    },
    chat: { selectedChatModelId: "original-model" },
    captureCurrentModelAuthorityTicket: () => ticket,
    isModelAuthorityTicketCurrent: (candidate: unknown) => current && candidate === ticket,
    getActiveComposerDraftWorkspaceRevision: () => "rev",
    setChatLifecycleAction: (action: unknown) => actions.push(action),
    setStudioFeedbackToast: () => {},
    workspaceRevisionRef: { current: "rev" },
    router: { push: (url: string) => visits.push(url), refresh: () => {} },
  })
  return {
    branch: (): Promise<void> => controller.handleBranchChatMessage({ messageId: "message", body: "branch this", run: null }),
    replaceAuthority: () => { current = false },
    drafts, visits, actions, errors,
  }
}

const branchBody = JSON.stringify({ conversation: { id: "branch", modelId: "inherited" } })

test("a branch with a stalled response body releases the action without retrying", async (t) => {
  const h = branchHarness()
  t.mock.timers.enable({ apis: ["setTimeout"] })
  let body!: ReadableStreamDefaultController<Uint8Array>
  let aborted = false
  const fetch = t.mock.method(globalThis, "fetch", async (_url: RequestInfo | URL, init?: RequestInit) =>
    new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        body = controller
        init?.signal?.addEventListener("abort", () => {
          aborted = true
          controller.error(init.signal?.reason)
        }, { once: true })
      },
    })))
  const pending = h.branch()
  try {
    await setImmediate()
    t.mock.timers.tick(300_000)
    await setImmediate()
    assert.equal(aborted, true)
    await pending
    assert.equal(fetch.mock.callCount(), 1)
    assert.equal(h.actions.at(-1), null)
    assert.equal(h.errors.at(-1), studioT("studio.failure.appBusy"))
    assert.deepEqual(h.drafts, [])
    assert.deepEqual(h.visits, [])
  } finally {
    if (!aborted) body.close()
    await pending
  }
})

test("a branch response cannot seed a draft after the model authority changes during body reading", async (t) => {
  const h = branchHarness()
  let body!: ReadableStreamDefaultController<Uint8Array>
  const started = Promise.withResolvers<void>()
  t.mock.method(globalThis, "fetch", async () => new Response(new ReadableStream<Uint8Array>({
    start(controller) { body = controller },
    pull() { started.resolve() },
  })))
  const pending = h.branch()
  await started.promise
  await setImmediate()
  h.replaceAuthority()
  body.enqueue(new TextEncoder().encode(branchBody))
  body.close()
  await pending
  assert.deepEqual(h.drafts, [])
  assert.deepEqual(h.visits, [])
  assert.deepEqual(h.errors, [])
  assert.equal(h.actions.at(-1), null)
})

test("a run of an older version without files, attachments and checks can be shown, branched and tried again", async () => {
  const { readConversationHistoryResponse } = await import("../../lib/generated/contracts/workspace-routes/conversation-report.ts")
  const target = { workspaceId: "w", conversationId: "c" }
  const read = readConversationHistoryResponse(true, { ok: true, report: { workspaceId: "w", conversationId: "c", entries: [] },
    agentLoopHistory: [{ id: "old", conversationId: "c", status: "completed" }] }, target, "side")
  assert.ok(read.ok)
  const run = read.agentLoopHistory[0]!
  assert.equal(run.id, "old")

  const draft = await import("../../app/studio/_components/containers/agentChatLifecycleDraft.ts")
  const base = { run, selectedWorkspaceId: "w", selectedChatModelId: "m", selectedChatModelIntelligence: null, workspaceRevision: "1" }
  const branched = draft.buildAgentChatBranchPromptDraft({ ...base, body: "text", requestedMode: "write" as const })
  assert.equal(branched.attachments.length, 0)
  assert.match(branched.body, /Source run: old/u)
  assert.doesNotMatch(branched.body, /undefined/u)

  const { buildAgentRunVerdict } = await import("../../app/studio/_components/generationResultCardModel.ts")
  const review = studioT("studio.generation.reviewNeeded")
  // How many files it changed is not known, so the line does not say "No files changed".
  assert.equal(buildAgentRunVerdict(run).line, review)
  assert.equal(buildAgentRunVerdict({ ...run, changedPaths: [] }).line, `${studioT("studio.count.noFilesChanged")}. ${review}`)

  const { buildCodevalancheStudioPreviewEvidencePresentation } = await import("../../app/studio/_components/codevalancheStudioPreviewEvidenceModel.ts")
  assert.equal(buildCodevalancheStudioPreviewEvidencePresentation(run), null)
})
