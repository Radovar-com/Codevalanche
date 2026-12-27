/**
 * One transcription client for every backend Codevalanche can reach.
 *
 * WHY ONE CLIENT COVERS ALL OF THEM. whisper.cpp's bundled server speaks the
 * OpenAI audio shape on purpose — launched with `--request-path /v1/audio
 * --inference-path /transcriptions` it exposes a literal
 * `POST /v1/audio/transcriptions`. Groq's transcription API is the same shape.
 * OpenAI's is the shape. So the local engine, the free-tier accelerator and the
 * paid route differ by a base URL and an Authorization header, and nothing
 * else. Writing three clients would have produced three sets of error handling,
 * three multipart encoders, and three ways to be subtly wrong about language.
 *
 * THE DEFECT THIS PREVENTS. A per-provider client is where "works locally,
 * fails in production" is born: the local path gets exercised on every dev
 * machine daily and the cloud path gets exercised the day it ships. Sharing the
 * transport means the local engine is a live test of the cloud engine's code.
 *
 * WHAT IS DELIBERATELY NOT HERE. No key storage, no provider selection, no
 * fallback. This module is handed a resolved endpoint and a resolved credential
 * and it makes one request. Choosing between engines is
 * `codevalancheVoiceTranscriptionContract.ts`; choosing to fall back is nobody's —
 * Codevalanche does not silently reroute a user's voice to a service they did not
 * pick.
 */

import {
  joinCodevalancheVoiceTranscriptLines,
  type CodevalancheVoiceTranscriptionRequest,
  type CodevalancheVoiceTranscriptionResult,
} from "./codevalancheVoiceTranscriptionContract.ts"
import { createCodevalancheOutboundFetch, discardCodevalancheOutboundResponse } from "../../runtime/codevalancheOutboundHttpClient.ts"
import { assertCodevalancheVoiceCredentialTargetCurrent } from "./codevalancheVoiceCredentialBinding.ts"

export { joinCodevalancheVoiceTranscriptLines }

const codevalancheVoiceSpeechUploadFetch = createCodevalancheOutboundFetch("speech_upload")

export type CodevalancheVoiceOpenAiCompatibleFetch =
  ReturnType<typeof createCodevalancheOutboundFetch>

/** Typed so a surface can tell "add a key" from "the engine is down". */
export type CodevalancheVoiceTranscriptionErrorKind =
  | "unauthorized"
  | "unavailable"
  | "rate-limited"
  | "rejected"
  | "empty"

export class CodevalancheVoiceTranscriptionError extends Error {
  readonly kind: CodevalancheVoiceTranscriptionErrorKind
  readonly status: number | null
  constructor(kind: CodevalancheVoiceTranscriptionErrorKind, message: string, status: number | null = null) {
    super(message)
    this.name = "CodevalancheVoiceTranscriptionError"
    this.kind = kind
    this.status = status
  }
}

export type CodevalancheVoiceOpenAiCompatibleTarget = {
  /** Base URL up to and including `/v1`. No trailing slash. */
  readonly baseUrl: string
  /** Model name the backend expects. whisper.cpp ignores it; the clouds do not. */
  readonly model: string
  /** Bearer credential, or `null` for a loopback engine that needs none. */
  readonly apiKey: string | null
  /** Shown to the user while recording, and in the receipt afterwards. */
  readonly label: string
  readonly timeoutMs?: number
}

/** Groq's free tier makes this the cheapest hosted route for a user. */
export const CODEVALANCHE_VOICE_GROQ_TARGET = {
  baseUrl: "https://api.groq.com/openai/v1",
  model: "whisper-large-v3-turbo",
  label: "Groq · whisper-large-v3-turbo",
} as const

export const CODEVALANCHE_VOICE_OPENAI_TARGET = {
  baseUrl: "https://api.openai.com/v1",
  model: "gpt-4o-transcribe",
  label: "OpenAI · gpt-4o-transcribe",
} as const

/** The local speech engine: whisper.cpp on this machine's loopback. */
export function isCodevalancheVoiceLoopbackTarget(target: Pick<CodevalancheVoiceOpenAiCompatibleTarget, "baseUrl">): boolean {
  try {
    const host = new URL(target.baseUrl).hostname
    return host === "127.0.0.1" || host === "localhost" || host === "[::1]" || host === "::1"
  } catch {
    return false
  }
}

