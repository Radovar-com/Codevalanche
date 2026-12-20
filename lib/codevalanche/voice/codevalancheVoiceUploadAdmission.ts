/**
 * Bounded admission for voice uploads — the seam that stops a microphone from
 * becoming a memory-exhaustion vector.
 *
 * THE DEFECT THIS PREVENTS. An upload route that reads the request body first
 * and checks limits second has already lost: by the time the check runs, the
 * bytes are in server memory. N concurrent recorders then multiply that by N.
 * A voice note is the easiest body in the product for a client to make large
 * (hold the button), and it is the only one produced by hardware the user does
 * not have to think about. So the bound is enforced BEFORE the body is touched:
 * `runBoundedCodevalancheVoiceUpload` decides admission from metadata alone, and the
 * refusal path returns without ever calling `readBody`.
 *
 * A refused upload is refused with a TYPED reason and a message. It is never
 * queued, never buffered "just in case", and never silently dropped — a third
 * concurrent upload that waits in RAM for a slot is exactly the unbounded
 * memory this gate exists to prevent.
 *
 * ---------------------------------------------------------------------------
 * The concurrency gate (`CodevalancheVoiceUploadAdmissionGate`) — its lease shape,
 * the `tryAcquire() -> release | null` contract, the idempotent release, and
 * `apps/server/src/voiceUploadAdmission.ts` (MIT licence).
 *
 * and depended on the `effect` runtime. Codevalanche has no such dependency, so the
 * lifecycle is a plain `try/finally`, which releases on throw for the same
 * bound in the gate at all — those lived scattered across the route and the
 * client — so a clip of a format nobody could transcribe still burned a slot
 * and a body read. Those three bounds are Codevalanche's, and they run before the
 * slot is taken so a malformed request cannot consume capacity.
 * ---------------------------------------------------------------------------
 */

/**
 * Two, not one: one in flight plus one the user just finished is the real
 * two-recorder case (a side chat and the main composer). Three is a client
 * that is either broken or hostile, and it is refused rather than queued.
 */
export const CODEVALANCHE_VOICE_MAX_CONCURRENT_UPLOADS = 2

export const CODEVALANCHE_VOICE_MAX_ENCODED_BYTES = 10 * 1024 * 1024

/**
 * Five minutes. This is a composer prompt, not a podcast — and the duration
 * bound is what stops an unattended tab from streaming until the byte bound
 * finally trips, which on a low-bitrate codec can take an hour.
 */
export const CODEVALANCHE_VOICE_MAX_RECORDING_MS = 5 * 60 * 1000

/**
 * Allowlist, not a blocklist. `MediaRecorder` picks the container per browser,
 * so this covers what real browsers emit — and refuses everything else. A
 * blocklist here would admit whatever format ships next.
 */
export const CODEVALANCHE_VOICE_ACCEPTED_MIME_TYPES = [
  "audio/wav",
  "audio/webm",
  "audio/ogg",
  "audio/mp4",
  "audio/mpeg",
] as const

export type CodevalancheVoiceUploadRefusalReason =
  | "invalid-metadata"
  | "unsupported-mime"
  | "too-long"
  | "too-large"
  | "at-capacity"

export type CodevalancheVoiceUploadRefusal = {
  admitted: false
  reason: CodevalancheVoiceUploadRefusalReason
  message: string
  /**
   * Transport status, decided here. A route that invents its own turns a
   * capacity refusal into a 500 and the client retries a bound into the ground.
   */
  status: 400 | 413 | 415 | 429
}

export type CodevalancheVoiceUploadLease = {
  admitted: true
  /** Idempotent. Calling it twice must not free two slots. */
  release: () => void
  /** Hard ceiling the body reader must not exceed, whatever metadata claimed. */
  maxBytes: number
}

export type CodevalancheVoiceUploadDecision = CodevalancheVoiceUploadLease | CodevalancheVoiceUploadRefusal

export type CodevalancheVoiceUploadMetadata = {
  mimeType: string
  durationMs: number
  /**
   * Client-DECLARED encoded size. Checked here so a body that announces itself
   * as too large is refused for free, and checked AGAIN against the actual
   * bytes after reading, because a declaration is not a measurement.
   */
  byteLength: number
}

/**
 * A counting semaphore with no queue. The missing queue is the point: waiting
 * requests hold their bodies somewhere, and "somewhere" is server memory.
 */
export class CodevalancheVoiceUploadAdmissionGate {
  #active = 0
  readonly #maxConcurrent: number

  constructor(maxConcurrent: number = CODEVALANCHE_VOICE_MAX_CONCURRENT_UPLOADS) {
    if (!Number.isSafeInteger(maxConcurrent) || maxConcurrent < 1) {
      throw new Error("Voice upload concurrency must be a positive integer.")
    }
    this.#maxConcurrent = maxConcurrent
  }

  get maxConcurrent(): number {
    return this.#maxConcurrent
  }

