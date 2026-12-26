/**
 * What voice mode LOOKS like: the visible state machine, and the honest
 * refusals.
 *
 * A hands-free mode is unusable if the user cannot tell whether it is
 * listening, working, or about to talk over them — they end up saying "hello?"
 * at the laptop to find out. So the five phases the reducer owns must reach the
 * screen as five distinguishable things, and each way of having no voice or no
 * engine must produce its own sentence rather than a dead control.
 *
 * The component is rendered through the transpile-and-require harness this
 * repository already uses for component rendering
 * (`tests/components/agent-working-mark.test.mts`). Radix and Lucide are
 * stubbed — they draw, they do not decide. The localization runtime is stubbed
 * OVER THE REAL ENGLISH BUNDLE (see LOCALIZATION_STUB below and the note there
 * on why the canonical runtime cannot be loaded in this harness), so a key
 * added to the component but not to the bundle still fails here rather than
 * shipping as `studio.remaining.voiceMode.listening` in the composer.
 */

import assert from "node:assert/strict"
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { createRequire } from "node:module"
import path from "node:path"
import test from "node:test"
import vm from "node:vm"

import { createElement, type ReactNode } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import ts from "typescript"

import { CODEVALANCHE_STUDIO_MESSAGES_EN } from "../../lib/localization/bundles/enStudio.ts"
import { CODEVALANCHE_SETTINGS_MESSAGES_EN } from "../../lib/localization/bundles/enSettings.ts"
import type { CodevalancheVoiceModeSurface } from "../../app/studio/_components/useCodevalancheVoiceMode.ts"

const nodeRequire = createRequire(import.meta.url)
const REPO_ROOT = path.join(import.meta.dirname, "..", "..")
const PREFERENCES_PATH = path.join(
  REPO_ROOT,
  "app",
  "studio",
  "_components",
  "codevalancheVoiceModePreferences.ts",
)
const COMPONENT_PATH = path.join(
  REPO_ROOT,
  "app",
  "studio",
  "_components",
  "CodevalancheComposerVoiceMode.tsx",
)

/** Radix and Lucide draw; they make no decision this file is testing. */
function passThrough(tag: string) {
  return (props: Record<string, unknown>) => {
    const { children, asChild, ...rest } = props as { children?: ReactNode; asChild?: boolean }
    if (asChild) return children ?? null
    return createElement(tag, sanitize(rest), children ?? null)
  }
}

/** Drops props the DOM would warn about, keeping the ones under test. */
function sanitize(props: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(props)) {
    if (typeof value === "function") continue
    if (key === "align" || key === "onSelect" || key === "onOpenChange" || key === "open") continue
    out[key] = value
  }
  return out
}

const DROPDOWN_STUB = {
  DropdownMenu: passThrough("div"),
  DropdownMenuTrigger: passThrough("span"),
  // The panel is rendered inline rather than in a portal so its controls are
  // in the markup this test reads.
  DropdownMenuContent: passThrough("div"),
  DropdownMenuLabel: passThrough("div"),
  DropdownMenuItem: passThrough("div"),
  DropdownMenuSeparator: passThrough("hr"),
}

/**
 * The translator, over the REAL English bundle. The canonical runtime
 * (`lib/localization/codevalancheStudioLocalization.ts`) pulls in all seventeen
 * bundles and makes `ts.transpileModule` fail with "Debug Failure. Output
 * generation failed", leaving a half-loaded module in the cache and a confusing
 * TDZ error at the call site — so it is stubbed. The evidence that matters is
 * preserved: a key the component uses and the bundle lacks renders as the raw
 * key, and every assertion below is on a finished English sentence.
 */
const LOCALIZATION_STUB = {
  translateCodevalancheStudio: (key: string) => {
    const message = (CODEVALANCHE_STUDIO_MESSAGES_EN as Record<string, string>)[key]
    localizationPassThroughs += 1
    return message ?? key
  },
}
const SETTINGS_LOCALIZATION_STUB = {
  translateCodevalancheSettings: (key: string) => {
    const message = (CODEVALANCHE_SETTINGS_MESSAGES_EN as Record<string, string>)[key]
    localizationPassThroughs += 1
    return message ?? key
  },
}

const LUCIDE_STUB = new Proxy(
  {},
  {
    get: (_target, _name: string) => passThrough("svg"),
  },
)

