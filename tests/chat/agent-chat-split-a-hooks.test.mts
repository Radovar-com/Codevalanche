import assert from "node:assert/strict"
import test from "node:test"
import * as RealReact from "react"

/**
 * Chat split A (3 Dec): the send ledgers, the submit refs and the voice model
 * report left AgentChatContainer.tsx unchanged. React is replaced by a tiny
 * renderer that keeps refs by call order, so these checks see the same hook
 * order and the same effects the container had before the move.
 */
function createRenderer() {
  const slots: Array<{ current: unknown }> = []
  let cursor = 0
  let refCalls = 0
  const effects: Array<() => void> = []
  return {
    react: {
      ...RealReact,
      useRef: (initial: unknown) => {
        refCalls += 1
        const index = cursor++
        slots[index] ??= { current: initial }
        return slots[index]
      },
      useEffect: (effect: () => void) => { effects.push(effect) },
    },
    render<T>(hook: () => T): T {
      cursor = 0
      refCalls = 0
      effects.length = 0
      const result = hook()
      for (const effect of effects.splice(0)) effect()
      return result
    },
    reset() { slots.length = 0 },
    get refCalls() { return refCalls },
  }
}

test("the submit refs and the send ledgers keep their refs across renders and clear the same three on a new authority epoch", async (t) => {
  const renderer = createRenderer()
  t.mock.module("react", { exports: renderer.react })
  const { useAgentChatSendLedgers, useAgentChatSubmitRefs } = await import("../../app/studio/_components/containers/useAgentChatSendLedgers.ts")

  const submit = renderer.render(() => useAgentChatSubmitRefs())
  assert.equal(renderer.refCalls, 3, "three refs, in the container's order")
  assert.ok(submit.annotatedTurnInFlightRef.current instanceof Set)
  assert.ok(submit.isSubmittingRef.current instanceof Map)
  assert.ok(submit.queueHandOverChainRef.current instanceof Map)

  const ledgerRenderer = renderer
  ledgerRenderer.reset()
  const first = ledgerRenderer.render(() => useAgentChatSendLedgers<() => void>("identity:0"))
  const refCallsPerRender = ledgerRenderer.refCalls
  first.unconfirmedFollowUpsRef.current.set("workspace:A", {} as never)
  const materializing = first.materializingDraftsRef.current
  const latch = first.admissionCancelLatchRef.current

  const same = ledgerRenderer.render(() => useAgentChatSendLedgers<() => void>("identity:0"))
  assert.equal(ledgerRenderer.refCalls, refCallsPerRender, "the same hooks on every render")
  assert.equal(same.unconfirmedFollowUpsRef.current.size, 1, "the same epoch keeps the ledgers")

  const next = ledgerRenderer.render(() => useAgentChatSendLedgers<() => void>("identity:1"))
  assert.equal(next.unconfirmedFollowUpsRef.current.size, 0, "a new epoch forgets unconfirmed follow-ups")
  assert.equal(next.materializingDraftsRef.current, materializing, "materializing drafts survive the epoch")
  assert.equal(next.admissionCancelLatchRef.current, latch, "the admission cancel latch survives the epoch")
  assert.equal(next.queueClaimLedgerRef, first.queueClaimLedgerRef)
  assert.equal(next.failedSendRetryMarkersRef, first.failedSendRetryMarkersRef)
  assert.equal(next.committedFollowUpDoorsRef, first.committedFollowUpDoorsRef)
})

test("the voice model report fires once per change and the read-only catalog holds back an unchanged report", async (t) => {
  const renderer = createRenderer()
  t.mock.module("react", { exports: renderer.react })
  const { useAgentChatVoiceModelReport } = await import("../../app/studio/_components/containers/useAgentChatVoiceModelReport.ts")
  const reports: unknown[] = []
  const input = {
    selectedWorkspace: { id: "workspace" } as never,
    conversationId: "A",
    onSelectedVoiceModelChange: (selection: unknown) => reports.push(selection),
  }
  const render = (selectedChatModelId: string | null, readOnly: boolean, current = true) => renderer.render(() => useAgentChatVoiceModelReport({
    input,
    chat: { selectedChatModelId: selectedChatModelId ?? undefined, chatModelsReadOnlyPresentation: readOnly },
    selectedChatModelId,
    isActiveConversationChatStateCurrent: current,
  }))

  render("model-a", false, false)
  assert.deepEqual(reports, [], "nothing from a previous conversation's chat state")
  render("model-a", true)
  assert.deepEqual(reports, [], "a read-only catalog holds back the first, unchanged report")
  render("model-b", true)
  assert.deepEqual(reports, [{ workspaceId: "workspace", conversationId: "A", modelId: "model-b" }])
  render("model-b", false)
  assert.equal(reports.length, 2)
})
