import { getEnvironment } from '../config/environment.ts'
/**
 * PER-RUN STEP AND TOKEN LIMITS (UPF 1.5, 15 Oct 2026).
 *
 * WHY THIS EXISTS. A run had no ceiling of its own: a harness caught in a loop
 * (the same failing command, the same file re-read) kept spending the person's
 * subscription or API tokens until someone noticed and pressed Stop. The
 * kernel already had the vocabulary -- `budget.updated`, a budget that is
 * `exhausted` -- and nothing ever produced it for a live run.
 *
 * WHAT IS COUNTED, FOR EVERY HARNESS, WITHOUT NAMING A MODEL.
 *   - Steps: the rows of the run's Steps group, from the SAME fold the
 *     conversation draws them with (`createCodevalancheAgentRunStepFold`):
 *     every command, file read/edit, search, browser or computer-use action,
 *     question and approval, whichever harness reported it (Claude Code,
 *     Codex, Gemini CLI, ZCode, the ACP harnesses, Codevalanche's own tools).
 *     One number the person can see and the limit can be checked against.
 *   - Tokens: what the harness itself reported the model newly read or wrote
 *     in this run -- cache READS excluded, because a long turn re-reads its
 *     whole context on every call and counting that would trip a normal run.
 *     Claude Code: each assistant message's `usage` (highest seen per message
 *     id, the CLI repeats a message once per content block); Codex app-server:
 *     each `thread/tokenUsage/updated` `last` (one per model request), the
 *     older `exec --json` `turn.completed` usage; Gemini CLI: its turn
 *     `result.stats`. A harness that reports no usage contributes nothing:
 *     the step limit still bounds it, and nothing is guessed.
 *
 * WHAT HAPPENS. At `warnRatio` of a limit the run journals one
 * `budget.updated` warning (the Steps group shows it as a warning line that
 * says where to change the limit); at the limit it journals one
 * `budget.updated` blocked line, and the run KEEPS GOING. n10 I2 (Maintainer's
 * native rule and decision A2, 15 Nov 2026): a limit only informs, like the
 * native harness the run drives. Nothing asks the run to stop; the person sees
 * the line and presses Stop if they want to.
 *
 * WHOSE LIMITS (review E1-BUDGET F3, owner law #31 "no artificial barriers").
 * The person's, from Settings > Composer, with Off; generous defaults (10,000
 * steps, 200 million new tokens) when they never chose; an exported
 * `CODEVALANCHE_AGENT_RUN_MAX_*` above both (`codevalancheAgentRunLimitPolicy.ts`).
 * A run starts with the limits of that moment; a higher limit or Off chosen
 * while it goes applies to it at once -- the next warning or reached line is measured
 * against the new limit -- and a lower one waits for the next run.
 */
import type {
  CodevalancheAgentBudgetUpdatedPayload,
  CodevalancheAgentEvent,
} from "./codevalancheAgentPlatformKernel.ts"
import { readCodevalancheAgentEventsForWriter, type CodevalancheAgentEventStore } from "./codevalancheAgentEventStore.ts"
import {
  CODEVALANCHE_AGENT_RUN_LIMIT_BUDGET_IDS,
  loosestCodevalancheAgentRunLimit,
  readCodevalancheAgentRunLimitNote,
  resolveCodevalancheAgentRunLimitsFromSettings,
  type CodevalancheAgentRunLimits,
} from "./codevalancheAgentRunLimitPolicy.ts"
import { createCodevalancheAgentRunStepFold } from "./codevalancheAgentRunSteps.ts"
import type { CodevalancheAgentRunOwnerDeps } from "./codevalancheAgentRunOwnerContracts.ts"
import { isRecord } from "../isRecord.ts"

export {
  CODEVALANCHE_AGENT_RUN_LIMIT_BUDGET_IDS,
  CODEVALANCHE_AGENT_RUN_LIMIT_DEFAULTS,
  CODEVALANCHE_AGENT_RUN_LIMIT_ENV,
  type CodevalancheAgentRunLimits,
} from "./codevalancheAgentRunLimitPolicy.ts"

