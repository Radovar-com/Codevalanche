/**
 * Owner, 14 Oct 2026: the PERMISSION picker looked disabled while the model
 * worked. Mounted from the composer's real view, real permission picker, real
 * effort picker and the real stylesheet, with a Claude Code run WORKING:
 *
 *  - the permission picker is enabled and takes a pick mid-run;
 *  - the effort picker is enabled too;
 *  - under the run bar the composer says what happened to the pick: "applied
 *    now" when the running turn took it, "from your next message" otherwise,
 *    in the reader's language; between notes the region is empty and takes no
 *    room.
 *
 * The container's part (which run is handed the pick, and the note it reports)
 * is unit-tested in tests/settings/codevalanche-live-run-settings.test.mts. Here a
 * permission pick goes through the real handler to the run's permission-mode
 * route, which the test answers itself, when it chooses: the note waits for the
 * run's answer and says what that answer was. (Before 23 Dec 2026 nothing
 * answered the route; the note came from the request failing on an unknown host,
 * so it appeared after the browser's name lookup, 0.05 s or 2.7 s later, and the
 * first test read it too early.) An effort pick is answered "next_turn" by the
 * harness at once.
 */
import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"

import { CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB, CODEVALANCHE_ROMANIAN_STUDIO_TRANSLATOR_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { mountMotionRegression } from "../_helpers/codevalancheMotionRegression.mts"

const ENTRY = `
  import React from "react";
  import { createRoot } from "react-dom/client";
  import { TooltipProvider } from "@/components/ui/tooltip";
  import { CodevalancheStudioChatComposerView } from "@/app/studio/_components/CodevalancheStudioChatComposerView";
  import { useCodevalancheStudioComposerFooterLayout } from "@/app/studio/_components/useCodevalancheStudioComposerFooterLayout";
  import { readCodevalancheStudioNativePermissionCatalog } from "@/app/studio/_components/codevalancheStudioNativePermissionModel";
  import { withAgentChatLiveNativePermission } from "@/app/studio/_components/containers/agentChatLiveNativePermission";

  const noop = () => {};
  const catalog = readCodevalancheStudioNativePermissionCatalog({ ok: true, harnessId: "claude-code", providerSupported: true,
    profiles: ["manual", "acceptEdits", "plan", "auto", "bypassPermissions"].map((id) => ({ id, allowed: true, description: null })) });
  const modelChoice = { driverId: "anthropic", connectionId: "fixture-account", modelId: "claude-opus-5", harnessId: "claude-code" };
  const model = { id: "claude:opus", label: "Claude Opus", provider: "anthropic", modelChoice, reasoningEfforts: ["low", "medium", "high", "max"] };

  function Harness() {
    const [permission, setPermission] = React.useState({ contractId: "claude-code", value: "manual", native: { permissionMode: "manual" } });
    const [effort, setEffort] = React.useState("high");
    const [note, setNote] = React.useState(null);
    const chatInputRef = React.useRef(null);
    const fileInputRef = React.useRef(null);
    const folderInputRef = React.useRef(null);
    const { composerFormRef, composerFooterLayout } = useCodevalancheStudioComposerFooterLayout();
    window.__picks = window.__picks || [];
    const input = {
      isRunningAgent: true, isSubmittingPrompt: false, recoveryContinuePending: false,
      desktopAgentProjection: { runId: "run_working", status: "running", harnessPermissionMode: null },
      selectedWorkspace: { id: "workspace", rootDir: "C:/fixture", gitInitialized: false }, conversationId: "conversation",
      chatInputRef, agentPrompt: "", onChangeAgentPrompt: noop, onStopAgentRun: noop,
      pendingAttachments: [], attachmentFeedback: null, attachmentCapabilityNotice: null, composerAnnotationChips: null,
      onRemoveAttachment: noop, onDismissAttachmentFeedback: noop, onDismissAttachmentCapabilityNotice: noop, onAddAttachmentFiles: noop,
      selectedChatModel: model, selectedChatModelId: model.id, defaultChatModelId: model.id,
      nativePermissionCatalog: catalog, nativePermissionDiscoveryStatus: "ready", nativePermissionPolicyReady: true,
      nativePermissionVocabulary: null, nativePermissionPreferredProfileId: null, nativePermission: permission,
      onSelectNativePermission: withAgentChatLiveNativePermission(next => { window.__picks.push("permission " + next.value); setPermission(next); }, () => "run_working", setNote),
      onRetryNativePermissionDiscovery: noop,
      liveSettingNote: note,
      chatModelsStatus: "live", chatModelPickerOpen: false, onSetChatModelPickerOpen: noop, chatModelPickerRef: { current: null },
      orderedChatModelOptions: [model], nativeChatModelOptions: [model], chatModelAccountSelections: {},
      selectedChatModelIntelligence: effort, selectedChatModelIntelligenceLabel: effort,
      selectedChatModelShortLabel: "Claude Opus", selectedChatModelTriggerShortLabel: "Claude Opus",
      chatModelTriggerLabel: "Claude Opus", chatModelTriggerTitle: "Claude Opus",
      onSelectChatModelIntelligence: (level) => { window.__picks.push("effort " + level); setEffort(level); setNote({ setting: "effort", applied: "next_turn" }); },
      onSelectChatModelWithIntelligence: noop, onSelectChatModelId: noop, onSetChatModelPickerView: noop,
      onRetryChatModels: noop, contextOccupancySnapshot: null, dictationOwnerId: "owner", onAppendVoiceTranscript: noop,
    };
    window.__clearNote = () => setNote(null);
    const levels = ["low", "medium", "high", "max"];
    return <TooltipProvider><div data-studio-viewport style={{ width: 760, paddingTop: 320 }} className="bg-[var(--codevalanche-studio-panel-bg)]">
      <div className="flex flex-col">
        <CodevalancheStudioChatComposerView
          input={input}
          attachmentPreviewState={{ previewAttachment: null, attachmentPreviewZoom: 1, openAttachmentPreview: noop, closeAttachmentPreview: noop, adjustAttachmentPreviewZoom: noop }}
          projectContextOwner={{ isCreatingContextWorkspace: false, contextWorkspaceError: null, handleAdoptFolder: noop, handleCreateContextWorkspace: async () => null,
            additionalFolderPaths: [], removeAdditionalFolder: noop, environmentSelection: null, setEnvironmentSelection: noop }}
          referenceActions={{ handleProjectPickerOpenChange: noop, selectComposerWorkspace: noop, selectComposerIndividualTask: async () => {},
            setSlashCommandTriggerFromTextarea: noop, dismissComposerTriggerMenu: noop, focusComposerAt: noop, insertComposerTrigger: noop,
            openSlashCommandMenuFromAddMenu: noop, applyComposerReferencePick: noop, removeComposerReference: noop, executeSlashCommand: noop }}
          submitActions={{ handleComposerFormSubmit: (event) => event.preventDefault(), handleComposerKeyDown: noop, handlePasteAttachment: noop,
            handleSelectCheckout: noop, ingestComposerLargeText: () => false, openComposerAttachmentPicker: noop, syncAgentPromptFromTextarea: noop }}
          activeSlashCommandDescendant={undefined} attachmentPreviewZoomPercent={100} canQueuePrompt={false} canSubmitPrompt={false}
          composerAttachmentAffordance={{ enabled: true, disabledReason: null }} composerBannerStack={[]}
          composerFooterLayout={composerFooterLayout} composerFormRef={composerFormRef} composerReadOnlyReason={null}
          composerReferenceBlockingNotice={null} composerReferenceEntries={[]} composerReferencesDeliverable={false}
          composerTextareaDisabled={false} composerTriggerMenu={null} dismissedComposerTriggerTokenRef={{ current: null }}
          fastModeAvailability={{ available: false }} fastModeBindingKey={null} fastModeEnabled={false}
          fileInputRef={fileInputRef} filteredProjectWorkspaces={[]} folderInputRef={folderInputRef} followUpNotice={null}
          hasComposerBannerStack={false} hasComposerTopChrome={false} hasGoalCardContent={false} hasOperationalComposerBanners={false}
          isDraggingFiles={false} isIndividualTaskContext={false} isNewConversationDraft={false}
          isVoiceRecording={false} noModelNotice={null} projectPickerOpen={false} projectPickerQuery="" projectPickerWorkspaces={[]}
          projectSwitchStatus={null} queueBanner={undefined} queuedSteerPanelProps={{}} retainedContextOccupancy={null}
          runPlanHudView={{ visible: false }} selectedChatModelBaseEffortLevels={levels} selectedChatModelEffortLevels={levels}
          selectedChatModelPolicyOption={null} selectedModelReason={null} selectedProjectLabel="Fixture"
          setComposerTriggerMenu={noop} setFastModeSelection={noop} setIsDraggingFiles={noop} setIsVoiceRecording={noop}
          setProjectPickerQuery={noop} setSlashCommandActiveIndex={noop} showProjectPicker={false} slashCommandActiveIndex={0}
          slashCommandMenuOpen={false} slashCommandMenuRef={{ current: null }} slashCommandOptions={[]} slashCommandsDisabledReason={null}
          slashCommandNotice={null} slashMenuCommands={[]} studioTranslator={{ t: (key) => key }} sendVoiceModeUtterance={async () => "accepted"}
          tasksHomeWorkspace={null} voiceDictation={{ engine: { kind: "local" }, engineLabel: null, transcribe: async () => ({ text: "" }), voiceModePreferences: {} }}
          voiceFinishRef={{ current: null }} voiceModeOwnerId="owner" voiceModeReplyRef={{ current: null }}
        />
      </div>
    </div></TooltipProvider>;
  }
  createRoot(document.getElementById("root")).render(<Harness />);
  window.__ready = true;
`

function stubs(translator: string) {
  return {
    "lib/localization/codevalancheStudioLocalization": translator + `
      exports.translateCodevalancheStudioMessage = (message) => typeof message === "string" ? message : exports.translateCodevalancheStudio(message.key, message.values);
      exports.createCodevalancheStudioMessage = (key, values) => ({ key, values });
    `,
    // The composer's add menu reads its Settings words through the runtime snapshot; they are not under test here.
    "lib/localization/codevalancheLocalizationRuntime": 'exports.useCodevalancheTextDirection = () => "ltr"; exports.readCodevalancheTextDirection = () => "ltr"; exports.getCodevalancheLocalizationSnapshot = () => ({ translator: { t: key => key, formattingLocale: "en" } });',
    "app/studio/_components/CodevalancheStudioCompanionMount": "exports.CodevalancheStudioCompanionMount = () => null;",
    "app/studio/_components/CodevalancheStudioComposerBannerStack": "exports.CodevalancheStudioComposerBannerStack = () => null;",
    "app/studio/_components/CodevalancheStudioChatAttachmentPreviewDialog": "exports.CodevalancheStudioChatAttachmentPreviewDialog = () => null;",
    "app/studio/_components/CodevalancheStudioChatProjectContextPicker": "exports.CodevalancheStudioChatProjectContextPicker = () => null;",
    "app/studio/_components/CodevalancheStudioComposerEnvironmentPicker": "exports.CodevalancheStudioComposerEnvironmentPicker = () => null;",
    "app/studio/_components/CodevalancheStudioSlashCommandMenu": "exports.CodevalancheStudioSlashCommandMenu = () => null;",
    "app/studio/_components/useCodevalancheModelFavorites": "exports.useCodevalancheModelFavorites = () => ({ version: 1, items: [] });",
    "app/studio/_components/useCodevalancheModelFavoritesToggle": "exports.useCodevalancheModelFavoritesToggle=()=>async()=>\"failed\";",
    "app/studio/_components/CodevalancheComposerVoiceMode": "exports.CodevalancheComposerVoiceMode = (props) => props.renderIdle({ start() {}, shortcutLabel: null, noticeId: \"voice-notice\" });",
    "app/studio/_components/CodevalancheComposerVoiceRecorder": "exports.CodevalancheComposerVoiceRecorder = () => null;",
  }
}

async function mountRunningComposer(t: TestContext, translator: string) {
  return mountMotionRegression(t, { entry: ENTRY, stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB }, stubsByModule: stubs(translator) },
    { viewport: { width: 900, height: 760 } })
}

