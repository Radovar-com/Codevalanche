import { z } from "zod"
import {
  CODEVALANCHE_CONNECTION_CREDENTIAL_PROVIDER_IDS,
  CodevalancheConnectionActivationRecordSchema,
  CodevalancheConnectionCredentialRefSchema,
  CodevalancheConnectionInstanceIdSchema,
  CodevalancheConnectionPublicDtoSchema,
  type CodevalancheConnectionPublicDto,
} from "./codevalancheConnectionsContracts.ts"

const Revision = z.number().int().nonnegative().safe()
const Timestamp = z.string().datetime()
const Freshness = z.enum(["current", "stale", "unknown"])
const Reason = z.enum([
  "configuration_draft", "configuration_saved", "configuration_unsupported", "configuration_pending", "configuration_unreadable",
  "credential_saved", "credential_missing", "credential_metadata_unknown", "authentication_not_verified",
  "runtime_not_observed", "runtime_metadata_invalid", "runtime_binding_mismatch", "runtime_cold",
  "runtime_connection_missing", "runtime_loaded", "runtime_credential_missing", "runtime_fenced",
  "observation_stale", "observation_unknown", "installation_not_observed", "catalog_not_observed",
  "probe_not_performed", "configured_policy_allowed", "configured_disabled", "role_not_qualified", "owner_observation",
])

function axis<const T extends readonly [string, ...string[]]>(states: T) {
  return z.object({ state: z.enum(states), freshness: Freshness, reason: Reason }).strict()
}

/** Descriptive bytes only. Parsing this vector grants no execution or qualification. */
export const CodevalancheConnectionStateVectorSchema = z.object({
  connectionId: CodevalancheConnectionInstanceIdSchema,
  providerId: z.enum(CODEVALANCHE_CONNECTION_CREDENTIAL_PROVIDER_IDS),
  configRevision: Revision,
  activationId: z.string().min(1).max(128).nullable(),
  credentialRef: CodevalancheConnectionCredentialRefSchema.nullable(),
  runtimeRevision: Revision.nullable(),
  mutationState: z.enum(["idle", "prepared", "mutation_pending"]),
  revision: Revision,
  observedAt: Timestamp,
  freshness: Freshness,
  configuration: axis(["draft", "saved", "invalid", "unsupported_version"]),
  install: axis(["unknown", "absent", "preparing", "installed", "incompatible", "update_available", "failed"]),
  auth: axis(["not_required", "missing", "pending", "authenticated", "expired", "unknown"]),
  catalog: axis(["not_loaded", "discovered", "fallback", "user_declared", "stale"]),
  probe: axis(["untested", "checking", "verified", "failed", "inconclusive"]),
  policy: axis(["unknown", "allowed", "disabled", "disabled_for_project", "revoked", "account_restricted", "temporarily_unavailable"]),
  role: axis(["not_qualified", "qualified", "degraded", "temporarily_unavailable"]),
  credential: z.object({ saved: axis(["saved", "missing", "unknown"]), loaded: axis(["loaded", "not_loaded", "unknown"]) }).strict(),
}).strict()

type CodevalancheConnectionStateVector = z.infer<typeof CodevalancheConnectionStateVectorSchema>
type CodevalancheConnectionStateVectorInput = {
  connection: CodevalancheConnectionPublicDto
  revision: number
  observedAt: string
  freshness: CodevalancheConnectionStateVector["freshness"]
  runtime?: unknown
}
type CodevalancheConnectionBindingStateVectorInput = Omit<CodevalancheConnectionStateVectorInput, "connection"> & {
  binding: z.input<typeof ActiveBindingMetadata>
}
type StateFacts = Pick<CodevalancheConnectionPublicDto,
  "connectionId" | "providerId" | "configRevision" | "credentialRef" | "activation" | "mutationState" | "configurationState">

