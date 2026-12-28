/**
 * The composer as the owner sees it, mounted from the real view with the real
 * stylesheet (owner reports, 7 Oct 2026):
 *
 *  - item 11: the first typed letter turned the one-row composer into two rows;
 *  - item 10: the focused composer drew a mint ring;
 *  - item 8: on a narrow panel the run bar broke onto two rows ("Full access"
 *    under the +).
 *
 * And the owner's request of 9 Oct 2026: the microphone moves from beside Send
 * to the run bar, between "+" and the permission chip, so the editor row is the
 * draft and a smaller Send.
 *
 * And the owner's decision of 10 Oct 2026, "like Claude": the editor stays
 * beside Send at every length. The text wraps before Send, the box grows, and
 * Send stays on the last line; the draft no longer stacks over Send.
 *
 * The view, its editor row, the shared textarea, the permission picker, the
 * model, effort and context controls and both layout hooks are the product's
 * own. Only the voice controls (two fixed-size buttons in one box here, like
 * the real idle microphone), the companion, the banner stack and the preview
 * dialog are stood in for -- except in the microphone test, which mounts the
 * real voice mode and recorder and stands in only for what they drive (the
 * microphone hardware, the voice-mode controller, the keymap).
 */
import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"
import { taskSourceKey } from "../../app/studio/_components/taskIntake.ts"
import { wrapCodevalancheUntrustedData } from "../../lib/agent/codevalancheUntrustedDataEnvelope.ts"
import { parseGithubTaskInput } from "../../lib/codevalanche/workspace/git/githubTaskInput.ts"
import type { CodevalancheVoiceModeSurface } from "../../app/studio/_components/codevalancheVoiceModeContract.ts"

import { CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { mountMotionRegression } from "../_helpers/codevalancheMotionRegression.mts"

const LONG_MODEL_LABEL = "claude-opus-4-1-20250805-extended-thinking-preview"

const ENTRY = `
  import React from "react";
  import { createRoot } from "react-dom/client";
  import { flushSync } from "react-dom";
  import { TooltipProvider } from "@/components/ui/tooltip";
  import { getChatModelAvailableIntelligence, toCodevalancheChatModelPolicyOption } from "@/app/studio/_components/codevalancheChatModelPolicy";
  import { CodevalancheStudioChatComposerView } from "@/app/studio/_components/CodevalancheStudioChatComposerView";
  import { useCodevalancheStudioComposerFooterLayout } from "@/app/studio/_components/useCodevalancheStudioComposerFooterLayout";
  import { useCodevalancheStudioComposerEditorLayout } from "@/app/studio/_components/useCodevalancheStudioComposerEditorLayout";
  import { readCodevalancheStudioNativePermissionCatalog } from "@/app/studio/_components/codevalancheStudioNativePermissionModel";
  import { CodevalancheStudioCoordinatorContext } from "@/app/studio/_components/codevalancheStudioCoordinatorContext";
  import { CODEVALANCHE_VOICE_MODE_DEFAULT_PREFERENCES } from "@/app/studio/_components/codevalancheVoiceModePreferences";
  import { useCodevalancheStudioVoiceReply } from "@/app/studio/_components/useCodevalancheStudioVoiceReply";
  import { CODEVALANCHE_NATURAL_VOICE_ENDPOINT } from "@/lib/codevalanche/voice/codevalancheNaturalVoiceContract";

  import { detectCodevalancheComposerVoiceCapability, resolveCodevalancheComposerVoiceAffordance } from "@/app/studio/_components/codevalancheComposerVoiceModel";
  window.__voiceRefusal = () => resolveCodevalancheComposerVoiceAffordance({
    capability: detectCodevalancheComposerVoiceCapability({ isSecureContext: false }),
    hasSelectedWorkspace: true, engine: { kind: "none" },
  });

  // Native preference reads are an explicit transport boundary of this layout fixture.
  // Voice tooltips must not depend on DNS for the synthetic component origin.
  const fixtureFetch = window.fetch.bind(window);
  window.fetch = (url, options) => {
    if (String(url).includes('/api/codevalanche-desktop/settings')) return Promise.resolve(Response.json({ok:true,settings:{}}));
    if (String(url).endsWith(CODEVALANCHE_NATURAL_VOICE_ENDPOINT) && options?.body === JSON.stringify({action:"warm"}))
      return Promise.resolve(Response.json({ok:true}));
    return fixtureFetch(url, options);
  };
  const emptyTurns = [];
  window.__quickSends = [];

  const noop = () => {};
  const catalog = readCodevalancheStudioNativePermissionCatalog({ ok: true, harnessId: "codex", providerSupported: true,
    profiles: [":read-only", ":workspace", ":danger-full-access"].map((id) => ({ id, description: null, allowed: true })) });
  const modelChoice = { driverId: "codex", connectionId: "fixture-account", modelId: "fixture-model", harnessId: "codex" };
  const model = { id: "codex:fixture-model", label: "${LONG_MODEL_LABEL}", provider: "codex", modelChoice };

  function Harness() {
    const [width, setWidth] = React.useState(760);
    const [value, setValue] = React.useState("");
    const [recording, setRecording] = React.useState(false);
    const [scenario, setScenario] = React.useState({status:"live", failed:false, reason:null});
    // The start page (empty new conversation) in a column as tall as the real one.
    const [draft, setDraft] = React.useState(false);
    // This composer as the project coordinator's own (Maintainer, 17 Nov 2026: with its permission selector, as its agents).
    const [coordinator, setCoordinator] = React.useState(false);
    const [, setPaint] = React.useState(0);
    const chatInputRef = React.useRef(null);
    const chatScrollRef = React.useRef(null);
    const voiceFinishRef = React.useRef(null);
    const voiceModeReplyRef = useCodevalancheStudioVoiceReply(emptyTurns);
    const fileInputRef = React.useRef(null);
    const folderInputRef = React.useRef(null);
    const { composerFormRef, composerFooterLayout } = useCodevalancheStudioComposerFooterLayout();
    useCodevalancheStudioComposerEditorLayout({ textareaRef: chatInputRef, value, densityScale: 1,
      isVoiceRecording: recording, layoutKey: false });
    React.useLayoutEffect(() => {
      window.__composer = { setWidth: (next) => flushSync(() => setWidth(next)), setValue: (next) => flushSync(() => setValue(next)),
        setScenario: (next) => flushSync(() => setScenario(next)), repaint: () => flushSync(() => setPaint((count) => count + 1)), setDraft: (next) => flushSync(() => setDraft(next)),
        setCoordinator: (next) => flushSync(() => setCoordinator(next)) };
    });
    const individual = scenario.individual && !coordinator;
    const input = {
      isRunningAgent: false, isSubmittingPrompt: false, recoveryContinuePending: false, desktopAgentProjection: null,
      selectedWorkspace: { id: "workspace", name: individual ? "Tasks" : "Fixture", reservedRole: individual ? "projectless_task" : null, rootDir: "C:/fixture", gitInitialized: false }, conversationId: "conversation",
      composerDraftStorageSubject: {tenantId:"tenant",userId:"user"},
      onRunAgentLoop: async (_, __, context) => {
        window.__quickSends.push([chatInputRef.current.value,context.githubTaskContext]);
        return "accepted";
      },
      chatInputRef, chatScrollRef, agentPrompt: value, onChangeAgentPrompt: setValue, onStopAgentRun: noop,
      composerReferences: [], queuedPrompts: [],
      pendingAttachments: [], attachmentFeedback: null, attachmentCapabilityNotice: null, composerAnnotationChips: null,
      onRemoveAttachment: noop, onDismissAttachmentFeedback: noop, onDismissAttachmentCapabilityNotice: noop, onAddAttachmentFiles: noop,
      selectedChatModel: model, selectedChatModelId: model.id, defaultChatModelId: model.id,
      nativePermissionCatalog: catalog, nativePermissionDiscoveryStatus: "ready", nativePermissionPolicyReady: true,
      nativePermissionVocabulary: null, nativePermissionPreferredProfileId: ":danger-full-access",
      nativePermission: { contractId: "codex", value: ":danger-full-access", native: { permissions: ":danger-full-access" } },
      onSelectNativePermission: noop, onRetryNativePermissionDiscovery: noop,
      chatModelsStatus: scenario.status, chatModelsLoadFailed: scenario.failed, chatModelPickerOpen: false, onSetChatModelPickerOpen: noop, chatModelPickerRef: { current: null },
      orderedChatModelOptions: [model], nativeChatModelOptions: [model], chatModelAccountSelections: {},
      selectedChatModelIntelligence: "max", selectedChatModelIntelligenceLabel: "Max",
      selectedChatModelShortLabel: "${LONG_MODEL_LABEL}", selectedChatModelTriggerShortLabel: "${LONG_MODEL_LABEL}",
      chatModelTriggerLabel: "${LONG_MODEL_LABEL}", chatModelTriggerTitle: "${LONG_MODEL_LABEL}",
      onSelectChatModelIntelligence: noop, onSelectChatModelWithIntelligence: noop, onSelectChatModelId: noop, onSetChatModelPickerView: noop,
      ...(scenario.connect ? {
        selectedChatModelIntelligence:null, selectedChatModelIntelligenceLabel:null,
        selectedChatModel:null, selectedChatModelId:null, defaultChatModelId:null, orderedChatModelOptions:[], nativeChatModelOptions:[],
        selectedChatModelShortLabel:"No model available", selectedChatModelTriggerShortLabel:"No model available",
        chatModelTriggerLabel:"No model available", chatModelTriggerTitle:"No model available",
      } : {}),
      onRetryChatModels: noop, contextOccupancySnapshot: null, dictationOwnerId: "owner", onAppendVoiceTranscript: noop,
    };
    const levels = scenario.connect
      ? getChatModelAvailableIntelligence(toCodevalancheChatModelPolicyOption(input.selectedChatModel))
      : ["low", "medium", "high", "max"];
    // 240 px above (was 220): the lighter composer of 10 Nov 2026 is shorter, and the voice menu needs its own height above the microphone to open upward, as it does at the bottom of a real window.
    const surface = coordinator ? { workspaceId: "workspace", workspaceName: "Fixture", conversationId: "conversation", summary: {coordinatorConversationId:"conversation",lifecycle:"active"}, overview: null, discovery: null,
      activeTab: "overview", setActiveTab: noop, refresh: noop, openThread: noop, control: async () => {}, onSettings: noop,
      modelPickerRequest: null, requestModelPicker: noop, modelPickerOpened: noop, setComposerModel: noop } : null;
    return <CodevalancheStudioCoordinatorContext.Provider value={surface}><TooltipProvider><div data-studio-viewport style={{ width, paddingTop: draft ? 0 : 240 }} className="bg-[var(--codevalanche-studio-panel-bg)]">
      <div className="flex flex-col" data-testid="fixture-column" style={draft ? { height: 680 } : undefined}>
        <CodevalancheStudioChatComposerView
          input={input}
          attachmentPreviewState={{ previewAttachment: null, attachmentPreviewZoom: 1, openAttachmentPreview: noop, closeAttachmentPreview: noop, adjustAttachmentPreviewZoom: noop }}
          projectContextOwner={{ isCreatingContextWorkspace: false, contextWorkspaceError: null, handleAdoptFolder: noop, handleCreateContextWorkspace: async () => null,
            additionalFolderPaths: [], removeAdditionalFolder: noop, environmentSelection: null, setEnvironmentSelection: noop }}
          referenceActions={{ handleProjectPickerOpenChange: noop, selectComposerWorkspace: noop, selectComposerIndividualTask: async () => {},
            setSlashCommandTriggerFromTextarea: noop, dismissComposerTriggerMenu: noop, focusComposerAt: noop, insertComposerTrigger: noop,
            openSlashCommandMenuFromAddMenu: noop, applyComposerReferencePick: noop, removeComposerReference: noop, executeSlashCommand: noop }}
          submitActions={{ handleComposerFormSubmit: (event) => event.preventDefault(), handleComposerKeyDown: noop, handlePasteAttachment: noop,
            prepareComposerFormSubmit: (event, githubTaskContext) => ({ context: {githubTaskContext: githubTaskContext ?? null} }),
            handleSelectCheckout: noop, ingestComposerLargeText: () => false, openComposerAttachmentPicker: noop, syncAgentPromptFromTextarea: noop }}
          activeSlashCommandDescendant={undefined} attachmentPreviewZoomPercent={100} canQueuePrompt={false} canSubmitPrompt={!scenario.connect && !scenario.reason && value.trim().length > 0}
          composerAttachmentAffordance={{ enabled: true, disabledReason: null }} composerBannerStack={[]}
          composerFooterLayout={composerFooterLayout} composerFormRef={composerFormRef} composerReadOnlyReason={null}
          composerReferenceBlockingNotice={null} composerReferenceEntries={[]} composerReferencesDeliverable={false}
          composerTextareaDisabled={false} composerTriggerMenu={null} dismissedComposerTriggerTokenRef={{ current: null }}
          fastModeAvailability={{ available: false }} fastModeBindingKey={null} fastModeEnabled={false}
          fileInputRef={fileInputRef} filteredProjectWorkspaces={[]} folderInputRef={folderInputRef} followUpNotice={null}
          hasComposerBannerStack={false} hasComposerTopChrome={false} hasGoalCardContent={false} hasOperationalComposerBanners={false}
          isDraggingFiles={false} isIndividualTaskContext={individual} isNewConversationDraft={draft}
          isVoiceRecording={recording} noModelNotice={scenario.connect ? "connect" : null} projectPickerOpen={false} projectPickerQuery="" projectPickerWorkspaces={[]}
          projectSwitchStatus={null} queueBanner={undefined} queuedSteerPanelProps={{}} retainedContextOccupancy={null}
          runPlanHudView={{ visible: false }} selectedChatModelBaseEffortLevels={levels} selectedChatModelEffortLevels={levels}
          selectedChatModelPolicyOption={null} selectedModelReason={scenario.reason} selectedProjectLabel={individual ? "Individual task" : "Fixture"}
          setComposerTriggerMenu={noop} setFastModeSelection={noop} setIsDraggingFiles={noop} setIsVoiceRecording={setRecording}
          setProjectPickerQuery={noop} setSlashCommandActiveIndex={noop} showProjectPicker={draft} slashCommandActiveIndex={0}
          slashCommandMenuOpen={false} slashCommandMenuRef={{ current: null }} slashCommandOptions={[]} slashCommandsDisabledReason={null}
          slashCommandNotice={null} slashMenuCommands={[]} studioTranslator={{ t: (key) => key }} sendVoiceModeUtterance={async () => "accepted"}
          tasksHomeWorkspace={null} voiceDictation={{ engine: { kind: "local" }, engineLabel: null, transcribe: async () => ({ text: "" }), voiceModePreferences: CODEVALANCHE_VOICE_MODE_DEFAULT_PREFERENCES }}
          voiceFinishRef={voiceFinishRef} voiceModeOwnerId="owner" voiceModeReplyRef={voiceModeReplyRef}
        />
      </div>
    </div></TooltipProvider></CodevalancheStudioCoordinatorContext.Provider>;
  }
  createRoot(document.getElementById("root")).render(<Harness />);
  window.__ready = true;
`

const BASE_STUBS = {
  "lib/localization/codevalancheSettingsLocalization": "exports.translateCodevalancheSettings = (key) => key;",
  "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB + `
    exports.translateCodevalancheStudioMessage = (message) => typeof message === "string" ? message : exports.translateCodevalancheStudio(message.key, message.values);
    exports.createCodevalancheStudioMessage = (key, values) => ({ key, values });
  `,
  "lib/localization/codevalancheLocalizationRuntime": 'exports.useCodevalancheTextDirection = () => "ltr"; exports.readCodevalancheTextDirection = () => "ltr";',
  "app/studio/_components/CodevalancheStudioCompanionMount": "exports.CodevalancheStudioCompanionMount = () => null;",
  "app/studio/_components/CodevalancheStudioComposerBannerStack": "exports.CodevalancheStudioComposerBannerStack = () => null;",
  "app/studio/_components/CodevalancheStudioChatAttachmentPreviewDialog": "exports.CodevalancheStudioChatAttachmentPreviewDialog = () => null;",
  "app/studio/_components/CodevalancheStudioChatProjectContextPicker": "const React = require('react'); exports.CodevalancheStudioChatProjectContextPicker = props => props.presentation === 'heading' ? React.createElement('button', { type: 'button' }, props.selectedProjectLabel) : null;",
  "app/studio/_components/CodevalancheStudioComposerEnvironmentPicker": "exports.CodevalancheStudioComposerEnvironmentPicker = () => null;",
  "app/studio/_components/CodevalancheStudioSlashCommandMenu": "exports.CodevalancheStudioSlashCommandMenu = () => null;",
  "app/studio/_components/useCodevalancheModelFavorites": "exports.useCodevalancheModelFavorites = () => ({ version: 1, items: [] });",
  "app/studio/_components/useCodevalancheModelFavoritesToggle": "exports.useCodevalancheModelFavoritesToggle=()=>async()=>\"failed\";",
}

const STUBS = {
  ...BASE_STUBS,
  // Two fixed-size controls standing in for the microphone and its menu, in
  // one box like the real recorder's idle microphone.
  "app/studio/_components/CodevalancheComposerVoiceMode": `
    exports.CodevalancheComposerVoiceMode = (props) => props.renderIdle({ start() {}, shortcutLabel: null, noticeId: "voice-notice" });
  `,
  "app/studio/_components/CodevalancheComposerVoiceRecorder": `
    const React = require("react");
    exports.CodevalancheComposerVoiceRecorder = () => React.createElement("div", { style: { display: "inline-flex", flex: "none" } },
      React.createElement("button", { type: "button", "aria-label": "Dictate", style: { width: 32, height: 32, flex: "none" } }),
      React.createElement("button", { type: "button", "aria-label": "Voice options", style: { width: 20, height: 32, flex: "none" } }));
  `,
}

/**
 * The real voice mode and recorder. What they drive is stood in for: the
 * voice-mode controller (idle, or listening when a test sets
 * `window.__voiceSurface`), the recorder's phase (the shell's own UI-state
 * override seam, read from `window.__recorderPhase`), the microphone hardware
 * (never opened), the keymap and the install dialog.
 */
type VoiceScenario = Partial<Pick<CodevalancheVoiceModeSurface, "active" | "phase" | "level" | "blocked">>

// Serialized into the browser. Scenario changes keep the same controller contract.
function layoutVoiceSurface({ preferences }: Pick<CodevalancheVoiceModeSurface, "preferences">): CodevalancheVoiceModeSurface {
  const voices = [{ voiceURI: "fixture", name: "Fixture", lang: "en", localService: true, isDefault: true }]
  return {
    active: false, starting: false, phase: "idle", level: 0, blocked: null, refusal: null, speechFailed: false,
    preferences, voices, speechAvailability: { kind: "available", voices },
    stop() {}, toggle() {}, togglePause() {}, updatePreferences() {}, readOutputLevel: () => null,
    ...(window as typeof window & { __voiceSurface?: VoiceScenario }).__voiceSurface,
  }
}

const REAL_VOICE_STUBS = {
  ...BASE_STUBS,
  "app/studio/_components/useCodevalancheVoiceMode": `exports.useCodevalancheVoiceMode = ${layoutVoiceSurface};`,
  "lib/ui/codevalancheKeymapRuntime": "exports.useCodevalancheKeymap = () => [];",
  "app/studio/_components/codevalancheVoiceModeShortcut": "exports.formatCodevalancheVoiceModeShortcut = () => null; exports.resolveCodevalancheVoiceModeShortcut = () => false;",
  "app/studio/_components/CodevalancheComposerVoiceInstallDialog": "exports.CodevalancheComposerVoiceInstallDialog = () => null;",
  "app/studio/_components/containers/codevalancheStudioUiStateOverride": "exports.useCodevalancheStudioUiStateOverride = () => window.__recorderPhase ? { voiceDictation: { phase: window.__recorderPhase } } : null;",
  "app/studio/_components/codevalancheComposerVoiceCapture": `
    class CodevalancheVoiceCaptureFailure extends Error { constructor(reason, message) { super(message); this.reason = reason; } }
    exports.CodevalancheVoiceCaptureFailure = CodevalancheVoiceCaptureFailure;
    exports.startCodevalancheVoiceCapture = async () => { throw new CodevalancheVoiceCaptureFailure("device-unavailable", "No microphone in this fixture."); };
  `,
}

type ComposerFixture = Awaited<ReturnType<typeof mountMotionRegression>>
type ModelScenario = {
  status: "loading" | "fallback" | "live"
  failed: boolean
  connect?: boolean
  individual?: boolean
  reason: null | { message: { key: string; values?: { model: string } }; detail: null; fix: string }
}
type ComposerWindow = typeof window & { __composer: {
  setDraft(value: boolean): void
  setScenario(value: ModelScenario): void
  setCoordinator(value: boolean): void
  setWidth(width: number): void
  setValue(value: string): void
} }

async function mountComposer(t: TestContext, options: { realVoice?: boolean; guest?: boolean } = {}): Promise<ComposerFixture> {
  const guestStubs = Object.fromEntries(Object.entries(REAL_VOICE_STUBS).filter(
    ([key]) => !key.endsWith("ChatProjectContextPicker") && !key.endsWith("ComposerEnvironmentPicker"),
  ))
  return mountMotionRegression(t, { entry: options.guest ? ENTRY.replaceAll(LONG_MODEL_LABEL, "Atlas") : ENTRY, stubsBySpec: options.guest ? {} : { "lucide-react": CODEVALANCHE_ICON_STUB },
    stubsByModule: options.guest ? guestStubs : options.realVoice ? REAL_VOICE_STUBS : STUBS }, {
    // Chromium exposes the recording APIs only on a secure origin. Playwright serves this page locally.
    origin: options.realVoice ? "https://codevalanche-voice-layout.test" : undefined,
    viewport: { width: 900, height: 700 },
  })
}

test("project quick send waits for dismissal of an existing GitHub task", async t => {
  const { page, errors } = await mountComposer(t)
  page.setDefaultTimeout(5000)
  await page.route("**/api/codevalanche/workspaces/workspace/projects?*", route =>
    route.fulfill({ json: { ok: true, view: { commands: [], last: null } } }))
  const permalink = "https://github.com/octo/repo/issues/7"
  const context = wrapCodevalancheUntrustedData({ source: "GitHub issue octo/repo",
    content: "Source: " + permalink + "\n\nTitle: Example\n\nDescription:\nFollow up" })
  await page.route("**/api/codevalanche/workspaces/workspace/github-task", route => route.fulfill({
    json: { ok: true, task: { target: parseGithubTaskInput(permalink), title: "Example", context,
      unavailableFiles: [], truncated: false } },
  }))
  await page.route("**/api/codevalanche/workspaces/workspace/conversation?*", route =>
    route.fulfill({ json: { ok: true } }))
  {
    const key = taskSourceKey({ tenantId: "tenant", userId: "user" }, "workspace", parseGithubTaskInput(permalink)!)
    assert.ok(key)
    await page.evaluate(key => localStorage.setItem(key, "other"), key)
  }
  const editor = page.getByTestId("codevalanche-composer-editor-row").locator("textarea")
  await editor.evaluate((element, link) => {
    const clipboardData = new DataTransfer()
    clipboardData.setData("text/plain", link)
    element.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData }))
  }, permalink)
  const card = page.locator('a[href*="conversationId=other"]')
  await card.waitFor()
  const open = async () => {
    await page.getByRole("button", { name: "Open add menu" }).press("Enter")
    await page.getByTestId("project-actions-open").press("Enter")
    await page.getByTestId("project-action-test").waitFor()
  }
  const sends = () => page.evaluate(() => (window as typeof window & { __quickSends: unknown[] }).__quickSends)
  await open()
  assert.equal(await page.locator('[data-testid^="send-action-"]').count(), 0)
  await page.keyboard.press("Escape")
  await page.getByTestId("project-actions").waitFor({ state: "detached" })
  assert.equal(await editor.inputValue(), "")
  assert.deepEqual(await sends(), [])
  await page.getByRole("button", { name: "Cancel", exact: true }).click()
  await card.waitFor({ state: "detached" })
  await open()
  const request = await page.getByTestId("project-action-test").innerText()
  await page.getByTestId("send-action-test").click()
  await page.getByTestId("project-actions").waitFor({ state: "detached" })
  assert.deepEqual(await sends(), [[request, null]])
  assert.deepEqual(errors, [])
})

async function editorGeometry(fixture: ComposerFixture) {
  return fixture.page.evaluate(() => {
    const row = document.querySelector("[data-testid='codevalanche-composer-editor-row']") as HTMLElement
    const textarea = row.querySelector("textarea") as HTMLTextAreaElement
    const send = (row.querySelector("button[type='submit']") as HTMLElement).getBoundingClientRect()
    const surface = row.closest(".cv-composer-surface") as HTMLElement
    const box = textarea.getBoundingClientRect()
    const style = getComputedStyle(textarea)
    const padding = Number.parseFloat(style.paddingTop) + Number.parseFloat(style.paddingBottom)
    return {
      // Send to the right of the draft and within its height: beside it, never under it.
      sendBeside: send.left >= box.right && send.top >= box.top && send.bottom <= box.bottom,
      lines: Math.round((textarea.scrollHeight - padding) / Number.parseFloat(style.lineHeight)),
      surfaceHeight: surface.getBoundingClientRect().height,
      textareaHeight: box.height,
      focused: document.activeElement === textarea,
      caret: textarea.selectionStart,
    }
  })
}

// RETITLED 10 Oct 2026 (owner, "like Claude"): it used to end "it stacks only
// when the draft no longer fits"; the composer no longer stacks at all.
test("item 11: the first letter keeps the one-row composer; a draft that no longer fits wraps beside Send", async (t) => {
  const fixture = await mountComposer(t)
  const { page } = fixture
  const textarea = page.locator("[data-testid='codevalanche-composer-editor-row'] textarea")
  await textarea.focus()
  const empty = await editorGeometry(fixture)
  assert.equal(empty.lines, 1)
  assert.equal(empty.sendBeside, true)

  await page.keyboard.type("s")
  const oneLetter = await editorGeometry(fixture)
  assert.equal(oneLetter.lines, 1, "one typed letter is one line")
  assert.equal(oneLetter.sendBeside, true, "one typed letter keeps Send beside the draft")
  assert.equal(oneLetter.surfaceHeight, empty.surfaceHeight, "the composer keeps its height on the first keystroke")
  assert.equal(oneLetter.focused, true)
  assert.equal(oneLetter.caret, 1)

  await page.keyboard.type(" short line that still fits")
  const fits = await editorGeometry(fixture)
  assert.equal(fits.lines, 1)
  assert.equal(fits.surfaceHeight, empty.surfaceHeight)

  await page.keyboard.type(" and keeps going until it can no longer fit beside the microphone and the send button at all")
  const wrapped = await editorGeometry(fixture)
  assert.ok(wrapped.lines >= 2, `a draft that no longer fits wraps, got ${wrapped.lines} line(s)`)
  assert.equal(wrapped.sendBeside, true, "a draft that no longer fits wraps beside Send instead of stacking over it")
  assert.ok(wrapped.textareaHeight > empty.textareaHeight, "the editor grows with the draft")
  assert.equal(wrapped.focused, true, "focus survives the wrap")
  assert.equal(wrapped.caret, await textarea.evaluate((element: HTMLTextAreaElement) => element.value.length), "the caret stays at the end")

  // Deleting back to a short draft returns to one line.
  await textarea.fill("back to short")
  const short = await editorGeometry(fixture)
  assert.equal(short.lines, 1)
  assert.equal(short.sendBeside, true)
  assert.equal(short.surfaceHeight, empty.surfaceHeight)

  // An explicit newline is a multi-line draft, still beside Send.
  await textarea.fill("first line\nsecond line")
  const twoLines = await editorGeometry(fixture)
  assert.equal(twoLines.lines, 2)
  assert.equal(twoLines.sendBeside, true)
  await textarea.fill("")
  const cleared = await editorGeometry(fixture)
  assert.equal(cleared.lines, 1)
  assert.equal(cleared.surfaceHeight, empty.surfaceHeight)
})

test("item 10: the focused composer is a neutral, stronger edge in light and dark, never the accent", async (t) => {
  const fixture = await mountComposer(t)
  const { page } = fixture
  // Colours are read once their transitions have finished (the stylesheet is
  // injected after mount, and the surface eases its colours).
  const settled = () => page.waitForFunction(() => document.getAnimations().length === 0)
  const measure = async () => {
    await settled()
    return page.evaluate(() => {
      const surface = document.querySelector(".cv-composer-surface") as HTMLElement
      const probe = document.createElement("span")
      document.body.append(probe)
      const resolve = (value: string) => { probe.style.color = ""; probe.style.color = value; return getComputedStyle(probe).color }
      const tokens = { strong: resolve("var(--ui-border-strong)"), accent: resolve("var(--codevalanche-teal)") }
      probe.remove()
      return { border: getComputedStyle(surface).borderTopColor, ...tokens }
    })
  }
  for (const theme of ["light", "dark"] as const) {
    await page.evaluate((dark) => document.documentElement.classList.toggle("dark", dark), theme === "dark")
    await page.locator("body").click({ position: { x: 5, y: 5 } })
    const resting = await measure()
    await page.locator("[data-testid='codevalanche-composer-editor-row'] textarea").focus()
    const focused = await measure()
    assert.notEqual(focused.border, resting.border, `${theme}: focus must stay perceivable`)
    assert.equal(focused.border, focused.strong, `${theme}: focus is the neutral strong border, got ${focused.border} (accent ${focused.accent})`)
    const [r, g, b] = focused.border.match(/\d+(\.\d+)?/gu)!.map(Number)
    assert.ok(Math.max(r!, g!, b!) - Math.min(r!, g!, b!) <= 24, `${theme}: focus edge is gray, got ${focused.border}`)
  }
})

test("item 8: the run bar stays one row at every width, truncating instead of wrapping", async (t) => {
  const fixture = await mountComposer(t)
  const { page } = fixture
  for (const width of [760, 560, 420, 390, 360, 300]) {
    await page.evaluate((next) => (window as unknown as { __composer: { setWidth: (value: number) => void } }).__composer.setWidth(next), width)
    await page.waitForFunction(() => document.querySelector("form")?.getAttribute("data-composer-footer-layout") !== null)
    await page.waitForTimeout(50)
    const bar = await page.evaluate(() => {
      const row = document.querySelector("[data-testid='codevalanche-composer-run-context-row']") as HTMLElement
      const controls = [...row.querySelectorAll("button")].filter((button) => button.getBoundingClientRect().width > 0)
      const rowBox = row.getBoundingClientRect()
      // Neighbours in reading order; a control starting before the previous
      // one ends is drawn on top of it (added 9 Oct 2026: with `min-w-0` on
      // the left group the permission chip slid under the model picker).
      const overlaps = controls.slice(1).flatMap((button, index) => {
        const previous = controls[index]!
        const overlap = previous.getBoundingClientRect().right - button.getBoundingClientRect().left
        return overlap > 0.5 ? [`${previous.getAttribute("aria-label") ?? previous.dataset.testid} over ${button.getAttribute("aria-label") ?? button.dataset.testid} by ${Math.round(overlap)}px`] : []
      })
      const permission = row.querySelector("[data-testid='codevalanche-native-permission-picker']") as HTMLElement
      // The text-bearing leaf: the element that holds the name itself.
      const modelLabel = [...row.querySelectorAll("button[aria-haspopup='dialog'] span")]
        .find((span) => span.childElementCount === 0 && span.textContent?.includes("claude-opus")) as HTMLElement | undefined
      return {
        layout: document.querySelector("form")?.getAttribute("data-composer-footer-layout"),
        rowHeight: rowBox.height,
        rowWidth: rowBox.width,
        tops: controls.map((button) => Math.round(button.getBoundingClientRect().top)),
        rightmost: Math.max(...controls.map((button) => button.getBoundingClientRect().right)),
        rowRight: rowBox.right,
        permissionText: permission?.innerText.trim() ?? null,
        permissionName: permission?.getAttribute("aria-label") ?? null,
        permissionWidth: permission?.getBoundingClientRect().width ?? 0,
        modelTruncated: modelLabel ? modelLabel.scrollWidth > modelLabel.clientWidth : null,
        modelEllipsis: modelLabel ? getComputedStyle(modelLabel).textOverflow : null,
        hitTargets: controls.map((button) => Math.round(button.getBoundingClientRect().height)),
        overlaps,
      }
    })
    assert.equal(new Set(bar.tops).size, 1, `${width}px (${bar.layout}): every control on one row, tops ${bar.tops.join(",")}`)
    assert.ok(bar.rowHeight <= 40, `${width}px: the run bar is one row tall, got ${bar.rowHeight}`)
    assert.ok(bar.rightmost <= bar.rowRight + 0.5, `${width}px: nothing overflows the bar (${bar.rightmost} > ${bar.rowRight})`)
    assert.deepEqual(bar.overlaps, [], `${width}px (${bar.layout}): no control is drawn over another`)
    assert.ok(bar.hitTargets.every((height) => height >= 32), `${width}px: hit targets keep their 32px height`)
    assert.match(String(bar.permissionName), /Full access|danger/iu, `${width}px: the permission mode stays the accessible name`)
    if (bar.layout === "narrow") {
      assert.equal(bar.permissionText, "", `${width}px: the narrow bar shows the permission icon alone`)
      // One scale (16 Nov 2026): the shield and the chevron are the 16 icon (were 14 and 12), so the icon-only chip is
      // 8 + 16 + 4 + 16 + 8 = 52 (was at most 48); the label itself stays gone (asserted above).
      assert.ok(bar.permissionWidth <= 52, `${width}px: icon-only permission chip, got ${bar.permissionWidth}`)
    } else {
      assert.ok(bar.permissionText && bar.permissionText.length > 0, `${width}px: the permission label is shown`)
    }
    if (width <= 420) {
      assert.equal(bar.modelTruncated, true, `${width}px: the long model name is truncated`)
      assert.equal(bar.modelEllipsis, "ellipsis")
    }
  }
})

type Box = { left: number; right: number; top: number; bottom: number; width: number; height: number }

async function voiceLayout(page: ComposerFixture["page"]) {
  return page.evaluate(() => {
    // A box that is not drawn (display: none) is `null`.
    const box = (element: Element | null): Box | null => {
      if (!element) return null
      const { left, right, top, bottom, width, height } = element.getBoundingClientRect()
      return width === 0 && height === 0 ? null : { left, right, top, bottom, width, height }
    }
    const row = document.querySelector("[data-testid='codevalanche-composer-run-context-row']") as HTMLElement
    const editor = document.querySelector("[data-testid='codevalanche-composer-editor-row']") as HTMLElement
    const controls = [...row.querySelectorAll("button")].filter((button) => button.getBoundingClientRect().width > 0)
    const phaseControl = row.querySelector("[data-testid='composer-voice-record']")
    const cancel = row.querySelector("button[aria-label='Cancel voice recording']")
    const status = row.querySelector(".cv-composer-dictation-status")
    const notice = document.querySelector("[data-testid='composer-voice-mode-notice']") as HTMLElement | null
    const refusal = row.querySelector("[data-testid='composer-voice-refusal']") as HTMLElement | null
    const refusalText = refusal?.querySelector("span") ?? null
    return {
      row: box(row)!,
      rowContentRight: row.getBoundingClientRect().right - Number.parseFloat(getComputedStyle(row).paddingRight),
      add: box(row.querySelector("button[aria-label='Open add menu']")),
      mic: box(phaseControl),
      micPressed: phaseControl?.getAttribute("aria-pressed") ?? null,
      phaseControlTag: phaseControl?.tagName ?? null,
      cancel: box(cancel),
      activeStatus: box(status),
      activeStatusText: status?.textContent?.trim() ?? null,
      missedControls: controls.flatMap(button => {
        const rectangle = button.getBoundingClientRect()
        const misses = [0.25, 0.5, 0.75].filter(fraction => document.elementFromPoint(
          rectangle.left + rectangle.width * fraction,
          rectangle.top + rectangle.height / 2,
        )?.closest("button") !== button)
        return misses.length ? [button.getAttribute("aria-label")] : []
      }),
      menu: box(row.querySelector("[data-testid='composer-voice-menu']")),
      permission: box(row.querySelector("[data-testid='codevalanche-native-permission-picker']")),
      permissionMounted: row.querySelector("[data-testid='codevalanche-native-permission-picker']") !== null,
      model: box(row.querySelector("button[aria-haspopup='dialog']")),
      modelMounted: row.querySelector("button[aria-haspopup='dialog']") !== null,
      // The recording strip (`composer-voice-bar`) is gone since 12 Oct 2026;
      // it stays in the selector so a strip that came back would be seen.
      strip: box(row.querySelector("[data-testid='composer-voice-bar'], [data-testid='composer-voice-mode-bar']")),
      // Hands-free since voice stage 5 (sol/voce-hands-free, ccdde57b8): the bar only gains "End"; the voice-mode
      // dock is drawn in its slot above the composer form, never in the run bar.
      end: box(row.querySelector("[data-testid='composer-voice-mode-stop']")),
      dock: box(document.querySelector("[data-codevalanche-composer-voice-dock-slot] > [data-testid='composer-voice-mode-bar']")),
      form: box(row.closest("form")),
      notice: box(notice),
      noticeTruncated: notice ? notice.scrollWidth > notice.clientWidth : null,
      refusal: box(refusal),
      refusalTruncated: refusalText ? refusalText.scrollWidth > refusalText.clientWidth : null,
      // Stop is a smaller round button, so one row means one shared middle line.
      middles: [...new Set(controls.map((button) => { const rect = button.getBoundingClientRect(); return Math.round(rect.top + rect.height / 2) }))],
      rightmost: Math.max(...controls.map((button) => button.getBoundingClientRect().right)),
      overlaps: controls.slice(1).flatMap((button, index) => {
        const overlap = controls[index]!.getBoundingClientRect().right - button.getBoundingClientRect().left
        return overlap > 0.5 ? [`${controls[index]!.getAttribute("aria-label")} over ${button.getAttribute("aria-label")} by ${Math.round(overlap)}px`] : []
      }),
      editorVoiceControls: editor.querySelectorAll("[data-testid^='composer-voice'], [data-testid='codevalanche-composer-voice-controls']").length,
      // Voice mode's face of the send slot (owner-approved redesign, 9 Nov 2026).
      voiceStart: box(editor.querySelector("[data-testid='composer-voice-mode-start']")),
      voiceLive: box(editor.querySelector("[data-testid='voice-live-control']")),
      voiceLiveFace: editor.querySelector("[data-testid='voice-live-control']")?.getAttribute("data-face") ?? null,
      glowMood: document.querySelector("[data-testid='voice-glow']")?.getAttribute("data-mood") ?? null,
      editorButtons: [...editor.querySelectorAll("button")].map((button) => button.getAttribute("aria-label")),
      textarea: box(editor.querySelector("textarea"))!,
      send: box(editor.querySelector("button[type='submit']")),
    }
  })
}

test("owner 9 Oct: the microphone sits in the run bar between + and the permission chip; the editor row is the draft and a smaller Send", async (t) => {
  const fixture = await mountComposer(t, { realVoice: true })
  const { page } = fixture
  type Window = { __composer: { setWidth: (value: number) => void; repaint: () => void }; __recorderPhase?: unknown; __voiceSurface?: unknown }
  const show = async (state: { recorderPhase?: unknown; voiceSurface?: VoiceScenario }) => {
    await page.evaluate((next) => {
      const host = window as unknown as Window
      host.__recorderPhase = next.recorderPhase ?? null
      host.__voiceSurface = next.voiceSurface ?? null
      host.__composer.repaint()
    }, state)
    await page.waitForTimeout(80)
  }
  await page.waitForSelector("[data-testid='composer-voice-record']")
  for (const width of [760, 390]) {
    await page.evaluate((next) => (window as unknown as Window).__composer.setWidth(next), width)
    await show({})

    // IDLE. "+", microphone, its menu, the permission chip, the model: in that
    // order, none drawn over another, on one row, inside the bar.
    const idle = await voiceLayout(page)
    const { add, mic, menu, permission, model } = idle
    assert.ok(add && mic && menu && permission && model, `${width}px: + ${!!add}, microphone ${!!mic}, menu ${!!menu}, permission ${!!permission}, model ${!!model} all in the run bar`)
    assert.ok(add.right <= mic.left + 0.5, `${width}px: the microphone comes after + (${add.right} > ${mic.left})`)
    assert.ok(mic.right <= menu.left + 0.5, `${width}px: its menu follows the microphone`)
    assert.ok(menu.right <= permission.left + 0.5, `${width}px: the permission chip comes after the microphone (${menu.right} > ${permission.left})`)
    assert.ok(permission.right <= model.left + 0.5, `${width}px: the model picker comes after the permission chip`)
    assert.deepEqual(idle.overlaps, [], `${width}px: no control is drawn over another`)
    assert.equal(idle.middles.length, 1, `${width}px: one row, middles ${idle.middles.join(",")}`)
    assert.ok(idle.rightmost <= idle.row.right + 0.5, `${width}px: nothing overflows the bar`)

    // CHANGED ON PURPOSE (owner-approved composer redesign, 9 Nov 2026,
    // mockup state 1): the empty editor row is the draft and, in Send's slot,
    // the round "Start voice mode" button (32px since 10 Nov 2026), centred on the line. It used
    // to be a quiet 24px Send with no voice control in the row.
    const middle = (value: Box) => value.top + value.height / 2
    assert.deepEqual(idle.editorButtons, ["Start voice mode"], `${width}px: the empty composer's only control is Start voice mode`)
    assert.equal(idle.send, null, `${width}px: no Send while the composer is empty`)
    assert.ok(idle.voiceStart, `${width}px: Start voice mode is drawn`)
    assert.deepEqual([idle.voiceStart.width, idle.voiceStart.height], [32, 32], `${width}px: the start button is round and 32px`)
    assert.ok(Math.abs(middle(idle.voiceStart) - middle(idle.textarea)) <= 1, `${width}px: it is centred on the line (${middle(idle.voiceStart)} vs ${middle(idle.textarea)})`)
    assert.equal(idle.glowMood, "off", `${width}px: no light behind an idle composer`)

    // CHANGED 9 Nov 2026 (owner: "closer to the mic, covering the composer"):
    // the microphone's menu opens just above the MICROPHONE, from its start
    // edge -- not from the arrow -- over the bottom of the composer.
    await page.locator("[data-testid='composer-voice-menu']").click()
    await page.getByTestId("composer-voice-menu-language").waitFor()
    await page.waitForFunction(() => document.getAnimations().every((animation) => animation.playState !== "running"))
    const voiceMenu = await page.getByRole("menu").boundingBox()
    const card = await page.locator(".cv-composer-surface").first().boundingBox()
    assert.ok(voiceMenu && card, `${width}px: menu and composer are drawn`)
    assert.ok(Math.abs(voiceMenu.x - mic.left) <= 1, `${width}px: the voice menu lines up with the microphone (${voiceMenu.x} vs ${mic.left})`)
    const menuBottom = voiceMenu.y + voiceMenu.height
    assert.ok(menuBottom <= menu.top && menu.top - menuBottom <= 8, `${width}px: the menu ends just above the microphone (${menuBottom} vs ${menu.top})`)
    assert.ok(menuBottom > card.y + card.height - 4 && voiceMenu.y > 0, `${width}px: the menu sits over the composer, inside the window`)
    assert.equal(await page.getByTestId("composer-voice-menu-chevron").getAttribute("data-state"), "open", `${width}px: the arrow turns while the menu is open`)
    assert.equal(await page.locator("[data-testid='composer-voice-menu-chevron'] svg").evaluate((icon) => getComputedStyle(icon).rotate), "180deg", `${width}px: the arrow is drawn upside down while open`)
    if (process.env.CODEVALANCHE_VOICE_SLOT_SCREENSHOTS === "1" && width === 760) {
      await page.screenshot({ path: new URL("../../test-results/composer-voice/11-meniu-microfon-in-composer.png", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/u, "$1") })
    }
    // ONE Escape closes it (9 Nov 2026): the trigger's tooltip stays closed
    // while its menu is open, so it never becomes the layer Escape closes.
    assert.equal(await page.getByRole("tooltip").count(), 0, `${width}px: no tooltip over the open voice menu`)
    await page.keyboard.press("Escape")
    await page.getByRole("menu").waitFor({ state: "detached", timeout: 2_000 })
    // The same for "+": the pointer rests on it past the tooltip's delay.
    await page.locator("button[aria-label='Open add menu']").click()
    await page.getByRole("menu").waitFor()
    await page.waitForTimeout(500)
    assert.equal(await page.getByRole("tooltip").count(), 0, `${width}px: no tooltip over the open + menu`)
    await page.keyboard.press("Escape")
    await page.getByRole("menu").waitFor({ state: "detached", timeout: 2_000 })

    // The active action occupies the microphone slot. The status and its
    // destination have their own line, while the editor and run bar stay put.
    for (const recorderPhase of [{ kind: "opening" }, { kind: "recording" }, { kind: "transcribing" }]) {
      await show({ recorderPhase })
      const live = await voiceLayout(page)
      const label = `${width}px ${recorderPhase.kind}`
      assert.equal(live.strip, null, `${label}: no strip in the run bar`)
      assert.deepEqual(live.missedControls, [], `${label}: each control owns its click target`)
      assert.equal(live.micPressed, recorderPhase.kind === "recording" ? "true" : null, `${label}: only recording has a pressed microphone`)
      assert.equal(live.phaseControlTag, recorderPhase.kind === "transcribing" ? "SPAN" : "BUTTON")
      assert.equal(Boolean(live.cancel), recorderPhase.kind !== "transcribing", `${label}: Cancel is available while capture can be stopped`)
      assert.ok(live.activeStatus && live.activeStatus.top > live.row.bottom, `${label}: status stays clear of the controls`)
      assert.ok(live.activeStatusText, `${label}: the dictation status stays visible`)
      assert.deepEqual([live.add, live.permission, live.model], [add, permission, model], `${label}: other run controls stay in place`)
      assert.deepEqual(live.overlaps, [])
      assert.equal(live.middles.length, 1)
      assert.equal(live.row.height, idle.row.height, `${label}: the bar keeps its height`)
      assert.ok(live.rightmost <= live.row.right + 0.5, `${label}: nothing overflows the bar`)
      assert.deepEqual([live.textarea, live.send], [idle.textarea, idle.send], `${label}: dictating leaves the draft and Send where they were`)
    }

    // A dictation refusal is one short line beside the microphone, in plain
    // words: it truncates, and nothing steps aside.
    await show({ recorderPhase: { kind: "refused", retryable: true, message: "The microphone did not open. Check that Windows allows this app to use it (Settings › Privacy › Microphone), then try again." } })
    const refused = await voiceLayout(page)
    assert.ok(refused.refusal && refused.permission && refused.model && refused.menu, `${width}px: refusal, permission and model all drawn`)
    assert.deepEqual([refused.add, refused.mic, refused.menu], [add, mic, menu], `${width}px: the microphone stays where it was`)
    assert.equal(refused.micPressed, "false", `${width}px: a refused microphone is not on`)
    assert.ok(refused.menu.right <= refused.refusal.left + 0.5 && refused.refusal.right <= refused.permission.left + 0.5, `${width}px: the refusal sits between the microphone and the permission chip`)
    assert.deepEqual(refused.overlaps, [])
    assert.equal(refused.middles.length, 1)
    assert.ok(refused.rightmost <= refused.row.right + 0.5, `${width}px: nothing overflows the bar`)
    assert.equal(refused.refusalTruncated, true, `${width}px: the long refusal truncates instead of pushing the bar`)

    // Hands-free voice mode, a conversation rather than a dictation. Since voice
    // stage 5 (sol/voce-hands-free, ccdde57b8, owner-approved mockup of 23 Oct
    // 2026) it no longer takes the bar: the bar only gains "End" after "+", the
    // permission chip and the model stay drawn, and the voice-mode dock sits in
    // its slot directly above the composer, as wide as it.
    await show({ voiceSurface: { active: true, phase: "listening", level: 0.1 } })
    const handsFree = await voiceLayout(page)
    assert.equal(handsFree.strip, null, `${width}px: no voice-mode strip in the run bar`)
    // CHANGED ON PURPOSE (owner-approved composer redesign, 9 Nov 2026,
    // mockup state 5): no "End" in the bar and no dock above the composer.
    // Voice mode is the 84 x 32 (since 10 Nov 2026) "Stop" pill in Send's slot, centred on the
    // line, and the light behind the composer listens with the person.
    assert.ok(handsFree.add && handsFree.permission && handsFree.model, `${width}px: +, permission and model all drawn`)
    assert.equal(handsFree.end, null, `${width}px: the retired End button is gone from the bar`)
    assert.equal(handsFree.dock, null, `${width}px: the retired dock is gone`)
    assert.ok(handsFree.voiceLive, `${width}px: the Stop pill is drawn in Send's slot`)
    assert.equal(handsFree.voiceLiveFace, "stop")
    assert.deepEqual([handsFree.voiceLive.width, handsFree.voiceLive.height], [84, 32], `${width}px: the Stop pill is 84 x 32`)
    assert.ok(Math.abs(middle(handsFree.voiceLive) - middle(handsFree.textarea)) <= 1, `${width}px: Stop is centred on the line`)
    assert.equal(handsFree.glowMood, "listening", `${width}px: the light listens`)
    assert.deepEqual(handsFree.overlaps, [])
    assert.equal(handsFree.middles.length, 1)
    assert.equal(handsFree.row.height, idle.row.height, `${width}px: the bar keeps its height`)
    assert.ok(handsFree.rightmost <= handsFree.row.right + 0.5)

    // Why voice mode cannot start is said in the slot above the composer, in full: nothing in the bar steps aside.
    await show({ voiceSurface: { blocked: "no-workspace" } })
    const notice = await voiceLayout(page)
    assert.ok(notice.notice && notice.permission && notice.model && notice.menu, `${width}px: notice, permission and model all drawn`)
    assert.ok(notice.notice.bottom <= notice.textarea.top + 0.5, `${width}px: the notice sits above the draft`)
    assert.deepEqual([notice.add, notice.mic, notice.menu, notice.permission, notice.model].map(box => [box?.left, box?.right]),
      [add, mic, menu, permission, model].map(box => [box?.left, box?.right]), `${width}px: the bar keeps every control in place`)
    assert.deepEqual(notice.overlaps, [])
    assert.ok(notice.rightmost <= notice.row.right + 0.5)
    assert.equal(notice.noticeTruncated, false, `${width}px: the notice is readable in full`)

    // Back to idle: everything is where it was.
    await show({})
    const back = await voiceLayout(page)
    assert.deepEqual([back.add, back.mic, back.menu, back.permission, back.model], [add, mic, menu, permission, model], `${width}px: the idle bar comes back unchanged`)
  }
})

