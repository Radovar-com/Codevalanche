import { CodevalancheStudioError } from "./codevalancheStudioErrors.ts"

/**
 * f51 v2: "Export as Markdown". A readable file of the whole conversation, with
 * what the agent did on each turn (the commands it ran, the files it read and
 * changed), a full archive. The JSON export stays the transfer
 * format for import; this one is for reading and sharing.
 *
 * It reads what the app already serves: the conversation report (every entry,
 * the run id of each agent answer, the files it changed) and each finished
 * run's folded steps (`/agent/runs/{runId}/steps`). Nothing new is stored.
 */
import type { CodevalancheAgentRunStep, CodevalancheAgentRunStepsSnapshot } from "../../../lib/agent/codevalancheAgentRunSteps.ts"
import { fetchCodevalancheAgentRunSteps, type CodevalancheAgentRunStepsFetch } from "../../../lib/agent/codevalancheAgentRunStepsClient.ts"
import type { CodevalancheWorkspaceConversationEntry } from "../../../lib/codevalanche/workspace/schemas/delivery.ts"
import { codevalancheRoutePath } from "../../../lib/generated/contracts/workspace-routes/index.ts"

type CodevalancheConversationMarkdownEntry = Readonly<Pick<
  CodevalancheWorkspaceConversationEntry,
  "title" | "body" | "createdAt" | "relatedId"
>> & {
  /** Older reports may contain other entry kinds; the formatter skips them. */
  readonly kind: string
  readonly changedPaths?: Readonly<CodevalancheWorkspaceConversationEntry["changedPaths"]>
  /** SOL-24n: "coordinator" on a Coordinator correction taken into the agent's running turn. */
  readonly from?: string
}

export type { CodevalancheConversationMarkdownEntry }

export type CodevalancheConversationMarkdownWords = {
  readonly you: string
  readonly agent: string
  /** SOL-24n: the heading of a Coordinator correction (else it reads as "you"). */
  readonly coordinator?: string
  readonly steps: string
  readonly changedFiles: string
}

/** At most this many agent turns get their steps read; later turns keep their answer and files. */
const CODEVALANCHE_CONVERSATION_MARKDOWN_STEP_RUNS = 200

const STATUS_MARK: Record<CodevalancheAgentRunStep["status"], string> = { done: "✓", failed: "✗", stopped: "■", running: "…" }

function inlineCode(text: string): string {
  const flat = text.replace(/\s+/gu, " ").trim()
  const fence = flat.includes("`") ? "``" : "`"
  return `${fence}${fence.length > 1 ? " " : ""}${flat}${fence.length > 1 ? " " : ""}${fence}`
}

function stepLine(step: CodevalancheAgentRunStep): string {
  const what = step.description?.trim() || step.toolName?.trim() || ""
  const label = step.label.trim()
  const exit = step.exitCode !== null && step.exitCode !== 0 ? ` (exit ${step.exitCode})` : ""
  return `- ${STATUS_MARK[step.status]} ${label && what && label !== what ? `${what}: ${inlineCode(label)}` : label ? inlineCode(label) : what}${exit}`
}

/** The Markdown text: title, then each message in order, an agent turn followed by its steps and changed files. */
export function buildCodevalancheConversationMarkdown(input: {
  readonly title: string
  readonly entries: readonly CodevalancheConversationMarkdownEntry[]
  readonly stepsByRun: ReadonlyMap<string, CodevalancheAgentRunStepsSnapshot>
  readonly words: CodevalancheConversationMarkdownWords
}): string {
  const out: string[] = [`# ${input.title.trim() || "Codevalanche"}`, ""]
  for (const entry of input.entries) {
    if (entry.kind !== "user" && entry.kind !== "agent") continue
    const who = entry.kind === "user"
      ? entry.from === "coordinator" && input.words.coordinator ? input.words.coordinator : input.words.you
      : input.words.agent
    out.push(`## ${who} · ${entry.createdAt}`, "", entry.body.trim(), "")
    if (entry.kind !== "agent") continue
    const snapshot = entry.relatedId ? input.stepsByRun.get(entry.relatedId) : undefined
    const steps = snapshot?.steps.filter(step => step.kind !== "question" || step.label.trim()) ?? []
    if (steps.length) {
      out.push(`### ${input.words.steps}`, "")
      if (snapshot && snapshot.omittedStepCount > 0) out.push(`- … ${snapshot.omittedStepCount}`)
      out.push(...steps.map(stepLine), "")
    }
    const files = [...new Set(entry.changedPaths ?? [])]
    if (files.length) out.push(`### ${input.words.changedFiles}`, "", ...files.map(path => `- ${inlineCode(path)}`), "")
  }
  return out.join("\n").replace(/\n{3,}/gu, "\n\n").trimEnd() + "\n"
}

