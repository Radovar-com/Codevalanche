/**
 * Which engine transcribes, for the model the user has selected — and who pays.
 *
 * THE DEFECT THIS PREVENTS. "Every AI app has dictation, so every model must
 * support it" is the most reasonable wrong belief in this space, and building
 * on it produces a mic button that works on some models and mysteriously does
 * nothing on others.
 *
 * The belief is wrong because THE MODEL AND THE DICTATION ARE DIFFERENT
 * PRODUCTS. When someone speaks into the ChatGPT app, the app does not send
 * audio to GPT. It sends audio to a separate speech service, gets text, and
 * hands the TEXT to the model — which never hears anything. So the question is
 * never "can this model dictate"; it is "does this vendor sell a transcription
 * endpoint Codevalanche can call with the user's own key". For roughly half of
 * Codevalanche's providers the answer is no, and for a local GGUF text model it is
 * categorically no: it has no audio input at all.
 *
 * Hence this table, and hence one law over it: A PROVIDER IS CAPABLE ONLY WHEN
 * SOMEONE VERIFIED THE ENDPOINT. `unverified` behaves exactly like `absent` at
 * the seam — fail-closed — but is spelled differently, because "we have not
 * checked" and "it does not exist" are different things to tell a user, and
 * collapsing them is how a table full of guesses starts looking like knowledge.
 *
 * THE COST ARGUMENT IS ARCHITECTURAL, NOT A FOOTNOTE. Dictation is used far
 * more often than chat, and it bills per minute of audio against the user's own
 * API credits. Someone who dictates an hour a day pays real money every month
 * for the privilege of speaking instead of typing, and abandons the feature.
 * The local engine costs the user nothing forever and the app owner nothing
 * ever, so it is the DEFAULT and a provider route is the opt-in accelerator —
 * never the other way round.
 */

import type { TranscriptionRecipient } from "../../generated/contracts/workspace-routes/neural-replies.ts"
import type { TextModelUsage } from "../../ai/textModelTypes.ts"

/**
 * Where the audio is decoded.
 *
 * `local` is deliberately not tied to a provider: it runs on the user's own
 * machine and does not care which model is selected. That independence is the
 * whole reason dictation can be offered on every model in the picker.
 */
export type CodevalancheVoiceEngineKind = "local" | "provider"

/** Why a provider cannot transcribe. Typed so a surface never invents copy. */
export type CodevalancheVoiceProviderVerdict =
  /** A documented transcription endpoint exists and Codevalanche can call it. */
  | { readonly kind: "available"; readonly endpoint: string; readonly note: string }
  /** The vendor sells no transcription API Codevalanche can reach. */
  | { readonly kind: "absent"; readonly reason: string }
  /**
   * Nobody has verified this one. Treated as unavailable everywhere, and shown
   * as "not checked" rather than "not supported" — see the header.
   */
  | { readonly kind: "unverified"; readonly reason: string }

/**
 * Every text-model provider, and whether it can hear.
 *
 * `Record<SupportedAiProvider, …>` is load-bearing: adding a provider to
 * `SUPPORTED_AI_PROVIDER_IDS` without answering this question fails the
 * typecheck. A new provider therefore cannot arrive with an implicit "probably
 * fine" — the same welding pattern the provider registry already uses.
 */
export const CODEVALANCHE_VOICE_PROVIDER_VERDICTS: Record<
  TextModelUsage["provider"],
  CodevalancheVoiceProviderVerdict