/**
 * The draft, Send and the card as drawn, plus the draft's own line metrics, so
 * a test can say where the LAST line of text is without guessing a font size.
 */
async function draftLayout(page: ComposerFixture["page"]) {
  return page.evaluate(() => {
    const box = (element: Element): Box => {
      const { left, right, top, bottom, width, height } = element.getBoundingClientRect()
      return { left, right, top, bottom, width, height }
    }
    const row = document.querySelector("[data-testid='codevalanche-composer-editor-row']") as HTMLElement
    const textarea = row.querySelector("textarea") as HTMLTextAreaElement
    const send = row.querySelector("button[type='submit']") as HTMLElement
    const card = row.closest(".cv-composer-surface") as HTMLElement
    const style = getComputedStyle(textarea)
    const lineHeight = Number.parseFloat(style.lineHeight)
    const paddingTop = Number.parseFloat(style.paddingTop)
    const paddingBottom = Number.parseFloat(style.paddingBottom)
    const cardStyle = getComputedStyle(card)
    const cardBox = box(card)
    return {
      row: box(row),
      textarea: box(textarea),
      send: box(send),
      cardContentRight: cardBox.right - Number.parseFloat(cardStyle.borderRightWidth) - Number.parseFloat(cardStyle.paddingRight),
      cardHeight: cardBox.height,
      lineHeight,
      paddingBottom,
      lines: Math.round((textarea.scrollHeight - paddingTop - paddingBottom) / lineHeight),
      scrollWidth: textarea.scrollWidth,
      clientWidth: textarea.clientWidth,
      focused: document.activeElement === textarea,
    }
  })
}

