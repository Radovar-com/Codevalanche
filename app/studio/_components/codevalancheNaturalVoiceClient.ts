"use client"

import { translateCodevalancheStudio as studioT } from "../../../lib/localization/codevalancheStudioLocalization.ts"
import {
  CODEVALANCHE_NATURAL_VOICE_DOWNLOAD_TOKEN,
  CODEVALANCHE_NATURAL_VOICE_ENDPOINT,
  type CodevalancheNaturalVoiceId,
  type CodevalancheNaturalVoiceLanguage,
  type CodevalancheNaturalVoiceStatus,
} from "../../../lib/codevalanche/voice/codevalancheNaturalVoiceContract.ts"
import { runAfterCodevalancheStudioBootAdmission } from "../../../lib/ui/codevalancheStudioBackgroundReads.ts"

type ClientScope = { readonly fetch: (input: string, init: RequestInit) => Promise<Response> }
type Options = { readonly signal?: AbortSignal }
type NaturalVoiceOperation = "status" | "install" | "cancel" | "preview" | "speech"
const FAILURE_COPY = {
  status: ["studio.voice.naturalError.status", "CV-NV-STATUS"],
  install: ["studio.voice.naturalError.download", "CV-NV-DOWNLOAD"],
  cancel: ["studio.voice.naturalError.cancel", "CV-NV-CANCEL"],
  preview: ["studio.voice.naturalError.preview", "CV-NV-PREVIEW"],
  speech: ["studio.voice.naturalError.speech", "CV-NV-SPEECH"],
  auth: ["studio.voice.naturalError.auth", "CV-NV-AUTH"],
  permission: ["studio.voice.naturalError.permission", "CV-NV-PERMISSION"],
  missing: ["studio.voice.naturalError.missing", "CV-NV-MISSING"],
  busy: ["studio.voice.naturalError.busy", "CV-NV-BUSY"],
  installBusy: ["studio.voice.naturalError.installBusy", "CV-NV-INSTALL-BUSY"],
  integrity: ["studio.voice.naturalError.integrity", "CV-NV-INTEGRITY"],
  store: ["studio.voice.naturalError.store", "CV-NV-STORE"],
  start: ["studio.voice.naturalError.start", "CV-NV-START"],
  request: ["studio.voice.naturalError.request", "CV-NV-REQUEST"],
  response: ["studio.voice.naturalError.response", "CV-NV-RESPONSE"],
  connection: ["studio.voice.naturalError.connection", "CV-NV-CONNECTION"],
  timeout: ["studio.voice.naturalError.timeout", "CV-NV-TIMEOUT"],
  playback: ["studio.voice.naturalError.playback", "CV-NV-PLAYBACK"],
} as const
type NaturalVoiceFailureReason = keyof typeof FAILURE_COPY

function naturalVoiceFailureMessage(reason: NaturalVoiceFailureReason): string {
  const [key, code] = FAILURE_COPY[reason]
  return `${studioT(key)} (${code})`
}

export class CodevalancheNaturalVoiceError extends Error {
  readonly operation: NaturalVoiceOperation
  readonly reason: NaturalVoiceFailureReason
  constructor(operation: NaturalVoiceOperation, reason: NaturalVoiceFailureReason) {
    super(naturalVoiceFailureMessage(reason))
    this.name = "CodevalancheNaturalVoiceError"
    this.operation = operation
    this.reason = reason
  }
  get displayMessage(): string { return naturalVoiceFailureMessage(this.reason) }
}

// These are the service's existing public status causes, not arbitrary error text.
// An unrecognized body never becomes visible, even if it contains a stack or path.
const KNOWN_FAILURES = new Map<string, NaturalVoiceFailureReason>([
  ["Another window is installing natural voices", "installBusy"],
  ["Natural voice asset integrity check failed", "integrity"],
  ["Natural voice assets failed integrity verification; reinstall them", "integrity"],
  ["Natural voice store is unsafe or unreadable", "store"],
  ["Natural voice model could not load", "start"],
  ["natural_voice_not_installed", "missing"],
  ["Download natural voices in Settings → Voice first.", "missing"],
  ["The local voice is busy. Try again shortly.", "busy"],
  ["voice_playback_unavailable", "playback"],
])

export function describeCodevalancheNaturalVoiceError(operation: NaturalVoiceOperation, error?: unknown,
  options?: { readonly status?: number; readonly reason?: NaturalVoiceFailureReason }): CodevalancheNaturalVoiceError {
  if (error instanceof CodevalancheNaturalVoiceError) return operation === error.operation ? error
    : new CodevalancheNaturalVoiceError(operation, error.reason === error.operation ? operation : error.reason)
  const text = error instanceof Error ? error.message : typeof error === "string" ? error : ""
  const statusReason = options?.status === 401 ? "auth" : options?.status === 403 ? "permission"
    : options?.status === 409 ? "missing" : options?.status === 429 ? "busy"
      : options?.status === 400 || options?.status === 413 ? "request" : undefined
  return new CodevalancheNaturalVoiceError(operation, options?.reason ?? statusReason ?? KNOWN_FAILURES.get(text) ?? operation)
}