> = {
  gemini: {
    kind: "unverified",
    reason:
      "Gemini accepts audio, but Codevalanche's dictation transport has not been verified in this build.",
  },
  grok: {
    kind: "unverified",
    reason:
      "xAI exposes speech-to-text, but Codevalanche's dictation transport has not been verified in this build.",
  },
  openai: {
    kind: "available",
    endpoint: "POST /v1/audio/transcriptions",
    note: "Uses the user's own OpenAI key.",
  },
  anthropic: {
    kind: "absent",
    reason: "Anthropic's API accepts text, images and documents — not audio.",
  },
  // The CLI wraps the same models over the same API surface, so it inherits the
  // same answer. Claude's own apps do have dictation, but through an internal
  // endpoint that is not part of any public interface.
  "anthropic-cli": {
    kind: "absent",
    reason: "Anthropic's API accepts text, images and documents — not audio.",
  },
  zai: {
    kind: "unverified",
    reason: "Z.ai's transcription endpoint has not been verified against a live call.",
  },
  "zai-plan": {
    kind: "unverified",
    reason: "Z.ai's transcription endpoint has not been verified against a live call.",
  },
  moonshot: {
    kind: "absent",
    reason:
      "Moonshot's platform exposes chat completions only. Kimi-Audio is an open model, not a hosted endpoint.",
  },
  meta: {
    kind: "unverified",
    reason:
      "Meta publishes a muse-voice-transcribe-1.0 endpoint, but Codevalanche has not verified it against a live call.",
  },
  deepseek: {
    kind: "absent",
    reason: "DeepSeek's API exposes chat and reasoning models only — no audio input.",
  },
  // The three below are the clearest illustration of the header: a local text
  // model has no audio input. There is no setting that adds one.
  "creator-local": {
    kind: "absent",
    reason: "Local text models cannot process audio. Use the local speech engine instead.",
  },
  lmstudio: {
    kind: "absent",
    reason: "Local text models cannot process audio. Use the local speech engine instead.",
  },
  "openai-compatible-local": {
    kind: "unverified",
    reason:
      "Whether this server can turn speech into text (/v1/audio/transcriptions) depends on the software behind it.",
  },
  "openai-compatible-cloud": {
    kind: "absent",
    reason: "This connection provides text generation only.",
  },
}

/**
 * What the user chose in Settings BEFORE 2026-09-23. Still parsed, because the
 * phone companion and windows opened by an older build send it; new surfaces
 * speak `CodevalancheVoiceRoute` below.
 */
export type CodevalancheVoiceEnginePreference =
  /** Local engine only. Costs nothing, works on every model, works offline. */
  | "local"
  /** The selected model's provider only. Hides the control where none exists. */
  | "provider"
  /** Provider when it can, local otherwise. The recommended default. */
  | "auto"

export const CODEVALANCHE_VOICE_DEFAULT_ENGINE_PREFERENCE: CodevalancheVoiceEnginePreference = "auto"

/** One durable vocabulary for Settings, the composer, and the server boundary. */
export const CODEVALANCHE_VOICE_ENGINE_PREFERENCE_STORAGE_KEY = "codevalanche.voice.enginePreference"
export const CODEVALANCHE_VOICE_ENGINE_PREFERENCE_CHANGED_EVENT =
  "codevalanche-voice-engine-preference-changed"

const CODEVALANCHE_VOICE_ENGINE_PREFERENCES: readonly CodevalancheVoiceEnginePreference[] = [
  "auto",
  "local",
  "provider",
]

export function parseCodevalancheVoiceEnginePreference(
  raw: string | null | undefined,
): CodevalancheVoiceEnginePreference {
  const candidate = typeof raw === "string" ? raw.trim() : ""
  return CODEVALANCHE_VOICE_ENGINE_PREFERENCES.includes(candidate as CodevalancheVoiceEnginePreference)
    ? (candidate as CodevalancheVoiceEnginePreference)
    : CODEVALANCHE_VOICE_DEFAULT_ENGINE_PREFERENCE
}

