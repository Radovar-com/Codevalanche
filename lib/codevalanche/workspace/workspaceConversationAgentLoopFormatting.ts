import { formatPreviewAnnotationPromptForTimeline } from "./workspaceConversationPreviewAnnotation.ts"
import { formatCodevalancheAgentRunResponseBody } from "./workspaceAgentResponsePresentation.ts"

export function formatAgentLoopPromptBody(input: {
  prompt: string
  displayPrompt?: string | null
}) {
  const prompt = input.displayPrompt?.trim() || input.prompt
  return formatPreviewAnnotationPromptForTimeline(prompt) || prompt
}

export function formatAgentLoopConversationBody(run: {
  summary: string
  status: "completed" | "completed_with_warnings" | "failed"
  mode: string
  changedPaths: string[]
  steps: Array<{ summary: string; changedPaths: string[] }>
  verification: {
    checkStatus: "pass" | "fail" | "skipped" | "not_run"
    gateStatus: "pass" | "warn" | "blocked"
    reasons: string[]
    preview: { requested: boolean; status: string; summary: string }
  }
  finalization?: {
    nextActions: string[]
    blockers: string[]
    warnings: string[]
  }
  durationMs: number
}) {
  return formatCodevalancheAgentRunResponseBody(run)
}