const Observation = z.object({ revision: Revision, observedAt: Timestamp, freshness: Freshness }).strict()
const ActiveBindingMetadata = z.object({ connectionId: CodevalancheConnectionInstanceIdSchema,
  providerId: z.enum(CODEVALANCHE_CONNECTION_CREDENTIAL_PROVIDER_IDS), activation: CodevalancheConnectionActivationRecordSchema,
  mutationPending: z.boolean() }).strict()
const RuntimeMetadata = z.object({
  initialized: z.boolean(), storeEpoch: z.string().min(1).max(128).regex(/^[a-zA-Z0-9_-]+$/u).nullable(), storeRevision: Revision.nullable(),
  // The companion is descriptive data only; loading proof uses the base tuple.
  connections: z.array(ActiveBindingMetadata.extend({ stateVector: CodevalancheConnectionStateVectorSchema.optional() }).strict()),
}).strict().superRefine((runtime, context) => {
  if ((runtime.initialized ? runtime.storeEpoch === null || runtime.storeRevision === null
    : runtime.storeEpoch !== null || runtime.storeRevision !== null || runtime.connections.length > 0)
    || new Set(runtime.connections.map(row => row.connectionId)).size !== runtime.connections.length
    || runtime.connections.some(row => row.connectionId !== row.activation.connectionId)) {
    context.addIssue({ code: "custom", message: "invalid_runtime_metadata" })
  }
})

function sameActivation(left: NonNullable<CodevalancheConnectionPublicDto["activation"]>, right: typeof left) {
  return left.activationId === right.activationId && left.connectionId === right.connectionId
    && left.configRevision === right.configRevision && left.storeEpoch === right.storeEpoch
    && left.policyId === right.policyId && left.policyRevision === right.policyRevision
    && left.enabledForNewRuns === right.enabledForNewRuns
    && left.credentialRef?.credentialId === right.credentialRef?.credentialId
    && left.credentialRef?.version === right.credentialRef?.version
}

function projectRuntime(row: StateFacts, value: unknown, freshness: CodevalancheConnectionStateVector["freshness"]): {
  loaded: CodevalancheConnectionStateVector["credential"]["loaded"]; revision: number | null; fenced: boolean
} {
  const unknown = (reason: CodevalancheConnectionStateVector["credential"]["loaded"]["reason"], age: typeof freshness = "unknown", revision: number | null = null) =>
    ({ loaded: { state: "unknown" as const, freshness: age, reason }, revision, fenced: false })
  if (value === undefined || value === null) return unknown("runtime_not_observed")
  const parsed = RuntimeMetadata.safeParse(value)
  if (!parsed.success) return unknown("runtime_metadata_invalid")
  const runtime = parsed.data, revision = runtime.storeRevision
  if (freshness !== "current") return unknown(freshness === "stale" ? "observation_stale" : "observation_unknown", freshness, revision)
  if (!row.activation || row.configurationState === "unsupported_version") return unknown("credential_metadata_unknown", "unknown", revision)
  if (!runtime.initialized) return { loaded: { state: "not_loaded", freshness, reason: "runtime_cold" }, revision, fenced: false }
  const entry = runtime.connections.find(candidate => candidate.connectionId === row.connectionId)
  if (!entry) return { loaded: { state: "not_loaded", freshness, reason: "runtime_connection_missing" }, revision, fenced: false }
  if (entry.providerId !== row.providerId || runtime.storeEpoch !== row.activation.storeEpoch || !sameActivation(entry.activation, row.activation)) {
    return unknown("runtime_binding_mismatch", "stale", revision)
  }
  return { loaded: { state: entry.activation.credentialRef ? "loaded" : "not_loaded", freshness,
    reason: entry.activation.credentialRef ? "runtime_loaded" : "runtime_credential_missing" }, revision, fenced: entry.mutationPending }
}