type MountedPage = Awaited<ReturnType<typeof mountRunningComposer>>["page"]
const NOTE_SELECTOR = "[data-testid='codevalanche-composer-live-setting-note']"

/** The working run's answer to a permission pick, held until the test releases it. */
async function holdRunPermissionAnswer(page: MountedPage, applied: "live" | "next_turn"): Promise<() => void> {
  let release!: () => void
  const released = new Promise<void>((resolve) => { release = resolve })
  await page.route("**/api/codevalanche-desktop/agent/runs/run_working/permission-mode", async (route) => {
    await released
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true, applied, runId: "run_working" }) })
  })
  return release
}

async function pickPlanPermission(page: MountedPage) {
  const permission = page.getByTestId("codevalanche-native-permission-picker")
  await permission.press("Enter")
  await page.locator("[data-permission-mode='plan'][role='menuitemradio']").click()
  await page.getByRole("menu").waitFor({ state: "hidden" })
}

async function readNoteOnceAnswered(page: MountedPage, release: () => void): Promise<string> {
  assert.equal(await page.locator(NOTE_SELECTOR).innerText(), "", "nothing is claimed before the run answers")
  release()
  await page.waitForFunction((selector) => (document.querySelector(selector)?.textContent ?? "") !== "", NOTE_SELECTOR)
  return page.locator(NOTE_SELECTOR).innerText()
}

