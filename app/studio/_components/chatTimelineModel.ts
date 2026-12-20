import { translateCodevalancheStudio as studioT } from "../../../lib/localization/codevalancheStudioLocalization.ts"
import type { CodevalancheWorkspaceConversationReport } from "../../../lib/codevalanche/workspace/workspaceSchemas.ts"
import {
  formatCodevalancheStudioAgentLiveStatus,
  type CodevalancheStudioAgentLiveStatus,
} from "./runningAgentProgressModel.ts"
import { localizeCodevalancheLiveStatusLabel } from "./codevalancheLiveStatusLabels.ts"
import type {
  CodevalancheStudioConversationTerminalVerdict,
} from "./containers/codevalancheStudioConversationProjection.ts"

type ConversationEntry = CodevalancheWorkspaceConversationReport["entries"][number]

export function isAgentRunRepresentedInConversation(
  entries: ConversationEntry[],
  runId: string | null | undefined,
) {
  if (!runId) {
    return false
  }
  return entries.some((entry) =>
    entry.id === `agent-loop:${runId}` ||
    entry.relatedId === runId ||
    entry.relatedId === `agent-loop:${runId}`,
  )
}

export type CodevalancheStudioChatMessageStatusPresentation = {
  status: CodevalancheStudioAgentLiveStatus | null
  label: string
  description: string
}

export function deriveChatMessageStatusPresentation(input: {
  role: "user" | "assistant"
  body: string
  isStreaming?: boolean
  explicitStatus?: CodevalancheStudioAgentLiveStatus | null
  explicitLabel?: string | null
  terminalVerdict?: CodevalancheStudioConversationTerminalVerdict
  errorMessage?: string | null
}): CodevalancheStudioChatMessageStatusPresentation {
  if (input.role !== "assistant") {
    return { status: null, label: "", description: "" }
  }

  const status = input.explicitStatus || deriveStatusFromAssistantMessage({
    body: input.body,
    isStreaming: input.isStreaming,
    terminalVerdict: input.terminalVerdict,
  })
  return {
    status,
    // A stored label stays as written; only Codevalanche's own listed tokens are painted in the reader's language.
    label: (input.explicitLabel?.trim() ? localizeCodevalancheLiveStatusLabel(input.explicitLabel.trim()) : "") || formatChatMessageStatusLabel(
      status,
      input.terminalVerdict,
    ),
    description: formatChatMessageStatusDescription(
      status,
      input.terminalVerdict,
      input.errorMessage,
    ),
  }
}

function deriveStatusFromAssistantMessage(input: {
  body: string
  isStreaming?: boolean
  terminalVerdict?: CodevalancheStudioConversationTerminalVerdict
}): CodevalancheStudioAgentLiveStatus | null {
  if (input.terminalVerdict === "blocked" || input.terminalVerdict === "error") return "error"
  if (input.terminalVerdict === "success" || input.terminalVerdict === "warning") return "done"
  if (input.isStreaming) return input.body.trim() ? "responding" : "thinking"
  return null
}

function formatChatMessageStatusLabel(
  status: CodevalancheStudioAgentLiveStatus | null,
  terminalVerdict?: CodevalancheStudioConversationTerminalVerdict,
) {
  if (!status) return ""
  if (terminalVerdict === "warning") return studioT("studio.messageStatus.completedWithWarnings")
  if (terminalVerdict === "blocked") return studioT("studio.core.goalStatusBlocked")
  return formatCodevalancheStudioAgentLiveStatus(status)
}

function formatChatMessageStatusDescription(
  status: CodevalancheStudioAgentLiveStatus | null,
  terminalVerdict?: CodevalancheStudioConversationTerminalVerdict,
  errorMessage?: string | null,
) {
  if (!status) return ""
  switch (status) {
    case "thinking":
      return studioT("studio.messageStatus.thinking")
    case "responding":
      return studioT("studio.messageStatus.responding")
    case "running_tool":
      return studioT("studio.messageStatus.runningTool")
    case "awaiting_approval":
      return studioT("studio.messageStatus.awaitingApproval")
    case "done":
      return terminalVerdict === "warning"
        ? studioT("studio.messageStatus.doneWithWarnings")
        : studioT("studio.messageStatus.done")
    case "error":
      return errorMessage?.trim() || (terminalVerdict === "blocked"
        ? studioT("studio.messageStatus.blockedVerdict")
        : studioT("studio.messageStatus.error"))
  }
}
