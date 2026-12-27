"use client"

/**
 * What the composer needs to offer dictation: an engine verdict and a sender.
 *
 * WHY A HOOK AND NOT INLINE IN THE PANEL. The chat panel is a file several
 * lanes touch at once; every line added there is a merge conflict waiting. More
 * importantly, the availability question has a real answer that only the server
 * can give — which credential resolved, which engine that selects — and asking
 * it from a hook keeps that round trip out of the panel's render path.
 *
 * THE VERDICT IS THE SERVER'S, NOT A GUESS. The composer could try to infer
 * availability from settings it can see, and it would be wrong in the one case
 * that matters: a key present on the machine but not exposed to the renderer.
 * Guessing "available" there produces a microphone that opens, records, and
 * then refuses — after the user has spoken. So the same resolution that will
 * run the transcription decides whether the control appears at all.
 *
 * Availability and transcription use the SAME route with the SAME destination,
 * fallback and selected model, all read from Settings > Voice in the settings
 * file (2026-09-23; they used to live in this window's local storage).
 * Retrying without those fields could turn a local choice into whichever paid
 * API credential happens to exist on the machine.
 */

import { requestCodevalancheRoute } from "../../../lib/client-runtime/codevalancheRouteRequest.ts"
import { correctDictation, dictionaryScope, type DictionaryScope } from "./dictationWords.ts"
import { useCallback, useEffect, useMemo, useState } from "react"
import type { CodevalancheVoiceModeInput } from "./codevalancheVoiceModeContract.ts"
import { useCodevalancheStudioUiStateOverride } from "./containers/codevalancheStudioUiStateOverride"
import {
  projectCodevalancheVoiceModePreferences,
  type CodevalancheVoiceModePreferences,
} from "./codevalancheVoiceModePreferences.ts"

import {
  CODEVALANCHE_VOICE_DESTINATIONS_CHANGED_EVENT,
  joinCodevalancheVoiceTranscriptLines,
  resolveCodevalancheVoiceDictationLanguageTag,
  resolveCodevalancheVoiceDictationLanguageChoice,
  type CodevalancheVoiceCloudRecipient,
  type CodevalancheVoiceEngineResolution,
  type CodevalancheVoiceRoute,
  type CodevalancheVoiceTranscriptionResult,
  type CodevalancheVoiceUnavailableCode,
} from "../../../lib/codevalanche/voice/codevalancheVoiceTranscriptionContract.ts"
import { translateCodevalancheStudio as studioT, useCodevalancheStudioLocalization } from "../../../lib/localization/codevalancheStudioLocalization.ts"
import { createCodevalancheStudioRequestError } from "./codevalancheStudioFailureMessage.ts" // #155 (b)
import {
  indexCodevalancheVoiceProjectTree,
  codevalancheVoiceDictationContext,
  writeCodevalancheVoiceCodeNames,
} from "../../../lib/codevalanche/voice/codevalancheVoiceCodeNames.ts"
import type { CodevalancheWorkspaceTreeEntry } from "../../../lib/codevalanche/workspace/workspaceSchemas.ts"
import {
  readCodevalancheLiveDictationSubtag,
  type CodevalancheLiveDictationPolicy,
  type CodevalancheLiveDictationReply,
  type CodevalancheLiveDictationRequest,
} from "../../../lib/codevalanche/voice/codevalancheVoiceLiveDictation.ts"
import {
  readCodevalancheRememberedDictationLanguage,
  rememberCodevalancheDictationLanguage,
} from "../../../lib/codevalanche/voice/codevalancheVoiceDictationLanguageMemory.ts"
import {
  acceptCodevalancheVoiceCloudOffer,
  resolveCodevalancheVoiceEngineDestination,
  shouldProbeCodevalancheVoiceCloudOffer,
  type CodevalancheVoiceDestination,
} from "./codevalancheComposerVoiceModel.ts"
import { saveCodevalancheDesktopVoicePatch, useCodevalancheDesktopVoicePreferences } from "./useCodevalancheDesktopVoicePreferences"
import {
  buildCodevalancheVoiceTranscribeBody,
  joinCodevalancheVoiceUploadTexts,
  splitCodevalancheVoiceWavForUpload,
  type CodevalancheVoiceTranscribeFields,
} from "./codevalancheVoiceTranscribeUpload.ts"
import { codevalancheRoutePath } from "../../../lib/generated/contracts/workspace-routes/index.ts"

