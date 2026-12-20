/**
 * THE WORKSPACE TOKEN BUDGET (UPF production list S4, 15 Oct 2026): a limit the
 * PERSON sets on one workspace, counted across all its runs, warned about
 * before it is reached and announced when it is. n10 I2 (Maintainer's native rule
 * and decision A2, 15 Nov 2026): the budget only informs. Nothing is refused,
 * paused or stopped because of it; the person reads the line and decides.
 *
 * WHY IT WAS OFF. `workspaceAiBudget.ts` only ever MEASURED, and by the time
 * this existed nothing called it. Two decisions made a token budget non-binding
 * (the full history is in that file's header): the owner's rule of 14 Jul 2026
 * that the product imposes no cap of its own on the harnesses it fronts, and the
 * retirement of the release gate that was the report's last caller. Neither
 * forbids a limit the person chose: a budget set by the person is the person's
 * own, and honouring it is not the product gating a harness.
 *
 * SO THERE IS NO DEFAULT AND NOTHING HAPPENS WITHOUT ONE. A workspace has a
 * budget only when `CODEVALANCHE_AI_WORKSPACE_TOKEN_BUDGET[_<tenant>[_<workspace>]]`
 * names one (lib/ai-usage/workspaceTokenBudgetConfig.ts). Without it the run is
 * counted and never limited; this module returns no signal and starts nothing.
 *
 * WHAT IS COUNTED, FOR EVERY HARNESS. The run's NEW tokens as
 * `codevalancheAgentRunLimits.ts` measures them -- what Claude Code, Codex and
 * Gemini CLI report the model read or wrote in this run, prompt-cache re-reads
 * excluded (a long turn re-reads its whole context on every call; counting that
 * would spend a budget on nothing the person asked for). A harness that reports
 * no usage (ZCode, the ACP harnesses) adds nothing here; the per-run step limit
 * still counts it. Local-engine runs count like any other: a token is a
 * token of work, and the person's limit is on the workspace, not on a bill.
 *
 * WHY NOT THE USAGE LEDGER. It has a row per finished Claude turn, but none for
 * a Codex cloud-route or a Gemini CLI turn, and its totals include cache reads.
 * Spend that is not in it could never be counted. So the run's own measurement
 * is kept here, per workspace, in a small append-only file: `{"r": runId,
 * "t": the run's new tokens so far}` per line; a workspace's spend is the sum
 * over runs of each run's highest line. That makes every write idempotent (a
 * line seen twice, a restarted counter, two processes: the highest wins, nothing
 * is added twice), a torn last line harmless (it is skipped), and a crash
 * lose at most the tokens since the last report.
 *
 * WHAT HAPPENS.
 *   - A run STARTS: if the workspace has already used the budget the run is
 *     given one `budget.updated` blocked line saying so, and it starts anyway.
 *     From 80% a warning is journaled instead.
 *   - A run is RUNNING: each report of new tokens is added; at 80% one warning
 *     line is journaled, at 100% one blocked line, and the run keeps going.
 *     Every other run of the workspace is told the same at its next report.
 *
 * The state is inside the instance (the desktop runtime keeps one on its
 * process-wide deps), not in a module variable, so a second copy of this module
 * in another Next chunk cannot split a run's count in two.
 */
import { createHash } from "node:crypto"
import fs from "node:fs"
import path from "node:path"

import { appendScratchFileSync, writeFileAtomicDurableSync } from "../../desktop/bridge/durable-file-io.mjs"

import { resolveWorkspaceAiTokenBudget, WORKSPACE_TOKEN_BUDGET_WARN_RATIO } from "../ai-usage/workspaceTokenBudgetConfig.ts"
import type { CodevalancheAgentBudgetUpdatedPayload, CodevalancheAgentRunState } from "./codevalancheAgentPlatformKernel.ts"
import { CODEVALANCHE_WORKSPACE_TOKEN_BUDGET_ID } from "./codevalancheAgentRunLimitPolicy.ts"

// The conversation reads these lines by this id (`readCodevalancheAgentBudgetNote`).
export { CODEVALANCHE_WORKSPACE_TOKEN_BUDGET_ID }
const CONFIG_WARNING_BUDGET_ID = "workspace.tokens.config"