/**
 * WHERE THE VOICE GOES, AS THE USER CHOSE IT (owner-approved simplification,
 * 2026-09-23). Three plain destinations replace the three routing words above:
 *
 *   - `local`  — the speech engine on this computer. Free, private, offline.
 *   - `groq`   — Groq, with the user's own Groq key.
 *   - `openai` — OpenAI, with the user's own OpenAI key, and only while an
 *                OpenAI model is selected (the one provider the old "through
 *                the model's provider" route could ever reach).
 *
 * Plus ONE visible fallback: `cloudFallback` lets `local` use the user's cloud
 * key when this computer has no speech engine at all. It is shown in Settings
 * only when such a key exists, and it never applies to an engine that is
 * installed but failed to start — that stays a visible local failure.
 * It is OFF until the person turns it on (Maintainer, 24 Nov 2026): a key added
 * for chat is not a choice to send one's voice to that provider.
 * The warning before the first use names ONE provider, so its acceptance is
 * kept with that provider (`cloudFallbackTo`) and reaches no other: a key
 * added later for the other provider asks again. Without it, the fallback is
 * the Settings switch, whose own text states the order (Groq, then OpenAI).
 *
 * WHAT WAS RETIRED. "Automatic" used to send every clip to Groq whenever a
 * Groq key was saved, even with a working engine on this computer, and said so
 * nowhere on screen. That rule is gone: Groq is used first only when the user
 * picks Groq. The legacy words are still READ (the phone companion and old
 * windows send them): `auto` means `local` (the fallback is the person's own switch now), `local` means
 * `local` without it, `provider` means `openai`.
 */
export type CodevalancheVoiceRoute = "local" | "groq" | "openai"

/**
 * Fired by Settings > Voice when what can take the voice changed without the
 * route changing: a Groq or OpenAI key saved or removed, a speech engine
 * installed, activated or removed. An open composer re-asks the server, so its
 * microphone does not keep saying "add your Groq key" after the key was added.
 * (A route change arrives on the settings event, like every preference.)
 */
export const CODEVALANCHE_VOICE_DESTINATIONS_CHANGED_EVENT = "codevalanche-voice-destinations-changed"

export const CODEVALANCHE_VOICE_ROUTES: readonly CodevalancheVoiceRoute[] = ["local", "groq", "openai"]
export const CODEVALANCHE_VOICE_DEFAULT_ROUTE: CodevalancheVoiceRoute = "local"
/** Off by default: voice goes to a cloud key only after the person says so. */
export const CODEVALANCHE_VOICE_DEFAULT_CLOUD_FALLBACK = false

/** The cloud providers a voice clip can be sent to. */
export type CodevalancheVoiceCloudRecipient = TranscriptionRecipient

/** Their names, as the providers write them (not translated). */
export const CODEVALANCHE_VOICE_CLOUD_RECIPIENT_NAMES: Readonly<Record<CodevalancheVoiceCloudRecipient, string>> = {
  groq: "Groq",
  openai: "OpenAI",
}

/** `"groq"` or `"openai"`; anything else is "no provider named". */
export function parseCodevalancheVoiceCloudRecipient(raw: unknown): CodevalancheVoiceCloudRecipient | null {
  const candidate = typeof raw === "string" ? raw.trim() : ""
  return candidate === "groq" || candidate === "openai" ? candidate : null
}

export type CodevalancheVoiceRouteSelection = {
  readonly route: CodevalancheVoiceRoute
  readonly cloudFallback: boolean
  /** With the fallback only: the one provider it was accepted for. */
  readonly cloudFallbackTo?: CodevalancheVoiceCloudRecipient
}

/** Unknown values become the default route; legacy words map as documented above. */
export function parseCodevalancheVoiceRoute(raw: unknown): CodevalancheVoiceRoute {
  const candidate = typeof raw === "string" ? raw.trim() : ""
  if (CODEVALANCHE_VOICE_ROUTES.includes(candidate as CodevalancheVoiceRoute)) {
    return candidate as CodevalancheVoiceRoute
  }
  if (candidate === "provider") return "openai"
  return CODEVALANCHE_VOICE_DEFAULT_ROUTE
}

/** `"1"`/`"true"`/`true` and `"0"`/`"false"`/`false`; anything else is the default. */
export function parseCodevalancheVoiceCloudFallback(raw: unknown): boolean {
  if (raw === true || raw === "1" || raw === "true") return true
  if (raw === false || raw === "0" || raw === "false") return false
  return CODEVALANCHE_VOICE_DEFAULT_CLOUD_FALLBACK
}

