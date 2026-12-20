import assert from "node:assert/strict"
import test from "node:test"

import { createAgentChatSubmitFixture } from "../_helpers/agentChatSubmitFixture.mts"

/**
 * P03 S3 (Send in one decision): the old wrappers around the decision did two things after an
 * accepted message -- they told the caller where it went (`onRouted`, voice mode) and lifted the
 * Figma chip's × for the next message. Both stay, only for an accepted message, in that order.
 */
const {
  dismissCodevalancheStudioFigmaContext,
  publishCodevalancheStudioFigmaContext,
  readCodevalancheStudioFigmaComposerContext,
} = await import("../../app/studio/_components/codevalancheStudioFigmaContextStore.ts")

const FIGMA = {
  conversationId: "conv",
  context: { url: "https://www.figma.com/design/AbCdEf0123456789/Checkout", fileName: "Checkout" },
  selectionKey: "AbCdEf0123456789",
}
const event = () => ({ preventDefault() {} }) as Parameters<ReturnType<typeof createAgentChatSubmitFixture>["entryActions"]["handleRunAgentLoop"]>[0]

function dismissedChip() {
  const panel = Symbol("panel")
  publishCodevalancheStudioFigmaContext(panel, FIGMA)
  dismissCodevalancheStudioFigmaContext()
  assert.equal(readCodevalancheStudioFigmaComposerContext("conv"), null, "the × hides the chip before the send")
  return () => publishCodevalancheStudioFigmaContext(panel, null)
}

test("a failed form preparation cancels the gesture without a rejected React handler or a send", async () => {
  const effects: string[] = []
  const failure = new Error("synthetic preparation failure")
  const fixture = createAgentChatSubmitFixture({
    ports: { runCodevalancheDesktopAgentProtocolDraft: async () => { effects.push("sent") } },
    entry: {
      input: { conversationId: "conv", setError: () => { effects.push("error") } },
      readNativePermissionForSubmit: () => { effects.push("permission"); throw failure },
    },
  })
  const gesture = { preventDefault() { effects.push("prevented") } } as ReturnType<typeof event>
  const run = fixture.entryActions.handleRunAgentLoop
  const submit = run.forForm(() => { effects.push("prepare"); throw failure })
  assert.equal(await submit(gesture), "refused")
  assert.deepEqual(effects, ["prepare", "prevented", "error"])
  // The caller of an already-prepared submission still receives the original rejection.
  await assert.rejects(run(gesture, null), error => error === failure)
  assert.deepEqual(effects, ["prepare", "prevented", "error", "prevented", "permission"])
})

test("an accepted send names its route, then lifts the Figma chip's ×", async () => {
  const closePanel = dismissedChip()
  const effects: string[] = []
  let started = 0
  const fixture = createAgentChatSubmitFixture({
    ports: { runCodevalancheDesktopAgentProtocolDraft: async () => { started += 1 } },
    entry: { chatInputRef: { current: { value: "Synthetic prompt" } as HTMLTextAreaElement } },
  })
  const outcome = await fixture.entryActions.handleRunAgentLoop(event(), null, {
    capturedAt: "2026-12-05T00:00:00.000Z",
    onRouted: (route) => {
      effects.push(`routed:${route}`)
      effects.push(`chip:${readCodevalancheStudioFigmaComposerContext("conv") ? "shown" : "hidden"}`)
    },
  })
  assert.equal(outcome, "accepted")
  assert.equal(started, 1)
  assert.deepEqual(effects, ["routed:run", "chip:hidden"], "the route is told first, the chip comes back after")
  assert.ok(readCodevalancheStudioFigmaComposerContext("conv"), "the next message carries the Figma file again")
  closePanel()
})

test("a refused send neither names a route nor lifts the ×", async () => {
  const closePanel = dismissedChip()
  const routes: string[] = []
  const fixture = createAgentChatSubmitFixture({
    entry: { chatInputRef: { current: { value: "Synthetic prompt" } as HTMLTextAreaElement } },
  })
  const readOnly = createAgentChatSubmitFixture({
    entry: { input: { ...fixture.entryPorts.input, readOnlyReason: "read-only" }, chatInputRef: fixture.entryPorts.chatInputRef },
  })
  const outcome = await readOnly.entryActions.handleRunAgentLoop(event(), null, { onRouted: (route) => { routes.push(route) } })
  assert.equal(outcome, "refused")
  assert.deepEqual(routes, [])
  assert.equal(readCodevalancheStudioFigmaComposerContext("conv"), null, "the chip stays dismissed")
  closePanel()
})
