import { z } from "zod"
import { runningReviewReply } from "../../generated/contracts/workspace-routes/review-panel-replies.ts"
import type { CodevalancheWorkspaceRunningReview } from "./schemas/history.ts"

/** The changes of the run under way, or null for an answer that does not state them. */
export async function readRunningReview(value: unknown): Promise<CodevalancheWorkspaceRunningReview | null> {
  const { data: reply } = runningReviewReply.safeParse(value)
  if (reply) return reply.runningReview
  // Engines that predate the view still return a full comparison.
  const { CodevalancheWorkspaceCompareResultSchema: compare } = await import("./schemas/history.ts")
  return z.object({ ok: z.literal(true), compare }).safeParse(value).data?.compare ?? null
}
