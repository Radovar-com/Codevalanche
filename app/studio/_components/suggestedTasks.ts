import type { CodevalancheAgentRunStepsSnapshot } from "@/lib/agent/codevalancheAgentRunSteps"
import { parseCodevalancheJsonText } from "../../../lib/jsonText.ts"

export type SuggestedTask = { id: string; title: string; sentence: string }

const TOOL = "codevalanche_suggest_task"

function plain(value: unknown, limit: number): value is string {
  return typeof value === "string" && value === value.trim() && /^[\p{L}\p{N}]/u.test(value)
    && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value) && !value.includes("://") && Array.from(value).length <= limit
}

/** Consume only this tool's structured result. Never scan prose, input or other tools' output. */
export function readSuggestedTasks(snapshot: CodevalancheAgentRunStepsSnapshot | null, runId: string): SuggestedTask[] {
  if (!snapshot?.settled || snapshot.runId !== runId) return []
  const tasks: SuggestedTask[] = []
  for (const step of snapshot.steps) {
    if (step.kind !== "tool" || step.toolName !== TOOL || step.status !== "done" || step.outputHidden
      || (step.label !== TOOL && step.label !== "codevalanche_permission · " + TOOL)
      || step.output?.lines.length !== 1 || step.output.omittedLineCount !== 0) continue
    const line = step.output.lines[0]
    if (!line || line.length > 300) continue
    let data: unknown
    try { data = parseCodevalancheJsonText(line) } catch { continue }
    if (!data || typeof data !== "object" || Object.keys(data).length !== 3
      || !("ok" in data && data.ok === true && "title" in data && "sentence" in data)) continue
    const {title, sentence} = data
    if (!plain(title, 54) || !plain(sentence, 160) || title === sentence
      || tasks.some(t => t.id === step.id || t.title === title || t.sentence === sentence)) continue
    tasks.push({id: step.id, title, sentence})
    if (tasks.length === 3) break
  }
  return tasks
}