/** The legacy three-word preference, read as a route selection. */
export function resolveCodevalancheVoiceRouteFromLegacyPreference(
  preference: CodevalancheVoiceEnginePreference,
): CodevalancheVoiceRouteSelection {
  if (preference === "provider") return { route: "openai", cloudFallback: false }
  if (preference === "local") return { route: "local", cloudFallback: false }
  return { route: "local", cloudFallback: CODEVALANCHE_VOICE_DEFAULT_CLOUD_FALLBACK }
}

/**
 * Why no destination can take the voice right now, as a code a surface can
 * put into plain words in the user's language. The server's English sentence
 * travels beside it for anything a code does not cover.
 */
export type CodevalancheVoiceUnavailableCode =
  /** `local` and no speech engine is installed on this computer. */
  | "no-local-engine"
  /** A speech engine is installed here but could not be started or reached. */
  | "local-engine-failed"
  /** `groq` and no Groq key is saved. */
  | "no-groq-key"
  /** `openai` and no OpenAI key is saved. */
  | "no-openai-key"
  /** `openai` while a model from another provider (or none) is selected. */
  | "openai-needs-openai-model"

/**
 * The language the user DICTATES in — not the language the interface is in.
 *
 * THE DEFECT THIS FIXES (owner, 2026-09-04). The composer sent
 * `navigator.language` as the transcription language. On a Windows set to
 * English that reads `en-US`, so every clip reached the engine tagged `en`.
 * The call site called the field "a hint, not a lock". It is a lock:
 * `language` sets the decoder's language token, and a Romanian clip decoded
 * with the English token comes back TRANSLATED into English. The owner
 * dictated Romanian, the agent received English prose, and the Romanian never
 * existed as text anywhere — there was nothing to notice the loss in.
 *
 * So the interface's language is never consulted again. The default asks the
 * engine to detect, which is what a bilingual user needs; the override exists
 * because detection is weakest on the shortest clips, and a one-word "gata"
 * is exactly where a wrong guess is most annoying and least explicable.
 */
export const CODEVALANCHE_VOICE_DICTATION_LANGUAGE_AUTO = "auto"

export const CODEVALANCHE_VOICE_DEFAULT_DICTATION_LANGUAGE =
  CODEVALANCHE_VOICE_DICTATION_LANGUAGE_AUTO

/** One durable vocabulary for Settings, the composer, and the server boundary. */
export const CODEVALANCHE_VOICE_DICTATION_LANGUAGE_STORAGE_KEY =
  "codevalanche.voice.dictationLanguage"
export const CODEVALANCHE_VOICE_DICTATION_LANGUAGE_CHANGED_EVENT =
  "codevalanche-voice-dictation-language-changed"

export type CodevalancheVoiceDictationLanguageOption = {
  /** The bare subtag the engine wants (`ro`), never a region (`ro-RO`). */
  readonly value: string
  /** The language written the way its own speakers write it. */
  readonly endonym: string
}

/**
 * Offered languages, each named in its own script.
 *
 * ENDONYMS, NOT TRANSLATED NAMES. Someone hunting for their language scans for
 * the word they know, and "Romanian" / "Rumänisch" / "roumain" are three ways
 * of not being "Română". It also keeps the list out of the localization
 * bundles, where eighteen files would each carry the same seventeen names.
 *
 * The set is the languages Codevalanche's own interface speaks, collapsed to
 * what a transcriber accepts: one Chinese entry, because the engine takes
 * `zh` and decides the script from the audio, not from a UI bundle.
 *
 * Ordered alphabetically by endonym in Latin script, then the rest — the order
 * a reader's eye can actually follow in a menu.
 */