/**
 * The failure code a run was refused with, before n10 I2, when its workspace had
 * used its budget. Nothing writes it any more; an older journal may still carry
 * it, and the run status still says it in the person's language.
 */
export const CODEVALANCHE_WORKSPACE_BUDGET_EXHAUSTED_CODE = "workspace_budget_exhausted"

type CodevalancheWorkspaceTokenBudgetSignal = CodevalancheAgentBudgetUpdatedPayload & {
  readonly severity: "warning" | "blocked"
  readonly message: string
}

export type CodevalancheWorkspaceTokenBudget = {
  /**
   * A run is starting in this workspace: what to journal before it dispatches
   * anything (a blocked entry when the budget is used up, a warning from 80%,
   * a warning when the configured value is not a usable number). Empty when the
   * workspace has no budget.
   */
  assessStart(input: { runId: string; workspaceId: string | null | undefined }): readonly CodevalancheWorkspaceTokenBudgetSignal[]
  /**
   * The run has used `runTokens` new tokens so far (a count that only grows).
   * Adds what is new to the workspace's spend and returns the thresholds this
   * crossed, each once per run.
   */
  observe(input: { runId: string; workspaceId: string | null | undefined; runTokens: number }): readonly CodevalancheWorkspaceTokenBudgetSignal[]
  /** The workspace's spend now, read from the file (what a new run would start from). */
  readSpent(workspaceId: string): number
}

export type CodevalancheWorkspaceTokenBudgetOptions = {
  /** Where the per-workspace tally files live; null keeps the count in memory only. */
  rootDir: string | null
  /** The environment the budget is read from, at the first use of each run. Default: `process.env`. */
  env?: Readonly<Record<string, string | undefined>>
  /** The tenant the run's spend belongs to; a failure reads as an unknown tenant, not as an error. */
  resolveTenantId?: () => string
  warnRatio?: number
}

const NONE: readonly CodevalancheWorkspaceTokenBudgetSignal[] = Object.freeze([])
/** A tally is rewritten (one line per run) once it has grown to this many lines. */
const TALLY_COMPACT_LINES = 4_000
/** Runs a tally keeps one line for; the older ones are folded into a single archive line. */
const TALLY_RUNS_KEPT = 5_000
const ARCHIVE_RUN_ID = "~archive"
/** Runs followed at once; the oldest is forgotten first (its count lives in the tally, so nothing is lost). */
const RUN_ENTRIES_CAP = 256
const UNKNOWN_TENANT = "orphan-unknown"

type Tally = {
  readonly file: string | null
  /** Each run's highest reported count, oldest first. */
  readonly runs: Map<string, number>
  total: number
  lines: number
  directoryReady: boolean
}

type WorkspaceTokenBudgetLedger = {
  readonly tally: Tally
  readonly limit: number | null
  readonly source: string | null
  readonly invalidSource: string | null
  seen: number
  warned: boolean
  blocked: boolean
  configReported: boolean
}

