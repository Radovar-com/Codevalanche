import type { BackgroundWorkLine, BackgroundWorkState, BackgroundWorkTask } from "../generated/contracts/agent-message/run-notices.ts"
import type { MeasuredTiming } from "../generated/contracts/engine-measurements.ts"
/**
 * Two provider-neutral envelopes a native harness runtime may put on the run's
 * stdout stream, and the readers the Studio working row uses.
 *
 * WHY THESE EXIST.
 *
 * RC-4 (QUAL-LOCAL-AGENTIC-20260902): a deterministic facade refusal —
 * `codevalanche_llama_server_executable_missing` — was retried ten times by
 * Claude Code over about three minutes while Studio showed only "Running
 * desktop agent". The typed status was in the event journal the whole time;
 * nothing carried it to the row a user is looking at. `HarnessTransportError`
 * is that carrier, and it says whether the harness is still retrying, so the
 * row can show "retrying" rather than implying the run already failed.
 *
 * RC-5: `speedTier` in the local catalog is a static 1-5 editorial rating and
 * must NEVER be rendered as a rate. A real tokens/second needs two MEASURED
 * numbers from the runtime that produced the tokens. `codevalanche-engine-
 * control` publishes them as a `usage.codevalanche` extension on its facades;
 * `HarnessGenerationSpeed` is the neutral shape they travel in, and the reader
 * refuses anything partial so the UI can only ever render a measurement.
 *
 * Both envelopes are DESCRIPTIVE. Nothing here decides a run's outcome, and
 * every normalizer degrades to `null` rather than to a coerced number.
 */

export const CODEVALANCHE_HARNESS_TRANSPORT_ERROR_FORMAT = "codevalanche.harness_transport_error.v1"
export const CODEVALANCHE_HARNESS_GENERATION_SPEED_FORMAT = "codevalanche.harness_generation_speed.v1"
export const CODEVALANCHE_HARNESS_WAITING_FORMAT = "codevalanche.harness_waiting.v1"

export type CodevalancheHarnessTransportErrorSource = "claude_cli" | "codex_cli"

/**
 * E3/4: the Gemini actor's capacity retry policy (actors/gemini.rs) writes a
 * transport error frame with `source: "gemini_cli"`; only that frame carries it.
 */
type CodevalancheHarnessRetryFrameSource = CodevalancheHarnessTransportErrorSource | "gemini_cli"

export type CodevalancheHarnessTransportError = {
  readonly format: typeof CODEVALANCHE_HARNESS_TRANSPORT_ERROR_FORMAT
  readonly source: CodevalancheHarnessRetryFrameSource
  /**
   * `true` while the HARNESS says it will try again, `false` for a terminal
   * refusal. A deterministic refusal the engine marked `x-should-retry: false`
   * arrives here as `false` on its first and only appearance, which is what
   * lets the row say the real reason instead of a spinner.
   */
  readonly retryable: boolean
  /** 1-based attempt number when the harness reports one. */
  readonly attempt: number | null
  /** HTTP status when the harness reports one. */
  readonly status: number | null
  /** Typed error code when the payload carries one (never invented). */
  readonly code: string | null
  /** One redacted line the user can act on. */
  readonly reason: string
  /**
   * Q83 (lot D — D6): the harness's own retry budget for this request
   * (Claude Code's `max_retries`), so the row can say "retry 2 of 5". Null
   * when the harness does not say — and on every envelope written before this.
   */
  readonly maxAttempts: number | null
  /**
   * Q83: how long the harness waits before the next try (Claude Code's
   * `retry_delay_ms`, which is at least what the provider's `Retry-After`
   * asked for). Null when not reported.
   */
  readonly retryDelayMs: number | null
  /**
   * Q83: the provider the request went to, in the words the person knows it by
   * ("Z.ai", "DeepSeek", "Anthropic"). Null when the run cannot name one — a
   * local engine, or a harness that does not say.
   */
  readonly provider: string | null
}

/** The fields an older writer (or a harness that does not say) may leave out. */
type CodevalancheHarnessTransportErrorOptionalField = "maxAttempts" | "retryDelayMs" | "provider"

export type CodevalancheHarnessGenerationSpeed = {
  readonly format: typeof CODEVALANCHE_HARNESS_GENERATION_SPEED_FORMAT
  readonly source: CodevalancheHarnessTransportErrorSource
} & Required<MeasuredTiming>

/**
 * W2-H48: the turn is alive and the model has not spoken yet.
 *
 * WHY IT EXISTS. A local turn's first minutes are spent reading the prompt.
 * Nothing describes that: the transport envelope above only speaks when
 * something goes WRONG, and the speed envelope only speaks when the turn is
 * over. So the row showed either a spinner or — after a reconnect — the reason
 * the previous attempt died, for the whole time the model was working. On
 * 2026-09-13 that read "Harness retrying: stream disconnected before
 * completion" while Qwen3.8-27B was prefilling a 42 KB request perfectly well.
 *
 * It is DESCRIPTIVE, like its two neighbours: it decides nothing, it carries a
 * size and a duration, and it is the product's own clock rather than a claim
 * about the engine's internals.
 */