test("while a run works, the permission and effort pickers are usable and the composer says what happened to each pick", async (t) => {
  const { page } = await mountRunningComposer(t, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB)
  const note = page.getByTestId("codevalanche-composer-live-setting-note")
  const permission = page.getByTestId("codevalanche-native-permission-picker")
  await permission.waitFor()

  // Between notes the live region is mounted (so each note is announced), empty and takes no room.
  assert.equal(await note.getAttribute("role"), "status")
  assert.equal(await note.getAttribute("aria-live"), "polite")
  assert.equal(await note.innerText(), "")
  assert.equal(await note.evaluate((el) => (el as HTMLElement).offsetHeight), 0)

  assert.equal(await permission.isDisabled(), false, "the permission picker is not locked while the agent works")
  const release = await holdRunPermissionAnswer(page, "next_turn")
  await pickPlanPermission(page)
  assert.deepEqual(await page.evaluate(() => (window as unknown as { __picks: string[] }).__picks), ["permission plan"])
  assert.equal(await readNoteOnceAnswered(page, release), "Permission mode applies from your next message")
  assert.equal(await note.getAttribute("data-applied"), "next_turn")
  const placement = await note.evaluate((el) => {
    const row = document.querySelector("[data-testid='codevalanche-composer-run-context-row']") as HTMLElement
    return { inForm: el.closest("form") !== null, belowRunBar: el.getBoundingClientRect().top >= row.getBoundingClientRect().bottom - 0.5, height: (el as HTMLElement).offsetHeight }
  })
  assert.deepEqual({ inForm: placement.inForm, belowRunBar: placement.belowRunBar }, { inForm: true, belowRunBar: true }, "the note sits under the run bar it speaks about")
  assert.ok(placement.height > 0 && placement.height <= 24, `one caption line, got ${placement.height}px`)

  const effort = page.getByTestId("codevalanche-effort-picker")
  assert.equal(await effort.isDisabled(), false, "the effort picker is not locked while the agent works")
  await effort.click()
  const slider = page.getByTestId("codevalanche-effort-picker-slider")
  await slider.focus()
  await slider.press("Home")
  assert.deepEqual(await page.evaluate(() => (window as unknown as { __picks: string[] }).__picks), ["permission plan", "effort low"])
  assert.equal(await note.innerText(), "Reasoning effort applies from your next message")
  assert.equal(await note.getAttribute("data-setting"), "effort")

  await page.evaluate(() => (window as unknown as { __clearNote: () => void }).__clearNote())
  await page.waitForFunction(() => document.querySelector("[data-testid='codevalanche-composer-live-setting-note']")?.textContent === "")
  assert.equal(await note.evaluate((el) => (el as HTMLElement).offsetHeight), 0, "an expired note leaves no room behind")
})

