export type CodevalancheDesktopSubscriptionActivationIntent =
  | "authenticated_login"
  | "logout"
  | "passive_refresh"

export type CodevalancheDesktopSubscriptionActivationDecision =
  | { readonly kind: "enable" }
  | { readonly kind: "disable" }
  | { readonly kind: "preserve"; readonly reason: "passive_refresh" | "runtime_not_authenticated" }

export type CodevalancheDesktopSubscriptionRuntimeEvidence = {
  readonly providerId: string
  readonly status: string
  readonly authMode?: "chatgpt" | "api_key" | "unknown" | null
}

/**
 * Pure authority decision shared by the Codex and Claude subscription UIs.
 * Signed in means active: any observation of an authenticated runtime enables
 * execution, so a stale disabled toggle heals itself the moment Settings sees
 * the session. Logout always requests an execution-disable even if the
 * upstream CLI sign-out later reports an error; observing a signed-out
 * runtime preserves whatever the toggle already says.
 */
export function resolveCodevalancheDesktopSubscriptionActivation(input: {
  readonly intent: CodevalancheDesktopSubscriptionActivationIntent
  readonly runtimeAuthenticated: boolean
}): CodevalancheDesktopSubscriptionActivationDecision {
  if (input.intent === "logout") return { kind: "disable" }
  // Owner decision 2026-08-26: there is no "signed in but turned off" state.
  // A verified CLI session IS the user's intent to use the provider, so even a
  // passive observation of an authenticated runtime re-enables execution; the
  // only way out is Disconnect. An unauthenticated passive read still
  // preserves — observation never disables anything.
  if (input.runtimeAuthenticated) return { kind: "enable" }
  return {
    kind: "preserve",
    reason: input.intent === "passive_refresh" ? "passive_refresh" : "runtime_not_authenticated",
  }
}

export function resolveCodevalancheDesktopSubscriptionSettingsMutation(input: {
  readonly activation: CodevalancheDesktopSubscriptionActivationDecision
  readonly settingsAuthorityAvailable: boolean
  readonly currentlyEnabled: boolean
  readonly currentActivation?: "auto" | "enabled" | "disabled"
}) {
  if (input.activation.kind === "preserve") return input.activation
  if (!input.settingsAuthorityAvailable) {
    return { kind: "blocked" as const, reason: "settings_unavailable" as const }
  }
  const enabled = input.activation.kind === "enable"
  const activation = enabled ? "enabled" as const : "disabled" as const
  if (input.currentlyEnabled === enabled && input.currentActivation === activation) {
    return { kind: "preserve" as const, reason: "already_persisted" as const }
  }
  return { kind: "persist" as const, enabled, activation }
}

/**
 * A disabled Settings row may still carry runtime account evidence after the
 * user completes OAuth. That evidence is deliberately separate from readiness:
 * it is sufficient to authorize persisting `enabled: true`, but never to claim
 * the provider is runnable until the post-save readiness result says `ready`.
 */
export function hasCodevalancheDesktopSubscriptionRuntimeAuthentication(input: {
  readonly settingsAuthorityAvailable: boolean
  readonly providerId: string
  readonly providerReadiness: readonly CodevalancheDesktopSubscriptionRuntimeEvidence[]
}): boolean {
  if (!input.settingsAuthorityAvailable) return false
  const provider = input.providerReadiness.find((entry) => entry.providerId === input.providerId)
  if (!provider?.authMode || provider.status === "not_signed_in") return false
  return true
}