export const CODEVALANCHE_VOICE_DICTATION_LANGUAGES: readonly CodevalancheVoiceDictationLanguageOption[] = [
  { value: "id", endonym: "Bahasa Indonesia" },
  { value: "de", endonym: "Deutsch" },
  { value: "en", endonym: "English" },
  { value: "es", endonym: "Español" },
  { value: "fr", endonym: "Français" },
  { value: "it", endonym: "Italiano" },
  { value: "pt", endonym: "Português" },
  { value: "ro", endonym: "Română" },
  { value: "tr", endonym: "Türkçe" },
  { value: "vi", endonym: "Tiếng Việt" },
  { value: "ru", endonym: "Русский" },
  { value: "ar", endonym: "العربية" },
  { value: "hi", endonym: "हिन्दी" },
  { value: "ta", endonym: "தமிழ்" },
  { value: "zh", endonym: "中文" },
  { value: "ja", endonym: "日本語" },
  { value: "ko", endonym: "한국어" },
]

/**
 * Anything unrecognised becomes detection rather than throwing.
 *
 * Stored preferences outlive the code that wrote them, and the failure mode
 * matters: degrading to a WRONG language silently translates every future
 * clip, while degrading to detection merely gives up a small accuracy edge.
 */
export function parseCodevalancheVoiceDictationLanguage(
  raw: string | null | undefined,
): string {
  const candidate = typeof raw === "string" ? raw.trim() : ""
  if (candidate === CODEVALANCHE_VOICE_DICTATION_LANGUAGE_AUTO) return candidate
  return CODEVALANCHE_VOICE_DICTATION_LANGUAGES.some((entry) => entry.value === candidate)
    ? candidate
    : CODEVALANCHE_VOICE_DEFAULT_DICTATION_LANGUAGE
}

/**
 * The language dictation really uses: the one stored. Nothing picked is Auto
 * (owner decision, 9 Nov 2026: "of course Auto", knowing detection costs a
 * few seconds a clip); a language the person picked stays. This used to put
 * the app's language in place of an untouched Auto; existing users on the
 * untouched default now move to Auto with everyone else.
 */
export function resolveCodevalancheVoiceDictationLanguageChoice(
  stored: string | null | undefined,
): string {
  return parseCodevalancheVoiceDictationLanguage(stored)
}

/**
 * `null` means: no language was chosen; the engine detects.
 *
 * How that reaches the engine is the transcriber's business, and it differs
 * by backend (owner, 2026-09-06): whisper.cpp fills a MISSING `language` with
 * its own default, which shipped as English and turned Romanian dictation into
 * an English translation, so the loopback engine is sent `language=auto` and is
 * also started with `--language auto`; the hosted services reject `auto` and
 * detect on absence, so they get no field at all.
 */
export function resolveCodevalancheVoiceDictationLanguageTag(
  preference: string,
): string | null {
  const parsed = parseCodevalancheVoiceDictationLanguage(preference)
  return parsed === CODEVALANCHE_VOICE_DICTATION_LANGUAGE_AUTO ? null : parsed
}

export type CodevalancheVoiceEngineResolutionInput = {
  /** Provider of the model selected in THIS conversation. */
  readonly providerId: TextModelUsage["provider"] | null
  readonly preference: CodevalancheVoiceEnginePreference
  /** Whether the local speech model finished downloading. */
  readonly localEngineInstalled: boolean
  /** Whether the user has supplied a key for `providerId`. */
  readonly providerCredentialPresent: boolean
}

export type CodevalancheVoiceEngineResolution =
  | { readonly kind: "local" }
  | { readonly kind: "provider"; readonly providerId: TextModelUsage["provider"] | CodevalancheVoiceCloudRecipient; readonly endpoint: string }
  /**
   * No engine. The composer HIDES the control rather than showing a dead
   * button — a disabled control the user cannot ever enable is just clutter
   * that trains them to ignore that corner of the UI.
   *
   * `offerLocalInstall` separates the two "no" cases that need opposite UI: an
   * engine the user could have in one click, versus a provider that will never
   * be able to do this.
   */
  | {
      readonly kind: "none"
      readonly reason: "provider-cannot-transcribe" | "no-credential" | "local-not-installed"
      readonly message: string
      readonly offerLocalInstall: boolean
    }

