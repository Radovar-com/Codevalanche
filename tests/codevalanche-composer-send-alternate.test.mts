// Drumul zilei (28 Nov 2026): Steer or Queue for ONE message, without Settings.
// Enter keeps the setting; Ctrl+Enter (⌘↩ on a Mac) sends this one message the other way.
import "./_helpers/codevalancheTestSandboxIsolate.mts"
import assert from "node:assert/strict"
import test from "node:test"
import { readFileSync } from "node:fs"
import { registerRepositoryImportResolution } from "./_helpers/sessionTestHelpers.mts"
import { createAgentChatSubmitFixture } from "./_helpers/agentChatSubmitFixture.mts"

registerRepositoryImportResolution()
const { resolveCodevalancheComposerAlternateFollowUpBehavior, resolveCodevalancheComposerFollowUpBehaviorForMessage } =
  await import("../lib/ai/codevalancheComposerFollowUpContract.ts")
const { buildCodevalancheStudioComposerRunningPlaceholder } = await import("../app/studio/_components/codevalancheStudioComposerRunningPlaceholder.ts")
const { CODEVALANCHE_KEYBOARD_SHORTCUTS, formatCodevalancheKeyboardShortcutById } = await import("../lib/ui/keyboard-shortcuts.ts")

const STEER = { steerSupported: true, effectiveBehavior: "steer" as const, unsupportedReason: null }
const QUEUE = { steerSupported: true, effectiveBehavior: "queue" as const, unsupportedReason: null }
const QUEUE_ONLY = { steerSupported: false, effectiveBehavior: "queue" as const, unsupportedReason: null }

test("the other send key is the opposite of the setting, and Steer only where the agent can take it", () => {
  assert.equal(resolveCodevalancheComposerAlternateFollowUpBehavior(STEER), "queue")
  assert.equal(resolveCodevalancheComposerAlternateFollowUpBehavior(QUEUE), "steer")
  assert.equal(resolveCodevalancheComposerAlternateFollowUpBehavior(QUEUE_ONLY), null, "no steering where the harness cannot")
  assert.equal(resolveCodevalancheComposerAlternateFollowUpBehavior(null), null)
  assert.equal(resolveCodevalancheComposerFollowUpBehaviorForMessage(STEER, false), "steer")
  assert.equal(resolveCodevalancheComposerFollowUpBehaviorForMessage(STEER, true), "queue")
  assert.equal(resolveCodevalancheComposerFollowUpBehaviorForMessage(QUEUE, true), "steer")
  assert.equal(resolveCodevalancheComposerFollowUpBehaviorForMessage(QUEUE_ONLY, true), "queue")
})

function runningEntry(capability: typeof STEER | typeof QUEUE) {
  const seed = createAgentChatSubmitFixture()
  const steered: Array<{ message: string; options: unknown }> = []
  const queued: string[] = []
  let prompt = "change of plan"
  const fixture = createAgentChatSubmitFixture({ entry: {
    chat: { ...seed.entryPorts.chat, agentPrompt: prompt, isRunningAgent: true },
    chatInputRef: { current: { get value() { return prompt } } } as never,
    agentChatRunActivity: { isRunning: true },
    followUpCapability: capability,
    activeStudioRunRegistry: { getServerRunId: () => "run_A" },
    steerRunningAgent: async (attempt, options) => { steered.push({ message: attempt.message, options }); return "delivered" },
    queueFollowUpPrompt: (async (_reason: string, message: string) => { queued.push(message); return "accepted" }) as never,
    steerPresentation: { project: () => undefined, readPrompt: () => prompt, restorePrompt: (m: string) => { prompt = m }, clearPrompt: () => { prompt = "" } },
  } })
  return {
    steered, queued,
    send: (alternate: boolean) => fixture.entryActions.handleRunAgentLoop({ preventDefault() {} } as never, null, alternate ? { followUpAlternate: true } : {}),
  }
}

