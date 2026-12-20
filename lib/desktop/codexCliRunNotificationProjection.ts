import {
  AGENT_PLAN_ACTIVITY_TARGET_MAX,
  AGENT_PLAN_ACTIVITY_TOOL_NAME_MAX,
  AGENT_PLAN_MAX_STEPS,
  AGENT_PLAN_STEP_TITLE_MAX,
  type CodevalancheAgentPlanActivity,
  type CodevalancheAgentPlanStep,
  type CodevalancheAgentPlanStepState,
} from "../agent/codevalancheAgentPlanEnvelope.ts"
import type { CodevalancheAgentExternalAgentRunOutput } from "../agent/codevalancheAgentExternalAgentRun.ts"
import { describeCodevalancheShellCommand } from "../agent/codevalancheAgentShellCommandDisplay.ts"



/** Q80: the paths of each file change Codex announced, until it completes. */
export function rememberCodexFileChangePaths(
  method: string,
  value: Record<string, unknown>,
  paths: Map<string, readonly string[]>,
): void {
  if (method !== "item/started" && method !== "item/completed") return
  const item = isRecord(value.item) ? value.item : null
  if (!item || typeof item.type !== "string" || normalizeCodexItemTypeKey(item.type) !== "filechange") return
  const itemId = typeof item.id === "string" ? item.id.trim() : ""
  if (!itemId) return
  if (method === "item/completed") {
    paths.delete(itemId)
    return
  }
  const changed = Array.isArray(item.changes)
    ? item.changes.flatMap((change) => (
        isRecord(change) && typeof change.path === "string" && change.path.trim() ? [change.path.trim()] : []
      ))
    : []
  if (changed.length > 0) paths.set(itemId, changed)
}


export function readCodexUsage(value: unknown): NonNullable<CodevalancheAgentExternalAgentRunOutput["codex"]>["usage"] {
  if (!isRecord(value)) return null
  // Some older local frames carry only the context total in `last`.
  // Prefer last-turn counters when complete, retaining the total-only fallback.
  const last = isRecord(value.last) ? value.last : null
  const hasLastCounters = last && [last.inputTokens ?? last.input_tokens, last.cachedInputTokens ?? last.cached_input_tokens,
    last.outputTokens ?? last.output_tokens, last.reasoningOutputTokens ?? last.reasoning_output_tokens].every((n) => readNumber(n) !== null)
  const total = hasLastCounters ? last! : isRecord(value.total) ? value.total : value
  const input = readNumber(total.inputTokens ?? total.input_tokens)
  const cached = readNumber(total.cachedInputTokens ?? total.cached_input_tokens)
  const output = readNumber(total.outputTokens ?? total.output_tokens)
  const reasoning = readNumber(total.reasoningOutputTokens ?? total.reasoning_output_tokens)
  if (input === null || cached === null || output === null || reasoning === null) return null
  return { input_tokens: input, cached_input_tokens: cached, output_tokens: output, reasoning_output_tokens: reasoning }
}


/**
 * The engine's two window numbers for one local selection, or nulls.
 *
 * Total by construction: the resolver reads the installed-model registry and
 * the engine load plan, either of which can be missing on a machine where the
 * model was removed between the picker and the run. A failure here must never
 * fail the run — it just means the meter shows exact tokens with no ratio.
 */
export function readContextWindow(input: {
  tokenUsage: unknown
  selectedModelId: string
  connectionId: string
  threadId: string | null
  turnId: string | null
  /**
   * W4-F2: set only on the `local_engine` route.
   *
   * Measured on the wave-4 acceptance binary: a completed LOCAL Codex run on
   * `creator-local:deepseek-r1:14b` published
   * `modelContextWindowTokens: 258400` — Codex's figure for the CLOUD model it
   * normally drives — while the same build published 8,192 effective / 32,768
   * maximum for that model before the run. On this route the denominator is
   * the engine's own window and nothing else.
   */
  localEngine?: {
    readonly effectiveWindowTokens: number | null
    readonly maxWindowTokens: number | null
  } | null
}): NonNullable<CodevalancheAgentExternalAgentRunOutput["codex"]>["contextWindow"] {
  if (!isRecord(input.tokenUsage) || !input.threadId || !input.turnId) return null
  // The last REQUEST is the retained context. Codex has been observed spelling
  // it as `last.totalTokens`, `last.total_tokens`, and (older builds) flat
  // fields on the container; a cumulative `total` is deliberately NOT read —
  // it is billing accounting, not retained context.
  const last = isRecord(input.tokenUsage.last) ? input.tokenUsage.last : input.tokenUsage
  const active = readNumber(last.totalTokens ?? last.total_tokens)
    ?? sumCodexRetainedTokens(last)
  if (active === null) return null
  // W4-F2. On a Codevalanche-served local model the denominator is the engine's
  // own window — the number this build already publishes BEFORE the first run —
  // and never the 258,400 Codex reports about the cloud model it usually
  // drives. A local run with no resolvable engine window reports NO window
  // rather than the harness's: the meter then shows exact tokens with no ratio,
  // which is the honest answer.
  const limit = input.localEngine
    ? input.localEngine.effectiveWindowTokens ?? input.localEngine.maxWindowTokens ?? null
    : readNumber(
      input.tokenUsage.modelContextWindow
        ?? input.tokenUsage.modelContextWindowTokens
        ?? input.tokenUsage.model_context_window_tokens,
    )
  return {
    format: "codevalanche.codex_app_server.context_window.v1",
    status: "exact",
    source: "thread_token_usage_last",
    selectedModelId: input.selectedModelId,
    connectionId: input.connectionId,
    threadId: input.threadId,
    turnId: input.turnId,
    activeContextTokens: active,
    modelContextWindowTokens: limit,
  }
}



