/**
 * THE COMPOSER'S VOICE CONTROLS, STATE BY STATE (owner, 9 Nov 2026: "those
 * buttons in the composer: what is shown, when it is shown, how it stops; I
 * want all these details right").
 *
 * The real composer view, editor row, send slot, voice mode component, voice
 * controls and dictation recorder, with the real stylesheet, in Chromium. What
 * they are DRIVEN by is stood in for: the voice loop (its surface is set by the
 * test), the recorder's phase (the shell's own UI-state seam) and the
 * microphone hardware. Each row of the table below is one moment a person can
 * be in; the test reads what the composer shows in it.
 *
 * CODEVALANCHE_VOICE_STATES_SHOTS=<folder> also writes one screenshot per state
 * (for the owner's report only).
 */
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import path from "node:path"
import test from "node:test"

import { CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { mountMotionRegression } from "../_helpers/codevalancheMotionRegression.mts"
import { CODEVALANCHE_SETTINGS_MESSAGES_EN } from "../helpers/localizedTexts.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

const ENTRY = `
  import React from "react";
  import { createRoot } from "react-dom/client";
  import { flushSync } from "react-dom";
  import { TooltipProvider } from "@/components/ui/tooltip";
  import { CodevalancheStudioChatComposerView } from "@/app/studio/_components/CodevalancheStudioChatComposerView";
  import { useCodevalancheStudioComposerFooterLayout } from "@/app/studio/_components/useCodevalancheStudioComposerFooterLayout";
  import { useCodevalancheStudioComposerEditorLayout } from "@/app/studio/_components/useCodevalancheStudioComposerEditorLayout";
  import { readCodevalancheStudioNativePermissionCatalog } from "@/app/studio/_components/codevalancheStudioNativePermissionModel";

  const fixtureFetch=window.fetch.bind(window);
  window.fetch=(url,options)=>String(url).includes('/api/codevalanche-desktop/settings')
    ? Promise.resolve(Response.json({ok:true,settings:{}})):fixtureFetch(url,options);
  const noop = () => {};
  const catalog = readCodevalancheStudioNativePermissionCatalog({ ok: true, harnessId: "codex", providerSupported: true,
    profiles: [":read-only", ":workspace", ":danger-full-access"].map((id) => ({ id, description: null, allowed: true })) });
  const modelChoice = { driverId: "codex", connectionId: "fixture-account", modelId: "fixture-model", harnessId: "codex" };
  const model = { id: "codex:fixture-model", label: "GPT-5.5", provider: "codex", modelChoice };
  window.__events = { voiceStops: 0, voiceStarts: 0, runStops: 0, pauses: 0, submits: 0 };

  function Harness() {
    const [state, setState] = React.useState({ width: 760, value: "", running: false, readOnly: null });
    const [recording, setRecording] = React.useState(false);
    const [, setPaint] = React.useState(0);
    const chatInputRef = React.useRef(null);
    const fileInputRef = React.useRef(null);
    const folderInputRef = React.useRef(null);
    const { composerFormRef, composerFooterLayout } = useCodevalancheStudioComposerFooterLayout();
    const value = state.value;
    const setValue = (next) => setState((current) => ({ ...current, value: next }));
    useCodevalancheStudioComposerEditorLayout({ textareaRef: chatInputRef, value, densityScale: 1, isVoiceRecording: recording, layoutKey: false });
    React.useLayoutEffect(() => {
      window.__composer = { set: (patch) => flushSync(() => setState((current) => ({ ...current, ...patch }))), repaint: () => flushSync(() => setPaint((count) => count + 1)) };
    });
    const input = {
      isRunningAgent: state.running, isSubmittingPrompt: state.submitting === true, recoveryContinuePending: state.recovery === true, desktopAgentProjection: null,
      selectedWorkspace: { id: "workspace", rootDir: "C:/fixture", gitInitialized: false }, conversationId: "conversation",
      readOnlyReason: state.readOnly,
      chatInputRef, agentPrompt: value, onChangeAgentPrompt: setValue, onStopAgentRun: () => { window.__events.runStops += 1; },
      composerReferences: [], queuedPrompts: [],
      pendingAttachments: state.withFile ? [{ localId: "kept", name: "draft.txt", mimeType: "text/plain", size: 12, status: "ready" }] : [], attachmentFeedback: null, attachmentCapabilityNotice: null, composerAnnotationChips: null,
      onRemoveAttachment: noop, onDismissAttachmentFeedback: noop, onDismissAttachmentCapabilityNotice: noop, onAddAttachmentFiles: noop,
      selectedChatModel: model, selectedChatModelId: model.id, defaultChatModelId: model.id,
      nativePermissionCatalog: catalog, nativePermissionDiscoveryStatus: "ready", nativePermissionPolicyReady: true,
      nativePermissionVocabulary: null, nativePermissionPreferredProfileId: ":danger-full-access",
      nativePermission: { contractId: "codex", value: ":danger-full-access", native: { permissions: ":danger-full-access" } },
      onSelectNativePermission: noop, onRetryNativePermissionDiscovery: noop,
      chatModelsStatus: "live", chatModelPickerOpen: false, onSetChatModelPickerOpen: noop, chatModelPickerRef: { current: null },
      orderedChatModelOptions: [model], nativeChatModelOptions: [model], chatModelAccountSelections: {},
      selectedChatModelIntelligence: "high", selectedChatModelIntelligenceLabel: "High",
      selectedChatModelShortLabel: "GPT-5.5", selectedChatModelTriggerShortLabel: "GPT-5.5",
      chatModelTriggerLabel: "GPT-5.5", chatModelTriggerTitle: "GPT-5.5",
      onSelectChatModelIntelligence: noop, onSelectChatModelWithIntelligence: noop, onSelectChatModelId: noop, onSetChatModelPickerView: noop,
      onRetryChatModels: noop, contextOccupancySnapshot: null, dictationOwnerId: "owner", onAppendVoiceTranscript: noop,
    };
    const levels = ["low", "medium", "high", "max"];
    return <TooltipProvider delayDuration={0}><div data-studio-viewport style={{ width: state.width, paddingTop: 150 }} className="bg-[var(--codevalanche-studio-panel-bg)]">
      <div className="flex flex-col" data-testid="fixture-column">
        <CodevalancheStudioChatComposerView
          input={input}
          attachmentPreviewState={{ previewAttachment: null, attachmentPreviewZoom: 1, openAttachmentPreview: noop, closeAttachmentPreview: noop, adjustAttachmentPreviewZoom: noop }}
          projectContextOwner={{ isCreatingContextWorkspace: false, contextWorkspaceError: null, handleAdoptFolder: noop, handleCreateContextWorkspace: async () => null,
            additionalFolderPaths: [], removeAdditionalFolder: noop, environmentSelection: null, setEnvironmentSelection: noop }}
          referenceActions={{ handleProjectPickerOpenChange: noop, selectComposerWorkspace: noop, selectComposerIndividualTask: async () => {},
            setSlashCommandTriggerFromTextarea: noop, dismissComposerTriggerMenu: noop, focusComposerAt: noop, insertComposerTrigger: noop,
            openSlashCommandMenuFromAddMenu: noop, applyComposerReferencePick: noop, removeComposerReference: noop, executeSlashCommand: noop }}
          submitActions={{ handleComposerFormSubmit: (event) => { event.preventDefault(); window.__events.submits += 1; }, handleComposerKeyDown: noop, handlePasteAttachment: noop,
            handleSelectCheckout: noop, ingestComposerLargeText: () => false, openComposerAttachmentPicker: noop, syncAgentPromptFromTextarea: noop }}
          activeSlashCommandDescendant={undefined} attachmentPreviewZoomPercent={100} canQueuePrompt={state.running && value.trim().length > 0} canSubmitPrompt={value.trim().length > 0}
          composerAttachmentAffordance={{ enabled: true, disabledReason: null }} composerBannerStack={[]}
          composerFooterLayout={composerFooterLayout} composerFormRef={composerFormRef} composerReadOnlyReason={state.readOnly}
          composerReferenceBlockingNotice={null} composerReferenceEntries={[]} composerReferencesDeliverable={false}
          composerTextareaDisabled={Boolean(state.readOnly)} composerTriggerMenu={null} dismissedComposerTriggerTokenRef={{ current: null }}
          fastModeAvailability={{ available: false }} fastModeBindingKey={null} fastModeEnabled={false}
          fileInputRef={fileInputRef} filteredProjectWorkspaces={[]} folderInputRef={folderInputRef} followUpNotice={null}
          hasComposerBannerStack={false} hasComposerTopChrome={false} hasGoalCardContent={false} hasOperationalComposerBanners={false}
          isDraggingFiles={false} isIndividualTaskContext={false} isNewConversationDraft={false}
          isVoiceRecording={recording} noModelNotice={null} projectPickerOpen={false} projectPickerQuery="" projectPickerWorkspaces={[]}
          projectSwitchStatus={null} queueBanner={undefined} queuedSteerPanelProps={{}} retainedContextOccupancy={null}
          runPlanHudView={{ visible: false }} selectedChatModelBaseEffortLevels={levels} selectedChatModelEffortLevels={levels}
          selectedChatModelPolicyOption={null} selectedModelReason={null} selectedProjectLabel="Fixture"
          setComposerTriggerMenu={noop} setFastModeSelection={noop} setIsDraggingFiles={noop} setIsVoiceRecording={setRecording}
          setProjectPickerQuery={noop} setSlashCommandActiveIndex={noop} showProjectPicker={false} slashCommandActiveIndex={0}
          slashCommandMenuOpen={false} slashCommandMenuRef={{ current: null }} slashCommandOptions={[]} slashCommandsDisabledReason={null}
          slashCommandNotice={null} slashMenuCommands={[]} studioTranslator={{ t: (key) => key }} sendVoiceModeUtterance={async () => "accepted"}
          tasksHomeWorkspace={null} voiceDictation={{ engine: { kind: "local" }, engineLabel: "On this computer", systemVoiceChosen: true, transcribe: async () => ({ text: "" }), voiceModePreferences: {} }}
          voiceFinishRef={{ current: null }} voiceModeOwnerId="owner" voiceModeReplyRef={{ current: null }}
        />
      </div>
    </div></TooltipProvider>;
  }
  createRoot(document.getElementById("root")).render(<Harness />);
  window.__ready = true;
`

const IDLE_SURFACE = `{ active: false, starting: false, phase: "idle", level: 0, blocked: null, refusal: null, speechFailed: false, speechAvailability: { kind: "available" } }`

const STUBS = {
  "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB + `
    exports.translateCodevalancheStudioMessage = (message) => typeof message === "string" ? message : exports.translateCodevalancheStudio(message.key, message.values);
    exports.createCodevalancheStudioMessage = (key, values) => ({ key, values });
  `,
  "lib/localization/codevalancheSettingsLocalization": `const COPY=${JSON.stringify(CODEVALANCHE_SETTINGS_MESSAGES_EN)};exports.translateCodevalancheSettings=(key,values)=>{let text=COPY[key]??key;for(const[name,value]of Object.entries(values||{}))text=String(text).split('{'+name+'}').join(String(value));return text;};`,
  "lib/localization/codevalancheLocalizationRuntime": 'exports.useCodevalancheTextDirection = () => "ltr"; exports.readCodevalancheTextDirection = () => "ltr";',
  "app/studio/_components/CodevalancheStudioCompanionMount": "exports.CodevalancheStudioCompanionMount = () => null;",
  "app/studio/_components/CodevalancheStudioComposerBannerStack": "exports.CodevalancheStudioComposerBannerStack = () => null;",
  "app/studio/_components/CodevalancheStudioChatAttachmentPreviewDialog": "exports.CodevalancheStudioChatAttachmentPreviewDialog = () => null;",
  "app/studio/_components/CodevalancheStudioChatProjectContextPicker": "exports.CodevalancheStudioChatProjectContextPicker = () => null;",
  "app/studio/_components/CodevalancheStudioComposerEnvironmentPicker": "exports.CodevalancheStudioComposerEnvironmentPicker = () => null;",
  "app/studio/_components/CodevalancheStudioSlashCommandMenu": "exports.CodevalancheStudioSlashCommandMenu = () => null;",
  "app/studio/_components/useCodevalancheModelFavorites": "exports.useCodevalancheModelFavorites = () => ({ version: 1, items: [] });",
  "app/studio/_components/useCodevalancheModelFavoritesToggle": "exports.useCodevalancheModelFavoritesToggle=()=>async()=>\"failed\";",
  // The voice loop: the state a test sets, and the calls the composer makes on it.
  "app/studio/_components/useCodevalancheVoiceMode": `exports.useCodevalancheVoiceMode = () => ({ ...(window.__voiceSurface || ${IDLE_SURFACE}),
    toggle() { window.__events.voiceStarts += 1; }, stop() { window.__events.voiceStops += 1; }, togglePause() { window.__events.pauses += 1; },
    readOutputLevel: () => 0.2, retryPending() {}, updatePreferences() {}, voices: [], preferences: {} });`,
  "lib/ui/codevalancheKeymapRuntime": "exports.useCodevalancheKeymap = () => [];",
  "app/studio/_components/codevalancheVoiceModeShortcut": 'exports.formatCodevalancheVoiceModeShortcut = () => "Ctrl+Shift+Space"; exports.resolveCodevalancheVoiceModeShortcut = () => false;',
  "app/studio/_components/CodevalancheComposerVoiceInstallDialog": "exports.CodevalancheComposerVoiceInstallDialog = () => null;",
  "app/studio/_components/containers/codevalancheStudioUiStateOverride": "exports.useCodevalancheStudioUiStateOverride = () => window.__recorderPhase ? { voiceDictation: { phase: window.__recorderPhase } } : null;",
  "app/studio/_components/codevalancheComposerVoiceCapture": `
    class CodevalancheVoiceCaptureFailure extends Error { constructor(reason, message) { super(message); this.reason = reason; } }
    exports.CodevalancheVoiceCaptureFailure = CodevalancheVoiceCaptureFailure;
    exports.startCodevalancheVoiceCapture = async () => { throw new CodevalancheVoiceCaptureFailure("device-unavailable", "No microphone in this fixture."); };
  `,
}

type Shown = {
  /** What the send slot holds: the round voice button, voice mode's Stop, its Stop/Send capsule, Send, or nothing. */
  slot: "voice-start" | "voice-stop" | "voice-split" | "send" | "send-disabled" | "none"
  /** The run's own Stop (the square) is shown beside it. */
  runStop: boolean
  placeholder: string
  microphone: string | null
  light: string | null
  notice: string | null
  problems: string[]
}

const LISTENING = { active: true, starting: false, phase: "listening", level: 0.2, blocked: null, refusal: null, speechFailed: false, speechAvailability: { kind: "available" }, paused: false }
const PLACEHOLDER = "Describe what to change in this project..."

type State = { name: string; composer?: { value?: string; running?: boolean; readOnly?: string | null }; voice?: Record<string, unknown> | null; recorder?: { kind: string } | null; expect: Partial<Shown> }

/** One row per moment: what the person did, and what the composer shows. */
const STATES: State[] = [
  // ---- voice mode off
  { name: "01 idle, empty composer", expect: { slot: "voice-start", runStop: false, placeholder: PLACEHOLDER, microphone: "idle", light: "off", notice: null } },
  { name: "02 idle, something typed", composer: { value: "Add a dark theme" }, expect: { slot: "send", runStop: false, microphone: "idle", light: "off" } },
  { name: "03 the agent works, empty composer", composer: { running: true }, expect: { slot: "none", runStop: true, microphone: "idle", light: "off" } },
  // Maintainer, 14 Nov 2026: one button, like Claude -- Send alone while there is something to send.
  { name: "04 the agent works, something typed", composer: { running: true, value: "Also the footer" }, expect: { slot: "send", runStop: false, light: "off" } },
  { name: "05 dictating (microphone pressed)", recorder: { kind: "recording" }, expect: { slot: "voice-start", runStop: false, microphone: "recording", light: "off" } },
  { name: "06 another conversation is in voice mode", voice: { busyElsewhere: true }, expect: { slot: "send-disabled", runStop: false, placeholder: PLACEHOLDER, microphone: "idle", light: "off" } },
  { name: "07 voice mode could not open the microphone", voice: { blocked: "capture-failed" }, expect: { slot: "voice-start", light: "off", notice: "The microphone could not be opened." } },
  // ---- voice mode on
  { name: "08 voice mode starting", voice: { ...LISTENING, active: false, starting: true, phase: "idle" }, expect: { slot: "voice-stop", runStop: false, placeholder: "Starting microphone…", light: "starting" } },
  { name: "09 listening", voice: LISTENING, expect: { slot: "voice-stop", runStop: false, placeholder: "Listening…", microphone: "voice-mode", light: "listening", notice: null } },
  // Maintainer, 23 Dec 2026: the engine took a minute to load and the composer said "Listening" all along.
  { name: "16 listening while the speech engine still loads", voice: { ...LISTENING, enginePreparing: true }, expect: { slot: "voice-stop", placeholder: "Getting voice ready… you can already speak", light: "listening", notice: null } },
  { name: "10 the agent works on what was said", composer: { running: true }, voice: { ...LISTENING, phase: "thinking", hearing: false }, expect: { slot: "voice-stop", runStop: true, placeholder: "Thinking…", microphone: "voice-mode", light: "thinking" } },
  { name: "11 the agent speaks", voice: { ...LISTENING, phase: "speaking" }, expect: { slot: "voice-stop", runStop: false, placeholder: "Agent is speaking…", light: "speaking" } },
  { name: "12 typing during voice mode", composer: { value: "and put the link in the chat" }, voice: { ...LISTENING, paused: true }, expect: { slot: "voice-split", runStop: false, microphone: "voice-mode-paused", light: "typing" } },
  { name: "13 microphone turned off by the person", voice: { ...LISTENING, paused: true }, expect: { slot: "voice-stop", placeholder: "Microphone off", microphone: "voice-mode-paused", light: "listening" } },
  { name: "14 a spoken message could not be delivered", voice: { ...LISTENING, deliveryFailed: true }, expect: { slot: "voice-stop", light: "listening", notice: "Speech was not accepted. Review the composer before retrying." } },
  { name: "15 no voice to read replies with", voice: { ...LISTENING, speechAvailability: { kind: "no-voices" } }, expect: { slot: "voice-stop", light: "listening" } },
]

async function read(page: import("@playwright/test").Page): Promise<Shown> {
  return page.evaluate(() => {
    const slot = document.querySelector("[data-testid='codevalanche-composer-send-slot']") as HTMLElement
    const visible = (element: Element | null): element is HTMLElement => {
      if (!(element instanceof HTMLElement) || element.closest("[inert]")) return false
      const box = element.getBoundingClientRect()
      return box.width > 0 && box.height > 0 && getComputedStyle(element).visibility !== "hidden"
    }
    const live = slot.querySelector("[data-testid='voice-live-control']")
    const start = slot.querySelector("[data-testid='composer-voice-mode-start']")
    const send = [...slot.querySelectorAll("button[type='submit']")].find(button => !button.closest("[data-testid='voice-live-control']")) as HTMLButtonElement | undefined
    const runStop = slot.querySelector("[data-testid='playlist-composer-stop']")
    const which = visible(live) ? (live.getAttribute("data-face") === "split" ? "voice-split" : "voice-stop")
      : visible(start) ? "voice-start" : visible(send ?? null) ? (send!.disabled ? "send-disabled" : "send") : "none"
    // Nothing a person can press may lie over another control, or outside the composer's card.
    const problems: string[] = []
    const card = (slot.closest(".cv-composer-surface") as HTMLElement).getBoundingClientRect()
    const pressable = [...slot.querySelectorAll("button")].filter(visible)
    const boxes = pressable.map(button => ({ name: button.getAttribute("aria-label") ?? button.textContent ?? "?", box: button.getBoundingClientRect() }))
    for (const { name, box } of boxes) {
      if (box.left < card.left - 0.5 || box.right > card.right + 0.5 || box.top < card.top - 0.5 || box.bottom > card.bottom + 0.5) problems.push(`${name} leaves the composer`)
      if (box.height < 24 || box.width < 24) problems.push(`${name} is ${Math.round(box.width)}x${Math.round(box.height)}`)
    }
    for (let a = 0; a < boxes.length; a += 1) for (let b = a + 1; b < boxes.length; b += 1) {
      const [one, two] = [boxes[a]!.box, boxes[b]!.box]
      if (one.left < two.right - 0.5 && two.left < one.right - 0.5 && one.top < two.bottom - 0.5 && two.top < one.bottom - 0.5) problems.push(`${boxes[a]!.name} overlaps ${boxes[b]!.name}`)
    }
    const microphone = document.querySelector("[data-testid='composer-voice-record']")
    return {
      slot: which as never, runStop: visible(runStop),
      placeholder: (document.querySelector("#codevalanche-agent-composer textarea") as HTMLTextAreaElement).placeholder,
      microphone: microphone?.getAttribute("data-voice-phase") ?? null,
      light: document.querySelector("[data-testid='voice-glow']")?.getAttribute("data-mood") ?? null,
      notice: document.querySelector("[data-testid='composer-voice-mode-notice']")?.textContent?.trim() ?? null,
      problems,
    }
  })
}

test("the composer's voice controls: what is shown in each state, and how each one stops", async (t) => {
  const shots = process.env.CODEVALANCHE_VOICE_STATES_SHOTS || null
  if (shots) await fs.mkdir(shots, { recursive: true })
  for (const theme of shots ? ["dark", "light"] as const : ["dark"] as const) {
    const fixture = await mountMotionRegression(t, { entry: ENTRY, stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB }, stubsByModule: STUBS },
      { origin: "https://codevalanche-voice-states.test", viewport: { width: 820, height: 420 }, theme } as never)
    const { page } = fixture
    await page.waitForSelector("[data-testid='composer-voice-record']")
    type Host = { __composer: { set(patch: unknown): void; repaint(): void }; __voiceSurface?: unknown; __recorderPhase?: unknown; __events: Record<string, number> }
    const show = async (state: State) => {
      await page.evaluate((next) => {
        const host = window as unknown as Host
        host.__voiceSurface = next.voice ? { active: false, starting: false, phase: "idle", level: 0, blocked: null, refusal: null, speechFailed: false, speechAvailability: { kind: "available" }, ...next.voice } : null
        host.__recorderPhase = next.recorder ?? null
        host.__composer.set({ value: "", running: false, readOnly: null, ...next.composer })
        host.__composer.repaint()
      }, state)
      // The slot's faces cross-fade and grow from 96 % to full size in 0.35 s
      // (`.cv-voice-live-face`, ui-library.css). Read once that transition has
      // ENDED, not after a fixed wait of the same length: at exactly 350 ms the
      // incoming face could still be at 99.9 %, and its 24 px Send half read as
      // 23.99 px, "too small", on a slower run (24 Nov 2026). The light and the
      // bars never stop moving, so only the faces are waited for.
      await page.waitForTimeout(350)
      await page.evaluate(() => Promise.all([...document.querySelectorAll(".cv-voice-live-face")]
        .flatMap(face => face.getAnimations()).map(animation => animation.finished.catch(() => null))))
    }
    // Every state is read before any is judged, so one wrong state does not hide the others.
    const wrong: string[] = []
    for (const width of [760, 390]) {
      await page.evaluate((next) => (window as unknown as Host).__composer.set({ width: next }), width)
      for (const state of STATES) {
        await show(state)
        const shown = await read(page)
        const label = `${theme} ${width}px, ${state.name}`
        for (const [key, value] of Object.entries(state.expect)) {
          if (JSON.stringify(shown[key as keyof Shown]) !== JSON.stringify(value)) wrong.push(`${label}: ${key} is ${JSON.stringify(shown[key as keyof Shown])}, not ${JSON.stringify(value)}`)
        }
        for (const problem of shown.problems) wrong.push(`${label}: ${problem}`)
        if (shots) await page.screenshot({ path: path.join(shots, `${theme}-${width}-${state.name.replace(/[^a-z0-9]+/giu, "-")}.png`), clip: { x: 0, y: 60, width: Math.min(width + 40, 820), height: 300 } })
      }
    }
    assert.deepEqual(wrong, [], "what the composer shows")

    // HOW EACH ONE STOPS. Voice mode's Stop ends voice mode and never the run; the run's Stop ends the run and never voice mode.
    await page.evaluate((next) => (window as unknown as Host).__composer.set({ width: next }), 760)
    await show(STATES.find(state => state.name.startsWith("10"))!)
    const events = () => page.evaluate(() => ({ ...(window as unknown as Host).__events }))
    const before = await events()
    await page.getByTestId("voice-live-stop").click()
    assert.deepEqual(await events(), { ...before, voiceStops: before.voiceStops! + 1 }, `${theme}: voice mode's Stop stops voice mode only`)
    // COR-STOP5: Stop answers its first press, no pause after it appears.
    await page.getByTestId("playlist-composer-stop").click()
    assert.deepEqual(await events(), { ...before, voiceStops: before.voiceStops! + 1, runStops: before.runStops! + 1 }, `${theme}: the run's Stop stops the run only`)
    // The microphone, while voice mode runs, turns listening off and on; it does not end voice mode.
    await page.getByTestId("composer-voice-record").click()
    assert.deepEqual(await events(), { ...before, voiceStops: before.voiceStops! + 1, runStops: before.runStops! + 1, pauses: before.pauses! + 1 })
    // The round button starts voice mode.
    await show(STATES[0]!)
    await page.getByTestId("composer-voice-mode-start").click()
    assert.equal((await events()).voiceStarts, before.voiceStarts! + 1, `${theme}: the round button starts voice mode`)
    // Typing during voice mode: the capsule's X stops voice and keeps the text; its Send sends the text.
    await show(STATES.find(state => state.name.startsWith("12"))!)
    const typed = await events()
    await page.getByTestId("voice-live-stop-voice").click()
    assert.equal((await events()).voiceStops, typed.voiceStops! + 1)
    assert.equal(await page.locator("#codevalanche-agent-composer textarea").inputValue(), "and put the link in the chat", "stopping voice keeps the text")
    await page.locator("[data-testid='voice-live-control'] button[type='submit']").click()
    assert.equal((await events()).submits, typed.submits! + 1, `${theme}: the capsule's Send sends the typed text`)
    await page.close()
  }
})


