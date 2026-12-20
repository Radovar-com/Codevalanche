// Provider-neutral retained-context occupancy.
//
// DEFECT THIS PREVENTS: occupancy used to be derived FROM A CODEX RUN OBJECT
// (`buildCodevalancheAgentStudioContextOccupancy(codex: CodevalancheAgentStudioCodexRun)`),
// so the context meter had a real number for exactly ONE of the fourteen ids in
// `CODEVALANCHE_PROVIDER_DRIVER_IDS` and rendered "unavailable" for the other
// thirteen — Claude, Gemini, DeepSeek, Grok, Moonshot, Z.ai, both local
// runtimes. The wire was never the Codex-specific part; the SHAPE was. This
// module is the shape any runtime can fill, and Codex becomes one producer
// among several rather than the only one the type system admits.
//
// The correct direction: the RUNTIME reports `{usedTokens, maxTokens}` and the UI
// carries zero provider knowledge, so no per-model window catalog is the source
// of truth. Codevalanche's 18-row `CODEVALANCHE_MODEL_CAPABILITY_MANIFEST` is therefore
// demoted to a labelled DISPLAY fallback; a provider-reported window always
// wins, and a catalogued window is never provider-reported evidence.

import {
  classifyCodevalancheModelSelection,
  isCodevalancheAgentDefaultRunChoice,
  type CodevalancheAgentDefaultChoice,
} from "../ai/codevalancheProviderContracts.ts"
import {
  isCodevalancheProviderDriverId,
  type CodevalancheProviderDriverId,
} from "../ai/providerIdentity.ts"
import type { CodevalancheAgentEvent, CodevalancheAgentToolCallProjection } from "./codevalancheAgentPlatformKernel.ts"
import { redactCodevalancheAgentStudioProjectionText } from "./codevalancheAgentStudioProjectionRedaction.ts"
import { readCodevalancheAgentToolOutputText } from "./codevalancheAgentToolOutputText.ts"
import { isCodevalancheConnectionInstanceId } from "../ai/codevalancheConnectionIdentity.ts"
import { isRecord } from "../isRecord.ts"

type ContextModelChoice = { readonly connectionId: string; readonly driverId: string; readonly harnessId?: string | null; readonly kind?: "agent_default" }

export const CODEVALANCHE_AGENT_CONTEXT_OCCUPANCY_FORMAT = "codevalanche.agent.context_occupancy.v1"
const LEGACY_CODEVALANCHE_AGENT_CONTEXT_OCCUPANCY_FORMAT = "creator.agent.context_occupancy.v1"

/**
 * The one shape every Codevalanche runtime may report retained-context occupancy in.
 *
 * `source`/`precision` are pinned literals, not free strings: a runtime that
 * cannot prove the numerator is RETAINED context (rather than cumulative
 * request/billing accounting) must report nothing at all. Field names match
 * `CodevalancheAgentStudioContextOccupancy` so no consumer churns when a second
 * producer appears.
 */
export type CodevalancheAgentContextOccupancyReport = {
  readonly format: typeof CODEVALANCHE_AGENT_CONTEXT_OCCUPANCY_FORMAT
  /** Which driver observed it — enumerated, never a free-text provider name. */
  readonly driverId: CodevalancheProviderDriverId
  /** Qualified Codevalanche selection, bound when the provider executed the turn. */
  readonly selectedModelId: string
  readonly modelChoice?: CodevalancheAgentDefaultChoice
  /** Opaque provider-instance identity; never an account name or credential. */
  readonly connectionId: string
  readonly activeContextTokens: number
  /**
   * The window the PROVIDER reported for this turn. `null` means the provider
   * reported none — never "look it up in the catalog", because a catalogued
   * capacity is not a measurement and must not become a denominator that a
   * percentage is derived from.
   */
  readonly effectiveWindowTokens: number | null
  /**
   * F5: the retained-token count at which the harness's own automatic
   * compaction starts, only when the harness reported it. Absent = unknown.
   */
  readonly autoCompactThresholdTokens?: number
  /**
   * #141 (12 Oct 2026): `learned` when the threshold is the lowest context the
   * same harness was seen compacting from on its own, for the same model and
   * credential route (Claude Code names no threshold; its server decides it).
   * Absent: the harness's own exact number (Codex's configured limit).
   */
  readonly autoCompactThresholdSource?: "learned"
  /**
   * #52 (owner, 11 Oct 2026): `learned` when the window is the same harness's
   * report for the same model from an earlier turn, not yet this turn's own;
   * `harness_default` on a vendor gateway, where the window is the harness's
   * own default (the one it compacts against), not the vendor model's.
   */
  readonly effectiveWindowSource?: CodevalancheAgentContextWindowSource
  readonly source: "provider_reported"
  readonly precision: "exact"
}

