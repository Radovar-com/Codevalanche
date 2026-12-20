export interface CodevalancheShellNotification {
  id: string
  title: string
  message: string
  type: "mention" | "assignment" | "update" | "reminder"
  isRead: boolean
  timestamp: string
  linkUrl?: string
}

/**
 * What the generic Studio header's bell lists. Empty: nothing in the app
 * produces notifications for it yet.
 *
 * It used to hold five demo records from the product this shell was forked
 * from (an @-mention of the owner, "R10 Codevalanche Sample RO has been published",
 * "US-101 acceptance criteria…", dated January 2025), which every Studio route
 * other than `/studio` itself — the Computer Use picture-in-picture window
 * among them — showed to every install as three unread messages. The bell's
 * own empty state says there is nothing, which is the truth.
 */
export const codevalancheShellNotifications: CodevalancheShellNotification[] = []
