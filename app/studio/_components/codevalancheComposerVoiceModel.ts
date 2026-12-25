/**
 * What the composer's voice control is allowed to offer, and what it says when
 * it cannot offer it.
 *
 * THE DEFECT THIS PREVENTS. `navigator.mediaDevices.getUserMedia` and the audio
 * graph are both absent in more places than people expect: any page that is not
 * a secure context, embedded webviews, and every server render. A control wired
 * straight to those globals either throws on click or throws during render —
 * and the version that "fixes" it with `?.` is worse, because the button then
 * does nothing at all and the user is left clicking it.
 *
 * So capability is DETECTED into a plain value and the affordance is resolved
 * from that value, in the same shape as
 * `resolveCodevalancheStudioComposerAttachmentAffordance`: never a bare boolean. A
 * blocked control always names its blocker.
 *
 * ---------------------------------------------------------------------------
 * WHAT CHANGED, AND WHY THE OLD GATE HAD TO GO.
 *
 * This module used to require `processLocally` on the browser's
 * `SpeechRecognition` — the Web Speech API's on-device flag — and refused
 * everything else. The intent was right (never upload speech silently); the
 * mechanism was a dead end, and it made the control unusable everywhere.
 *
 * The Web Speech API DOES NOT WORK IN ELECTRON, and this is settled rather than
 * unlucky: it throws `error: "network"` on every attempt because Google revoked
 * non-Chrome Chromium builds' access to its speech service in 2021, and the
 * on-device path (SODA) lives in Chrome's browser layer, which Electron does
 * not bundle. The upstream issue is closed as "not a bug" with the maintainer's
 * recommendation being, verbatim, to use Whisper instead
 * (electron/electron#46143). So the gate above was not protecting a working
 * feature — it was refusing one that could never have worked.
 *
 * The privacy intent survives, moved to where it can be honoured: Codevalanche's
 * default engine runs ON the user's machine (`codevalancheVoiceTranscriptionContract
 * .ts`), and any route that leaves the device is chosen explicitly by the user
 * and named on screen while recording.
 * ---------------------------------------------------------------------------
 */

import type { CodevalancheVoiceCloudRecipient, CodevalancheVoiceEngineResolution, CodevalancheVoiceRoute } from "../../../lib/codevalanche/voice/codevalancheVoiceTranscriptionContract.ts"
import { translateCodevalancheStudio as studioT } from "../../../lib/localization/codevalancheStudioLocalization.ts"

export type CodevalancheComposerVoiceCapability = {
  hasGetUserMedia: boolean
  /** `AudioContext` — the graph the capture worklet is hosted in. */
  hasAudioContext: boolean
  /**
   * `AudioWorklet`. Separate from `hasAudioContext` because a context without a
   * worklet is a real configuration (older webviews), and it fails differently:
   * the microphone opens and then produces nothing, which is the worst possible
   * shape for a failure.
   */
  hasAudioWorklet: boolean
  isSecureContext: boolean
}

/**
 * Three outcomes, not two.
 *
 * `hidden` is now only the "a speech engine is one download away" case, which
 * the microphone answers with the install invitation instead of a recording.
 * Every other missing destination is `disabled` WITH its reason (2026-09-23):
 * each one is something the user can fix in Settings > Voice — add a Groq key,
 * pick an OpenAI model — and a microphone that vanished instead of saying so
 * was the "through the model's provider" dead end (audit V-7).
 */
export type CodevalancheComposerVoiceAffordance =
  | { state: "enabled"; disabledReason: null; engine: CodevalancheVoiceEngineResolution }
  | { state: "disabled"; disabledReason: string }
  | { state: "hidden"; disabledReason: string; offerLocalInstall: boolean }

/**
 * `null` capability means "not measured yet" — the first server render, before
 * the mount effect has run. It is disabled and says so, rather than guessing
 * "enabled" and producing a hydration mismatch on the `disabled` attribute.
 *
 * ORDER IS DELIBERATE. Capability blockers come first: they are the ones the
 * user CANNOT clear from inside Codevalanche, and telling someone to "select a
 * project" when their browser has no audio graph at all sends them off to do
 * work that will not help. The ENGINE is checked last, because it is the only
 * blocker whose answer can be "and here is the button that fixes it".
 *
 * A RUNNING AGENT IS NOT A BLOCKER (audit V-3, 2026-09-23). The composer takes
 * typed follow-ups during a run and voice mode keeps listening through one, so
 * dictation — which only writes into the draft — does too. The words land in
 * the draft; sending them follows the composer's own rules for a live run.
 */
