import { z } from "zod"

const id = z.string().min(1).max(256).refine(value => value.trim() === value
  && [...value].every(character => character.charCodeAt(0) >= 32 && character.charCodeAt(0) !== 127))
export const NativeRunBindingSchema = z.object({
  generation: z.string().uuid(), operationId: id, journalLogId: id, runId: id,
  tenantId: id, userId: id, workspaceId: id, conversationId: id,
  origin: z.enum(["studio", "mobile", "automation", "queue", "quota_resume", "approval", "question", "peer", "terminal", "projection_repair"]),
  admissionRequestId: id, requestSha256: z.string().regex(/^[a-f0-9]{64}$/u),
}).strict()
export type CodevalancheAgentNativeRunBinding = Readonly<z.infer<typeof NativeRunBindingSchema>>