const CODEVALANCHE_VOICE_TRANSCRIBE_ENDPOINT = codevalancheRoutePath("/api/codevalanche-desktop/voice/transcribe")

/**
 * #191: what `transcribe` rejects with is shown to the reader as it is (the recorder's refusal line), so a
 * transport failure ("Failed to fetch") is worded here, once, as the reader's sentence. A cancellation stays a
 * cancellation.
 *
 * Audit 7 Nov 2026: the native route reads JSON only (`codevalancheVoiceTranscribeUpload.ts`); the multipart
 * form sent here since L9b reached no route and every dictation failed.
 */
async function postCodevalancheVoiceTranscription(body: string, signal: AbortSignal | undefined): Promise<Response> {
  try {
    return await requestCodevalancheRoute(CODEVALANCHE_VOICE_TRANSCRIBE_ENDPOINT, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
      signal,
    })
  } catch (error) {
    if (signal?.aborted || (error instanceof Error && error.name === "AbortError")) throw error
    throw createCodevalancheStudioRequestError({}, studioT("studio.voice.transcribeFailed"))
  }
}

/**
 * One recording, sent as the consecutive pieces the route accepts. Each answer
 * is read by `read`, which returns that piece's result or throws; Stop between
 * two pieces sends no further piece.
 */
async function sendCodevalancheVoicePieces<P, T>(
  fields: CodevalancheVoiceTranscribeFields,
  clip: { readonly wav: Uint8Array; readonly durationMs: number },
  signal: AbortSignal | undefined,
  read: (response: Response, payload: P | null) => T,
): Promise<T[]> {
  const results: T[] = []
  for (const piece of splitCodevalancheVoiceWavForUpload(clip.wav, Math.round(clip.durationMs))) {
    signal?.throwIfAborted()
    const response = await postCodevalancheVoiceTranscription(buildCodevalancheVoiceTranscribeBody(fields, piece), signal)
    const payload = (await response.json().catch(() => null)) as P | null
    results.push(read(response, payload))
  }
  return results
}

/**
 * What the composer needs to fill the draft WHILE the user speaks: how live
 * this engine may be, and the request that carries a live clip.
 *
 * THE COST LAW STILL HOLDS. A hosted route (Groq, OpenAI) bills per request,
 * so it gets no interim previews and no decoder knobs — only settled phrases,
 * each sent once. The engine on this computer gets all of it.
 */
export type CodevalancheComposerLiveDictationBinding = {
  readonly policy: CodevalancheLiveDictationPolicy
  /** Measure an unmeasured local engine before the first words need it (`createCodevalancheLiveDictationSession`). */
  readonly probePace?: boolean
  transcribe(request: CodevalancheLiveDictationRequest): Promise<CodevalancheLiveDictationReply>
  writeSettledText?: (text: string) => string
  /** A language a session CONFIRMED; the next "detect" session starts in it. */
  rememberLanguage(tag: string): void
  /** Starts the local engine as the microphone opens; nothing for a hosted route. */
  warm(): void
}

/** The live policy for an engine and a Settings language; `null` when nothing can listen. */
export function resolveCodevalancheLiveDictationPolicy(input: {
  readonly destination: CodevalancheVoiceDestination | null
  readonly languageTag: string | null
  readonly rememberedLanguage: string | null
}): CodevalancheLiveDictationPolicy | null {
  if (!input.destination) return null
  const local = input.destination === "local"
  return {
    interim: local,
    reducedContext: local,
    language: input.languageTag
      ? { mode: "explicit", tag: input.languageTag }
      : local
        ? { mode: "detect", remembered: input.rememberedLanguage }
        : { mode: "engine" },
  }
}

