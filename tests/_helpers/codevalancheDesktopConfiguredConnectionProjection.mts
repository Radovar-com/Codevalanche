import { createHash } from "node:crypto"
import { CodevalancheConfiguredConnectionInventorySchema, CodevalancheConfiguredConnectionVerificationSchema, type CodevalancheConfiguredConnection, type CodevalancheConfiguredConnectionInventory } from "../../lib/ai/codevalancheConfiguredConnections.ts"
import { projectCodevalancheConnectionStateVector } from "../../lib/ai/codevalancheConnectionStateVector.ts"
import type { CodevalancheConnectionsPublicInventory } from "../../lib/ai/codevalancheConnectionsInventory.ts"
import { classifyCodevalancheModelSelection, type CodevalancheAgentDefaultChoice } from "../../lib/ai/codevalancheProviderContracts.ts"
import { isCodevalancheHarnessDefaultModelId } from "../../lib/ai/codevalancheHarnessDefaultModel.ts"
import { CODEVALANCHE_PROVIDER_MODEL_DESCRIPTOR_SOURCES, type CodevalancheProviderModelDescriptorSource } from "../../lib/ai/codevalancheProviderModelDescriptors.ts"
import type { CodevalancheDesktopConfiguredAccountProfile } from "../../lib/desktop/codevalancheDesktopAccountConfiguredIdentity.ts"
import { findCodevalancheConfiguredApiCatalog, type CodevalancheConfiguredScopedCatalog } from "./codevalancheDesktopConfiguredCatalogScope.mts"
import { codevalancheConfiguredRouteReferences } from "./codevalancheDesktopConfiguredRouteReferences.mts"
import type { CodevalancheManagedConnectionConfigurationSnapshot } from "../../lib/desktop/codevalancheDesktopManagedConnectionConfigurationStore.ts"
import type { CodevalancheConfiguredAuthenticationEvidence } from "../../lib/desktop/codevalancheDesktopConfiguredAuthentication.ts"
import { projectCodevalancheDesktopAcpConfiguredConnection, readCodevalancheDesktopAcpConfiguredConnections } from "../../lib/desktop/codevalancheDesktopAcpConfiguredConnections.ts"
import { codevalancheDedicatedAcpAgentOffered } from "../../lib/desktop/codevalancheDedicatedAcpAgent.ts"

type CodevalancheConfiguredModelReferenceInput = { readonly id: string; readonly label?: string; readonly provider?: string; readonly source?: CodevalancheProviderModelDescriptorSource; readonly configuredConnectionId?: string }
export type CodevalancheConfiguredNativeSlotObservation = {
  readonly connectionId: string
  readonly driverId: CodevalancheConfiguredConnection["driverId"]
  readonly label: string
  readonly kind: "native_account" | "local"
  readonly harnessId: CodevalancheConfiguredConnection["harnessId"]
  readonly legacyConnectionId: string | null
  readonly enabled: boolean
  readonly freshness: "current" | "stale"
}
type ProjectionInput = {
  readonly native: CodevalancheConnectionsPublicInventory
  readonly runtime: unknown
  readonly accounts: readonly CodevalancheDesktopConfiguredAccountProfile[]
  readonly slots: readonly CodevalancheConfiguredNativeSlotObservation[]
  readonly models: readonly CodevalancheConfiguredModelReferenceInput[]
  readonly accountsState: CodevalancheConfiguredConnectionInventory["sources"]["accounts"]
  readonly localState: CodevalancheConfiguredConnectionInventory["sources"]["local"]
  readonly observedAt: string
  readonly scopedCatalogs?: readonly CodevalancheConfiguredScopedCatalog[]
  readonly managedConfiguration?: CodevalancheManagedConnectionConfigurationSnapshot
  readonly authenticationEvidence?: readonly CodevalancheConfiguredAuthenticationEvidence[]
  readonly nativeDefaultChoices?: readonly CodevalancheAgentDefaultChoice[]
  readonly nativeSourceReferences?: readonly { connectionId: string; sourceReference: string }[]
  readonly modelPresentations?: readonly { connectionId: string; presentation: NonNullable<CodevalancheConfiguredConnection["modelPresentation"]> }[]
  readonly agents?: ReturnType<typeof readCodevalancheDesktopAcpConfiguredConnections>
  /** Host platform; defaults to this process. Agents never offered on it are not projected. */
  readonly platform?: string
}
const automatic = () => ({ kind: "agent_default" as const, availability: "unqualified" as const,
  effectiveModelId: null, reason: "native_default_transport_unqualified" as const })