const moduleCache = new Map<string, Record<string, unknown>>()
/** Counts translations served from the real bundle. */
let localizationPassThroughs = 0
/** Toasts the component asked for. */
const shownToasts: unknown[] = []
function loadModule(absolutePath: string): Record<string, unknown> {
  if (!existsSync(absolutePath)) {
    absolutePath = [absolutePath + ".tsx", absolutePath + ".ts"].find(existsSync) ?? absolutePath
  }
  if (absolutePath.endsWith(".json")) return nodeRequire(absolutePath)
  const cached = moduleCache.get(absolutePath)
  if (cached !== undefined) return cached

  const compiled = ts.transpileModule(readFileSync(absolutePath, "utf8"), {
    compilerOptions: {
      esModuleInterop: true,
      jsx: ts.JsxEmit.ReactJSX,
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
    fileName: absolutePath,
  }).outputText

  const record = { exports: {} as Record<string, unknown> }
  moduleCache.set(absolutePath, record.exports)

  const runtimeRequire = (specifier: string): unknown => {
    if (specifier === "react" || specifier === "react/jsx-runtime" || specifier === "react-dom"
      || specifier === "next/link" || specifier === "next/navigation") {
      return nodeRequire(specifier)
    }
    if (["@radix-ui/react-slot", "@radix-ui/react-compose-refs", "class-variance-authority", "clsx", "tailwind-merge", "zod"].includes(specifier)) return nodeRequire(specifier)
    if (specifier === "lucide-react" || specifier.endsWith("/icons")) return LUCIDE_STUB
    if (specifier === "@/components/ui/dropdown-menu") return DROPDOWN_STUB
    // A page named in a message is its own link, with the project's results behind it; no words here name one.
    if (specifier.includes("/CodevalancheStudioPageLink")) return { CodevalancheStudioPageLink: passThrough("a") }
    // The tooltip draws (Radix); the toast is the shell's. Neither decides anything here.
    if (specifier === "@/components/ui/tooltip") return { SimpleTooltip: (props: { children?: ReactNode }) => props.children ?? null }
    if (specifier === "@/components/ui/toast") return { showToast: (input: unknown) => { shownToasts.push(input) } }
    if (specifier.includes("codevalancheStudioLocalization")) return LOCALIZATION_STUB
    if (specifier.includes("codevalancheSettingsLocalization")) return SETTINGS_LOCALIZATION_STUB
    // The settings writer behind "continue with the Windows voice" talks to the desktop
    // settings store; the first-start tests pass their own seam instead.
    if (specifier.includes("useCodevalancheDesktopVoicePreferences")) return { saveCodevalancheDesktopVoicePatch: async () => true }
    if (specifier.startsWith("@/")) return loadModule(path.join(REPO_ROOT, specifier.slice(2)))
    if (!specifier.startsWith(".")) {
      throw new Error(`Unmocked voice-mode dependency: ${specifier}`)
    }
    return loadModule(path.resolve(path.dirname(absolutePath), specifier))
  }

  new Function("require", "module", "exports", compiled)(runtimeRequire, record, record.exports)
  return record.exports
}

const SLOT_PATH = path.join(REPO_ROOT, "app", "studio", "_components", "codevalancheVoiceModeSlot.ts")
const SEND_SLOT_PATH = path.join(REPO_ROOT, "app", "studio", "_components", "CodevalancheComposerVoiceSendSlot.tsx")

/** The send slot drawn from a published snapshot (voice mode publishes it in an effect, which this renderer does not run). */
function sendSlot(overrides: Record<string, unknown>, hasContent: boolean): string {
  const { CodevalancheComposerVoiceSendSlot } = loadModule(SEND_SLOT_PATH) as { CodevalancheComposerVoiceSendSlot: (props: Record<string, unknown>) => ReactNode }
  const slot = {
    running: false, mood: "off", paused: false, start: () => {}, stop: () => {}, readLevel: () => null,
    shortcutLabel: "Ctrl+Shift+Space", stopTitle: "Stop voice mode · Ctrl+Shift+Space", noticeId: null, setTyping: () => {}, isSpoken: () => false,
    ...overrides,
  }
  return renderToStaticMarkup(createElement(CodevalancheComposerVoiceSendSlot, { slot, hasContent }))
}

function component(): (props: Record<string, unknown>) => unknown {
  return loadModule(COMPONENT_PATH).CodevalancheComposerVoiceMode as (
    props: Record<string, unknown>,
  ) => unknown
}

function defaults(): { turnEndSilenceMs: number; rate: number; voiceURI: string | null; muted: boolean; bargeIn: boolean } {
  return loadModule(PREFERENCES_PATH).CODEVALANCHE_VOICE_MODE_DEFAULT_PREFERENCES as ReturnType<typeof defaults>
}

function surface(overrides: Partial<CodevalancheVoiceModeSurface> = {}): CodevalancheVoiceModeSurface {
  return {
    active: true,
    phase: "listening",
    refusal: null,
    level: 0,
    speechAvailability: {
      kind: "available",
      voices: [
        { voiceURI: "aria", name: "Microsoft Aria", lang: "en-US", localService: true, isDefault: true },
        { voiceURI: "andrei", name: "Microsoft Andrei", lang: "ro-RO", localService: true, isDefault: false },
      ],
    },
    voices: [
      { voiceURI: "aria", name: "Microsoft Aria", lang: "en-US", localService: true, isDefault: true },
      { voiceURI: "andrei", name: "Microsoft Andrei", lang: "ro-RO", localService: true, isDefault: false },
    ],
    preferences: defaults(),
    blocked: null,
    toggle: () => {},
    stop: () => {},
    updatePreferences: () => {},
    ...overrides,
  }
}

function render(overrides: Partial<CodevalancheVoiceModeSurface> = {}, props: Record<string, unknown> = {}): string {
  return renderToStaticMarkup(
    createElement(component(), {
      hasSelectedWorkspace: true,
      engine: { kind: "local" },
      isRunningAgent: false,
      newestReply: null,
      transcribe: async () => ({ text: "", detectedLanguage: null, engine: "local" }),
      onSend: () => {},
      surface: surface(overrides),
      // Keeps the hook that runs alongside the injected surface away from any
      // real microphone or speech engine.
      seams: { scope: {} },
      ...props,
    }),
  )
}

// ── the way in ────────────────────────────────────────────────────────

/**
 * A stand-in for the dictation microphone the composer draws while voice
 * mode is idle: it renders exactly what it was handed, so a case can read
 * the start path, the shortcut label and the notice link off the markup.
 */
function idleMicrophone(controls: { start: () => void; shortcutLabel: string | null; noticeId: string | null }) {
  return createElement(
    "button",
    {
      type: "button",
      "data-testid": "idle-microphone",
      "data-shortcut": controls.shortcutLabel ?? "none",
      "data-start": typeof controls.start,
      "aria-describedby": controls.noticeId ?? undefined,
    },
    "mic",
  )
}

// CHANGED ON PURPOSE (owner-approved composer redesign, 9 Nov 2026, mockup
// https://claude.ai/artifact/UVJW7Cp9JxcZpLutDcKPMn): "Talk hands-free" left the
// microphone's menu. Voice mode starts from the round button in the composer's
// send slot (drawn from codevalancheVoiceModeSlot.ts); the microphone is handed
// no start, but still the live shortcut and the notice link.
test("idle voice mode hands the microphone no start and draws only its unlit light", () => {
  const markup = render({ active: false, phase: "idle" }, { renderIdle: idleMicrophone })
  assert.doesNotMatch(markup, /composer-voice-mode-toggle/, "a second voice icon is back beside the microphone")
  assert.match(markup, /data-testid="idle-microphone"/)
  assert.match(markup, /data-shortcut="Ctrl\+Shift\+Space"/)
  assert.match(markup, /data-start="object"/, "the microphone menu still offers voice mode")
  assert.doesNotMatch(markup, /composer-voice-mode-bar/)
  // Without a microphone to draw, idle voice mode draws only its light, unlit (after the hidden mark that tells
  // the shortcut which composer this is, `codevalancheVoiceModeOneAtATime.ts`).
  const bare = render({ active: false, phase: "idle" })
  assert.match(bare, /^<span hidden="" data-codevalanche-voice-dock-anchor=""><\/span><div aria-hidden="true" data-testid="voice-glow" data-mood="off"/)
  assert.doesNotMatch(bare, /<button/)
})

// ── the visible state machine ─────────────────────────────────────────

// CHANGED ON PURPOSE (owner-approved composer redesign, 9 Nov 2026, mockup
// https://claude.ai/artifact/UVJW7Cp9JxcZpLutDcKPMn): the dock's phase word is
// gone. Each phase reaches the light behind the composer as its own mood, and
// the composer's placeholder says it in words.
test("each phase reaches the light as its own mood, and the placeholder says it in words", () => {
  const cases = [
    ["listening", { phase: "listening" }],
    ["thinking", { phase: "thinking", hearing: false }],
    ["speaking", { phase: "speaking" }],
    ["starting", { active: false, starting: true, phase: "idle" }],
  ] as const
  for (const [mood, overrides] of cases) {
    assert.match(render(overrides as Partial<CodevalancheVoiceModeSurface>), new RegExp(`data-testid="voice-glow" data-mood="${mood}"`), mood)
  }
  // Words still being transcribed are still the person's turn, and so is talking over the agent's work.
  assert.match(render({ phase: "transcribing" }), /data-mood="listening"/)
  assert.match(render({ phase: "thinking", hearing: true }), /data-mood="listening"/)
  const slot = loadModule(SLOT_PATH) as { resolveCodevalancheVoiceModePlaceholderKey: (slot: unknown) => string | null }
  const words = (["starting", "listening", "thinking", "speaking"] as const).map(mood =>
    LOCALIZATION_STUB.translateCodevalancheStudio(slot.resolveCodevalancheVoiceModePlaceholderKey({ running: true, mood, paused: false })!))
  assert.deepEqual(words, ["Starting microphone…", "Listening…", "Thinking…", "Agent is speaking…"])
  assert.equal(LOCALIZATION_STUB.translateCodevalancheStudio(slot.resolveCodevalancheVoiceModePlaceholderKey({ running: true, mood: "listening", paused: true })!), "Microphone off")
  assert.equal(slot.resolveCodevalancheVoiceModePlaceholderKey({ running: true, mood: "typing", paused: true }), "studio.remaining.voiceMode.ui.placeholderListening")
  assert.equal(slot.resolveCodevalancheVoiceModePlaceholderKey({ running: false, mood: "off", paused: false }), null)
  assert.ok(localizationPassThroughs > 0, "the localization module was never loaded")
})

test("opening the microphone has a truthful status and remains stoppable", () => {
  assert.match(render({ active: false, starting: true, phase: "idle" }), /data-mood="starting"/)
  const markup = sendSlot({ running: true, mood: "starting" }, false)
  assert.match(markup, /data-testid="voice-live-control" data-face="stop" data-mood="starting"/)
  assert.match(markup, /aria-label="Stop voice mode · Ctrl\+Shift\+Space"/)
  assert.match(markup, />Stop<\/span>/)
})

// CHANGED ON PURPOSE (owner-approved composer redesign, 9 Nov 2026, mockup
// https://claude.ai/artifact/UVJW7Cp9JxcZpLutDcKPMn): the phase word was the live
// region; with it gone, what is announced is the notice above the composer.
test("the notice above the composer is a live region, announced once rather than polled", () => {
  const markup = render({ phase: "thinking", refusal: "self-echo" })
  assert.match(markup, /data-testid="composer-voice-mode-notice" role="status" aria-live="polite"/)
  // Nothing to say: nothing above the composer at all.
  assert.doesNotMatch(render({ phase: "thinking" }), /composer-voice-mode-bar/)
})

// CHANGED ON PURPOSE (owner-approved composer redesign, 9 Nov 2026, mockup
// https://claude.ai/artifact/UVJW7Cp9JxcZpLutDcKPMn): the sphere became the light
// behind the composer. It follows the measured level (the microphone's while
// listening, the reply's while speaking), is hidden from the reader and holds
// still under reduced motion.
test("the light is the level, hidden from the reader, still under reduced motion", () => {
  const markup = render({ phase: "listening", level: 0.2 })
  assert.doesNotMatch(markup, /composer-voice-mode-meter|composer-voice-mode-sphere/, "the old meter or sphere is back")
  assert.match(markup, /<div aria-hidden="true" data-testid="voice-glow" data-mood="listening"/)
  const glow = markup.slice(markup.indexOf('data-testid="voice-glow"'))
  assert.doesNotMatch(glow.slice(0, glow.indexOf("</div>")), /<svg/, "an icon is drawn in the light")
  const css = readFileSync(path.join(REPO_ROOT, "app", "styles", "ui-library.css"), "utf8")
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)[^@]*\.cv-voice-glow-blob/, "reduced motion no longer stills the light")
  assert.match(css, /\.cv-voice-glow \{[^}]*transition: opacity 0\.6s/, "stopping no longer fades the light over 0.6 s")
  const source = readFileSync(path.join(REPO_ROOT, "components", "ui", "voice-live.tsx"), "utf8")
  assert.match(source, /prefers-reduced-motion: reduce/)
})

