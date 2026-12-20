import { lstatSync } from "node:fs"
import path from "node:path"
import type { CodevalancheConfiguredConnection } from "../ai/codevalancheConfiguredConnections.ts"
import { createCodevalancheDesktopAcpConnections, type CodevalancheDesktopAcpConnection } from "./codevalancheDesktopAcpConnections.ts"
import { codevalancheAcpAuthenticationPermitted, codevalancheAcpInstalledArtifactAllowed, codevalancheAcpAllowedAuthenticationMethods, codevalancheAcpOptionsMatchModes } from "./codevalancheAcpAuthPolicy.ts"
import { codevalancheAcpCredentialBindingAvailable } from "./codevalancheAcpEnvironment.ts"
import { isCodevalancheHarnessDefaultModelId } from "../ai/codevalancheHarnessDefaultModel.ts"
import { codevalancheExternalAgentRoute } from "./codevalancheDedicatedAcpAgent.ts"
import { antigravityModelAllowed, antigravityRestricted } from "../ai/antigravityPolicy.ts"

type Snapshot = { state: "current" | "unavailable"; entries: CodevalancheDesktopAcpConnection[] }
const cache = new Map<string, { signature: string; snapshot: Snapshot }>()

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null
}
function text(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 && value.length <= 256 && value === value.trim()
    && Array.from(value).every(character => { const code = character.charCodeAt(0); return code >= 32 && (code < 127 || code > 159) }) ? value : null
}

/** Session descriptors are bounded display metadata, never authentication or model capabilities. */
function observedModels(row: CodevalancheDesktopAcpConnection, initialized: boolean) {
  const modelReferences: CodevalancheConfiguredConnection["modelReferences"] = []
  const probe = row.probe
  if (!initialized || probe?.sessionCreated !== true) return { modelReferences, effectiveModelId: null }
  const route = codevalancheExternalAgentRoute(row.agentId)
  if (route.protocol !== "acp") {
    for (const model of probe.nativeModels ?? []) {
      const id = text(model.id), label = text(model.label)
      if (id && !isCodevalancheHarnessDefaultModelId(id)) modelReferences.push({ modelId: route.driverId + ":" + id,
        ...(label ? { label } : {}), source: "live-discovery", scope: "connection" })
    }
    return { modelReferences, effectiveModelId: text(probe.effectiveModelId) }
  }
  const modern = (Array.isArray(probe.configOptions) ? probe.configOptions.slice(0, 128) : [])
    .map(record).find(option => option?.category === "model")
  const legacy = record(probe.models)
  const seen = new Set<string>()
  // 23 Nov 2026 (Google's consumer terms, switch on): Antigravity offers only its Gemini models here.
  const gemini = antigravityRestricted(row.agentId)
  function add(value: unknown, label: unknown) {
    const id = text(value)
    if (!id || isCodevalancheHarnessDefaultModelId(id) || seen.has(id) || modelReferences.length >= 512) return
    if (gemini && !antigravityModelAllowed(id)) return
    seen.add(id)
    const name = text(label)
    modelReferences.push({ modelId: `acp:${id}`, ...(name ? { label: name } : {}), source: "live-discovery", scope: "connection" })
  }
  // A modern model selector owns its category even when it has no usable options.
  // Falling back there would offer legacy values session/set_config_option cannot select.
  if (modern) {
    if (modern.type !== "select" || !text(modern.id)) return { modelReferences, effectiveModelId: null }
    for (const candidate of (Array.isArray(modern.options) ? modern.options.slice(0, 512) : [])) {
      const option = record(candidate)
      if (!option) continue
      if (typeof option.group === "string") {
        for (const child of (Array.isArray(option.options) ? option.options.slice(0, 512) : [])) {
          const item = record(child)
          if (item) add(item.value, item.name)
        }
      } else add(option.value, option.name)
    }
  } else {
    for (const candidate of (Array.isArray(legacy?.availableModels) ? legacy.availableModels.slice(0, 512) : [])) {
      const model = record(candidate)
      if (model) add(model.modelId, model.name)
    }
  }
  const current = text(modern ? modern.currentValue : legacy?.currentModelId)
  return { modelReferences, effectiveModelId: current && !isCodevalancheHarnessDefaultModelId(current) && (!gemini || antigravityModelAllowed(current)) ? current : null }
}