function isBoundedOccupancyIdentity(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 256
}

function isSafeOccupancyTokenCount(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0
}

/**
 * Same opacity rule the Codex path already enforces: a connection id that can be
 * split back into an account or an endpoint is a credential leak, so only the
 * legacy digest and native-generated opaque UUID forms are admitted.
 */
function isOpaqueOccupancyProviderInstanceId(value: unknown): value is string {
  return typeof value === "string" && (/^[0-9a-f]{32}$/.test(value)
    || isCodevalancheConnectionInstanceId(value))
}

/**
 * Total normalization of an untrusted occupancy report.
 *
 * DEFECT THIS PREVENTS: a missing, zero, negative, NaN, Infinity or
 * wrong-typed field silently becoming a plausible-looking number on the meter.
 * Every failure degrades to `null` ("unavailable"), never to a coerced value —
 * `Number.isSafeInteger` rejects NaN/Infinity/floats, and a window of `0` or
 * less is refused rather than kept as a denominator that would divide by zero.
 *
 * The report is also IDENTITY-BOUND: it must name the model the run actually
 * selected and the driver that selection resolves to, so a stale report from a
 * previous selection cannot be re-attributed to the current one.
 */
export function normalizeCodevalancheAgentContextOccupancyReport(
  value: unknown,
  expected: { readonly selectedModelId: string; readonly modelChoice?: ContextModelChoice | null },
): CodevalancheAgentContextOccupancyReport | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const report = value as Record<string, unknown>
  const selectedModelId = (expected.selectedModelId || "").trim()
  const selection = classifyCodevalancheModelSelection(selectedModelId)
  const nativeDefault = !selectedModelId && isCodevalancheAgentDefaultRunChoice(expected.modelChoice) ? expected.modelChoice : null
  if (selection.kind !== "qualified" && !nativeDefault) return null
  if (
    (report.format !== CODEVALANCHE_AGENT_CONTEXT_OCCUPANCY_FORMAT
      && report.format !== LEGACY_CODEVALANCHE_AGENT_CONTEXT_OCCUPANCY_FORMAT)
    || report.source !== "provider_reported"
    || report.precision !== "exact"
    || !isCodevalancheProviderDriverId(report.driverId)
    || report.driverId !== (nativeDefault?.driverId ?? (selection.kind === "qualified" ? selection.driverId : null))
    || (!nativeDefault && !isBoundedOccupancyIdentity(report.selectedModelId))
    || report.selectedModelId !== selectedModelId
    || !isOpaqueOccupancyProviderInstanceId(report.connectionId)
    || (nativeDefault && report.connectionId !== nativeDefault.connectionId)
    || !isSafeOccupancyTokenCount(report.activeContextTokens)
    || !(
      report.effectiveWindowTokens === null
      || (
        isSafeOccupancyTokenCount(report.effectiveWindowTokens)
        && (report.effectiveWindowTokens as number) > 0
      )
    )
  ) return null
  // An unreadable threshold is an unknown one; it never hides the reading.
  const threshold = readTokenCount(report.autoCompactThresholdTokens)
  return {
    format: CODEVALANCHE_AGENT_CONTEXT_OCCUPANCY_FORMAT,
    driverId: report.driverId,
    selectedModelId: redactCodevalancheAgentStudioProjectionText(report.selectedModelId),
    ...(nativeDefault ? { modelChoice: nativeDefault } : {}),
    connectionId: report.connectionId,
    activeContextTokens: report.activeContextTokens,
    effectiveWindowTokens: report.effectiveWindowTokens as number | null,
    ...(threshold ? { autoCompactThresholdTokens: threshold } : {}),
    ...(threshold && report.autoCompactThresholdSource === "learned" ? { autoCompactThresholdSource: "learned" as const } : {}),
    ...(isContextWindowSource(report.effectiveWindowSource) && report.effectiveWindowTokens !== null ? { effectiveWindowSource: report.effectiveWindowSource } : {}),
    source: "provider_reported",
    precision: "exact",
  }
}