/** A file name from the title, safe on Windows; never empty. */
export function codevalancheConversationMarkdownFileName(title: string): string {
  const base = title.normalize("NFKC")
    .replace(/\p{Cc}/gu, char => char.charCodeAt(0) < 0x20 ? " " : char)
    .replace(/[<>:"/\\|?*]+/gu, " ").replace(/\s+/gu, " ").trim().replace(/[. ]+$/u, "").slice(0, 80)
  return `${base || "codevalanche-conversation"}.md`
}

function readEntries(value: unknown): CodevalancheConversationMarkdownEntry[] | null {
  if (!Array.isArray(value)) return null
  return value.flatMap((raw): CodevalancheConversationMarkdownEntry[] => {
    if (!raw || typeof raw !== "object") return []
    const entry = raw as Record<string, unknown>
    if (typeof entry.kind !== "string" || typeof entry.body !== "string" || typeof entry.createdAt !== "string") return []
    return [{
      kind: entry.kind,
      title: typeof entry.title === "string" ? entry.title : "",
      body: entry.body,
      createdAt: entry.createdAt,
      relatedId: typeof entry.relatedId === "string" && entry.relatedId ? entry.relatedId : null,
      changedPaths: Array.isArray(entry.changedPaths) ? entry.changedPaths.filter((path): path is string => typeof path === "string") : [],
      ...(entry.from === "coordinator" ? { from: "coordinator" } : {}),
    }]
  })
}

/** Reads the report and the steps of each agent turn, and returns the Markdown; throws "conversation_markdown_failed" when the report is unreadable. */
export async function readCodevalancheConversationMarkdown(input: Pick<Parameters<typeof buildCodevalancheConversationMarkdown>[0], "title" | "words"> & {
  readonly workspaceId: string
  readonly conversationId: string
  readonly fetchImpl: CodevalancheAgentRunStepsFetch
}): Promise<string> {
  const response = await input.fetchImpl(
    codevalancheRoutePath("/api/codevalanche/workspaces/:param/conversations/:param/report", input.workspaceId, input.conversationId),
    { cache: "no-store" },
  )
  const payload = await response.json().catch(() => null) as { ok?: unknown; report?: { entries?: unknown } } | null
  const entries = response.ok && payload?.ok === true ? readEntries(payload.report?.entries) : null
  if (!entries) throw new CodevalancheStudioError("conversation_markdown_failed")
  const runs = [...new Set(entries.filter(entry => entry.kind === "agent" && entry.relatedId).map(entry => entry.relatedId as string))]
    .slice(0, CODEVALANCHE_CONVERSATION_MARKDOWN_STEP_RUNS)
  const stepsByRun = new Map<string, CodevalancheAgentRunStepsSnapshot>()
  // A few at a time: a long conversation must not open hundreds of requests at once.
  for (let index = 0; index < runs.length; index += 6) {
    const batch = runs.slice(index, index + 6)
    const answers = await Promise.all(batch.map(runId => fetchCodevalancheAgentRunSteps(runId, input.fetchImpl).catch(() => null)))
    answers.forEach((answer, offset) => { if (answer?.ok) stepsByRun.set(batch[offset], answer.snapshot) })
  }
  return buildCodevalancheConversationMarkdown({ title: input.title, entries, stepsByRun, words: input.words })
}
