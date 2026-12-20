import { z } from "zod"
import { CodevalancheConnectionsInventorySnapshotSchema } from "../ai/codevalancheConnectionsInventory.ts"
import {
  CODEVALANCHE_CONNECTION_CREDENTIAL_PROVIDER_IDS,
  CodevalancheConnectionActivationRecordSchema,
  CodevalancheConnectionInstanceIdSchema,
  CodevalancheConnectionRunConfigSchema,
} from "../ai/codevalancheConnectionsContracts.ts"

const Opaque = z.string().min(1).max(128).regex(/^[a-zA-Z0-9_-]+$/u)
const Revision = z.number().int().nonnegative().safe()
const Provider = z.enum(CODEVALANCHE_CONNECTION_CREDENTIAL_PROVIDER_IDS)
const CodevalancheConnectionMutationEffectSchema = z.enum(["revoke_active", "preserve_active"])
export type CodevalancheConnectionMutationEffect = z.infer<typeof CodevalancheConnectionMutationEffectSchema>
export const CodevalancheConnectionPrivateBindingSchema = z.object({
  connectionId: CodevalancheConnectionInstanceIdSchema,
  providerId: Provider,
  activation: CodevalancheConnectionActivationRecordSchema,
  credentialValue: z.string().min(1).max(8192).nullable(),
  runConfig: CodevalancheConnectionRunConfigSchema,
}).strict().superRefine((binding, context) => {
  if ((binding.providerId === "openai-compatible-cloud") !== ("baseUrl" in binding.runConfig)) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: "connection_run_configuration_invalid" })
  }
  if (binding.connectionId !== binding.activation.connectionId
    || (binding.credentialValue === null) !== (binding.activation.credentialRef === null)) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: "connection_publication_pair_invalid" })
  }
})
export type CodevalancheConnectionPrivateBinding = z.infer<typeof CodevalancheConnectionPrivateBindingSchema>

const Incarnation = { incarnationId: z.string().uuid() }
const Store = { ...Incarnation, storeEpoch: Opaque }
const InventoryRequestSchema = z.object({
  operation: z.literal("inventory"), ...Incarnation,
  ...CodevalancheConnectionsInventorySnapshotSchema.shape,
}).strict().superRefine((value, context) => {
  const { operation: _operation, incarnationId: _incarnationId, ...snapshot } = value
  const parsed = CodevalancheConnectionsInventorySnapshotSchema.safeParse(snapshot)
  if (!parsed.success) for (const issue of parsed.error.issues) context.addIssue({ ...issue })
})
const FenceShape = {
  ...Store,
  connectionId: CodevalancheConnectionInstanceIdSchema,
  mutationId: Opaque,
  expectedActivationId: Opaque.nullable(),
  mutationEffect: CodevalancheConnectionMutationEffectSchema.optional(),
}
export const CodevalancheConnectionsPrivateRequestSchema = z.union([
  z.object({ operation: z.literal("challenge") }).strict(),
  InventoryRequestSchema,
  z.object({ operation: z.literal("status"), ...Incarnation, connectionId: CodevalancheConnectionInstanceIdSchema }).strict(),
  z.object({ operation: z.literal("fence"), ...FenceShape }).strict(),
  z.object({ operation: z.literal("remove"), ...Store, storeRevision: Revision,
    connectionId: CodevalancheConnectionInstanceIdSchema, providerId: Provider,
    mutationId: Opaque, expectedActivationId: Opaque.nullable(), legacyDefault: z.boolean(),
  }).strict(),
  z.object({
    operation: z.literal("publish"), ...Store, storeRevision: Revision,
    mutationId: Opaque, legacyDefault: z.boolean(),
    mutationEffect: CodevalancheConnectionMutationEffectSchema.optional(),
    connectionId: CodevalancheConnectionInstanceIdSchema, providerId: Provider,
    activation: CodevalancheConnectionActivationRecordSchema,
    credentialValue: z.string().min(1).max(8192).nullable(), runConfig: CodevalancheConnectionRunConfigSchema,
  }).strict(),
  z.object({
    operation: z.literal("snapshot"), ...Store, storeRevision: Revision,
    legacyDefaults: z.record(z.string(), CodevalancheConnectionInstanceIdSchema),
    connections: z.array(CodevalancheConnectionPrivateBindingSchema),
    recovery: z.record(z.string(), z.union([Opaque, z.object({
      mutationId: Opaque, mutationEffect: CodevalancheConnectionMutationEffectSchema,
    }).strict()])).optional(),
  }).strict(),
])
export type CodevalancheConnectionsPrivateRequest = z.infer<typeof CodevalancheConnectionsPrivateRequestSchema>