  /**
   * Returns a release function, or `null` when the bound is reached.
   *
   * The returned release closes over its own `released` flag rather than
   * comparing identities on the gate: a caller that releases twice (a `finally`
   * plus an error path, the classic) would otherwise decrement twice and the
   * bound would grow by one every time it happened. That is how a bound becomes
   * unbounded — quietly, one double-release at a time.
   */
  tryAcquire(): (() => void) | null {
    if (this.#active >= this.#maxConcurrent) return null
    this.#active += 1
    let released = false
    return () => {
      if (released) return
      released = true
      this.#active -= 1
    }
  }
}

/** The process-wide gate. One bound, shared by every voice upload path. */
export const codevalancheVoiceUploadAdmissionGate = new CodevalancheVoiceUploadAdmissionGate()

/**
 * `audio/webm;codecs=opus` is what Chrome actually hands you. Comparing the raw
 * header against the allowlist refuses every real recording from every real
 * browser — a fail-closed bug that looks like "voice just doesn't work".
 */
export function normalizeCodevalancheVoiceMimeType(mimeType: string): string {
  const [base] = String(mimeType ?? "").split(";")
  return (base ?? "").trim().toLowerCase()
}

export function isCodevalancheVoiceMimeTypeAccepted(mimeType: string): boolean {
  const normalized = normalizeCodevalancheVoiceMimeType(mimeType)
  return (CODEVALANCHE_VOICE_ACCEPTED_MIME_TYPES as readonly string[]).includes(normalized)
}

/**
 * Pure metadata bounds. Costs nothing, holds nothing, and runs before the
 * capacity slot so a malformed request cannot consume one.
 *
 * Returns `null` when the metadata is admissible — the caller still has to ask
 * the gate for a slot.
 */
export function checkCodevalancheVoiceUploadMetadata(
  metadata: CodevalancheVoiceUploadMetadata,
): CodevalancheVoiceUploadRefusal | null {
  if (
    !Number.isSafeInteger(metadata.durationMs) ||
    metadata.durationMs < 0 ||
    !Number.isSafeInteger(metadata.byteLength) ||
    metadata.byteLength < 1
  ) {
    return {
      admitted: false,
      reason: "invalid-metadata",
      message: "Voice upload metadata is invalid.",
      status: 400,
    }
  }
  if (!isCodevalancheVoiceMimeTypeAccepted(metadata.mimeType)) {
    return {
      admitted: false,
      reason: "unsupported-mime",
      message: `Codevalanche cannot accept "${normalizeCodevalancheVoiceMimeType(metadata.mimeType)}" audio.`,
      status: 415,
    }
  }
  if (metadata.durationMs > CODEVALANCHE_VOICE_MAX_RECORDING_MS) {
    return {
      admitted: false,
      reason: "too-long",
      message: `Voice notes are limited to ${formatCodevalancheVoiceLimitMinutes()} minutes.`,
      status: 413,
    }
  }
  if (metadata.byteLength > CODEVALANCHE_VOICE_MAX_ENCODED_BYTES) {
    return {
      admitted: false,
      reason: "too-large",
      message: `Voice notes are limited to ${formatCodevalancheVoiceLimitMegabytes()} MB.`,
      status: 413,
    }
  }
  return null
}

/**
 * The one admission door. Metadata bounds first (free, and refusing here keeps
 * a bad request from burning capacity), then the concurrency slot.
 */
export function admitCodevalancheVoiceUpload(input: {
  gate: CodevalancheVoiceUploadAdmissionGate
  metadata: CodevalancheVoiceUploadMetadata
}): CodevalancheVoiceUploadDecision {
  const boundsRefusal = checkCodevalancheVoiceUploadMetadata(input.metadata)
  if (boundsRefusal) {
    return boundsRefusal
  }
  const release = input.gate.tryAcquire()
  if (!release) {
    return {
      admitted: false,
      reason: "at-capacity",
      message: "Too many voice uploads are already in progress. Try again shortly.",
      status: 429,
    }
  }
  return { admitted: true, release, maxBytes: CODEVALANCHE_VOICE_MAX_ENCODED_BYTES }
}

export type CodevalancheVoiceUploadRun<T> = { admitted: true; value: T } | CodevalancheVoiceUploadRefusal

/**
 * Admission, then body, then use — in that order, and the order is the whole
 * point.
 *
 * ORDERING INVARIANT: `readBody` is reached only through the admitted branch.
 * A refusal returns above it, so nothing is buffered for a request that was
 * never going to be served. Moving the body read above the decision — or
 * reading it "to get the size" — reintroduces the exact unbounded-memory
 * defect this module exists to close.
 */
export async function runBoundedCodevalancheVoiceUpload<T>(input: {
  gate: CodevalancheVoiceUploadAdmissionGate
  metadata: CodevalancheVoiceUploadMetadata
  /** Must stop reading at `maxBytes`. Its result is verified below regardless. */
  readBody: (maxBytes: number) => Promise<Uint8Array>
  use: (bytes: Uint8Array) => Promise<T>
}): Promise<CodevalancheVoiceUploadRun<T>> {
  const decision = admitCodevalancheVoiceUpload({ gate: input.gate, metadata: input.metadata })
  if (!decision.admitted) {
    return decision
  }
  try {
    const bytes = await input.readBody(decision.maxBytes)
    // A declared size is not a measurement, and a body reader that ignores its
    // own limit is a bug we must survive rather than trust.
    if (bytes.byteLength > decision.maxBytes) {
      return {
        admitted: false,
        reason: "too-large",
        message: `Voice notes are limited to ${formatCodevalancheVoiceLimitMegabytes()} MB.`,
        status: 413,
      }
    }
    return { admitted: true, value: await input.use(bytes) }
  } finally {
    // `finally`, not the happy path: a throw inside `use` must not strand a
    // slot, or the bound erodes to zero after a handful of provider errors.
    decision.release()
  }
}

/** Derived from the constant so the copy cannot drift from the enforcement. */
export function formatCodevalancheVoiceLimitMinutes(): number {
  return Math.round(CODEVALANCHE_VOICE_MAX_RECORDING_MS / 60_000)
}

/** Derived from the constant for the same reason. */
export function formatCodevalancheVoiceLimitMegabytes(): number {
  return Math.round(CODEVALANCHE_VOICE_MAX_ENCODED_BYTES / (1024 * 1024))
}
