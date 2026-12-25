import { codevalancheRouteFetch, requestCodevalancheRoute } from "../../../lib/client-runtime/codevalancheRouteRequest.ts"
import type { CodevalancheVoiceFrame } from "../../../lib/codevalanche/voice/codevalancheVoiceAudioFrames.ts"
import { encodeCodevalancheVoiceBase64 } from "./codevalancheVoiceTranscribeUpload.ts"
import { codevalancheRoutePath } from "../../../lib/generated/contracts/workspace-routes/index.ts"

const ENDPOINT = codevalancheRoutePath("/api/codevalanche-desktop/voice/activity")
const BATCH_SAMPLES = 1600
// Two 20 ms capture frames already contain a complete 512-sample Silero window.
const RESPONSIVE_BATCH_SAMPLES = 640
const FRESH_MS = 300
// Two seconds below even the quieter verified interruption floor. Capture
// and the frame clock keep running while the neural stream is asleep.
const QUIET_FRAMES = 100
const QUIET_PEAK = 0.0003
const RETRY_BASE_MS = 500
const RETRY_MAX_MS = 5000

type Batch = { samples: Int16Array; originals: readonly Int16Array[]; audioAt: number }

function sessionUUID(): string {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID()
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80
  const hex = [...bytes].map(byte => byte.toString(16).padStart(2, "0")).join("")
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

/** Separate from the detector's rotating audio stream. Renew only while
 * hands-free owns the floor, including the gaps between answers. */
export function focusDesktopVoiceMedia(view: Window, request = requestCodevalancheRoute) {
  const sessionId = sessionUUID()
  let finished = false
  let timer: number | undefined
  const send = (active: boolean) => request(ENDPOINT, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: "mediaFocus", sessionId, active }),
    keepalive: !active,
    timeoutMs: 2000,
  })
  /** Whether the host said it will never hold media focus for this session. */
  async function refused() {
    const response = await send(true)
    if (response.ok && (await response.json()).supported === false) return true
    return [400, 401, 403, 404].includes(response.status)
  }
  async function renew() {
    if (finished) return
    // Optional, independent of capture and playback: a lost request is simply renewed again.
    if (await refused().catch(() => false)) return
    if (!finished) timer = view.setTimeout(renew, 2500)
  }
  function release() {
    if (finished) return
    finished = true
    view.clearTimeout(timer)
    view.removeEventListener("pagehide", release)
    void send(false).catch(() => {})
  }
  view.addEventListener("pagehide", release)
  void renew()
  return release
}