export type CodevalancheHarnessWaiting =
  | {
    readonly format: typeof CODEVALANCHE_HARNESS_WAITING_FORMAT
    readonly source: CodevalancheHarnessTransportErrorSource
    /** The model is reading the prompt. */
    readonly phase: "prefill"
    /** The turn's estimated prompt size, or null when nothing measured one. */
    readonly promptTokens: number | null
    /** How long the turn has been waiting, by the product's clock. */
    readonly elapsedMs: number
  }
  | {
    readonly format: typeof CODEVALANCHE_HARNESS_WAITING_FORMAT
    readonly source: CodevalancheHarnessTransportErrorSource
    /**
     * L2-G (H94): the engine is loading this run's model, before the harness
     * exists. Emitted only while the engine's own runtime snapshot answers
     * `starting` for the run's tag (codexCliExternalAgentProvider.ts). On
     * 0.2.7778 that stretch was ~91 s between `run.enter` and `spawn.start`,
     * and the row said only "Starting desktop agent".
     */
    readonly phase: "loading"
    /** The catalog label of the model being loaded, or null when none is known. */
    readonly modelLabel: string | null
    /** How long the load has been observed, by the product's clock. */
    readonly elapsedMs: number
  }
  | {
    readonly format: typeof CODEVALANCHE_HARNESS_WAITING_FORMAT
    readonly source: CodevalancheHarnessTransportErrorSource
    /**
     * Check of 1.1.58: another conversation's turn is answering on another
     * local model; this run waits for it (never interrupting it), then loads
     * its own model. Before, it failed after 180 s.
     */
    readonly phase: "queued" | "turn"
    /** The catalog label of the model this run will load, or null when none is known. */
    readonly modelLabel: string | null
    /** How long this run has been waiting, by the product's clock. */
    readonly elapsedMs: number
  }
  | {
    readonly format: typeof CODEVALANCHE_HARNESS_WAITING_FORMAT
    readonly source: CodevalancheHarnessTransportErrorSource
    /** The owner's answer was received; the project's other automation ends first. */
    readonly phase: "automation"
    readonly elapsedMs: number
  }

const MAX_REASON_LENGTH = 400

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function readNonNegativeInteger(value: unknown): number | null {
  return Number.isSafeInteger(value) && (value as number) >= 0 ? value as number : null
}

function readPositiveInteger(value: unknown): number | null {
  const parsed = readNonNegativeInteger(value)
  return parsed !== null && parsed > 0 ? parsed : null
}

/**
 * The engine-control usage extension, read from any object that may carry it.
 *
 * `usage.codevalanche = { promptTokens, promptMs, predictedTokens, predictedMs }`.
 * ALL FOUR are required and all four must be safe non-negative integers; the
 * two `predicted*` values must additionally be > 0, because they are the only
 * pair a rate can be divided by. A partial extension yields `null` — half a
 * measurement is not a slower measurement, it is no measurement.
 */
export function readCodevalancheEngineUsageExtension(usage: unknown): Required<MeasuredTiming> | null {
  if (!isRecord(usage)) return null
  const extension = isRecord(usage.codevalanche) ? usage.codevalanche : null
  if (!extension) return null
  const promptTokens = readNonNegativeInteger(extension.promptTokens)
  const promptMs = readNonNegativeInteger(extension.promptMs)
  const predictedTokens = readPositiveInteger(extension.predictedTokens)
  const predictedMs = readPositiveInteger(extension.predictedMs)
  if (promptTokens === null || promptMs === null || predictedTokens === null || predictedMs === null) {
    return null
  }
  return { promptTokens, promptMs, predictedTokens, predictedMs }
}

export function buildCodevalancheHarnessGenerationSpeedEnvelope(input: {
  readonly source: CodevalancheHarnessTransportErrorSource
  readonly usage: unknown
}): string | null {
  const measured = readCodevalancheEngineUsageExtension(input.usage)
  if (!measured) return null
  return JSON.stringify({
    format: CODEVALANCHE_HARNESS_GENERATION_SPEED_FORMAT,
    source: input.source,
    ...measured,
  } satisfies CodevalancheHarnessGenerationSpeed)
}