export type CodevalancheComposerVoiceDictation = {
  readonly words?: DictionaryScope
  /** Drives whether the microphone renders, and which label it shows. */
  readonly engine: CodevalancheVoiceEngineResolution
  /**
   * The server has not answered yet for this model and destination: `engine`
   * reads "none" for now, and is not a verdict. Voice mode waits for the answer
   * instead of sending the person to Settings > Voice.
   */
  readonly engineChecking?: boolean
  /** The independent, strictly local route used by the hands-free button. */
  readonly handsFree?: {
    readonly engine: CodevalancheVoiceEngineResolution
    readonly checking: boolean
    readonly label: string
    requestEngine(): void
    /** Answers once the engine is ready (or could not start). */
    warm(): Promise<unknown>
    probeDecode(clip: { wav: Uint8Array; durationMs: number; signal?: AbortSignal }): Promise<number | null>
  }
  /**
   * Where the voice goes, in the user's words — "On this computer", "Groq" or
   * "OpenAI" — shown on every recording strip and on the hands-free bar.
   * `null` only when nothing can take the voice.
   */
  readonly engineLabel: string | null
  readonly destination: CodevalancheVoiceDestination | null
  /** Settings > Voice's spoken-reply preferences, in the voice-mode loop's shape. */
  readonly voiceModePreferences: CodevalancheVoiceModePreferences
  /** Hands-free was started with the Windows voice on purpose: it no longer offers the natural one. */
  readonly systemVoiceChosen?: boolean
  /**
   * The cloud provider that WOULD take the voice if the person said yes, while
   * this computer has no speech engine and the cloud fallback is off; `null`
   * when there is nothing to offer. See {@link CodevalancheVoiceCloudOffer}.
   */
  readonly cloudOffer?: CodevalancheVoiceCloudOffer | null
  transcribe(clip: {
    wav: Uint8Array
    durationMs: number
    sampleRate: number
    signal?: AbortSignal
  }): Promise<CodevalancheVoiceTranscriptionResult>
  /** The same, on the engine on this computer only, never the cloud fallback: hands-free's transcription. */
  transcribeLocalOnly?: CodevalancheVoiceModeInput["transcribe"]
  /** Live dictation into the composer; `null` while nothing can take the voice. */
  readonly live: CodevalancheComposerLiveDictationBinding | null
  /** Loads the local speech engine now (hands-free start); nothing for a cloud route. */
  warm(): void
  /** Times one decode on the engine on this computer, never a cloud fallback; absent for a cloud route. */
  probeDecode?(clip: { wav: Uint8Array; durationMs: number; signal?: AbortSignal }): Promise<number | null>
}

/**
 * Maintainer, 24 Nov 2026: a warning with acceptance before the voice is ever sent
 * to a cloud provider. A Groq or OpenAI key added for chat is not a choice to
 * send one's voice there, so the fallback is off until the person accepts
 * here (or in Settings > Voice). `label` is the provider's name as the server
 * resolved it for THIS conversation, so the warning names who would receive
 * the audio. `accept` turns the fallback on as the person's own choice, for
 * that provider only.
 */
export type CodevalancheVoiceCloudOffer = {
  readonly destination: "groq" | "openai"
  readonly label: string
  accept(): Promise<boolean>
}

/**
 * Starts UNAVAILABLE and becomes available only on a positive answer.
 *
 * Fail-closed while the probe is in flight, AND with no install invitation:
 * flashing "set up dictation" for the 40 ms before the server says an engine is
 * already installed is a worse first impression than a control that appears a
 * moment late.
 */
function readCodevalancheVoiceProbingEngine(): CodevalancheVoiceEngineResolution {
  return {
    kind: "none",
    reason: "local-not-installed",
    message: studioT("studio.voice.checkingEngine"),
    offerLocalInstall: false,
  }
}

/**
 * What the transcription route boils down to, from the composer's point of view.
 *
 * `offerLocalInstall` is carried rather than assumed: "no engine" and "no
 * engine you could ever install here" need opposite UI, and only the server
 * knows which one this machine is in.
 */
export type CodevalancheVoiceEngineProbe = {
  readonly available: boolean
  readonly label: string | null
  readonly engine: "local" | "provider" | null
  readonly providerId: string | null
  readonly reason: string
  readonly offerLocalInstall: boolean
  /** Why nothing can take the voice, when the route said; `null` otherwise. */
  readonly reasonCode?: CodevalancheVoiceUnavailableCode | null
}

const CODEVALANCHE_VOICE_UNAVAILABLE_CODES: readonly CodevalancheVoiceUnavailableCode[] = [
  "no-local-engine",
  "local-engine-failed",
  "no-groq-key",
  "no-openai-key",
  "openai-needs-openai-model",
]