/**
 * Read the neutral report a runtime attached to one resolved tool-call output.
 *
 * `status !== "resolved"` is refused: an in-flight call's output is not a
 * completed measurement.
 */
function readCodevalancheAgentContextOccupancyReport(
  toolCall: CodevalancheAgentToolCallProjection | null | undefined,
  expected: { readonly selectedModelId: string },
): CodevalancheAgentContextOccupancyReport | null {
  if (!toolCall || toolCall.status !== "resolved") return null
  const output = toolCall.output as { contextOccupancy?: unknown } | null | undefined
  if (!output || typeof output !== "object" || Array.isArray(output)) return null
  return normalizeCodevalancheAgentContextOccupancyReport(output.contextOccupancy, expected)
}

/**
 * LATEST report wins, scanned over EVERY tool call rather than only the external
 * agent ones. This is the donor's rule ("read the latest `context-window.updated`
 * activity") expressed over Codevalanche's tool-call stream: a native, external or
 * local runtime all reach the meter through the same door, so adding a producer
 * never requires touching this reader.
 */
export function findLatestCodevalancheAgentContextOccupancyReport(
  toolCalls: readonly CodevalancheAgentToolCallProjection[] | null | undefined,
  expected: { readonly selectedModelId: string },
): CodevalancheAgentContextOccupancyReport | null {
  if (!Array.isArray(toolCalls)) return null
  for (let index = toolCalls.length - 1; index >= 0; index -= 1) {
    const report = readCodevalancheAgentContextOccupancyReport(toolCalls[index], expected)
    if (report) return report
  }
  return null
}

/**
 * F5: what a native harness reported about its context that no token-usage
 * frame of its own carries, as one line on the run's stdout.
 *
 * - Claude Code: the latest main-thread request's own prompt (fresh input +
 *   cache reads + cache writes, from that request's stream events), with the
 *   window when this run already knows it. The turn's `result.usage` cannot
 *   serve: Claude Code sums every request of the turn into it.
 * - Codex: `model_auto_compact_token_limit` from the app-server's own merged
 *   `config/read`, when it is set for the whole context (scope `total`).
 */
export const CODEVALANCHE_HARNESS_CONTEXT_FORMAT = "codevalanche.harness_context.v1"

export type CodevalancheHarnessContext = {
  readonly activeContextTokens: number | null
  readonly effectiveWindowTokens: number | null
  readonly configuredAutoCompactTokenLimit: number | null
  /**
   * #52 (owner, 11 Oct 2026): `learned` when the window is the one the same
   * harness reported for the same model at the end of an earlier turn (Claude
   * Code names its window only when a turn ends). `harness_default`: a vendor
   * gateway, where the window is the harness's own default. Absent: this run's
   * own report.
   */
  readonly windowSource?: CodevalancheAgentContextWindowSource
  /**
   * #141: where Claude Code compacted on its own before, for this model and
   * route (`codevalancheDesktopLearnedAutoCompactThresholdStore.ts`). Absent:
   * nothing learned yet.
   */
  readonly learnedAutoCompactThresholdTokens?: number
}