async function request<T>(scope: ClientScope, operation: NaturalVoiceOperation, method: "GET" | "POST", body: object | undefined,
  options: Options | undefined, consume: (response: Response) => Promise<T>, timeoutMs = 5_000,
  priority?: RequestPriority): Promise<T> {
  const controller = new AbortController()
  const abort = () => controller.abort()
  options?.signal?.addEventListener("abort", abort, { once: true })
  if (options?.signal?.aborted) abort()
  const timeout = setTimeout(abort, timeoutMs)
  try {
    const response = await scope.fetch(CODEVALANCHE_NATURAL_VOICE_ENDPOINT, {
      method,
      credentials: "same-origin",
      cache: "no-store",
      ...(body ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}),
      ...(priority ? { priority } : {}),
      signal: controller.signal,
    })
    return await consume(response)
  } catch (error) {
    if (options?.signal?.aborted) throw error
    throw describeCodevalancheNaturalVoiceError(operation, error, {
      reason: controller.signal.aborted ? "timeout" : error instanceof TypeError ? "connection" : undefined,
    })
  } finally {
    clearTimeout(timeout)
    options?.signal?.removeEventListener("abort", abort)
  }
}

async function readStatus(response: Response, operation: NaturalVoiceOperation): Promise<CodevalancheNaturalVoiceStatus> {
  const body: unknown = await response.json().catch(() => null)
  if (!response.ok || !body || typeof body !== "object" || (body as { ok?: unknown }).ok !== true) {
    throw describeCodevalancheNaturalVoiceError(operation, (body as { error?: unknown } | null)?.error,
      { status: response.status, reason: response.ok ? "response" : undefined })
  }
  const status = body as Partial<CodevalancheNaturalVoiceStatus>
  if (!["missing", "downloading", "ready", "failed"].includes(status.state ?? "") ||
      typeof status.downloadedBytes !== "number" || typeof status.totalBytes !== "number" ||
      !Array.isArray(status.voices)) throw describeCodevalancheNaturalVoiceError(operation, undefined, { reason: "response" })
  return status as CodevalancheNaturalVoiceStatus
}

export async function getCodevalancheNaturalVoiceStatus(scope: ClientScope, options?: Options): Promise<CodevalancheNaturalVoiceStatus> {
  return request(scope, "status", "GET", undefined, options, response => readStatus(response, "status"))
}

/**
 * N26 (13 Oct 2026): the voice-mode speaker's status read. The speaker is
 * created with the composer, so this GET used to go out in the boot's burst
 * (~960 ms on the owner's main.log) and hold one of the WebView's six per-host
 * connections for ~260 ms while the permission request the first prompt waits
 * on queued 0.4-1.3 s behind the boot's reads. The answer only decides which
 * voice a reply is read in, so it waits for the boot's request budget and, once
 * out, yields at low priority. The 5 s bound starts when the request does, not
 * while it waits. The Settings panel keeps `getCodevalancheNaturalVoiceStatus`:
 * it renders a download's progress.
 */
export function getCodevalancheNaturalVoiceStatusAfterBoot(scope: ClientScope, options?: Options): Promise<CodevalancheNaturalVoiceStatus> {
  return runAfterCodevalancheStudioBootAdmission(
    () => request(scope, "status", "GET", undefined, options, response => readStatus(response, "status"), 5_000, "low"),
    options?.signal,
  )
}

export async function installCodevalancheNaturalVoices(scope: ClientScope, options?: Options): Promise<CodevalancheNaturalVoiceStatus> {
  return request(scope, "install", "POST", { action: "install", confirmationToken: CODEVALANCHE_NATURAL_VOICE_DOWNLOAD_TOKEN }, options, response => readStatus(response, "install"))
}

export async function cancelCodevalancheNaturalVoiceInstall(scope: ClientScope, options?: Options): Promise<CodevalancheNaturalVoiceStatus> {
  return request(scope, "cancel", "POST", { action: "cancel" }, options, response => readStatus(response, "cancel"))
}

export async function speakCodevalancheNaturalVoice(
  scope: ClientScope,
  input: {
    readonly text: string
    readonly voiceId: CodevalancheNaturalVoiceId
    readonly rate: number
    readonly language?: CodevalancheNaturalVoiceLanguage
    readonly signal?: AbortSignal
  },
): Promise<Uint8Array> {
  const body = { action: "speak", text: input.text, voiceId: input.voiceId, rate: input.rate, ...(input.language ? { language: input.language } : {}) }
  return request(scope, "speech", "POST", body, input,
    async response => {
      if (!response.ok || !response.headers.get("content-type")?.toLowerCase().includes("audio/wav")) {
        const body: unknown = await response.json().catch(() => null)
        throw describeCodevalancheNaturalVoiceError("speech", (body as { error?: unknown } | null)?.error,
          { status: response.status, reason: response.ok ? "response" : undefined })
      }
      return new Uint8Array(await response.arrayBuffer())
    }, 45_000)
}

/** Hands-free: load the natural voice now and keep it loaded; speaks nothing. */
export async function warmCodevalancheNaturalVoice(scope: ClientScope, options?: Options): Promise<void> {
  await request(scope, "speech", "POST", { action: "warm" }, options, async () => undefined, 30_000, "low")
}