test("owner 10 Oct, like Claude: a long draft wraps BEFORE Send, the box grows, and Send stays beside it on the last line", async (t) => {
  const fixture = await mountComposer(t)
  const { page } = fixture
  const textarea = page.locator("[data-testid='codevalanche-composer-editor-row'] textarea")
  const middle = (value: Box) => value.top + value.height / 2
  // A word of 300 letters is what the owner typed; the paragraph is ordinary
  // prose. Both must wrap inside the editor, never under or past Send.
  const unbroken = "s".repeat(300)
  const paragraph = "This is a long paragraph of ordinary words that keeps going well past the width of the composer, "
    + "so it has to wrap onto a second and then a third line while the send button stays where it belongs, on the right, "
    + "beside the last line of text, exactly like the composer in Claude."
  // The default chat font at a wide and a narrow panel, then a larger chat font
  // (a taller line box than the 34px one) at a third width (560px).
  for (const [width, chatFontSize] of [[760, null], [390, null], [560, "18px"]] as const) {
    await page.evaluate((next) => (window as unknown as { __composer: { setWidth: (value: number) => void } }).__composer.setWidth(next), width)
    await page.evaluate((size) => {
      if (size) document.documentElement.style.setProperty("--chat-font-size-px", size)
      else document.documentElement.style.removeProperty("--chat-font-size-px")
    }, chatFontSize)
    await textarea.fill("")
    await textarea.focus()
    await page.waitForTimeout(50)

    // (a) Empty and one line: Send beside the text on the same row, centred
    // on that one line, exactly as before.
    const empty = await draftLayout(page)
    assert.equal(empty.lines, 1, `${width}px: the empty composer is one line`)
    if (chatFontSize) assert.ok(empty.lineHeight > 25, `${width}px: the ${chatFontSize} chat font gives a taller line, got ${empty.lineHeight}`)
    assert.ok(empty.textarea.right <= empty.send.left, `${width}px: Send is beside the empty editor (${empty.textarea.right} > ${empty.send.left})`)
    assert.ok(Math.abs(middle(empty.send) - middle(empty.textarea)) <= 1, `${width}px: Send is centred on the empty line (${middle(empty.send)} vs ${middle(empty.textarea)})`)
    assert.ok(Math.abs(empty.textarea.height - (empty.lineHeight + 2 * empty.paddingBottom)) <= 1, `${width}px: the empty editor is one line tall, got ${empty.textarea.height}`)
    await page.keyboard.type("A short line")
    const oneLine = await draftLayout(page)
    assert.equal(oneLine.lines, 1, `${width}px: a short draft is one line`)
    assert.deepEqual([oneLine.textarea, oneLine.send, oneLine.cardHeight], [empty.textarea, empty.send, empty.cardHeight], `${width}px: one line changes nothing`)

    // (b) A long draft wraps inside the editor, at the editor's own width.
    for (const [name, draft] of [["300 unbroken letters", unbroken], ["a long paragraph", paragraph]] as const) {
      await textarea.fill(draft)
      await page.waitForTimeout(50)
      const long = await draftLayout(page)
      assert.ok(long.lines >= 2, `${width}px, ${name}: the draft wraps, got ${long.lines} line(s)`)
      assert.ok(long.textarea.height > empty.textarea.height, `${width}px, ${name}: the editor grows with the draft`)
      assert.ok(long.scrollWidth <= long.clientWidth, `${width}px, ${name}: no horizontal overflow (${long.scrollWidth} > ${long.clientWidth})`)
      assert.ok(long.textarea.right <= long.send.left, `${width}px, ${name}: the text wraps before Send (${long.textarea.right} > ${long.send.left})`)
      assert.ok(long.send.right <= long.cardContentRight + 0.5, `${width}px, ${name}: Send stays inside the card (${long.send.right} > ${long.cardContentRight})`)
      assert.equal(long.send.right, empty.send.right, `${width}px, ${name}: Send keeps its place at the right edge`)
      assert.ok(long.send.top >= long.textarea.top && long.send.bottom <= long.textarea.bottom, `${width}px, ${name}: Send is beside the editor, not on a row of its own`)
      assert.ok(Math.abs(long.row.height - long.textarea.height) <= 0.5, `${width}px, ${name}: the editor row is the editor's height, one row`)
      const lastLine = long.textarea.bottom - long.paddingBottom - long.lineHeight / 2
      assert.ok(Math.abs(middle(long.send) - lastLine) <= 1.5, `${width}px, ${name}: Send sits on the last line (${middle(long.send)} vs ${lastLine})`)
      assert.equal(long.focused, true, `${width}px, ${name}: focus stays in the editor`)
    }

    // (c) Back to one line: everything returns to (a).
    await textarea.fill("A short line")
    await page.waitForTimeout(50)
    const back = await draftLayout(page)
    assert.equal(back.lines, 1)
    assert.deepEqual([back.textarea, back.send, back.cardHeight], [empty.textarea, empty.send, empty.cardHeight], `${width}px: shrinking back to one line restores the one-line composer`)
  }
})

