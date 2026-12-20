import { codevalancheRouteFetch } from "../../../lib/client-runtime/codevalancheRouteRequest.ts"
import { translateCodevalancheStudio as studioT } from "../../../lib/localization/codevalancheStudioLocalization.ts"
import type { CodevalancheSession } from "../../../lib/codevalanche/session/useCodevalancheSession.ts"
import { normalizeCodevalancheAvatarInitials } from "../../../lib/ui/codevalancheAvatarInitials.ts"
import { isCodevalancheRealAccountSession } from "../../../lib/codevalanche/session/codevalancheAccountSession.ts"
import {
  normalizeCodevalancheDesktopProfileSettings,
  resolveCodevalancheDesktopAccountProfile,
  type CodevalancheDesktopProfileSettings,
} from "../../../lib/desktop/codevalancheDesktopSettings.ts"
import {
  fetchCodevalancheDesktopSettings,
  type CodevalancheDesktopSettingsFetch,
} from "../../../lib/desktop/settings/codevalancheDesktopSettingsClient.ts"

export type CodevalancheStudioAccountSettings = CodevalancheDesktopProfileSettings

export type CodevalancheStudioAccountDisplay = {
  readonly name: string
  readonly detail: string
  readonly initials: string
  readonly avatarUrl: string
  readonly isSignedIn: boolean
}

export async function fetchCodevalancheStudioAccountSettings(
  fetchImpl: CodevalancheDesktopSettingsFetch = codevalancheRouteFetch,
): Promise<CodevalancheStudioAccountSettings | null> {
  const result = await fetchCodevalancheDesktopSettings(fetchImpl)
  return normalizeCodevalancheDesktopProfileSettings(result.settings.profile)
}

export function buildCodevalancheStudioAccountDisplay(input: {
  readonly session: (Pick<CodevalancheSession, "tenantId" | "userId" | "displayName" | "email" | "avatarUrl">
    & Partial<Pick<CodevalancheSession, "authProvider" | "identitySource" | "identityAdapter">>) | null
  readonly settings: CodevalancheStudioAccountSettings | null
}): CodevalancheStudioAccountDisplay {
  const settings = input.settings ? normalizeCodevalancheDesktopProfileSettings(input.settings) : null
  const sessionName = cleanAccountText(input.session?.displayName)
  const sessionEmail = cleanAccountText(input.session?.email)
  if (input.session && isCodevalancheRealAccountSession(input.session)) {
    const accountProfile = resolveCodevalancheDesktopAccountProfile(settings, input.session)
    return {
      name: accountProfile.displayName,
      detail: sessionEmail && sessionEmail !== accountProfile.displayName ? sessionEmail : studioT("studio.account.codevalancheAccount"),
      initials: buildCodevalancheStudioAccountInitials(accountProfile.avatarInitials || accountProfile.displayName),
      avatarUrl: accountProfile.avatarImageDataUrl,
      isSignedIn: true,
    }
  }
  if (input.session) {
    return { name: studioT("studio.account.guest"), detail: studioT("studio.account.guestMode"), initials: "G", avatarUrl: "", isSignedIn: false }
  }
  const configuredName = cleanAccountText(settings?.fullName)
  const name = configuredName || sessionName || sessionEmail || "Codevalanche"
  const detail = sessionEmail && sessionEmail !== name ? sessionEmail : studioT("studio.account.codevalancheAccount")
  const initialsSeed = settings?.avatarInitials || name || sessionEmail
  return {
    name,
    detail,
    initials: buildCodevalancheStudioAccountInitials(initialsSeed),
    avatarUrl: settings?.avatarImageDataUrl || "",
    isSignedIn: false,
  }
}

function cleanAccountText(value: string | null | undefined): string {
  return typeof value === "string" ? value.trim() : ""
}

function buildCodevalancheStudioAccountInitials(value: string): string {
  const compact = value.includes("@") ? value.split("@")[0] || value : value
  const words = compact
    .replace(/[_\-+.]+/g, " ")
    .split(/\s+/)
    .map((part) => part.normalize("NFC").replace(/[^\p{L}\p{N}\p{M}]/gu, ""))
    .filter(Boolean)
  const initials = words.length >= 2
    ? normalizeCodevalancheAvatarInitials(words[0], 1) + normalizeCodevalancheAvatarInitials(words[1], 1)
    : normalizeCodevalancheAvatarInitials(words[0] || "U", 2)
  return initials || "U"
}