test("the note is the reader's language", async (t) => {
  const { page } = await mountRunningComposer(t, CODEVALANCHE_ROMANIAN_STUDIO_TRANSLATOR_STUB)
  const permission = page.getByTestId("codevalanche-native-permission-picker")
  await permission.waitFor()
  assert.equal(await permission.isDisabled(), false)
  const release = await holdRunPermissionAnswer(page, "next_turn")
  await pickPlanPermission(page)
  assert.equal(await readNoteOnceAnswered(page, release), "Modul de permisiuni se aplică de la următorul mesaj")
})

test("a permission the working run confirms says it applies now", async (t) => {
  const { page } = await mountRunningComposer(t, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB)
  await page.getByTestId("codevalanche-native-permission-picker").waitFor()
  const release = await holdRunPermissionAnswer(page, "live")
  await pickPlanPermission(page)
  assert.equal(await readNoteOnceAnswered(page, release), "Permission mode applied now")
  assert.equal(await page.locator(NOTE_SELECTOR).getAttribute("data-applied"), "live")
})

test("the container's note belongs to the conversation the pick was made in, and expires", async (t) => {
  const { page } = await mountMotionRegression(t, { stubsByModule: {}, entry: `
    import React from "react";
    import { createRoot } from "react-dom/client";
    import { useAgentChatLiveSettingNote, AGENT_CHAT_LIVE_SETTING_NOTE_MS } from "@/app/studio/_components/containers/useAgentChatLiveSettingNote";
    function Probe() {
      const [conversation, setConversation] = React.useState("a");
      const { note, report } = useAgentChatLiveSettingNote(conversation);
      window.__probe = { report, setConversation, ms: AGENT_CHAT_LIVE_SETTING_NOTE_MS };
      return <output data-testid="note">{note ? note.setting + ":" + note.applied : "none"}</output>;
    }
    createRoot(document.getElementById("root")).render(<Probe />);
    window.__ready = true;
  ` }, { fakeClock: true })
  type Probe = { report: (note: { setting: string; applied: string }) => void; setConversation: (key: string) => void; ms: number }
  const probe = <T,>(fn: (value: Probe) => T) => page.evaluate(`(${fn.toString()})(window.__probe)`) as Promise<T>
  const shown = () => page.getByTestId("note").innerText()
  await page.getByTestId("note").waitFor()
  assert.equal(await probe((value) => value.ms), 6_000)
  await probe((value) => value.report({ setting: "permission", applied: "live" }))
  await page.waitForFunction(() => document.querySelector("[data-testid='note']")?.textContent === "permission:live")
  // An answer that lands after the view moved to another conversation is not shown there.
  await probe((value) => value.setConversation("b"))
  await page.waitForFunction(() => document.querySelector("[data-testid='note']")?.textContent === "none")
  await probe((value) => value.setConversation("a"))
  await page.waitForFunction(() => document.querySelector("[data-testid='note']")?.textContent === "permission:live")
  // The newest pick replaces the note and restarts its time.
  await page.clock.runFor(4_000)
  await probe((value) => value.report({ setting: "effort", applied: "next_turn" }))
  await page.waitForFunction(() => document.querySelector("[data-testid='note']")?.textContent === "effort:next_turn")
  await page.clock.runFor(4_000)
  assert.equal(await shown(), "effort:next_turn", "4 s after the newest pick it still shows")
  await page.clock.runFor(2_500)
  await page.waitForFunction(() => document.querySelector("[data-testid='note']")?.textContent === "none")
})

