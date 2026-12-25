// Chat split C (3 Dec 2026): the dictation owner, its voice writers and the New
// task listener moved out of AgentChatContainer into useAgentChatDictationOwner.
// This drives the moved hook with React's hooks replaced by plain slots and
// checks it still does what the container did: one owner per conversation, the
// submitted-prompt guard read only when a writer runs, and New task retiring
// the owner and emptying New task's own slice.
import assert from "node:assert/strict"
import { mock, test } from "node:test"

const realReact = { ...(await import("react")) } as Record<string, unknown>
const slots: Array<{ current: unknown }> = []
const layoutEffects: Array<() => void> = []
const effects: Array<() => void | (() => void)> = []
let hookIndex = 0
mock.module("react", {
  namedExports: {
    ...realReact,
    useRef: (initial: unknown) => (slots[hookIndex++] ??= { current: initial }),
    useLayoutEffect: (effect: () => void) => { layoutEffects.push(effect) },
    useEffect: (effect: () => void | (() => void)) => { effects.push(effect) },
  },
})

const listeners = new Map<string, (event: Event) => void>()
const storage = new Map<string, string>()
;(globalThis as Record<string, unknown>).window = {
  addEventListener: (type: string, listener: (event: Event) => void) => { listeners.set(type, listener) },
  removeEventListener: (type: string) => { listeners.delete(type) },
  dispatchEvent: () => true,
  localStorage: {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => { storage.set(key, value) },
    removeItem: (key: string) => { storage.delete(key) },
  },
}

const { useAgentChatDictationOwner } = await import("../../app/studio/_components/containers/useAgentChatDictationOwner.ts")
const { CODEVALANCHE_STUDIO_NEW_CHAT_REQUESTED_EVENT } = await import("../../app/studio/_components/codevalancheStudioNewChatEvent.ts")

type HookArgs = Parameters<typeof useAgentChatDictationOwner>[0]

test("the moved dictation owner hook keeps one owner per conversation and retires it on New task", () => {
  const log: string[] = []
  const prompts = new Map<string, string>([["ws:A", "hello"], ["ws:B", ""]])
  const chatInputRef = { current: { value: "hello" } as HTMLTextAreaElement }
  const activeConversationKeyRef = { current: "ws:A" }
  let guardReads = 0
  const guard = {
    release: (key: string) => { log.push(`release:${key}`) },
    handleChangeAgentPrompt: (prompt: string) => { log.push(`change:${prompt}`) },
  }
  const render = (conversationId: string, activeConversationKey: string) => {
    hookIndex = 0
    return useAgentChatDictationOwner({
      input: { selectedWorkspace: { id: "ws" }, conversationId, readOnlyReason: null, setError: () => { log.push("setError") },
        composerDraftStorageSubject: { tenantId: "t", userId: "u" } } as unknown as HookArgs["input"],
      activeConversationKey, activeConversationKeyRef,
      chatInputRef,
      getConversationChatState: (key) => ({ agentPrompt: prompts.get(key) ?? "" }) as ReturnType<HookArgs["getConversationChatState"]>,
      dispatchChatActionForConversation: (key, action) => { log.push(`dispatch:${key}:${action.type}`) },
      patchStoredComposerDraft: (id, patch) => { log.push(`stored:${id}:${patch.body}`) },
      readSubmittedPromptGuard: () => { guardReads++; return guard },
      openNextNewTask: (key, draft) => { log.push(`open:${key}:${draft.body}`) },
      readLeftBehindNewTaskDraft: () => null,
      chat: { selectedChatModelId: "m1" } as HookArgs["chat"],
      selectedRunModelChoice: undefined,
      selectedChatModelIntelligence: null,
      selectedChatModel: null,
      workspaceRevisionRef: { current: "rev-1" },
      dispatch: () => {},
      forgetAnnotationChips: (key) => { log.push(`forget:${key}`) },
      setAttachmentFeedback: () => { log.push("feedback") },
    })
  }

  const first = render("A", "ws:A")
  assert.equal(first.dictationOwner.token, "ws:dictation:0")
  assert.equal(first.dictationOwner.conversationKey, "ws:A")
  assert.equal(first.dictationOwner.readOnlyReason, null)
  assert.equal(render("A", "ws:A").dictationOwner, first.dictationOwner, "a re-render keeps the same owner")
  assert.equal(guardReads, 0, "the guard is not read while rendering")

  assert.equal(first.handleAppendVoiceTranscript("world"), "hello world")
  assert.deepEqual(log, ["release:ws:A", "change:hello world"])
  assert.equal(chatInputRef.current!.value, "hello world")
  assert.equal(guardReads, 2)

  // The snapshot is published by the layout effect, then New task arrives.
  for (const effect of layoutEffects.splice(0)) effect()
  const cleanups = effects.splice(0).map((effect) => effect())
  const handler = listeners.get(CODEVALANCHE_STUDIO_NEW_CHAT_REQUESTED_EVENT)
  assert.ok(handler, "the New task listener is registered")
  log.length = 0
  handler!({ detail: { workspaceId: "ws" } } as unknown as Event)
  assert.equal(first.dictationOwner.cancelled, true, "New task cancels the owner that was recording")
  assert.ok(log.some((entry) => entry.startsWith("dispatch:ws:") && entry.endsWith(":chat/setPrompt") === false))
  assert.ok(log.includes("open:ws:draft-new:"), "New task's box is handed over, empty")
  assert.ok(log.includes("feedback") && log.includes("setError"))

  const next = render("B", "ws:B")
  assert.notEqual(next.dictationOwner, first.dictationOwner)
  assert.equal(next.dictationOwner.conversationKey, "ws:B")
  for (const cleanup of cleanups) if (typeof cleanup === "function") cleanup()
  assert.equal(listeners.has(CODEVALANCHE_STUDIO_NEW_CHAT_REQUESTED_EVENT), false)
})