/**
 * The whole decision, in one pure function.
 *
 * Order matters and is deliberate. An installed LOCAL engine wins under
 * `auto`, keeping dictation free and independent of the selected chat model.
 * Provider transcription is considered only when no local engine is installed.
 * Under either explicit preference there is no fallback.
 */
export function resolveCodevalancheVoiceEngine(
  input: CodevalancheVoiceEngineResolutionInput,
): CodevalancheVoiceEngineResolution {
  const verdict =
    input.providerId === null ? null : CODEVALANCHE_VOICE_PROVIDER_VERDICTS[input.providerId]
  const providerUsable =
    verdict !== null &&
    verdict.kind === "available" &&
    input.providerCredentialPresent &&
    input.providerId !== null

  if (input.preference === "local") {
    return input.localEngineInstalled
      ? { kind: "local" }
      : {
          kind: "none",
          reason: "local-not-installed",
          message: "Download the speech engine to dictate.",
          offerLocalInstall: true,
        }
  }

  if (input.preference === "auto" && input.localEngineInstalled) {
    return { kind: "local" }
  }

  if (providerUsable && input.providerId !== null && verdict?.kind === "available") {
    return { kind: "provider", providerId: input.providerId, endpoint: verdict.endpoint }
  }

  if (input.preference === "provider") {
    // No silent substitution. The user picked this route; the refusal names
    // which of the two possible blockers actually applies.
    if (verdict === null) {
      return {
        kind: "none",
        reason: "provider-cannot-transcribe",
        message: "Select a model first.",
        offerLocalInstall: false,
      }
    }
    if (verdict.kind !== "available") {
      return {
        kind: "none",
        reason: "provider-cannot-transcribe",
        message: verdict.reason,
        offerLocalInstall: true,
      }
    }
    return {
      kind: "none",
      reason: "no-credential",
      message: "Add your API key for this provider to dictate through it.",
      offerLocalInstall: true,
    }
  }

  // preference === "auto": the provider could not serve, so local carries it.
  return input.localEngineInstalled
    ? { kind: "local" }
    : {
        kind: "none",
        reason: "local-not-installed",
        message: "Download the speech engine to dictate on any model.",
        offerLocalInstall: true,
      }
}

/**
 * One clip, ready to transcribe.
 *
 * Always 16 kHz mono WAV — see `codevalancheVoiceAudioFrames.ts`. Every engine in
 * the product reads the same shape, so adding a backend never means adding an
 * audio conversion step.
 */
export type CodevalancheVoiceClipPayload = {
  readonly wav: Uint8Array
  readonly durationMs: number
  readonly sampleRate: number
}

export type CodevalancheVoiceTranscriptionRequest = {
  readonly clip: CodevalancheVoiceClipPayload
  /**
   * BCP-47 tag, or `null` for auto-detect.
   *
   * Naming the language is worth real accuracy. Whisper picks a language token
   * once and then decodes the whole clip conditioned on it; when detection is
   * wrong — which it is disproportionately often for a Romanian speaker using
   * English technical words — every following word is decoded under the wrong
   * language and the transcript is confidently, uniformly wrong. This is also
   * the exact line that made a donor implementation English-only: a hardcoded
   * `en-US` with no way to change it.
   */
  readonly languageTag: string | null
  /**
   * Domain vocabulary seeded into the decoder.
   *
   * Whisper accepts a prompt that biases spelling without being transcribed.
   * Seeding it with the words this product is full of — commit, deploy,
   * endpoint, staging — measurably stabilises them when they appear mid-
   * sentence in another language, which is the normal case for a developer.
   */
  readonly vocabularyHint: string | null
  readonly signal?: AbortSignal
  /**
   * Live dictation's decoder knobs (owner, 11 Oct 2026: words appear in the
   * composer while the user speaks). Absent means the batch request exactly as
   * it always was. The transcriber applies them ONLY to the loopback engine:
   * they are whisper.cpp server fields, and a hosted service either rejects
   * them or bills differently. See `codevalancheVoiceLiveDictation.ts`.
   */
  readonly decoding?: CodevalancheVoiceDecodingOptions
}

