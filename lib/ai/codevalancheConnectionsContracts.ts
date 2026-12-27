import type { MetadataState, RuntimeState } from "../generated/contracts/connection-receipt-view.ts"
import { z } from "zod"
import type { CodevalancheProviderInstanceId } from "./codevalancheProviderContracts.ts"
import { CODEVALANCHE_CONNECTION_INSTANCE_ID_PATTERN } from "./codevalancheConnectionIdentity.ts"
import { normalizeCodevalancheCompatibleCloudBaseUrl } from "./codevalancheCompatibleCloudEndpointPolicy.ts"

/** Shared wire names only. Identity, custody and activation belong to native. */
export const CODEVALANCHE_CONNECTION_CREDENTIAL_PROVIDER_IDS = [
  "anthropic", "openai", "gemini", "openrouter", "deepseek", "grok", "zai", "moonshot", "meta", "groq", "openai-compatible-cloud",
] as const
export type CodevalancheConnectionCredentialProviderId = typeof CODEVALANCHE_CONNECTION_CREDENTIAL_PROVIDER_IDS[number]

const CODEVALANCHE_CONNECTION_API_KEY_POLICY_ID = "codevalanche-api-key" as const
const CODEVALANCHE_CONNECTION_API_KEY_POLICY_REVISION = 1 as const

export const CodevalancheCompatibleCloudRunConfigSchema = z.object({
  baseUrl: z.string().transform((value, context) => {
    try { return normalizeCodevalancheCompatibleCloudBaseUrl(value) } catch {
      context.addIssue({ code: z.ZodIssueCode.custom, message: "compatible_cloud_endpoint_invalid" })
      return z.NEVER
    }
  }),
  protocol: z.literal("chat_completions"),
}).strict()
export const CodevalancheConnectionRunConfigSchema = z.union([z.object({}).strict(), CodevalancheCompatibleCloudRunConfigSchema])
export type CodevalancheConnectionRunConfig = z.infer<typeof CodevalancheConnectionRunConfigSchema>

const OpaqueIdSchema = z.string().min(1).max(128).regex(/^[a-zA-Z0-9_-]+$/u)
const RevisionSchema = z.number().int().nonnegative().safe()
export const CodevalancheConnectionInstanceIdSchema = z.string()
  .regex(CODEVALANCHE_CONNECTION_INSTANCE_ID_PATTERN)
  .transform((value) => value as CodevalancheProviderInstanceId)
export const CodevalancheConnectionCredentialRefSchema = z.object({
  credentialId: OpaqueIdSchema,
  version: OpaqueIdSchema,
}).strict()

export const CodevalancheConnectionActivationRecordSchema = z.object({
  activationId: OpaqueIdSchema,
  connectionId: CodevalancheConnectionInstanceIdSchema,
  configRevision: RevisionSchema.refine((value) => value > 0),
  credentialRef: CodevalancheConnectionCredentialRefSchema.nullable(),
  storeEpoch: OpaqueIdSchema,
  policyId: z.literal(CODEVALANCHE_CONNECTION_API_KEY_POLICY_ID),
  policyRevision: z.literal(CODEVALANCHE_CONNECTION_API_KEY_POLICY_REVISION),
  enabledForNewRuns: z.boolean(),
}).strict()
export type CodevalancheConnectionActivationRecord = z.infer<typeof CodevalancheConnectionActivationRecordSchema>

/**
 * What the page may say about a saved key without reading it (owner, 9 Nov 2026): its last four characters,
 * kept once when the key was typed, and when it was saved. A key saved before this was kept has none.
 */
export const CodevalancheConnectionKeyHintSchema = z.object({
  lastFour: z.string().regex(/^[!-~]{4}$/u),
  savedAt: z.string().datetime(),
}).strict()

export const CodevalancheConnectionPublicDtoSchema = z.object({
  connectionId: CodevalancheConnectionInstanceIdSchema,
  providerId: z.enum(CODEVALANCHE_CONNECTION_CREDENTIAL_PROVIDER_IDS),
  label: z.string().max(256),
  configRevision: RevisionSchema,
  credentialRef: CodevalancheConnectionCredentialRefSchema.nullable(),
  activation: CodevalancheConnectionActivationRecordSchema.nullable(),
  mutationState: z.enum(["idle", "prepared", "mutation_pending"]),
  pendingMutationId: OpaqueIdSchema.nullable().optional(),
  configurationState: z.literal("unsupported_version").optional(),
  runConfig: CodevalancheCompatibleCloudRunConfigSchema.optional(),
  keyHint: CodevalancheConnectionKeyHintSchema.optional(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
}).strict().superRefine((row, context) => {
  if ((row.runConfig !== undefined && (row.providerId !== "openai-compatible-cloud" || row.configurationState !== undefined))
    || (row.providerId === "openai-compatible-cloud" && row.activation !== null && row.runConfig === undefined)) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: "connection_run_configuration_invalid" })
  }
  const activation = row.activation
  const coherent = row.configurationState === "unsupported_version"
    ? activation === null && row.credentialRef === null
    : activation
    ? activation.connectionId === row.connectionId
      && activation.configRevision === row.configRevision
      && activation.credentialRef?.credentialId === row.credentialRef?.credentialId
      && activation.credentialRef?.version === row.credentialRef?.version
      && (activation.credentialRef === null) === (row.credentialRef === null)
    : row.configRevision === 0 && row.credentialRef === null
  if (!coherent) context.addIssue({ code: z.ZodIssueCode.custom, message: "connection_activation_mismatch" })
  if (row.keyHint !== undefined && row.credentialRef === null) context.addIssue({ code: z.ZodIssueCode.custom, message: "connection_key_hint_without_key" })
})
export type CodevalancheConnectionPublicDto = z.infer<typeof CodevalancheConnectionPublicDtoSchema>

