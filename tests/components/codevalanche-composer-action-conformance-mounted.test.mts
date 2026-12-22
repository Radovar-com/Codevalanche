import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import path from "node:path"
import test, { type TestContext } from "node:test"
import postcss from "postcss"
import tailwind from "@tailwindcss/postcss"
import ts from "typescript"
import { CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_TEST_REPO_ROOT } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { mountMotionRegression } from "../_helpers/codevalancheMotionRegression.mts"
import { CODEVALANCHE_STUDIO_MESSAGES_RO } from "../../lib/localization/bundles/roStudio.ts"

const baselineSha = "c03ff672cef1fdad600adafcfa5668cbbc6b0695"
const providerIconFile = "app/studio/_components/ProviderIcon.tsx"
const chosenAccountAlias = "Fixture work account with preserved source metrics"
const consumers = {
  mode: "app/studio/_components/CodevalancheComposerVoiceMode.tsx",
  recorder: "app/studio/_components/CodevalancheComposerVoiceRecorder.tsx",
  queue: "app/studio/_components/CodevalancheStudioChatCoordinationPanels.tsx",
  project: "app/studio/_components/CodevalancheStudioChatProjectContextPicker.tsx",
  effort: "app/studio/_components/CodevalancheStudioEffortPicker.tsx",
  model: "app/studio/_components/CodevalancheStudioModelPicker.tsx",
  usage: "app/studio/_components/CodevalancheStudioUsageLimitBanner.tsx",
  context: "app/studio/_components/ContextWindowMeter.tsx",
}
// `git show <commit>:<file>` is content-addressed: the same commit and path always
// yield the same bytes, so each baseline file is read (and transpiled) once per process
// instead of once per mounted case.
const historicalSources = new Map<string, string>()
function historicalSource(file: string) {
  let source = historicalSources.get(file)
  if (source === undefined) {
    source = execFileSync("git", ["show", `${baselineSha}:${file}`], { cwd: CODEVALANCHE_TEST_REPO_ROOT, encoding: "utf8" })
    historicalSources.set(file, source)
  }
  return source
}
const historicalConsumers = new Map<string, string>()
function historicalConsumer(file: string) {
  let code = historicalConsumers.get(file)
  if (code === undefined) {
    code = ts.transpileModule(historicalSource(file), {
      fileName: file, compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS, esModuleInterop: true },
    }).outputText.replace(/require\((['"])(\.[^'"]+)\1\)/gu, (_match, quote, relative) =>
      `require(${quote}@/${path.posix.normalize(path.posix.join(path.posix.dirname(file), relative))}${quote})`)
    // The historical picker must use the historical 14 px provider glyph.
    // Today's glyph references a size token absent from c03's stylesheet.
    if (file === consumers.model) code = code.replaceAll(`@/${providerIconFile}`, "composer-baseline-provider-icon")
    historicalConsumers.set(file, code)
  }
  return code
}
let baselineCssPromise: Promise<string> | undefined
function baselineCss() {
  return baselineCssPromise ??= (async () => {
    const source = historicalSource("app/globals.css").replace('@import "./motion.css";', historicalSource("app/motion.css"))
    return (await postcss([tailwind({ optimize: false })]).process(source, { from: path.join(CODEVALANCHE_TEST_REPO_ROOT, "app/globals.css") })).css
  })()
}

async function mountComposerActions(t: TestContext) {
  return mountMotionRegression(t, {
    stubsBySpec: {
      ...Object.fromEntries(Object.entries(consumers).map(([name, file]) => [`composer-baseline-${name}`, historicalConsumer(file)])),
      "composer-baseline-provider-icon": historicalConsumer(providerIconFile),
      // c03's recorder drew a waveform; the module left with the recording
      // strip (owner, 12 Oct 2026), so c03's recorder reads c03's copy.
      "@/lib/codevalanche/voice/codevalancheVoiceWaveform.ts": historicalConsumer("lib/codevalanche/voice/codevalancheVoiceWaveform.ts"),
      // Same for the recording state machine: nothing in the product imported it
      // any more (R3 dead-code lot, 13 Oct 2026), so c03's recorder reads c03's copy.
      "@/lib/codevalanche/voice/codevalancheVoiceRecording.ts": historicalConsumer("lib/codevalanche/voice/codevalancheVoiceRecording.ts"),
      // And the changed-hunks preview the c03 queue panel renders: the product's
      // panels that used it were removed, so c03's queue panel reads c03's copy.
      "@/app/studio/_components/CodevalancheStudioCoordinationDiffPreview": historicalConsumer("app/studio/_components/CodevalancheStudioCoordinationDiffPreview.tsx"),
      // And the separate Claude voice dialogue c03's voice button mounted: it
      // was removed with the conversationMode setting (hands-free stage 2,
      // 22 Oct 2026). c03's button is mounted without a dialogue binding, so
      // its hook only ever answered with no session; that answer stands in.
      "@/app/studio/_components/useCodevalancheVoiceDialogue.ts": `const idle = Object.freeze({ reply: null, error: null, running: false, hasSession: false,
        send: () => "refused", stop() {}, interrupt() {}, onPlaybackProgress() {}, observeWorker() {} });
        exports.useCodevalancheVoiceDialogue = () => idle;`,
    },
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB + `
        // The context popover is also rendered once in Romanian, from the
        // shipped bundle; every other surface here stays English.
        const englishStudioT = exports.translateCodevalancheStudio;
        const ROMANIAN = ${JSON.stringify(CODEVALANCHE_STUDIO_MESSAGES_RO)};
        exports.translateCodevalancheStudio = (key, values) => {
          if (window.__composerActions?.locale !== "ro") return englishStudioT(key, values);
          let text = ROMANIAN[key];
          if (text && typeof text === "object") text = text[new Intl.PluralRules("ro").select(Number(values && values.count))] ?? text.other;
          if (typeof text !== "string") return key;
          for (const [name, value] of Object.entries(values || {})) text = text.split("{" + name + "}").join(String(value));
          return text;
        };
        exports.useCodevalancheStudioLocalization = () => ({ t: exports.translateCodevalancheStudio, translator: { locale: "en", pseudo: false, t: exports.translateCodevalancheStudio } });
        exports.createCodevalancheStudioMessage = (key, values) => ({ key, values });
        exports.translateCodevalancheStudioDisplayMessage = message => typeof message === "string" ? message : exports.translateCodevalancheStudio(message.key, message.values);
      `,
      // Date/time are only reached by Settings' own reset phrase (the pre-9-Oct
      // popover used it); the redesigned popover formats through Studio.
      "lib/localization/codevalancheSettingsLocalization": 'exports.translateCodevalancheSettings = key => key; exports.readCodevalancheSettingsFormattingLocale = () => "en"; exports.formatCodevalancheSettingsDate = value => new Date(value).toISOString().slice(0, 10); exports.formatCodevalancheSettingsTime = value => new Date(value).toISOString().slice(11, 16);',
      // Controllers are captured here; renderer, Button, Switch, Radix, icons,
      // voice affordance policy, WAV encoding and model binding policy are real.
      "app/studio/_components/useCodevalancheVoiceMode": 'exports.useCodevalancheVoiceMode = () => window.__composerActions.surface;',
      "lib/ui/codevalancheKeymapRuntime": 'exports.useCodevalancheKeymap = () => [];',
      "app/studio/_components/codevalancheVoiceModeShortcut": 'exports.formatCodevalancheVoiceModeShortcut = () => null; exports.resolveCodevalancheVoiceModeShortcut = () => false;',
      "app/studio/_components/CodevalancheStudioCoordinationDiffPreview": 'exports.CoordinationDiffPreview = () => { throw new Error("Unexpected diff controller mount"); };',
      "app/studio/_components/CodevalancheComposerVoiceInstallDialog": 'exports.CodevalancheComposerVoiceInstallDialog = props => { if (props.open) throw new Error("Unexpected native install controller mount"); return null; };',
      "app/studio/_components/containers/codevalancheStudioUiStateOverride": 'exports.useCodevalancheStudioUiStateOverride = () => window.__composerActions.patch.recorderPhase ? { voiceDictation: { phase: window.__composerActions.patch.recorderPhase } } : null;',
      "app/studio/_components/codevalancheComposerVoiceCapture": `
        const {translateCodevalancheStudio: studioT} = require("@/lib/localization/codevalancheStudioLocalization");
        class Failure extends Error { constructor(reason, message) { super(message); this.reason = reason; } }
        exports.CodevalancheVoiceCaptureFailure = Failure;
        exports.startCodevalancheVoiceCapture = async handlers => {
          const state = window.__composerActions; state.captureCalls.push(handlers);
          if (state.captureMode === "permission") throw new Failure("permission-denied", studioT("studio.voice.capture.blocked"));
          if (state.captureMode === "device") throw new Failure("no-input-device", studioT("studio.voice.capture.noDevice"));
          if (state.captureMode === "pending") await new Promise(resolve => state.captureResolvers.push(resolve));
          return { sampleRate: 16000, cancel: () => state.calls.push(["capture-cancel"]), stop: async () => {
            state.calls.push(["capture-stop"]);
            return Array.from({ length: 40 }, (_, index) => ({ samples: new Int16Array(320).fill(index < 10 ? 0 : 8000), rms: index < 10 ? 0.001 : 0.3, peak: index < 10 ? 0.001 : 0.3 }));
          } };
        };
      `,
    },
    entry: `
      import React from "react";
      import { createRoot } from "react-dom/client";
      import { flushSync } from "react-dom";
      import { Button } from "@/components/ui/button";
      import { TooltipProvider } from "@/components/ui/tooltip";
      import { resolveCodevalancheComposerFastModeAvailability } from "@/lib/ai/codevalancheComposerFastModeCapability";
      import { publishCodevalancheTimePresentation } from "@/lib/localization/codevalancheLocalePresentationRef";
      ${Object.entries(consumers).map(([name, file]) => `import * as current_${name} from "@/${file.replace(/\.tsx$/u, "")}"; import * as baseline_${name} from "composer-baseline-${name}";`).join("\n")}
      const current = { ${Object.keys(consumers).map(name => `${name}: current_${name}`).join(",")} };
      const baseline = { ${Object.keys(consumers).map(name => `${name}: baseline_${name}`).join(",")} };
      const state = window.__composerActions = { owner: "current", patch: {}, calls: [], events: [], captureCalls: [], captureResolvers: [], captureMode: "ready", transcriptions: [], transcriptResolvers: [], folders: [], surface: {}, publishTimePresentation: publishCodevalancheTimePresentation };
      window.fetch = async (url, options) => {
        if (String(url).startsWith("/api/codevalanche-desktop/folders")) {
          state.folders.push([url, options.cache]);
          return { ok: true, json: async () => ({ ok: true, path: "C:/fixture/projects", parentPath: "C:/fixture", groupLabel: "Folders in fixture", entries: [{ name: "Nested fixture", path: "C:/fixture/projects/nested", isGitRepository: true }] }) };
        }
        if (url === "/api/codevalanche-desktop/usage") return { ok: true, json: async () => state.usage ?? { providers: {} } };
        throw new Error("Unexpected transport: " + url);
      };
      window.open = () => { throw new Error("Unexpected external operation"); };
      Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { getUserMedia: () => { throw new Error("Unexpected device access"); } } });
      window.codevalancheDesktop = new Proxy({}, { get: () => { throw new Error("Unexpected desktop operation"); } });
      const call = name => (...args) => {
        if (typeof args[0]?.preventDefault === "function") {
          const event = args[0]; state.events.push({ target: event.target.tagName, currentTarget: event.currentTarget.tagName, type: event.currentTarget.type }); args = [];
        }
        state.calls.push([name, ...args]);
      };
      const verified = { providerId: "codex", accountRef: "fixture-account", modelId: "fixture-model", harnessId: "codex", nativeFastMode: { parameterName: "service_tier", parameterValue: "priority" }, nativeParameterWriter: true, harnessVerified: true };
      const capability = { hasGetUserMedia: true, hasAudioContext: true, hasAudioWorklet: true, isSecureContext: true };
      const root = createRoot(document.getElementById("root"));
      function Suite() {
        const [patch, setPatch] = React.useState(state.patch);
        const api = state.owner === "baseline" ? baseline : current;
        const modelRef = React.useRef(null);
        const [modelOpen, setModelOpen] = React.useState(false);
        React.useLayoutEffect(() => { state.update = next => flushSync(() => setPatch(previous => state.patch = { ...previous, ...next })); state.modelRef = modelRef; });
        const voice = state.surface = { active: true, starting: false, phase: "listening", level: 0.05, blocked: null, refusal: null, speechFailed: false, speechAvailability: { kind: "available" }, pendingUtterances: ["Retain this speech"], deliveryFailed: true, stop: call("voice-stop"), retryPending: call("voice-retry"), toggle: call("voice-toggle"), togglePause: call("voice-pause"), ...patch.surface };
        const chosenAccount = { connectionId: "fixture-account", profileId: "fixture-work", alias: ${JSON.stringify(chosenAccountAlias)}, isActive: true };
        const model = patch.modelSelected ? {
          id: "codex:fixture-model", label: "Fixture model", provider: "codex",
          modelChoice: { driverId: "codex", modelId: "fixture-model", harnessId: "codex", connectionId: "fixture-account" },
          harnessAvailability: [{ harnessId: "codex", executable: true, reason: null }],
          connections: patch.singleModelAccount ? [chosenAccount] : [chosenAccount, { connectionId: "fixture-personal", profileId: "fixture-personal", alias: "Personal fixture", isActive: false }],
        } : null;
        // The app's GlobalProviders hold one TooltipProvider over the studio.
        return <TooltipProvider><main data-studio-viewport style={{ display: "grid", rowGap: 24, gridTemplateColumns: "minmax(0, 1fr)", width: "min(680px, calc(100vw - 32px))", margin: "24px 16px", paddingTop: 260 }} onClick={event => state.events.push({ target: event.target.tagName, currentTarget: event.currentTarget.tagName, type: event.target.closest("button")?.type })}>
          <Button variant="native" size="unstyled" data-testid="shared-probe">Primitive probe</Button>
          <Button variant="destructive" data-testid="semantic-probe">Semantic probe</Button>
          <section data-region="mode"><api.mode.CodevalancheComposerVoiceMode hasSelectedWorkspace engine={{ kind: "local" }} isRunningAgent={false} newestReply={null} transcribe={() => { throw new Error("Unexpected voice-mode transport"); }} onSend={call("voice-send")} surface={voice} onOpenVoiceSettings={call("voice-settings")} destinationLabel="Local fixture"/></section>
          <section data-region="recorder"><api.recorder.CodevalancheComposerVoiceRecorder key={patch.recorderKey || 0} hasSelectedWorkspace={patch.workspace !== false} draft={patch.draft ?? "  Raw typed draft\\n"} onDraftChange={call("draft")} engine={patch.engine ?? { kind: "local" }} capability={patch.capability === undefined ? capability : patch.capability} handsFreeNoticeId="voice-notice-fixture" onOpenVoiceSettings={call("recorder-settings")} onInstallEngine={call("install")} onRegisterFinish={finish => state.finisher = finish} transcribe={clip => { state.transcriptions.push({ durationMs: clip.durationMs, sampleRate: clip.sampleRate, bytes: clip.wav.length }); return new Promise((resolve, reject) => state.transcriptResolvers.push({ resolve, reject })); }}/></section>
          <p id="voice-notice-fixture">Fixture notice</p>
          <api.queue.QueuedFollowUpPanel queuedPrompts={[]} connectedAbove={false} queueMigrationConflict={patch.conflict !== false} onResolveQueueMigrationConflict={call("conflict")} onRemoveQueuedPrompt={call("remove")} onMoveQueuedPrompt={call("move")} onMakeQueuedPromptNext={call("next")} onEditQueuedPrompt={call("edit")} onClearQueuedPrompts={call("clear")}/>
          <section data-region="effort"><api.effort.CodevalancheStudioEffortPicker levels={patch.levels ?? ["low", "medium"]} selected="medium" model={null} disabled={patch.disabled === true} side="top" onSelect={call("effort")} fastMode={resolveCodevalancheComposerFastModeAvailability({ ...verified, ...patch.binding })} fastModeEnabled={patch.fast === true} onFastModeChange={value => { state.calls.push(["fast", value, typeof value]); state.update({ fast: value }); }}/></section>
          <section data-region="model" className="flex min-w-0 items-center justify-end gap-2"><api.model.CodevalancheStudioModelPicker containerRef={modelRef} anchor={{ rootLeft: 40, top: 210, maxHeight: 260, placement: "bottom", direction: "ltr" }} availableIntelligenceSet={new Set()} disabled={patch.disabled === true} fallbackNote="" loadFailed onRetryLoad={call("model-retry")} onOpenChange={next => { state.calls.push(["model-open", typeof next]); setModelOpen(next); }} onSelectIntelligence={call("model-effort")} onSelectModelIntelligence={call("model-choice-effort")} onSelectModelId={call("model-choice")} onViewChange={call("view")} open={modelOpen} orderedModelOptions={model ? [model] : []} selectedIntelligence={null} selectedIntelligenceLabel="" selectedModel={model} selectedModelId={model?.id ?? "auto"} selectedModelShortLabel="Fixture model" selectedModelTriggerShortLabel="Fixture model long label" status="live" triggerLabel="Choose a model" triggerTitle="Model fixture" view="root"/></section>
          <api.project.CodevalancheStudioChatProjectContextPicker open={patch.projectOpen === true} onOpenChange={open => state.update({ projectOpen: open })} query="" workspaces={[]} filteredWorkspaces={[]} selectedWorkspaceId={null} selectedProjectLabel="Project fixture" individualTaskSelected={false} tasksHomeWorkspaceId={null} isRunningAgent={false} isCreatingContextWorkspace={false} contextWorkspaceError={null} onQueryChange={call("query")} onSelectWorkspace={call("project")} onSelectIndividualTask={call("individual")} onCreateContextWorkspace={call("create")} onAdoptFolder={call("adopt")}/>
          <api.usage.CodevalancheStudioUsageLimitBanner view={{ severity: "reached", title: "Usage limit reached on a fixture account whose name wraps at narrow widths", resetText: "Resets 14:00", detail: "Fixture details", usagePageUrl: null }} onDismiss={call("usage-dismiss")}/>
          <api.context.ContextWindowMeter selectedModelId={patch.contextOccupancy?.selectedModelId ?? "fixture"} className="fixture-context-class"
            selectedModelChoice={patch.contextOccupancy ? { connectionId: patch.contextOccupancy.connectionId } : undefined}
            contextOccupancy={patch.contextOccupancy && patch.compactThreshold ? { ...patch.contextOccupancy, autoCompactThresholdTokens: patch.compactThreshold } : patch.contextOccupancy}
            compaction={patch.compaction ? {
            available: patch.compactAvailable !== false, automatic: patch.compactAutomatic ?? "supported",
            onOpen: call("compact-open"), onCompact: call("compact-session"),
          } : undefined}/>
        </main></TooltipProvider>;
      }
      state.paint = (owner, patch = {}) => { state.owner = owner; state.patch = patch; flushSync(() => root.render(<Suite key={owner + JSON.stringify(patch)}/>)); };
      state.paint("current"); window.__ready = true;
    `,
  }, { viewport: { width: 900, height: 900 }, baselineFiles: Object.values(consumers), baselineSha })
}

type Fixture = Awaited<ReturnType<typeof mountComposerActions>>
async function patch(page: Fixture["page"], next: Record<string, unknown>) {
  await page.evaluate(next => (window as any).__composerActions.update(next), next)
}
/** Flush stylesheet/media changes at a browser frame, then await finite motion.
 * CSS swaps, flushSync and emulateMedia each finish before the browser's next
 * layout/paint boundary. A geometry comparison must observe the same phase.
 */
async function settleComposerGeometry(page: Fixture["page"]) {
  await page.evaluate(async () => {
    await document.fonts.ready
    await new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
    document.documentElement.getBoundingClientRect()
    const finite = document.getAnimations().filter(animation => animation.playState === "running"
      && Number.isFinite(animation.effect?.getComputedTiming().endTime))
    await Promise.allSettled(finite.map(animation => animation.finished))
    await new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
  })
}
async function actionGeometry(page: Fixture["page"]) {
  return page.locator("button").evaluateAll(elements => elements.map(element => {
    const style = getComputedStyle(element), rect = element.getBoundingClientRect()
    const fields = ["display", "flexShrink", "alignItems", "justifyContent", "columnGap", "rowGap", "whiteSpace", "borderRadius", "fontSize", "lineHeight", "fontWeight", "paddingTop", "paddingRight", "paddingBottom", "paddingLeft", "pointerEvents"] as const
    const properties = Object.fromEntries(fields.map(field => [field, style[field]])) as Record<typeof fields[number], string>
    return {
      name: element.getAttribute("data-testid") || element.getAttribute("aria-label") || element.textContent,
      width: rect.width, height: rect.height, ...properties,
      svg: [...element.querySelectorAll("svg")].map(svg => { const rect = svg.getBoundingClientRect(); return { width: rect.width, height: rect.height, pointerEvents: getComputedStyle(svg).pointerEvents } }),
    }
  }))
}

test("composer ordinary actions and the bolt adopt the real shared primitives across all owned branches", async t => {
  const { page, errors } = await mountComposerActions(t)
  const adopted = async (selector: string) => assert.equal(await page.locator(selector).evaluate(e => e.classList.contains("cv-control") && ["button", "dropdown-menu-trigger"].includes(e.getAttribute("data-slot") || "")), true, selector)
  for (const selector of ['[data-region="mode"] button', '[data-testid="composer-voice-menu"]', '[data-testid="composer-voice-record"]', '[data-testid="studio-queue-conflict-keep-server"]', '[data-testid="studio-queue-conflict-enqueue-legacy"]', '[data-region="effort"] > div > button', '[data-region="model"] > div > button', '[data-testid="codevalanche-context-window-meter"]']) {
    if (selector === '[data-region="mode"] button') for (const button of await page.locator(selector).all()) assert.equal(await button.getAttribute("data-slot"), "button")
    else await adopted(selector)
  }
  // 5fe070ee24 moved dismiss to the shared Banner's native action.
  const banner = page.getByTestId("codevalanche-usage-limit-banner")
  assert.equal(await banner.getAttribute("data-slot"), "banner")
  const dismiss = banner.getByRole("button", { name: "Dismiss usage limit warning", exact: true })
  assert.equal(await dismiss.evaluate(e => e instanceof HTMLButtonElement && e.type === "button" && e.classList.contains("cv-control")), true)
  await dismiss.press("Space")
  assert.deepEqual(await page.evaluate(() => (window as any).__composerActions.calls.filter((row: string[]) => row[0] === "usage-dismiss")), [["usage-dismiss"]])
  await page.locator('[data-region="effort"] > div > button').click()
  assert.equal(await page.getByRole("switch").getAttribute("data-slot"), "switch")
  await page.keyboard.press("Escape")
  await page.locator('[data-region="model"] > div > button').click()
  await adopted('[data-testid="codevalanche-model-picker-retry"]')
  await patch(page, { projectOpen: true })
  await page.getByRole("button", { name: "Up one folder", exact: true }).waitFor()
  await adopted('[aria-label="Up one folder"]')
  await adopted('[aria-label="Open Nested fixture"]')
  await patch(page, { projectOpen: false })
  // The approved November pill replaces the idle controls in the active phases.
  for (const [phase, ids] of [
    [{ kind: "refused", message: "Fixture refusal", retryable: true }, ["composer-voice-record", "composer-voice-dismiss"]],
    [{ kind: "recording" }, ["composer-voice-record"]],
    [{ kind: "opening" }, ["composer-voice-record"]],
    [{ kind: "transcribing" }, []],
  ] as const) {
    await patch(page, { recorderPhase: phase })
    for (const id of ids) await adopted(`[data-testid="${id}"]`)
    if (phase.kind === "transcribing") {
      const pill = page.getByTestId("composer-voice-live-pill")
      assert.equal(await pill.getAttribute("role"), "status")
      assert.equal(await pill.getAttribute("aria-live"), "polite")
      assert.equal(await pill.getByRole("button").count(), 0)
      assert.match(await pill.innerText(), /Transcribing · On this computer/u)
    }
  }
  await patch(page, { recorderPhase: null, engine: { kind: "none", message: "Fixture engine absent", offerLocalInstall: true } })
  await adopted('[data-testid="composer-voice-install"]')
  assert.deepEqual(errors, [])
})

type ActionGeometry = Awaited<ReturnType<typeof actionGeometry>>[number]
const COMPOSER_SCALE_FIELDS = ["width", "height", "columnGap", "rowGap", "borderRadius", "fontSize", "lineHeight", "paddingTop", "paddingRight", "paddingBottom", "paddingLeft"] as const
const untouchedByComposerScale = ({ name, display, flexShrink, alignItems, justifyContent, whiteSpace, fontWeight, pointerEvents, svg }: ActionGeometry) => ({
  name, display, flexShrink, alignItems, justifyContent, whiteSpace, fontWeight, pointerEvents,
  svg: svg.map(({ pointerEvents }) => ({ pointerEvents })),
})
const composerScaleMeasures = (value: ActionGeometry) => ({ name: value.name, ...Object.fromEntries(COMPOSER_SCALE_FIELDS.filter(key => key !== "width").map(key => [key, value[key]])), svg: value.svg.map(({ width, height }) => [width, height]) })

// The idle bar's scale half (900 px, both themes): 32 px controls with the 6 px control corner (the c03 corners were
// 8 and 10 px), the 14/22 body and 12/18 caption, the 16 px icon. One scale (16 Nov 2026, the composer pass): the
// leftovers once pinned here as they were are now on the scale: the microphone's glyph and the voice menu's chevron
// 14/12 -> the 16 icon, the effort/model triggers' line 12 -> the caption's 18 and their glyphs 14/12 -> 16, the
// queue-conflict actions 28 (4 px block inset) -> the 24 control (no block inset), the project chip's gap 6 -> 8.
const pinRow = (name: string, height: number, font: string, line: string, radius: string, inset: [number, number], gap: string, svg: number[][]) => ({ name, height, columnGap: gap, rowGap: gap, borderRadius: radius, fontSize: font, lineHeight: line, paddingTop: `${inset[0]}px`, paddingRight: `${inset[1]}px`, paddingBottom: `${inset[0]}px`, paddingLeft: `${inset[1]}px`, svg })
const IDLE_BAR_ON_SCALE = [
  pinRow("shared-probe", 24, "16px", "24px", "0px", [0, 0], "normal", []),
  pinRow("semantic-probe", 32, "14px", "22px", "6px", [4, 12], "8px", []),
  pinRow("composer-voice-record", 32, "16px", "24px", "6px", [0, 0], "normal", [[16, 16]]),
  pinRow("composer-voice-menu", 32, "16px", "24px", "6px", [0, 0], "normal", [[16, 16]]),
  pinRow("studio-queue-conflict-keep-server", 24, "12px", "16px", "6px", [3, 8], "4px", []),
  pinRow("studio-queue-conflict-enqueue-legacy", 24, "12px", "16px", "6px", [3, 8], "4px", []),
  pinRow("codevalanche-effort-picker", 32, "12px", "18px", "6px", [0, 8], "4px", []),
  pinRow("playlist-model-picker-trigger", 32, "12px", "18px", "6px", [0, 8], "4px", [[16, 16], [16, 16]]),
  pinRow("Project context", 32, "13px", "20px", "6px", [0, 8], "8px", [[16, 16], [16, 16]]),
  pinRow("Dismiss usage limit warning", 24, "16px", "24px", "6px", [0, 0], "normal", [[16, 16]]),
  pinRow("codevalanche-context-window-meter", 32, "16px", "24px", "3.35544e+07px", [0, 0], "normal", [[16, 16]]),
]

// Pin the exact approved differences that aren't owned by the spacing scale.
const REVIEWED_ACTION_PRESENTATION: Readonly<Record<string, Partial<ReturnType<typeof untouchedByComposerScale>>>> = {
  // 522c2fdfa0 moved both queue choices to the shared DecisionButton.
  "studio-queue-conflict-keep-server": { display: "flex", flexShrink: "0", alignItems: "center", justifyContent: "center", fontWeight: "500" },
  "studio-queue-conflict-enqueue-legacy": { display: "flex", flexShrink: "0", alignItems: "center", justifyContent: "center", fontWeight: "500" },
  // 5fe070ee24 moved the close action to Banner's grid-centered button.
  "Dismiss usage limit warning": { display: "grid", justifyContent: "normal" },
  // d2b9b02199 added the decorative disclosure chevron.
  "Project context": { svg: [{ pointerEvents: "none" }, { pointerEvents: "none" }] },
  // 54603dd8cc replaced the square glyph with the labelled pill.
  "codevalanche-fast-mode-toggle": { display: "flex", flexShrink: "0", fontWeight: "500" },
}

const VOICE_DOCK_BUTTONS = new Set(["composer-voice-mode-stop", "composer-voice-mode-pause", "Retry speech"])

test("composer actions preserve actual c03 CSS geometry in light, dark and narrow states", async t => {
  const { page, errors } = await mountComposerActions(t)
  await page.emulateMedia({ reducedMotion: "reduce" })
  const currentStyles = await page.locator("style").elementHandles()
  const states = [{}, { engine: { kind: "none", message: "Fixture engine absent", offerLocalInstall: true } },
    { modelSelected: true }, { modelSelected: true, singleModelAccount: true },
    { effortOpen: true }, { projectOpen: true }, { modelOpen: true }]
  const recorderPhases = [{ kind: "recording" }, { kind: "opening" }, { kind: "transcribing" }, { kind: "refused", message: "A long engine refusal which must retain its bounded row and button metrics", retryable: true }]
  const paint = async (owner: string, state: Record<string, unknown>) => {
    await page.evaluate(({ owner, state }) => (window as any).__composerActions.paint(owner, state), { owner, state })
    if (state.effortOpen) await page.locator('[data-region="effort"] > div > button').click()
    if (state.modelOpen) await page.locator('[data-region="model"] > div > button').click()
    if (state.projectOpen) await page.getByRole("button", { name: "Open Nested fixture", exact: true }).waitFor()
    await settleComposerGeometry(page)
  }
  for (const width of [900, 390]) {
    await page.setViewportSize({ width, height: 900 })
    for (const dark of [false, true]) {
      await page.evaluate(dark => document.documentElement.classList.toggle("dark", dark), dark)
      for (const state of states) {
        await paint("current", state)
        const actual = await actionGeometry(page)
        if (state.modelSelected) {
          const trigger = page.getByTestId("playlist-model-picker-trigger")
          // FAVCONT-24n distinguishes one account from a provider with several.
          const accountSuffix = state.singleModelAccount ? "" : ` · ${chosenAccountAlias}`
          assert.equal(await trigger.getAttribute("aria-label"), `Select AI model: Fixture model${accountSuffix}`)
          assert.equal(await trigger.getAttribute("title"), `Fixture model${accountSuffix}. Model fixture`)
          const face = await trigger.evaluate(element => {
            const alias = [...element.querySelectorAll("span")].find(span => span.textContent?.startsWith("· "))
            const box = element.getBoundingClientRect()
            return { text: element.textContent, width: box.width, row: element.closest("section")?.getBoundingClientRect().width,
              alias: alias ? { visible: alias.clientWidth, intrinsic: alias.scrollWidth } : null }
          })
          assert.equal(face.text, state.singleModelAccount ? "Fixture model long label" : `Fixture model long label· ${chosenAccountAlias}`)
          assert.ok(face.row !== undefined && face.width <= face.row)
          if (width === 390 && !state.singleModelAccount) {
            assert.ok(face.alias && face.alias.visible > 0 && face.alias.visible < face.alias.intrinsic, "the long account name truncates inside the narrow model row")
          }
        }
        for (const style of currentStyles) await style.evaluate(e => { (e as HTMLStyleElement).sheet!.disabled = true })
        const historicalStyle = await page.addStyleTag({ content: await baselineCss() })
        await paint("baseline", state)
        const expected = await actionGeometry(page)
        await historicalStyle.evaluate(e => (e as HTMLStyleElement).remove())
        for (const style of currentStyles) await style.evaluate(e => { (e as HTMLStyleElement).sheet!.disabled = false })
        if (state.singleModelAccount) {
          const currentModel = actual.find(value => value.name === "playlist-model-picker-trigger")!
          const historicalModel = expected.find(value => String(value.name).startsWith("Select AI model:"))!
          assert.deepEqual(currentModel.svg.map(icon => icon.width), [16, 16])
          assert.deepEqual(historicalModel.svg.map(icon => icon.width), [14, 12])
          const widthOutsideIcons = (model: ActionGeometry) => model.width - model.svg.reduce((total, icon) => total + icon.width, 0)
          assert.ok(widthOutsideIcons(currentModel) <= widthOutsideIcons(historicalModel), "the one-account trigger's label and chrome never grow")
        }
        // CHANGED ON PURPOSE (owner-approved voice dock, 23 Oct 2026): c03's
        // voice-mode strip (gear, round stop, inline retry) is replaced by the
        // dock — the sphere that pauses, "End" in the toolbar, retry on the hint
        // line — so those buttons leave the c03 comparison and are held to the
        // approved sizes instead. Every other button still matches c03 exactly.
        const dockRows = actual.filter(value => VOICE_DOCK_BUTTONS.has(String(value.name)))
        // CHANGED ON PURPOSE (owner-approved composer redesign, 9 Nov 2026): the
        // dock, End and the pausing sphere are gone; Stop lives in the
        // composer's send slot (tests/components/codevalanche-composer-voice-
        // slot-mounted.test.mts). Only retry stays here, on the notice line.
        assert.deepEqual(dockRows.map(value => [value.name, value.height]),
          [["Retry speech", 18]],
          `width=${width} dark=${dark} dock=${JSON.stringify(dockRows)}`)
        const kept = (rows: typeof actual) => rows.filter(value => !VOICE_DOCK_BUTTONS.has(String(value.name)) && value.name !== "composer-voice-mode-settings")
        // At 390 px c03's strip was wider than the column and stretched the
        // full-width probes with it; the dock fits. A row exactly as wide as
        // c03's stretched column is compared at today's column width.
        const column = (rows: typeof actual) => rows.find(value => value.name === "shared-probe")?.width
        const [actualColumn, expectedColumn] = [column(actual), column(expected)]
        const actualKept = kept(actual)
        const expectedKept = kept(expected).map(value => ({
          ...value,
          name: String(value.name).startsWith("Select AI model:") ? "playlist-model-picker-trigger" : value.name,
          width: expectedColumn !== undefined && actualColumn !== undefined && actualColumn < expectedColumn && value.width === expectedColumn ? actualColumn : value.width,
        }))
        // THE SCALE (owner, 16 Nov 2026: "peste tot, și la modele") owns sizes, insets, gaps, text sizes, lines and
        // corners: c03 is compared without them (display, alignment, wrapping, weight, hit-testing, names, icon count
        // stay exact) and the scale's half is pinned for the idle bar below.
        if (width === 900 && Object.keys(state).length === 0) assert.deepEqual(actualKept.map(composerScaleMeasures), IDLE_BAR_ON_SCALE, `dark=${dark}: the idle bar's measures are the scale's`)
        const actualOutside = actualKept.map(untouchedByComposerScale)
        const expectedOutside = expectedKept.map(value => ({ ...untouchedByComposerScale(value), ...REVIEWED_ACTION_PRESENTATION[String(value.name)] }))
        const differences = actualOutside.flatMap((value, index) => JSON.stringify(value) === JSON.stringify(expectedOutside[index]) ? [] : [{ index, actual: value, expected: expectedOutside[index] }])
        assert.deepEqual(actualOutside, expectedOutside, `width=${width} dark=${dark} state=${JSON.stringify(state)} differences=${JSON.stringify(differences)}`)
      }
      // 4265f41ce3 replaces the recorder controls with a 32 px live pill.
      // Controls outside the recorder must still keep their idle geometry.
      await paint("current", {})
      const idle = await actionGeometry(page)
      for (const recorderPhase of recorderPhases) {
        await paint("current", { recorderPhase })
        const active = recorderPhase.kind !== "refused"
        const recorderNames = new Set(["composer-voice-record", "composer-voice-menu", "Cancel voice recording"])
        const comparable = (rows: typeof idle) => rows.filter(value => value.name !== "composer-voice-dismiss" && !(active && recorderNames.has(String(value.name))))
        assert.deepEqual(comparable(await actionGeometry(page)), comparable(idle), `width=${width} dark=${dark} phase=${recorderPhase.kind}`)
        if (active) {
          const pill = page.getByTestId("composer-voice-live-pill")
          const box = await pill.boundingBox()
          assert.ok(box && box.height === 32 && box.x + box.width <= width)
          const buttons = pill.getByRole("button")
          assert.equal(await buttons.count(), recorderPhase.kind === "opening" ? 1 : recorderPhase.kind === "recording" ? 2 : 0)
          if (recorderPhase.kind !== "transcribing") {
            const cancel = await pill.getByRole("button", { name: "Cancel voice recording", exact: true }).boundingBox()
            assert.deepEqual(cancel && [cancel.width, cancel.height], [24, 24])
          }
        }
      }
    }
  }
  await page.evaluate(() => (window as any).__composerActions.paint("current"))
  await page.emulateMedia({ reducedMotion: "reduce" })
  await page.locator('[data-region="effort"] > div > button').click()
  await settleComposerGeometry(page)
  const fast = page.getByRole("switch")
  assert.equal(await fast.innerText(), "Fast")
  const fastSize = await fast.evaluate(e => {
    const box = e.getBoundingClientRect(), style = getComputedStyle(e)
    const chrome = [style.columnGap, style.paddingLeft, style.paddingRight, style.borderLeftWidth, style.borderRightWidth]
    return { height: box.height, width: box.width, chrome,
      contentWidth: [...e.children].reduce((total, child) => total + child.getBoundingClientRect().width, 0) }
  })
  assert.equal(fastSize.height, 24)
  assert.deepEqual(fastSize.chrome, ["4px", "8px", "8px", "1px", "1px"])
  const expectedFastWidth = fastSize.contentWidth + fastSize.chrome.reduce((total, measure) => total + Number.parseFloat(measure), 0)
  assert.ok(Math.abs(fastSize.width - expectedFastWidth) < 0.02, "the Fast pill fits its label and icon")
  assert.deepEqual(await fast.locator("svg").evaluate(e => { const r = e.getBoundingClientRect(); return [r.width, r.height] }), [16, 16])
  assert.deepEqual(errors, [])
})

test("Fast mode emits Boolean changes by keyboard and pointer and retains every binding and disabled gate", async t => {
  const { page, errors } = await mountComposerActions(t)
  const trigger = page.locator('[data-region="effort"] > div > button')
  await trigger.focus(); await page.keyboard.press("Enter")
  const bolt = page.getByRole("switch")
  assert.equal(await bolt.getAttribute("aria-checked"), "false")
  await bolt.focus(); await page.keyboard.press("Space")
  assert.equal(await bolt.getAttribute("aria-checked"), "true")
  assert.equal(await bolt.locator("svg").getAttribute("fill"), "currentColor")
  await bolt.locator("svg").click()
  assert.equal(await bolt.getAttribute("aria-checked"), "false")
  assert.deepEqual(await page.evaluate(() => (window as any).__composerActions.calls.filter((row: unknown[]) => row[0] === "fast")), [["fast", true, "boolean"], ["fast", false, "boolean"]])
  await patch(page, { disabled: true }); assert.equal(await bolt.isDisabled(), true)
  await bolt.click({ force: true }); assert.equal(await page.evaluate(() => (window as any).__composerActions.calls.filter((row: unknown[]) => row[0] === "fast").length), 2)
  await patch(page, { disabled: false })
  for (const binding of [{ harnessVerified: false }, { nativeParameterWriter: false }, { providerId: null }, { accountRef: null }, { modelId: null }, { harnessId: null }, { nativeFastMode: null }, { nativeFastMode: { parameterName: "service_tier", parameterValue: "" } }]) {
    await patch(page, { binding }); assert.equal(await bolt.count(), 0, JSON.stringify(binding))
  }
  await patch(page, { binding: {}, levels: ["medium"] }); assert.equal(await bolt.count(), 1)
  assert.equal(await page.locator('input[type="range"]').count(), 0)
  await page.keyboard.press("Escape"); assert.equal(await trigger.evaluate(e => document.activeElement === e), true, "the real trigger ref restores focus")
  await patch(page, { binding: { harnessVerified: false } }); assert.equal(await trigger.count(), 0)
  assert.deepEqual(errors, [])
})

test("composer triggers preserve pointer versus keyboard behavior, ref focus, exact queue choices and native SVG targets", async t => {
  const { page, errors } = await mountComposerActions(t)
  const model = page.locator('[data-region="model"] > div > button')
  await model.locator("svg").first().click()
  assert.equal(await page.getByTestId("codevalanche-model-picker-menu").count(), 1)
  assert.equal(await page.evaluate(() => (window as any).__composerActions.calls.filter((row: unknown[]) => row[0] === "model-open").length), 1, "pointerdown toggles once; the following pointer click does not toggle twice")
  await page.getByTestId("codevalanche-model-picker-retry").click()
  await model.click(); await model.focus(); await page.keyboard.press("Enter")
  assert.equal(await page.getByTestId("codevalanche-model-picker-menu").count(), 1)
  await model.click()
  await model.focus(); await page.keyboard.press("Space")
  assert.equal(await page.getByTestId("codevalanche-model-picker-menu").count(), 1)
  await model.click(); assert.equal(await model.evaluate(e => document.activeElement === e), true)
  assert.equal(await page.evaluate(() => (window as any).__composerActions.modelRef.current?.tagName), "DIV")
  await patch(page, { disabled: true }); assert.equal(await model.isDisabled(), true)
  await page.locator('[data-testid="shared-probe"]').focus(); await page.keyboard.press("Tab")
  assert.equal(await model.evaluate(e => document.activeElement === e), false, "native disabled excludes the trigger from keyboard focus")
  assert.equal(await page.getByTestId("codevalanche-model-picker-menu").count(), 0)
  await page.getByTestId("studio-queue-conflict-keep-server").click()
  await page.getByTestId("studio-queue-conflict-enqueue-legacy").focus(); await page.keyboard.press("Enter")
  // CHANGED ON PURPOSE (owner-approved composer redesign, 9 Nov 2026): the
  // dock (sphere that paused, End) is gone; voice mode's Stop is in the send
  // slot, tested in codevalanche-composer-voice-slot-mounted. Retry speech
  // stays on the notice line under the composer.
  await page.locator('[data-region="mode"] button', { hasText: "Retry speech" }).click()
  await page.getByRole("button", { name: "Dismiss usage limit warning", exact: true }).locator("svg").click()
  const calls = await page.evaluate(() => (window as any).__composerActions.calls)
  for (const expected of [["conflict", "keep_server"], ["conflict", "enqueue_legacy"], ["voice-retry"], ["usage-dismiss"], ["model-retry"]]) assert.ok(calls.some((row: unknown[]) => JSON.stringify(row) === JSON.stringify(expected)), JSON.stringify(expected))
  assert.ok((await page.evaluate(() => (window as any).__composerActions.events)).some((event: { target: string; type: string }) => event.target === "svg" && event.type === "button"), "explicit SVG children remain native event targets")
  assert.deepEqual(errors, [])
})

test("recorder actions retain local capture, permission and device refusal, busy cancellation, draft and install guards", async t => {
  const { page, errors } = await mountComposerActions(t)
  const record = page.getByTestId("composer-voice-record")
  assert.equal(await record.getAttribute("aria-describedby"), "voice-notice-fixture")
  for (const gate of [{ workspace: false }, { capability: null }, { capability: { hasGetUserMedia: false, hasAudioContext: true, hasAudioWorklet: true, isSecureContext: true } }, { capability: { hasGetUserMedia: true, hasAudioContext: false, hasAudioWorklet: true, isSecureContext: true } }, { capability: { hasGetUserMedia: true, hasAudioContext: true, hasAudioWorklet: false, isSecureContext: true } }, { capability: { hasGetUserMedia: true, hasAudioContext: true, hasAudioWorklet: true, isSecureContext: false } }]) {
    await patch(page, { workspace: true, capability: undefined, ...gate }); assert.equal(await record.isDisabled(), true)
    await record.click({ force: true }); assert.equal(await page.evaluate(() => (window as any).__composerActions.captureCalls.length), 0)
  }
  await patch(page, { workspace: true, capability: undefined })
  const menu = page.getByTestId("composer-voice-menu")
  await menu.focus(); await page.keyboard.press("Enter")
  // The menu (Nov 2026): microphones, language, agent voice, settings; no Dictate, no hands-free, no Hold to record.
  await page.getByTestId("composer-voice-menu-language").waitFor()
  assert.equal(await page.getByTestId("composer-voice-menu-hold").count(), 0)
  assert.equal(await page.getByTestId("composer-voice-menu-dictate").count(), 0)
  assert.equal(await page.getByTestId("composer-voice-menu-hands-free").count(), 0)
  assert.equal(await menu.getAttribute("aria-expanded"), "true")
  await page.keyboard.press("Escape")
  assert.equal(await menu.getAttribute("aria-expanded"), "false")
  await page.waitForFunction(() => document.activeElement?.getAttribute("data-testid") === "composer-voice-menu")
  assert.equal(await menu.evaluate(e => document.activeElement === e), true, "Radix receives the native trigger ref through Button")
  await menu.click(); await page.getByTestId("composer-voice-menu-settings").click()
  await page.getByTestId("composer-voice-menu-settings").waitFor({ state: "detached" })
  assert.deepEqual(await page.evaluate(() => (window as any).__composerActions.calls.filter((row: unknown[]) => ["hands-free", "recorder-settings"].includes(String(row[0])))), [["recorder-settings"]])
  // ONE MICROPHONE (owner, 12 Oct 2026, "like Claude"): it starts, it cancels
  // an opening, it asks again after a refusal and it stops; its phase is on it.
  const phase = (want: string) => page.waitForFunction(want => document.querySelector('[data-testid="composer-voice-record"]')?.getAttribute("data-voice-phase") === want, want)
  const drafts = () => page.evaluate(() => (window as any).__composerActions.calls.filter((row: unknown[]) => row[0] === "draft"))
  // Hands-free off, as it always is while the user dictates (the app draws one
  // or the other): a live voice mode takes Escape first, to end ITS session.
  await patch(page, { surface: { active: false } })
  await page.evaluate(() => { (window as any).__composerActions.captureMode = "pending" })
  await record.focus(); await page.keyboard.press("Enter")
  await phase("opening")
  const pill = page.getByTestId("composer-voice-live-pill")
  assert.equal(await pill.getAttribute("role"), "status")
  assert.equal(await pill.getAttribute("aria-live"), "polite")
  assert.match(await pill.innerText(), /Opening the microphone/u)
  assert.equal(await record.evaluate(e => e instanceof HTMLButtonElement && e.type === "button"), true)
  assert.equal(await record.getAttribute("aria-pressed"), null)
  assert.equal(await record.getAttribute("aria-label"), "Cancel voice recording")
  // Busy cancellation: the same microphone, pressed while it is still opening.
  await record.click()
  await phase("idle")
  await page.evaluate(() => { const s = (window as any).__composerActions; s.captureMode = "ready"; s.captureResolvers.shift()() })
  await page.waitForFunction(() => (window as any).__composerActions.calls.some((row: unknown[]) => row[0] === "capture-cancel"))
  assert.equal(await record.getAttribute("data-voice-phase"), "idle", "a session that arrived after the cancel is closed, not recorded")
  for (const mode of ["permission", "device"]) {
    await page.evaluate(mode => { (window as any).__composerActions.captureMode = mode }, mode)
    await record.click(); await page.getByTestId("composer-voice-refusal").waitFor()
    assert.equal(await page.getByTestId("composer-voice-refusal").textContent(), mode === "permission"
      ? "Microphone access was blocked. Allow it in your settings to dictate."
      : "No microphone was found.")
    assert.equal(await record.getAttribute("aria-describedby"), `voice-notice-fixture ${await page.getByTestId("composer-voice-refusal").getAttribute("id")}`)
    await page.evaluate(() => { (window as any).__composerActions.captureMode = "ready" })
    if (mode === "permission") {
      // The microphone itself asks again; Escape throws that recording away.
      // The library's surface tooltip, above the microphone (no browser title box).
      await record.hover()
      const tip = page.getByRole("tooltip")
      await tip.waitFor()
      assert.match(await tip.textContent() || "", /^Request permission · Dictate a message/)
      await page.mouse.move(0, 0)
      await record.click(); await phase("recording"); await page.keyboard.press("Escape"); await phase("idle")
    } else await page.getByTestId("composer-voice-dismiss").click()
  }
  await record.locator("svg").click(); await phase("recording")
  assert.equal(await record.getAttribute("aria-pressed"), "true")
  assert.equal(await record.getAttribute("aria-label"), "Stop recording and transcribe · On this computer")
  await record.click(); await phase("transcribing")
  assert.equal(await pill.getByRole("button").count(), 0)
  assert.match(await pill.innerText(), /Transcribing · On this computer/u)
  assert.equal(await record.evaluate(e => e.tabIndex), -1)
  await page.evaluate(() => (window as any).__composerActions.transcriptResolvers.shift().resolve({ text: "  Fixture speech  ", engine: "local" }))
  await phase("idle")
  assert.deepEqual(await drafts(), [["draft", "  Raw typed draft\nFixture speech"]])
  assert.deepEqual(await page.evaluate(() => (window as any).__composerActions.transcriptions.map((clip: { sampleRate: number }) => clip.sampleRate)), [16000])
  // Transcribing: the last words are in flight. A second press (a double
  // click on stop) or Escape neither throws them away nor opens the microphone.
  await record.click(); await phase("recording"); await record.click(); await phase("transcribing")
  const captures = await page.evaluate(() => (window as any).__composerActions.captureCalls.length)
  await record.click({ force: true }); await page.keyboard.press("Escape")
  assert.equal(await record.getAttribute("data-voice-phase"), "transcribing")
  assert.equal(await page.evaluate(() => (window as any).__composerActions.captureCalls.length), captures)
  await page.evaluate(() => (window as any).__composerActions.transcriptResolvers.shift().resolve({ text: "Kept while transcribing", engine: "local" }))
  await phase("idle")
  assert.equal((await drafts()).length, 2)
  await patch(page, { engine: { kind: "none", message: "No installed fixture engine", offerLocalInstall: true } })
  await page.getByTestId("composer-voice-install").click()
  assert.equal(await page.evaluate(() => (window as any).__composerActions.calls.filter((row: unknown[]) => row[0] === "install").length), 1)
  await patch(page, { engine: { kind: "none", message: "Provider credentials unavailable", offerLocalInstall: false } })
  assert.equal(await page.getByTestId("composer-voice-install").count(), 0)
  assert.equal(await record.isDisabled(), true)
  assert.deepEqual(errors, [])
})

test("project navigation retains exact parent/path commands without adopting a folder", async t => {
  const { page, errors } = await mountComposerActions(t)
  await patch(page, { projectOpen: true })
  const open = page.getByRole("button", { name: "Open Nested fixture", exact: true })
  await open.waitFor(); await open.locator("svg").click()
  await page.getByRole("button", { name: "Up one folder", exact: true }).focus(); await page.keyboard.press("Enter")
  const folders = await page.evaluate(() => (window as any).__composerActions.folders)
  assert.deepEqual(folders, [["/api/codevalanche-desktop/folders", "no-store"], ["/api/codevalanche-desktop/folders?path=C%3A%2Ffixture%2Fprojects%2Fnested", "no-store"], ["/api/codevalanche-desktop/folders?path=C%3A%2Ffixture", "no-store"]])
  assert.equal(await page.evaluate(() => (window as any).__composerActions.calls.some((row: unknown[]) => row[0] === "adopt")), false)
  assert.equal(await open.count(), 1, "folder navigation preserves the open menu")
  assert.deepEqual(errors, [])
})

test("context popup omits the unverified compact action even when the old caller advertises it", async t => {
  const { page, errors } = await mountComposerActions(t)
  await patch(page, { compaction: true })
  await page.getByTestId("codevalanche-context-window-meter").click()
  assert.equal(await page.getByTestId("codevalanche-compact-session").count(), 0)
  assert.equal(await page.getByTestId("codevalanche-plan-usage-section").count(), 0)
  assert.deepEqual(errors, [])
})

/** Monday 12 Oct 2026, 19:06 UTC: the session window resets in 2 h 54 min, both weekly ones on Thursday 22:00 UTC. */
const POPOVER_NOW_MS = Date.UTC(2026, 9, 12, 19, 6, 0)
const POPOVER_CONNECTION_USAGE = {
  planTier: "Max (20x)",
  rateLimitWindows: [
    { windowName: "five_hour", windowMinutes: 300, resetsAt: Date.UTC(2026, 9, 12, 22, 0, 20) / 1000, usedPercent: 20, observedAt: POPOVER_NOW_MS - 60_000 },
    { windowName: "seven_day", windowMinutes: 10_080, resetsAt: Date.UTC(2026, 9, 15, 22, 0, 0) / 1000, usedPercent: 7, observedAt: POPOVER_NOW_MS - 60_000 },
    { windowName: "seven_day_fable", windowMinutes: 10_080, resetsAt: Date.UTC(2026, 9, 15, 22, 0, 0) / 1000, usedPercent: 3, observedAt: POPOVER_NOW_MS - 60_000 },
  ],
}
const POPOVER_USAGE = {
  providers: { "anthropic-cli": POPOVER_CONNECTION_USAGE },
  connections: { "anthropic-cli": { "fixture-account": POPOVER_CONNECTION_USAGE } },
}
const POPOVER_OCCUPANCY = {
  kind: "retained_context", precision: "exact", source: "provider_reported",
  selectedModelId: "anthropic-cli:claude-fable-5", connectionId: "fixture-account",
  activeContextTokens: 199_000, effectiveWindowTokens: 1_000_000,
}

// #141 (owner, 12 Oct 2026): Claude Code compacted a 1M window at ~367k while
// the ring read about a third full. Its threshold is not reported; a learned
// one is shown as learned, the ring fills toward it and the bar marks it.
test("context meter: a learned auto-compact threshold reads as learned, the ring fills toward it and the bar marks it", async t => {
  const { page, errors } = await mountComposerActions(t)
  await patch(page, { compaction: true, contextOccupancy: { ...POPOVER_OCCUPANCY, activeContextTokens: 357_000, autoCompactThresholdTokens: 367_236, autoCompactThresholdSource: "learned" } })
  const meter = page.getByTestId("codevalanche-context-window-meter")
  const ring = meter.getByTestId("codevalanche-context-window-meter-fill")
  const filled = await ring.evaluate(circle => 1 - Number(circle.getAttribute("stroke-dashoffset")) / Number(circle.getAttribute("stroke-dasharray")))
  assert.ok(Math.abs(filled - 0.972) < 0.002, `the ring is 97% of the way to the compaction, got ${filled}`)
  assert.match(await meter.getAttribute("aria-label") ?? "", /Auto-compact near 367k \(learned\) · 10\.2k left$/u)
  await meter.click()
  const threshold = page.getByTestId("codevalanche-native-auto-compaction")
  await threshold.waitFor()
  assert.equal(await threshold.innerText(), "Auto-compact near 367k (learned) · 10.2k left")
  assert.equal(await threshold.getAttribute("data-threshold-source"), "learned")
  assert.match(await threshold.getAttribute("title") ?? "", /^Learned from where this AI app compacted its context on its own before/u)
  assert.equal(await page.getByTestId("codevalanche-context-usage-threshold").evaluate(tick => (tick as HTMLElement).style.left), "calc(36.7% - 1px)",
    "the window's bar marks where the compaction sits")
  assert.deepEqual(errors, [])
})

test("context popover keeps the reported ratio, threshold and localized unknown window without plan limits", async t => {
  const { page, errors } = await mountComposerActions(t)
  await patch(page, { compaction: true, contextOccupancy: POPOVER_OCCUPANCY })
  const meter = page.getByTestId("codevalanche-context-window-meter")
  await meter.click()
  assert.equal(await page.getByTestId("codevalanche-context-usage-ratio").innerText(), "199k / 1M (20%)")
  assert.equal(await page.getByTestId("codevalanche-plan-usage-section").count(), 0)
  assert.equal(await page.getByTestId("codevalanche-compact-session").count(), 0)
  assert.equal(await page.getByTestId("codevalanche-context-usage-bar-fill").count(), 1)
  await page.keyboard.press("Escape")
  // The popover closes with a 120 ms exit animation; a click inside it lands on the closing layer, which dismisses
  // the reopened menu (the same on the base tree when this test runs alone). Wait until it is gone, as the
  // overlay tests do, so the second open is the one under test.
  await page.getByTestId("codevalanche-context-usage-popover").waitFor({ state: "detached" })
  await patch(page, { compactThreshold: 520_000, contextOccupancy: { ...POPOVER_OCCUPANCY, effectiveWindowTokens: null } })
  await page.evaluate(() => { (window as any).__composerActions.locale = "ro" })
  await meter.click()
  const text = await page.getByTestId("codevalanche-context-usage-popover").innerText()
  assert.match(text, /Fereastră de context/u)
  assert.equal(await page.getByTestId("codevalanche-context-usage-ratio").innerText(), "199k / necunoscută")
  assert.doesNotMatch(text, /Plan usage|Compact session|Weekly|unknown/u)
  assert.deepEqual(errors, [])
})