/** 90 s: a five-minute clip on a cold CPU model genuinely takes over a minute. */
const CODEVALANCHE_VOICE_DEFAULT_TIMEOUT_MS = 90_000

/**
 * Sends one clip and returns its transcript.
 *
 * `language` is sent only when the caller was TOLD it, never when it merely
 * inferred it. Whisper commits to a language token once and decodes the whole
 * clip conditioned on it, so the field is a lock, not a bias.
 *
 * WHAT A WRONG LOCK ACTUALLY DOES (owner, 2026-09-04). The composer passed the
 * browser's `navigator.language`, which on an English Windows reads `en-US`.
 * Romanian speech decoded under an English token does not come back as broken
 * Romanian — it comes back as fluent English. The owner dictated a paragraph in
 * Romanian, the agent received an English translation of it, and because the
 * Romanian was never text anywhere there was nothing to notice the loss in.
 * The line looked like an accuracy improvement and read like one in review.
 *
 * So the tag reaches here from what a user chose in Settings, and its absence
 * means detection. Anything else — the interface language, a locale guess, a
 * hardcoded default — is a wrong lock waiting for the first speaker it does not
 * describe.
 */
export async function transcribeWithCodevalancheVoiceOpenAiCompatible(
  target: CodevalancheVoiceOpenAiCompatibleTarget,
  request: CodevalancheVoiceTranscriptionRequest,
  fetchImpl: CodevalancheVoiceOpenAiCompatibleFetch = codevalancheVoiceSpeechUploadFetch,
): Promise<CodevalancheVoiceTranscriptionResult> {
  const form = new FormData()
  // `Blob` over the exact bytes: passing a Node Buffer here produces a part
  // with no content type, which whisper.cpp's multipart parser accepts and the
  // hosted services reject with an opaque 400.
  form.append(
    "file",
    new Blob([request.clip.wav as BlobPart], { type: "audio/wav" }),
    "codevalanche-voice.wav",
  )
  form.append("model", target.model)
  const loopback = isCodevalancheVoiceLoopbackTarget(target)
  const decoding = loopback ? request.decoding : undefined
  const verbose = decoding?.responseFormat === "verbose_json"
  form.append("response_format", verbose ? "verbose_json" : "json")
  // Live dictation's knobs reach ONLY the engine on this computer: they are
  // whisper.cpp server fields. A hosted service is never sent a field it would
  // reject or bill differently for (codevalancheVoiceTranscriptionContract.ts).
  if (decoding) {
    const audioCtx = decoding.audioCtx
    if (typeof audioCtx === "number" && Number.isInteger(audioCtx) && audioCtx > 0 && audioCtx < 1500) {
      form.append("audio_ctx", String(audioCtx))
    }
    const increment = decoding.temperatureIncrement
    if (typeof increment === "number" && Number.isFinite(increment) && increment >= 0) {
      form.append("temperature", "0")
      form.append("temperature_inc", String(increment))
    }
  }
  if (request.languageTag) {
    // The API wants a bare language subtag (`ro`), not a full BCP-47 tag
    // (`ro-RO`); sending the region makes some backends fall back to detection
    // silently, which looks like the parameter working right up until it does
    // not.
    form.append("language", request.languageTag.split("-")[0] ?? request.languageTag)
  } else if (loopback) {
    // ABSENCE IS NOT DETECTION ON whisper.cpp (owner, 2026-09-06). Its server
    // fills a missing `language` with its own default, which shipped as
    // English, so "let the engine detect" decoded Romanian under the English
    // token and returned a translation. The loopback engine is asked for
    // detection in so many words. The hosted services reject `auto` and
    // detect on absence, so they keep the bare omission.
    form.append("language", "auto")
  }
  if (request.vocabularyHint) {
    form.append("prompt", request.vocabularyHint)
  }

  const controller = new AbortController()
  const timeout = setTimeout(
    () => controller.abort(),
    target.timeoutMs ?? CODEVALANCHE_VOICE_DEFAULT_TIMEOUT_MS,
  )
  // The caller's signal must also abort us — otherwise cancelling a recording
  // leaves an in-flight upload running and the transcript lands in a draft the
  // user already abandoned.
  if (request.signal?.aborted) controller.abort()
  const abortFromCaller = () => controller.abort()
  request.signal?.addEventListener("abort", abortFromCaller, { once: true })

  try {
    assertCodevalancheVoiceCredentialTargetCurrent(target)
    let response: Response
    try {
      response = await fetchImpl(`${target.baseUrl}/audio/transcriptions`, {
        beforeDispatch: () => assertCodevalancheVoiceCredentialTargetCurrent(target),
        method: "POST",
        headers: target.apiKey ? { Authorization: `Bearer ${target.apiKey}` } : undefined,
        body: form,
        signal: controller.signal,
        redirect: "follow",
      })
    } catch (error) {
      assertCodevalancheVoiceCredentialTargetCurrent(target)
      throw new CodevalancheVoiceTranscriptionError(
        "unavailable",
        (error as { name?: string } | null)?.name === "AbortError"
          ? "Transcription timed out."
          : `Could not reach ${target.label}.`,
      )
    }

    if (!response.ok) {
      await discardCodevalancheOutboundResponse(response)
      // The status is mapped to something the user can act on. A raw
      // "Request failed with status 401" tells them nothing about which of their
      // keys is wrong or whether waiting would help.
      if (response.status === 401 || response.status === 403) {
        throw new CodevalancheVoiceTranscriptionError(
          "unauthorized",
          `${target.label} rejected the credential. Check the API key in Settings.`,
          response.status,
        )
      }
      if (response.status === 429) {
        throw new CodevalancheVoiceTranscriptionError(
          "rate-limited",
          `${target.label} is rate limited. Try again in a moment.`,
          response.status,
        )
      }
      if (response.status >= 500) {
        throw new CodevalancheVoiceTranscriptionError(
          "unavailable",
          `${target.label} is unavailable right now.`,
          response.status,
        )
      }
      throw new CodevalancheVoiceTranscriptionError(
        "rejected",
        `${target.label} refused that recording.`,
        response.status,
      )
    }

    let payload: unknown
    try {
      payload = await response.json()
    } catch {
      payload = null
    }
    if (controller.signal.aborted) throw new CodevalancheVoiceTranscriptionError("unavailable", "Transcription timed out.")
    const reply = readCodevalancheVoiceTranscriptionReply(payload, verbose)
    const text = reply ? joinCodevalancheVoiceTranscriptLines(reply.text) : ""
    if (!reply || !text) {
      // An empty transcript is a REFUSAL, not an empty success. Appending "" to
      // the draft would leave the user staring at an unchanged composer with no
      // idea whether anything was heard.
      throw new CodevalancheVoiceTranscriptionError(
        "empty",
        "No speech was recognised in that recording.",
      )
    }

    return {
      text,
      detectedLanguage: reply.detectedLanguage,
      detectedLanguageConfidence: reply.detectedLanguageConfidence,
      engine: target.label,
    }
  } finally {
    clearTimeout(timeout)
    request.signal?.removeEventListener("abort", abortFromCaller)
  }
}