export function buildCodevalancheHarnessTransportErrorEnvelope(
  error: Omit<CodevalancheHarnessTransportError, "format" | CodevalancheHarnessTransportErrorOptionalField>
    & Partial<Pick<CodevalancheHarnessTransportError, CodevalancheHarnessTransportErrorOptionalField>>,
): string {
  return JSON.stringify({
    format: CODEVALANCHE_HARNESS_TRANSPORT_ERROR_FORMAT,
    source: error.source,
    retryable: error.retryable,
    attempt: error.attempt,
    status: error.status,
    code: error.code,
    reason: error.reason.slice(0, MAX_REASON_LENGTH),
    maxAttempts: readPositiveInteger(error.maxAttempts ?? null),
    retryDelayMs: readNonNegativeInteger(error.retryDelayMs ?? null),
    provider: readProviderLabel(error.provider),
  } satisfies CodevalancheHarnessTransportError)
}

const MAX_PROVIDER_LABEL_LENGTH = 60

/** A provider's display name, one line and bounded; anything else is "not said". */
function readProviderLabel(value: unknown): string | null {
  if (typeof value !== "string") return null
  const label = value.replace(/\s+/g, " ").trim()
  return label ? label.slice(0, MAX_PROVIDER_LABEL_LENGTH) : null
}

export function buildCodevalancheHarnessWaitingEnvelope(input: {
  readonly source: CodevalancheHarnessTransportErrorSource
  readonly promptTokens: number | null
  readonly elapsedMs: number
}): string {
  return JSON.stringify({
    format: CODEVALANCHE_HARNESS_WAITING_FORMAT,
    source: input.source,
    phase: "prefill",
    // An unknown size is ABSENT, never zero — zero is a measurement, and a
    // row that says "0 tokens" is worse than one that says nothing.
    promptTokens: readPositiveInteger(input.promptTokens),
    elapsedMs: readNonNegativeInteger(input.elapsedMs) ?? 0,
  } satisfies CodevalancheHarnessWaiting)
}

const MAX_MODEL_LABEL_LENGTH = 120

function readModelLabel(value: unknown): string | null {
  if (typeof value !== "string") return null
  const label = value.replace(/\s+/g, " ").trim()
  return label ? label.slice(0, MAX_MODEL_LABEL_LENGTH) : null
}

/**
 * L2-G (H94): the load that happens BEFORE the harness exists. Same format as
 * the prefill envelope, a second phase: the reader's `phase` check was written
 * so that a second one could not arrive silently.
 */
export function buildCodevalancheHarnessModelLoadingEnvelope(input: {
  readonly source: CodevalancheHarnessTransportErrorSource
  readonly modelLabel: string | null
  readonly elapsedMs: number
}): string {
  return JSON.stringify({
    format: CODEVALANCHE_HARNESS_WAITING_FORMAT,
    source: input.source,
    phase: "loading",
    modelLabel: readModelLabel(input.modelLabel),
    elapsedMs: readNonNegativeInteger(input.elapsedMs) ?? 0,
  } satisfies CodevalancheHarnessWaiting)
}

export function readCodevalancheHarnessWaiting(line: string): CodevalancheHarnessWaiting | null {
  return readCodevalancheHarnessWaitingValue(parseEnvelope(line))
}

/** Validate an already decoded envelope with the public line reader's rules. */
export function readCodevalancheHarnessWaitingValue(value: unknown): CodevalancheHarnessWaiting | null {
  const parsed = isRecord(value) ? value : null
  if (!parsed || parsed.format !== CODEVALANCHE_HARNESS_WAITING_FORMAT) return null
  if (parsed.source !== "claude_cli" && parsed.source !== "codex_cli") return null
  const elapsedMs = readNonNegativeInteger(parsed.elapsedMs)
  if (elapsedMs === null) return null
  if (parsed.phase === "loading" || parsed.phase === "queued" || parsed.phase === "turn") {
    return {
      format: CODEVALANCHE_HARNESS_WAITING_FORMAT,
      source: parsed.source,
      phase: parsed.phase,
      modelLabel: readModelLabel(parsed.modelLabel),
      elapsedMs,
    }
  }
  if (parsed.phase === "automation") {
    return { format: CODEVALANCHE_HARNESS_WAITING_FORMAT, source: parsed.source, phase: "automation", elapsedMs }
  }
  if (parsed.phase !== "prefill") return null
  return {
    format: CODEVALANCHE_HARNESS_WAITING_FORMAT,
    source: parsed.source,
    phase: "prefill",
    promptTokens: readPositiveInteger(parsed.promptTokens),
    elapsedMs,
  }
}

export function readCodevalancheHarnessTransportError(line: string): CodevalancheHarnessTransportError | null {
  return readCodevalancheHarnessTransportErrorValue(parseEnvelope(line))
}

