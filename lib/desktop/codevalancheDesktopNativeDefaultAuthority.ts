import { decodeCodevalancheAgentDefaultChoice } from "../ai/codevalancheAgentDefaultChoiceCodec.ts"
import type { CodevalancheAgentDefaultChoice } from "../ai/codevalancheProviderContracts.ts"
import { deriveCodevalancheProviderInstance } from "../ai/codevalancheProviderConnectionDerivation.ts"
import { captureCodevalancheDesktopManagedConnectionRunGuard } from "./codevalancheDesktopManagedConnectionConfigurationRunGuard.ts"
import { nativeDefaultWorkspaceFingerprint } from "./codevalancheDesktopNativeDefaultConfiguration.ts"
import { nativeSource, snapshot, sourceReference, targetFor, type NativeInput } from "./codevalancheDesktopNativeDefaultObservation.ts"
export { observeCodevalancheDesktopNativeDefaultChoice, observeCodevalancheDesktopConfiguredNativeSourceReference } from "./codevalancheDesktopNativeDefaultObservation.ts"

type Environment = Readonly<Record<string, string | undefined>>
export type CodevalancheDesktopNativeSourceLease = Readonly<{
  connectionId: string; legacyConnectionId: string; sourceReference: string; accountScope: "active" | "profile"; env: Environment; assertCurrent: () => void
}>
export type CodevalancheDesktopNativeDefaultRunLease = CodevalancheDesktopNativeSourceLease & Readonly<{
  choice: CodevalancheAgentDefaultChoice
}>
const unavailable = () => new Error("native_default_configuration_unavailable")

/** Exact model selections share source isolation, without acquiring a model-omission grant. */
export function captureCodevalancheDesktopConfiguredNativeRunSource(input: Omit<NativeInput, "command"> & { expectedSourceReference?: string }): CodevalancheDesktopNativeSourceLease {
  const original = Object.freeze({ ...input, env: Object.freeze({ ...input.env }) })
  const initial = nativeSource(original), subject = initial.source.subject
  const target = targetFor(input.connectionId, original.env)
  if (!target) throw unavailable()
  const accountScope = target.kind === "managed_profile" ? "profile" as const : "active" as const
  if (!subject || !initial.source.credentialPresent) throw new Error("native_source_authentication_required")
  const reference = sourceReference(original, initial)
  if (input.expectedSourceReference !== undefined && input.expectedSourceReference !== reference) throw new Error("native_source_context_changed")
  const env = Object.freeze({ ...initial.env })
  const legacyConnectionId = deriveCodevalancheProviderInstance({ driverId: initial.source.providerId, binding: { kind: "account", accountRef: subject } }).providerInstanceId as string
  const guard = captureCodevalancheDesktopManagedConnectionRunGuard(env, initial.source.providerId, input.connectionId)
  const assertCurrent = () => {
    const current = nativeSource(original)
    if (current.home !== initial.home || current.source.subject !== subject || !current.source.credentialPresent
      || current.source.environmentId !== initial.source.environmentId || current.source.sourceKey !== initial.source.sourceKey
      || current.source.policyRevision !== initial.source.policyRevision || guard.configuredConnectionId !== input.connectionId
      || !guard.canDispatchNewPrompt()) throw new Error("native_source_context_changed")
  }
  assertCurrent()
  return Object.freeze({ connectionId: input.connectionId, env, legacyConnectionId, sourceReference: reference, accountScope, assertCurrent })
}

export function captureCodevalancheDesktopNativeDefaultRun(input: {
  choice: unknown; driverId: string; harnessId: string; env: Environment; workspaceRoot?: string; command?: string
}): CodevalancheDesktopNativeDefaultRunLease {
  const choice = decodeCodevalancheAgentDefaultChoice(input.choice)
  if (!choice || choice.driverId !== input.driverId || choice.harnessId !== input.harnessId) throw unavailable()
  const original = Object.freeze({ ...input, env: Object.freeze({ ...input.env }), connectionId: choice.connectionId })
  const initial = snapshot(original)
  const subject = initial.source.source.subject
  if (!subject || !initial.source.source.credentialPresent) throw new Error("native_default_authentication_required")
  const driverId = initial.choice.driverId as "codex" | "anthropic-cli"
  const workspace = nativeDefaultWorkspaceFingerprint(input.workspaceRoot, driverId)
  const sourceLease = (() => {
    try { return captureCodevalancheDesktopConfiguredNativeRunSource(original) } catch { throw unavailable() }
  })()
  const env = Object.freeze({ ...initial.source.env })
  const legacyConnectionId = deriveCodevalancheProviderInstance({ driverId, binding: { kind: "account", accountRef: subject } }).providerInstanceId as string
  const guard = captureCodevalancheDesktopManagedConnectionRunGuard(env, driverId, choice.connectionId)
  const assertCurrent = () => {
    try { sourceLease.assertCurrent() } catch { throw unavailable() }
    const current = snapshot(original)
    if (current.nativeDefaultRef !== initial.nativeDefaultRef || current.configurationRevision !== initial.configurationRevision
      || current.source.home !== initial.source.home || current.source.source.subject !== subject || !current.source.source.credentialPresent
      || current.source.source.policyRevision !== initial.source.source.policyRevision || !guard.canDispatchNewPrompt()
      || nativeDefaultWorkspaceFingerprint(input.workspaceRoot, driverId) !== workspace) throw unavailable()
  }
  assertCurrent()
  return Object.freeze({ connectionId: choice.connectionId, choice: Object.freeze({ ...choice }), legacyConnectionId, sourceReference: sourceLease.sourceReference, accountScope: sourceLease.accountScope, env, assertCurrent })
}