export type CodevalancheAgentRunLimitSignal = CodevalancheAgentBudgetUpdatedPayload & {
  readonly severity: "warning" | "blocked"
  readonly message: string
}

/** The limits from the environment alone (no Settings): the defaults unless `CODEVALANCHE_AGENT_RUN_MAX_*` is exported. */
export function resolveCodevalancheAgentRunLimits(
  env: Readonly<Record<string, string | undefined>> = getEnvironment(),
): CodevalancheAgentRunLimits {
  return resolveCodevalancheAgentRunLimitsFromSettings({ env })
}

export type CodevalancheAgentRunLimitWatch = {
  /** Folds one journaled event of the run; returns the thresholds it crossed (each crossed once). */
  accept(event: CodevalancheAgentEvent): readonly CodevalancheAgentRunLimitSignal[]
  /**
   * Folds one event of the run's history without checking it: counts its
   * steps and tokens, and a run-limit `budget.updated` already journaled marks
   * its threshold crossed (never signalled again). Each seq is folded once.
   */
  replay(event: CodevalancheAgentEvent): void
  readonly steps: number
  readonly tokens: number
}

const NONE: readonly CodevalancheAgentRunLimitSignal[] = Object.freeze([])
/** A stdout line longer than this is not a usage line; its head is dropped, never parsed. */
const PENDING_LINE_CHARS = 256 * 1024
const SEMANTIC_PREFIX = /^\{"schema":"(?:codevalanche|creator)\.harness_semantic_event\.v1","harnessId":"([^"]*)","eventType":"([^"]*)"/u

export function createCodevalancheAgentRunLimitWatch(input: {
  /** The limits the run starts with. */
  limits: CodevalancheAgentRunLimits
  /**
   * The person's limits now (their Settings), read at each check: a higher
   * one, or Off, applies to this run at once; a lower one never does.
   */
  readLimits?: () => CodevalancheAgentRunLimits
}): CodevalancheAgentRunLimitWatch {
  const { warnRatio } = input.limits
  // The run's own limits only ever loosen: a Settings raise or Off, or a limit
  // an earlier watch of this run already announced in the journal.
  const runLimits = { steps: input.limits.maxSteps, tokens: input.limits.maxTokens }
  const stepFold = createCodevalancheAgentRunStepFold()
  const claudeMessageTokens = new Map<string, number>()
  let otherTokens = 0
  let claudeTokens = 0
  let stdoutPending = ""
  const geminiResults = new Set<string>()
  const crossed = new Set<string>()
  let lastSeq = Number.NEGATIVE_INFINITY

  function tokens(): number {
    return claudeTokens + otherTokens
  }

  /** False for an event already folded (or out of order): each journal event counts once. */
  function fold(event: CodevalancheAgentEvent): boolean {
    if (!event || typeof event.seq !== "number" || !Number.isFinite(event.seq) || event.seq <= lastSeq) return false
    lastSeq = event.seq
    if (event.kind === "budget.updated") {
      noteJournaledSignal(event.payload)
      return false
    }
    stepFold.accept(event)
    acceptUsage(event)
    return true
  }

  // A run-limit warning or reached line already in the journal (written by an earlier
  // watch of this run: another owner, another copy of this module). Its limit
  // was the run's then, so the run never gets a stricter one.
  function noteJournaledSignal(payload: unknown): void {
    const note = readCodevalancheAgentRunLimitNote(payload)
    if (!note) return
    runLimits[note.metric] = loosestCodevalancheAgentRunLimit(runLimits[note.metric], note.limit)
    crossed.add(`${note.metric}:${note.limit}:warning`)
    if (note.severity === "blocked") crossed.add(`${note.metric}:${note.limit}:blocked`)
  }

  function acceptUsage(event: CodevalancheAgentEvent): void {
    const payload = isRecord(event.payload) ? event.payload : null
    if (!payload) return
    if (event.kind === "evidence.added") {
      if (payload.kind === "stream_json" && typeof payload.content === "string") acceptHarnessLine(payload.content)
      return
    }
    // Gemini CLI's stream-json is the harness turn's own stdout; lines may split across chunks.
    if (event.kind !== "tool.stdout" || payload.capabilityId !== "external_agent.run" || typeof payload.chunk !== "string") return
    const lines = (stdoutPending + payload.chunk).split("\n")
    stdoutPending = (lines.pop() ?? "").slice(-PENDING_LINE_CHARS)
    for (const line of lines) acceptHarnessLine(line.trim())
  }

  function acceptHarnessLine(content: string): void {
    const semantic = SEMANTIC_PREFIX.exec(content.slice(0, 200))
    if (semantic) {
      const eventType = semantic[2]
      if (eventType !== "thread/tokenUsage/updated" && eventType !== "turn.completed") return
      const raw = parseJsonRecord(content)?.raw
      if (!isRecord(raw)) return
      if (eventType === "thread/tokenUsage/updated") {
        const tokenUsage = isRecord(raw.tokenUsage) ? raw.tokenUsage : null
        otherTokens += newTokensOf(isRecord(tokenUsage?.last) ? tokenUsage.last : null)
      } else {
        otherTokens += newTokensOf(isRecord(raw.usage) ? raw.usage : null)
      }
      return
    }
    // Gemini CLI: the turn's `result` carries its `stats`. A line seen twice (stdout and evidence) counts once.
    if (content.startsWith("{\"type\":\"result\"") && content.includes("\"stats\"")) {
      if (geminiResults.has(content)) return
      geminiResults.add(content)
      const parsed = parseJsonRecord(content)
      otherTokens += newTokensOf(isRecord(parsed?.stats) ? parsed.stats : null)
      return
    }
    // Claude Code stream-json: an assistant message's usage. Cheap checks first.
    if (!content.startsWith("{\"type\":\"assistant\"") || !content.includes("\"usage\"")) return
    const parsed = parseJsonRecord(content)
    const message = isRecord(parsed?.message) ? parsed.message : null
    const usage = isRecord(message?.usage) ? message.usage : null
    const messageId = typeof message?.id === "string" ? message.id : null
    if (!usage || !messageId) return
    const value = newTokensOf(usage)
    const previous = claudeMessageTokens.get(messageId) ?? 0
    if (value <= previous) return
    claudeMessageTokens.set(messageId, value)
    claudeTokens += value - previous
  }

  /** The person's limits now loosen the run's own (a raise or Off applies at once; a lowering waits for the next run). */
  function loosenFromSettings(): void {
    if (!input.readLimits) return
    let now: CodevalancheAgentRunLimits
    try {
      now = input.readLimits()
    } catch {
      return // an unreadable Settings document changes nothing for a running run
    }
    runLimits.steps = loosestCodevalancheAgentRunLimit(runLimits.steps, now.maxSteps)
    runLimits.tokens = loosestCodevalancheAgentRunLimit(runLimits.tokens, now.maxTokens)
  }

  function check(metric: "steps" | "tokens", current: number): CodevalancheAgentRunLimitSignal | null {
    const limit = runLimits[metric]
    if (limit === null) return null
    const blocked = current >= limit
    const warned = !blocked && current >= Math.ceil(limit * warnRatio)
    if (!blocked && !warned) return null
    // Keyed by the limit: a raised limit warns again, and is announced again when reached.
    const key = `${metric}:${limit}:${blocked ? "blocked" : "warning"}`
    if (crossed.has(key)) return null
    crossed.add(key)
    if (blocked) crossed.add(`${metric}:${limit}:warning`)
    const noun = metric === "steps" ? "steps" : "tokens"
    const shown = `${formatCount(current)}/${formatCount(limit)} ${noun}`
    return {
      budgetId: CODEVALANCHE_AGENT_RUN_LIMIT_BUDGET_IDS[metric],
      metric: metric === "steps" ? "tool_calls" : "tokens",
      current,
      limit,
      severity: blocked ? "blocked" : "warning",
      // The kernel's own words; the conversation shows the person's language
      // from the same fields (`readCodevalancheAgentRunLimitNote`).
      message: blocked
        ? `This run reached its ${noun} limit (${shown}) and keeps going; the limit only informs. Change it or turn it off in Settings > Composer.`
        : `This run is close to its ${noun} limit (${shown}). The limit only informs; the run keeps going. Change it or turn it off in Settings > Composer.`,
    }
  }

  return {
    accept(event) {
      if (!fold(event)) return NONE
      loosenFromSettings()
      const signals: CodevalancheAgentRunLimitSignal[] = []
      const stepSignal = check("steps", stepFold.stepCount)
      if (stepSignal) signals.push(stepSignal)
      const tokenSignal = check("tokens", tokens())
      if (tokenSignal) signals.push(tokenSignal)
      return signals.length > 0 ? signals : NONE
    },
    replay(event) {
      fold(event)
    },
    get steps() {
      return stepFold.stepCount
    },
    get tokens() {
      return tokens()
    },
  }
}

/**
 * The run owner's one call (UPF 1.5): folds an event the stream emitter just
 * journaled into its run's watch; a crossed threshold is journaled through
 * `append` as `budget.updated` -- announced once, and the run keeps going (n10
 * I2: nothing here asks the run to stop).
 *
 * THE COUNT IS THE JOURNAL'S, NOT THIS PROCESS'S MEMORY (review E1-BUDGET F1,
 * F2, F7). The watch is only a cache of the run's own history: the first time
 * a run is seen here -- a new owner instance, another copy of this module in
 * another Next chunk, or after its watch was let go -- it is rebuilt from the
 * run's journal (its output events, and the run-limit `budget.updated` it
 * already wrote), so a long run never counts again from zero and is never
 * announced twice. The cache lives on `globalThis` per event store,
 * most recently active last; it lets a run go when the run ends
 * (`releaseCodevalancheAgentRunLimitWatch`) and, past the cap, the run idle
 * longest -- which costs only the rebuild if that run continues.
 *
 * UPF S4: when the desktop runtime gives the owner a workspace token budget,
 * the run's new-token count (this watch's measure) is also added to its
 * workspace's spend, and the workspace budget's own lines ride the same
 * journal. `request` names the
 * workspace the run belongs to. The workspace's lines carry their own budget
 * id, so a watch rebuilt from the journal never reads them as the run's.
 */
export function observeCodevalancheAgentRunLimits(
  deps: Pick<CodevalancheAgentRunOwnerDeps, "runLimits" | "workspaceTokenBudget"> & { readonly store?: CodevalancheAgentEventStore },
  event: CodevalancheAgentEvent,
  append: (kind: "budget.updated", payload: CodevalancheAgentBudgetUpdatedPayload) => unknown,
  request?: { readonly workspace?: { readonly id?: string | null } | null },
): void {
  const runId = typeof event?.runId === "string" ? event.runId : ""
  if (!runId) return
  const watches = runLimitWatches(deps.store)
  let watch = watches.get(runId)
  if (watch) {
    watches.delete(runId) // most recently active last: the cap lets the idlest run go first
  } else {
    // Review F3: a reader is the person's Settings, read now for the run's
    // starting limits and again at each check for a raise or an Off.
    const configured = deps.runLimits
    const readLimits = typeof configured === "function" ? configured : undefined
    const limits = typeof configured === "function" ? readStartLimits(configured) : configured ?? resolveCodevalancheAgentRunLimits()
    watch = createCodevalancheAgentRunLimitWatch({ limits, ...(readLimits ? { readLimits } : {}) })
    const history = deps.store ? readCodevalancheAgentEventsForWriter(deps.store, runId) : []
    for (const earlier of history) if (earlier.seq < event.seq && isRunLimitHistoryEvent(earlier)) watch.replay(earlier)
  }
  watches.set(runId, watch)
  while (watches.size > RUN_LIMIT_WATCH_CAP) {
    const idlest = watches.keys().next().value
    if (idlest === undefined) break
    watches.delete(idlest)
  }
  const runSignals = watch.accept(event)
  const workspaceSignals = deps.workspaceTokenBudget?.observe({ runId, workspaceId: request?.workspace?.id, runTokens: watch.tokens }) ?? NONE
  for (const signal of workspaceSignals.length > 0 ? [...runSignals, ...workspaceSignals] : runSignals) append("budget.updated", signal)
}

/**
 * Lets the run's watch go when the run ends (its terminal event is journaled),
 * so a finished run keeps no step fold in memory. Returns the event unchanged:
 * the run owner's append funnel hands every event it writes through here.
 */
export function releaseCodevalancheAgentRunLimitWatch(
  store: CodevalancheAgentEventStore | undefined,
  event: CodevalancheAgentEvent,
): CodevalancheAgentEvent {
  if (event.kind === "run.finished" || event.kind === "run.failed" || event.kind === "run.cancelled") {
    runLimitWatches(store).delete(event.runId)
  }
  return event
}

function readStartLimits(readLimits: () => CodevalancheAgentRunLimits): CodevalancheAgentRunLimits {
  try {
    return readLimits()
  } catch {
    return resolveCodevalancheAgentRunLimits() // the defaults (or an exported limit), never "no limit" by accident
  }
}

/** The runs whose watch this process keeps for `store`, idlest first (diagnostics and tests). */
export function listCodevalancheAgentRunLimitWatchedRuns(store?: CodevalancheAgentEventStore): string[] {
  return [...runLimitWatches(store).keys()]
}

/** Live runs watched at once per event store; past it the idlest run's watch goes (rebuilt from its journal if it continues). */
const RUN_LIMIT_WATCH_CAP = 32

/**
 * One cache per process, whichever copy of this module Next evaluated (a
 * module-level map would be one per chunk): the watches of each event store's
 * runs, held weakly by the store, and those of a caller with no store.
 */
type RunLimitWatchCache = {
  readonly byStore: WeakMap<CodevalancheAgentEventStore, Map<string, CodevalancheAgentRunLimitWatch>>
  readonly unbound: Map<string, CodevalancheAgentRunLimitWatch>
}

function runLimitWatches(store: CodevalancheAgentEventStore | undefined): Map<string, CodevalancheAgentRunLimitWatch> {
  const cache = (globalThis as typeof globalThis & { __codevalancheAgentRunLimitWatches?: RunLimitWatchCache })
    .__codevalancheAgentRunLimitWatches ??= { byStore: new WeakMap(), unbound: new Map() }
  if (!store) return cache.unbound
  let watches = cache.byStore.get(store)
  if (!watches) {
    watches = new Map()
    cache.byStore.set(store, watches)
  }
  return watches
}

/** What a watch counts from a run's history: the output events it counts live, and its own journaled signals. */
function isRunLimitHistoryEvent(event: CodevalancheAgentEvent): boolean {
  return event.kind === "tool.stdout" || event.kind === "evidence.added" || event.kind === "budget.updated"
}

/**
 * The tokens a usage record says the model newly read or wrote: input without
 * cache reads, plus output. Anthropic-shaped records report input as the
 * uncached remainder (`input_tokens` + `cache_creation_input_tokens`); Codex-
 * and Gemini-shaped ones report an input that already contains the cached
 * part (`cachedInputTokens` / `cached_input_tokens` / `cached`).
 */
function newTokensOf(usage: Record<string, unknown> | null): number {
  if (!usage) return 0
  const output = count(usage.output_tokens) + count(usage.outputTokens)
  if ("cache_creation_input_tokens" in usage || "cache_read_input_tokens" in usage) {
    return count(usage.input_tokens) + count(usage.cache_creation_input_tokens) + output
  }
  const cached = count(usage.cachedInputTokens) + count(usage.cached_input_tokens) + count(usage.cached)
  const input = count(usage.inputTokens) + count(usage.input_tokens)
  if (input > 0 || output > 0) return Math.max(0, input - cached) + output
  const total = count(usage.totalTokens) + count(usage.total_tokens)
  return Math.max(0, total - cached)
}

function count(value: unknown): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : 0
}

function formatCount(value: number): string {
  return value.toLocaleString("en-US")
}

function parseJsonRecord(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text)
    return isRecord(value) ? value : null
  } catch {
    return null
  }
}