// OWNER, 9 Nov 2026: "the hover in the first example drops straight under the
// composer and looks awful; ours must be consistent with the hover we already
// take from the library". Every control in the real composer -- "+", the
// microphone, its arrow, Start voice mode and Send -- shows the SAME library
// tooltip as "+" (the `surface` variant), opened above its control, never
// under it, and on top of everything around it. RETIRED HERE: the browser's
// own `title` box on the microphone, Stop generating and Sending.
test("owner 9 Nov: every hover in the composer is the library's surface tooltip, above its control", async (t) => {
  const fixture = await mountComposer(t, { realVoice: true })
  const { page } = fixture
  await page.waitForSelector("[data-testid='composer-voice-record']")
  type Seen = { variant?: string; side?: string; bottom: number; covered: boolean; background: string; text: string }
  const hoverTip = async (selector: string) => {
    // Away from the last control in two moves: one jump leaves Radix's "on its
    // way to the tooltip" grace area armed, which ignores the next hover.
    await page.mouse.move(0, 0)
    await page.mouse.move(4, 4)
    await page.getByRole("tooltip").waitFor({ state: "detached", timeout: 2_000 })
    const control = page.locator(selector).first()
    const target = await control.boundingBox()
    assert.ok(target, `${selector} is not on the page`)
    await control.hover()
    await page.getByRole("tooltip").waitFor()
    await page.waitForFunction(() => document.getAnimations().every((animation) => animation.playState !== "running"))
    const seen = await page.evaluate((): Seen | null => {
      const content = document.querySelector('[role="tooltip"]')?.closest("[data-variant]") as HTMLElement | null
      if (!content) return null
      const r = content.getBoundingClientRect()
      const atCentre = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
      return { variant: content.dataset.variant, side: content.dataset.side, bottom: r.bottom,
        covered: !(atCentre && content.contains(atCentre)), background: getComputedStyle(content).backgroundColor,
        text: (document.querySelector('[role="tooltip"]')?.textContent ?? "").trim() }
    })
    assert.ok(seen, `${selector}: no library tooltip`)
    return { ...seen, top: target.y }
  }
  const controls = {
    add: "button[aria-label='Open add menu']",
    // The tooltip is anchored on the hover box around the microphone.
    microphone: "[data-testid='composer-voice-record-hover']",
    voiceMenu: "[data-testid='composer-voice-menu']",
    voiceStart: "[data-testid='composer-voice-mode-start']",
  }
  const seen: Record<string, Seen & { top: number }> = {}
  for (const [name, selector] of Object.entries(controls)) seen[name] = await hoverTip(selector)
  // Send appears once there is something to send.
  await page.evaluate(() => (window as unknown as { __composer: { setValue(v: string): void } }).__composer.setValue("hello"))
  seen.send = await hoverTip("[data-testid='codevalanche-composer-send-slot'] button[type='submit']")
  for (const [name, tip] of Object.entries(seen)) {
    assert.equal(tip.variant, "surface", `${name}: the library's surface tooltip, like "+"`)
    assert.equal(tip.side, "top", `${name}: it opens above its control`)
    assert.ok(tip.bottom <= tip.top + 1, `${name}: the tooltip reaches below its control's top (${tip.bottom} > ${tip.top})`)
    assert.equal(tip.covered, false, `${name}: something is drawn over the tooltip`)
    assert.equal(tip.background, seen.add!.background, `${name}: a different tooltip surface from "+"`)
    assert.ok(tip.text.length > 0, `${name}: an empty tooltip`)
  }
  assert.ok(await page.evaluate(() => window.isSecureContext))
  assert.equal(await page.getByTestId("composer-voice-record").getAttribute("data-voice-disabled-reason"), null)
  assert.match(seen.microphone!.text, /^Dictate a message\s*On this computer$/)
  // The recorder hides an unavailable microphone. Its refusal is a separate capability decision.
  const refusal = await page.evaluate(() => Reflect.get(window, "__voiceRefusal")())
  assert.equal(refusal.state, "disabled")
  assert.match(refusal.disabledReason, /Voice needs a secure page/)
  assert.match(seen.send!.text, /Send message/)
})

