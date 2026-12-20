/**
 * Voice mode: a ring buffer of what the loop actually did, for the binary.
 *
 * WHY THIS EXISTS. Every interesting voice-mode defect is inaudible from the
 * outside. "The reply was cut off" has at least four causes that look identical
 * to a listener: the speech engine errored, the watchdog fired, a second reply
 * cancelled the first, or the microphone heard the assistant's own voice and
 * called it an interruption. The one that shipped (2026-09-06) was the last, and
 * it could not be told from the others without numbers — the measured level of
 * the frame that triggered barge-in, against the level the assistant's own
 * playback was producing at that moment.
 *
 * A log line is not enough, because the shell's renderer console is not readable
 * on an installed EXE without attaching a debugger. So the loop keeps its last
 * few hundred events in memory and exposes them read-only at
 * `window.__codevalancheVoiceTrace()`. The integrator opens voice mode, talks,
 * and pastes the array.
 *
 * PURE AND BOUNDED. No timers, no DOM, no I/O. The clock is an argument. The
 * buffer has a hard cap, so a long session cannot grow it: this is a diagnostic,
 * not a ledger, and a diagnostic that leaks memory is a defect of its own.
 *
 * WHAT IS DELIBERATELY NOT RECORDED. No audio, no samples, and no transcript
 * text beyond its word count. The trace is meant to be pasted into an issue, and
 * a diagnostic that carries what the user said into a bug report is a privacy
 * defect wearing a helpful hat.
 */

/** The default depth. ~200 events covers several full turns. */
export const CODEVALANCHE_VOICE_TRACE_CAPACITY = 200

export type CodevalancheVoiceTraceEntry = {
  /** Milliseconds since the trace was created. Relative: no wall clock leaks. */
  readonly atMs: number
  /** A short machine-readable name, e.g. "phase", "speak", "barge-in". */
  readonly kind: string
  /** Numbers and short enums only. Never audio, never transcript text. */
  readonly detail: Readonly<Record<string, string | number | boolean | null>>
}

export type CodevalancheVoiceTrace = {
  /**
   * `at` is a reading of the same clock taken earlier, for an event noticed
   * after it happened: the last voiced frame is only known to have been the
   * last once the turn has ended.
   */
  record(kind: string, detail?: Readonly<Record<string, string | number | boolean | null>>, at?: number): void
  entries(): readonly CodevalancheVoiceTraceEntry[]
  clear(): void
}

export type CodevalancheVoiceTraceOptions = {
  readonly capacity?: number
  /** Monotonic-enough clock. Defaults to `Date.now`. */
  now?(): number
}

/**
 * Rounds a level to something readable without pretending to precision that a
 * 20 ms RMS window does not have. Five decimals: an echo floor of 0.00612 and
 * a barge-in frame of 0.0431 must both stay legible.
 */
export function roundCodevalancheVoiceTraceLevel(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.round(value * 100_000) / 100_000
}

export function createCodevalancheVoiceTrace(
  options: CodevalancheVoiceTraceOptions = {},
): CodevalancheVoiceTrace {
  const capacity = Math.max(1, Math.floor(options.capacity ?? CODEVALANCHE_VOICE_TRACE_CAPACITY))
  const now = options.now ?? (() => Date.now())
  const origin = now()
  let entries: CodevalancheVoiceTraceEntry[] = []

  return {
    record(kind, detail, at) {
      const time = typeof at === "number" && Number.isFinite(at) ? at : now()
      entries.push({ atMs: Math.max(0, Math.round(time - origin)), kind, detail: detail ?? {} })
      if (entries.length > capacity) entries = entries.slice(entries.length - capacity)
    },
    entries: () => entries.map((entry) => ({ ...entry, detail: { ...entry.detail } })),
    clear() {
      entries = []
    },
  }
}

/**
 * The latency marks of one hands-free turn, in the order they normally happen.
 * The replay harness reads these by name, so they are named once, here.
 *
 * - `speech_end`: the last frame the detector called voiced (recorded late,
 *   with that frame's time, once the turn has ended).
 * - `turn_end`: the loop decided the turn is over and handed the audio on.
 * - `transcript_final`: the engine's text for the turn came back.
 * - `sent`: the composer admitted the words (run, queue or steer).
 * - `ack_audio_start`: a cached acknowledgement started to sound.
 * - `agent_first_text`: the first text of the agent's reply was on screen.
 * - `spoken_block_ready`: the words to say were known and handed to the voice.
 * - `first_audio_out`: the reply's first sound started.
 * - `bargein_onset`: the first frame of the user talking over the reply.
 * - `bargein_duck` / `bargein_stop`: the reply was lowered / stopped.
 */
