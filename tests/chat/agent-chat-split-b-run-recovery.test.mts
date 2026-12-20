// Chat split B (3 Dec 2026): the pieces moved out of AgentChatContainer.tsx
// keep the container's behavior. The run presentation scope still writes only
// for a rendered run or the conversation on screen, the projection reset still
// clears the conversation's own projection, and the background-work row still
// hides for the conversation that answered it.
import assert from "node:assert/strict"
import test from "node:test"

import {
  createAgentChatDesktopAgentProjectionReset,
  createAgentChatRunPresentationScopes,
} from "../../app/studio/_components/containers/useAgentChatRunRecovery.ts"
import { createAgentChatBackgroundWork } from "../../app/studio/_components/containers/useAgentChatBackgroundWork.ts"
import type { StudioAgentRunContext } from "../../app/studio/_components/containers/useStudioRunController.ts"

test("the run presentation scope speaks for a rendered run or for the conversation on screen only", () => {
  const errors: Array<string | null> = []
  const toasts: string[] = []
  const activeConversationKeyRef = { current: "ws:a" }
  const rendered = new Set<string>()
  const { createRunPresentationScope, isRunPresentationCurrent } = createAgentChatRunPresentationScopes<string, string>({
    isAgentRunContextRendered: (runContext) => rendered.has(runContext.conversationKey),
    activeConversationKeyRef,
    setError: (message) => errors.push(message),
    setToast: (toast) => toasts.push(toast),
  })
  const onScreen = { conversationKey: "ws:b", presentationConversationKey: "ws:a" } as unknown as StudioAgentRunContext
  const elsewhere = { conversationKey: "ws:c", presentationConversationKey: "ws:c" } as unknown as StudioAgentRunContext

  assert.equal(isRunPresentationCurrent(onScreen), true)
  assert.equal(isRunPresentationCurrent(elsewhere), false)
  createRunPresentationScope(onScreen).setError("shown")
  createRunPresentationScope(elsewhere).setError("hidden")
  createRunPresentationScope(elsewhere).setToast("hidden toast")
  rendered.add("ws:c")
  createRunPresentationScope(elsewhere).setToast("rendered toast")
  // The check is made when the scope speaks, not when it is built.
  const later = createRunPresentationScope(onScreen)
  activeConversationKeyRef.current = "ws:z"
  later.setError("after switch")

  assert.deepEqual(errors, ["shown"])
  assert.deepEqual(toasts, ["rendered toast"])
})

test("the projection reset clears the conversation's own projection by its key", () => {
  const cleared: Array<[string, null]> = []
  const { clearDesktopAgentProjectionForNewRun } = createAgentChatDesktopAgentProjectionReset({
    input: { selectedWorkspace: { id: "ws", rootDir: "C:/fixture" } as never },
    modelAuthorityIdentity: "tenant:user",
    setDesktopAgentProjectionForConversation: (conversationKey, projection) => { cleared.push([conversationKey, projection]) },
  })
  clearDesktopAgentProjectionForNewRun("conversation-1")
  assert.equal(cleared.length, 1)
  assert.equal(cleared[0]![1], null)
  assert.match(cleared[0]![0], /conversation-1/u)
})

test("the background-work row is hidden only for the conversation that dismissed it", () => {
  let reads = 0
  const build = (dismissedBackgroundWorkKey: string | null) => createAgentChatBackgroundWork({
    input: { selectedWorkspace: { id: "ws" } as never },
    activeConversationKey: "ws:a",
    dismissedBackgroundWorkKey,
    setDismissedBackgroundWorkKey: () => undefined,
    readBackgroundWork: () => { reads += 1; return undefined },
    runActive: false,
    droppedBackgroundWork: null,
    desktopAgentProjectionRunId: null,
    desktopAgentActionPresentation: { setError: () => undefined },
  })
  assert.equal(build("ws:a").backgroundWorkRow, null)
  assert.equal(reads, 0, "a dismissed row does not read the telemetry")
  build("ws:other")
  assert.equal(reads, 1)
})
