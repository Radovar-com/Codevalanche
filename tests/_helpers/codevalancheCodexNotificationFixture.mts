export async function makeCodexNotificationFixture(calls: string[]) {
  const { createCodexNotificationHandler } = await import("../../lib/desktop/codexCliRunNotificationOwner.ts")
  const state = { threadId: null, turnId: null, planSteps: [], planCurrentStepId: null, activePlanActivityItemId: null, planActivity: null, assistantMessage: "", attachmentAcknowledged: true, usage: null, contextWindow: null, terminalSettled: false } as never
  return createCodexNotificationHandler({
    apiKey: null, pendingFileChangePaths: new Map(), readNestedId: (v: unknown) => (v && typeof v === "object" && typeof (v as { id?: unknown }).id === "string" ? (v as { id: string }).id : null),
    emitProtocolEvent: () => {}, observePluginMcpStartup: () => {}, startPrefillWaiting: () => calls.push("start"), stopPrefillWaiting: () => calls.push("stop"),
    emitAgentPlan: () => {}, itemCounts: {}, emitSteerPickups: () => {}, attachments: [], hasExactAttachmentAcknowledgement: () => true,
    steerPickups: { noteTurnEnded() {} } as never, selectedModelId: "creator-local:x", choice: { connectionId: "c" }, readLocalEngineContextWindow: () => null,
    credentialRoute: "local_engine", usageEnv: {}, signInScope: null, observedRateLimitWindows: { current: [] }, onTokenUsage: () => {}, onTransportError: () => {}, terminalResolve: () => {},
  } as never, state)
}