export function resolveCodevalancheComposerVoiceAffordance(input: {
  capability: CodevalancheComposerVoiceCapability | null
  engine: CodevalancheVoiceEngineResolution
  hasSelectedWorkspace: boolean
  readOnlyReason?: string | null
}): CodevalancheComposerVoiceAffordance {
  if (input.readOnlyReason) return { state: "disabled", disabledReason: input.readOnlyReason }
  if (input.capability === null) {
    return { state: "disabled", disabledReason: studioT("studio.voice.disabled.checking") }
  }
  if (!input.capability.isSecureContext) {
    return { state: "disabled", disabledReason: studioT("studio.voice.disabled.insecure") }
  }
  if (!input.capability.hasGetUserMedia) {
    return { state: "disabled", disabledReason: studioT("studio.voice.disabled.noMicrophoneAccess") }
  }
  if (!input.capability.hasAudioContext || !input.capability.hasAudioWorklet) {
    return { state: "disabled", disabledReason: studioT("studio.voice.disabled.noAudioProcessing") }
  }
  if (input.engine.kind === "none") {
    return input.engine.offerLocalInstall
      ? { state: "hidden", disabledReason: input.engine.message, offerLocalInstall: true }
      : { state: "disabled", disabledReason: input.engine.message }
  }
  if (!input.hasSelectedWorkspace) {
    return { state: "disabled", disabledReason: studioT("studio.voice.disabled.noProject") }
  }
  return { state: "enabled", disabledReason: null, engine: input.engine }
}

/**
 * Why a recording stopped, as one sentence. The reason is already a sentence and
 * the message closes it, so its own full stop (Latin, CJK or Devanagari) goes.
 */
export function describeCodevalancheVoiceRecordingStopped(reason: string): string {
  return studioT("studio.voice.recordingStopped", { reason: reason.replace(/[.。।]\s*$/u, "") })
}

/** Where the voice goes, in the three words Settings > Voice offers. */
export type CodevalancheVoiceDestination = "local" | "groq" | "openai"

/**
 * The destination an engine resolution sends the voice to.
 *
 * This is the server's own answer, not a guess: `local` is only ever set when
 * the transcription route resolved the engine on this computer, and a cloud
 * route always carries the provider it resolved. So the recording strip can
 * name the destination every time it records (audit V-2) without inventing
 * the one reassurance — "on this computer" — that must never be given falsely.
 */
export function resolveCodevalancheVoiceEngineDestination(
  engine: CodevalancheVoiceEngineResolution,
): CodevalancheVoiceDestination | null {
  if (engine.kind === "local") return "local"
  if (engine.kind === "provider") {
    const providerId = engine.providerId as string
    return providerId === "groq" || providerId === "openai" ? providerId : null
  }
  return null
}

/** How a dictation that the user finished ended. */
export type CodevalancheVoiceFinishOutcome =
  /** The transcript is in the draft. */
  | "appended"
  /** Nothing was added: no speech, a refused or failed transcription. */
  | "failed"
  /** The recording ended some other way (discarded, unmounted, superseded). */
  | "cancelled"

export type CodevalancheVoiceRecordingFinisher = (() => Promise<CodevalancheVoiceFinishOutcome>) & {
  getCommittedDraft?: () => string | null
}

/**
 * Send, pressed while recording: finish the dictation first, then submit —
 * and submit ONLY when the words reached the draft (audit V-9).
 *
 * Before, the composer submitted after any ending, so a failed transcription
 * sent the old draft without the words the user had just spoken, with the
 * refusal flashing beside a message that had already gone. Now a failure sends
 * nothing and leaves the draft exactly as it was; the refusal says why.
 */
export async function finishCodevalancheVoiceRecordingThenSubmit(
  finish: () => Promise<CodevalancheVoiceFinishOutcome>,
  submit: () => void,
): Promise<CodevalancheVoiceFinishOutcome> {
  let outcome: CodevalancheVoiceFinishOutcome
  try {
    outcome = await finish()
  } catch {
    outcome = "failed"
  }
  if (outcome === "appended") submit()
  return outcome
}