/** Reduces the conversation-specific availability payload. */
export function readCodevalancheVoiceTranscribeProbe(payload: unknown): CodevalancheVoiceEngineProbe {
  const record = (payload ?? {}) as {
    available?: unknown
    label?: unknown
    engine?: unknown
    providerId?: unknown
    reason?: unknown
    reasonCode?: unknown
  }
  if (record.available === true) {
    return {
      available: true,
      label: typeof record.label === "string" ? record.label : null,
      engine: record.engine === "provider" ? "provider" : "local",
      providerId: typeof record.providerId === "string" ? record.providerId : null,
      reason: "",
      offerLocalInstall: false,
      reasonCode: null,
    }
  }
  const reasonCode = CODEVALANCHE_VOICE_UNAVAILABLE_CODES.includes(record.reasonCode as CodevalancheVoiceUnavailableCode)
    ? record.reasonCode as CodevalancheVoiceUnavailableCode
    : null
  return {
    available: false,
    label: null,
    engine: null,
    providerId: null,
    reason:
      typeof record.reason === "string" && record.reason.length > 0
        ? record.reason
        : studioT("studio.voice.noSpeechEngine"),
    // Only "this computer has no engine" is answered by the install
    // invitation. A missing key or a model that OpenAI cannot serve is fixed in
    // Settings > Voice, so the microphone says that instead (audit V-7). A
    // reply from a build that sends no code keeps the old open door.
    offerLocalInstall: reasonCode === null || reasonCode === "no-local-engine",
    reasonCode,
  }
}

/** The plain-words reason for a code, in the interface language. */
export function describeCodevalancheVoiceUnavailableCode(code: CodevalancheVoiceUnavailableCode): string {
  if (code === "no-local-engine") return studioT("studio.voice.reason.noLocalEngine")
  if (code === "local-engine-failed") return studioT("studio.voice.reason.localEngineFailed")
  if (code === "no-groq-key") return studioT("studio.voice.reason.noGroqKey")
  if (code === "no-openai-key") return studioT("studio.voice.reason.noOpenAiKey")
  return studioT("studio.voice.reason.openAiNeedsOpenAiModel")
}

/** "On this computer" / "Groq" / "OpenAI", in the interface language. */
export function describeCodevalancheVoiceDestinationLabel(destination: CodevalancheVoiceDestination): string {
  if (destination === "groq") return studioT("studio.voice.destination.groq")
  if (destination === "openai") return studioT("studio.voice.destination.openai")
  return studioT("studio.voice.destination.local")
}

/**
 * Turns a probe into the resolution the affordance reads.
 *
 * The server reports the actual engine and provider. The renderer preserves
 * that receipt; a paid provider is never relabelled as local.
 */
export function resolveCodevalancheVoiceProbeEngine(
  probe: CodevalancheVoiceEngineProbe,
): CodevalancheVoiceEngineResolution {
  if (probe.available && probe.engine === "provider" && probe.providerId) {
    return {
      kind: "provider",
      providerId: probe.providerId as Extract<
        CodevalancheVoiceEngineResolution,
        { kind: "provider" }
      >["providerId"],
      endpoint: "POST /v1/audio/transcriptions",
    }
  }
  if (probe.available) return { kind: "local" }
  return {
    kind: "none",
    reason: "local-not-installed",
    message: probe.reasonCode ? describeCodevalancheVoiceUnavailableCode(probe.reasonCode) : studioT("studio.voice.reason.localEngineFailed"),
    offerLocalInstall: probe.offerLocalInstall,
  }
}

/** `engine` is worded when it is read, so its sentence follows a change of the interface language. */
type EngineAnswer = { identity: string; engine: () => CodevalancheVoiceEngineResolution }

async function probeVoiceEngine(route: CodevalancheVoiceRoute, fallback: boolean, modelId?: string, fallbackTo?: CodevalancheVoiceCloudRecipient): Promise<EngineAnswer["engine"]> {
  const query = new URLSearchParams({ route, fallback: fallback ? "1" : "0", ...(fallback && fallbackTo ? { fallbackTo } : {}), ...(modelId !== undefined ? { modelId } : {}) })
  try {
    const response = await requestCodevalancheRoute(`${CODEVALANCHE_VOICE_TRANSCRIBE_ENDPOINT}?${query}`, { method: "GET", cache: "no-store" })
    const payload = await response.json().catch(() => null)
    const probe = readCodevalancheVoiceTranscribeProbe(response.ok ? payload : {
      available: false,
      reason: String(payload?.error ?? studioT("studio.voice.checkEngineFailed")),
    })
    return () => resolveCodevalancheVoiceProbeEngine(probe)
  } catch {
    return () => ({ kind: "none", reason: "local-not-installed", message: studioT("studio.voice.checkEngineFailed"), offerLocalInstall: route === "local" })
  }
}

