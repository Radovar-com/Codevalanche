import { z } from "zod"
import { ConnectionVerification } from "../generated/contracts/connection-verification-receipt.ts"
import { CodevalancheConnectionInstanceIdSchema, CodevalancheConnectionCredentialRefSchema, CODEVALANCHE_CONNECTION_CREDENTIAL_PROVIDER_IDS, CodevalancheCompatibleCloudRunConfigSchema, CodevalancheConnectionKeyHintSchema } from "./codevalancheConnectionsContracts.ts"
import { CodevalancheConnectionStateVectorSchema } from "./codevalancheConnectionStateVector.ts"
import { CODEVALANCHE_HARNESS_IDS } from "./codevalancheHarnessIds.ts"
import { CODEVALANCHE_PROVIDER_DRIVER_IDS } from "./providerIdentity.ts"
import { CODEVALANCHE_PROVIDER_MODEL_DESCRIPTOR_SOURCES } from "./codevalancheProviderModelDescriptorSource.ts"
import { CodevalancheAgentDefaultChoiceSchema, CodevalancheModelChoiceSchema } from "../codevalanche/workspace/codevalancheModelChoiceSchema.ts"
import { classifyCodevalancheModelSelection } from "./codevalancheProviderContracts.ts"
import { CodevalancheModelPreferenceSchema } from "./codevalancheModelPreference.ts"

const Revision = z.number().int().nonnegative().safe()
const Driver = z.enum(CODEVALANCHE_PROVIDER_DRIVER_IDS).or(z.enum(CODEVALANCHE_CONNECTION_CREDENTIAL_PROVIDER_IDS)).or(z.literal("kimi"))
const SourceState = z.enum(["current", "stale", "cold", "unavailable"])
const Harness = z.enum(CODEVALANCHE_HARNESS_IDS)
const Identity = z.string().min(1).max(128)
const modeText = (value: string) => value === value.trim() && Array.from(value).every(character => {
  const code = character.charCodeAt(0)
  return code >= 32 && (code < 127 || code > 159)
})
const verifiedContext = ConnectionVerification.shape.descriptiveVerificationContext
export const CodevalancheConfiguredConnectionVerificationSchema = ConnectionVerification.extend({
  descriptiveVerificationContext: verifiedContext.extend({
    providerId: Driver, connectionId: CodevalancheConnectionInstanceIdSchema, configRevision: Revision.nullable(),
    credentialRef: CodevalancheConnectionCredentialRefSchema.nullable(), activationId: Identity.nullable(), storeEpoch: Identity,
    runtimeRevision: Identity, policyId: Identity, policyRevision: Revision,
    context: verifiedContext.shape.context.extend({ routeId: Identity, methodId: Identity, environmentId: Identity, accountId: Identity.nullable(),
      selectionId: z.string().min(1).max(512).nullable(), scopeId: Identity }),
    authorityGeneration: Identity, observationGeneration: Revision,
  }),
  receipt: ConnectionVerification.shape.receipt.extend({ state: z.enum(["untested", "checking", "verified", "failed", "inconclusive"]),
    facet: z.enum(["catalog", "authentication", "execution"]).nullable(), effects: z.array(z.enum(["network", "inference"])),
    observedAtMs: z.number().int().nonnegative().safe().nullable() }),
}).refine(value => value.descriptiveVerificationContext.configRevision !== null
  || (value.descriptiveVerificationContext.context.methodId === "official_login"
    && (value.descriptiveVerificationContext.providerId === "codex" || value.descriptiveVerificationContext.providerId === "anthropic-cli")
    && value.descriptiveVerificationContext.credentialRef === null && value.descriptiveVerificationContext.activationId === null
    && value.receipt.facet === "authentication"),
{ message: "native_authentication_context_required" })

/** The same descriptive axes, extended to account/local owners without inventing key references. */
export const CodevalancheConfiguredConnectionStateSchema = CodevalancheConnectionStateVectorSchema.extend({
  providerId: Driver,
  configRevision: Revision.nullable(),
}).strict()

const EffortId = z.string().min(1).max(64).refine(value => value === value.trim())

/** References into the existing model resource; this is not another model catalog. */
const ModelReference = z.object({
  modelId: z.string().min(1).max(512),
  label: z.string().min(1).max(256).optional(),
  source: z.enum(CODEVALANCHE_PROVIDER_MODEL_DESCRIPTOR_SOURCES),
  scope: z.enum(["provider_catalog", "connection"]),
  /** Exact server-bound intent for this UUID; descriptive until the native owner ratifies it. */
  choice: CodevalancheModelChoiceSchema.optional(),
  /** What a connected agent announced for this model, under its own names, shortest thinking first. */
  reasoningEfforts: z.array(z.object({ id: EffortId, label: z.string().min(1).max(256) }).strict()).min(1).max(16).optional(),
  defaultReasoningEffort: EffortId.optional(),
}).strict()