/** Validate an already decoded envelope with the public line reader's rules. */
export function readCodevalancheHarnessTransportErrorValue(value: unknown): CodevalancheHarnessTransportError | null {
  const parsed = isRecord(value) ? value : null
  if (!parsed || parsed.format !== CODEVALANCHE_HARNESS_TRANSPORT_ERROR_FORMAT) return null
  if (parsed.source !== "claude_cli" && parsed.source !== "codex_cli" && parsed.source !== "gemini_cli") return null
  if (typeof parsed.retryable !== "boolean") return null
  const reason = typeof parsed.reason === "string" ? parsed.reason.trim() : ""
  if (!reason) return null
  return {
    format: CODEVALANCHE_HARNESS_TRANSPORT_ERROR_FORMAT,
    source: parsed.source,
    retryable: parsed.retryable,
    attempt: readPositiveInteger(parsed.attempt),
    status: readPositiveInteger(parsed.status),
    code: typeof parsed.code === "string" && parsed.code.trim() ? parsed.code.trim() : null,
    reason: reason.slice(0, MAX_REASON_LENGTH),
    // Q83: absent on every envelope written before these existed.
    maxAttempts: readPositiveInteger(parsed.maxAttempts),
    retryDelayMs: readNonNegativeInteger(parsed.retryDelayMs),
    provider: readProviderLabel(parsed.provider),
  }
}

export function readCodevalancheHarnessGenerationSpeed(line: string): CodevalancheHarnessGenerationSpeed | null {
  return readCodevalancheHarnessGenerationSpeedValue(parseEnvelope(line))
}

/** Validate an already decoded envelope with the public line reader's rules. */
export function readCodevalancheHarnessGenerationSpeedValue(value: unknown): CodevalancheHarnessGenerationSpeed | null {
  const parsed = isRecord(value) ? value : null
  if (!parsed || parsed.format !== CODEVALANCHE_HARNESS_GENERATION_SPEED_FORMAT) return null
  if (parsed.source !== "claude_cli" && parsed.source !== "codex_cli") return null
  const promptTokens = readNonNegativeInteger(parsed.promptTokens)
  const promptMs = readNonNegativeInteger(parsed.promptMs)
  const predictedTokens = readPositiveInteger(parsed.predictedTokens)
  const predictedMs = readPositiveInteger(parsed.predictedMs)
  if (promptTokens === null || promptMs === null || predictedTokens === null || predictedMs === null) {
    return null
  }
  return {
    format: CODEVALANCHE_HARNESS_GENERATION_SPEED_FORMAT,
    source: parsed.source,
    promptTokens,
    promptMs,
    predictedTokens,
    predictedMs,
  }
}

/**
 * W2-A04: what a harness left RUNNING when its turn ended, in the run's own
 * words.
 *
 * DEFECT THIS CARRIES (run_14_354ce1a2, lot D19): the model ended its turn at
 * 23:28:58.571Z with `stop_reason: end_turn`, and the run stayed "running" for
 * 4 h 38 min 34 s because a `node server.mjs` the agent had started was still
 * listed as a native background task. The product waited for a
 * `task_notification` that a live server never sends. Nothing in the UI said
 * so: the row read "Running desktop agent" the whole time.
 *
 * Five states, each a fact the stream actually supports:
 *   - `foreground_command`: a command is STILL in the foreground, holding the
 *     turn, and has outlived the notice window. The user chooses what to do;
 *     the product does not kill it.
 *   - `held`: the turn's result arrived and the run is inside its bounded wait
 *     for a background notification.
 *   - `released`: the bounded wait expired. The run went terminal with this
 *     many tasks still live — neither a silent success nor an invented failure.
 *   - `foreground_command_ended`: the command a `foreground_command` named no
 *     longer holds the turn (moved to the background, stopped or finished).
 *     It carries that task id so the row naming it can go (BUGURI-LIVE-20261009
 *     #2: the row stayed minutes after the command was gone). A reader never
 *     keeps it as the run's background work.
 *   - `stopped`: background work ENDED with its process because this run could
 *     not keep it (F3, live #14): the next message changed something a running
 *     Claude Code cannot change in place, or the route does not keep processes
 *     between messages. Said on the run's own stream, never a silent kill.
 *
 * DESCRIPTIVE, like every other envelope here: nothing in this file decides a
 * run's outcome.
 */
const CODEVALANCHE_HARNESS_BACKGROUND_WORK_FORMAT: BackgroundWorkLine["format"] = "codevalanche.harness_background_work.v1"

/** `taskCount` is what the harness still counts as running; a task keeps the harness's own id and one-line description. */
export type CodevalancheHarnessBackgroundWork = Omit<BackgroundWorkLine, "source" | "state"> & {
  readonly source: BackgroundWorkLine["source"] | CodevalancheHarnessTransportErrorSource
  /** The last three are read from saved runs only: the engine no longer writes them. */
  readonly state: BackgroundWorkState | "held" | "released" | "stopped"
}

