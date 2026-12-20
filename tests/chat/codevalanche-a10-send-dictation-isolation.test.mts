import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import ts from "typescript"

const components = new URL("../../app/studio/_components/", import.meta.url)
const submitModule = "useCodevalancheStudioComposerSubmitActions.ts"
type SubmitHook = typeof import("../../app/studio/_components/useCodevalancheStudioComposerSubmitActions.ts").useCodevalancheStudioComposerSubmitActions
type Finisher = NonNullable<import("../../app/studio/_components/codevalancheComposerVoiceModel.ts").CodevalancheVoiceRecordingFinisher>

function loadComposerModule<T>(name: string, imports: Record<string, unknown>, window: unknown): T {
  const { outputText } = ts.transpileModule(readFileSync(new URL(name, components), "utf8"), {
    fileName: name,
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  })
  const exports = {}
  new Function("require", "exports", "window", outputText)(
    (specifier: string) => imports[specifier] ?? {}, exports, window,
  )
  return exports as T
}

function createComposer() {
  const frames: Array<() => void> = []
  const window = { requestAnimationFrame: (work: () => void) => frames.push(work) }
  const slots: Array<{ current: unknown }> = []
  let hook = 0
  const react = { useRef: (initial: unknown) => slots[hook++] ??= { current: initial }, useEffect: () => undefined }
  const voiceModel = loadComposerModule("codevalancheComposerVoiceModel.ts", {}, window)
  type VoiceSubmitHook = typeof import("../../app/studio/_components/useCodevalancheComposerVoiceSubmit.ts").useCodevalancheComposerVoiceSubmit
  const { useCodevalancheComposerVoiceSubmit } = loadComposerModule<{ useCodevalancheComposerVoiceSubmit: VoiceSubmitHook }>(
    "useCodevalancheComposerVoiceSubmit.ts", { react, "./codevalancheComposerVoiceModel.ts": voiceModel }, window,
  )
  const { useCodevalancheStudioComposerSubmitActions } = loadComposerModule<{ useCodevalancheStudioComposerSubmitActions: SubmitHook }>(submitModule, {
    react,
    "./onboarding/useCodevalancheFirstRunComposerBinding.ts": { useCodevalancheFirstRunAuthorityGeneration: () => null },
    "./useCodevalancheChatAttachmentPreview": { useCodevalancheChatAttachmentPreviewLifecycle: () => undefined },
    "@/lib/ai/codevalancheComposerFastModeCapability": { buildCodevalancheComposerFastModeParameter: () => null },
  }, window)
  const sent: Array<{ conversation: string; body: string }> = []
  const dictationOwnerRef = { current: { id: "" } }
  const chatInputRef = { current: { value: "" } }
  const voiceFinishRef = { current: null as Finisher | null }
  let submit: () => void
  const composerFormRef = { current: { isConnected: true, requestSubmit: () => submit() } }

  function render(conversation: string, body: string, recording = false) {
    if (dictationOwnerRef.current.id !== conversation) dictationOwnerRef.current = { id: conversation }
    chatInputRef.current.value = body
    hook = 0
    const submitPreparation = useCodevalancheComposerVoiceSubmit({
      chatInputRef, composerFormRef, voiceFinishRef, dictationOwnerRef, isVoiceRecording: recording,
    } as unknown as Parameters<VoiceSubmitHook>[0])
    const actions = useCodevalancheStudioComposerSubmitActions({
      input: {
        selectedWorkspace: { id: "workspace" }, conversationId: conversation, agentPrompt: body, chatInputRef,
        onRunAgentLoop: () => sent.push({ conversation, body: chatInputRef.current.value }),
      },
      composerFormRef, composerOwnerRef: dictationOwnerRef, submitPreparation,
      slashCommandOptions: [], pendingFolderPath: null,
    } as unknown as Parameters<SubmitHook>[0])
    submit = () => { actions.handleComposerFormSubmit({ preventDefault() {} } as Parameters<typeof actions.handleComposerFormSubmit>[0]) }
  }

  return { render, send: () => submit(), sent, voiceFinishRef, frames }
}

test("a dictation awaiting its draft in A does not block a typed Send in B", async () => {
  const composer = createComposer()
  const finish = Promise.withResolvers<"appended">()
  composer.voiceFinishRef.current = Object.assign(() => finish.promise, { getCommittedDraft: () => "dictated A" })
  composer.render("A", "draft A", true)
  composer.send()
  composer.send()
  assert.deepEqual(composer.sent, [], "the same composer waits before sending twice")

  composer.render("B", "typed B")
  composer.send()
  const sentBeforeDictationSettled = [...composer.sent]
  finish.resolve("appended")
  await finish.promise
  assert.equal(composer.frames.length, 1)
  composer.frames.shift()!()

  assert.deepEqual(sentBeforeDictationSettled, [{ conversation: "B", body: "typed B" }])
  assert.deepEqual(composer.sent, sentBeforeDictationSettled, "late dictation cannot send anything in B")
})

test("Send still waits for the current conversation's committed transcription", async () => {
  const composer = createComposer()
  const finish = Promise.withResolvers<"appended">()
  composer.voiceFinishRef.current = Object.assign(() => finish.promise, { getCommittedDraft: () => "dictated A" })
  composer.render("A", "draft A", true)
  composer.send()
  assert.deepEqual(composer.sent, [])

  composer.render("A", "dictated A")
  finish.resolve("appended")
  await finish.promise
  assert.equal(composer.frames.length, 1)
  composer.frames.shift()!()
  assert.deepEqual(composer.sent, [{ conversation: "A", body: "dictated A" }])
})