function references(models: ProjectionInput["models"], driverId: string, connectionId?: string): CodevalancheConfiguredConnection["modelReferences"] {
  const seen = new Set<string>()
  return models.flatMap(model => {
    const selection = classifyCodevalancheModelSelection(model.id)
    if (selection.kind !== "qualified" || selection.driverId !== driverId || isCodevalancheHarnessDefaultModelId(model.id) || seen.has(model.id)
      || model.configuredConnectionId !== undefined && model.configuredConnectionId !== connectionId) return []
    seen.add(model.id)
    return [{ modelId: model.id, ...(model.label ? { label: model.label } : {}), source: model.source && (CODEVALANCHE_PROVIDER_MODEL_DESCRIPTOR_SOURCES as readonly string[]).includes(model.source)
      ? model.source : "unavailable", scope: model.configuredConnectionId ? "connection" as const : "provider_catalog" as const }]
  })
}

function metadataState(input: { connectionId: string; driverId: string; observedAt: string; credentialPresent: boolean; enabled: boolean; freshness: "current" | "stale" }): CodevalancheConfiguredConnection["stateVector"] {
  const { connectionId, driverId, observedAt, freshness } = input
  return {
    connectionId: connectionId as CodevalancheConfiguredConnection["connectionId"], providerId: driverId as CodevalancheConfiguredConnection["driverId"],
    configRevision: null, activationId: null, credentialRef: null, runtimeRevision: null,
    mutationState: "idle", revision: 0, observedAt, freshness,
    configuration: { state: "saved", freshness, reason: "configuration_saved" },
    install: { state: "unknown", freshness: "unknown", reason: "installation_not_observed" },
    auth: { state: "unknown", freshness: "unknown", reason: "authentication_not_verified" },
    catalog: { state: "not_loaded", freshness: "unknown", reason: "catalog_not_observed" },
    probe: { state: "untested", freshness: "unknown", reason: "probe_not_performed" },
    policy: input.enabled ? { state: "unknown", freshness: "unknown", reason: "owner_observation" }
      : { state: "disabled", freshness, reason: "configured_disabled" },
    role: { state: "not_qualified", freshness: "unknown", reason: "role_not_qualified" },
    credential: {
      saved: { state: input.credentialPresent ? "saved" : "unknown", freshness: input.credentialPresent ? freshness : "unknown",
        reason: input.credentialPresent ? "credential_saved" : "credential_metadata_unknown" },
      loaded: { state: "unknown", freshness: "unknown", reason: "runtime_not_observed" },
    },
  }
}

