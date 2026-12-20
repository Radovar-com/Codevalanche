/**
 * The composer's microphone, mounted: real React, the real recorder, the real
 * silence trim and WAV encoder, in headless Chromium. Only the microphone
 * (capture), the transcriber, the menu plumbing and the localization
 * runtime are stood in for. The shared Tooltip and stylesheet are real.
 *
 *   V-2  the microphone always names where the voice goes, idle and live.
 *   V-3  a run in progress is not a reason to refuse dictation.
 *   V-9  Send while recording submits only when the words reached the draft;
 *        a failed or empty transcription sends nothing and keeps the draft.
 *   The approved composer: ONE microphone with a small menu (its rows are
 *   tested in codevalanche-voice-mic-menu-mounted). Dictating turns that same
 *   microphone on (pressed, filled) and pressing it again stops (owner,
 *   12 Oct 2026, "like Claude"): no strip, no timer, no destination chip.
 *   Hold to record (Nov 2026): held, it records; let go, it stops.
 *   The microphone chosen in the menu is the one capture opens.
 */

import assert from "node:assert/strict"
import test from "node:test"
import { chromium, type Page } from "@playwright/test"
import { buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { motionRegressionCss } from "../_helpers/codevalancheMotionRegression.mts"

/** Stood-in modules, keyed by repo-relative path (without extension). */
const STUBBED_FILES: Record<string, string> = {
  "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
  "app/studio/_components/codevalancheComposerVoiceCapture": `
    class CodevalancheVoiceCaptureFailure extends Error {
      constructor(reason, message) { super(message); this.reason = reason; }
    }
    exports.CodevalancheVoiceCaptureFailure = CodevalancheVoiceCaptureFailure;
    exports.startCodevalancheVoiceCapture = async (handlers) => {
      globalThis.__captures = (globalThis.__captures || 0) + 1;
      globalThis.__lastDeviceId = handlers.deviceId;
      if (globalThis.__holdOpen) await new Promise(resolve => { globalThis.__releaseOpen = resolve; });
      return {
        sampleRate: 16000,
        stop: () => globalThis.__holdCaptureStop
          ? new Promise(resolve => { globalThis.__resolveCaptureStop = resolve; })
          : Promise.resolve(globalThis.__nextFrames || []),
        cancel() { globalThis.__cancellations = (globalThis.__cancellations || 0) + 1; },
      };
    };
  `,
  "app/studio/_components/CodevalancheComposerVoiceInstallDialog": `
    exports.CodevalancheComposerVoiceInstallDialog = () => null;
  `,
  // The menu's settings: what the test sets, read on every render.
  "app/studio/_components/useCodevalancheComposerVoiceMenuState": `
    exports.useCodevalancheComposerVoiceMenuState = () => ({ voice: globalThis.__voice || {} });
  `,
  // The menu itself has its own mounted test; here it is its trigger and its footer.
  "app/studio/_components/CodevalancheComposerVoiceMenu": `
    const React = require("react");
    exports.CodevalancheComposerVoiceMenu = (props) => React.createElement("div", null,
      React.createElement("button", { type: "button", "data-testid": "composer-voice-menu" }),
      React.createElement("button", { type: "button", "data-testid": "composer-voice-menu-settings", onClick: props.onOpenVoiceSettings }));
  `,
  "app/studio/_components/containers/codevalancheStudioUiStateOverride": `
    exports.useCodevalancheStudioUiStateOverride = () => null;
  `,
}

/** Stood-in packages, keyed by specifier. */
const STUBBED_PACKAGES: Record<string, string> = {
  // The menu drawn inline, items as plain buttons: Radix decides nothing this
  // file is testing, and a portal would put the items outside the mount.
  "@/components/ui/dropdown-menu": `
    const React = require("react");
    exports.DropdownMenu = (props) => React.createElement("div", { "data-menu": "" }, props.children);
    exports.DropdownMenuTrigger = (props) => props.children;
    exports.DropdownMenuContent = (props) => React.createElement("div", { role: "menu" }, props.children);
    exports.DropdownMenuItem = (props) => React.createElement("button", {
      type: "button", role: "menuitem", "data-testid": props["data-testid"], disabled: props.disabled === true,
      onClick: (event) => props.onSelect && props.onSelect(event),
    }, props.children);
    exports.DropdownMenuSeparator = () => React.createElement("hr");
  `,
}

const entry = `
    const React = require("react");
    const { createRoot } = require("react-dom/client");
    const { TooltipProvider } = require("@/components/ui/tooltip");
    const recorderModule = require("@/app/studio/_components/CodevalancheComposerVoiceRecorder");
    const { CodevalancheComposerVoiceRecorder, finishCodevalancheVoiceRecordingThenSubmit } = recorderModule;
    const frame = (rms) => ({ samples: new Int16Array(320), rms, peak: rms });
    const quiet = (count) => Array.from({ length: count }, () => frame(0.001));
    const loud = (count) => Array.from({ length: count }, () => frame(0.3));
    let props = { draft: "typed half", engine: { kind: "local" }, engineLabel: undefined, hasSelectedWorkspace: true };
    let finisher = null;
    let pending = [];
    const state = { drafts: [], submits: 0, openedSettings: [] };
    window.addEventListener("codevalanche-studio-open-settings", (event) => state.openedSettings.push(event.detail && event.detail.section));
    function App() {
      return React.createElement(CodevalancheComposerVoiceRecorder, {
        hasSelectedWorkspace: props.hasSelectedWorkspace,
        draft: props.draft,
        onDraftChange: (next) => { state.drafts.push(next); props = { ...props, draft: next }; render(); },
        engine: props.engine,
        engineLabel: props.engineLabel,
        transcribe: () => new Promise((resolve, reject) => pending.push({ resolve, reject })),
        onRegisterFinish: (finish) => { finisher = finish; },
        capability: { hasGetUserMedia: true, hasAudioContext: true, hasAudioWorklet: true, isSecureContext: true },
      });
    }
    const mounted = createRoot(document.getElementById("root"));
    const render = () => mounted.render(React.createElement(TooltipProvider, null, React.createElement(App)));
    render();
    globalThis.__rec = {
      set(patch) { props = { ...props, ...patch }; render(); },
      speech() { globalThis.__nextFrames = [...quiet(15), ...loud(40), ...quiet(20)]; },
      silence() { globalThis.__nextFrames = quiet(75); },
      click(testId) { document.querySelector('[data-testid="' + testId + '"]').click(); },
      has(testId) { return document.querySelector('[data-testid="' + testId + '"]') !== null; },
      text(testId) { const node = document.querySelector('[data-testid="' + testId + '"]'); return node ? node.textContent : null; },
      attr(testId, name) { const node = document.querySelector('[data-testid="' + testId + '"]'); return node ? node.getAttribute(name) : null; },
      // Send pressed while recording: exactly what the chat panel does.
      send() {
        const finish = finisher;
        finisher = null;
        globalThis.__outcome = undefined;
        finishCodevalancheVoiceRecordingThenSubmit(finish, () => { state.submits += 1; })
          .then((outcome) => { globalThis.__outcome = outcome; });
      },
      holdStop() { globalThis.__holdCaptureStop = true; },
      unmount() { mounted.unmount(); },
      releaseStop() { globalThis.__resolveCaptureStop(globalThis.__nextFrames || []); },
      cancellations() { return globalThis.__cancellations || 0; },
      voice(next) { globalThis.__voice = next; render(); },
      lastDeviceId() { return globalThis.__lastDeviceId; },
      captures() { return globalThis.__captures || 0; },
      holdOpen() { globalThis.__holdOpen = true; globalThis.__releaseOpen = undefined; },
      releaseOpen() { globalThis.__holdOpen = false; globalThis.__releaseOpen && globalThis.__releaseOpen(); },
      pointer(testId, type) {
        const node = document.querySelector('[data-testid="' + testId + '"]');
        node.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, button: 0, pointerId: 1, pointerType: "mouse" }));
      },
      key(testId, type, key, repeat) {
        const node = document.querySelector('[data-testid="' + testId + '"]');
        node.dispatchEvent(new KeyboardEvent(type, { bubbles: true, cancelable: true, key, repeat: repeat === true }));
      },
      pendingCount() { return pending.length; },
      resolve(text) { pending.shift().resolve({ text, detectedLanguage: null, engine: "fake" }); },
      reject(message) { pending.shift().reject(new Error(message)); },
      read() { return { ...state, outcome: globalThis.__outcome, draft: props.draft }; },
    };
  `
async function call<T = unknown>(page: Page, method: string, ...args: unknown[]): Promise<T> {
  return page.evaluate(([name, params]) => (globalThis as any).__rec[name](...params), [method, args] as const) as Promise<T>
}

async function waitFor(page: Page, testId: string) {
  await page.waitForFunction((id) => (globalThis as any).__rec.has(id), testId)
}

/** The one microphone's phase: idle, opening, recording, transcribing, refused. */
async function waitForPhase(page: Page, phase: string, timeout?: number) {
  await page.waitForFunction((want) => (globalThis as any).__rec.attr("composer-voice-record", "data-voice-phase") === want, phase, { timeout })
}

async function assertSurfaceTooltip(page: Page, label: string) {
  const tooltip = page.locator('[data-variant="surface"][data-side="top"]').filter({ hasText: label })
  await tooltip.waitFor({ timeout: 3_000 })
  assert.equal(await tooltip.innerText(), label)
}

async function assertDictationTooltip(page: Page, destination: string) {
  const tooltip = page.locator('[data-variant="surface"][data-side="top"]').filter({ hasText: destination })
  await tooltip.waitFor({ timeout: 3_000 })
  assert.equal(await tooltip.innerText(), "Dictate a message\n" + destination)
}

async function assertTranscribingDestination(page: Page, destination: string) {
  const status = page.getByTestId("composer-voice-live-pill")
  assert.equal(await status.getAttribute("role"), "status")
  assert.equal(await status.getAttribute("aria-live"), "polite")
  const text = status.getByText('Transcribing · ' + destination, { exact: true })
  assert.equal(await text.isVisible(), true)
}

async function readLiveDestination(page: Page, destination: string) {
  const live = page.getByTestId("composer-voice-live-pill")
  const visibleText = await live.innerText()
  const suffix = "· " + destination
  if (visibleText.trim().endsWith(suffix)) return true
  await page.getByTestId("composer-voice-record").hover()
  const tooltip = page.locator('[data-variant="surface"][data-side="top"]').filter({ hasText: suffix })
  return tooltip.waitFor({ timeout: 1_000 })
    .then(async () => (await tooltip.innerText()).trim().endsWith(suffix), () => false)
}

test("the composer microphone: one control, its menu, its destination, and Send that never loses words", async (t) => {
  const browser = await chromium.launch({ headless: true })
  const mounts: { page: Page; errors: string[]; requests: string[] }[] = []
  t.after(async () => {
    try {
      for (const { page, errors, requests } of mounts) {
        const externalEffects = await page.evaluate(() => (globalThis as any).__recorderExternalEffects)
        assert.deepEqual({ errors, requests, externalEffects }, { errors: [], requests: [], externalEffects: [] })
      }
    } finally {
      await browser.close()
    }
  })
  const [script, css] = await Promise.all([
    buildCodevalancheChromiumBundle({ entry, stubsByModule: STUBBED_FILES, stubsBySpec: STUBBED_PACKAGES }),
    motionRegressionCss(),
  ])
  async function mount(width = 1000) {
    const page = await browser.newPage({ viewport: { width, height: 800 }, serviceWorkers: "block" })
    const errors: string[] = []
    page.on("pageerror", (error) => errors.push(error.message))
    const requests: string[] = []
    await page.route("**/*", route => {
      requests.push(route.request().url())
      return route.abort()
    })
    mounts.push({ page, errors, requests })
    await page.setContent('<!doctype html><div id="root" style="padding: 96px 48px"></div>')
    await page.evaluate(() => {
      const effects: string[] = (globalThis as any).__recorderExternalEffects = []
      const blocked = (name: string) => () => {
        effects.push(name)
        throw new Error("Unexpected fixture route: " + name)
      }
      globalThis.fetch = blocked("fetch")
      globalThis.open = blocked("window.open")
      Object.defineProperty(navigator, "mediaDevices", {
        value: { getUserMedia: blocked("getUserMedia"), enumerateDevices: blocked("enumerateDevices") },
      })
      Object.defineProperty(globalThis, "__TAURI_INTERNALS__", { value: { invoke: blocked("native invoke") } })
    })
    await page.addStyleTag({ content: css })
    await page.addScriptTag({ content: script })
    await waitFor(page, "composer-voice-record")
    return page
  }
  async function startRecording(page: Page) {
    await call(page, "click", "composer-voice-record")
    await waitForPhase(page, "recording")
  }

  await t.test("unmount while Stop waits for the worklet releases the microphone immediately", async () => {
    const page = await mount()
    await startRecording(page)
    await call(page, "speech")
    await call(page, "holdStop")
    await call(page, "click", "composer-voice-record")
    await waitForPhase(page, "transcribing")
    await call(page, "unmount")
    assert.equal(await call(page, "cancellations"), 1)
    await call(page, "releaseStop")
    assert.equal(await call(page, "pendingCount"), 0, "late audio cannot start transcription after unmount")
  })

  await t.test("one microphone with a menu; the menu's footer opens Settings > Voice", async () => {
    const page = await mount()
    assert.equal(await call(page, "attr", "composer-voice-record", "disabled"), null, "the microphone is disabled")
    assert.equal(await call(page, "attr", "composer-voice-record", "data-voice-destination"), "local")
    await page.getByRole("button", { name: "Dictate a message · On this computer", exact: true }).focus()
    await assertDictationTooltip(page, "On this computer")
    assert.equal(await call(page, "has", "composer-voice-menu"), true)
    await call(page, "click", "composer-voice-menu-settings")
    const state = await call<{ openedSettings: string[] }>(page, "read")
    assert.deepEqual(state.openedSettings, ["voice"], "the footer did not open Settings at Voice")
    // A click still dictates when "Hold to record" is off.
    await call(page, "click", "composer-voice-record")
    await waitForPhase(page, "recording")
  })

  await t.test("the microphone chosen in the menu is the one capture opens", async () => {
    const page = await mount()
    await startRecording(page)
    assert.equal(await call(page, "lastDeviceId"), null, "no choice: the default microphone")
    await page.keyboard.press("Escape")
    await waitForPhase(page, "idle")
    await call(page, "voice", { inputDeviceId: "usb-4f1c" })
    // The root renders on the next task; the choice is committed after it.
    await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 50)))
    await startRecording(page)
    assert.equal(await call(page, "lastDeviceId"), "usb-4f1c")
  })

  await t.test("hold to record: held it records, let go it stops; a click does nothing", async () => {
    const page = await mount()
    await call(page, "voice", { holdToRecord: true })
    await page.waitForFunction(() => (globalThis as any).__rec.attr("composer-voice-record", "data-voice-hold") === "true")
    const before = Number(await call(page, "captures"))
    await call(page, "click", "composer-voice-record")
    assert.equal(await call(page, "captures"), before, "a click started a recording in hold mode")
    assert.equal(await call(page, "attr", "composer-voice-record", "data-voice-phase"), "idle")
    // Pointer: down records, up stops and transcribes.
    await call(page, "pointer", "composer-voice-record", "pointerdown")
    await waitForPhase(page, "recording")
    await call(page, "speech")
    await call(page, "pointer", "composer-voice-record", "pointerup")
    await page.waitForFunction(() => (globalThis as any).__rec.pendingCount() === 1)
    await call(page, "resolve", "held words")
    await waitForPhase(page, "idle")
    assert.equal((await call<{ draft: string }>(page, "read")).draft, "typed half held words")
    // Keyboard: Space held records (repeats ignored), released stops.
    await call(page, "key", "composer-voice-record", "keydown", " ")
    await waitForPhase(page, "recording")
    await call(page, "key", "composer-voice-record", "keydown", " ", true)
    assert.equal(await call(page, "captures"), before + 2, "a key repeat opened a second capture")
    await call(page, "speech")
    await call(page, "key", "composer-voice-record", "keyup", " ")
    await page.waitForFunction(() => (globalThis as any).__rec.pendingCount() === 1)
    await call(page, "resolve", "and spoken")
    await waitForPhase(page, "idle")
    // Match real browser input targets across the idle and active controls.
    const heldKey = await mount()
    await call(heldKey, "voice", { holdToRecord: true })
    await heldKey.locator('[data-voice-hold="true"]').waitFor()
    await call(heldKey, "speech")
    await heldKey.evaluate(() => {
      document.addEventListener("keyup", event => {
        if (event.key === " ") (globalThis as any).__releaseTarget = (event.target as HTMLElement).tagName
      })
    })
    await heldKey.keyboard.press("Tab")
    assert.equal(await heldKey.getByTestId("composer-voice-record").evaluate(node => document.activeElement === node), true)
    await heldKey.keyboard.down("Space")
    await waitForPhase(heldKey, "recording")
    await heldKey.keyboard.up("Space")
    const keyTranscribed = await heldKey.waitForFunction(() => (globalThis as any).__rec.pendingCount() === 1, undefined, { timeout: 2_000 })
      .then(() => true, () => false)
    const keyAfterRelease = await call(heldKey, "attr", "composer-voice-record", "data-voice-phase")
    if (keyTranscribed) {
      await call(heldKey, "resolve", "held words")
      await waitForPhase(heldKey, "idle")
      assert.equal((await call<{ draft: string }>(heldKey, "read")).draft, "typed half held words")
    }

    const pending = await mount()
    await call(pending, "voice", { holdToRecord: true })
    await pending.locator('[data-voice-hold="true"]').waitFor()
    const cancelledBefore = Number(await call(pending, "cancellations"))
    await call(pending, "holdOpen")
    const bounds = await pending.getByTestId("composer-voice-record").boundingBox()
    assert.ok(bounds)
    await pending.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2)
    await pending.mouse.down()
    await waitForPhase(pending, "opening")
    await pending.waitForFunction(() => typeof (globalThis as any).__releaseOpen === "function")
    await pending.mouse.up()
    await call(pending, "releaseOpen")
    await waitForPhase(pending, "idle", 2_000).catch(() => undefined)
    const pointerAfterRelease = await call(pending, "attr", "composer-voice-record", "data-voice-phase")
    const pointerTranscriptions = await call(pending, "pendingCount")
    const lateCaptureCancelled = Number(await call(pending, "cancellations")) > cancelledBefore
    t.diagnostic(JSON.stringify({
      keyupTarget: await heldKey.evaluate(() => (globalThis as any).__releaseTarget),
      keyAfterRelease, keyTranscribed, pointerAfterRelease, pointerTranscriptions, lateCaptureCancelled,
    }))
    assert.deepEqual(
      { keyTranscribed, pointerAfterRelease, pointerTranscriptions, lateCaptureCancelled },
      { keyTranscribed: true, pointerAfterRelease: "idle", pointerTranscriptions: 0, lateCaptureCancelled: true },
      "Space release finishes the recording and pointer release while opening discards the late microphone",
    )

    const pendingKey = await mount()
    await call(pendingKey, "voice", { holdToRecord: true })
    await pendingKey.locator('[data-voice-hold="true"]').waitFor()
    const cancelledBeforeKey = Number(await call(pendingKey, "cancellations"))
    await call(pendingKey, "holdOpen")
    await pendingKey.getByTestId("composer-voice-record").focus()
    await pendingKey.keyboard.down("Space")
    await waitForPhase(pendingKey, "opening")
    await pendingKey.waitForFunction(() => typeof (globalThis as any).__releaseOpen === "function")
    await pendingKey.keyboard.up("Space")
    await waitForPhase(pendingKey, "idle")
    await call(pendingKey, "releaseOpen")
    await pendingKey.waitForFunction(expected => (globalThis as any).__rec.cancellations() === expected, cancelledBeforeKey + 1)
    assert.equal(await call(pendingKey, "pendingCount"), 0)
    assert.equal((await call<{ draft: string }>(pendingKey, "read")).draft, "typed half")
  })

  await t.test("the microphone always names where the voice goes, idle and live (V-2)", async (test) => {
    const destinations = [
      { destination: "On this computer", id: "local", engine: { kind: "local" } },
      { destination: "Groq", id: "groq", engine: { kind: "provider", providerId: "groq", endpoint: "synthetic" } },
      { destination: "OpenAI", id: "openai", engine: { kind: "provider", providerId: "openai", endpoint: "synthetic" }, engineLabel: "OpenAI" },
    ]
    const visibility: { width: number; destination: string; opening: boolean; recording: boolean }[] = []
    for (const width of [1_000, 390]) {
      const page = await mount(width)
      for (const { destination, id, engine, engineLabel } of destinations) {
        await call(page, "set", { draft: "typed half", engine, engineLabel })
        await page.locator('[data-voice-destination="' + id + '"]').waitFor()
        const recorder = page.getByTestId("composer-voice-record")
        assert.equal(await recorder.getAttribute("aria-pressed"), "false")
        await page.getByRole("button", { name: "Dictate a message · " + destination, exact: true }).focus()
        await assertDictationTooltip(page, destination)

        await call(page, "holdOpen")
        await call(page, "click", "composer-voice-record")
        await waitForPhase(page, "opening")
        const cancelButton = page.getByRole("button", { name: "Cancel voice recording", exact: true })
        assert.equal(await cancelButton.isVisible(), true)
        assert.equal(await cancelButton.evaluate(node => node.hasAttribute("data-composer-voice-cancel")), true)
        assert.equal(await page.getByTestId("composer-voice-status").textContent(), "Opening the microphone · " + destination)
        const opening = await readLiveDestination(page, destination)
        await page.waitForFunction(() => typeof (globalThis as any).__releaseOpen === "function")
        await call(page, "releaseOpen")
        await waitForPhase(page, "recording")
        assert.equal(await recorder.getAttribute("aria-pressed"), "true")
        assert.equal(
          await page.getByRole("button", { name: "Stop recording and transcribe · " + destination, exact: true }).isVisible(),
          true,
        )
        const status = page.getByTestId("composer-voice-status")
        assert.equal(await cancelButton.evaluate(node => node.hasAttribute("data-composer-voice-cancel")), true)
        assert.equal(await status.getAttribute("role"), "status")
        assert.equal(await status.getAttribute("aria-live"), "polite")
        assert.equal(await status.textContent(), "Listening · " + destination)
        const recording = await readLiveDestination(page, destination)
        visibility.push({ width, destination, opening, recording })
        for (const gone of ["composer-voice-bar", "composer-voice-destination", "composer-voice-elapsed", "composer-voice-stop", "composer-voice-discard"]) {
          assert.equal(await call(page, "has", gone), false, gone + " is drawn while dictating")
        }

        await call(page, "speech")
        await call(page, "click", "composer-voice-record")
        await page.waitForFunction(() => (globalThis as any).__rec.pendingCount() === 1)
        assert.equal(await recorder.getAttribute("data-voice-phase"), "transcribing")
        await assertTranscribingDestination(page, destination)
        assert.equal(await status.textContent(), "Transcribing · " + destination)
        await call(page, "resolve", "and the spoken rest")
        await waitForPhase(page, "idle")
        assert.equal((await call<{ draft: string }>(page, "read")).draft, "typed half and the spoken rest")
        assert.equal(await recorder.getAttribute("aria-pressed"), "false")
      }
      await startRecording(page)
      await page.keyboard.press("Escape")
      await waitForPhase(page, "idle")
      assert.equal(await call(page, "pendingCount"), 0, "Escape discards without transcribing")
    }
    test.diagnostic(JSON.stringify({ visibility }))
    assert.deepEqual(
      visibility.filter(({ opening, recording }) => !opening || !recording),
      [],
      "The exact destination remains visible during opening and recording at every supported width",
    )
  })

  await t.test("Send while recording: a failed transcription sends nothing and keeps the draft (V-9)", async () => {
    for (const width of [1_000, 390]) {
      const page = await mount(width)
      await startRecording(page)
      await call(page, "speech")
      await call(page, "send")
      await page.waitForFunction(() => (globalThis as any).__rec.pendingCount() === 1)
      await assertTranscribingDestination(page, "On this computer")
      // The cause the route names, in the app's own words ("add a key", "install the engine"), is shown as it is.
      await call(page, "reject", "Add your Groq key in Settings, under Voice, to use Groq.")
      await page.waitForFunction(() => (globalThis as any).__rec.read().outcome !== undefined)
      const state = await call<{ submits: number; outcome: string; draft: string; drafts: string[] }>(page, "read")
      assert.equal(state.outcome, "failed")
      assert.equal(state.submits, 0, "the old draft was sent without the words just spoken")
      assert.equal(state.draft, "typed half")
      assert.deepEqual(state.drafts, [])
      assert.match(String(await call(page, "text", "composer-voice-refusal")), /Add your Groq key in Settings, under Voice, to use Groq\./)
      const retryLabel = "Try again · Dictate a message · On this computer"
      await page.getByRole("button", { name: retryLabel, exact: true }).focus()
      await assertSurfaceTooltip(page, retryLabel)
    }
  })

  await t.test("a failure in words the app does not own (an engine's raw text) is said in the app's sentence", async () => {
    const page = await mount()
    await startRecording(page)
    await call(page, "speech")
    await call(page, "send")
    await page.waitForFunction(() => (globalThis as any).__rec.pendingCount() === 1)
    await call(page, "reject", "whisper_full_with_state: failed to decode (code -7)")
    await page.waitForFunction(() => (globalThis as any).__rec.read().outcome !== undefined)
    const state = await call<{ submits: number; outcome: string; draft: string }>(page, "read")
    assert.deepEqual([state.outcome, state.submits, state.draft], ["failed", 0, "typed half"])
    assert.equal(String(await call(page, "text", "composer-voice-refusal")).trim(), "Could not transcribe that recording. Try again.")
  })

  await t.test("Send while recording: an empty transcript is a refusal, not a send", async () => {
    const page = await mount()
    await startRecording(page)
    await call(page, "speech")
    await call(page, "send")
    await page.waitForFunction(() => (globalThis as any).__rec.pendingCount() === 1)
    await call(page, "resolve", "   ")
    await page.waitForFunction(() => (globalThis as any).__rec.read().outcome !== undefined)
    const state = await call<{ submits: number; outcome: string; draft: string }>(page, "read")
    assert.equal(state.outcome, "failed")
    assert.equal(state.submits, 0)
    assert.equal(state.draft, "typed half")
    assert.match(String(await call(page, "text", "composer-voice-refusal")), /No speech was detected/)
  })

  await t.test("Send while recording: silence is refused before anything is uploaded", async () => {
    const page = await mount()
    await startRecording(page)
    await call(page, "silence")
    await call(page, "send")
    await page.waitForFunction(() => (globalThis as any).__rec.read().outcome !== undefined)
    const state = await call<{ submits: number; outcome: string }>(page, "read")
    assert.equal(state.outcome, "failed")
    assert.equal(state.submits, 0)
    assert.equal(await call(page, "pendingCount"), 0, "silence reached the transcriber")
  })

  await t.test("Send while recording: the words land in the draft first, then the message is sent", async () => {
    const page = await mount()
    await startRecording(page)
    await call(page, "speech")
    await call(page, "send")
    await page.waitForFunction(() => (globalThis as any).__rec.pendingCount() === 1)
    await call(page, "resolve", "and the spoken rest")
    await page.waitForFunction(() => (globalThis as any).__rec.read().outcome !== undefined)
    const state = await call<{ submits: number; outcome: string; draft: string }>(page, "read")
    assert.equal(state.outcome, "appended")
    assert.equal(state.submits, 1)
    assert.equal(state.draft, "typed half and the spoken rest")
  })

  await t.test("setup has an action tooltip and no recording indicator", async () => {
    const page = await mount()
    await call(page, "set", { engine: { kind: "none", reason: "local-not-installed", message: "No local engine", offerLocalInstall: true } })
    const setup = page.getByTestId("composer-voice-install")
    await setup.focus()
    await assertSurfaceTooltip(page, "Set up dictation")
    assert.equal(await setup.locator("svg").count(), 2)
    assert.equal(await setup.locator("[class*=codevalanche-teal]").count(), 0)
  })

  await t.test("an unavailable microphone is absent and the menu still reaches Settings", async () => {
    const page = await mount()
    await call(page, "set", {
      engine: { kind: "none", reason: "local-not-installed", message: "Add your Groq key in Settings, under Voice, to use Groq.", offerLocalInstall: false },
    })
    await page.waitForFunction(() => !(globalThis as any).__rec.has("composer-voice-record"), undefined, { timeout: 1_000 })
    assert.equal(await call(page, "has", "composer-voice-record-hover"), false)
    assert.equal(await call(page, "has", "composer-voice-install"), false, "a missing key is not an engine download")
    await call(page, "click", "composer-voice-menu-settings")
    assert.deepEqual((await call<{ openedSettings: string[] }>(page, "read")).openedSettings, ["voice"])
  })
})
