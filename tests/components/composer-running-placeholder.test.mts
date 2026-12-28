import assert from "node:assert/strict"
import test from "node:test"
import { HookFixture, nodes } from "../_helpers/codevalancheSettingsOwnershipHarness.mts"
import { registerRepositoryImportResolution } from "../_helpers/sessionTestHelpers.mts"

registerRepositoryImportResolution()
const { resolveCodevalancheStudioComposerSendStop } = await import("../../app/studio/_components/codevalancheStudioComposerSubmitGate.ts")
const { buildCodevalancheStudioComposerRunningPlaceholder } = await import("../../app/studio/_components/codevalancheStudioComposerRunningPlaceholder.ts")
// The registry's Windows chord, so the expected text does not depend on the machine running the test.
const placeholderOnWindows = (input: Parameters<typeof buildCodevalancheStudioComposerRunningPlaceholder>[0]) =>
  buildCodevalancheStudioComposerRunningPlaceholder({ ...input, platform: "other" })

function placeholder(capability: unknown, overrides: Record<string, unknown> = {}) {
  const file = "app/studio/_components/CodevalancheStudioComposerEditorRowView.tsx"
  const EditorLine = new HookFixture().load(file, ["ComposerEditorLine"], {
    PLAYLIST_TEST_IDS: { send: "send", stop: "stop" }, studioT: (key: string) => key,
    CodevalancheStudioComposerTextarea: "textarea", SimpleTooltip: "tooltip", Button: "button", CornerDownLeft: "icon", Square: "icon", Spinner: "spinner",
    TOOLTIP_OFFSET_INSIDE_CARD: 8,
  }).leaf()
  const fixture = new HookFixture()
  fixture.load(file, ["CodevalancheStudioComposerEditorRow", "editorPlaceholder"], {
    EditorLine, resolveCodevalancheStudioComposerSendStop, useLayoutEffect: fixture.hooks.useEffect,
    studioT: (key: string) => key,
    resolveCodevalancheStudioNewTaskPlaceholderKey: () => "new-task",
    useCodevalancheStudioComposerRecipient: () => null,
    useContext: () => false, WorkshopBeside: null,
    buildCodevalancheStudioComposerRunningPlaceholder: placeholderOnWindows,
  })
  fixture.render({ input: { selectedWorkspace: { id: "project" }, isRunningAgent: true, agentPrompt: "", onChangeAgentPrompt() {}, followUpCapability: capability, ...overrides },
    canQueuePrompt: true, canSubmitPrompt: true, composerTextareaDisabled: false, composerReadOnlyReason: null,
    followUpNotice: null, isNewConversationDraft: false, slashMenuCommands: [], slashCommandMenuOpen: false })
  return nodes(fixture.tree).find(node => node.type === "textarea")!.props.placeholder
}

test("a running composer promises a next step only when its resolved capability is Steer", () => {
  // Drumul zilei (28 Nov 2026): where the message can also go the other way, the box names the key.
  assert.equal(placeholder({ effectiveBehavior: "steer", steerSupported: true }), "studio.composer.placeholderWhileRunning studio.composer.followUpAlternateQueueHint")
  assert.equal(placeholder({ effectiveBehavior: "queue", steerSupported: true }), "studio.composer.placeholderWhileQueued studio.composer.followUpAlternateSteerHint")
  for (const capability of [null, undefined, { effectiveBehavior: "queue", steerSupported: false, unsupportedReason: "unavailable" }]) {
    assert.equal(placeholder(capability), "studio.composer.placeholderWhileQueued", JSON.stringify(capability))
  }
})

test("idle and projectless composers keep their existing context-specific wording", () => {
  assert.equal(placeholder({ effectiveBehavior: "queue" }, { isRunningAgent: false }), "studio.core.describeWhatToChangeInThisProject")
  assert.equal(placeholder(null, { selectedWorkspace: null }), "studio.core.selectOrCreateAProjectFirst")
  assert.equal(placeholder(null, { isRunningAgent: false, selectedWorkspace: { id: "task", reservedRole: "tasks_home" } }), "studio.core.askCodevalancheAnything")
})

test("an attachment that has to wait cannot promise to steer or an alternate keyboard shortcut", () => {
  for (const behavior of ["steer", "queue"]) {
    const cap = { effectiveBehavior: behavior, steerSupported: true }
    for (const status of ["pending", "ready"]) {
      assert.equal(placeholder(cap, {pendingAttachments:[{status}]}), "studio.composer.placeholderWhileQueued")
    }
    assert.equal(placeholder(cap,{pendingAttachments:[{status:"error"}]}), placeholder(cap))
  }
})
