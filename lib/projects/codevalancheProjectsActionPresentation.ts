import { z } from "zod"

const id = z.string().min(1).max(2048)
/** Selected display data from an actual Projects action. No permissions or authority are carried here. */
export const CodevalancheProjectsActionPresentationSchema = z.object({
  v: z.literal(1), action: z.enum(["start", "delegate", "handoff", "stop", "publish"]),
  coordinatorConversationId: id, threadId: id, conversationId: id, title: z.string().min(1).max(2000),
  operationId: id.optional(), modelLabel: z.string().min(1).max(500).optional(),
  effort: z.discriminatedUnion("selection", [z.object({ selection: z.literal("native_default") }).strict(),
    z.object({ selection: z.literal("explicit"), value: z.string().min(1).max(500) }).strict()]).optional(),
  fastMode: z.boolean().optional(),
}).strict()
export type CodevalancheProjectsActionPresentation = z.infer<typeof CodevalancheProjectsActionPresentationSchema>
export function readCodevalancheProjectsActionActivity(entry: { source: string; actor: string; metadata?: unknown }): CodevalancheProjectsActionPresentation | null {
  if (entry.source !== "agent_coordination" || entry.actor !== "assistant" || !entry.metadata || typeof entry.metadata !== "object"
    || !("projectsAction" in entry.metadata)) return null
  const parsed = CodevalancheProjectsActionPresentationSchema.safeParse(entry.metadata.projectsAction)
  return parsed.success ? parsed.data : null
}
