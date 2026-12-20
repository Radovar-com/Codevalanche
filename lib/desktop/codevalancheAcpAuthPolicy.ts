import { codevalancheDedicatedAcpArtifactAllowed } from "./codevalancheDedicatedAcpAgent.ts"

/** The Google account sign-in method of `agy acp`. */
export const CODEVALANCHE_ANTIGRAVITY_SIGN_IN = "oauth-personal"
/** Shipped method policy. Unknown IDs never become sign-in actions by their label or registry description. */
export type CodevalancheAcpAuthenticationMethodObservation = { id: string; type?: string | null }
/** Existing chat-key families only; speech/custody-only rows are not agent providers. */
export const CODEVALANCHE_ACP_API_KEY_PROVIDERS = ["anthropic", "openai", "gemini", "deepseek", "grok", "zai", "moonshot", "meta"] as const
/** Options offered by the implemented ACP route, shared by UI and server. */
export function codevalancheAcpOptionsMatchModes(options: Readonly<Record<string, unknown>>, modes: readonly { id: string }[]): boolean {
  return Object.keys(options).every(key => key === "modeId") && (options.modeId === undefined
    || typeof options.modeId === "string" && modes.some(mode => mode.id === options.modeId))
}
/** Downloaded registry binaries need publisher integrity; package-manager receipts are separate. */
export function codevalancheAcpInstalledArtifactAllowed(agentId: string, installation: Record<string, unknown> | null): boolean {
  if (agentId.startsWith("dedicated:")) return codevalancheDedicatedAcpArtifactAllowed(agentId, installation)
  return !agentId.startsWith("registry:") || installation?.integrity === "verified_publisher_checksum"
    || installation?.distribution === "npx" || installation?.distribution === "uvx"
}
export function codevalancheAcpAllowedAuthenticationMethods(agentId: string, reported?: readonly CodevalancheAcpAuthenticationMethodObservation[]): readonly string[] {
  if (agentId === "dedicated:kimi-code") return !reported || reported.some(method => method.id === "login" && method.type === "terminal") ? ["login"] : []
  // `agy acp`'s Google account sign-in; its API-key methods stay with the key connections.
  if (agentId === "dedicated:antigravity") return !reported || reported.some(method => method.id === CODEVALANCHE_ANTIGRAVITY_SIGN_IN
    && (method.type === undefined || method.type === "agent")) ? [CODEVALANCHE_ANTIGRAVITY_SIGN_IN] : []
  if (agentId === "dedicated:opencode") return [...new Set((reported ?? []).filter(method =>
    /^opencode:oauth:(?:openai|github-copilot):(?:[0-9]|[12][0-9]|3[01])$/u.test(method.id)
    && (method.type === undefined || method.type === "oauth")).map(method => method.id))]
  const allowed = agentId === "registry:sigit" ? ["sigit"] : agentId === "dedicated:grok-build" ? ["grok.com"] : []
  return reported ? allowed.filter(id => reported.some(method => method.id === id && (method.type === undefined || method.type === "agent"))) : allowed
}

/** Initialize qualifies protocol only. Every advertised login needs its own completed authentication flow. */
export function codevalancheAcpAuthenticationNotRequired(agentId: string, reported: readonly CodevalancheAcpAuthenticationMethodObservation[]): boolean {
  return reported.length === 0 || agentId === "registry:crow-cli" && reported.every(method => method.id === "none" && (method.type === undefined || method.type === "agent"))
}

/** A completed login belongs to this agent/profile; fresh protocol metadata must still permit its method. */
export function codevalancheAcpAuthenticationPermitted(agentId: string, reported: readonly CodevalancheAcpAuthenticationMethodObservation[], authenticatedMethodId?: string, credentialProviderId?: string): boolean {
  if (agentId === "dedicated:grok-build" && credentialProviderId === "grok") return authenticatedMethodId === "xai.api_key"
    && reported.some(method => method.id === "xai.api_key" && (method.type === undefined || method.type === "agent"))
  return codevalancheAcpAuthenticationNotRequired(agentId, reported)
    || Boolean(authenticatedMethodId && codevalancheAcpAllowedAuthenticationMethods(agentId, reported).includes(authenticatedMethodId))
}