const BACKGROUND_WORK_STATES: readonly CodevalancheHarnessBackgroundWork["state"][] = [
  "foreground_command",
  "foreground_command_ended",
  "held",
  "released",
  "stopped",
]

const MAX_BACKGROUND_WORK_TASKS = 16
const MAX_BACKGROUND_WORK_DESCRIPTION = 160

function normalizeBackgroundWorkTasks(value: unknown): BackgroundWorkTask[] | null {
  if (!Array.isArray(value)) return null
  const tasks: BackgroundWorkTask[] = []
  for (const entry of value.slice(0, MAX_BACKGROUND_WORK_TASKS)) {
    if (!isRecord(entry)) return null
    const id = typeof entry.id === "string" ? entry.id.trim() : ""
    if (!id) return null
    const description = typeof entry.description === "string" && entry.description.trim()
      ? entry.description.trim().slice(0, MAX_BACKGROUND_WORK_DESCRIPTION)
      : null
    tasks.push({ id, description })
  }
  return tasks
}

export function buildCodevalancheHarnessBackgroundWorkEnvelope(
  input: Omit<CodevalancheHarnessBackgroundWork, "format">,
): string {
  return JSON.stringify({
    format: CODEVALANCHE_HARNESS_BACKGROUND_WORK_FORMAT,
    source: input.source,
    state: input.state,
    taskCount: input.taskCount,
    tasks: input.tasks.slice(0, MAX_BACKGROUND_WORK_TASKS).map((task) => ({
      id: task.id,
      description: task.description === null
        ? null
        : task.description.slice(0, MAX_BACKGROUND_WORK_DESCRIPTION),
    })),
  } satisfies CodevalancheHarnessBackgroundWork)
}

export function readCodevalancheHarnessBackgroundWork(line: string): CodevalancheHarnessBackgroundWork | null {
  return readCodevalancheHarnessBackgroundWorkValue(parseEnvelope(line))
}

/** Validate an already decoded envelope with the public line reader's rules. */
export function readCodevalancheHarnessBackgroundWorkValue(value: unknown): CodevalancheHarnessBackgroundWork | null {
  const parsed = isRecord(value) ? value : null
  if (!parsed || parsed.format !== CODEVALANCHE_HARNESS_BACKGROUND_WORK_FORMAT) return null
  if (parsed.source !== "claude_cli" && parsed.source !== "codex_cli") return null
  const state = BACKGROUND_WORK_STATES.find((candidate) => candidate === parsed.state)
  if (!state) return null
  const taskCount = readNonNegativeInteger(parsed.taskCount)
  if (taskCount === null) return null
  const tasks = normalizeBackgroundWorkTasks(parsed.tasks)
  if (!tasks) return null
  return {
    format: CODEVALANCHE_HARNESS_BACKGROUND_WORK_FORMAT,
    source: parsed.source,
    state,
    taskCount,
    tasks,
  }
}

function parseEnvelope(line: string): Record<string, unknown> | null {
  const trimmed = (line || "").trim()
  if (!trimmed.startsWith("{")) return null
  try {
    const parsed = JSON.parse(trimmed) as unknown
    return isRecord(parsed) ? parsed : null
  } catch {
    return null
  }
}

/**
 * Tokens per second, from the two MEASURED generation numbers only.
 *
 * DEFECT THIS PREVENTS: a rate derived from the catalog's static `speedTier`,
 * or from a prompt-phase duration, or from a token count with no duration
 * beside it. Every one of those produces a number that looks like a
 * measurement and is not one. Returns null unless both values exist.
 */
export function deriveCodevalancheHarnessTokensPerSecond(
  speed: Pick<CodevalancheHarnessGenerationSpeed, "predictedTokens" | "predictedMs"> | null | undefined,
): number | null {
  if (!speed) return null
  const { predictedTokens, predictedMs } = speed
  if (!Number.isSafeInteger(predictedTokens) || predictedTokens <= 0) return null
  if (!Number.isSafeInteger(predictedMs) || predictedMs <= 0) return null
  return Math.round((predictedTokens / predictedMs) * 1000 * 10) / 10
}

/** "42.5 tok/s", or null when there is no measurement to spell. */
export function formatCodevalancheHarnessTokensPerSecond(
  speed: Pick<CodevalancheHarnessGenerationSpeed, "predictedTokens" | "predictedMs"> | null | undefined,
): string | null {
  const rate = deriveCodevalancheHarnessTokensPerSecond(speed)
  if (rate === null) return null
  return `${Number.isInteger(rate) ? rate : rate.toFixed(1)} tok/s`
}