test("a late permission receipt cannot replace a later pick in the same conversation", async t => {
  const { page } = await mountMotionRegression(t, { stubsByModule: {}, entry: `
    import React from "react";
    import { createRoot } from "react-dom/client";
    import { useAgentChatLiveSettingNote } from "@/app/studio/_components/containers/useAgentChatLiveSettingNote";
    import { withAgentChatLiveNativePermission } from "@/app/studio/_components/containers/agentChatLiveNativePermission";
    const pending = new Map();
    window.fetch = url => new Promise(resolve => pending.set(String(url).split("/").at(-2), resolve));
    function Probe() {
      const { note, report } = useAgentChatLiveSettingNote("same");
      const [run, setRun] = React.useState("first");
      const pick = withAgentChatLiveNativePermission(() => setRun("second"), () => run, report);
      window.pick = value => pick({ contractId: "example", value, native: {} });
      window.pending = pending;
      window.__ready = true;
      return <output data-run={run}>{note?.applied ?? "none"}</output>;
    }
    createRoot(document.getElementById("root")).render(<Probe />);
  ` })
  await page.locator("output").waitFor()
  await page.evaluate("window.pick('one')")
  await page.waitForFunction(() => document.querySelector("output")?.dataset.run === "second")
  await page.evaluate("window.pick('two')")
  await page.waitForFunction("window.pending.size === 2")
  await page.evaluate('window.pending.get("second")(Response.json({ok:true,runId:"second",applied:"next_turn",reason:"run_not_live"}))')
  await page.waitForFunction(() => document.querySelector("output")?.textContent === "next_turn")
  await page.evaluate('window.pending.get("first")(Response.json({ok:true,runId:"first",applied:"live"}))')
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
  assert.equal(await page.locator("output").innerText(), "next_turn")
})
