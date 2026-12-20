import type { CodevalancheSession } from "../../../../lib/codevalanche/session/useCodevalancheSession.ts"
import {
  normalizeCodevalancheDesktopProfileSettings,
  resolveCodevalancheDesktopAccountProfile,
  type CodevalancheDesktopProfileSettings,
} from "../../../../lib/desktop/codevalancheDesktopSettings.ts"
import { translateCodevalancheSettings as settingsT } from "../../../../lib/localization/codevalancheSettingsLocalization.ts"

export function buildCodevalancheDesktopProfileDraft(
  profile: CodevalancheDesktopProfileSettings | null,
  session: CodevalancheSession | null,
  isSessionLoading = false,
): CodevalancheDesktopProfileSettings {
  const normalized = normalizeCodevalancheDesktopProfileSettings(profile)
  if (isSessionLoading) {
    return normalizeCodevalancheDesktopProfileSettings({
      ...normalized,
      fullName: "",
      avatarInitials: "",
      avatarImageDataUrl: "",
    })
  }
  const account = session ? resolveCodevalancheDesktopAccountProfile(normalized, session) : null
  const subjectHasIdentity = Boolean(
    (session?.displayName || "").trim() || (session?.email || "").trim(),
  )
  const storedAccount = session
    ? normalized.accountProfiles?.[JSON.stringify([session.tenantId.trim(), session.userId.trim()])]
      ?? normalized.accountProfiles?.[`${session.tenantId.trim()}/${session.userId.trim()}`]
    : null
  const useGuestIdentity = !normalized.fullName
    && !subjectHasIdentity
    && !storedAccount?.displayName
  const fullName = useGuestIdentity ? settingsT("settings.profile.guest") : account?.displayName || normalized.fullName || ""
  const avatarInitials = buildCodevalancheDesktopAvatarInitials(
    fullName || session?.email || "U",
  )

  return normalizeCodevalancheDesktopProfileDraft({
    ...normalized,
    fullName,
    avatarInitials,
    avatarImageDataUrl: account ? account.avatarImageDataUrl : normalized.avatarImageDataUrl,
  }, session)
}

export function normalizeCodevalancheDesktopProfileDraft(
  input: unknown,
  session: CodevalancheSession | null,
): CodevalancheDesktopProfileSettings {
  const normalized = normalizeCodevalancheDesktopProfileSettings(input)
  if (!session || !input || typeof input !== "object" || Array.isArray(input)) return normalized
  const remoteAvatar = normalizeSafeRemoteAvatar(
    (input as { avatarImageDataUrl?: unknown }).avatarImageDataUrl,
  )
  return remoteAvatar ? { ...normalized, avatarImageDataUrl: remoteAvatar } : normalized
}

export function buildCodevalancheDesktopAvatarInitials(value: string): string {
  const words = value.trim().split(/[\s._-]+/).filter(Boolean)
  const initials = words.length > 1
    ? `${words[0]![0] || ""}${words[1]![0] || ""}`
    : value.trim().slice(0, 2)
  return normalizeCodevalancheDesktopProfileSettings({ avatarInitials: initials }).avatarInitials || "U"
}

export function serializeCodevalancheDesktopProfileDraft(
  profile: CodevalancheDesktopProfileSettings,
  session: CodevalancheSession | null,
): string {
  const normalized = normalizeCodevalancheDesktopProfileDraft(profile, session)
  return JSON.stringify({
    subject: session ? [session.tenantId, session.userId] : null,
    fullName: normalized.fullName,
    handle: normalized.handle,
    avatarInitials: normalized.avatarInitials,
    avatarImageDataUrl: normalized.avatarImageDataUrl,
    avatarColorToken: normalized.avatarColorToken,
    avatarUsesInitials: normalized.avatarUsesInitials,
  })
}

function normalizeSafeRemoteAvatar(value: unknown): string {
  if (typeof value !== "string" || value.length > 2_048) return ""
  try {
    const url = new URL(value.trim())
    return url.protocol === "https:" && !url.username && !url.password ? url.toString() : ""
  } catch {
    return ""
  }
}