/**
 * F-10: the durable record that a steered message REACHED the live turn.
 *
 * Before this, an accepted `POST …/steer` left nothing in the run journal at
 * all: `turn/steer` is a JSON-RPC request/response and leaves no stream frame,
 * and Claude's stdin write leaves none either. An auditor reading 1,261 events
 * for a steered run could not tell "delivered and the model ignored it" from
 * "accepted and dropped on the floor". The envelope is emitted by the provider
 * that actually wrote the message — the only place that knows it landed — and
 * carries the identity of the turn it landed in.
 *
 * It is DESCRIPTIVE, like the two envelopes above: nothing here decides a
 * run's outcome.
 */
export const CODEVALANCHE_HARNESS_STEER_DELIVERED_FORMAT = "codevalanche.harness_steer_delivered.v1"

export type CodevalancheHarnessSteerDelivered = {
  readonly format: typeof CODEVALANCHE_HARNESS_STEER_DELIVERED_FORMAT
  readonly source: CodevalancheHarnessTransportErrorSource
  /** The run the message was steered into: the server-owned run id. */
  readonly runId: string
  /** The caller's own message identity, so the composer can join its send. */
  readonly messageId: string
  /**
   * The turn the message landed in.
   *
   * Codex: the app-server turn id the steer was acknowledged against — the
   * harness's own identifier, echoed back by `turn/steer`.
   * Claude Code: `<sessionId>#<n>`, where n is the turn the queued message
   * will be taken as. Claude Code has no turn identifier of its own; the
   * session id plus the ordinal is the finest identity the wire offers, and it
   * is checkable against the `result` frames that follow.
   */
  readonly turnId: string | null
  readonly deliveredAt: string
}

export function buildCodevalancheHarnessSteerDeliveredEnvelope(
  input: Omit<CodevalancheHarnessSteerDelivered, "format" | "deliveredAt">
    & { readonly deliveredAt?: string },
): string {
  return JSON.stringify({
    format: CODEVALANCHE_HARNESS_STEER_DELIVERED_FORMAT,
    source: input.source,
    runId: input.runId,
    messageId: input.messageId,
    turnId: input.turnId && input.turnId.trim() ? input.turnId.trim() : null,
    deliveredAt: input.deliveredAt ?? new Date().toISOString(),
  } satisfies CodevalancheHarnessSteerDelivered)
}

export function readCodevalancheHarnessSteerDelivered(line: string): CodevalancheHarnessSteerDelivered | null {
  return readCodevalancheHarnessSteerDeliveredValue(parseEnvelope(line))
}

/** Validate an already decoded envelope with the public line reader's rules. */
export function readCodevalancheHarnessSteerDeliveredValue(value: unknown): CodevalancheHarnessSteerDelivered | null {
  const parsed = isRecord(value) ? value : null
  if (!parsed || parsed.format !== CODEVALANCHE_HARNESS_STEER_DELIVERED_FORMAT) return null
  if (parsed.source !== "claude_cli" && parsed.source !== "codex_cli") return null
  const runId = typeof parsed.runId === "string" ? parsed.runId.trim() : ""
  const messageId = typeof parsed.messageId === "string" ? parsed.messageId.trim() : ""
  const deliveredAt = typeof parsed.deliveredAt === "string" ? parsed.deliveredAt.trim() : ""
  // A record that cannot say WHICH run, WHICH message or WHEN proves nothing,
  // so it is refused rather than rendered as a half-fact.
  if (!runId || !messageId || !deliveredAt) return null
  return {
    format: CODEVALANCHE_HARNESS_STEER_DELIVERED_FORMAT,
    source: parsed.source,
    runId,
    messageId,
    turnId: typeof parsed.turnId === "string" && parsed.turnId.trim() ? parsed.turnId.trim() : null,
    deliveredAt,
  }
}

/**
 * F-12: the record that a steered message was PICKED UP, as distinct from
 * delivered.
 *
 * `harness_steer_delivered` above says the bytes reached the child. It cannot
 * separate "the model read the message and answered it" from "the write landed
 * in a pipe that nobody drained before the turn ended" — and those are exactly
 * the two outcomes a user cares about, because only the first one means the run
 * changed course. An auditor holding only a delivery record has to guess.
 *
 * Claude's native user-message replay is a consumption receipt, including
 * during prefill. Codex's `userMessage` echo carrying the steer's client id is
 * the same kind of receipt (recorded under the same evidence kind). Older
 * Claude CLIs and Codex builds without that echo retain their
 * model-output-based observation. An output from an already in-flight Claude message cannot prove
 * that it read a later steer; the fallback collector excludes that message.
 *
 * Like the envelopes above it is DESCRIPTIVE: nothing here decides a run's
 * outcome.
 */
export const CODEVALANCHE_HARNESS_STEER_PICKED_UP_FORMAT = "codevalanche.harness_steer_picked_up.v1"

/**
 * How the pickup was observed.
 *
 * Native replay says Claude consumed the matching stdin message. The older
 * observable counts model output after delivery; it remains the fallback and
 * the Codex observation. These facts have different kinds in the journal.
 */