function sumCodexRetainedTokens(last: Record<string, unknown>): number | null {
  const read = (value: unknown) => Number.isSafeInteger(value) && (value as number) >= 0 ? value as number : null
  const input = read(last.inputTokens ?? last.input_tokens)
  if (input === null) return null
  return input
    + (read(last.cachedInputTokens ?? last.cached_input_tokens) ?? 0)
    + (read(last.outputTokens ?? last.output_tokens) ?? 0)
    + (read(last.reasoningOutputTokens ?? last.reasoning_output_tokens) ?? 0)
}


function readNumber(value: unknown): number | null {
  return Number.isSafeInteger(value) && (value as number) >= 0 ? value as number : null
}


export function normalizeCodexItemTypeKey(itemType: string): string {
  return itemType.replace(/[_-]/g, "").toLowerCase()
}


/**
 * Codex's `update_plan` tool surfaces as an item of type `plan` (current
 * app-server protocol) or `todo_list` (older spelling, still what
 * `codevalancheDesktopHarnessSemanticEvent.ts` maps to the same `plan`
 * component) carrying a `plan` array of `{step, status}`. Read defensively —
 * `items`/`todos` and `text`/`content`/`title` as alternate field names, and
 * `completed: true` as an alternate to `status: "completed"` — because the
 * protocol version this exact field shape ships with is not pinned here; a
 * shape this function does not recognize is reported as "no plan", never
 * guessed at.
 */
export function readCodexPlanStepsFromItem(
  itemType: string,
  item: Record<string, unknown>,
  redactText: (text: string) => string = (text) => text,
): CodevalancheAgentPlanStep[] | null {
  const key = normalizeCodexItemTypeKey(itemType)
  if (key !== "plan" && key !== "todolist") return null
  const rawSteps = Array.isArray(item.plan)
    ? item.plan
    : Array.isArray(item.items)
      ? item.items
      : Array.isArray(item.todos)
        ? item.todos
        : null
  if (!rawSteps) return null
  const steps: CodevalancheAgentPlanStep[] = []
  for (const [index, raw] of rawSteps.entries()) {
    if (steps.length >= AGENT_PLAN_MAX_STEPS) break
    if (!isRecord(raw)) return null
    const titleRaw = raw.step ?? raw.text ?? raw.content ?? raw.title
    const title = typeof titleRaw === "string" ? redactText(titleRaw).trim() : ""
    if (!title) return null
    const bounded = title.length > AGENT_PLAN_STEP_TITLE_MAX ? title.slice(0, AGENT_PLAN_STEP_TITLE_MAX) : title
    const status = typeof raw.status === "string" ? raw.status.trim().toLowerCase().replace(/[_-]/g, "") : ""
    const state: CodevalancheAgentPlanStepState = raw.completed === true || status === "completed" || status === "done"
      ? "done"
      : status === "inprogress"
        ? "in_progress"
        : "pending"
    steps.push({ id: `step_${index + 1}`, title: bounded, state })
  }
  return steps
}


function truncateCodexActivityTarget(value: string): string {
  const budget = AGENT_PLAN_ACTIVITY_TARGET_MAX - 1
  return value.length > budget ? value.slice(0, budget) : value
}


function truncateCodexActivityToolName(value: string): string {
  const budget = AGENT_PLAN_ACTIVITY_TOOL_NAME_MAX - 1
  return value.length > budget ? value.slice(0, budget) : value
}


/**
 * What the item currently running is doing, as FACTS -- never a formatted
 * sentence. The UI (studioT) turns kind into words in the viewer language.
 */
export function classifyCodexItemActivity(itemType: string, item: Record<string, unknown>, redactText: (text: string) => string = (text) => text): CodevalancheAgentPlanActivity | null {
  const key = normalizeCodexItemTypeKey(itemType)
  if (key === "commandexecution") {
    // Q2: Codex's own parse of the command (`commandActions`), or the command
    // with its shell wrapper removed — never `"C:\\...\\powershell.exe" -Command ...`.
    const command = describeCodevalancheShellCommand(item.command, { actions: item.commandActions, redactText })
    return command ? { kind: "run", target: truncateCodexActivityTarget(command) } : { kind: "run" }
  }
  if (key === "filechange") {
    const firstChange = Array.isArray(item.changes) && isRecord(item.changes[0]) ? item.changes[0] : null
    const changePath = typeof item.path === "string"
      ? item.path
      : typeof firstChange?.path === "string" ? firstChange.path : ""
    return changePath ? { kind: "edit", target: truncateCodexActivityTarget(changePath) } : { kind: "edit" }
  }
  if (key === "mcptoolcall") {
    const toolName = typeof item.tool === "string" ? item.tool : typeof item.name === "string" ? item.name : ""
    return toolName ? { kind: "tool", toolName: truncateCodexActivityToolName(toolName) } : null
  }
  if (key === "websearch") {
    const query = typeof item.query === "string" ? redactText(item.query).trim() : ""
    return query ? { kind: "web_search", target: truncateCodexActivityTarget(query) } : { kind: "web_search" }
  }
  if (key === "reasoning") return { kind: "thinking" }
  // #141: Codex compacting its context (automatically or on request) is said while it runs.
  if (key === "contextcompaction") return { kind: "compact" }
  return null
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