/** #52: where a non-native window came from (absent = this run's own native report). */
type CodevalancheAgentContextWindowSource = "learned" | "harness_default"
const isContextWindowSource = (value: unknown): value is CodevalancheAgentContextWindowSource =>
  value === "learned" || value === "harness_default"

export function buildCodevalancheHarnessContextEnvelope(
  input: { readonly source: "claude_cli" | "codex_cli" } & Partial<CodevalancheHarnessContext>,
): string {
  return JSON.stringify({ format: CODEVALANCHE_HARNESS_CONTEXT_FORMAT, ...input })
}

function readCodevalancheHarnessContext(line: string): CodevalancheHarnessContext | null {
  if (!line.includes(CODEVALANCHE_HARNESS_CONTEXT_FORMAT)) return null
  let parsed: unknown
  try { parsed = JSON.parse(line) } catch { return null }
  return readCodevalancheHarnessContextValue(parsed)
}

export function readCodevalancheHarnessContextValue(parsed: unknown): CodevalancheHarnessContext | null {
  if (!isRecord(parsed) || parsed.format !== CODEVALANCHE_HARNESS_CONTEXT_FORMAT) return null
  const positive = (value: unknown) => { const count = readTokenCount(value); return count ? count : null }
  const learnedThreshold = positive(parsed.learnedAutoCompactThresholdTokens)
  return {
    activeContextTokens: readTokenCount(parsed.activeContextTokens),
    effectiveWindowTokens: positive(parsed.effectiveWindowTokens),
    configuredAutoCompactTokenLimit: positive(parsed.configuredAutoCompactTokenLimit),
    ...(isContextWindowSource(parsed.windowSource) ? { windowSource: parsed.windowSource } : {}),
    ...(learnedThreshold ? { learnedAutoCompactThresholdTokens: learnedThreshold } : {}),
  }
}

/**
 * Codex's automatic compaction starts at its configured limit, capped at 90% of
 * the model's resolved window (rust-v0.156.1 `ModelInfo::auto_compact_token_limit`).
 * The window Codex reports is at most that resolved window, so a limit within
 * 90% of it is exactly the threshold; above that, the cap's own value is not
 * reported and the threshold stays unknown.
 */
function resolveCodexAutoCompactThreshold(limit: number | null, effectiveWindowTokens: number | null): number | null {
  if (limit === null) return null
  return effectiveWindowTokens === null || limit * 10 <= effectiveWindowTokens * 9 ? limit : null
}

/**
 * The live reader for one run: it remembers the run's configured Codex limit
 * (sent once, at the start) and attaches it to every Codex reading after it.
 */
