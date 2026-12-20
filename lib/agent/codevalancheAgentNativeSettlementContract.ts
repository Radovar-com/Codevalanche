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

declare const proofBrand: unique symbol
export type CodevalancheAgentNativeTerminalEvidence = Readonly<{
  binding: CodevalancheAgentNativeRunBinding
  terminalSequence: number
  terminalKind: "run.finished" | "run.failed" | "run.cancelled"
  terminalEventSha256: string
  committedHeadMac: string
  committedEventCount: number
  readonly [proofBrand]: true
}>

// The journal reader records issued proofs under this process-wide key.
const ISSUED = Symbol.for("codevalanche.agent.nativeTerminalEvidence.v1")
const cells = globalThis as typeof globalThis & { [ISSUED]?: WeakSet<object> }

export function isCodevalancheAgentNativeTerminalEvidence(value: unknown): value is CodevalancheAgentNativeTerminalEvidence {
  return typeof value === "object" && value !== null && cells[ISSUED]?.has(value) === true
}