type CodevalancheHarnessSteerPickupEvidence =
  { readonly kind: "model_output_after_delivery"; readonly outputsAfterDelivery: number }
  | { readonly kind: "native_user_message_replay" }

export type CodevalancheHarnessSteerPickedUp = {
  readonly format: typeof CODEVALANCHE_HARNESS_STEER_PICKED_UP_FORMAT
  /** `pi_cli`: Pi's own record of the steered user message (10 Dec 2026). */
  readonly source: CodevalancheHarnessTransportErrorSource | "pi_cli"
  readonly runId: string
  /** The caller's own message identity, so a send can be joined to its pickup. */
  readonly messageId: string
  /** The turn the message was WRITTEN into. */
  readonly deliveredTurnId: string | null
  /** The turn the message was CONSUMED by. */
  readonly turnId: string | null
  /** True only when those two are the same turn. */
  readonly sameTurn: boolean
  readonly evidence: CodevalancheHarnessSteerPickupEvidence
  readonly pickedUpAt: string
}

function readSteerPickupEvidence(value: unknown): CodevalancheHarnessSteerPickupEvidence | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  if (record.kind === "native_user_message_replay") return { kind: "native_user_message_replay" }
  if (record.kind === "model_output_after_delivery" && Number.isFinite(record.outputsAfterDelivery)) {
    return {
      kind: "model_output_after_delivery",
      outputsAfterDelivery: Number(record.outputsAfterDelivery),
    }
  }
  return null
}

export function buildCodevalancheHarnessSteerPickedUpEnvelope(
  input: Omit<CodevalancheHarnessSteerPickedUp, "format" | "pickedUpAt">
    & { readonly pickedUpAt?: string },
): string {
  return JSON.stringify({
    format: CODEVALANCHE_HARNESS_STEER_PICKED_UP_FORMAT,
    source: input.source,
    runId: input.runId,
    messageId: input.messageId,
    deliveredTurnId: input.deliveredTurnId && input.deliveredTurnId.trim() ? input.deliveredTurnId.trim() : null,
    turnId: input.turnId && input.turnId.trim() ? input.turnId.trim() : null,
    sameTurn: input.sameTurn === true,
    evidence: input.evidence,
    pickedUpAt: input.pickedUpAt ?? new Date().toISOString(),
  } satisfies CodevalancheHarnessSteerPickedUp)
}

export function readCodevalancheHarnessSteerPickedUp(line: string): CodevalancheHarnessSteerPickedUp | null {
  return readCodevalancheHarnessSteerPickedUpValue(parseEnvelope(line))
}

/** Validate an already decoded envelope with the public line reader's rules. */
export function readCodevalancheHarnessSteerPickedUpValue(value: unknown): CodevalancheHarnessSteerPickedUp | null {
  const parsed = isRecord(value) ? value : null
  if (!parsed || parsed.format !== CODEVALANCHE_HARNESS_STEER_PICKED_UP_FORMAT) return null
  if (parsed.source !== "claude_cli" && parsed.source !== "codex_cli" && parsed.source !== "pi_cli") return null
  const runId = typeof parsed.runId === "string" ? parsed.runId.trim() : ""
  const messageId = typeof parsed.messageId === "string" ? parsed.messageId.trim() : ""
  const pickedUpAt = typeof parsed.pickedUpAt === "string" ? parsed.pickedUpAt.trim() : ""
  const evidence = readSteerPickupEvidence(parsed.evidence)
  // A pickup that cannot say WHICH run, WHICH message, WHEN, or on what
  // evidence is an assertion, not a record.
  if (!runId || !messageId || !pickedUpAt || !evidence) return null
  return {
    format: CODEVALANCHE_HARNESS_STEER_PICKED_UP_FORMAT,
    source: parsed.source,
    runId,
    messageId,
    deliveredTurnId: typeof parsed.deliveredTurnId === "string" && parsed.deliveredTurnId.trim()
      ? parsed.deliveredTurnId.trim()
      : null,
    turnId: typeof parsed.turnId === "string" && parsed.turnId.trim() ? parsed.turnId.trim() : null,
    sameTurn: parsed.sameTurn === true,
    evidence,
    pickedUpAt,
  }
}

/** A message the harness gave back unread (`steer_withdrawn_envelope` in Rust): nobody will read it in this run. */
export function readCodevalancheHarnessSteerWithdrawnValue(value: unknown): { readonly runId: string; readonly messageId: string } | null {
  if (!isRecord(value) || value.format !== "codevalanche.harness_steer_withdrawn.v1") return null
  const { runId, messageId } = value
  return typeof runId === "string" && runId && typeof messageId === "string" && messageId ? { runId, messageId } : null
}

