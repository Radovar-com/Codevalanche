import type { CodevalancheAgentRunNarration, CodevalancheAgentRunStep } from "@/lib/agent/codevalancheAgentRunSteps"
import {
  readCodevalancheStudioFormattingLocale,
  translateCodevalancheStudio as studioT,
} from "@/lib/localization/codevalancheStudioLocalization"
import type { CodevalancheStudioLocaleKey } from "@/lib/localization/codevalancheStudioLocaleKeys"

/**
 * "Ran 4 commands, read 3 files and searched the web": what a group of steps
 * did, in one line (owner, 11 Oct 2026, "like Claude desktop").
 *
 * The steps group is folded by default, so its header has to say what is
 * inside it. Each kind of step is counted once, in the order the turn first
 * did it, and said as a plural phrase of the reader's language
 * (`studio.steps.summary.*`, CLDR categories per bundle); the phrases are
 * joined the way the language joins a list (`Intl.ListFormat`), and the line
 * starts with a capital.
 *
 * Pure and memoized: a long run re-renders its header on every notify tick,
 * and the same snapshot (the fold returns the same object until something
 * changes) is summarised once per locale.
 */

export type CodevalancheAgentRunStepsSummaryKind =
  | "commands"
  | "backgroundStarted"
  | "backgroundFinished"
  | "filesRead"
  | "filesEdited"
  | "filesCreated"
  | "filesDeleted"
  | "filesPending"
  | "filesUnchanged"
  | "searches"
  | "webSearches"
  | "pagesFetched"
  | "browser"
  | "computerUse"
  | "questions"
  | "approvals"
  | "tools"
  | "subagents"

const SUMMARY_KEYS: Readonly<Record<CodevalancheAgentRunStepsSummaryKind, CodevalancheStudioLocaleKey>> = {
  commands: "studio.steps.summary.commands",
  backgroundStarted: "studio.steps.summary.backgroundStarted",
  backgroundFinished: "studio.steps.summary.backgroundFinished",
  filesRead: "studio.steps.summary.filesRead",
  filesEdited: "studio.steps.summary.filesEdited",
  filesCreated: "studio.steps.summary.filesCreated",
  filesDeleted: "studio.steps.summary.filesDeleted",
  filesPending: "studio.steps.summary.filesPending",
  filesUnchanged: "studio.steps.summary.filesUnchanged",
  searches: "studio.steps.summary.searches",
  webSearches: "studio.steps.summary.webSearches",
  pagesFetched: "studio.steps.summary.pagesFetched",
  browser: "studio.steps.summary.browser",
  computerUse: "studio.steps.summary.computerUse",
  questions: "studio.steps.summary.questions",
  approvals: "studio.steps.summary.approvals",
  tools: "studio.steps.summary.tools",
  subagents: "studio.steps.summary.subagents",
}

export function classifyCodevalancheAgentRunStep(step: CodevalancheAgentRunStep): CodevalancheAgentRunStepsSummaryKind {
  switch (step.kind) {
    case "command":
      return step.background === "ended" ? "backgroundFinished" : step.background === "running" ? "backgroundStarted" : "commands"
    case "file_read":
      return "filesRead"
    case "file_edit":
      // Astra's Linux audit, 17 Dec 2026: a change is "created/edited/deleted"
      // only once the harness reported it done. Waiting for approval (or still
      // open when the run ended) it is only wanted; declined or failed, the
      // file was not changed.
      if (step.status === "running" || step.status === "stopped") return "filesPending"
      if (step.status === "failed") return "filesUnchanged"
      return step.fileAction === "create" ? "filesCreated" : step.fileAction === "delete" ? "filesDeleted" : "filesEdited"
    case "search":
      return "searches"
    case "web":
      return /^https?:\/\//iu.test(step.label.trim()) ? "pagesFetched" : "webSearches"
    case "browser":
      return "browser"
    case "computer_use":
      return "computerUse"
    case "question":
      return "questions"
    case "approval":
      return "approvals"
    case "subagent":
      return "subagents"
    default:
      return "tools"
  }
}

/** Each kind once, with its count, in the order the turn first did it. */
function countCodevalancheAgentRunStepKinds(
  steps: readonly CodevalancheAgentRunStep[],
): Array<{ kind: CodevalancheAgentRunStepsSummaryKind; count: number }> {
  const counts = new Map<CodevalancheAgentRunStepsSummaryKind, number>()
  for (const step of steps) {
    const kind = classifyCodevalancheAgentRunStep(step)
    counts.set(kind, (counts.get(kind) ?? 0) + 1)
  }
  return [...counts].map(([kind, count]) => ({ kind, count }))
}

/** The line itself, for the given steps; empty when there are none. */
export function formatCodevalancheAgentRunStepsSummary(
  steps: readonly CodevalancheAgentRunStep[],
  locale: string = readCodevalancheStudioFormattingLocale(),
): string {
  const phrases = countCodevalancheAgentRunStepKinds(steps).map(({ kind, count }) => studioT(SUMMARY_KEYS[kind], { count }))
  if (phrases.length === 0) return ""
  let joined: string
  try {
    joined = new Intl.ListFormat(locale, { type: "conjunction", style: "long" }).format(phrases)
  } catch {
    joined = phrases.join(", ")
  }
  return joined.charAt(0).toLocaleUpperCase(locale) + joined.slice(1)
}

const summaryCache = new WeakMap<readonly CodevalancheAgentRunStep[], { locale: string; text: string }>()

/** Memoized on the steps array (the fold's snapshot keeps it until a step changes) and the locale. */
export function summarizeCodevalancheAgentRunSteps(steps: readonly CodevalancheAgentRunStep[]): string {
  const locale = readCodevalancheStudioFormattingLocale()
  const cached = summaryCache.get(steps)
  if (cached && cached.locale === locale) return cached.text
  const text = formatCodevalancheAgentRunStepsSummary(steps, locale)
  summaryCache.set(steps, { locale, text })
  return text
}

/** What the harness itself reported about the turn, rather than what the agent said. */
export function isHarnessNote(item: CodevalancheAgentRunNarration): boolean {
  return item.kind === "warning" || item.kind === "compaction"
}