/**
 * Measured on the reference system, 11 Oct 2026 (whisper-server v1.9.2, CPU,
 * large-v3-turbo-q5, 14 threads):
 *
 *   - `audio_ctx` sized to the clip makes the encoder cost follow the audio:
 *     3.7 s → 0.7 s, 7.8 s → 1.3 s, 13 s → 2.1 s, against ~4.5 s flat at full
 *     context. Unstable under ~3.5 s and with margins past +64 frames.
 *   - `temperature_inc=0` turns off the temperature fallback, whose silent
 *     re-decodes tripled a reduced-context request (2.4 s → 0.74 s).
 *   - `verbose_json` ALWAYS runs a second language-detection encode on the
 *     server (+0.7 s reduced, +4.5 s full), so it is asked for only on the one
 *     request that has to detect the language.
 */
export type CodevalancheVoiceDecodingOptions = {
  /** Encoder context in 20 ms positions; `null` keeps the full 30 s window. */
  readonly audioCtx?: number | null
  /** `0` disables whisper's temperature fallback. `null` keeps its default. */
  readonly temperatureIncrement?: number | null
  /** `verbose_json` returns the detected language (and costs a detection). */
  readonly responseFormat?: "json" | "verbose_json"
}

export type CodevalancheVoiceTranscriptionResult = {
  readonly text: string
  /** What the engine believes it heard, when it says. `null` when it does not. */
  readonly detectedLanguage: string | null
  /** How sure the engine is of that language (0 to 1), when it says. */
  readonly detectedLanguageConfidence?: number | null
  /** Mean segment probability that the clip held no speech (0 to 1), when whisper reported it. */
  readonly noSpeechProbability?: number | null
  /** Mean segment log-probability from whisper, when reported. */
  readonly avgLogprob?: number | null
  /** Which engine produced this, for the receipt the surface shows. */
  readonly engine: string
  /** Server-measured decode time, when the route measured it. */
  readonly processingMs?: number | null
}

/** Whisper inserts newlines between segments. A following token's space marks a real word boundary. */
export function joinCodevalancheVoiceTranscriptLines(text: string): string {
  return text
    .replace(/\r?\n(?=\S)/gu, "")
    .replace(/\s*\r?\n\s*/gu, " ")
    .replace(/[ \t]{2,}/gu, " ")
    .trim()
}

/**
 * A partial result while the speaker is still talking.
 *
 * Declared now, implemented later. This is the seam a spoken conversation runs
 * on, and it is here so that the batch path below cannot be written in a shape
 * that forecloses it — the mistake that made the previous implementation a dead
 * end. `isFinal` distinguishes a revisable guess from a committed one: interim
 * text may be rewritten by the next event, final text never is.
 */
export type CodevalancheVoiceTranscriptionChunk = {
  readonly text: string
  readonly isFinal: boolean
}

/** The jargon seeded into every request. See `vocabularyHint`. */
export const CODEVALANCHE_VOICE_DEFAULT_VOCABULARY_HINT =
  "Codevalanche, commit, pull request, merge, deploy, staging, endpoint, repository, branch, TypeScript, API, workspace, refactor"

/**
 * Providers that can transcribe, for the Settings list.
 *
 * Returns entries for EVERY provider, including the ones that cannot — a list
 * that silently omits them leaves the user wondering whether their provider was
 * forgotten or refused, which is the question this whole module exists to
 * answer out loud.
 */
export function describeCodevalancheVoiceProviderSupport(): readonly {
  readonly providerId: TextModelUsage["provider"]
  readonly verdict: CodevalancheVoiceProviderVerdict
}[] {
  return (
    Object.keys(CODEVALANCHE_VOICE_PROVIDER_VERDICTS) as TextModelUsage["provider"][]
  ).map((providerId) => ({
    providerId,
    verdict: CODEVALANCHE_VOICE_PROVIDER_VERDICTS[providerId],
  }))
}