/** Never prefill a masked key into the write-only input. Native checks too. */
const SecretValueSchema = z.string().min(1).max(8192).refine((value) =>
  value.trim() === value && value.trim().length > 0 && !/^[*•●….]+$/u.test(value))
export const CodevalancheConnectionSecretPatchSchema = z.discriminatedUnion("operation", [
  z.object({ operation: z.literal("preserve") }).strict(),
  z.object({ operation: z.literal("set"), value: SecretValueSchema }).strict(),
  z.object({ operation: z.literal("clear") }).strict(),
])
export type CodevalancheConnectionSecretPatch = z.infer<typeof CodevalancheConnectionSecretPatchSchema>

/** Only implemented fields. Policy and executable configuration are owner set. */
const CodevalancheConnectionConfigPatchSchema = z.object({
  label: z.string().trim().max(256).optional(),
  enabledForNewRuns: z.boolean().optional(),
  runConfig: CodevalancheCompatibleCloudRunConfigSchema.optional(),
}).strict()
export type CodevalancheConnectionConfigPatch = z.infer<typeof CodevalancheConnectionConfigPatchSchema>

export const CodevalancheConnectionCreateRequestSchema = z.object({
  requestId: z.string().uuid(),
  providerId: z.enum(CODEVALANCHE_CONNECTION_CREDENTIAL_PROVIDER_IDS),
  label: z.string().trim().max(256),
}).strict()
export type CodevalancheConnectionCreateRequest = z.infer<typeof CodevalancheConnectionCreateRequestSchema>

const CompareAndSetShape = {
  connectionId: CodevalancheConnectionInstanceIdSchema,
  expectedRevision: RevisionSchema,
  expectedActivationId: OpaqueIdSchema.nullable(),
}
export const CodevalancheConnectionPrepareRequestSchema = z.object({
  ...CompareAndSetShape,
  patch: CodevalancheConnectionConfigPatchSchema,
  secret: CodevalancheConnectionSecretPatchSchema,
}).strict()
export type CodevalancheConnectionPrepareRequest = z.infer<typeof CodevalancheConnectionPrepareRequestSchema>

export const CodevalancheConnectionActivateRequestSchema = z.object({
  ...CompareAndSetShape,
  mutationId: OpaqueIdSchema,
}).strict()
export type CodevalancheConnectionActivateRequest = z.infer<typeof CodevalancheConnectionActivateRequestSchema>

export const CodevalancheConnectionDiscardRequestSchema = z.object({
  connectionId: CodevalancheConnectionInstanceIdSchema,
  mutationId: OpaqueIdSchema,
}).strict()
export type CodevalancheConnectionDiscardRequest = z.infer<typeof CodevalancheConnectionDiscardRequestSchema>
export const CodevalancheConnectionDeleteRequestSchema = z.object({
  ...CompareAndSetShape, requestId: z.string().uuid(),
}).strict()
export type CodevalancheConnectionDeleteRequest = z.infer<typeof CodevalancheConnectionDeleteRequestSchema>
export type CodevalancheConnectionDeleteResult =
  | ({ readonly ok: true; readonly connectionId: CodevalancheProviderInstanceId; readonly runtimeState: RuntimeState } & CodevalancheConnectionMetadataReceipt)
  | CodevalancheConnectionMutationFailure

type CodevalancheConnectionMutationFailure = { readonly ok: false; readonly error: string }
type CodevalancheConnectionMetadataReceipt = { readonly metadataState?: MetadataState }
export type CodevalancheConnectionListResult =
  | ({ readonly ok: true; readonly connections: readonly CodevalancheConnectionPublicDto[] } & CodevalancheConnectionMetadataReceipt)
  | CodevalancheConnectionMutationFailure
export type CodevalancheConnectionWriteResult =
  | ({ readonly ok: true; readonly connection: CodevalancheConnectionPublicDto; readonly runtimeState?: RuntimeState } & CodevalancheConnectionMetadataReceipt)
  | CodevalancheConnectionMutationFailure
export type CodevalancheConnectionPrepareResult =
  | ({ readonly ok: true; readonly mutationId: string; readonly connectionId: CodevalancheProviderInstanceId; readonly baseRevision: number; readonly preparedRevision: number } & CodevalancheConnectionMetadataReceipt)
  | CodevalancheConnectionMutationFailure
