import { z } from "zod"

import { nativeRunOrigins, type NativeRunBinding } from "../generated/contracts/agent-message/run-notices.ts"

const id = z.string().min(1).max(256).refine(value => value.trim() === value
  && [...value].every(character => character.charCodeAt(0) >= 32 && character.charCodeAt(0) !== 127))
export const NativeAdmissionSchema = z.object({
  generation: z.string().uuid(), operationId: id, journalLogId: id, runId: id,
  tenantId: id, userId: id, workspaceId: id, conversationId: id,
  origin: z.enum(nativeRunOrigins),
  admissionRequestId: id, requestSha256: z.string().regex(/^[a-f0-9]{64}$/u),
} satisfies { [K in keyof NativeRunBinding]: z.ZodType<NativeRunBinding[K]> }).strict()