// CHANGED ON PURPOSE (owner-approved composer redesign, 9 Nov 2026, mockup
// https://claude.ai/artifact/UVJW7Cp9JxcZpLutDcKPMn): the dock's microphone
// button is gone. The microphone pauses by itself while the person types during
// voice mode (so it does not hear the keys) and listens again once the text is
// sent or cleared; a microphone the person turned off stays off.
test("typing pauses the microphone; sending or clearing resumes it; a microphone turned off stays off", () => {
  let paused = false, toggles = 0, typing = false
  const voice = { active: true, starting: false, get paused() { return paused }, togglePause: () => { toggles += 1; paused = !paused } }
  // Since 9 Nov 2026 typing is one of two reasons the microphone is held (the other: a dictation recording in
  // another composer); `syncHold` applies whichever holds.
  const holdRef = { current: { typing: false, dictation: false } }
  const syncHold = voiceModeCallback("syncHold", { voiceRef: { current: voice }, pausedByHoldRef: { current: false }, holdRef })
  const setTyping = voiceModeCallback("setTyping", {
    setTypingState: (next: unknown) => { typing = typeof next === "function" ? (next as (value: boolean) => boolean)(typing) : next as boolean },
    holdRef,
    syncHold,
  })
  setTyping(true)
  assert.equal(paused, true); assert.equal(typing, true); assert.equal(toggles, 1)
  setTyping(true)
  assert.equal(toggles, 1, "a second keystroke toggled again")
  setTyping(false)
  assert.equal(paused, false, "sending or clearing did not resume the microphone"); assert.equal(toggles, 2)
  // Turned off by the person before typing: typing and clearing leave it off.
  paused = true
  setTyping(true); setTyping(false)
  assert.equal(paused, true); assert.equal(toggles, 2)
  // Held for two reasons at once: it listens again only when both are over.
  paused = false
  holdRef.current.dictation = true; syncHold()
  setTyping(true)
  assert.equal(paused, true); assert.equal(toggles, 3, "a second reason toggled the microphone back on")
  setTyping(false)
  assert.equal(paused, true, "the dictation in the other composer is still recording")
  holdRef.current.dictation = false; syncHold()
  assert.equal(paused, false); assert.equal(toggles, 4)
})

// ── honest degradation ────────────────────────────────────────────────

test("no speech voice is a sentence, not a broken button: listening keeps working", () => {
  const markup = render({ speechAvailability: { kind: "no-voices" } })
  assert.match(markup, /No speech voice is installed, so replies stay on screen\./)
  // Still listening; the mode did not shut itself down over a missing voice.
  assert.match(markup, /data-mood="listening"/)
})

test("a machine with no speech engine at all says so in the same place", () => {
  const markup = render({ speechAvailability: { kind: "unsupported" } })
  assert.match(markup, /No speech voice is installed, so replies stay on screen\./)
})

test("a failed spoken reply shows a localized alert while listening stays available", () => {
  const markup = render({ phase: "listening", speechFailed: true })
  assert.match(markup, /data-testid="composer-voice-mode-notice"[^>]*role="alert"[^>]*aria-live="assertive"/)
  assert.match(markup, /Could not read this reply aloud\. Check the selected voice in Settings &gt; Voice\./)
  assert.match(markup, /data-mood="listening"/)
  assert.doesNotMatch(markup, /settings\.voice\.naturalSpeechFailed/)
})