export function createCodevalancheVoiceNeuralActivityClient(options: {
  fetch?: typeof fetch
  now?: () => number
  onAnalyzed?: (samples: readonly Int16Array[], probability: number) => void
} = {}) {
  const request = options.fetch ?? codevalancheRouteFetch
  const now = options.now ?? Date.now
  let sessionId = sessionUUID()
  let sequence = 0
  let generation = 0
  let disposed = false
  let inFlight: AbortController | null = null
  let collecting = new Int16Array(BATCH_SAMPLES)
  let originals: Int16Array[] = []
  let collected = 0
  let quietFrames = 0
  let pending: Batch | null = null
  let latest: { probability: number; audioAt: number; receivedAt: number } | null = null
  let sessionMayExist = false
  let disabled = false
  let nextRetryAt = 0
  let transportFailures = 0
  // No speaker model on this computer (a voice folder from an older version), or a host that does not know the
  // question: asked once, then never again for this stream.
  let voiceprintAbsent = false

  function close(id: string) {
    void request(ENDPOINT, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "close", sessionId: id }), keepalive: true }).catch(() => {})
  }

  function reset() {
    const old = sessionId
    const shouldClose = sessionMayExist
    generation += 1
    inFlight?.abort()
    inFlight = null
    sessionId = sessionUUID()
    sequence = 0
    sessionMayExist = false
    originals = []
    collected = 0
    pending = null
    latest = null
    if (shouldClose) close(old)
  }

  function encode(samples: Int16Array): string {
    const bytes = new Uint8Array(samples.length * 2)
    const view = new DataView(bytes.buffer)
    for (let i = 0; i < samples.length; i++) view.setInt16(i * 2, samples[i] ?? 0, true)
    return encodeCodevalancheVoiceBase64(bytes)
  }

  function send(batch: Batch) {
    if (disposed || disabled || now() < nextRetryAt) return
    const controller = new AbortController()
    inFlight = controller
    const sentGeneration = generation
    const sentSequence = sequence++
    const sentSessionId = sessionId
    sessionMayExist = true
    let failureStatus: number | null = null
    void request(ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "analyze", sessionId: sentSessionId, sequence: sentSequence, audioBase64: encode(batch.samples) }),
      signal: controller.signal,
    }).then(async response => {
      if (!response.ok) { failureStatus = response.status; throw new Error("neural_activity_unavailable") }
      const body: unknown = await response.json()
      if (disposed || sentGeneration !== generation) return
      if (!body || typeof body !== "object") throw new Error("neural_activity_invalid_response")
      const value = body as Record<string, unknown>
      if (value.ok !== true || value.sequence !== sentSequence) throw new Error("neural_activity_invalid_response")
      transportFailures = 0
      if (typeof value.probability === "number" && Number.isFinite(value.probability) && value.probability >= 0 && value.probability <= 1 && now() - batch.audioAt <= FRESH_MS) {
        latest = { probability: value.probability, audioAt: batch.audioAt, receivedAt: now() }
        if (batch.originals.length > 0) options.onAnalyzed?.(batch.originals, value.probability)
      }
    }).catch(() => {
      if (disposed || sentGeneration !== generation) return
      // A first sequence rejected with a conflict never established our stream.
      // Only the owner may close it. Busy, closed and out-of-sequence streams
      // recover on a fresh id after the same bounded delay as a lost connection.
      if (failureStatus === 403 || (failureStatus === 409 && sentSequence === 0)) sessionMayExist = false
      if (failureStatus === 404 || failureStatus === 503) disabled = true
      else {
        transportFailures = Math.min(transportFailures + 1, 5)
        nextRetryAt = now() + Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** (transportFailures - 1))
      }
      reset()
    }).finally(() => {
      if (disposed || sentGeneration !== generation || inFlight !== controller) return
      inFlight = null
      const next = pending
      pending = null
      if (next) send(next)
    })
  }

  function observe(frame: CodevalancheVoiceFrame, listening = true, preferFresh = false) {
    if (disposed || frame.samples.length !== 320) return
    if (disabled || now() < nextRetryAt) return
    if (listening && !preferFresh && frame.peak < QUIET_PEAK && frame.rms < QUIET_PEAK) {
      quietFrames += 1
      // Retire both the pending score and the speaker history. A later
      // utterance must never be scored against a stream with a time gap.
      if (quietFrames === QUIET_FRAMES) reset()
      if (quietFrames >= QUIET_FRAMES) return
    } else {
      quietFrames = 0
    }
    collecting.set(frame.samples, collected)
    if (listening) originals.push(frame.samples)
    collected += frame.samples.length
    const target = preferFresh && !inFlight ? RESPONSIVE_BATCH_SAMPLES : BATCH_SAMPLES
    if (collected < target) return
    // A mixed batch can still recognize speech over playback. It cannot certify
    // the onset of a listening turn, since its peak might be the speaker itself.
    const next = { samples: collecting.subarray(0, collected), originals: originals.length * frame.samples.length === collected ? originals : [], audioAt: now() }
    collecting = new Int16Array(BATCH_SAMPLES)
    originals = []
    collected = 0
    if (!inFlight) send(next)
    else if (!pending) pending = next
    else {
      // A third 100 ms batch means inference is behind real time. Restart the
      // stream so state never silently skips a chunk of microphone audio.
      reset()
      send(next)
    }
  }

  function probability(): number | null {
    if (!latest || now() - latest.audioAt > FRESH_MS || now() - latest.receivedAt > FRESH_MS) return null
    return latest.probability
  }

  /**
   * Whose voice the last `milliseconds` of this stream were: the native side's speaker embedding, how much speech
   * it stands on and how loud that speech was (0 to 1). Null when it cannot say (too little speech, nothing heard yet, no model): never a throw,
   * and never a reason for the listening itself to stop.
   */
  async function voiceprint(milliseconds: number): Promise<{ embedding: number[]; speechMs: number; level: number | null } | null> {
    if (disposed || disabled || voiceprintAbsent || !sessionMayExist || !Number.isFinite(milliseconds)) return null
    const asked = sessionId
    try {
      const response = await request(ENDPOINT, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "voiceprint", sessionId: asked, milliseconds: Math.min(30_000, Math.max(200, Math.round(milliseconds))) }),
      })
      if (disposed || asked !== sessionId) return null
      if (response.status === 404 || response.status === 400) { voiceprintAbsent = true; return null }
      if (!response.ok) return null
      const body = await response.json() as { ok?: unknown; embedding?: unknown; speechMs?: unknown; level?: unknown } | null
      if (disposed || asked !== sessionId || body?.ok !== true || !Array.isArray(body.embedding) || typeof body.speechMs !== "number") return null
      const embedding = body.embedding as unknown[]
      if (embedding.length === 0 || !embedding.every(value => typeof value === "number" && Number.isFinite(value))) return null
      return { embedding: embedding as number[], speechMs: body.speechMs, level: typeof body.level === "number" && Number.isFinite(body.level) ? body.level : null }
    } catch {
      return null
    }
  }

  function dispose() {
    if (disposed) return
    disposed = true
    generation += 1
    inFlight?.abort()
    inFlight = null
    originals = []
    pending = null
    latest = null
    if (sessionMayExist) close(sessionId)
  }

  return { observe, probability, voiceprint, dispose }
}