/** Composes owner metadata and references into the existing resource. No probing, selection or authority mutation. */
export function projectCodevalancheDesktopConfiguredConnections(input: ProjectionInput): CodevalancheConfiguredConnectionInventory {
  const entries: CodevalancheConfiguredConnection[] = []
  for (const row of input.native.snapshot?.connections ?? []) {
    const stateVector = projectCodevalancheConnectionStateVector({ connection: row,
      revision: input.native.snapshot!.metadataRevision, observedAt: input.observedAt,
      freshness: input.native.state === "current" ? "current" : "stale", runtime: input.runtime })
    const cloud = row.providerId === "openai-compatible-cloud"
    let modelReferences = references(cloud ? input.models.filter(model => model.source === "custom" && model.configuredConnectionId === row.connectionId) : input.models, row.providerId, row.connectionId)
    if (modelReferences.length) stateVector.catalog = { state: "fallback", freshness: "unknown", reason: "owner_observation" }
    const scoped = findCodevalancheConfiguredApiCatalog(row, input.native.snapshot!.storeEpoch, input.scopedCatalogs ?? [])
    if (scoped.knowledge?.value !== null && scoped.knowledge?.value !== undefined) {
      const knownModels = scoped.knowledge.value.map(model => ({ id: model.id.startsWith(`${row.providerId}:`) ? model.id : `${row.providerId}:${model.id}`, source: model.source ?? "live-discovery" as const }))
      modelReferences = references(knownModels, row.providerId).map(reference => ({ ...reference, scope: "connection" as const }))
      const fresh = input.native.state === "current" && scoped.current?.state === "fresh"
      stateVector.catalog = { state: fresh ? "discovered" : "stale", freshness: fresh ? "current" : "stale", reason: "owner_observation" }
    }
    const declared = references(input.models.filter(model => model.source === "custom" && model.configuredConnectionId === row.connectionId), row.providerId, row.connectionId)
    modelReferences = [...modelReferences, ...declared.filter(model => !modelReferences.some(current => current.modelId === model.modelId))]
    const receipt = input.native.state === "current" ? scoped.current?.verification ?? null : null
    if (receipt && receipt.state !== "untested") {
      stateVector.probe = { state: receipt.state, freshness: receipt.state === "verified" && scoped.current?.state !== "fresh" ? "stale" : "current", reason: "owner_observation" }
      if (receipt.state === "verified" && receipt.facet === "authentication" && scoped.current?.state === "fresh") stateVector.auth = { state: "authenticated", freshness: "current", reason: "owner_observation" }
    }
    entries.push({ kind: "api_key", connectionId: row.connectionId, driverId: row.providerId, label: row.label,
      ...(cloud && row.runConfig ? { runConfig: row.runConfig } : {}),
      ...(row.keyHint ? { keyHint: row.keyHint } : {}),
      method: "api_key", harnessId: null, profileId: null, legacyConnectionId: null, configurationRevision: row.configRevision,
      stateVector, modelReferences, modelSelection: automatic(), routeReferences: codevalancheConfiguredRouteReferences(row.providerId, "api_key", null),
      ...(receipt && scoped.current ? { verification: CodevalancheConfiguredConnectionVerificationSchema.parse({ descriptiveVerificationContext: scoped.current.descriptiveVerificationContext, receipt }) } : {}) })
  }
  for (const account of input.accounts) {
    const modelReferences = references(input.models, account.driverId, account.configuredConnectionId)
    const stateVector = metadataState({ connectionId: account.configuredConnectionId, driverId: account.driverId, observedAt: input.observedAt,
      credentialPresent: account.legacyConnectionId !== null, enabled: true, freshness: input.accountsState === "current" ? "current" : "stale" })
    if (modelReferences.length) stateVector.catalog = { state: "fallback", freshness: "unknown", reason: "owner_observation" }
    entries.push({ kind: "managed_account", connectionId: account.configuredConnectionId as CodevalancheConfiguredConnection["connectionId"],
      driverId: account.driverId, label: account.alias, method: "official_login", harnessId: account.harnessId,
      profileId: account.profileId, legacyConnectionId: account.legacyConnectionId, configurationRevision: null,
      stateVector, modelReferences, modelSelection: automatic(), routeReferences: codevalancheConfiguredRouteReferences(account.driverId, "managed_account", account.harnessId) })
  }
  for (const slot of input.slots) {
    const modelReferences = references(input.models, slot.driverId, slot.connectionId)
    const stateVector = metadataState({ ...slot, freshness: input.localState === "current" ? slot.freshness : "stale",
      observedAt: input.observedAt, credentialPresent: slot.legacyConnectionId !== null })
    if (modelReferences.length) stateVector.catalog = { state: "fallback", freshness: "unknown", reason: "owner_observation" }
    entries.push({ kind: slot.kind, connectionId: slot.connectionId as CodevalancheConfiguredConnection["connectionId"],
      driverId: slot.driverId, label: slot.label, method: slot.kind === "local" ? "local" : "official_login", harnessId: slot.harnessId,
      profileId: null, legacyConnectionId: slot.legacyConnectionId, configurationRevision: null,
      stateVector, modelReferences: slot.driverId === "kimi" ? [] : modelReferences, modelSelection: automatic(),
      routeReferences: slot.driverId === "kimi" ? [] : codevalancheConfiguredRouteReferences(slot.driverId, slot.kind, slot.harnessId) })
  }
  for (const row of input.agents?.entries ?? []) {
    if (!codevalancheDedicatedAcpAgentOffered(row.agentId, input.platform ?? process.platform)) continue
    const entry = projectCodevalancheDesktopAcpConfiguredConnection(row, input.observedAt)
    const declared = references(input.models.filter(model => model.source === "custom" && model.configuredConnectionId === row.connectionId), "acp", row.connectionId)
    entry.modelReferences = [...entry.modelReferences, ...declared.filter(model => !entry.modelReferences.some(current => current.modelId === model.modelId))]
    entries.push(entry)
  }
  const managed = input.managedConfiguration
  const effectiveEntries = entries.flatMap(entry => {
    if (entry.kind === "api_key" || entry.kind === "external_agent" || !managed) return [entry]
    const row = managed.entries.find(value => value.connectionId === entry.connectionId)
    const slot = ({ codex: "codex-primary", "anthropic-cli": "claude-primary", gemini: "gemini-primary", "zai-plan": "zcode-primary", kimi: "kimi-primary",
      "creator-local": "creator-local", lmstudio: "lmstudio", "openai-compatible-local": "openai-compatible-local" } as Record<string, string>)[entry.driverId]
    const expectedSource = entry.profileId ? "profile:" + entry.harnessId + ":" + entry.profileId : "slot:" + slot
    // n10 native rule (Maintainer, 15 Nov 2026): an unreadable store does not stop the source; the owner is told.
    if (managed.state === "invalid") {
      entry.stateVector.policy = { state: "unknown", freshness: "unknown", reason: "configuration_unreadable" }
      return [entry]
    }
    if (row && row.sourceKey !== expectedSource) {
      entry.stateVector.policy = { state: "temporarily_unavailable", freshness: "unknown", reason: "configuration_pending" }
      return [entry]
    }
    if (row?.detached) return []
    entry.managedConfiguration = { revision: row?.revision ?? 0, enabledForNewRuns: row?.enabledForNewRuns ?? true }
    if (row?.label !== undefined && row.label !== null) entry.label = row.label
    if (row?.enabledForNewRuns === false) entry.stateVector.policy = { state: "disabled", freshness: "current", reason: "configured_disabled" }
    const auth = input.authenticationEvidence?.find(evidence => evidence.verification.descriptiveVerificationContext.connectionId === entry.connectionId
      && evidence.verification.descriptiveVerificationContext.providerId === entry.driverId
      && evidence.verification.descriptiveVerificationContext.configRevision === null
      && evidence.verification.receipt.facet === "authentication")
    if (auth) {
      entry.verification = auth.verification
      entry.stateVector.probe = { state: auth.verification.receipt.state, freshness: auth.freshness, reason: "owner_observation" }
      entry.stateVector.auth = { state: auth.verification.receipt.state === "verified" ? "authenticated"
        : auth.verification.receipt.state === "failed" ? "missing" : auth.verification.receipt.state === "checking" ? "pending" : "unknown",
      freshness: auth.freshness, reason: "owner_observation" }
    }
    return [entry]
  })
  for (const entry of effectiveEntries) {
    const presentation = input.modelPresentations?.find(value => value.connectionId === entry.connectionId)?.presentation
    if (presentation) entry.modelPresentation = structuredClone(presentation)
    const choice = input.nativeDefaultChoices?.find(value => value.connectionId === entry.connectionId
      && value.driverId === entry.driverId && value.harnessId === entry.harnessId)
    if (choice && entry.kind !== "api_key" && entry.kind !== "local") entry.modelSelection = {
      kind: "agent_default", availability: "available", choice, effectiveModelId: null,
    }
    entry.modelReferences = entry.modelReferences.map(model => {
      if (entry.kind === "native_account" && (entry.driverId === "gemini" || entry.driverId === "zai-plan")) return model
      const selected = classifyCodevalancheModelSelection(model.modelId)
      const native = (entry.kind === "native_account" || entry.kind === "managed_account") && entry.harnessId !== null
      const sourceReference = native ? input.nativeSourceReferences?.find(value => value.connectionId === entry.connectionId)?.sourceReference : null
      if (native && !sourceReference) return model
      return selected.kind !== "qualified" ? model : { ...model, choice: { connectionId: entry.connectionId,
        driverId: selected.driverId, modelId: selected.modelId, ...(entry.harnessId ? { harnessId: entry.harnessId } : {}),
        ...(sourceReference ? { options: { nativeSourceRef: sourceReference } } : {}) } }
    })
  }
  effectiveEntries.sort((left, right) => left.connectionId.localeCompare(right.connectionId))
  const sources = { apiKeys: input.native.state, accounts: input.accountsState, local: input.localState,
    ...(input.agents ? { agents: input.agents.state } : {}) }
  // A read timestamp is not a new configuration or catalog observation.
  const identity = JSON.stringify({ sources, entries: effectiveEntries }, (key, value) => key === "observedAt" ? undefined : value)
  return CodevalancheConfiguredConnectionInventorySchema.parse({ schemaVersion: 1,
    generation: `configured-${createHash("sha256").update(identity).digest("hex").slice(0, 24)}`,
    observedAt: input.observedAt, sources, entries: effectiveEntries })
}