// Owner, 9 Nov 2026: on the empty start page
// The composer keeps its position and width. The start page keeps the logo
// in the center and places the project and computer controls by the input.
test("start page: the project and computer sit directly above the bottom composer", async (t) => {
  const { page } = await mountComposer(t)
  const measure = () => page.evaluate(() => {
    const column = (document.querySelector("[data-testid='fixture-column']") as HTMLElement).getBoundingClientRect()
    const form = (document.getElementById("codevalanche-agent-composer") as HTMLElement).getBoundingClientRect()
    const surface = (document.querySelector("#codevalanche-agent-composer .cv-composer-surface") as HTMLElement).getBoundingClientRect()
    const hero = document.querySelector("[data-testid=codevalanche-start-page-hero]")
    const centerPlace = hero?.querySelector("[data-testid=new-task-place]") ?? null
    const shelf = form && document.querySelector("[data-testid=codevalanche-composer-project-shelf]")?.getBoundingClientRect()
    const heading = hero?.querySelector("h2")?.getBoundingClientRect() ?? null
    const logoVisible = [...(hero?.querySelectorAll("img[src*='codevalanche-mark']") ?? [])].some(el => { const box = el.getBoundingClientRect(); return getComputedStyle(el).display !== "none" && box.width > 0 && box.height > 0 })
    return { column: { top: column.top, bottom: column.bottom }, form: { left: form.left, width: form.width, bottom: form.bottom },
      surface: { left: surface.left, width: surface.width, top: surface.top, bottom: surface.bottom },
      heading: heading ? { top: heading.top, bottom: heading.bottom } : null,
      headingHasProjectButton: Boolean(hero?.querySelector("h2 button")), logoVisible,
      centerPlace: Boolean(centerPlace), shelf: shelf ? { top: shelf.top, bottom: shelf.bottom } : null }
  })
  await page.evaluate(() => (window as any).__composer.setDraft(true))
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
  const shot = process.env.CV_START_PAGE_SHOT
  if (shot) await page.screenshot({ path: new URL(`../../test-results/composer-voice/${shot}.png`, import.meta.url).pathname.replace(/^\/([A-Za-z]:)/u, "$1") })
  const start = await measure()
  await page.evaluate(() => (window as any).__composer.setDraft(false))
  await page.evaluate(() => { const column = document.querySelector("[data-testid='fixture-column']") as HTMLElement; column.style.height = "680px"; column.style.justifyContent = "flex-end" /* the transcript fills the rest in a conversation */ })
  const chat = await measure()
  assert.ok(Math.abs(start.form.bottom - start.column.bottom) <= 1, `the composer is at the bottom (${start.form.bottom} vs ${start.column.bottom})`)
  assert.ok(Math.abs((start.column.bottom - start.form.bottom) - (chat.column.bottom - chat.form.bottom)) <= 1, `its bottom edge is where a conversation's is (${start.form.bottom} vs ${chat.form.bottom}, ${JSON.stringify(chat.column)})`)
  assert.ok(Math.abs(start.surface.left - chat.surface.left) <= 1 && Math.abs(start.surface.width - chat.surface.width) <= 1,
    `as wide as in a conversation (${JSON.stringify(start.surface)} vs ${JSON.stringify(chat.surface)})`)
  assert.ok(start.heading && start.heading.bottom < start.surface.top, "the question sits in the start area above the composer")
  assert.equal(start.headingHasProjectButton, false, "the place is chosen once, on the shelf; the question only names it")
  assert.equal(start.logoVisible, true, "the Codevalanche logo remains visible")
  assert.equal(start.centerPlace, false, "the center has no project list")
  assert.ok(start.shelf, "the project shelf is available even for a non-Git project")
  assert.ok(start.shelf.top < start.surface.top && Math.abs(start.shelf.bottom - start.surface.top) <= 20,
    "the controls are attached to the composer")
})


