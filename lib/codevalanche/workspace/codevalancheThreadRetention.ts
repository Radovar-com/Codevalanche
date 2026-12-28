/** The thread fields the archive view reads. */
export interface CodevalancheRetentionThread {
  readonly id: string
  readonly title?: string | null | undefined
  readonly createdAt?: string | null | undefined
  readonly updatedAt?: string | null | undefined
  readonly latestUserMessageAt?: string | null | undefined
  /**
   * When the thread was last marked read. A read receipt no longer moves
   * `updatedAt` (2026-10-07), and it always counted toward this clock through
   * it, so it is read here directly.
   */
  readonly readAt?: string | null | undefined
  readonly archivedAt?: string | null | undefined
  readonly deletedAt?: string | null | undefined
  readonly pinned?: boolean | null | undefined
  readonly runState?: string | null | undefined
  readonly hasPendingApprovals?: boolean | null | undefined
  readonly hasPendingUserInput?: boolean | null | undefined
  readonly protectedByAutomationId?: string | null | undefined
  readonly worktreePath?: string | null | undefined
}