export function createLiveCodevalancheAgentContextOccupancyReader(input: {
  selectedModelId: string
  connectionId: string
  modelChoice?: ContextModelChoice | null
}): (event: CodevalancheAgentEvent) => CodevalancheAgentContextOccupancyReport | null {
  let configuredAutoCompactTokenLimit: number | null = null
  // #52: a Codex run on a vendor gateway announces once, at the start, that its
  // window is Codex's own default; Codex's raw readings cannot say so themselves.
  let codexWindowSource: CodevalancheAgentContextWindowSource | null = null
  let lastClaudeReport: CodevalancheAgentContextOccupancyReport | null = null
  let lastClaudeModel: string | null = null
  return (event) => {
    if (isCodevalancheNativeContextReset(event)) {
      lastClaudeReport = null
      lastClaudeModel = null
      return null
    }
    const claude = isClaudeCodeContextRun(input)
    const chunk = readStdoutChunk(event, claude)
    const context = chunk === null ? null : readCodevalancheHarnessContext(chunk)
    configuredAutoCompactTokenLimit = context?.configuredAutoCompactTokenLimit ?? configuredAutoCompactTokenLimit
    if (context?.activeContextTokens === null && context.windowSource) codexWindowSource = context.windowSource
    let report = readLiveCodevalancheAgentContextOccupancyReport({ ...input, event })
    if (claude && chunk) {
      let raw: Record<string, unknown> | null = null
      try { const value: unknown = JSON.parse(chunk); if (isRecord(value)) raw = value } catch { /* Other stdout remains unchanged. */ }
      if (raw?.parent_tool_use_id == null && raw?.type === "assistant" && isRecord(raw.message)) {
        lastClaudeModel = typeof raw.message.model === "string" ? raw.message.model : null
        if (report) lastClaudeReport = report
      }
      if (raw?.parent_tool_use_id == null && raw?.type === "result" && isRecord(raw.modelUsage)) {
        const row = lastClaudeModel ? raw.modelUsage[lastClaudeModel] : null
        const window = isRecord(row) ? readTokenCount(row.contextWindow) : null
        const reading = report ?? lastClaudeReport
        if (window && reading) report = { ...reading, effectiveWindowTokens: window }
      }
      return report
    }
    // Only Codex's raw token-usage event yields a reading without a context envelope.
    if (!report || context) return report
    const labelled = codexWindowSource && report.effectiveWindowTokens !== null && !report.effectiveWindowSource
      ? { ...report, effectiveWindowSource: codexWindowSource } : report
    return withCodexAutoCompactTokenLimit(labelled, configuredAutoCompactTokenLimit)
  }
}

/** A Codex reading with the threshold its run's configured limit makes exact, if any. */
export function withCodexAutoCompactTokenLimit(
  report: CodevalancheAgentContextOccupancyReport,
  configuredAutoCompactTokenLimit: number | null,
): CodevalancheAgentContextOccupancyReport {
  const threshold = resolveCodexAutoCompactThreshold(configuredAutoCompactTokenLimit, report.effectiveWindowTokens)
  return threshold === null ? report : { ...report, autoCompactThresholdTokens: threshold }
}

/** Claude Code's run, by its native choice or its qualified selection. */
function isClaudeCodeContextRun(input: { readonly selectedModelId: string; readonly modelChoice?: ContextModelChoice | null }): boolean {
  const selection = classifyCodevalancheModelSelection(input.selectedModelId)
  return input.modelChoice?.harnessId === "claude-code"
    || (!input.modelChoice?.harnessId && selection.kind === "qualified" && selection.driverId === "anthropic-cli")
}

function readStdoutChunk(event: CodevalancheAgentEvent, claudeEvidence = true): string | null {
  // #139: Codex's token-usage line is `tool.stdout` in older runs and marked evidence since; read once either way.
  const marked = readCodevalancheAgentToolOutputText(event)
  if (marked !== null) return marked
  // Claude's native Collector publishes raw request telemetry as stream_json evidence. An older
  // Codex run also journaled each stdout line as unmarked evidence, beside its `tool.stdout`
  // copy, so that evidence is read only for Claude Code's run, never a second time for Codex.
  if (!claudeEvidence) return null
  const payload = event.payload as { kind?: unknown; content?: unknown; capabilityId?: unknown }
  return event.kind === "evidence.added" && payload?.kind === "stream_json" && payload.capabilityId === "external_agent.run" && typeof payload.content === "string" ? payload.content : null
}

/** A completed native compaction makes the previous numerator obsolete. */
export function isCodevalancheNativeContextReset(event: CodevalancheAgentEvent): boolean {
  const chunk = readStdoutChunk(event)
  if (!chunk || (!chunk.includes("contextCompaction") && !chunk.includes("compact_boundary"))) return false
  let raw: unknown
  try { raw = JSON.parse(chunk) } catch { return false }
  if (!isRecord(raw)) return false
  if (raw.type === "system" && raw.subtype === "compact_boundary" && raw.parent_tool_use_id == null) return true
  return raw.schema === "codevalanche.harness_semantic_event.v1" && raw.harnessId === "codex"
    && raw.eventType === "item/completed" && isRecord(raw.raw) && isRecord(raw.raw.item) && raw.raw.item.type === "contextCompaction"
}

