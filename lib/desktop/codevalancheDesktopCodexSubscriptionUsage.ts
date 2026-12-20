import path from "node:path"

import { listCodevalancheDesktopCodexAccountProfiles, readCodevalancheDesktopCodexDefaultConnectionId } from "./codevalancheDesktopCodexAccountProfiles.ts"
import { resolveCodevalancheDesktopCodexHome } from "./codevalancheDesktopCodexHome.ts"
import { readCodevalancheDesktopCodexCliRunCredentialFingerprint } from "./codevalancheDesktopCodexCliRunRefusal.ts"
import {
  fingerprintCodevalancheDesktopUsageCredential,
  writeCodevalancheDesktopProviderUsage,
  type CodevalancheDesktopProviderUsage,
} from "./codevalancheDesktopUsageStore.ts"

/** The sign-in captured by run admission, before the app-server starts. */
export type CodevalancheCodexSubscriptionUsageScope = {
  readonly codexHome: string
  readonly credentialFingerprint: string | null
}

type CodexSubscriptionUsagePatch = Partial<Omit<
  CodevalancheDesktopProviderUsage,
  "providerId" | "updatedAt" | "credentialFingerprint" | "connectionId"
>>

/**
 * Publishes a run's quota or token observation only under its captured sign-in.
 * A named profile never updates the provider-keyed default row. A rotated or
 * removed credential cannot publish a late app-server notification.
 */
export function writeCodevalancheDesktopCodexSubscriptionUsage(input: {
  readonly scope: CodevalancheCodexSubscriptionUsageScope | null
  readonly connectionId: string | null
  readonly env: Record<string, string | undefined>
  readonly patch: CodexSubscriptionUsagePatch
  readonly clearLimitStatus?: boolean
}): boolean {
  const scope = input.scope
  if (!scope?.credentialFingerprint
    || readCodevalancheDesktopCodexCliRunCredentialFingerprint(scope.codexHome) !== scope.credentialFingerprint) return false
  const usageFingerprint = fingerprintCodevalancheDesktopUsageCredential(scope.credentialFingerprint)
  if (!usageFingerprint) return false

  const defaultHome = resolveCodevalancheDesktopCodexHome(input.env)
  const isDefault = sameHome(scope.codexHome, defaultHome)
  if (!isDefault && !listCodevalancheDesktopCodexAccountProfiles(input.env)
    .some((profile) => profile.connectionId === input.connectionId && sameHome(profile.home, scope.codexHome))) return false
  if (isDefault && input.connectionId && listCodevalancheDesktopCodexAccountProfiles(input.env)
    .some((profile) => profile.connectionId === input.connectionId)
    && readCodevalancheDesktopCodexDefaultConnectionId({ ...input.env, CODEX_HOME: defaultHome }) !== input.connectionId) return false

  const patch = { ...input.patch, credentialFingerprint: usageFingerprint }
  if (isDefault) {
    // Both keys share one locked publication; a late write failure cannot
    // leave admission and presentation describing different observations.
    writeCodevalancheDesktopProviderUsage("codex", { ...patch, connectionId: input.connectionId }, input.env,
      { clearProviderConnectionId: true, clearLimitStatus: input.clearLimitStatus })
  } else {
    writeCodevalancheDesktopProviderUsage("codex", { ...patch, connectionId: input.connectionId }, input.env,
      { connectionRowOnly: true, clearLimitStatus: input.clearLimitStatus })
  }
  return true
}

function sameHome(left: string, right: string): boolean {
  const normalize = (value: string) => {
    const resolved = path.resolve(value)
    return process.platform === "win32" ? resolved.toLowerCase() : resolved
  }
  return normalize(left) === normalize(right)
}
