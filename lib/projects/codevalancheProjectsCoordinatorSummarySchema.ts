import { z } from "zod"

const count = z.number().int().nonnegative(), id = z.string().min(1).max(2048)
/** Optional on a workspace manifest: absence means unobserved, never an empty project. */
export const ProjectsCoordinatorSummarySchema = z.object({
  sourceRevision: count, coordinatorConversationId: id.nullable(),
  lifecycle: z.enum(["active", "stopped", "archived", "deleted", "idle"]), goal: z.string().max(8000).nullable(),
  modelId: z.string().max(512).nullable(), modelLabel: z.string().max(512).nullable(), providerId: z.string().max(128).nullable(),
  working: z.boolean(), lastActivityAt: z.string().datetime({ offset: true }).nullable(),
  counts: z.object({ total: count, verified: count.nullable(), working: count, queued: count.nullable(), waiting: count,
    accepted: count.nullable(), notVerified: count.nullable(), stopped: count }).strict(),
  oldestAttention: z.object({ itemId: id, conversationId: id, runId: id.nullable(), label: z.string().max(2000),
    requestEventRef: id.optional(),
    kind: z.enum(["permission", "missing_information", "decision", "task_decision"]) }).strict().nullable(), waitingCount: count,
  /** Missions: when the mission ended by itself because nothing was left (owner, 8 Nov 2026); absent or null while open. */
  finishedAt: z.string().datetime({ offset: true }).nullable().optional(),
  /** Coordinator projects: present (true) only while it watches just the conversations it started (owner, 9 Nov 2026). */
  watchOnlyOwn: z.literal(true).optional(),
  /** Nothing runs; the work waits only for a provider's usage limit to reset. */
  waitingForLimit: z.literal(true).optional(),
}).strict()
export type ProjectsCoordinatorSummary = z.infer<typeof ProjectsCoordinatorSummarySchema>
