import { AsyncLocalStorage } from "node:async_hooks"
import { CODEVALANCHE_CONNECTION_CREDENTIAL_PROVIDER_IDS, type CodevalancheConnectionCredentialProviderId, type CodevalancheConnectionRunConfig } from "../ai/codevalancheConnectionsContracts.ts"
import { deriveCodevalancheProviderInstance } from "../ai/codevalancheProviderConnectionDerivation.ts"
import { resolveCodevalancheProviderDriverAlias } from "../ai/providerIdentity.ts"
import { CODEVALANCHE_DESKTOP_SECRET_PROVIDERS } from "./codevalancheDesktopSecretsClient.ts"
import { markCodevalancheDesktopAppProvidedCredential } from "./codevalancheDesktopProviderCredentialProvenance.ts"
import { getCodevalancheConnectionsRuntimeAuthority, type CodevalancheConnectionRunLease, type CodevalancheConnectionsRuntimeAuthority } from "./codevalancheConnectionsRuntimeBindings.ts"

type Scope = {
  readonly providerId: CodevalancheConnectionCredentialProviderId
  readonly authority: CodevalancheConnectionsRuntimeAuthority
  readonly lease: CodevalancheConnectionRunLease | null
  readonly legacyValue: string | undefined
  readonly requestedConnectionId: string
}
type CaptureInput = {
  readonly providerId: string
  readonly connectionId?: string
  readonly env?: Record<string, string | undefined>
  readonly authority?: CodevalancheConnectionsRuntimeAuthority
}
const scopes = new AsyncLocalStorage<Scope>()
const environments = new WeakMap<object, Scope>()
function isScopeCurrent(scope: Scope): boolean {
  return scope.lease ? scope.authority.isCurrent(scope.lease) : scope.authority.isAmbientCurrent(scope.providerId)
}
function envVar(providerId: string): string | undefined {
  return CODEVALANCHE_DESKTOP_SECRET_PROVIDERS.find((entry) => entry.providerId === providerId)?.envVar
}
function capture(input: CaptureInput): Scope | null {
  if (!(CODEVALANCHE_CONNECTION_CREDENTIAL_PROVIDER_IDS as readonly string[]).includes(input.providerId)) {
    if (input.connectionId?.startsWith("cvconn_")) throw new Error("connection_provider_mismatch")
    return null
  }
  const providerId = input.providerId as CodevalancheConnectionCredentialProviderId
  if (providerId === "openai-compatible-cloud" && !input.connectionId?.startsWith("cvconn_")) throw new Error("connection_instance_unknown")
  const authority = input.authority ?? getCodevalancheConnectionsRuntimeAuthority()
  const connectionId = input.connectionId ?? `codevalanche-secret://${providerId}`
  const driverId = resolveCodevalancheProviderDriverAlias(providerId)
  const legacyDefault = driverId ? deriveCodevalancheProviderInstance({ driverId, binding: { kind: "account", accountRef: null } }).providerInstanceId : null
  if (!connectionId.startsWith("cvconn_") && connectionId !== legacyDefault
    && connectionId !== `codevalanche-secret://${providerId}` && connectionId !== `secret://${providerId}`) throw new Error("connection_instance_unknown")
  const lease = authority.capture({ connectionId, providerId })
  const env = input.env ?? process.env
  return { providerId, authority, lease, requestedConnectionId: connectionId, legacyValue: lease ? undefined : env[envVar(providerId)!]?.trim() }
}

export function withCodevalancheConnectionRunCredentials<T>(input: CaptureInput, invoke: () => T): T {
  const existing = scopes.getStore()
  if (existing?.providerId === input.providerId && (!input.authority || existing.authority === input.authority)
    && (!input.connectionId || input.connectionId === existing.requestedConnectionId || input.connectionId === existing.lease?.connectionId)) {
    assertCodevalancheConnectionRunCredentialsCurrent()
    return invoke()
  }
  const scope = capture(input)
  return scope ? scopes.run(scope, invoke) : scopes.exit(invoke)
}

/** Call again immediately before outbound work after asynchronous preparation. */
export function assertCodevalancheConnectionRunCredentialsCurrent(): void {
  const scope = scopes.getStore()
  if (scope && !isScopeCurrent(scope)) throw new Error("connection_run_lease_stale")
}