test("Send keeps its hit target when a run finishes, and one button stands at the end while a run goes", async t => {
  const {page,errors}=await mountMotionRegression(t,{entry:ENTRY,stubsBySpec:{"lucide-react":CODEVALANCHE_ICON_STUB},stubsByModule:STUBS},{viewport:{width:1000,height:1100}})
  const set=async(value:Record<string,unknown>)=>{await page.evaluate(value=>(window as any).__composer.set(value),value);await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))))}
  const box=async(selector:string)=>page.locator(selector).boundingBox()
  const send="[data-testid=codevalanche-composer-send-slot] button[type=submit]",stop="[data-testid=playlist-composer-stop]"
  const drift:unknown[]=[],misses:unknown[]=[]
  for(const direction of ['ltr','rtl'])for(const dark of [false,true])for(const width of [360,760])for(const value of ['Keep this draft','One draft that wraps naturally. '.repeat(12)]){
    await page.evaluate(({direction,dark})=>{document.documentElement.dir=direction;document.documentElement.classList.toggle('dark',dark)},{direction,dark})
    await set({width,value,running:true,submitting:false,recovery:false})
    const before=await box(send);assert.ok(before)
    const textarea=page.locator('#codevalanche-agent-composer textarea')
    await textarea.focus();await textarea.evaluate((el:HTMLTextAreaElement)=>el.setSelectionRange(2,6))
    const count=await page.evaluate(()=>(window as any).__events.submits)
    await set({running:false})
    const after=await box(send);assert.ok(after)
    if(Math.abs(before.x-after.x)>1||Math.abs(before.y-after.y)>1)drift.push({direction,dark,width,valueLength:value.length,before,after})
    assert.equal(await textarea.inputValue(),value)
    assert.deepEqual(await textarea.evaluate((el:HTMLTextAreaElement)=>[el.selectionStart,el.selectionEnd,document.activeElement===el]),[2,6,true])
    await page.mouse.click(before.x+before.width/2,before.y+before.height/2)
    const actual=await page.evaluate(()=>(window as any).__events.submits)
    if(actual!==count+1)misses.push({direction,dark,width,valueLength:value.length,before,after,count,actual})
    assert.equal(await page.locator(stop).count(),0,'completion removes the Stop action')
  }
  assert.deepEqual(drift,[],"finishing a run must preserve Send's actual pointer target")
  assert.deepEqual(misses,[],"clicking Send's original center sends exactly once")
  await set({width:390,value:'Held pointer draft',running:true})
  const held=await box(send);assert.ok(held)
  const pointerBefore=await page.evaluate(()=>(window as any).__events)
  await page.mouse.move(held.x+held.width/2,held.y+held.height/2);await page.mouse.down()
  await set({running:false});await page.mouse.up()
  const pointerAfter=await page.evaluate(()=>(window as any).__events)
  assert.equal(pointerAfter.runStops,pointerBefore.runStops,'a pointer held over Send never becomes Stop')
  assert.ok(pointerAfter.submits>=pointerBefore.submits&&pointerAfter.submits<=pointerBefore.submits+1,'completion cannot duplicate a held-pointer send')
  assert.equal(await page.locator('#codevalanche-agent-composer textarea').inputValue(),'Held pointer draft')
  // Maintainer, 13 Nov 2026: Stop alone takes the end place. Maintainer, 14 Nov 2026: one
  // button, like Claude -- once typing brings Send, Send takes the end ALONE (no
  // Stop; Escape still stops). The loop above leaves the page right-to-left, so
  // "end" follows the page direction.
  const slotSelector="[data-testid=codevalanche-composer-send-slot]"
  const rtl=await page.evaluate(()=>document.documentElement.dir==='rtl')
  type Box={x:number,width:number}
  const end=(b:Box)=>rtl?b.x:b.x+b.width
  await set({width:390,value:'',running:true})
  const emptyStop=await box(stop);assert.ok(emptyStop)
  const emptySlot=await box(slotSelector);assert.ok(emptySlot)
  assert.ok(Math.abs(end(emptyStop)-end(emptySlot))<=1,'Stop alone stands at the end of the line')
  await set({value:'Now typing'})
  assert.equal(await page.locator(stop).count(),0,'no Stop button while there is something to send')
  const typedSend=await box(send);assert.ok(typedSend)
  const typedSlot=await box(slotSelector);assert.ok(typedSlot)
  assert.ok(Math.abs(end(typedSend)-end(typedSlot))<=1,'Send takes the end place once typing starts')
  await set({value:''})
  assert.equal(await page.locator(send).count(),0,'emptied again: Stop is back, alone')
  assert.ok(await box(stop))
  await set({value:'Now typing'})
  const before=await page.evaluate(()=>(window as any).__events.runStops)
  await set({recovery:true})
  assert.equal(await page.locator(send).count(),0,'recovery presents only its existing Stop')
  // COR-STOP5: Stop has just appeared and answers its first press, no pause.
  await page.locator(stop).click()
  assert.equal(await page.evaluate(()=>(window as any).__events.runStops),before+1)
  await set({recovery:false,submitting:true})
  assert.equal(await page.locator(send).count(),0)
  assert.equal(await page.locator('[aria-busy=true]').count(),1)
  assert.deepEqual(errors,[])
})