export function createCodevalancheWorkspaceTokenBudget(options: CodevalancheWorkspaceTokenBudgetOptions): CodevalancheWorkspaceTokenBudget {
  const warnRatio = options.warnRatio ?? WORKSPACE_TOKEN_BUDGET_WARN_RATIO
  const tallies = new Map<string, Tally>()
  const entries = new Map<string, WorkspaceTokenBudgetLedger>()

  function tenantId(): string {
    try {
      return options.resolveTenantId?.().trim() || UNKNOWN_TENANT
    } catch {
      return UNKNOWN_TENANT
    }
  }

  function tallyFor(tenant: string, workspaceId: string, reload: boolean): Tally {
    const key = createHash("sha256").update(`${tenant}\u0000${workspaceId}`).digest("hex").slice(0, 40)
    let tally = tallies.get(key)
    if (!tally) {
      tally = {
        file: options.rootDir ? path.join(options.rootDir, `${key}.jsonl`) : null,
        runs: new Map(),
        total: 0,
        lines: 0,
        directoryReady: false,
      }
      tallies.set(key, tally)
      reload = true
    }
    if (reload) loadTally(tally)
    return tally
  }

  /** Folds the file into the tally: a run keeps the higher of what memory and the file say. */
  function loadTally(tally: Tally): void {
    if (!tally.file) return
    let text: string
    try {
      text = fs.readFileSync(/*turbopackIgnore: true*/ tally.file, "utf8")
    } catch {
      return
    }
    let lines = 0
    for (const line of text.split("\n")) {
      if (!line) continue
      lines += 1
      const parsed = parseTallyLine(line)
      if (parsed) raise(tally, parsed.runId, parsed.tokens)
    }
    tally.lines = lines
  }

  function raise(tally: Tally, runId: string, tokens: number): boolean {
    const previous = tally.runs.get(runId) ?? 0
    if (tokens <= previous) return false
    tally.runs.set(runId, tokens)
    tally.total += tokens - previous
    return true
  }

  function persist(tally: Tally, runId: string, tokens: number): void {
    if (!tally.file) return
    try {
      if (!tally.directoryReady) {
        fs.mkdirSync(/*turbopackIgnore: true*/ path.dirname(tally.file), { recursive: true })
        tally.directoryReady = true
      }
      appendScratchFileSync(/*turbopackIgnore: true*/ tally.file, `${JSON.stringify({ r: runId, t: tokens })}\n`)
      tally.lines += 1
      if (tally.lines >= TALLY_COMPACT_LINES && tally.lines >= 2 * tally.runs.size) compact(tally)
    } catch {
      // Accounting must never fail a turn. The count stays in memory and the next
      // report of this run writes its higher line.
      return
    }
  }

  /** One line per run; runs beyond the most recent ones fold into one archive line. Best effort, never throws. */
  function compact(tally: Tally): void {
    if (!tally.file) return
    try {
      const overflow = tally.runs.size - TALLY_RUNS_KEPT
      if (overflow > 0) {
        let archived = tally.runs.get(ARCHIVE_RUN_ID) ?? 0
        let folded = 0
        for (const [runId, tokens] of [...tally.runs]) {
          if (folded >= overflow) break
          if (runId === ARCHIVE_RUN_ID) continue
          archived += tokens
          tally.runs.delete(runId)
          folded += 1
        }
        tally.runs.delete(ARCHIVE_RUN_ID)
        tally.runs.set(ARCHIVE_RUN_ID, archived)
      }
      const body = [...tally.runs].map(([runId, tokens]) => JSON.stringify({ r: runId, t: tokens })).join("\n")
      writeFileAtomicDurableSync(/*turbopackIgnore: true*/ tally.file, `${body}\n`)
      tally.lines = tally.runs.size
    } catch {
      // Left as it was: the next report tries again.
      return
    }
  }

  function entryFor(runId: string, workspaceId: string | null | undefined, reload: boolean): WorkspaceTokenBudgetLedger | null {
    const workspace = typeof workspaceId === "string" ? workspaceId.trim() : ""
    if (!runId || !workspace) return null
    let entry = entries.get(runId)
    if (entry) {
      entries.delete(runId)
      entries.set(runId, entry)
      return entry
    }
    const tenant = tenantId()
    const budget = resolveWorkspaceAiTokenBudget({ tenantId: tenant, workspaceId: workspace, env: options.env })
    entry = {
      tally: tallyFor(tenant, workspace, reload),
      limit: budget.tokens,
      source: budget.source,
      invalidSource: budget.invalidSource,
      seen: 0,
      warned: false,
      blocked: false,
      configReported: false,
    }
    entries.set(runId, entry)
    while (entries.size > RUN_ENTRIES_CAP) {
      const oldest = entries.keys().next().value
      if (oldest === undefined) break
      entries.delete(oldest)
    }
    return entry
  }

  function warningSignal(entry: WorkspaceTokenBudgetLedger & { limit: number }): CodevalancheWorkspaceTokenBudgetSignal {
    const used = entry.tally.total
    return {
      budgetId: CODEVALANCHE_WORKSPACE_TOKEN_BUDGET_ID,
      metric: "tokens",
      current: used,
      limit: entry.limit,
      severity: "warning",
      message: `This project has used ${formatCount(used)} of its ${formatCount(entry.limit)} new-token budget (${Math.floor((used / entry.limit) * 100)}%). The budget only informs; runs keep going.`,
    }
  }

  function blockedSignal(entry: WorkspaceTokenBudgetLedger & { limit: number }, starting: boolean): CodevalancheWorkspaceTokenBudgetSignal {
    const used = entry.tally.total
    const shown = `${formatCount(used)}/${formatCount(entry.limit)} new tokens`
    const remedy = `To change it, raise or remove ${entry.source ?? "the project's token budget"}.`
    return {
      budgetId: CODEVALANCHE_WORKSPACE_TOKEN_BUDGET_ID,
      metric: "tokens",
      current: used,
      limit: entry.limit,
      severity: "blocked",
      message: starting
        ? `This project has used up its token budget (${shown}). The budget only informs, so this run starts anyway. ${remedy}`
        : `This project reached its token budget (${shown}) and the run keeps going; the budget only informs. ${remedy}`,
    }
  }

  return {
    assessStart(input) {
      try {
        const entry = entryFor(input.runId, input.workspaceId, true)
        if (!entry) return NONE
        const signals: CodevalancheWorkspaceTokenBudgetSignal[] = []
        if (entry.invalidSource && !entry.configReported) {
          entry.configReported = true
          signals.push({
            budgetId: CONFIG_WARNING_BUDGET_ID,
            metric: "tokens",
            current: 0,
            limit: null,
            severity: "warning",
            message: `${entry.invalidSource} is not a positive whole number of tokens, so this project has no token budget.`,
          })
        }
        if (entry.limit === null) return signals.length > 0 ? signals : NONE
        const sized = entry as WorkspaceTokenBudgetLedger & { limit: number }
        if (entry.tally.total >= entry.limit) {
          entry.blocked = true
          entry.warned = true
          signals.push(blockedSignal(sized, true))
        } else if (entry.tally.total >= Math.ceil(entry.limit * warnRatio)) {
          entry.warned = true
          signals.push(warningSignal(sized))
        }
        return signals.length > 0 ? signals : NONE
      } catch {
        return NONE
      }
    },

    observe(input) {
      try {
        const entry = entryFor(input.runId, input.workspaceId, false)
        if (!entry) return NONE
        const runTokens = Number.isSafeInteger(input.runTokens) ? input.runTokens : 0
        if (runTokens <= entry.seen) return NONE
        entry.seen = runTokens
        if (raise(entry.tally, input.runId, runTokens)) persist(entry.tally, input.runId, runTokens)
        if (entry.limit === null || entry.blocked) return NONE
        const sized = entry as WorkspaceTokenBudgetLedger & { limit: number }
        if (entry.tally.total >= entry.limit) {
          entry.blocked = true
          entry.warned = true
          return [blockedSignal(sized, false)]
        }
        if (!entry.warned && entry.tally.total >= Math.ceil(entry.limit * warnRatio)) {
          entry.warned = true
          return [warningSignal(sized)]
        }
        return NONE
      } catch {
        return NONE
      }
    },

    readSpent(workspaceId) {
      return tallyFor(tenantId(), workspaceId.trim(), true).total
    },
  }
}

