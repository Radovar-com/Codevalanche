import { classifyCodevalancheModelSelection } from "../../../../lib/ai/codevalancheProviderContracts.ts"
import type { CodevalancheAgentStudioProjection } from "../../../../lib/agent/codevalancheAgentStudioProjection.ts"

export function isCodevalancheDesktopCodexModelId(modelId: string): boolean {
  const selection = classifyCodevalancheModelSelection(modelId)
  return selection.kind === "qualified" && selection.driverId === "codex"
}

export function extractCodevalancheDesktopCodexAssistantMessage(
  projection: CodevalancheAgentStudioProjection,
): string | null {
  if (projection.assistantMessage?.trim()) return projection.assistantMessage.trim()
  const message = [...projection.timeline]
    .reverse()
    .find((item) => item.label === "Codex message" && item.detail?.trim())
    ?.detail
    ?.replace(/^Codex message:\s*/i, "")
    .trim()
  return message || null
}
// 9 Oct 2026: the canonical "Codevalanche prepared the changes … apply them from
// the run controls" body is retired (lot fidelity F-C, B2). Rows saved with it
// still render, localized, through `localizeCodevalancheRunStatusBody`.
