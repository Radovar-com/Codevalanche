import type { CodevalancheAgentRunStepsSnapshot } from "@/lib/agent/codevalancheAgentRunStepModel"
import type { CodevalancheAgentSubagentSource, CodevalancheAgentSubagentSummary } from "@/lib/agent/codevalancheAgentSubagentTranscripts"
import type { CodevalancheProviderDriverId } from "@/lib/ai/providerIdentity"

/**
 * 22 Oct 2026 (owner, "like Codex"): what the Activity overlay shows about the
 * CURRENT conversation -- the pull requests it opened or named, the files and
 * pages it used, and its subagents. Everything here is read from the
 * conversation's own record (answer entries and run steps); nothing is guessed.
 */

export type CodevalancheActivityPullRequestRef = {
  key: string
  url: string
  owner: string
  repository: string
  number: number
}

export type CodevalancheActivitySource =
  | { kind: "file"; key: string; path: string }
  | { kind: "link"; key: string; url: string; label: string }

export type CodevalancheActivityConversationRun = { runId: string; messageId: string }

const PULL_REQUEST_URL = /https:\/\/github\.com\/([A-Za-z0-9][A-Za-z0-9._-]{0,99})\/([A-Za-z0-9][A-Za-z0-9._-]{0,99})\/pull\/([1-9][0-9]{0,8})(?![0-9])/gu
const SLUG = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/u

/** Pull request links in the order they were written; the newest comes first, each once. */
export function extractCodevalancheActivityPullRequestRefs(texts: readonly string[]): CodevalancheActivityPullRequestRef[] {
  const seen = new Map<string, CodevalancheActivityPullRequestRef>()
  for (const text of texts) {
    for (const match of text.matchAll(PULL_REQUEST_URL)) {
      const [, owner, rawRepository, digits] = match
      const repository = rawRepository!.replace(/\.git$/u, "")
      if (!SLUG.test(owner!) || !SLUG.test(repository) || repository === "." || repository === "..") continue
      const number = Number(digits)
      const key = `${owner!.toLowerCase()}/${repository.toLowerCase()}#${number}`
      seen.delete(key)
      seen.set(key, { key, url: `https://github.com/${owner}/${repository}/pull/${number}`, owner: owner!, repository, number })
    }
  }
  return [...seen.values()].reverse()
}

/** The words a run left that may name a pull request: visible command output and its narration. */
export function collectCodevalancheActivityRunTexts(snapshot: CodevalancheAgentRunStepsSnapshot | null): string[] {
  if (!snapshot) return []
  const texts: string[] = []
  for (const step of snapshot.steps) {
    if (step.outputHidden || !step.output) continue
    texts.push(step.output.lines.join("\n"))
  }
  for (const item of snapshot.narration) {
    if (item.kind === "message" && item.text) texts.push(item.text)
  }
  return texts
}

/** Files the agent read or edited and pages it fetched; the most recent first, each once. */
export function collectCodevalancheActivitySources(snapshots: readonly (CodevalancheAgentRunStepsSnapshot | null)[]): CodevalancheActivitySource[] {
  const seen = new Map<string, CodevalancheActivitySource>()
  for (const snapshot of snapshots) {
    for (const step of snapshot?.steps ?? []) {
      if (step.kind === "file_read" || step.kind === "file_edit") {
        for (const raw of step.label.split(", ")) {
          const path = raw.trim()
          if (!path || /^[a-z]+:\/\//iu.test(path)) continue
          const key = `file:${path}`
          seen.delete(key)
          seen.set(key, { kind: "file", key, path })
        }
      } else if (step.kind === "web") {
        const url = readHttpUrl(step.label.trim())
        if (!url) continue
        const key = `link:${url.href}`
        seen.delete(key)
        seen.set(key, { kind: "link", key, url: url.href, label: `${url.host}${url.pathname === "/" ? "" : url.pathname}` })
      }
    }
  }
  return [...seen.values()].reverse()
}

/** The last segment of a project-relative path, for a one-line row. */
export function codevalancheActivityFileName(path: string): string {
  const parts = path.split(/[\\/]/u).filter(Boolean)
  return parts[parts.length - 1] ?? path
}

/** Answer entries name their run; each run is listed once, in conversation order. */
export function resolveCodevalancheActivityConversationRuns(
  entries: readonly { id: string; kind: string; relatedId: string | null }[],
): CodevalancheActivityConversationRun[] {
  const runs = new Map<string, CodevalancheActivityConversationRun>()
  for (const entry of entries) {
    if (entry.kind !== "agent") continue
    const related = entry.relatedId?.trim() || ""
    const runId = related.startsWith("agent-loop:") ? related.slice("agent-loop:".length)
      : related || (entry.id.startsWith("agent-loop:") ? entry.id.slice("agent-loop:".length) : "")
    if (runId && !runs.has(runId)) runs.set(runId, { runId, messageId: entry.id })
  }
  return [...runs.values()]
}

const SUBAGENT_SOURCE_DRIVERS: Record<CodevalancheAgentSubagentSource, CodevalancheProviderDriverId> = {
  claude_cli: "anthropic-cli",
  codex: "codex",
  gemini_cli: "gemini",
  zcode: "zai",
}

export type CodevalancheActivitySubagentSummary = {
  done: number
  running: number
  failed: number
  stopped: number
  drivers: CodevalancheProviderDriverId[]
  /** The run whose turn holds the most recent subagents, to jump to. */
  latestRunId: string | null
}

export function summarizeCodevalancheActivitySubagents(
  runs: readonly { runId: string; subagents: readonly CodevalancheAgentSubagentSummary[] }[],
): CodevalancheActivitySubagentSummary {
  let done = 0, running = 0, failed = 0, stopped = 0
  let latestRunId: string | null = null
  const drivers: CodevalancheProviderDriverId[] = []
  for (const run of runs) {
    if (run.subagents.length > 0) latestRunId = run.runId
    for (const agent of run.subagents) {
      if (agent.status === "working") running++
      else if (agent.status === "finished") done++
      else if (agent.status === "stopped") stopped++
      else if (agent.status === "failed") failed++
      const driver = SUBAGENT_SOURCE_DRIVERS[agent.source]
      if (driver && !drivers.includes(driver)) drivers.push(driver)
    }
  }
  return { done, running, failed, stopped, drivers: drivers.slice(0, 3), latestRunId }
}

function readHttpUrl(value: string): URL | null {
  if (!/^https?:\/\//iu.test(value)) return null
  try {
    const url = new URL(value)
    return url.protocol === "https:" || url.protocol === "http:" ? url : null
  } catch {
    return null
  }
}