/**
 * A run has just started: journals what the workspace's budget has to say about
 * it (`assessStart`) before the run dispatches anything, and answers the run's
 * state after that. Never fails the start: a budget that cannot be read leaves
 * the run exactly as it was.
 */
export function journalCodevalancheWorkspaceTokenBudgetAtStart(
  budget: CodevalancheWorkspaceTokenBudget | undefined,
  owner: { recordBudgetUpdated(input: CodevalancheAgentBudgetUpdatedPayload): CodevalancheAgentRunState },
  started: CodevalancheAgentRunState,
): CodevalancheAgentRunState {
  if (!budget || !started.runId) return started
  try {
    let state = started
    for (const payload of budget.assessStart({ runId: started.runId, workspaceId: started.workspace?.id })) {
      state = owner.recordBudgetUpdated(payload)
    }
    return state
  } catch {
    return started
  }
}

function parseTallyLine(line: string): { runId: string; tokens: number } | null {
  try {
    const value: unknown = JSON.parse(line)
    if (typeof value !== "object" || value === null) return null
    const { r, t } = value as { r?: unknown; t?: unknown }
    if (typeof r !== "string" || !r || typeof t !== "number" || !Number.isSafeInteger(t) || t < 0) return null
    return { runId: r, tokens: t }
  } catch {
    return null
  }
}

function formatCount(value: number): string {
  return value.toLocaleString("en-US")
}