function fields(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function scalarString(value: unknown): value is string {
  return typeof value === "string" && !/[\uD800-\uDFFF]/u.test(value)
}

export function readCodevalancheVoiceTranscriptionReply(value: unknown, verbose: boolean) {
  if (!fields(value) || !Object.hasOwn(value, "text") || !scalarString(value.text) || !value.text.trim()) return null
  const language = Object.hasOwn(value, "language") && scalarString(value.language) ? value.language : null
  const top = verbose && Object.hasOwn(value, "language_probabilities")
    ? readCodevalancheVoiceTopLanguage(value.language_probabilities)
    : null
  return {
    text: value.text,
    detectedLanguage: top?.language ?? language,
    detectedLanguageConfidence: top?.probability ?? null,
  }
}

/** The subtag with the highest probability, or `null` when none is readable. */
export function readCodevalancheVoiceMostProbableLanguage(probabilities: unknown): string | null {
  return readCodevalancheVoiceTopLanguage(probabilities)?.language ?? null
}

function readCodevalancheVoiceTopLanguage(probabilities: unknown): { language: string; probability: number } | null {
  if (!fields(probabilities)) return null
  let best: string | null = null
  let bestProbability = -1
  for (const [code, value] of Object.entries(probabilities)) {
    if (!/^[a-z]{2,3}$/.test(code) || typeof value !== "number" || !Number.isFinite(value)) continue
    if (value > bestProbability) {
      best = code
      bestProbability = value
    }
  }
  return best === null ? null : { language: best, probability: bestProbability }
}
