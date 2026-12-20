export type CodevalancheUnreadNotification = {
  workspaceId: string
  conversationId: string
  workspaceName: string
  title: string
  updatedAt: string
  lastActivityId: string | null
  lastActivityOrder: string | null
  href: string
}
export type CodevalancheUnreadConversationTarget = Pick<CodevalancheUnreadNotification, "workspaceId" | "conversationId">
export type CodevalancheUnreadNotificationsReport = { items: CodevalancheUnreadNotification[]; unreadCount: number }