export function useCodevalancheComposerVoiceDictation(
  modelId?: string,
  projectName?: string,
  workspaceTree?: readonly CodevalancheWorkspaceTreeEntry[],
  subject?: Parameters<typeof dictionaryScope>[0],
  projectId?: string,
): CodevalancheComposerVoiceDictation {
  const tenantId = subject?.tenantId
  const userId = subject?.userId
  const words = useMemo(() => dictionaryScope(tenantId && userId ? { tenantId, userId } : null, projectId), [tenantId, userId, projectId])
  const writeSettledText = useMemo(() => {
    let index: ReturnType<typeof indexCodevalancheVoiceProjectTree> | undefined
    return (text: string) => {
      return correctDictation(text, words, part => {
        index ??= indexCodevalancheVoiceProjectTree(projectName, workspaceTree ?? [])
        return writeCodevalancheVoiceCodeNames(part, index)
      })
    }
  }, [projectName, workspaceTree, words])
  // A dev case can state which engine resolved. Everything else -- the probe,
  // the route, the language, the upload -- stays exactly as shipped; only the
  // ANSWER the composer renders from is stood in for.
  const uiStateOverride = useCodevalancheStudioUiStateOverride()
  const [engineAnswer, setEngineAnswer] = useState<EngineAnswer | null>(null)
  const [localRequest, setLocalRequest] = useState<string | null>(null)
  const [localAnswer, setLocalAnswer] = useState<EngineAnswer | null>(null)
  // Settings > Voice, from the settings file, followed live. A choice saved in
  // the Settings dialog reaches this composer without a reload — the symptom of
  // it not following would be dictation that keeps going where the user just
  // told it not to, or keeps coming back in the language they changed away from.
  const voice = useCodevalancheDesktopVoicePreferences()
  const route = voice.route
  const cloudFallback = voice.cloudFallback
  // The provider the cloud warning was accepted for; no other receives the voice.
  const cloudFallbackTo = voice.cloudFallbackTo
  const dictationLanguage = resolveCodevalancheVoiceDictationLanguageChoice(voice.dictationLanguage)
  // Bumped when Settings > Voice says a key or an engine changed, so the
  // question below is asked again without a reload.
  const [destinationsRevision, setDestinationsRevision] = useState(0)
  const probeIdentity = JSON.stringify([route, cloudFallback, modelId, destinationsRevision, cloudFallbackTo ?? null])
  const { translator } = useCodevalancheStudioLocalization()
  // `translator` stands for the language of the sentence inside.
  const answeredEngine = useMemo(() => engineAnswer?.engine(), [engineAnswer, translator])
  const engine = answeredEngine && engineAnswer?.identity === probeIdentity ? answeredEngine : readCodevalancheVoiceProbingEngine()
  useEffect(() => {
    const bump = () => setDestinationsRevision((current) => current + 1)
    window.addEventListener(CODEVALANCHE_VOICE_DESTINATIONS_CHANGED_EVENT, bump)
    return () => window.removeEventListener(CODEVALANCHE_VOICE_DESTINATIONS_CHANGED_EVENT, bump)
  }, [])

  // N29, 13 Oct: NO MODEL YET, NO QUESTION YET. A composer that mounts holding
  // no model ("" whenever Settings names no default model in the cached list)
  // is about to be given one: the container restores the conversation's own
  // model in the passive effects of this same commit, which run after this
  // child's. The probe for "" went out first, was cancelled ~45 ms later and
  // asked again — one discarded request on every boot, holding one of
  // WebView2's six connections ~370 ms ahead of the first screen's reads.
  // Held until the mount's effects have run, it renders together with the
  // restored model and asks once, when the second probe used to. A composer
  // that mounts holding a model asks at once, as before; meanwhile the engine
  // reads "checking", never a verdict.
  const [mountEffectsRan, setMountEffectsRan] = useState(false)
  useEffect(() => {
    setMountEffectsRan(true)
  }, [])
  const probeHeld = !modelId && !mountEffectsRan

  useEffect(() => {
    if (probeHeld) return
    let cancelled = false
    void probeVoiceEngine(route, cloudFallback, modelId, cloudFallbackTo).then(answer => {
      if (!cancelled) setEngineAnswer({ identity: probeIdentity, engine: answer })
    })
    return () => {
      cancelled = true
    }
  }, [cloudFallback, cloudFallbackTo, destinationsRevision, modelId, probeHeld, probeIdentity, route])

  // The cloud offer: with no engine here and the fallback off (or accepted
  // for a provider that can no longer take it), ask what WOULD take the voice
  // with the fallback on. Nothing is recorded or sent by this question; it
  // only lets the warning name the provider before anyone agrees.
  const [cloudOfferAnswer, setCloudOfferAnswer] = useState<{ identity: string; destination: "groq" | "openai" | null } | null>(null)
  const engineSettled = engineAnswer?.identity === probeIdentity
  const askCloudOffer = shouldProbeCodevalancheVoiceCloudOffer({ route, cloudFallback, cloudFallbackTo, engine, settled: engineSettled })
  useEffect(() => {
    if (!askCloudOffer) return
    let cancelled = false
    void probeVoiceEngine("local", true, modelId).then(answer => {
      if (cancelled) return
      const would = resolveCodevalancheVoiceEngineDestination(answer())
      setCloudOfferAnswer({ identity: probeIdentity, destination: would === "groq" || would === "openai" ? would : null })
    })
    return () => {
      cancelled = true
    }
  }, [askCloudOffer, modelId, probeIdentity])
  const cloudOfferDestination = askCloudOffer && cloudOfferAnswer?.identity === probeIdentity ? cloudOfferAnswer.destination : null
  const cloudOffer = useMemo<CodevalancheVoiceCloudOffer | null>(() => cloudOfferDestination ? {
    destination: cloudOfferDestination,
    label: describeCodevalancheVoiceDestinationLabel(cloudOfferDestination),
    accept: () => saveCodevalancheDesktopVoicePatch(acceptCodevalancheVoiceCloudOffer(cloudOfferDestination)).catch(() => false),
  } : null, [cloudOfferDestination])

  // A local dictation verdict already answers Talk's question. A hosted
  // verdict cannot. Only an explicit Talk start pays for that second read.
  const separateLocalProbe = route !== "local" || (cloudFallback && engineAnswer?.identity === probeIdentity && engine.kind !== "local")
  const requestLocalEngine = useCallback(() => setLocalRequest(probeIdentity), [probeIdentity])
  useEffect(() => {
    if (!separateLocalProbe || localRequest !== probeIdentity) return
    let current = true
    void probeVoiceEngine("local", false, modelId).then(answer => {
      if (current) setLocalAnswer({ identity: probeIdentity, engine: answer })
    })
    return () => { current = false }
  }, [localRequest, modelId, probeIdentity, separateLocalProbe])

  const postTranscription = useCallback(
    async (clip: Parameters<CodevalancheVoiceModeInput["transcribe"]>[0], localOnly: boolean) => {
      // THE INTERFACE'S LANGUAGE IS NOT THE SPEAKER'S LANGUAGE.
      //
      // This sent the browser's interface language, which on an English
      // Windows is `en-US` — so speech dictated in Romanian reached the engine
      // tagged `en` and came back translated into English. The old comment here
      // defended the field as a hint the engine was free to overrule; it is
      // not. It sets the decoder's language token, and the decoder obeys.
      //
      // The tag now comes from what the user chose, and the default sends
      // nothing at all so the engine detects from the audio itself.
      // A language Settings names always wins; on "detect", hands-free may ask
      // for one short phrase to be decoded again in the conversation's language.
      const languageTag = resolveCodevalancheVoiceDictationLanguageTag(dictationLanguage) ?? clip.languageTag ?? null
      const preview = clip.partial === true && clip.fullQuality === false
      const extra: Record<string, string> = {}
      if (localOnly) {
        extra.purpose = clip.partial ? "interim" : "final"
        if (preview) extra.reducedContext = "1"
        else extra.decode = "full"
        if (!languageTag && (clip.detectLanguage ?? !preview)) extra.detectLanguage = "1"
      }
      const fields = {
        route: localOnly ? "local" : route,
        fallback: cloudFallback && !localOnly,
        fallbackTo: cloudFallbackTo,
        modelId,
        languageTag,
        extra,
      }

      const replies = await sendCodevalancheVoicePieces(fields, clip, clip.signal, (response, payload: {
        ok?: boolean; text?: string; detectedLanguage?: string | null; detectedLanguageConfidence?: number | null;
        noSpeechProbability?: number | null; avgLogprob?: number | null; engine?: string; error?: string
      } | null) => {
        if (!response.ok || payload?.ok !== true || typeof payload.text !== "string") {
          // The server's message is surfaced verbatim: it already names the
          // actionable cause ("add a key", "install the engine", "rate limited"),
          // and replacing it with a generic string here would throw that away.
          throw createCodevalancheStudioRequestError(payload, studioT("studio.voice.transcribeFailed"))
        }
        const text = localOnly ? joinCodevalancheVoiceTranscriptLines(payload.text) : payload.text
        return { text, detectedLanguage: payload.detectedLanguage ?? (localOnly ? languageTag : null),
          detectedLanguageConfidence: payload.detectedLanguageConfidence ?? null,
          noSpeechProbability: typeof payload.noSpeechProbability === "number" ? payload.noSpeechProbability : null,
          avgLogprob: typeof payload.avgLogprob === "number" ? payload.avgLogprob : null,
          engine: payload.engine }
      })
      const detected = replies.find(reply => reply.detectedLanguage)
      const noSpeechScores = replies.map(reply => reply.noSpeechProbability).filter((v): v is number => typeof v === "number" && Number.isFinite(v))
      const logprobScores = replies.map(reply => reply.avgLogprob).filter((v): v is number => typeof v === "number" && Number.isFinite(v))
      return {
        text: joinCodevalancheVoiceUploadTexts(replies.map((reply) => reply.text)),
        detectedLanguage: detected?.detectedLanguage ?? null,
        ...(localOnly ? {
          detectedLanguageConfidence: detected?.detectedLanguageConfidence ?? null,
          ...(noSpeechScores.length > 0 ? { noSpeechProbability: noSpeechScores.reduce((a, b) => a + b, 0) / noSpeechScores.length } : {}),
          ...(logprobScores.length > 0 ? { avgLogprob: logprobScores.reduce((a, b) => a + b, 0) / logprobScores.length } : {}),
        } : {}),
        engine: replies.at(-1)?.engine ?? "Unknown engine",
      }
    },
    [cloudFallback, cloudFallbackTo, dictationLanguage, modelId, route],
  )
  const transcribe = useCallback(async (clip: Parameters<typeof postTranscription>[0]) => {
    const answer = await postTranscription(clip, false)
    return { ...answer, text: writeSettledText(answer.text) }
  }, [postTranscription, writeSettledText])
  // HANDS-FREE IS LOCAL ONLY (owner's rule: no per-minute cost). It listens all
  // the time, so it never reaches a cloud engine: not the route chosen for
  // dictation, not the cloud fallback. Dictation keeps its own route.
  const transcribeLocalOnly = useCallback((clip: Parameters<typeof postTranscription>[0]) => postTranscription(clip, true), [postTranscription])

  // Read after mount, like every other storage read in the composer: a scope
  // whose storage throws must not take the render down over a hint. Only a
  // language a session confirmed is ever stored, under a versioned key: the
  // one a single short detection wrote before 12 Oct 2026 is not read again.
  const [rememberedLanguage, setRememberedLanguage] = useState<string | null>(null)
  useEffect(() => {
    setRememberedLanguage(readCodevalancheRememberedDictationLanguage(globalThis))
  }, [])
  const rememberLanguage = useCallback((tag: string) => {
    rememberCodevalancheDictationLanguage(globalThis, tag)
    setRememberedLanguage(readCodevalancheLiveDictationSubtag(tag))
  }, [])

  // One live clip: the same route, destination and model as `transcribe`,
  // plus what this clip is for. The language is the SESSION's choice — the
  // Settings language, or the one it detected — never a guess made here.
  const transcribeLive = useCallback(
    async (request: CodevalancheLiveDictationRequest): Promise<CodevalancheLiveDictationReply> => {
      const extra: Record<string, string> = { purpose: request.purpose }
      if (request.reducedContext) extra.reducedContext = "1"
      if (request.detectLanguage) extra.detectLanguage = "1"
      if (request.fullQuality) extra.decode = "full"
      const context = codevalancheVoiceDictationContext(
        workspaceTree ?? [], route === "local" && !cloudFallback && request.purpose === "final", request.contextPrompt,
      )
      if (context) extra.contextPrompt = context
      const fields = { route, fallback: cloudFallback, fallbackTo: cloudFallbackTo, modelId, languageTag: request.languageTag, extra }
      const replies = await sendCodevalancheVoicePieces(fields, request, request.signal, (response, payload: {
        ok?: boolean; text?: string; detectedLanguage?: string | null; detectedLanguageConfidence?: number | null; error?: string; reason?: string
      } | null): CodevalancheLiveDictationReply => {
        if (response.ok && payload?.ok === true && typeof payload.text === "string") {
          return { text: payload.text, detectedLanguage: payload.detectedLanguage ?? null, detectedLanguageConfidence: payload.detectedLanguageConfidence ?? null }
        }
        // A live clip that held no words is an empty phrase, not a failure.
        if (payload?.reason === "empty") return { text: "", detectedLanguage: null }
        throw createCodevalancheStudioRequestError(payload, studioT("studio.voice.transcribeFailed"))
      })
      if (replies.length === 1) return replies[0]!
      const detected = replies.find((reply) => reply.detectedLanguage)
      return {
        text: joinCodevalancheVoiceUploadTexts(replies.map((reply) => reply.text)),
        detectedLanguage: detected?.detectedLanguage ?? null,
        detectedLanguageConfidence: detected?.detectedLanguageConfidence ?? null,
      }
    },
    [cloudFallback, cloudFallbackTo, modelId, route, workspaceTree],
  )

  const warmEngine = useCallback((fallback: boolean): Promise<unknown> => {
    return requestCodevalancheRoute(CODEVALANCHE_VOICE_TRANSCRIBE_ENDPOINT, {
      method: "POST",
      headers: { "content-type": "application/json" },
      // The route refuses a body without a string model (`transcription.rs`).
      body: JSON.stringify({ action: "warm", route: "local", fallback, modelId: modelId ?? "" }),
    }).catch(() => undefined)
  }, [modelId])
  const warmLocal = useCallback(() => warmEngine(false), [warmEngine])
  const warm = useCallback(() => { if (route === "local") void warmEngine(cloudFallback) }, [cloudFallback, route, warmEngine])

  // Hands-free asks once, at start, whether this computer can show the words
  // while they are said. Only the engine here, and the cloud fallback is off:
  // a decode nobody said must cost nothing.
  const probeDecode = useCallback(async (clip: { wav: Uint8Array; durationMs: number; signal?: AbortSignal }) => {
    const languageTag = resolveCodevalancheVoiceDictationLanguageTag(dictationLanguage)
    const fields = { route: "local", fallback: false, modelId, languageTag }
    const startedAt = Date.now()
    const decoded = await sendCodevalancheVoicePieces(fields, clip, clip.signal, (response, payload: { ok?: boolean } | null) =>
      response.ok && payload?.ok === true)
    return decoded.every(Boolean) ? Date.now() - startedAt : null
  }, [dictationLanguage, modelId])

  // Memoized on the settings block, so the voice-mode loop receives a new
  // object only when a spoken-reply preference actually changed.
  const voiceModePreferences = useMemo(() => projectCodevalancheVoiceModePreferences(voice), [voice])

  const voiceOverride = uiStateOverride?.voiceDictation
  const resolvedEngine = voiceOverride?.engine ?? engine
  const destination = resolveCodevalancheVoiceEngineDestination(resolvedEngine)
  const liveLanguageTag = resolveCodevalancheVoiceDictationLanguageTag(dictationLanguage)
  const live = useMemo<CodevalancheComposerLiveDictationBinding | null>(() => {
    const policy = resolveCodevalancheLiveDictationPolicy({ destination, languageTag: liveLanguageTag, rememberedLanguage })
    // The engine on this computer is measured as the first frame arrives (`probePace`); a hosted route is never asked twice.
    return policy ? { policy, probePace: destination === "local", transcribe: transcribeLive, writeSettledText, rememberLanguage, warm } : null
  }, [destination, liveLanguageTag, rememberLanguage, rememberedLanguage, transcribeLive, warm, writeSettledText])
  return {
    words,
    engine: resolvedEngine,
    engineChecking: !voiceOverride?.engine && engineAnswer?.identity !== probeIdentity,
    handsFree: {
      engine: !voiceOverride?.engine && separateLocalProbe
        ? (localAnswer?.identity === probeIdentity ? localAnswer.engine() : readCodevalancheVoiceProbingEngine())
        : resolvedEngine,
      checking: !voiceOverride?.engine && (separateLocalProbe ? localAnswer : engineAnswer)?.identity !== probeIdentity,
      label: describeCodevalancheVoiceDestinationLabel("local"),
      requestEngine: requestLocalEngine,
      warm: warmLocal,
      probeDecode,
    },
    engineLabel: voiceOverride?.engineLabel ?? (destination ? describeCodevalancheVoiceDestinationLabel(destination) : null),
    destination,
    voiceModePreferences,
    systemVoiceChosen: voice.systemVoiceChosen === true,
    cloudOffer: voiceOverride?.engine ? null : cloudOffer,
    transcribe,
    transcribeLocalOnly,
    live,
    warm,
    ...(resolvedEngine.kind === "local" ? { probeDecode } : {}),
  }
}
