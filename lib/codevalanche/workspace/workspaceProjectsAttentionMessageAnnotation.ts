import { z } from "zod"

export const PROJECTS_ATTENTION_MESSAGE_PREFIX = "projects-attention:"
export const ProjectsAttentionMessageAnnotationSchema = z.object({
  v: z.literal(1), kind: z.literal("projects_attention"),
  blockRef: z.string().min(1).max(2048), publicationReceiptRef: z.string().min(1).max(2048),
  messageId: z.string().min(1).max(160).startsWith(PROJECTS_ATTENTION_MESSAGE_PREFIX),
}).strict()
export type ProjectsAttentionMessageAnnotation = z.infer<typeof ProjectsAttentionMessageAnnotationSchema>
export const isProjectsAttentionMessageId = (id: string) => id.startsWith(PROJECTS_ATTENTION_MESSAGE_PREFIX)