/** Modes stay native, account-scoped options; their names grant no readiness or permission. */
function observedModes(row: CodevalancheDesktopAcpConnection, initialized: boolean) {
  const probe = row.probe
  if (!initialized || probe?.sessionCreated !== true) return undefined
  const modern = (Array.isArray(probe.configOptions) ? probe.configOptions.slice(0, 128) : [])
    .map(record).find(option => option?.category === "mode")
  const legacy = record(probe.modes)
  if (!modern && !Array.isArray(legacy?.availableModes)) return undefined
  const modes: { id: string; label: string }[] = []
  const seen = new Set<string>()
  function add(value: unknown, name: unknown) {
    const id = text(value), label = text(name)
    if (!id || id.length > 128 || !label || seen.has(id) || modes.length >= 128) return
    seen.add(id)
    modes.push({ id, label })
  }
  if (modern) {
    const selectorId = text(modern.id)
    if (modern.type !== "select" || !selectorId || selectorId.length > 128) return modes
    for (const candidate of (Array.isArray(modern.options) ? modern.options.slice(0, 128) : [])) {
      const option = record(candidate)
      if (!option) continue
      if (typeof option.group === "string") {
        for (const child of (Array.isArray(option.options) ? option.options.slice(0, 128) : [])) {
          const item = record(child)
          if (item) add(item.value, item.name)
        }
      } else add(option.value, option.name)
    }
  } else {
    for (const candidate of (legacy!.availableModes as unknown[]).slice(0, 128)) {
      const mode = record(candidate)
      if (mode) add(mode.id, mode.name)
    }
  }
  return modes
}

/** The same observed option contract is used before admission and before process creation. */
export function codevalancheAcpOptionsAvailable(row: CodevalancheDesktopAcpConnection, options: Readonly<Record<string, unknown>> = {}): boolean {
  if (codevalancheExternalAgentRoute(row.agentId).protocol !== "acp") return Object.keys(options).length === 0
  return codevalancheAcpOptionsMatchModes(options, observedModes(row, row.state === "initialized" && row.probe?.protocolVersion === 1) ?? [])
}

/** Read-only metadata from the selected desktop profile; never probes an executable or reads a key. */
export function readCodevalancheDesktopAcpConfiguredConnections(root: string | undefined): Snapshot {
  if (!root || !path.isAbsolute(root)) return { state: "unavailable", entries: [] }
  try {
    const file = path.join(root, "acp-connections.json")
    let signature: string
    try {
      const stat = lstatSync(file)
      signature = JSON.stringify([stat.dev, stat.ino, stat.mode, stat.size, stat.mtimeMs, stat.ctimeMs])
    } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return { state: "current", entries: [] }; throw error }
    const hit = cache.get(root)
    if (hit?.signature === signature) return hit.snapshot
    const snapshot: Snapshot = { state: "current", entries: createCodevalancheDesktopAcpConnections(root).list() }
    if (cache.size >= 16) cache.delete(cache.keys().next().value!)
    cache.set(root, { signature, snapshot })
    return snapshot
  } catch { return { state: "unavailable", entries: [] } }
}