// Maintainer, 13 Nov 2026: the hands-free voice conversation lives only in a project's Coordinator and in plain chats.
// A task (worker) agent panel keeps dictation only: no round voice start, so its send slot holds just Send/Stop.
const COORDINATOR_CONTEXT_STUB = `const React=require('react');exports.CodevalancheStudioCoordinatorContext=React.createContext(null);
  exports.useCodevalancheStudioCoordinator=()=>window.__coordinator??null;exports.useCodevalancheStudioCoordinatorModelPicker=()=>undefined;`
for (const panel of ["task", "task window", "coordinator", "plain chat"] as const) {
  test(`voice conversation in a ${panel} composer: ${panel.startsWith("task") ? "dictation only" : "offered"}`, async t => {
    const worker = panel === "task" || panel === "task window"
    const coordinator = panel === "plain chat" || panel === "task window" ? null : { workspaceId: "workspace", workspaceName: "Fixture", conversationId: panel === "coordinator" ? "conversation" : "coordinator-chat",
      summary: null, overview: { tasks: [], threads: [] }, discovery: null, modelPickerRequest: null }
    const { page, errors } = await mountMotionRegression(t, { entry: `window.__coordinator=${JSON.stringify(coordinator)};` + ENTRY, stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB },
      stubsByModule: { ...STUBS, "app/studio/_components/codevalancheStudioCoordinatorContext": COORDINATOR_CONTEXT_STUB,
        ...(panel === "task window" ? { "app/studio/_components/CodevalancheStudioAgentWindowCoordinator":
          'exports.useCodevalancheStudioAgentWindowCoordinator=()=>({workspaceId:"workspace",conversationId:"coordinator-chat",overview:{tasks:[{conversationId:"conversation"}]}})' } : {}) } },
      { origin: "https://codevalanche-voice-states.test", viewport: { width: 820, height: 420 } } as never)
    await page.waitForSelector("[data-testid='composer-voice-record']")
    await page.evaluate(surface => { (window as any).__voiceSurface = surface; (window as any).__composer.repaint() }, { active: false, starting: false, phase: "idle", level: 0, blocked: null, refusal: null, speechFailed: false, speechAvailability: { kind: "available" } })
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    assert.equal(await page.getByTestId("composer-voice-record").count(), 1, "the dictation microphone is always there")
    assert.equal(await page.getByTestId("composer-voice-mode-start").count(), worker ? 0 : 1)
    const start = page.getByTestId("composer-voice-mode-start")
    const stopRun = page.getByTestId("playlist-composer-stop")
    const events = () => page.evaluate(() => ({ ...(window as any).__events }))
    await page.evaluate(() => (window as any).__composer.set({ running: true, width: 390 }))
    await stopRun.waitFor()
    assert.equal(await start.count(), panel === "coordinator" ? 1 : 0, "only the project coordinator can start Voice during work")
    if (panel === "coordinator") {
      const voice = await start.boundingBox(), run = await stopRun.boundingBox()
      assert.ok(voice && run && (voice.x + voice.width <= run.x || run.x + run.width <= voice.x))
      const before = await events()
      await start.press("Enter")
      assert.deepEqual(await events(), { ...before, voiceStarts: before.voiceStarts + 1 })
      await page.evaluate(() => {
        Object.assign((window as any).__voiceSurface, { active: true, phase: "listening" })
        ;(window as any).__composer.repaint()
      })
      await page.getByTestId("voice-live-stop").click()
      assert.deepEqual(await events(), { ...before, voiceStarts: before.voiceStarts + 1, voiceStops: before.voiceStops + 1 })
      await page.evaluate(() => (window as any).__composer.set({ value: "ciornă păstrată" }))
      await page.getByTestId("voice-live-stop-voice").click()
      assert.equal(await page.locator("#codevalanche-agent-composer textarea").inputValue(), "ciornă păstrată")
      assert.equal((await events()).runStops, before.runStops)
      await stopRun.click()
      assert.equal((await events()).runStops, before.runStops + 1)
      assert.equal((await events()).voiceStops, before.voiceStops + 2)
      await page.evaluate(() => {
        Object.assign((window as any).__voiceSurface, { active: false, phase: "idle" })
        ;(window as any).__composer.repaint()
      })
      assert.equal(await start.count(), 1, "an existing draft keeps Voice beside Send")
      const send = page.locator("[data-testid=codevalanche-composer-send-slot] button[type=submit]")
      assert.equal(await send.count(), 1)
      for (const value of ["ciornă păstrată", ""]) {
        await page.evaluate(value => (window as any).__composer.set({ value, withFile: true }), value)
        assert.equal(await start.count(), 1)
        if (value) assert.equal(await send.count(), 1)
        const held = await events()
        await start.click()
        await page.evaluate(() => {
          Object.assign((window as any).__voiceSurface, { active: true, phase: "listening" })
          ;(window as any).__composer.repaint()
        })
        await page.getByTestId("voice-live-stop-voice").click()
        assert.deepEqual(await events(), { ...held, voiceStarts: held.voiceStarts + 1, voiceStops: held.voiceStops + 1 },
          "a parked draft neither holds the microphone nor submits anything")
        assert.equal(await page.locator("#codevalanche-agent-composer textarea").inputValue(), value)
        await page.evaluate(() => {
          Object.assign((window as any).__voiceSurface, { active: false, phase: "idle" })
          ;(window as any).__composer.repaint()
        })
      }
      await page.evaluate(() => {
        ;(window as any).__coordinator.workspaceId = "other"
        ;(window as any).__composer.set({ value: "", withFile: false })
      })
      assert.equal(await start.count(), 0, "a conversation id from a different workspace cannot opt in")
    }
    if (worker) {
      // Nothing reserves the slot: Stop alone stands at its end while a run goes.
      await page.evaluate(() => (window as any).__composer.set({ running: true }))
      const stop = await page.locator("[data-testid=playlist-composer-stop]").boundingBox(), slot = await page.locator("[data-testid=codevalanche-composer-send-slot]").boundingBox()
      assert.ok(stop && slot && Math.abs(stop.x + stop.width - (slot.x + slot.width)) <= 1)
      assert.equal(await page.getByText(/hands-free/i).count(), 0, "no hands-free entry anywhere")
    }
    assert.deepEqual(errors, [])
  })
}