/**
 * Reads capability off an injected scope rather than a hard-wired `window`, so
 * this is testable without a DOM and so a caller can hand it a webview scope.
 *
 * Every read is defensive: a scope missing `navigator` entirely must produce
 * `false`, not a TypeError during render.
 */
export function detectCodevalancheComposerVoiceCapability(
  scope: unknown,
): CodevalancheComposerVoiceCapability {
  const globals = (scope ?? {}) as {
    AudioContext?: unknown
    webkitAudioContext?: unknown
    AudioWorkletNode?: unknown
    isSecureContext?: unknown
    navigator?: { mediaDevices?: { getUserMedia?: unknown } }
  }
  const getUserMedia = globals.navigator?.mediaDevices?.getUserMedia
  const audioContext = globals.AudioContext ?? globals.webkitAudioContext
  return {
    hasGetUserMedia: typeof getUserMedia === "function",
    hasAudioContext: typeof audioContext === "function",
    hasAudioWorklet: typeof globals.AudioWorkletNode === "function",
    // Absent `isSecureContext` (an old webview, a non-browser scope) is treated
    // as insecure. Fail-closed: a permission prompt that can never be granted
    // is worse than a control that explains itself.
    isSecureContext: globals.isSecureContext === true,
  }
}

/**
 * Where a transcript lands in the draft.
 *
 * Appends rather than replaces: a user who typed half a sentence and then spoke
 * the rest must not lose the typed half. The separator is added only when the
 * draft does not already end in whitespace, so dictating twice does not produce
 * `hello  world`.
 *
 * Line breaks inside the transcript are flattened first. Whisper emits one
 * line per audio segment, so a single spoken sentence arrived as a stack of
 * short lines and the composer grew tall and narrow. Speech has no newlines;
 * the user adds paragraph breaks by typing them.
 */
export function appendCodevalancheVoiceTranscriptToDraft(draft: string, transcript: string): string {
  const spoken = normalizeCodevalancheVoiceTranscriptWhitespace(transcript)
  if (spoken.length === 0) {
    return draft
  }
  if (draft.length === 0) {
    return spoken
  }
  return /\s$/.test(draft) ? `${draft}${spoken}` : `${draft} ${spoken}`
}

/** Segment line breaks become single spaces; runs of spaces collapse to one. */
export function normalizeCodevalancheVoiceTranscriptWhitespace(transcript: string): string {
  return transcript
    .replace(/\s*\r?\n\s*/g, " ")
    .replace(/ {2,}/g, " ")
    .trim()
}

// ---------------------------------------------------------------------------
// The cloud offer (Maintainer, 24 Nov 2026: a warning with acceptance before use)
// ---------------------------------------------------------------------------

/**
 * What accepting the cloud offer writes: the fallback, marked as the person's
 * own choice, FOR THE PROVIDER THE WARNING NAMED. The acceptance is not a
 * blank cheque for any cloud key: only that provider receives the voice.
 */
export function acceptCodevalancheVoiceCloudOffer(provider: CodevalancheVoiceCloudRecipient) {
  return { cloudFallback: true, cloudFallbackChosen: true, cloudFallbackTo: provider } as const
}

/**
 * Whether the cloud question is worth asking the server: only the engine on
 * this computer was asked for, and the answer was "no engine here" (the case
 * the install invitation answers), while either the fallback is off, or it
 * was accepted for one provider and that provider cannot take the voice any
 * more (its key is gone). Another provider's key is then a new question,
 * never a silent new recipient.
 */
export function shouldProbeCodevalancheVoiceCloudOffer(input: {
  readonly route: CodevalancheVoiceRoute
  readonly cloudFallback: boolean
  readonly cloudFallbackTo?: CodevalancheVoiceCloudRecipient | undefined
  readonly engine: CodevalancheVoiceEngineResolution
  readonly settled: boolean
}): boolean {
  return input.settled && input.route === "local" && (!input.cloudFallback || input.cloudFallbackTo !== undefined)
    && input.engine.kind === "none" && input.engine.offerLocalInstall
}