export function projectCodevalancheDesktopAcpConfiguredConnection(row: CodevalancheDesktopAcpConnection, observedAt: string): CodevalancheConfiguredConnection {
  const route = codevalancheExternalAgentRoute(row.agentId)
  const initialized = row.state === "initialized" && row.launch !== null && (route.protocol === "acp" ? row.probe?.protocolVersion === 1
    : row.probe?.protocolVersion === null && row.probe.protocol === route.protocol && row.launch.protocol === route.protocol)
  const ready = initialized && codevalancheAcpCredentialBindingAvailable(row.launch!)
    && (route.driverId !== "pi" && route.driverId !== "muse" || Boolean(row.launch?.credentialConnectionId))
    && (route.driverId !== "muse" || row.probe?.agentCapabilities.sandboxAvailability === "available")
    && (route.protocol === "acp" ? codevalancheAcpAuthenticationPermitted(row.agentId, row.probe!.authMethods, row.probe!.authenticatedMethodId,
      row.launch?.credentialConnectionId ? row.launch.credentialProviderId : undefined) : row.probe!.nativeAuthenticated === true)
    && row.probe!.sessionCreated === true && codevalancheAcpInstalledArtifactAllowed(row.agentId, row.installation)
  const { modelReferences, effectiveModelId } = observedModels(row, initialized)
  const modeOptions = observedModes(row, initialized)
  const version = row.probe?.agentInfo?.version
  const connectionId = row.connectionId, { driverId, harnessId } = route
  const unknown = { freshness: "unknown" as const, reason: "owner_observation" as const }
  return { kind: "external_agent", connectionId, driverId, label: row.label, method: route.protocol === "acp"
    ? row.launch?.credentialConnectionId ? "api_key" : row.agentId === "dedicated:grok-build" || row.agentId === "dedicated:kimi-code" || row.agentId === "dedicated:antigravity" ? "official_login" : "unknown" : route.driverId === "pi" || route.driverId === "muse" || row.launch?.credentialConnectionId ? "api_key" : "official_login", harnessId, profileId: null,
    legacyConnectionId: null, configurationRevision: row.revision,
    externalAgent: { agentId: row.agentId, protocolVersion: row.probe?.protocolVersion ?? null,
      version: typeof version === "string" && version.length <= 128 ? version : null, canInitialize: row.launch !== null,
      authenticationMethods: row.launch?.credentialConnectionId ? [] : codevalancheAcpAllowedAuthenticationMethods(row.agentId, row.probe?.authMethods ?? []).slice(0, 8),
      ...(row.agentId === "dedicated:muse" && row.probe?.agentCapabilities.sandboxAvailability === "unavailable"
        ? { unavailableReason: "sandbox_unavailable" as const } : {}),
      ...(route.protocol !== "acp" ? { protocol: route.protocol } : {}),
      ...(modeOptions ? { modeOptions } : {}) },
    stateVector: { connectionId, providerId: driverId, configRevision: row.revision, activationId: null, credentialRef: null,
      runtimeRevision: null, mutationState: "idle", revision: row.revision, observedAt, freshness: "current",
      configuration: { state: "saved", freshness: "current", reason: "configuration_saved" },
      install: { state: initialized ? "installed" : row.state === "installing" ? "preparing" : row.state === "failed" ? "failed" : "unknown", ...unknown },
      auth: { state: "unknown", freshness: "unknown", reason: "authentication_not_verified" },
      catalog: modelReferences.length ? { state: "discovered", freshness: "current", reason: "owner_observation" }
        : { state: "not_loaded", freshness: "unknown", reason: "catalog_not_observed" },
      probe: { state: "untested", freshness: "unknown", reason: "probe_not_performed" },
      policy: { state: row.enabledForNewRuns ? "allowed" : "disabled", freshness: "current", reason: row.enabledForNewRuns ? "configured_policy_allowed" : "configured_disabled" },
      role: { state: "not_qualified", freshness: "unknown", reason: "role_not_qualified" },
      credential: { saved: { state: "unknown", ...unknown }, loaded: { state: "unknown", ...unknown } } },
    modelReferences, modelSelection: ready
      ? { kind: "agent_default", availability: "available", choice: { kind: "agent_default", connectionId, driverId, harnessId }, effectiveModelId }
      : { kind: "agent_default", availability: "unqualified", effectiveModelId: null, reason: "native_default_transport_unqualified" },
    routeReferences: [{ surface: "external_agent", harnessId, evidence: "descriptor", qualification: "unverified" }] }
}