test("Steer setting: Enter steers into the running agent, Ctrl+Enter queues this one message", async () => {
  const enter = runningEntry(STEER)
  assert.equal(await enter.send(false), "accepted")
  assert.deepEqual(enter.steered.map(s => s.message), ["change of plan"])
  assert.deepEqual(enter.queued, [])
  const ctrl = runningEntry(STEER)
  assert.equal(await ctrl.send(true), "accepted")
  assert.deepEqual(ctrl.steered, [], "nothing is steered")
  assert.deepEqual(ctrl.queued, ["change of plan"], "the message waits for the next turn")
})

test("Queue setting: Enter queues, Ctrl+Enter steers this one message and tells the container it was asked for", async () => {
  const enter = runningEntry(QUEUE)
  assert.equal(await enter.send(false), "accepted")
  assert.deepEqual(enter.steered, [])
  assert.deepEqual(enter.queued, ["change of plan"])
  const ctrl = runningEntry(QUEUE)
  assert.equal(await ctrl.send(true), "accepted")
  assert.deepEqual(ctrl.queued, [])
  assert.equal(ctrl.steered.length, 1)
  assert.deepEqual(ctrl.steered[0], { message: "change of plan", options: { steerChosenForThisMessage: true } })
})

test("the container lets a steer asked for on this message through, and only where the harness can steer", () => {
  const source = readFileSync(new URL("../app/studio/_components/containers/useAgentChatDelivery.ts", import.meta.url), "utf8")
  assert.match(source, /options\.heldAfterAnswer \|\| attempt\.mode === "now" \|\| options\.steerChosenForThisMessage\) && followUpCapability\.steerSupported/)
})

test("Ctrl+Enter is a registered composer shortcut, printed per platform", () => {
  const row = CODEVALANCHE_KEYBOARD_SHORTCUTS.find(entry => entry.id === "composer-send-alternate")
  assert.ok(row, "the shortcut is listed in Settings > Shortcuts")
  assert.equal(formatCodevalancheKeyboardShortcutById("composer-send-alternate", "other"), "Ctrl+Enter")
  assert.notEqual(formatCodevalancheKeyboardShortcutById("composer-send-alternate", "mac"), "Ctrl+Enter")
})

test("while the agent works the empty box names the other key, only where there is another way", () => {
  const t = (key: string, values?: Readonly<Record<string, string | number>>) => values ? `${key}(${values.shortcut})` : key
  assert.equal(buildCodevalancheStudioComposerRunningPlaceholder({ capability: STEER, t, platform: "other" }),
    "studio.composer.placeholderWhileRunning studio.composer.followUpAlternateQueueHint(Ctrl+Enter)")
  assert.equal(buildCodevalancheStudioComposerRunningPlaceholder({ capability: QUEUE, t, platform: "other" }),
    "studio.composer.placeholderWhileQueued studio.composer.followUpAlternateSteerHint(Ctrl+Enter)")
  assert.equal(buildCodevalancheStudioComposerRunningPlaceholder({ capability: QUEUE_ONLY, t, platform: "other" }), "studio.composer.placeholderWhileQueued")
  assert.equal(buildCodevalancheStudioComposerRunningPlaceholder({ capability: null, t, platform: "other" }), "studio.composer.placeholderWhileQueued")
})

test("the key reaches the submit only during a run, read once, and survives the voice re-submit", () => {
  const source = readFileSync(new URL("../app/studio/_components/useCodevalancheStudioComposerSubmitActions.ts", import.meta.url), "utf8")
  assert.match(source, /if \(redirect\.followUpAlternate\) alternateNextSubmitRef\.current = true/)
  assert.match(source, /alternateNextSubmitRef\.current = false\n/)
  const running = source.slice(source.indexOf("if (input.isRunningAgent) {\n      event.preventDefault()"), source.indexOf("event.preventDefault()\n    if (canSubmitLivePrompt"))
  assert.match(running, /\(event\.ctrlKey \|\| event\.metaKey\) && resolveCodevalancheComposerAlternateFollowUpBehavior/)
})
