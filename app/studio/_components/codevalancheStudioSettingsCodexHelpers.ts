import type { CodexCommandDisplay } from "../../../lib/generated/contracts/cli-account-display.ts"
import { describeCodevalancheProviderReadiness, type settingsClient } from "../../../lib/desktop/settings/index.ts"
import { translateCodevalancheStudio as studioT } from "../../../lib/localization/codevalancheStudioLocalization.ts"
import { CodevalancheStudioError } from "./codevalancheStudioErrors.ts"
import type { CodevalancheDesktopCodexAuthAction } from "@/app/studio/settings/_components/CodevalancheDesktopSettingsPanel"
import { resolveCodevalancheDesktopProviderActivation } from "../../../lib/desktop/codevalancheDesktopSettings.ts"
import {
  hasCodevalancheDesktopSubscriptionRuntimeAuthentication,
  type CodevalancheDesktopSubscriptionActivationIntent,
} from "../../../lib/desktop/codevalancheDesktopSubscriptionActivation.ts"

export function getCodevalancheDesktopCodexAuthApiAction(action: CodevalancheDesktopCodexAuthAction): string {
  if (action === "codex_enable") {
    throw new CodevalancheStudioError("codex_enable_has_no_auth_api_action")
  }
  if (action === "codex_device_login") return "device_login"
  if (action === "codex_switch_account") return "switch_account"
  if (action === "codex_logout") return "logout"
  if (action === "codex_refresh") return "refresh"
  return "login"
}

export function shouldPollCodevalancheDesktopCodexAuthAction(action: CodevalancheDesktopCodexAuthAction): boolean {
  return action === "codex_login"
    || action === "codex_device_login"
    || action === "codex_switch_account"
}

export function shouldOpenCodevalancheDesktopCodexAuthWindow(action: CodevalancheDesktopCodexAuthAction): boolean {
  return action === "codex_login"
    || action === "codex_device_login"
    || action === "codex_switch_account"
}

export function codexDeviceChallenge(payload: { authUrl?: unknown; userCode?: unknown }) {
  if (payload.authUrl !== "https://auth.openai.com/codex/device"
    || typeof payload.userCode !== "string"
    || !/^[A-Z0-9]{4}-[A-Z0-9]{4,5}$/.test(payload.userCode)) return null
  return { url: payload.authUrl, code: payload.userCode }
}

export function resolveCodevalancheDesktopCodexActivationIntent(
  action: CodevalancheDesktopCodexAuthAction,
  receipt?: Partial<Pick<CodexCommandDisplay, "ok" | "error">> & {
    auth?: Partial<Pick<NonNullable<CodexCommandDisplay["auth"]>, "providerId" | "status" | "authenticated">> | null
  } | null,
): CodevalancheDesktopSubscriptionActivationIntent | null {
  if (action === "codex_logout") {
    // A verified sign-out belongs to the primary account. Keep the shared route for its peers.
    const auth = receipt?.auth
    return receipt?.ok === true && receipt.error === null && auth?.providerId === "codex"
      && auth.status === "not_signed_in" && auth.authenticated === false ? null : "logout"
  }
  if (action === "codex_enable") return "authenticated_login"
  if (shouldPollCodevalancheDesktopCodexAuthAction(action)) return "authenticated_login"
  // Passive refreshes preserve the user's explicit provider toggle.
  return null
}

export type CodevalancheDesktopCodexConnectionState =
  | "not_authenticated"
  | "authenticated_disabled"
  | "ready"
  | "enabled_unavailable"

export function resolveCodevalancheDesktopCodexConnectionState(input: {
  enabled: boolean
  status: string
  authModeLabel: string | null
}): CodevalancheDesktopCodexConnectionState {
  const runtimeAuthenticated = input.status !== "not_signed_in" && input.authModeLabel !== null
  if (!runtimeAuthenticated) return "not_authenticated"
  if (!input.enabled) return "authenticated_disabled"
  return input.status === "ready" ? "ready" : "enabled_unavailable"
}

export function isCodevalancheDesktopCodexRuntimeAuthenticated(result: settingsClient.CodevalancheDesktopSettingsClientResult): boolean {
  return hasCodevalancheDesktopSubscriptionRuntimeAuthentication({
    settingsAuthorityAvailable: result.ok && result.error === null,
    providerId: "codex",
    providerReadiness: result.providerReadiness,
  })
}

export function isCodevalancheDesktopCodexProviderReady(result: settingsClient.CodevalancheDesktopSettingsClientResult): boolean {
  return result.providerReadiness.some((provider) => provider.providerId === "codex" && provider.status === "ready")
}

export function isCodevalancheDesktopCodexProviderEnabled(result: settingsClient.CodevalancheDesktopSettingsClientResult): boolean {
  const provider = result.settings.providers.find((entry) => entry.providerId === "codex")
  return provider ? resolveCodevalancheDesktopProviderActivation(provider) !== "disabled" : false
}

export function buildCodevalancheDesktopCodexActivationFailure(
  result: settingsClient.CodevalancheDesktopSettingsClientResult,
  error: string,
): settingsClient.CodevalancheDesktopSettingsClientResult {
  return {
    ...result,
    ok: false,
    writable: false,
    error,
  }
}

export function formatCodevalancheDesktopCodexAuthenticatedButUnavailableNotice(
  result: settingsClient.CodevalancheDesktopSettingsClientResult,
): string {
  const readiness = result.providerReadiness.find((provider) => provider.providerId === "codex")
  if (readiness?.status === "mode_excluded") {
    return studioT("studio.codex.modeExcluded")
  }
  return readiness
    ? studioT("studio.codex.notReadyDetail", { detail: describeCodevalancheProviderReadiness(readiness) })
    : studioT("studio.codex.notReady")
}
