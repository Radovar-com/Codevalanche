import { createHash } from "node:crypto"
import { CodevalancheConfiguredConnectionVerificationSchema } from "../ai/codevalancheConfiguredConnections.ts"
import type { CodevalancheDesktopProviderCatalogScopedObservations, CodevalancheDesktopProviderCatalogExplicitScope } from "./codevalancheDesktopProviderCatalogScopedObservations.ts"
import { configuredAuthenticationSourceKey,
  type CodevalancheConfiguredAuthenticationPrivateSource, type CodevalancheConfiguredAuthenticationTarget } from "./codevalancheDesktopConfiguredAuthenticationSource.ts"
export type { CodevalancheConfiguredAuthenticationTarget, CodevalancheConfiguredAuthenticationPrivateSource } from "./codevalancheDesktopConfiguredAuthenticationSource.ts"

const hash = (value: string) => createHash("sha256").update(value).digest("hex")
const AUTH_FRESH_MS = 60_000
export type CodevalancheConfiguredAuthenticationEvidence = {
  verification: import("zod").infer<typeof CodevalancheConfiguredConnectionVerificationSchema>
  freshness: "current" | "stale"
}
function descriptor(target: CodevalancheConfiguredAuthenticationTarget, source: CodevalancheConfiguredAuthenticationPrivateSource | null) {
  const provider = target.kind === "managed_profile" ? target.harnessId === "codex" ? "codex" : "anthropic-cli"
    : target.slot === "codex-primary" ? "codex" : "anthropic-cli"
  if (!source || source.connectionId !== target.configuredConnectionId || source.sourceKey !== configuredAuthenticationSourceKey(target)
    || source.providerId !== provider || !Number.isSafeInteger(source.policyRevision) || source.policyRevision < 0) return null
  const explicitScope: CodevalancheDesktopProviderCatalogExplicitScope = {
    connectionId: target.configuredConnectionId, configRevision: null, credentialRef: null, activationId: null,
    storeEpoch: "configured-auth-" + hash(source.environmentId).slice(0, 24),
    runtimeRevision: "native-auth-" + hash(source.fingerprint ?? "absent"),
    policyId: "managed-connection-new-runs@1", policyRevision: source.policyRevision,
    context: { routeId: provider === "codex" ? "codex-native-account" : "claude-native-account", methodId: "official_login",
      environmentId: source.environmentId, accountId: source.subject ? hash(source.subject) : null, selectionId: null, scopeId: "desktop-global" },
  }
  return { providerId: provider, explicitScope, authorityGeneration: hash(JSON.stringify(explicitScope)) }
}

/** Evidence lives in the existing scoped resource; this wrapper owns no catalog or credential store. */
export function createCodevalancheDesktopConfiguredAuthenticationObserver<T>(options: {
  resource: CodevalancheDesktopProviderCatalogScopedObservations<T>
  readSource: (target: CodevalancheConfiguredAuthenticationTarget, env: Record<string, string | undefined>) => CodevalancheConfiguredAuthenticationPrivateSource | null
  now?: () => number
}) {
  let nextTicket = 0
  const now = options.now ?? Date.now
  const describe = (target: CodevalancheConfiguredAuthenticationTarget, env: Record<string, string | undefined>) => descriptor(target, options.readSource(target, env))
  const evidence = (target: CodevalancheConfiguredAuthenticationTarget, env: Record<string, string | undefined>): CodevalancheConfiguredAuthenticationEvidence | null => {
    if (!options.resource.scopedSnapshot().some(entry => entry.explicitScope.connectionId === target.configuredConnectionId && entry.verification.facet === "authentication")) return null
    const scope = describe(target, env)
    if (!scope) return null
    const entry = options.resource.readScoped(scope)
    if (entry.verification.facet !== "authentication" || entry.verification.state === "untested") return null
    const parsed = CodevalancheConfiguredConnectionVerificationSchema.safeParse({
      descriptiveVerificationContext: entry.descriptiveVerificationContext, receipt: entry.verification,
    })
    if (!parsed.success) return null
    const at = entry.verification.observedAtMs
    return { verification: parsed.data, freshness: at !== null && at <= now() && at + AUTH_FRESH_MS > now() ? "current" : "stale" }
  }
  const observe = async (input: {
    target: CodevalancheConfiguredAuthenticationTarget
    env: Record<string, string | undefined>
    expectedManagedRevision?: number
    signal?: AbortSignal
    probe: () => Promise<boolean>
  }): Promise<boolean> => {
    const env = Object.freeze({ ...input.env })
    const target = Object.freeze({ ...input.target })
    const probe = input.probe
    const signal = input.signal
    if (signal?.aborted) return false
    const first = options.readSource(target, env)
    const scope = descriptor(target, first)
    if (!first || !scope || input.expectedManagedRevision !== undefined && first.managedRevision !== input.expectedManagedRevision) return false
    nextTicket = Math.max(nextTicket, ...options.resource.scopedSnapshot().map(entry => entry.descriptiveVerificationContext.observationGeneration)) + 1
    if (!Number.isSafeInteger(nextTicket)) return false
    const ticket = nextTicket
    let verified = false
    await options.resource.resolveScoped({
      ...scope, ticket, refresh: true, budgetMs: 0, facetOnly: true,
      verification: { intent: "verify", facet: "authentication", potentiallyBillable: false, effects: ["network"] },
      produce: async () => {
        const before = options.readSource(target, env)
        if (JSON.stringify(descriptor(target, before)) !== JSON.stringify(scope)) return { status: "facet_only", verificationOutcome: "inconclusive" }
        let official: boolean
        try { official = await probe() === true } catch { return { status: "facet_only", verificationOutcome: "inconclusive" } }
        if (signal?.aborted) return { status: "facet_only", verificationOutcome: "inconclusive" }
        const after = options.readSource(target, env)
        const unchanged = JSON.stringify(descriptor(target, after)) === JSON.stringify(scope)
        verified = official && unchanged && before?.credentialPresent === true && after?.credentialPresent === true
          && Boolean(before.fingerprint && before.subject && after.fingerprint && after.subject)
        return { status: "facet_only", verificationOutcome: !unchanged ? "inconclusive" : verified ? "verified" : official ? "inconclusive" : "failed" }
      },
    })
    await options.resource.settledScoped(scope)
    const current = describe(target, env)
    const receipt = options.resource.readScoped(scope)
    return verified && JSON.stringify(current) === JSON.stringify(scope)
      && receipt.descriptiveVerificationContext.observationGeneration === ticket && receipt.verification.state === "verified"
  }
  return { describe, evidence, observe }
}
