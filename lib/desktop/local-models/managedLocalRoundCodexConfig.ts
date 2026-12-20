import type { ManagedLocalRoundRequestAuthority } from "./managedLocalRoundLease.ts"
import { MANAGED_LOCAL_INSTANCE_HEADER, MANAGED_LOCAL_RUN_HEADER, type ManagedLocalInstanceBinding } from "./codexCliManagedLocalInstance.ts"
import { redactExternalAgentText } from "../../agent/codevalancheAgentExternalAgentRunHelpers.ts"

export const MANAGED_ROUND_CONTRACT_HEADER = "X-Codevalanche-Round-Contract"
const MANAGED_ROUND_ACQUISITION_HEADER = "X-Codevalanche-Round-Acquisition-Id"
const MANAGED_ROUND_TOKEN_HEADER = "X-Codevalanche-Round-Lease-Token"
export type ManagedRoundNativeThreadConfig = Readonly<Record<string, unknown>>

export function captureManagedRoundRequestAuthority(value: ManagedLocalRoundRequestAuthority, expected: {
  binding?: ManagedLocalInstanceBinding; roundId?: string; modelTag: string
}): ManagedLocalRoundRequestAuthority {
  const binding = Object.freeze({ ...value.binding })
  const captured = Object.freeze({ contract: value.contract, acquisitionId: value.acquisitionId, leaseToken: value.leaseToken,
    roundId: value.roundId, modelTag: value.modelTag, binding })
  if (captured.contract !== "v1" || !/^[a-f0-9-]{36}$/iu.test(captured.acquisitionId)
    || !/^[\x21-\x7e]{1,4096}$/u.test(captured.leaseToken) || captured.roundId !== expected.roundId || captured.modelTag !== expected.modelTag
    || !expected.binding || binding.engineGeneration !== expected.binding.engineGeneration || binding.modelGeneration !== expected.binding.modelGeneration
    || binding.planVersion !== expected.binding.planVersion || binding.contextWindowTokens !== expected.binding.contextWindowTokens) throw new Error("local_round_request_authority_mismatch")
  return captured
}

/** The pin's native request config overrides are operation-local. They are
 * never environment variables, argv overrides, or a shared config-file token. */
export function buildManagedRoundNativeThreadConfig(providerId: string, headers: Readonly<Record<string, string>>, authority: ManagedLocalRoundRequestAuthority): ManagedRoundNativeThreadConfig {
  return Object.freeze({ model_provider: providerId, [`model_providers.${providerId}.http_headers`]: Object.freeze({ ...headers,
    [MANAGED_ROUND_CONTRACT_HEADER]: "v1", [MANAGED_ROUND_ACQUISITION_HEADER]: authority.acquisitionId, [MANAGED_ROUND_TOKEN_HEADER]: authority.leaseToken }) })
}

export function managedRoundCodexThreadParameters(input: {
  authority: ManagedLocalRoundRequestAuthority | undefined; config: ManagedRoundNativeThreadConfig | undefined; providerId: string
}): { config?: ManagedRoundNativeThreadConfig; modelProvider?: string } {
  if (!input.authority) return {}
  const headers = input.config?.[`model_providers.${input.providerId}.http_headers`] as Record<string, unknown> | undefined
  // The WHOLE request scope (L4.md:73): the instance binding and run id beside
  // the Round must be the held Round's own, not only its nonce and token.
  if (input.config?.model_provider !== input.providerId || headers?.[MANAGED_ROUND_CONTRACT_HEADER] !== "v1"
    || headers[MANAGED_ROUND_ACQUISITION_HEADER] !== input.authority.acquisitionId || headers[MANAGED_ROUND_TOKEN_HEADER] !== input.authority.leaseToken
    || !sameRoundBinding(headers[MANAGED_LOCAL_INSTANCE_HEADER], input.authority.binding) || headers[MANAGED_LOCAL_RUN_HEADER] !== input.authority.roundId) throw new Error("local_round_native_config_required")
  return { modelProvider: input.providerId, config: input.config }
}

const BINDING_FIELDS = ["engineGeneration", "modelGeneration", "planVersion", "contextWindowTokens"] as const
function sameRoundBinding(header: unknown, binding: ManagedLocalInstanceBinding): boolean {
  if (typeof header !== "string") return false
  let row: unknown
  try { row = JSON.parse(header) } catch { return false }
  if (!row || typeof row !== "object" || Array.isArray(row)) return false
  const fields = row as Record<string, unknown>
  return Object.keys(fields).length === BINDING_FIELDS.length && BINDING_FIELDS.every(field => fields[field] === binding[field])
}

/** One Codex operation's Round (L4/S20): the frozen authority of the lease it
 * holds, its per-operation secrets for redaction, and the native thread config
 * bound after the home is written. Start, resume and fork read the same one. */
export type ManagedRoundCodexOperation = { authority?: ManagedLocalRoundRequestAuthority; config?: ManagedRoundNativeThreadConfig; readonly secrets: string[] }

export function createManagedRoundCodexOperation(apiKey: string | null | undefined): ManagedRoundCodexOperation {
  return { secrets: apiKey ? [apiKey] : [] }
}

/** A held lease (instance binding + transport) MUST carry its request authority:
 * missing authority is a refusal, never a silent legacy run. */
export function claimManagedRoundForCodexHome(operation: ManagedRoundCodexOperation,
  preparation: { readonly binding?: unknown; readonly roundRequestAuthority?: ManagedLocalRoundRequestAuthority } | null | undefined,
  transport: unknown): { roundRequestAuthority?: ManagedLocalRoundRequestAuthority } {
  if (!preparation?.binding || !transport) return {}
  const authority = preparation.roundRequestAuthority
  if (!authority) throw new Error("local_round_request_authority_required")
  operation.authority = authority
  if (!operation.secrets.includes(authority.leaseToken)) operation.secrets.push(authority.leaseToken)
  return { roundRequestAuthority: authority }
}

/** Review F4: the operation's diagnostic redaction. The admission's own credential
 * closure runs unchanged, then every per-operation secret (the held Round's lease
 * token) is masked with the same known-secret rule, read when the text is masked. */
export function redactManagedRoundCodexText(operation: ManagedRoundCodexOperation, redactAdmitted: (text: string) => string): (text: string) => string {
  return text => redactExternalAgentText(redactAdmitted(text), operation.secrets)
}

/** Binds the home's per-operation native config; a held Round without it refuses. */
export function bindManagedRoundCodexThreadConfig(operation: ManagedRoundCodexOperation, nativeThreadConfig: ManagedRoundNativeThreadConfig | undefined, providerId: string): void {
  operation.config = managedRoundCodexThreadParameters({ authority: operation.authority, config: nativeThreadConfig, providerId }).config
}