/** Reads exact retained-context telemetry while the provider tool is still running. */
function readLiveCodevalancheAgentContextOccupancyReport(input: {
  event: CodevalancheAgentEvent
  selectedModelId: string
  connectionId: string
  modelChoice?: ContextModelChoice | null
}): CodevalancheAgentContextOccupancyReport | null {
  const chunk = readStdoutChunk(input.event, isClaudeCodeContextRun(input))
  if (chunk === null) return null
  const context = readCodevalancheHarnessContext(chunk)
  if (context) {
    // Claude Code's own reading: the driver is the selection's, as on the
    // provider's final report; the normalizer still binds it to the selection.
    const selection = classifyCodevalancheModelSelection(input.selectedModelId)
    const driverId = selection.kind === "qualified" ? selection.driverId : input.modelChoice?.driverId
    if (context.activeContextTokens === null || !driverId) return null
    return normalizeCodevalancheAgentContextOccupancyReport({
      format: CODEVALANCHE_AGENT_CONTEXT_OCCUPANCY_FORMAT,
      driverId,
      selectedModelId: input.selectedModelId,
      connectionId: input.connectionId,
      activeContextTokens: context.activeContextTokens,
      effectiveWindowTokens: context.effectiveWindowTokens,
      ...(context.windowSource ? { effectiveWindowSource: context.windowSource } : {}),
      ...(context.learnedAutoCompactThresholdTokens
        ? { autoCompactThresholdTokens: context.learnedAutoCompactThresholdTokens, autoCompactThresholdSource: "learned" } : {}),
      source: "provider_reported",
      precision: "exact",
    }, input)
  }
  let semantic: unknown
  try { semantic = JSON.parse(chunk) } catch { return null }
  const selection = classifyCodevalancheModelSelection(input.selectedModelId)
  const driverId = selection.kind === "qualified" ? selection.driverId : input.modelChoice?.driverId
  const harnessId = input.modelChoice?.harnessId
  if (isRecord(semantic) && (harnessId === "claude-code" || (!harnessId && driverId === "anthropic-cli"))
    && semantic.parent_tool_use_id == null) {
    const usage = semantic.type === "assistant" && isRecord(semantic.message) ? semantic.message.usage
      : semantic.type === "result" && isRecord(semantic.usage)
        ? (Array.isArray(semantic.usage.iterations) ? semantic.usage.iterations.at(-1) : semantic.num_turns === 1 ? semantic.usage : null) : null
    if (!isRecord(usage) || readTokenCount(usage.input_tokens) === null) return null
    const active = Number(usage.input_tokens) + (readTokenCount(usage.cache_read_input_tokens) ?? 0) + (readTokenCount(usage.cache_creation_input_tokens) ?? 0)
    const rows = isRecord(semantic.modelUsage) ? Object.values(semantic.modelUsage).filter(isRecord) : []
    return normalizeCodevalancheAgentContextOccupancyReport({ format: CODEVALANCHE_AGENT_CONTEXT_OCCUPANCY_FORMAT,
      driverId, selectedModelId: input.selectedModelId, connectionId: input.connectionId,
      activeContextTokens: active, effectiveWindowTokens: rows.length === 1 ? readTokenCount(rows[0]!.contextWindow) : null,
      source: "provider_reported", precision: "exact",
    }, input)
  }
  // A native frame belongs to this run's harness, never another selected agent.
  if (harnessId && harnessId !== "codex") return null
  if (!isRecord(semantic)
    || semantic.schema !== "codevalanche.harness_semantic_event.v1"
    || semantic.harnessId !== "codex"
    || semantic.eventType !== "thread/tokenUsage/updated"
    || !isRecord(semantic.raw)
    || semantic.raw.type !== "thread/tokenUsage/updated"
    || !isRecord(semantic.raw.tokenUsage)) return null
  const tokenUsage = semantic.raw.tokenUsage
  const last = isRecord(tokenUsage.last) ? tokenUsage.last : tokenUsage
  const activeContextTokens = readTokenCount(last.totalTokens ?? last.total_tokens)
    ?? sumRetainedTokens(last)
  const effectiveWindowTokens = readTokenCount(
    tokenUsage.modelContextWindow
      ?? tokenUsage.modelContextWindowTokens
      ?? tokenUsage.model_context_window_tokens,
  )
  if (activeContextTokens === null || effectiveWindowTokens === 0) return null
  return normalizeCodevalancheAgentContextOccupancyReport({
    format: CODEVALANCHE_AGENT_CONTEXT_OCCUPANCY_FORMAT,
    // #52: Codex also runs `openai:` and the gateways' models; the reading is the selection's.
    driverId: driverId ?? readCodexRunDriverId(input.selectedModelId),
    selectedModelId: input.selectedModelId,
    connectionId: input.connectionId,
    activeContextTokens,
    effectiveWindowTokens,
    source: "provider_reported",
    precision: "exact",
  }, input)
}

