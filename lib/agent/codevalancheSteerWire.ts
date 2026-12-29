import { z } from 'zod'
import type { SteerReceiptScope } from '../generated/contracts/agent-message/run-notices.ts'
import { canonicalizeCodevalancheAgentPersistedJson as canonical } from './codevalancheAgentPersistedJson.ts'

// Browser-safe source of truth. Node hashing belongs to the server contracts
// leaf; client persistence/replay belongs to L4, not this transport adapter.
const identity = z.string().min(1).max(256).refine(v => [...v].every(c => c.charCodeAt(0) >= 32 && c.charCodeAt(0) !== 127))
const SteerScopeSchema = z.object({ tenantId: identity, userId: identity, workspaceId: identity,
  conversationId: identity, runId: identity, intentId: z.string().regex(/^[A-Za-z0-9_.-]{1,200}$/u),
} satisfies { [K in keyof SteerReceiptScope]: z.ZodType<SteerReceiptScope[K]> }).strict()
export type SteerScope = SteerReceiptScope
const SteerBodyIdentitySchema = z.string().regex(/^[a-f0-9]{64}$/u)
/**
 * A file the person attached to a steered message: the same attachment-store
 * reference a normal turn carries (`attachmentBatchId` + one of
 * `attachmentIds`), never bytes, paths or a client-made description. Part of
 * the body identity: a resend with other files is a conflict, the same files
 * are idempotent. The server resolves and verifies each one before delivery.
 */
const steerAttachmentId = /^[A-Za-z0-9_-]{1,96}$/u
const SteerAttachmentMaterialSchema = z.object({ type: z.literal('attachment'),
  batchId: z.string().regex(/^(?:[A-Za-z0-9_-]{1,96})?$/u), id: z.string().regex(steerAttachmentId) }).strict()
/** At most one batch, no duplicate file, at most the store's 12 files per prompt. */
export const SteerMaterialsSchema = z.array(SteerAttachmentMaterialSchema).max(12).superRefine((materials, ctx) => {
  if (new Set(materials.map(material => material.batchId)).size > 1 || new Set(materials.map(material => material.id)).size !== materials.length) {
    ctx.addIssue({ code: 'custom', message: 'steer_materials_invalid' })
  }
})
type SteerMaterials = z.infer<typeof SteerMaterialsSchema>
/** The materials as the body identity reads them; anything else is refused, never dropped. */
function readSteerMaterials(materials: readonly unknown[] = []): SteerMaterials {
  const parsed = SteerMaterialsSchema.safeParse(materials)
  if (!parsed.success) throw Error('steer_materials_invalid')
  return parsed.data
}
export const SteerReceiptSchema = z.object({
  format: z.literal('codevalanche.steer_receipt.v1'), scope: SteerScopeSchema,
  key: SteerBodyIdentitySchema, bodySha256: SteerBodyIdentitySchema,
  message: z.string(), materials: SteerMaterialsSchema, attemptId: z.string().uuid(),
  phase: z.enum(['dispatching', 'accepted', 'refused']), createdAt: z.string().datetime(),
  native: z.object({ harnessId: identity, acceptedAt: z.string().datetime() }).strict().nullable(),
  refusal: identity.nullable(), projection: z.enum(['pending', 'complete']),
}).strict().superRefine((r, ctx) => {
  if ((r.phase === 'accepted') !== (r.native !== null) || (r.phase === 'refused') !== (r.refusal !== null)
    || (r.projection === 'complete' && r.phase !== 'accepted')) ctx.addIssue({ code: 'custom', message: 'phase mismatch' })
})
export type SteerReceipt = z.infer<typeof SteerReceiptSchema>
async function digest(encoded: string): Promise<string> {
  const bytes = new TextEncoder().encode(encoded)
  const result = await globalThis.crypto.subtle.digest('SHA-256', bytes)
  return Array.from(new Uint8Array(result), v => v.toString(16).padStart(2, '0')).join('')
}
export async function encodeSteerBodyIdentity(message: string, materials: readonly unknown[] = []): Promise<string> {
  if (typeof message !== 'string') throw Error('steer_body_invalid')
  return digest(encodeSteerBody(message, materials))
}

/** Canonical body bytes shared by Node SHA256 and browser WebCrypto. Text
 * alone encodes exactly as before files could ride a steer. */
export function encodeSteerBody(message: string, materials: readonly unknown[] = []): string {
  if (typeof message !== "string") throw Error("steer_body_invalid")
  return canonical({message,materials:readSteerMaterials(materials)})
}