type CodevalancheSteerPickup = {
  readonly messageId: string
  readonly deliveredTurnId: string | null
  readonly turnId: string | null
  readonly sameTurn: boolean
  readonly outputsAfterDelivery: number
  readonly evidenceKind?: "native_user_message_replay"
}

/**
 * The shared decision "was this steer consumed, and by which turn".
 *
 * Both harnesses need the same reasoning over different wires, so the rule
 * lives once, as a pure object with no clock, no I/O and no harness knowledge:
 * the provider counts model outputs however its own protocol spells them and
 * tells this tracker when a turn ended.
 */
/**
 * The shared decision "was this steer consumed, and by which turn".
 *
 * Both harnesses need the same reasoning over different wires, so the rule
 * lives once, as a pure object with no clock, no I/O and no harness knowledge:
 * the provider counts model outputs however its own protocol spells them and
 * says when one arrived and when a turn ended.
 *
 * WHY THE PICKUP FIRES ON AN OUTPUT AND NOT ON THE TURN BOUNDARY. The earliest
 * provable moment of consumption is the first model output that follows the
 * write — that output could not exist without an inference the steered message
 * was part of. Waiting for the turn to end would be equally sound but would
 * park the record (and the transcript that shows it) behind the rest of the
 * turn, which can be minutes.
 */
export function createCodevalancheSteerPickupTracker(): {
  noteDelivered: (input: {
    readonly messageId: string
    readonly turnId: string | null
  }) => void
  /**
   * One model output just arrived on `turnId`. Returns every steer this output
   * proves was consumed — in the order the user sent them.
   */
  noteModelOutput: (input: { readonly turnId: string | null }) => readonly CodevalancheSteerPickup[]
  /**
   * A turn ended. Any steer still owed a pickup is re-targeted at whatever turn
   * comes next, so its eventual record reports `sameTurn: false` instead of
   * claiming the turn that ignored it.
   */
  noteTurnEnded: () => void
  /**
   * The harness echoed the steered message itself, by the identity the client
   * gave it (Codex: the `userMessage` item whose `clientId` is the steer's
   * `clientUserMessageId`). That echo is emitted when the message is recorded
   * into the model's input, so it is the precise pickup — no model-output
   * heuristic is needed. Null when the message is not (or no longer) owed one.
   */
  noteNativeEcho: (input: { readonly messageId: string; readonly turnId: string | null }) => CodevalancheSteerPickup | null
  pendingCount: () => number
} {
  type Pending = {
    readonly messageId: string
    readonly deliveredTurnId: string | null
    /** Outputs seen on the turn that is currently expected to take this steer. */
    outputsAfterDelivery: number
    /** False once a turn boundary has passed without the steer being taken. */
    stillInDeliveredTurn: boolean
  }
  // Insertion-ordered so two steers in one turn are reported in the order the
  // user sent them, which is the order the transcript has to show.
  const pending = new Map<string, Pending>()
  return {
    noteDelivered(input) {
      const messageId = input.messageId.trim()
      // A repeat of an id already tracked is the same message, not a second
      // one: the delivery ledger upstream makes retries idempotent, and a
      // second entry here would produce a second pickup record for one send.
      if (!messageId || pending.has(messageId)) return
      pending.set(messageId, {
        messageId,
        deliveredTurnId: input.turnId,
        outputsAfterDelivery: 0,
        stillInDeliveredTurn: true,
      })
    },
    noteModelOutput(input) {
      const picked: CodevalancheSteerPickup[] = []
      for (const entry of [...pending.values()]) {
        entry.outputsAfterDelivery += 1
        pending.delete(entry.messageId)
        picked.push({
          messageId: entry.messageId,
          deliveredTurnId: entry.deliveredTurnId,
          turnId: input.turnId,
          // Same turn only when the message was written into THIS turn and no
          // turn boundary has passed since. Both halves are required: a null
          // turn id must never make two unknown turns compare equal.
          sameTurn: entry.stillInDeliveredTurn
            && entry.deliveredTurnId !== null
            && entry.deliveredTurnId === input.turnId,
          outputsAfterDelivery: entry.outputsAfterDelivery,
        })
      }
      return picked
    },
    noteTurnEnded() {
      for (const entry of pending.values()) entry.stillInDeliveredTurn = false
    },
    noteNativeEcho(input) {
      const entry = pending.get(input.messageId.trim())
      if (!entry) return null
      pending.delete(entry.messageId)
      return {
        messageId: entry.messageId,
        deliveredTurnId: entry.deliveredTurnId,
        turnId: input.turnId,
        sameTurn: entry.stillInDeliveredTurn
          && entry.deliveredTurnId !== null
          && entry.deliveredTurnId === input.turnId,
        outputsAfterDelivery: entry.outputsAfterDelivery,
        evidenceKind: "native_user_message_replay",
      }
    },
    pendingCount: () => pending.size,
  }
}