const ModelSelection = z.union([
  z.object({ kind: z.literal("agent_default"), availability: z.literal("unqualified"), effectiveModelId: z.null(),
    reason: z.literal("native_default_transport_unqualified") }).strict(),
  z.object({ kind: z.literal("agent_default"), availability: z.literal("available"), choice: CodevalancheAgentDefaultChoiceSchema,
    effectiveModelId: z.string().min(1).max(512).nullable() }).strict(),
  z.object({ kind: z.literal("native_alias"), availability: z.literal("available"), choice: CodevalancheModelChoiceSchema,
    effectiveModelId: z.string().min(1).max(512).nullable() }).strict(),
])

export const CodevalancheConfiguredConnectionSchema = z.object({
  kind: z.enum(["api_key", "managed_account", "native_account", "local", "external_agent"]),
  connectionId: CodevalancheConnectionInstanceIdSchema,
  driverId: Driver,
  label: z.string().max(256),
  method: z.enum(["api_key", "official_login", "local", "unknown"]),
  harnessId: Harness.nullable(),
  profileId: z.string().regex(/^acct_[a-f0-9]{8}$/u).nullable(),
  legacyConnectionId: z.string().regex(/^[a-f0-9]{32}$/u).nullable(),
  configurationRevision: Revision.nullable(),
  runConfig: CodevalancheCompatibleCloudRunConfigSchema.optional(),
  /** A saved key's last four characters and when it was saved; only API keys, only keys saved since 9 Nov 2026. */
  keyHint: CodevalancheConnectionKeyHintSchema.optional(),
  managedConfiguration: z.object({ revision: Revision, enabledForNewRuns: z.boolean() }).strict().optional(),
  externalAgent: z.object({ agentId: z.string().regex(/^(?:registry|manual|dedicated):[A-Za-z0-9._-]{1,128}$/u),
    protocolVersion: z.literal(1).nullable(), version: z.string().max(128).nullable(), canInitialize: z.boolean().optional(),
    protocol: z.enum(["acp", "opencode_http", "pi_rpc", "muse_msp"]).optional(),
    authenticationMethods: z.array(z.string().min(1).max(128)).max(8).optional(),
    unavailableReason: z.literal("sandbox_unavailable").optional(),
    modeOptions: z.array(z.object({
      id: z.string().min(1).max(128).refine(modeText),
      label: z.string().min(1).max(256).refine(modeText),
    }).strict()).max(128).refine(options => new Set(options.map(option => option.id)).size === options.length).optional(),
  }).strict().optional(),
  stateVector: CodevalancheConfiguredConnectionStateSchema,
  modelReferences: z.array(ModelReference),
  /** Presentation and next-run intent from the same Settings owner; never an active-run change. */
  modelPresentation: z.object({
    modelOrder: z.array(z.string().min(1).max(1024)), hiddenModelIds: z.array(z.string().min(1).max(1024)),
    selection: CodevalancheModelPreferenceSchema.nullable().optional(),
  }).strict().optional(),
  /** References into the shipped registry; descriptors never qualify execution. */
  routeReferences: z.array(z.object({ surface: z.enum(["text_chat", "external_agent"]), harnessId: Harness.nullable(),
    evidence: z.literal("descriptor"), qualification: z.literal("unverified") }).strict()).optional(),
  verification: CodevalancheConfiguredConnectionVerificationSchema.optional(),
  /** Native configuration observation remains separate from auth, execution and observed model. */
  modelSelection: ModelSelection,
}).strict().superRefine((entry, context) => {
  if (entry.connectionId !== entry.stateVector.connectionId || entry.driverId !== entry.stateVector.providerId
    || entry.runConfig !== undefined && (entry.kind !== "api_key" || entry.driverId !== "openai-compatible-cloud")
    || entry.configurationRevision !== entry.stateVector.configRevision
    || (entry.kind === "managed_account") !== (entry.profileId !== null)
    || (entry.kind === "api_key" && entry.method !== "api_key")
    || (entry.kind === "api_key" && entry.managedConfiguration !== undefined)
    || (entry.keyHint !== undefined && (entry.kind !== "api_key" || entry.stateVector.credentialRef === null))
    || (entry.kind === "local" && entry.method !== "local")
    || (entry.kind === "external_agent") !== (entry.externalAgent !== undefined)
    || (entry.kind === "external_agent" && !(entry.driverId === "acp" && entry.harnessId === "acp"
      && (entry.method === "api_key" || entry.method === (entry.externalAgent?.agentId === "dedicated:grok-build"
        || entry.externalAgent?.agentId === "dedicated:kimi-code" || entry.externalAgent?.agentId === "dedicated:antigravity" ? "official_login" : "unknown"))
      || entry.driverId === "pi" && entry.harnessId === "pi" && entry.externalAgent?.agentId === "dedicated:pi"
        && entry.externalAgent.protocol === "pi_rpc" && entry.externalAgent.protocolVersion === null && entry.method === "api_key"
      || entry.driverId === "muse" && entry.harnessId === "muse" && entry.externalAgent?.agentId === "dedicated:muse"
        && entry.externalAgent.protocol === "muse_msp" && entry.externalAgent.protocolVersion === null && entry.method === "api_key"
      || entry.driverId === "opencode" && entry.harnessId === "opencode" && entry.externalAgent?.agentId === "dedicated:opencode"
        && entry.externalAgent.protocol === "opencode_http" && entry.externalAgent.protocolVersion === null && ["official_login", "api_key"].includes(entry.method)))
    || (entry.driverId === "kimi" && (entry.kind !== "native_account" || entry.method !== "official_login"
      || entry.harnessId !== null || entry.profileId !== null || entry.modelReferences.length !== 0 || (entry.routeReferences?.length ?? 0) !== 0))
    || entry.routeReferences?.some(route => (route.surface === "text_chat") !== (route.harnessId === null))
    || new Set(entry.modelReferences.map(model => model.modelId)).size !== entry.modelReferences.length
    || (entry.modelPresentation?.selection && (entry.modelPresentation.selection.modelChoice.connectionId !== entry.connectionId
      || entry.modelPresentation.selection.modelChoice.driverId !== entry.driverId))
    || entry.modelReferences.some(model => {
      if (!model.choice) return false
      if (entry.kind === "native_account" && (entry.driverId === "gemini" || entry.driverId === "zai-plan")) return true
      const selected = classifyCodevalancheModelSelection(model.modelId)
      return model.choice.connectionId !== entry.connectionId || model.choice.driverId !== entry.driverId
        || selected.kind !== "qualified" || selected.driverId !== model.choice.driverId || selected.modelId !== model.choice.modelId
        || model.choice.harnessId !== (entry.harnessId ?? undefined)
    })
    || (entry.modelSelection.availability === "available" && (entry.kind === "api_key" || entry.kind === "local"
      || entry.modelSelection.choice.connectionId !== entry.connectionId || entry.modelSelection.choice.driverId !== entry.driverId
      || entry.modelSelection.choice.harnessId !== entry.harnessId
      || entry.modelSelection.kind !== "agent_default"
      || !(entry.driverId === "codex" && entry.harnessId === "codex" || entry.driverId === "anthropic-cli" && entry.harnessId === "claude-code"
        || entry.kind === "external_agent" && (entry.driverId === "acp" && entry.harnessId === "acp" && entry.externalAgent?.protocolVersion === 1
          || entry.driverId === "pi" && entry.harnessId === "pi" && entry.externalAgent?.protocol === "pi_rpc"
          || entry.driverId === "muse" && entry.harnessId === "muse" && entry.externalAgent?.protocol === "muse_msp"
          || entry.driverId === "opencode" && entry.harnessId === "opencode" && entry.externalAgent?.protocol === "opencode_http"))))
    || (entry.verification && (entry.verification.descriptiveVerificationContext.connectionId !== entry.connectionId
      || entry.verification.descriptiveVerificationContext.configRevision !== entry.configurationRevision
      || entry.verification.descriptiveVerificationContext.providerId !== entry.driverId
      || entry.verification.descriptiveVerificationContext.activationId !== entry.stateVector.activationId
      || entry.verification.descriptiveVerificationContext.credentialRef?.credentialId !== entry.stateVector.credentialRef?.credentialId
      || entry.verification.descriptiveVerificationContext.credentialRef?.version !== entry.stateVector.credentialRef?.version))
    || (entry.stateVector.probe.state === "verified" && entry.verification?.receipt.state !== "verified")
    || (entry.stateVector.auth.state === "authenticated" && (entry.verification?.receipt.state !== "verified" || entry.verification.receipt.facet !== "authentication"))) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: "configured_connection_incoherent" })
  }
})
export type CodevalancheConfiguredConnection = z.infer<typeof CodevalancheConfiguredConnectionSchema>

/** One additive view of the existing /models resource, shared by Settings and chat. */
export const CodevalancheConfiguredConnectionInventorySchema = z.object({
  schemaVersion: z.literal(1),
  generation: z.string().min(1).max(128),
  observedAt: z.string().datetime(),
  sources: z.object({ apiKeys: SourceState, accounts: SourceState, local: SourceState, agents: SourceState.optional() }).strict(),
  entries: z.array(CodevalancheConfiguredConnectionSchema),
}).strict().superRefine((inventory, context) => {
  if (new Set(inventory.entries.map(entry => entry.connectionId)).size !== inventory.entries.length) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: "configured_connection_identity_conflict" })
  }
})
export type CodevalancheConfiguredConnectionInventory = z.infer<typeof CodevalancheConfiguredConnectionInventorySchema>

export function readCodevalancheConfiguredConnectionInventory(value: unknown): CodevalancheConfiguredConnectionInventory | null {
  const parsed = CodevalancheConfiguredConnectionInventorySchema.safeParse(value)
  return parsed.success ? parsed.data : null
}