test("voice 07 and 16 show the full microphone failure and preparing hint at 390 and 760 px", async t => {
  const shots = shotsFolder
  if (shots) await fs.mkdir(shots, { recursive: true })
  const problems: string[] = []
  for (const theme of ["dark", "light"] as const) {
    const { page, errors } = await mountMotionRegression(t, {
      entry: ENTRY, stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB }, stubsByModule: STUBS,
    }, { origin: "https://codevalanche-voice-states.test", viewport: { width: 820, height: 420 }, theme })
    try {
      await page.getByTestId("composer-voice-record").waitFor()
      for (const width of [390, 760]) {
        // Enter 16 from Listening with an unchanged empty draft, width and Stop face.
        // A resize or a typed character here could hide the missing placeholder reflow.
        for (const id of ["07", "09", "16"] as const) {
          const state = STATES.find(row => row.name.startsWith(id + " "))!
          await page.evaluate(({ width, voice }) => {
            const host = window as unknown as {
              __voiceSurface: unknown
              __composer: { set(patch: unknown): void; repaint(): void }
            }
            host.__voiceSurface = { active: false, starting: false, phase: "idle", level: 0,
              blocked: null, refusal: null, speechFailed: false, speechAvailability: { kind: "available" }, ...voice }
            host.__composer.set({ width, value: "", running: false, readOnly: null })
            host.__composer.repaint()
          }, { width, voice: state.voice })
          if (id === "07") await page.getByTestId("composer-voice-mode-notice").waitFor()
          else await page.waitForFunction(text =>
            document.querySelector<HTMLTextAreaElement>("#codevalanche-agent-composer textarea")?.placeholder === text,
          state.expect.placeholder!)
          await page.evaluate(async () => {
            const frame = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
            await document.fonts.ready
            await frame()
            await frame()
            await Promise.all([...document.querySelectorAll(".cv-voice-live-face")]
              .flatMap(el => el.getAnimations()).map(animation => animation.finished.catch(() => null)))
            await frame()
          })
          if (id === "09") continue
          const label = `voice-${id}-${theme}-${width}`
          const shown = await read(page)
          assert.equal(shown.slot, state.expect.slot, label)
          assert.equal(shown.notice, state.expect.notice, label)
          assert.deepEqual(shown.problems, [], label)
          if (shots) await page.screenshot({ path: path.join(shots, label + ".png"), clip: { x: 0, y: 0, width, height: 420 } })

          if (id === "07") {
            // A title/accessible description alone cannot make ellipsized text visible.
            const box = await page.getByTestId("composer-voice-mode-notice").evaluate(el => {
              const bounds = el.getBoundingClientRect()
              const text = document.createRange()
              text.selectNodeContents(el)
              const ink = text.getBoundingClientRect()
              return { left: bounds.left, right: bounds.right, top: bounds.top, bottom: bounds.bottom,
                inkLeft: ink.left, inkRight: ink.right, inkTop: ink.top, inkBottom: ink.bottom,
                horizontalOverflow: el.scrollWidth - el.clientWidth, verticalOverflow: el.scrollHeight - el.clientHeight }
            })
            if (box.horizontalOverflow > 1 || box.verticalOverflow > 1 || box.inkLeft < box.left - 1 ||
                box.inkRight > box.right + 1 || box.inkTop < box.top - 1 || box.inkBottom > box.bottom + 1 ||
                box.left < -1 || box.right > width + 1) problems.push(label + " clipped refusal " + JSON.stringify(box))
          } else {
            // The textarea can report a single line even when its native placeholder wraps.
            // Measure the exact text at the same width in a hidden copy, never editing the real draft.
            const field = page.locator("#codevalanche-agent-composer textarea")
            assert.equal(await field.inputValue(), "", label)
            assert.equal(shown.placeholder, state.expect.placeholder, label)
            const box = await field.evaluate(node => {
              const el = node as HTMLTextAreaElement
              const bounds = el.getBoundingClientRect()
              const stop = document.querySelector('[data-testid="voice-live-stop"]')!.getBoundingClientRect()
              const mirror = el.cloneNode(false) as HTMLTextAreaElement
              mirror.removeAttribute("id")
              mirror.removeAttribute("data-testid")
              mirror.setAttribute("aria-hidden", "true")
              const hint = getComputedStyle(el, "::placeholder")
              Object.assign(mirror.style, { position: "fixed", visibility: "hidden", pointerEvents: "none",
                boxSizing: "border-box", width: bounds.width + "px", minHeight: "0", height: "0", maxHeight: "none",
                overflow: "hidden", fontFamily: hint.fontFamily, fontSize: hint.fontSize, fontStyle: hint.fontStyle,
                fontWeight: hint.fontWeight, lineHeight: hint.lineHeight, letterSpacing: hint.letterSpacing })
              mirror.value = el.placeholder
              el.after(mirror)
              try {
                return { needed: mirror.scrollHeight, available: el.clientHeight, excessWidth: mirror.scrollWidth - mirror.clientWidth,
                  left: bounds.left, right: bounds.right, stopLeft: stop.left, stopRight: stop.right }
              } finally { mirror.remove() }
            })
            if (box.needed <= 0 || box.needed > box.available + 1 || box.excessWidth > 1 || box.left < -1 ||
                box.right > box.stopLeft + 1 || box.stopRight > width + 1) problems.push(label + " clipped preparing hint " + JSON.stringify(box))
          }
        }
      }
      assert.deepEqual(errors, [])
    } finally { await page.close() }
  }
  assert.deepEqual(problems, [], "Both voice messages must be readable without hovering, typing or resizing")
})