test("Guest starts with one setup invitation and keeps the draft through model availability changes", async t => {
  const {page, errors} = await mountComposer(t, {guest:true,realVoice:true})
  const field = page.locator("[data-testid='codevalanche-composer-editor-row'] textarea")
  await page.route("**/codevalanche-mark-light.svg", route => route.fulfill({
    path: "public/codevalanche-mark-light.svg", contentType: "image/svg+xml",
  }))
  await field.waitFor({ timeout: 5000 })
  const setup = page.getByTestId("studio-composer-no-model-notice")
  const generic = page.getByTestId("studio-composer-model-notice")
  const binding = { message: {key:"studio.previewAnnotation.turn.modelBinding"}, detail:null, fix:"providers" }
  const guest = { status:"fallback" as const, failed:false, connect:true, reason:binding }
  const set = (next: ModelScenario) => page.evaluate(s => (window as ComposerWindow).__composer.setScenario({...s,individual:true}), next)
  await page.evaluate(() => {
    const targets:string[] = []
    Reflect.set(window,"targets",targets)
    window.addEventListener("codevalanche-studio-open-settings", e => targets.push((e as CustomEvent).detail.section))
    window.addEventListener("codevalanche-studio-open-setup-guide", e => targets.push((e as CustomEvent).detail.slideId))
    ;(window as ComposerWindow).__composer.setDraft(true)
  })
  async function shot(n:number, width:number, dark=true) {
    await page.setViewportSize({width,height:680})
    await page.evaluate(({width,dark}) => {
      document.documentElement.classList.toggle("dark",dark)
      ;(window as ComposerWindow).__composer.setWidth(width)
    },{width,dark})
    await page.evaluate(async () => {await document.fonts.ready; await new Promise<void>(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r())))})
    if(process.env.ASTRA_SHOTS) await page.screenshot({path:process.env.ASTRA_SHOTS+"/next-guest-"+n+".png",animations:"disabled"})
  }
  await set(guest)
  await setup.waitFor({timeout:5000})
  const effort = page.getByTestId("codevalanche-effort-picker")
  const send = page.locator("[data-testid=codevalanche-composer-send-slot] button[type=submit]")
  await shot(1,960)
  assert.ok(await page.getByText("No folder",{exact:true}).isVisible())
  assert.equal(await effort.count(),0,"no reasoning control without a model")
  const notices = [await generic.count(),await setup.count()]
  await field.focus()
  await page.keyboard.type("My first question")
  await shot(2,375,false)
  assert.equal(await effort.count(),0)
  assert.ok(await send.isDisabled())
  assert.equal(await send.locator("svg path").count() > 0, true, "the disabled action keeps its icon")
  const layout = await setup.evaluate(el => [el.scrollWidth <= el.clientWidth+1,el.getBoundingClientRect().height])
  const first = page.getByRole("button",{name:"Connect an AI",exact:true})
  await first.press("Enter",{timeout:4000})
  await page.getByRole("button",{name:"Open Settings",exact:true}).click({timeout:4000})
  const targets = await page.evaluate(()=>Reflect.get(window,"targets"))
  await set({...guest,connect:false,status:"loading"})
  assert.equal(await generic.count()+await setup.count(),0)
  await set({...guest,connect:false,failed:true})
  assert.equal(await generic.count()+await setup.count(),0)
  await set({...guest,connect:false,status:"live"})
  assert.equal(await generic.count(),1,"a missing selection still has its own action")
  await set({...guest,connect:false,status:"live",reason:{...binding,message:{key:"studio.composer.modelReason.missingCredentials",values:{model:"Atlas"}}}})
  assert.equal(await generic.count(),1,"a real problem stays visible")
  await shot(3,960)
  assert.ok(await send.isDisabled())
  await set({...guest,reason:{...binding,message:{key:"studio.composer.modelReason.missingCredentials",values:{model:"Atlas"}}}})
  assert.equal(await generic.count(),1,"a specific refusal survives even if setup is offered too")
  assert.equal(await generic.getByRole("button",{name:"Open Settings",exact:true}).count(),1)
  assert.equal(await setup.getByRole("button",{name:"Connect an AI",exact:true}).count(),1)
  await shot(6,960)
  assert.equal(await effort.count(),0)
  await set(guest)
  await page.evaluate(()=> (window as ComposerWindow).__composer.setCoordinator(true))
  await shot(4,960)
  assert.equal(await effort.count(),0)
  const coordinator = [await generic.count(),await setup.count(),await page.getByTestId("coordinator-no-ai").count()]
  await page.evaluate(()=> (window as ComposerWindow).__composer.setCoordinator(false))
  await set({status:"live",failed:false,reason:null})
  await shot(5,960)
  assert.equal(await effort.count(),1,"effort returns with a supported model")
  assert.ok(await send.isEnabled())
  assert.equal(await field.inputValue(),"My first question")
  assert.equal(await setup.count()+await generic.count(),0)
  assert.deepEqual(await page.evaluate(()=>Reflect.get(window,"__quickSends")),[])
  assert.deepEqual(errors,[])
  assert.deepEqual(targets,["models","providers"])
  t.diagnostic(JSON.stringify({notices,coordinator,layout,targets}))
  assert.deepEqual({notices,coordinator},{notices:[0,1],coordinator:[0,0,1]})
  assert.equal(layout[0],true)
  assert.ok(Number(layout[1])<=44,"the invitation fits one compact line in the narrow pane")
})