/** Pure snapshot projection. Missing facts remain unobserved; no probe or role grant is minted. */
export function projectCodevalancheConnectionStateVector(input: CodevalancheConnectionStateVectorInput): CodevalancheConnectionStateVector {
  const parsed = CodevalancheConnectionPublicDtoSchema.safeParse(input.connection)
  if (!parsed.success) throw new Error("invalid_connection_metadata")
  return projectStateFacts(parsed.data, input)
}

/** Active runtime rows have no labels or custody timestamps to invent. */
export function projectCodevalancheConnectionBindingStateVector(input: CodevalancheConnectionBindingStateVectorInput): CodevalancheConnectionStateVector {
  const parsed = ActiveBindingMetadata.safeParse(input.binding)
  if (!parsed.success || parsed.data.connectionId !== parsed.data.activation.connectionId) throw new Error("invalid_connection_binding_metadata")
  const binding = parsed.data
  return projectStateFacts({ connectionId: binding.connectionId, providerId: binding.providerId,
    configRevision: binding.activation.configRevision, credentialRef: binding.activation.credentialRef, activation: binding.activation,
    mutationState: binding.mutationPending ? "mutation_pending" : "idle" }, input)
}

function projectStateFacts(row: StateFacts, input: Omit<CodevalancheConnectionStateVectorInput, "connection">): CodevalancheConnectionStateVector {
  const stamp = Observation.safeParse({ revision: input.revision, observedAt: input.observedAt, freshness: input.freshness })
  if (!stamp.success) throw new Error("invalid_connection_state_observation")
  const freshness = stamp.data.freshness
  const unsupported = row.configurationState === "unsupported_version"
  const saved = row.credentialRef !== null
  const runtime = projectRuntime(row, input.runtime, freshness)
  const observationReason = freshness === "stale" ? "observation_stale" : "observation_unknown"
  const policy: CodevalancheConnectionStateVector["policy"] = freshness !== "current"
    ? { state: "unknown", freshness, reason: observationReason }
    : unsupported || !row.activation
      ? { state: "unknown", freshness, reason: unsupported ? "configuration_unsupported" : "configuration_draft" }
      : !row.activation.enabledForNewRuns
        ? { state: "disabled", freshness, reason: "configured_disabled" }
        : row.mutationState === "mutation_pending"
          ? { state: "temporarily_unavailable", freshness, reason: "configuration_pending" }
          : { state: "allowed", freshness, reason: "configured_policy_allowed" }
  if (policy.state === "allowed" && runtime.fenced) {
    policy.state = "temporarily_unavailable"
    policy.reason = "runtime_fenced"
  }
  return CodevalancheConnectionStateVectorSchema.parse({
    connectionId: row.connectionId, providerId: row.providerId, configRevision: row.configRevision,
    activationId: row.activation?.activationId ?? null, credentialRef: row.credentialRef,
    runtimeRevision: runtime.revision, mutationState: row.mutationState, ...stamp.data,
    configuration: { state: unsupported ? "unsupported_version" : row.activation ? "saved" : "draft", freshness,
      reason: unsupported ? "configuration_unsupported" : row.activation ? "configuration_saved" : "configuration_draft" },
    install: { state: "unknown", freshness: "unknown", reason: "installation_not_observed" },
    auth: { state: unsupported || saved ? "unknown" : "missing", freshness: unsupported || saved ? "unknown" : freshness,
      reason: unsupported ? "configuration_unsupported" : saved ? "authentication_not_verified" : "credential_missing" },
    catalog: { state: "not_loaded", freshness: "unknown", reason: "catalog_not_observed" },
    probe: { state: "untested", freshness: "unknown", reason: "probe_not_performed" },
    policy,
    role: { state: "not_qualified", freshness: "unknown", reason: "role_not_qualified" },
    credential: {
      saved: { state: unsupported ? "unknown" : saved ? "saved" : "missing", freshness,
        reason: unsupported ? "credential_metadata_unknown" : saved ? "credential_saved" : "credential_missing" },
      loaded: runtime.loaded,
    },
  })
}
