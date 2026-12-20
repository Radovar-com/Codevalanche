type CodevalancheActivityInboxStatus = "working" | "needs_attention" | "done" | "error"
export type CodevalancheActivityInboxScope = "other-conversations" | "selected-conversation"

export type CodevalancheActivityInboxItem = {
  id: string
  href: string
  workspaceId: string
  workspaceName: string
  conversationId: string
  conversationTitle: string
  runId: string | null
  driverRunId: string | null
  status: CodevalancheActivityInboxStatus
  title: string
  detail: string
  occurredAt: string
  lastActivityId: string | null
  unread: boolean
  /** Only a canonical unresolved decision may set this, never a generic warning. */
  waitingFor?: "input"
}

export type CodevalancheActivityInboxReport = {
  items: CodevalancheActivityInboxItem[]
  unreadCount: number
  generatedAt: string
  truncated: boolean
}