/** The driver a Codex run's selection names (`codex`, `openai`, a gateway's); `codex` when it names none. */
function readCodexRunDriverId(selectedModelId: string): string {
  const selection = classifyCodevalancheModelSelection(selectedModelId)
  return selection.kind === "qualified" ? selection.driverId : "codex"
}

function sumRetainedTokens(value: Record<string, unknown>): number | null {
  const first = readTokenCount(value.inputTokens ?? value.input_tokens)
  if (first === null) return null
  return first
    + (readTokenCount(value.cachedInputTokens ?? value.cached_input_tokens) ?? 0)
    + (readTokenCount(value.outputTokens ?? value.output_tokens) ?? 0)
    + (readTokenCount(value.reasoningOutputTokens ?? value.reasoning_output_tokens) ?? 0)
}

function readTokenCount(value: unknown): number | null {
  return Number.isSafeInteger(value) && (value as number) >= 0 ? value as number : null
}

/**
 * Codex's already-verified app-server snapshot, expressed in the neutral shape.
 *
 * Codex keeps every guard it had (`buildCodexRunPreview` still validates the raw
 * wire before this ever sees it); this adapter only stops the neutral contract
 * from being defined by one provider's field spellings.
 */
export function adaptCodexContextWindowToOccupancyReport(
  contextWindow: {
    readonly selectedModelId: string
    readonly connectionId: string
    readonly activeContextTokens: number
    readonly modelContextWindowTokens: number | null
  } | null | undefined,
): CodevalancheAgentContextOccupancyReport | null {
  if (!contextWindow) return null
  return normalizeCodevalancheAgentContextOccupancyReport(
    {
      format: CODEVALANCHE_AGENT_CONTEXT_OCCUPANCY_FORMAT,
      driverId: readCodexRunDriverId(contextWindow.selectedModelId),
      selectedModelId: contextWindow.selectedModelId,
      connectionId: contextWindow.connectionId,
      activeContextTokens: contextWindow.activeContextTokens,
      effectiveWindowTokens: contextWindow.modelContextWindowTokens,
      source: "provider_reported",
      precision: "exact",
    },
    { selectedModelId: contextWindow.selectedModelId },
  )
}

// ---------------------------------------------------------------------------
// Advisory context warnings
// ---------------------------------------------------------------------------
//
// Ported from the donor's `apps/server/src/provider/claudeTokenUsage.ts`
// (`decideClaudeContextUsageWarnings`) with the provider name removed: the
// thresholds describe prompt economics that every cached-prompt provider shares,
// so hard-coding "Claude" into them would rebuild the exact single-provider
// defect this module exists to remove.