export const CODEVALANCHE_VOICE_TRACE_MARKS = [
  "speech_end",
  "turn_end",
  "transcript_final",
  "sent",
  "ack_audio_start",
  "agent_first_text",
  "spoken_block_ready",
  "first_audio_out",
  "bargein_onset",
  "bargein_duck",
  "bargein_stop",
] as const
export type CodevalancheVoiceTraceMark = typeof CODEVALANCHE_VOICE_TRACE_MARKS[number]

/**
 * How long each step of one hands-free turn took, in milliseconds after the
 * person stopped speaking (`speech_end`); null for a step that did not happen.
 * This is what is felt in a conversation, and the only way to tune it is to
 * read it off real turns on a real computer, so the page hands it to main.log
 * with each reply's first sound (11 Nov 2026).
 */
export type CodevalancheVoiceTurnTimes = {
  /** The loop decided the turn was over (the silence it waited for). */
  readonly turnEndMs: number | null
  /** The acknowledgement started to sound. */
  readonly ackMs: number | null
  /** The words of the turn were known. */
  readonly transcriptMs: number | null
  /** The composer took the words. */
  readonly sentMs: number | null
  /** The agent's first text was on screen. */
  readonly agentTextMs: number | null
  /** The words to say were handed to the voice. */
  readonly spokenReadyMs: number | null
  /** The reply's first sound. */
  readonly audioMs: number
  /**
   * The pauses inside the person's words: how many times they paused for 300 ms or more and went on in the same
   * utterance, and the longest of those. Read against the silence that ends a turn (700 ms): pauses that stay
   * well under it say the wait could be shorter, pauses close to it say it is cutting people off.
   */
  readonly pauses: number
  readonly longestPauseMs: number | null
  /** How many times the person's words ended before this reply: more than one means they went on after a turn had ended. */
  readonly turnEnds: number
}

/** A pause inside an utterance worth marking (`pause_resumed`): what the loop itself calls a pause. */
export const CODEVALANCHE_VOICE_TRACE_PAUSE_MS = 300

/** A reply's first sound later than this after the last words is not that turn's answer. */
const CODEVALANCHE_VOICE_TURN_TIMES_MAX_MS = 180_000

/**
 * The times of the turn whose reply just started to sound: the newest
 * `first_audio_out` in the trace, measured from the `speech_end` before it.
 * Null when that sound is not the first answer to those words (a later part
 * of a reply, a reply nobody asked for by voice) or the marks are incomplete.
 */
export function summarizeCodevalancheVoiceTurnTimes(
  entries: readonly CodevalancheVoiceTraceEntry[],
): CodevalancheVoiceTurnTimes | null {
  let audio = -1
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    if (entries[index]!.kind === "first_audio_out") { audio = index; break }
  }
  if (audio < 0) return null
  let start = -1
  for (let index = audio - 1; index >= 0; index -= 1) {
    const kind = entries[index]!.kind
    // An earlier sound since those words: this one is a later part of the same answer.
    if (kind === "first_audio_out") return null
    if (kind === "speech_end") { start = index; break }
  }
  if (start < 0) return null
  const origin = entries[start]!.atMs
  const audioMs = entries[audio]!.atMs - origin
  if (!(audioMs >= 0) || audioMs > CODEVALANCHE_VOICE_TURN_TIMES_MAX_MS) return null
  const first = (kind: CodevalancheVoiceTraceMark): number | null => {
    for (let index = start + 1; index < audio; index += 1) {
      if (entries[index]!.kind === kind) return Math.max(0, entries[index]!.atMs - origin)
    }
    return null
  }
  // The pauses the person went on after, in the utterance that ends at `start` (marked while it was being said).
  const pauses: number[] = []
  for (let index = start - 1; index >= 0; index -= 1) {
    const entry = entries[index]!
    if (entry.kind === "turn_end" || entry.kind === "first_audio_out" || entry.kind === "sent") break
    const ms = entry.kind === "pause_resumed" ? entry.detail?.ms : null
    if (typeof ms === "number" && Number.isFinite(ms)) pauses.push(ms)
  }
  let turnEnds = 0
  for (let index = audio - 1; index >= 0 && entries[index]!.kind !== "first_audio_out"; index -= 1) {
    if (entries[index]!.kind === "turn_end") turnEnds += 1
  }
  return {
    turnEndMs: first("turn_end"),
    ackMs: first("ack_audio_start"),
    transcriptMs: first("transcript_final"),
    sentMs: first("sent"),
    agentTextMs: first("agent_first_text"),
    spokenReadyMs: first("spoken_block_ready"),
    audioMs,
    pauses: pauses.length,
    longestPauseMs: pauses.length ? Math.max(...pauses) : null,
    turnEnds,
  }
}