test("model warnings do not flash while switching conversations", async t => {
  const {page} = await mountComposer(t);
  const reason = {message:{key:"studio.composer.modelReason.notInCatalog",values:{model:"Example"}},detail:null,fix:"providers"};
  const set = (scenario: ModelScenario) => page.evaluate(value => (window as ComposerWindow).__composer.setScenario(value), scenario);
  const notice = page.getByTestId("studio-composer-model-notice");
  await set({status:"loading",failed:false,reason});
  assert.equal(await notice.count(), 0, "loading must not claim a missing model");
  await set({status:"fallback",failed:true,reason});
  assert.equal(await notice.count(), 0, "a failed read belongs to the picker");
  await set({status:"live",failed:false,reason});
  assert.equal(await notice.count(), 0, "retired model is explained at the picker");
  assert.match(await page.getByTestId("playlist-model-picker-trigger").getAttribute("aria-label") ?? "", /no longer in the model list/i, "picker explains the unavailable model to assistive technology");
  await set({status:"live",failed:false,reason:{message:{key:"studio.composer.modelReason.missingCredentials"},detail:null,fix:"providers"}});
  assert.equal(await notice.count(), 1, "a distinct confirmed problem stays visible");
});

test("Maintainer, 8 Dec 2026: the coordinator's composer has no permission selector (the project's level runs), but keeps its model selector; an owner chat keeps the selector", async (t) => {
  const fixture = await mountComposer(t)
  const picker = fixture.page.getByTestId("codevalanche-native-permission-picker")
  await picker.waitFor()
  await fixture.page.evaluate(() => (window as unknown as { __composer: { setCoordinator(value: boolean): void } }).__composer.setCoordinator(true))
  await picker.waitFor({ state: "detached" })
  assert.equal(await picker.count(), 0, "the coordinator and the agents it starts run at the project's level: no level chip")
  assert.equal(await fixture.page.locator("[data-testid='codevalanche-composer-editor-row']").evaluate(row => row.closest("form")?.innerText ?? "").then(text => text.includes(LONG_MODEL_LABEL)), true, "the model selector stays")
  await fixture.page.evaluate(() => (window as unknown as { __composer: { setCoordinator(value: boolean): void } }).__composer.setCoordinator(false))
  await picker.waitFor()
  assert.deepEqual(fixture.errors, [])
})

test("the active coordinator composer has one draft and no permanent Watches the project strip at any panel width", async t => {
  const fixture = await mountComposer(t)
  for (const width of [360, 760, 1200]) {
    await fixture.page.evaluate(width => {
      const { __composer } = window as ComposerWindow
      __composer.setCoordinator(true)
      __composer.setWidth(width)
      __composer.setValue('One draft that wraps naturally. '.repeat(8))
    }, width)
    assert.equal(await fixture.page.getByTestId('coordinator-watch-line').count(), 0)
    assert.equal(await fixture.page.locator('textarea:visible').count(), 1)
    const geometry = await editorGeometry(fixture)
    assert.equal(geometry.sendBeside, true, `send remains beside the editor at ${width}px`)
    assert.equal(await fixture.page.getByTestId('codevalanche-native-permission-picker').count(), 0, "the coordinator has no level chip")
  }
  assert.deepEqual(fixture.errors, [])
})