/** Pass to SDK calls that contain their own asynchronous retry/preparation. */
export function createCodevalancheConnectionRunAbortSignal(): { readonly signal: AbortSignal | undefined; readonly dispose: () => void } {
  const scope = scopes.getStore()
  if (!scope) return { signal: undefined, dispose() {} }
  const controller = new AbortController()
  const dispose = scope.authority.onRevocation(scope.lease, () => controller.abort(new Error("connection_run_lease_stale")), scope.providerId)
  return { signal: controller.signal, dispose }
}

/** Server-private only: callers must not place this value into any result. */
export function readCodevalancheConnectionRunCredential(providerId: CodevalancheConnectionCredentialProviderId, env: Record<string, string | undefined> = process.env): string | undefined {
  const scope = scopes.getStore() ?? capture({ providerId, env })
  if (!scope || scope.providerId !== providerId) throw new Error("connection_provider_mismatch")
  if (!isScopeCurrent(scope)) throw new Error("connection_run_lease_stale")
  return scope.lease ? scope.authority.readCredential(scope.lease) : scope.legacyValue
}

/** Endpoint and credential are read from the very same captured native lease. */
export function readCodevalancheConnectionRunConfiguration(): CodevalancheConnectionRunConfig {
  const scope = scopes.getStore()
  if (!scope?.lease) throw new Error("connection_run_configuration_unavailable")
  return scope.authority.readRunConfig(scope.lease)
}

export function bindCodevalancheConnectionRunEnvironment(input: CaptureInput) {
  const scope = capture(input)
  const env = { ...(input.env ?? process.env) }
  if (scope?.lease) {
    const key = scope.authority.readCredential(scope.lease)
    const names = new Set([...CODEVALANCHE_DESKTOP_SECRET_PROVIDERS.map((entry) => entry.envVar.toUpperCase()), "ANTHROPIC_OAUTH_TOKEN", "ANTHROPIC_AUTH_TOKEN"])
    for (const name of Object.keys(env)) if (names.has(name.toUpperCase())) delete env[name]
    const name = envVar(scope.providerId)
    if (name) {
      markCodevalancheDesktopAppProvidedCredential(env, name)
      env[name] = key
    }
  }
  if (scope) environments.set(env, scope)
  return { env, lease: scope?.lease ?? null }
}

export function isCodevalancheConnectionRunEnvironmentCurrent(env: object): boolean {
  const scope = environments.get(env)
  return !scope || isScopeCurrent(scope)
}
export function readCodevalancheConnectionRunEnvironmentLease(env: object): CodevalancheConnectionRunLease | null {
  return environments.get(env)?.lease ?? null
}
/** Keeps native preparation and its process signal fenced in the same call stack. */
export function onCodevalancheConnectionRunEnvironmentRevoked(env: object, listener: () => void): () => void {
  const scope = environments.get(env)
  return scope ? scope.authority.onRevocation(scope.lease, listener, scope.providerId) : () => {}
}
export function isCodevalancheConnectionRunEnvironmentEligibleForNewRun(env: object): boolean {
  const scope = environments.get(env)
  return !scope || (scope.lease ? scope.authority.isEligibleForNewRun(scope.lease) : scope.authority.isAmbientCurrent(scope.providerId))
}
export function onCodevalancheConnectionRunEnvironmentNewRunEligibilityChange(env: object, listener: () => void): () => void {
  const scope = environments.get(env)
  return scope ? scope.authority.onNewRunEligibilityChange(scope.lease, listener, scope.providerId) : () => {}
}
/** Fresh app-owned admission; this neither executes nor exposes a credential. */
export function canBeginCodevalancheConnectionRun(input: CaptureInput): boolean {
  try {
    const scope = capture(input)
    return !scope || (scope.lease ? scope.authority.isEligibleForNewRun(scope.lease)
      : scope.authority.isAmbientCurrent(scope.providerId) && Boolean(scope.legacyValue?.trim()))
  } catch { return false }
}
export function inheritCodevalancheConnectionRunEnvironment<T extends object>(source: object, target: T): T {
  const scope = environments.get(source)
  if (scope) environments.set(target, scope)
  return target
}