/** The property the shell exposes. Named once so the hook and a reader agree. */
export const CODEVALANCHE_VOICE_TRACE_GLOBAL = "__codevalancheVoiceTrace"

/** Where the scope keeps its one trace. Not enumerable, not configurable. */
const CODEVALANCHE_VOICE_TRACE_STORE = "__codevalancheVoiceTraceStore"

/**
 * The scope's ONE trace, created on first use and never taken down.
 *
 * WHY PER SCOPE AND NOT PER MOUNT. The hook used to own a trace and publish a
 * reader for the life of its mount. A surface that unmounts the composer —
 * the packaged Settings › Provide Feedback flow, 2026-09-06 — then read
 * `null` and the diagnostics bundle carried no trace at all, exactly when
 * someone was trying to report a voice problem. Here the trace outlives every
 * mount, keeps the history across them (a bug report after two voice sessions
 * shows both), and the reader is installed once for good.
 *
 * A scope that cannot hold a property (frozen, locked down) gets a fresh,
 * unpublished trace: voice mode still works, only the report cannot see it.
 */
export function resolveCodevalancheVoiceTraceForScope(
  scope: unknown,
  create: () => CodevalancheVoiceTrace = () => createCodevalancheVoiceTrace(),
): CodevalancheVoiceTrace {
  if (!scope || typeof scope !== "object") return create()
  const target = scope as Record<string, unknown>
  const existing = target[CODEVALANCHE_VOICE_TRACE_STORE]
  if (existing && typeof existing === "object" && typeof (existing as CodevalancheVoiceTrace).record === "function") {
    return existing as CodevalancheVoiceTrace
  }
  const trace = create()
  try {
    Object.defineProperty(target, CODEVALANCHE_VOICE_TRACE_STORE, {
      value: trace,
      enumerable: false,
      configurable: false,
      writable: false,
    })
  } catch {
    return trace
  }
  // Installed for the life of the scope: the disposer is deliberately dropped.
  publishCodevalancheVoiceTrace(target, trace)
  return trace
}

/**
 * Publishes a read-only accessor on the scope.
 *
 * A FUNCTION rather than an array, and a COPY rather than the buffer, because
 * anything reachable from `window` in a shell that runs the user's own agent is
 * reachable by page script too: handing out the live array would let a reader
 * mutate the evidence. Returns a disposer, so a hook that unmounts does not
 * leave a dangling reader pointing at a dead loop.
 */
export function publishCodevalancheVoiceTrace(
  scope: unknown,
  trace: CodevalancheVoiceTrace,
): () => void {
  if (!scope || typeof scope !== "object") return () => {}
  const target = scope as Record<string, unknown>
  const previous = target[CODEVALANCHE_VOICE_TRACE_GLOBAL]
  try {
    target[CODEVALANCHE_VOICE_TRACE_GLOBAL] = () => trace.entries()
  } catch {
    // A frozen or locked-down scope is not a reason to fail voice mode.
    return () => {}
  }
  return () => {
    try {
      if (previous === undefined) delete target[CODEVALANCHE_VOICE_TRACE_GLOBAL]
      else target[CODEVALANCHE_VOICE_TRACE_GLOBAL] = previous
    } catch {
      // Same: losing the accessor is not worth throwing on unmount.
    }
  }
}

/**
 * Reads the trace back off a scope, for the diagnostics bundle.
 *
 * Defensive to the point of paranoia because it runs inside the diagnostics
 * collector, where anything that throws costs the user the WHOLE report — and
 * the report is what they were told to send.
 */
export function readCodevalancheVoiceTrace(
  scope: unknown,
): readonly CodevalancheVoiceTraceEntry[] | null {
  if (!scope || typeof scope !== "object") return null
  const reader = (scope as Record<string, unknown>)[CODEVALANCHE_VOICE_TRACE_GLOBAL]
  if (typeof reader !== "function") return null
  try {
    const value = (reader as () => unknown)()
    return Array.isArray(value) ? (value as readonly CodevalancheVoiceTraceEntry[]) : null
  } catch {
    return null
  }
}
