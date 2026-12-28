/** Optional on a workspace manifest: absence means unobserved, never an empty project. */
export type ProjectsCoordinatorSummary = {
  sourceRevision: number
  coordinatorConversationId: string | null
  lifecycle: "active" | "stopped" | "archived" | "deleted" | "idle"
  goal: string | null
  modelId: string | null
  modelLabel: string | null
  providerId: string | null
  working: boolean
  lastActivityAt: string | null
  counts: {
    total: number
    verified: number | null
    working: number
    queued: number | null
    waiting: number
    accepted: number | null
    notVerified: number | null
    stopped: number
  }
  oldestAttention: {
    itemId: string
    conversationId: string
    runId: string | null
    label: string
    requestEventRef?: string
    kind: "permission" | "missing_information" | "decision" | "task_decision"
  } | null
  waitingCount: number
  /** Missions: when the mission ended by itself because nothing was left (owner, 8 Nov 2026); absent or null while open. */
  finishedAt?: string | null
  /** Coordinator projects: present (true) only while it watches just the conversations it started (owner, 9 Nov 2026). */
  watchOnlyOwn?: true
  /** Nothing runs; the work waits only for a provider's usage limit to reset. */
  waitingForLimit?: true
}