// Robotic voice fix (9 Nov 2026): when the natural voice fails twice and the
// Windows voice reads the rest, that is said, never silent.
// Owner, 11 Nov 2026: only the quality voice. No other voice reads a reply the natural voice cannot, so the
// notice "the Windows voice read the rest" is gone; a reply in a language it does not speak says so instead.
test("a reply in a language the natural voice does not speak is said on screen, and no Windows voice is mentioned", () => {
  const markup = render({ phase: "listening", speechLanguageUnread: true })
  assert.match(markup, /data-testid="composer-voice-mode-notice" role="status"[^>]*>The natural voice doesn&#x27;t speak this language yet, so this reply stays on screen\.</)
  assert.doesNotMatch(render({ phase: "listening" }), /doesn&#x27;t speak this language/)
  assert.doesNotMatch(markup, /Windows/)
})

// Owner, 11 Nov 2026: "if other people are talking in the background, they should not get mixed in". When a voice
// that is not the person's was left out, the line says so and offers the ways back: "That was my voice" (second
// review, 11 Nov 2026: "there must be a way to be learned again") and "Listen to all voices".
test("another voice left out is said on screen, with 'That was my voice' and 'Listen to all voices' beside it", () => {
  const markup = render({ phase: "listening", refusal: "other-voice", listenToAllVoices: () => {}, relearnOwnVoice: () => {} })
  const mine = markup.match(/<button[^>]*data-testid="composer-voice-mode-that-was-my-voice"[^>]*>([^<]+)</)
  assert.equal(mine?.[1], "That was my voice")
  assert.match(mine![0], /focus-visible:ring-\[var\(--codevalanche-teal\)\]/)
  assert.ok(markup.indexOf("composer-voice-mode-that-was-my-voice") < markup.indexOf("composer-voice-mode-listen-to-all"), "the precise correction comes first")
  assert.doesNotMatch(render({ phase: "listening", refusal: "other-voice", listenToAllVoices: () => {} }), /composer-voice-mode-that-was-my-voice/, "no dead button")
  assert.doesNotMatch(render({ phase: "listening", relearnOwnVoice: () => {} }), /composer-voice-mode-that-was-my-voice/)
  assert.doesNotMatch(render({ refusal: "other-voice", relearnOwnVoice: () => {}, deliveryFailed: true, retryPending: () => {} }), /composer-voice-mode-that-was-my-voice/)
  assert.match(markup, /data-testid="composer-voice-mode-notice" role="status"[^>]*>That was another voice in the room, so I left it out\.</)
  const button = markup.match(/<button[^>]*data-testid="composer-voice-mode-listen-to-all"[^>]*>([^<]+)</)
  assert.equal(button?.[1], "Listen to all voices")
  assert.match(button![0], /focus-visible:ring-\[var\(--codevalanche-teal\)\]/)
  // A surface without the way back draws no dead button; without the refusal there is neither line nor button.
  assert.doesNotMatch(render({ phase: "listening", refusal: "other-voice" }), /composer-voice-mode-listen-to-all/)
  assert.doesNotMatch(render({ phase: "listening", listenToAllVoices: () => {} }), /another voice|composer-voice-mode-listen-to-all/)
  // A message that could not be delivered comes first: its retry is the one action on the line.
  assert.doesNotMatch(render({ refusal: "other-voice", listenToAllVoices: () => {}, deliveryFailed: true, retryPending: () => {} }), /composer-voice-mode-listen-to-all/)
})

test("while the voice list is still arriving nothing is claimed", () => {
  const markup = render({ speechAvailability: { kind: "checking" } })
  assert.doesNotMatch(markup, /No speech voice is installed/)
})

// CHANGED ON PURPOSE (owner, 9 Nov 2026): "That was too short to send." was
// drawn over the light while he was listening. A cough or a breath is not an
// error in a hands-free conversation: "too short" and "not heard" stay quiet.
test("refusals that need the person say so in their own sentence; a cough or a breath stays quiet", () => {
  const sentences = new Set<string>()
  for (const refusal of ["transcription-failed", "self-echo"] as const) {
    const markup = render({ refusal })
    const notice = markup.match(/data-testid="composer-voice-mode-notice"[^>]*>([^<]+)</)?.[1]
    assert.ok(notice, `${refusal} produced no visible notice`)
    assert.doesNotMatch(notice, /voiceMode/, `${refusal} rendered a raw locale key`)
    sentences.add(notice)
  }
  assert.equal(sentences.size, 2, "the two refusals must read as two different sentences")
  for (const refusal of ["too-short", "empty-transcript"] as const) {
    assert.doesNotMatch(render({ refusal }), /composer-voice-mode-notice/, `${refusal} is drawn over the light`)
  }
})

// Owner, 9 Nov 2026: the microphone and its menu disappeared while voice mode
// ran. They stay in place in every state; the microphone then turns listening
// off and on.
test("running voice mode keeps the microphone in place and hands it the pause", () => {
  const toggles: string[] = []
  const seen: Array<{ paused: boolean } | undefined> = []
  const microphone = (controls: { voiceMode?: { paused: boolean; togglePause(): void } }) => {
    seen.push(controls.voiceMode)
    controls.voiceMode?.togglePause()
    return createElement("button", { type: "button", "data-testid": "idle-microphone", "data-paused": String(controls.voiceMode?.paused) }, "mic")
  }
  for (const paused of [false, true]) {
    const markup = render({ phase: "listening", paused, togglePause: () => { toggles.push(paused ? "on" : "off") } }, { renderIdle: microphone })
    assert.match(markup, /data-testid="idle-microphone"/, "the microphone left while voice mode runs")
    assert.match(markup, new RegExp(`data-paused="${paused}"`))
  }
  assert.deepEqual(toggles, ["off", "on"])
  assert.deepEqual(render({ active: false, phase: "idle" }, { renderIdle: microphone }).match(/data-paused="undefined"/)?.length, 1, "idle: the microphone dictates as usual")
})

// Owner, 9 Nov 2026: no "Voice mode stopped" toast; the send slot going back to Send says it.
test("stopping voice mode shows no toast", () => {
  const source = readFileSync(COMPONENT_PATH, "utf8")
  assert.doesNotMatch(source, /voiceMode\.ui\.stopped|showToast/)
  const locales = path.join(REPO_ROOT, "lib", "localization")
  const keys = [
    "codevalancheStudioLocaleKeys.ts",
    "codevalancheStudioCoordinatorLocaleKeys.ts",
    ...["studioLocaleKeys", "coordinatorLocaleKeys"].flatMap(dir =>
      readdirSync(path.join(locales, dir)).filter(file => file.endsWith(".ts")).map(file => path.join(dir, file))),
  ].map(file => readFileSync(path.join(locales, file), "utf8")).join("\n")
  assert.doesNotMatch(keys, /voiceMode\.ui\.stopped/)
})

/*
 * THE STATE THE PRODUCT CAN ACTUALLY BE IN. Every path in the hook that sets
 * `blocked` runs `stop()` first (start's catch, onFailure, onDurationExceeded)
 * or never starts at all (toggle's no-engine / no-workspace branches), so
 * `blocked` is only ever read while the control is INACTIVE. These three tests
 * asked for { active: true, phase: "listening", blocked } — a combination the
 * machine never produces — and so were green while the shipped control said
 * nothing. They now ask for the reachable state.
 */

test("a microphone that will not open is reported, not swallowed", () => {
  const markup = render({ active: false, phase: "idle", blocked: "capture-failed" }, { renderIdle: idleMicrophone })
  assert.match(markup, /The microphone could not be opened\./)
  // Beside the microphone the user just used (it was voice mode's own toggle
  // until 2026-09-23), not in a strip that is not there.
  assert.match(markup, /data-testid="idle-microphone"/)
  assert.match(markup, /data-testid="composer-voice-mode-notice"/)
})

test("the idle microphone gives the specific reason when permission, a device or a connection is missing", () => {
  const cases = [
    ["permission-denied", "Microphone access was blocked."],
    ["no-input-device", "No microphone was found."],
    ["microphone-disconnected", "The microphone was disconnected."],
  ] as const
  for (const [blocked, words] of cases) {
    const markup = render({ active: false, phase: "idle", blocked }, { renderIdle: idleMicrophone })
    assert.ok(markup.includes(words), blocked)
    assert.match(markup, /data-testid="composer-voice-mode-notice"/)
  }
})

test("no whisper engine points at Settings > Voice rather than opening a microphone", () => {
  const markup = render({ active: false, phase: "idle", blocked: "no-engine" })
  assert.match(markup, /Set it up in Settings, under Voice\./)
})

test("nowhere to send the voice is said in the engine's own words, for every destination (V-6)", () => {
  // The old sentence said voice mode "needs the speech engine on this
  // machine", which was false for a user who chose Groq or OpenAI.
  const generic = render({ active: false, phase: "idle", blocked: "no-engine" })
  assert.doesNotMatch(generic, /needs the speech engine on this machine/)
  assert.match(generic, /a speech engine on this computer or your own cloud key/)
  const groq = render(
    { active: false, phase: "idle", blocked: "no-engine" },
    { engine: { kind: "none", reason: "local-not-installed", message: "Add your Groq key in Settings, under Voice, to use Groq.", offerLocalInstall: false } },
  )
  assert.match(groq, /Add your Groq key in Settings, under Voice, to use Groq\./)
})

test("pressing the toggle with no project selected says so instead of nothing", () => {
  const markup = render({ active: false, phase: "idle", blocked: "no-workspace" })
  const notice = markup.match(/data-testid="composer-voice-mode-notice"[^>]*>([^<]+)</)?.[1]
  assert.ok(notice, "no-workspace produced no visible notice")
  assert.doesNotMatch(notice, /voiceMode/, "no-workspace rendered a raw locale key")
  assert.match(markup, /Select a project first, then voice mode can start\./)
})

test("the three blockers read as three different sentences, and the notice is announced", () => {
  const sentences = new Set<string>()
  for (const blocked of ["capture-failed", "no-engine", "no-workspace"] as const) {
    // The describedby link is now on the microphone (the only way in since
    // 2026-09-23), which receives the notice id from voice mode.
    const markup = render({ active: false, phase: "idle", blocked }, { renderIdle: idleMicrophone })
    const notice = markup.match(/data-testid="composer-voice-mode-notice"[^>]*>([^<]+)</)?.[1]
    assert.ok(notice, `${blocked} produced no visible notice`)
    sentences.add(notice)
    // A blocker appearing after a click has to be spoken, not just drawn.
    assert.match(markup, /role="status"[^>]*aria-live="polite"/)
    assert.match(markup, /aria-describedby="[^"]+"/)
  }
  assert.equal(sentences.size, 3, `blocker sentences: ${[...sentences].join(" | ")}`)
})

test("an idle control with nothing wrong stays quiet", () => {
  const markup = render({ active: false, phase: "idle", speechAvailability: { kind: "no-voices" } })
  // "No Windows voice" is about reading replies aloud. Before the first reply
  // it is noise beside a button the user has not pressed.
  assert.doesNotMatch(markup, /composer-voice-mode-notice/)
  assert.doesNotMatch(markup, /composer-voice-mode-idle/)
})

// ── the chord ─────────────────────────────────────────────────────────

// CHANGED ON PURPOSE (audit V-1, 2026-09-23). This case pinned Ctrl+Shift+V
// on a document listener — which cancelled "paste as plain text" in every
// text field and paste in the terminal. The chord is now the keyboard
// registry's `voice-mode` row (Ctrl+Shift+Space), decided by the one keymap
// matcher, so it can be changed and the paste chords are left alone.
test("the chord is Ctrl+Shift+Space from the keymap; paste keeps Ctrl+Shift+V and the terminal keeps its keys", () => {
  const shortcut = loadModule(path.join(REPO_ROOT, "app", "studio", "_components", "codevalancheVoiceModeShortcut.ts")) as {
    resolveCodevalancheVoiceModeShortcut: (event: Record<string, unknown>, keymap?: unknown, platform?: string, context?: unknown) => boolean
    formatCodevalancheVoiceModeShortcut: (keymap?: unknown, platform?: string) => string | null
  }
  const matches = shortcut.resolveCodevalancheVoiceModeShortcut
  const chord = { ctrlKey: true, shiftKey: true, altKey: false, metaKey: false, key: " " }
  assert.equal(matches(chord, {}, "other"), true)
  assert.equal(matches({ ...chord, key: "Spacebar" }, {}, "other"), true)
  assert.equal(matches({ ...chord, shiftKey: false }, {}, "other"), false)
  assert.equal(matches({ ...chord, ctrlKey: false }, {}, "other"), false)
  assert.equal(matches({ ...chord, altKey: true }, {}, "other"), false)
  // Paste, and paste as plain text, are not voice mode any more.
  assert.equal(matches({ ...chord, key: "V" }, {}, "other"), false)
  assert.equal(matches({ ...chord, key: "v" }, {}, "other"), false)
  assert.equal(matches({ ...chord, shiftKey: false, key: "v" }, {}, "other"), false)
  // A focused terminal sends every chord to the shell.
  const terminal = { composerFocus: false, terminalFocus: true, sidePanelOpen: false, paletteOpen: false }
  assert.equal(matches(chord, {}, "other", terminal), false)
  // macOS: Command+Shift+Space.
  assert.equal(matches({ ...chord, ctrlKey: false, metaKey: true }, {}, "mac"), true)
  assert.equal(shortcut.formatCodevalancheVoiceModeShortcut({}, "other"), "Ctrl+Shift+Space")
  // A rebind through the keymap moves the chord, and the old one stops working.
  const rebound = { "voice-mode": { chord: { key: "M", modifiers: ["mod", "alt"] }, condition: null } }
  assert.equal(matches({ ctrlKey: true, altKey: true, shiftKey: false, metaKey: false, key: "m" }, rebound, "other"), true)
  assert.equal(matches(chord, rebound, "other"), false)
  assert.equal(shortcut.formatCodevalancheVoiceModeShortcut(rebound, "other"), "Ctrl+Alt+M")
  // A removed shortcut runs nothing and prints nothing.
  const removed = { "voice-mode": { chord: null, condition: null } }
  assert.equal(matches(chord, removed, "other"), false)
  assert.equal(shortcut.formatCodevalancheVoiceModeShortcut(removed, "other"), null)
})

test("the chord stands down while a dictation is recording, and no longer hard-codes a key", () => {
  // A SOURCE assertion, stated as such: the document-level effect does not run
  // under this renderer. Before 2026-09-23 the composer unmounted voice mode
  // during a recording; it now stays mounted (it draws the microphone), so the
  // chord itself must yield to a live dictation.
  // Since 9 Nov 2026 it yields to a dictation in ANY composer on screen and to a voice conversation running in
  // another one; `tests/voice/codevalanche-voice-one-at-a-time-mounted.test.mts` presses the chord for real.
  const source = readFileSync(COMPONENT_PATH, "utf8")
  assert.match(source, /if \(!activeRef\.current && \(dictatingRef\.current \|\| heldElsewhereRef\.current \|\| !handsFreeSupportedRef\.current\)\) return/)
  assert.match(source, /const dictating = props\.dictating === true \|\| dictationRecording/)
  assert.match(source, /if \(heldElsewhere \|\| dictatingRef\.current\) return/, "the button starts voice mode over a dictation")
  assert.match(source, /resolveCodevalancheVoiceModeShortcut\(event, keymapRef\.current, platform, context\)/)
  assert.doesNotMatch(source, /key\.toLowerCase\(\) !== "v"/, "a hard-coded V is back")
})

test("the chord and the button are ONE path, so the chord cannot bypass Settings > Voice", () => {
  // A SOURCE assertion, stated as such: this tree has no jsdom or test
  // renderer, so the document-level effect never runs here. What it pins is
  // exactly the defect that shipped — the ref held `voice.toggle`, the raw
  // hook toggle, while `handleToggle` is the only place the "no whisper
  // engine, open Settings instead" branch lives. On such a machine the button
  // opened Settings and the chord did nothing at all.
  const source = readFileSync(COMPONENT_PATH, "utf8")
  assert.match(source, /const toggleRef = useRef\(handleToggle\)/)
  assert.match(source, /toggleRef\.current = handleToggle/)
  assert.doesNotMatch(source, /toggleRef\.current = voice\.toggle/)
  // And the raw hook toggle is CALLED from one place only: handleToggle.
  assert.equal((source.match(/voice\.toggle\(\)/g) ?? []).length, 1, source.match(/voice\.toggle\(\)/g)?.join(" "))
})

// ── the controls ──────────────────────────────────────────────────────

// CHANGED ON PURPOSE (owner-approved voice dock, 23 Oct 2026). The strip's
// gear went with the strip: the dock is the sphere and two lines, and Settings
// > Voice is reached from Settings (and from "no engine", below). The pause is
// back as the sphere itself — the only control on the dock — so it left the
// retired list.
test("the dock carries no settings: no menu, no gear, nothing editable", () => {
  const markup = render()
  for (const retired of ["composer-voice-mode-voice", "composer-voice-mode-rate", "composer-voice-mode-mute", "composer-voice-mode-barge-in", "composer-voice-mode-settings"]) {
    assert.doesNotMatch(markup, new RegExp(`data-testid="${retired}"`), `${retired} is back on the voice-mode dock`)
  }
  assert.doesNotMatch(markup, /<select|type="range"/, "a setting is editable on the dock again")
  assert.doesNotMatch(markup, /\sdisabled(=""|\s|>)/, "a control is drawn disabled")
})

test("the pause slider's range is the range the loop actually honours", () => {
  // The slider lives in Settings > Voice now; its bounds are re-exported from
  // the loop's own clamp rather than restated, and the stored value is clamped
  // to them. Below 400 ms the machine cuts people off at an ordinary clause
  // pause; a slider offering less would silently lie.
  const voiceSettings = nodeRequire("../../lib/desktop/voice/codevalancheDesktopVoiceSettings.ts") as {
    CODEVALANCHE_DESKTOP_VOICE_TURN_END_SILENCE_MIN_MS: number
    CODEVALANCHE_DESKTOP_VOICE_TURN_END_SILENCE_MAX_MS: number
    normalizeCodevalancheDesktopVoiceSettings: (input: unknown) => { turnEndSilenceMs: number }
  }
  const prefs = loadModule(PREFERENCES_PATH) as { CODEVALANCHE_VOICE_MODE_PAUSE_MIN_MS: number; CODEVALANCHE_VOICE_MODE_PAUSE_MAX_MS: number }
  assert.equal(voiceSettings.CODEVALANCHE_DESKTOP_VOICE_TURN_END_SILENCE_MIN_MS, 400)
  assert.equal(voiceSettings.CODEVALANCHE_DESKTOP_VOICE_TURN_END_SILENCE_MAX_MS, 3_000)
  assert.equal(voiceSettings.CODEVALANCHE_DESKTOP_VOICE_TURN_END_SILENCE_MIN_MS, prefs.CODEVALANCHE_VOICE_MODE_PAUSE_MIN_MS)
  assert.equal(voiceSettings.CODEVALANCHE_DESKTOP_VOICE_TURN_END_SILENCE_MAX_MS, prefs.CODEVALANCHE_VOICE_MODE_PAUSE_MAX_MS)
  assert.equal(voiceSettings.normalizeCodevalancheDesktopVoiceSettings({ turnEndSilenceMs: 50 }).turnEndSilenceMs, 400)
  assert.equal(voiceSettings.normalizeCodevalancheDesktopVoiceSettings({ turnEndSilenceMs: 99_000 }).turnEndSilenceMs, 3_000)
  assert.equal(voiceSettings.normalizeCodevalancheDesktopVoiceSettings({}).turnEndSilenceMs, defaults().turnEndSilenceMs)
})

// CHANGED ON PURPOSE (owner-approved composer redesign, 9 Nov 2026, mockup
// https://claude.ai/artifact/UVJW7Cp9JxcZpLutDcKPMn): "End" left the run bar; the
// send slot's "Stop" carries the destination in its name and tooltip.
test("Stop names where the voice goes (V-2)", () => {
  const slot = loadModule(SLOT_PATH) as { formatCodevalancheVoiceModeStopTitle: (stop: string, destination: string | null, shortcut: string | null) => string }
  assert.equal(slot.formatCodevalancheVoiceModeStopTitle("Stop voice mode", "Groq", "Ctrl+Shift+Space"), "Stop voice mode · Groq · Ctrl+Shift+Space")
  assert.equal(slot.formatCodevalancheVoiceModeStopTitle("Stop voice mode", "  ", null), "Stop voice mode")
  const markup = sendSlot({ running: true, mood: "listening", stopTitle: "Stop voice mode · On this computer · Ctrl+Shift+Space" }, false)
  assert.match(markup, /data-testid="voice-live-stop" aria-label="Stop voice mode · On this computer · Ctrl\+Shift\+Space"/)
  const source = readFileSync(COMPONENT_PATH, "utf8")
  assert.match(source, /formatCodevalancheVoiceModeStopTitle\(studioT\("studio\.remaining\.voiceMode\.stop"\), props\.destinationLabel, shortcutLabel\)/)
})

// ── brand and keyboard ────────────────────────────────────────────────

test("all studio locales name the three idle voice actions in two to five words", async () => {
  const locales = ["ar", "de", "en", "es", "fr", "hi", "id", "it", "ja", "ko", "ptBR", "ro", "ru", "ta", "tr", "vi", "zhHans", "zhHant"]
  for (const locale of locales) {
    const bundle = await import("../../lib/localization/bundles/" + locale + "Studio.ts")
    const key = Object.keys(bundle).find(name => name.startsWith("CODEVALANCHE_STUDIO_MESSAGES_"))!
    const labels = ["dictateAMessage", "setUpDictation", "voiceMode.start"].map(action => bundle[key]["studio.remaining." + action])
    assert.equal(new Set(labels).size, 3, locale)
    for (const label of labels) {
      const count = /^(ja|zh)/.test(locale)
        ? Array.from(new Intl.Segmenter(locale.slice(0, 2), { granularity: "word" }).segment(label)).filter(word => word.isWordLike).length
        : label.trim().split(/\s+/).length
      assert.ok(count >= 2 && count <= 5, locale + " · " + label)
    }
  }
})

test("the inactive voice wave has an empty center and a visible outline", () => {
  const css = readFileSync(path.join(REPO_ROOT, "app", "styles", "ui-library.css"), "utf8")
  const idle = css.match(/\.cv-voice-start \{([^}]*)\}/u)?.[1] ?? ""
  assert.match(idle, /background: transparent;/)
  assert.match(idle, /border: 1px solid var\(--cv-border/)
})

test("every control is reachable and shows a focus ring in the one accent", () => {
  const markup = render({ deliveryFailed: true, retryPending: () => {} })
  const buttons = [...markup.matchAll(/<button[^>]*>/g)].map((match) => match[0])
  assert.equal(buttons.length, 1, `buttons=${buttons.length}`)
  for (const button of buttons) {
    assert.match(button, /focus-visible:ring-2/, `no focus ring: ${button}`)
    assert.match(button, /focus-visible:ring-\[var\(--codevalanche-teal\)\]/, `wrong ring: ${button}`)
  }
  // The send slot's voice controls draw their ring from the library, in the theme accent.
  const css = readFileSync(path.join(REPO_ROOT, "app", "styles", "ui-library.css"), "utf8")
  assert.match(css, /\.cv-voice-start:focus-visible,\s*\.cv-voice-pill:focus-visible,\s*\.cv-voice-duo-stop:focus-visible,\s*\.cv-voice-duo-send:focus-visible \{ outline: 2px solid var\(--cv-accent\)/)
  assert.doesNotMatch(markup, /<select/)
})

test("one accent per surface: no second brand colour is painted here", () => {
  const markup = render({ phase: "speaking", refusal: "self-echo" })
  const tokens = new Set(
    [...markup.matchAll(/var\(--(codevalanche-[a-z0-9-]+|ui-[a-z-]+)\)/g)].map((match) => match[1]),
  )
  const accents = [...tokens].filter(
    (token) => token.startsWith("codevalanche-") && !token.startsWith("codevalanche-neutral"),
  )
  // The light behind the composer takes its colours from the theme in CSS, not from tokens painted here.
  assert.ok(accents.every(token => token === "codevalanche-teal"), `accent tokens rendered: ${accents.join(", ")}`)
})

// CHANGED ON PURPOSE (owner-approved composer redesign, 9 Nov 2026, mockup
// https://claude.ai/artifact/UVJW7Cp9JxcZpLutDcKPMn): the icon-only controls are the
// send slot's: the round start button and the capsule's two halves.
test("icon-only controls carry names", () => {
  const idle = sendSlot({ running: false, mood: "off", start: () => {} }, false)
  assert.match(idle, /data-testid="composer-voice-mode-start" aria-label="Start voice mode" aria-keyshortcuts="Ctrl\+Shift\+Space"/)
  const split = sendSlot({ running: true, mood: "typing" }, true)
  assert.match(split, /data-testid="voice-live-stop-voice" aria-label="Stop voice"/)
  assert.match(split, /type="submit" data-testid="[^"]+" aria-label="Send message"/)
  // Text already in the composer and voice mode idle: the plain Send, not a voice button.
  assert.equal(sendSlot({ running: false, mood: "off", start: () => {} }, true), "")
  // Voice mode cannot start (the model cannot hold a hands-free turn): the plain Send.
  assert.equal(sendSlot({ running: false, mood: "off", start: null }, false), "")
})

// ── the first start without the natural voice ─────────────────────────

/**
 * The PRODUCTION callbacks behind the first-start row, executed with stated
 * ports (this renderer runs no effects and no clicks): each is the function
 * literally passed to `useCallback` in the component.
 */
function voiceModeCallback(name: string, ports: Record<string, unknown>): (...args: unknown[]) => unknown {
  const source = ts.createSourceFile(COMPONENT_PATH, readFileSync(COMPONENT_PATH, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  let found: ts.Node | undefined
  const visit = (node: ts.Node) => {
    if (!found && ts.isVariableDeclaration(node) && node.name.getText(source) === name && node.initializer && ts.isCallExpression(node.initializer)) found = node.initializer.arguments[0]
    if (!found) node.forEachChild(visit)
  }
  visit(source)
  assert.ok(found, `${name} is not a useCallback in the component`)
  const js = ts.transpileModule(`const callback = ${found.getText(source)};`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
  const context = vm.createContext({ ...ports })
  vm.runInContext(js, context)
  return vm.runInContext("callback", context) as (...args: unknown[]) => unknown
}

function offerPorts(overrides: Record<string, unknown> = {}) {
  const calls = { toggles: 0, remembered: 0, installs: 0, reads: 0, events: [] as string[] }
  let offer: unknown = null
  const voice = { toggle: () => { calls.toggles += 1 } }
  const ports: Record<string, unknown> = {
    props: { systemVoiceChosen: false },
    naturalVoice: {
      readStatus: async () => { calls.reads += 1; return { state: "missing", totalBytes: 401_234_567, downloadedBytes: 0 } },
      install: async () => { calls.installs += 1; return { state: "ready", totalBytes: 1, downloadedBytes: 1 } },
      rememberSystemVoice: async () => { calls.remembered += 1; return true },
    },
    appLanguageHasNaturalVoice: () => true,
    offerGenerationRef: { current: 0 },
    voice,
    voiceRef: { current: voice },
    setOffer: (next: unknown) => { offer = typeof next === "function" ? (next as (value: unknown) => unknown)(offer) : next },
    APPROX_NATURAL_VOICE_MB: 401,
    DOWNLOAD_POLL_MS: 0,
    setTimeout: (resolve: () => void) => setTimeout(resolve, 0),
    window: { dispatchEvent: (event: { type: string }) => { calls.events.push(event.type) } },
    Event: class { type: string; constructor(type: string) { this.type = type } },
    CODEVALANCHE_NATURAL_VOICES_CHANGED_EVENT: "natural-voices-changed",
    settingsT: (key: string) => (CODEVALANCHE_SETTINGS_MESSAGES_EN as Record<string, string>)[key] ?? key,
    Math,
    ...overrides,
  }
  return { ports, calls, offer: () => offer as { sizeMb: number; progress: number | null; failed: string | null } | null }
}

test("first start: the natural voice missing offers the row once, with the real size; no offer once chosen or installed", async () => {
  const missing = offerPorts()
  await voiceModeCallback("startOrOffer", missing.ports)()
  assert.equal(missing.calls.toggles, 0, "started before the person chose")
  assert.deepEqual({ ...missing.offer() }, { sizeMb: 402, progress: null, failed: null })
  for (const [label, overrides] of [
    ["the Windows voice was chosen before", { props: { systemVoiceChosen: true } }],
    ["the language has no natural voice", { appLanguageHasNaturalVoice: () => false }],
  ] as const) {
    const case_ = offerPorts(overrides)
    await voiceModeCallback("startOrOffer", case_.ports)()
    assert.equal(case_.calls.toggles, 1, `${label}: did not start at once`)
    assert.equal(case_.calls.reads, 0, `${label}: asked the service anyway`)
    assert.equal(case_.offer(), null)
  }
  for (const status of [{ state: "ready", totalBytes: 1, downloadedBytes: 1 }, null]) {
    const case_ = offerPorts()
    ;(case_.ports.naturalVoice as { readStatus: () => Promise<unknown> }).readStatus = async () => status
    await voiceModeCallback("startOrOffer", case_.ports)()
    assert.equal(case_.calls.toggles, 1, `status ${JSON.stringify(status)}: did not start`)
    assert.equal(case_.offer(), null)
  }
})

test("first start: Continue without the voice starts at once and is remembered", () => {
  const case_ = offerPorts()
  case_.ports.setOffer({ sizeMb: 401, progress: null, failed: null })
  voiceModeCallback("continueWithoutVoice", case_.ports)()
  assert.equal(case_.offer(), null)
  assert.equal(case_.calls.remembered, 1)
  assert.equal(case_.calls.toggles, 1)
})

test("first start: Download shows its progress on the button, then starts with the natural voice", async () => {
  const case_ = offerPorts()
  const statuses = [
    { state: "downloading", totalBytes: 400, downloadedBytes: 100 },
    { state: "downloading", totalBytes: 400, downloadedBytes: 300 },
    { state: "ready", totalBytes: 400, downloadedBytes: 400 },
  ]
  const seen: (number | null)[] = []
  const naturalVoice = case_.ports.naturalVoice as Record<string, unknown>
  naturalVoice.install = async () => statuses.shift()
  naturalVoice.readStatus = async () => { seen.push(case_.offer()?.progress ?? null); return statuses.shift() }
  case_.ports.setOffer({ sizeMb: 401, progress: null, failed: null })
  await voiceModeCallback("downloadNaturalVoice", case_.ports)()
  assert.deepEqual(seen, [25, 75], "the button did not follow the download")
  assert.equal(case_.offer(), null)
  assert.deepEqual(case_.calls.events, ["natural-voices-changed"], "the speaker was not told the voice arrived")
  assert.equal(case_.calls.toggles, 1)
})

test("first start: a failed download says so on the row and starts nothing", async () => {
  const case_ = offerPorts()
  ;(case_.ports.naturalVoice as Record<string, unknown>).install = async () => ({ state: "failed", totalBytes: 0, downloadedBytes: 0 })
  case_.ports.setOffer({ sizeMb: 401, progress: null, failed: null })
  await voiceModeCallback("downloadNaturalVoice", case_.ports)()
  assert.equal(case_.calls.toggles, 0)
  assert.equal(case_.offer()?.progress, null)
  assert.ok(case_.offer()?.failed && !/settings\.voice/.test(case_.offer()!.failed!), `failure text: ${case_.offer()?.failed}`)
})

test("first start: the row is one sentence and three working buttons; Listen only when a sample exists", () => {
  const dock = loadModule(path.join(REPO_ROOT, "app", "studio", "_components", "CodevalancheVoiceModeDock.tsx")) as {
    CodevalancheVoiceModeFirstStart: (props: Record<string, unknown>) => unknown
  }
  const row = (props: Record<string, unknown>) => renderToStaticMarkup(createElement(dock.CodevalancheVoiceModeFirstStart, {
    sizeMb: 402, progress: null, failed: null, onListen: null, onDownload: () => {}, onContinue: () => {}, ...props,
  }))
  const idle = row({})
  assert.match(idle, /The natural voice isn&#x27;t installed/)
  assert.match(idle, /replies stay on screen and are not read aloud/)
  assert.doesNotMatch(idle, /Windows|robotic/, "the row promises a voice the app no longer has")
  assert.match(idle, /data-testid="composer-voice-mode-first-start-download"/)
  assert.match(idle, /data-testid="composer-voice-mode-first-start-continue"[^>]*>Continue without the voice</)
  assert.doesNotMatch(idle, /first-start-listen/, "Listen is drawn with no sample to play")
  assert.doesNotMatch(idle, /\sdisabled(=""|\s|>)/, "a button is drawn disabled")
  assert.match(row({ onListen: () => {} }), /data-testid="composer-voice-mode-first-start-listen"/)
  assert.match(row({ progress: 40 }), /aria-busy="true"[^>]*>Downloading/)
  assert.match(row({ failed: "The download failed." }), /role="alert"[^>]*>The download failed\.</)
  // The bundled sample: Romanian and English, no other language.
  const composer = loadModule(COMPONENT_PATH) as { resolveCodevalancheNaturalVoiceSampleUrl: (locale: string) => string | null }
  assert.equal(composer.resolveCodevalancheNaturalVoiceSampleUrl("ro-RO"), "/voice-samples/listen-ro.webm")
  assert.equal(composer.resolveCodevalancheNaturalVoiceSampleUrl("en-US"), "/voice-samples/listen-en.webm")
  assert.equal(composer.resolveCodevalancheNaturalVoiceSampleUrl("de-DE"), null)
  assert.equal(composer.resolveCodevalancheNaturalVoiceSampleUrl("fr"), null)
  for (const language of ["ro", "en"]) {
    const size = statSync(path.join(REPO_ROOT, "public", "voice-samples", `listen-${language}.webm`)).size
    assert.ok(size > 0 && size <= 100 * 1024, `listen-${language}.webm is ${size} bytes`)
  }
  // The row is drawn instead of the dock, and Escape or the chord closes it.
  const source = readFileSync(COMPONENT_PATH, "utf8")
  assert.match(source, /if \(offer\) \{ offerGenerationRef\.current \+= 1; setOffer\(null\); return \}/)
})

test("hands-free is local only: a cloud engine (the user's own key) shows where to set up the local one, and never starts", () => {
  const composer = loadModule(COMPONENT_PATH) as {
    resolveCodevalancheHandsFreeEngine: (engine: Record<string, unknown>) => Record<string, unknown>
  }
  const local = { kind: "local" }
  assert.equal(composer.resolveCodevalancheHandsFreeEngine(local), local)
  const none = { kind: "none", reason: "local-not-installed", message: "No speech engine", offerLocalInstall: true }
  assert.equal(composer.resolveCodevalancheHandsFreeEngine(none), none)
  for (const providerId of ["groq", "openai"]) {
    const engine = composer.resolveCodevalancheHandsFreeEngine({ kind: "provider", providerId, endpoint: "https://api.example" })
    assert.equal(engine.kind, "none", `${providerId} must not carry hands-free`)
    assert.match(String(engine.message), /only on the speech engine on this computer.*Settings, under Voice/)
  }
  // The voice hook refuses to start on "none" with the notice above, on the hint line.
  const hook = readFileSync(path.join(REPO_ROOT, "app", "studio", "_components", "useCodevalancheVoiceMode.ts"), "utf8")
  assert.match(hook, /if \(inputRef\.current\.engine\.kind === "none"\) \{\s*setBlocked\("no-engine"\)/)
})

// Owner, 9 Nov 2026: during an agent run with voice mode off and an empty
// composer, no voice-mode button beside the run's Stop. Typed text still
// shows Send; a voice mode already on keeps its pill.
test("during a run the send slot shows no voice start beside Stop, and keeps a voice mode already on", () => {
  const slot = loadModule(SLOT_PATH) as { resolveCodevalancheComposerSendSlotFace: (slot: unknown, hasContent: boolean, agentRunning?: boolean) => string }
  const off = { running: false, start: () => {} }
  const on = { running: true, start: () => {} }
  assert.equal(slot.resolveCodevalancheComposerSendSlotFace(off, false, true), "send", "voice start beside Stop")
  assert.equal(slot.resolveCodevalancheComposerSendSlotFace(off, true, true), "send")
  assert.equal(slot.resolveCodevalancheComposerSendSlotFace(on, false, true), "voice-stop")
  assert.equal(slot.resolveCodevalancheComposerSendSlotFace(on, true, true), "voice-split")
  // Without a run nothing changes: the round voice button shows when the composer is empty.
  assert.equal(slot.resolveCodevalancheComposerSendSlotFace(off, false, false), "voice-start")
  assert.equal(slot.resolveCodevalancheComposerSendSlotFace(off, false), "voice-start")
  // The composer row hands the run's state to the rule.
  const row = readFileSync(path.join(REPO_ROOT, "app", "studio", "_components", "CodevalancheStudioComposerEditorRow.tsx"), "utf8")
  // (`slotContent`: what the person typed while voice mode runs; anything in the box while it is off.)
  assert.match(row, /resolveCodevalancheComposerSendSlotFace\(slot, slotContent, props\.input\.isRunningAgent === true\)/)
})
