import { isCodevalancheAccountTenantId } from "../../codevalanche/accounts/accountTenantIdentity.ts"
import { normalizeCodevalancheAvatarInitials } from "../../ui/codevalancheAvatarInitials.ts"

/** Local user identity preferences. */
export type CodevalancheDesktopProfileSettings = {
  /** Display name shown in Settings. */
  readonly fullName: string
  /** Local guest handle; account handles remain subject-scoped below. */
  readonly handle?: string
  /** Short editable avatar label shown in the app. */
  readonly avatarInitials: string
  /** Optional locally stored avatar image data URL. */
  readonly avatarImageDataUrl: string
  /** Local guest avatar presentation fields used by the Profile editor. */
  readonly avatarColorToken?: string
  readonly avatarUsesInitials?: boolean
  /**
   * Identity presentation overrides keyed by the authenticated tenant/subject.
   * Legacy top-level fields intentionally remain for local/signed-out use.
   */
  readonly accountProfiles?: Readonly<Record<string, CodevalancheDesktopAccountProfileSettings>>
  /**
   * What to do with Guest's projects when a real account signs in on this
   * device: `ask` offers them once per login, `always` adopts them without
   * asking, `never` keeps the profiles apart silently. Optional in the type
   * like `handle`, so a stored document written before it existed still
   * satisfies the shape; normalization always fills it in.
   */
  readonly guestAdoptionPolicy?: CodevalancheDesktopGuestAdoptionPolicy
}
export const CODEVALANCHE_DESKTOP_GUEST_ADOPTION_POLICIES = ["ask", "always", "never"] as const
export type CodevalancheDesktopGuestAdoptionPolicy = (typeof CODEVALANCHE_DESKTOP_GUEST_ADOPTION_POLICIES)[number]
export type CodevalancheDesktopAccountProfileSettings = {
  readonly displayName: string
  readonly preferredName: string
  readonly handle: string
  readonly avatarInitials: string
  readonly avatarImageDataUrl: string
  readonly avatarColorToken: string
  readonly avatarUsesInitials?: boolean
}
type CodevalancheDesktopProfileOwnerSession = {
  readonly tenantId: string
  readonly userId: string
  /** The account's own ids, for one whose session opens Guest's local projects. */
  readonly accountTenantId?: string
  readonly accountUserId?: string
  readonly displayName?: string | null
  readonly email?: string | null
  readonly avatarUrl?: string | null
}
// ---------------------------------------------------------------------------
// Profile settings defaults & normalization
// ---------------------------------------------------------------------------
export function createDefaultCodevalancheDesktopProfileSettings(): CodevalancheDesktopProfileSettings {
  return {
    fullName: "",
    handle: "",
    avatarInitials: "",
    avatarImageDataUrl: "",
    avatarColorToken: "",
    avatarUsesInitials: false,
    accountProfiles: {},
    guestAdoptionPolicy: "ask",
  }
}
export function normalizeCodevalancheDesktopGuestAdoptionPolicy(value: unknown): CodevalancheDesktopGuestAdoptionPolicy {
  return typeof value === "string"
    && (CODEVALANCHE_DESKTOP_GUEST_ADOPTION_POLICIES as readonly string[]).includes(value.trim())
    ? (value.trim() as CodevalancheDesktopGuestAdoptionPolicy)
    : "ask"
}
const CODEVALANCHE_DESKTOP_PROFILE_AVATAR_COLOR_TOKENS = new Set([
  "--codevalanche-primary",
  "--codevalanche-blue",
  "--codevalanche-purple",
  "--codevalanche-magenta",
  "--codevalanche-teal",
  "--codevalanche-cyan",
  "--codevalanche-green",
  "--codevalanche-amber",
])
const CODEVALANCHE_DESKTOP_MAX_ACCOUNT_PROFILES = 32

function codevalancheDesktopAccountProfileKey(subject: Pick<CodevalancheDesktopProfileOwnerSession, "tenantId" | "userId">): string {
  return JSON.stringify([
    normalizeCodevalancheDesktopProfileText(subject.tenantId, 140),
    normalizeCodevalancheDesktopProfileText(subject.userId, 140),
  ])
}

function legacyCodevalancheDesktopAccountProfileKey(subject: Pick<CodevalancheDesktopProfileOwnerSession, "tenantId" | "userId">): string {
  return `${normalizeCodevalancheDesktopProfileText(subject.tenantId, 140)}/${normalizeCodevalancheDesktopProfileText(subject.userId, 140)}`
}

/** Whose name and avatar these are: the account's, also while its session opens Guest's projects. */
function codevalancheDesktopProfileOwner(subject: CodevalancheDesktopProfileOwnerSession): Pick<CodevalancheDesktopProfileOwnerSession, "tenantId" | "userId"> {
  return {
    tenantId: subject.accountTenantId ?? subject.tenantId,
    userId: subject.accountUserId ?? subject.userId,
  }
}

/** The tenant every account was admitted into before profiles split (spec 2.3). */
const CODEVALANCHE_DESKTOP_GUEST_TENANT_ID = "local-dev"

/**
 * Every key a subject's profile may sit under, most specific first. An account
 * whose tenant is now derived from its subject still finds the name and avatar
 * it set while it was admitted into the Guest tenant.
 */
function listCodevalancheDesktopAccountProfileKeys(session: CodevalancheDesktopProfileOwnerSession): string[] {
  const subject = codevalancheDesktopProfileOwner(session)
  const keys = [codevalancheDesktopAccountProfileKey(subject), legacyCodevalancheDesktopAccountProfileKey(subject)]
  if (isCodevalancheAccountTenantId(subject.tenantId.trim())) {
    const guestSubject = { tenantId: CODEVALANCHE_DESKTOP_GUEST_TENANT_ID, userId: subject.userId }
    keys.push(codevalancheDesktopAccountProfileKey(guestSubject), legacyCodevalancheDesktopAccountProfileKey(guestSubject))
  }
  return keys
}

function normalizeCodevalancheDesktopProfileHandle(value: unknown): string {
  const slug = normalizeCodevalancheDesktopProfileText(value, 80)
    .replace(/^@+/, "")
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, "")
    .slice(0, 30)
  return slug ? `@${slug}` : "@codevalanche"
}

function normalizeCodevalancheDesktopGuestProfileHandle(value: unknown): string {
  return normalizeCodevalancheDesktopProfileText(value, 80)
    ? normalizeCodevalancheDesktopProfileHandle(value)
    : ""
}

function normalizeCodevalancheDesktopAccountAvatar(value: unknown): string {
  const dataUrl = normalizeCodevalancheDesktopAvatarImageDataUrl(value)
  if (dataUrl) return dataUrl
  if (typeof value !== "string") return ""
  try {
    const url = new URL(value.trim())
    return url.protocol === "https:" && !url.username && !url.password && value.length <= 2_048
      ? url.toString()
      : ""
  } catch {
    return ""
  }
}

function normalizeCodevalancheDesktopAccountProfile(value: unknown): CodevalancheDesktopAccountProfileSettings | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const raw = value as Record<string, unknown>
  const avatarColorToken = typeof raw.avatarColorToken === "string" && CODEVALANCHE_DESKTOP_PROFILE_AVATAR_COLOR_TOKENS.has(raw.avatarColorToken)
    ? raw.avatarColorToken
    : ""
  return {
    displayName: normalizeCodevalancheDesktopProfileText(raw.displayName, 120),
    preferredName: normalizeCodevalancheDesktopProfileText(raw.preferredName, 80),
    handle: normalizeCodevalancheDesktopProfileHandle(raw.handle),
    avatarInitials: normalizeCodevalancheDesktopAvatarInitials(raw.avatarInitials),
    avatarImageDataUrl: normalizeCodevalancheDesktopAccountAvatar(raw.avatarImageDataUrl),
    avatarColorToken,
    avatarUsesInitials: raw.avatarUsesInitials === true,
  }
}

function normalizeCodevalancheDesktopAccountProfiles(value: unknown): Readonly<Record<string, CodevalancheDesktopAccountProfileSettings>> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {}
  const normalized: Record<string, CodevalancheDesktopAccountProfileSettings> = {}
  for (const [rawKey, rawProfile] of Object.entries(value as Record<string, unknown>)) {
    if (Object.keys(normalized).length >= CODEVALANCHE_DESKTOP_MAX_ACCOUNT_PROFILES) break
    const key = normalizeCodevalancheDesktopProfileText(rawKey, 300)
    if (!key || key === "__proto__" || key === "constructor" || key === "prototype") continue
    const profile = normalizeCodevalancheDesktopAccountProfile(rawProfile)
    if (profile) normalized[key] = profile
  }
  return normalized
}
function normalizeCodevalancheDesktopProfileText(value: unknown, maxLength: number): string {
  if (typeof value !== "string") return ""
  return value.trim().slice(0, maxLength)
}
function normalizeCodevalancheDesktopAvatarInitials(value: unknown): string {
  return normalizeCodevalancheAvatarInitials(value)
}
function normalizeCodevalancheDesktopAvatarImageDataUrl(value: unknown): string {
  if (typeof value !== "string") return ""
  const trimmed = value.trim()
  if (trimmed.length > 1_500_000) return ""
  if (!/^data:image\/(?:png|jpe?g|webp|gif);base64,[a-z0-9+/=]+$/i.test(trimmed)) return ""
  return trimmed
}
export function normalizeCodevalancheDesktopProfileSettings(input: unknown): CodevalancheDesktopProfileSettings {
  const defaults = createDefaultCodevalancheDesktopProfileSettings()
  if (!input || typeof input !== "object" || Array.isArray(input)) return defaults
  const raw = input as Record<string, unknown>
  return {
    fullName: normalizeCodevalancheDesktopProfileText(raw.fullName, 120),
    handle: normalizeCodevalancheDesktopGuestProfileHandle(raw.handle),
    avatarInitials: normalizeCodevalancheDesktopAvatarInitials(raw.avatarInitials),
    avatarImageDataUrl: normalizeCodevalancheDesktopAvatarImageDataUrl(raw.avatarImageDataUrl),
    avatarColorToken: typeof raw.avatarColorToken === "string"
      && CODEVALANCHE_DESKTOP_PROFILE_AVATAR_COLOR_TOKENS.has(raw.avatarColorToken)
      ? raw.avatarColorToken
      : "",
    avatarUsesInitials: raw.avatarUsesInitials === true,
    accountProfiles: normalizeCodevalancheDesktopAccountProfiles(raw.accountProfiles),
    guestAdoptionPolicy: normalizeCodevalancheDesktopGuestAdoptionPolicy(raw.guestAdoptionPolicy),
  }
}

function buildCodevalancheDesktopProfileInitials(value: string): string {
  const words = value.replace(/[_\-+.]+/g, " ").split(/\s+/).filter(Boolean)
  const initials = words.length >= 2
    ? `${words[0]![0]}${words[1]![0]}`
    : (words[0] || "U").slice(0, 2)
  return normalizeCodevalancheDesktopAvatarInitials(initials) || "U"
}

function inferCodevalancheDesktopProfileHandle(subject: CodevalancheDesktopProfileOwnerSession): string {
  const emailLocal = normalizeCodevalancheDesktopProfileText(subject.email, 120).split("@")[0] || ""
  const name = normalizeCodevalancheDesktopProfileText(subject.displayName, 120)
  return normalizeCodevalancheDesktopProfileHandle(emailLocal || name || "codevalanche")
}

/** One value per profile owner: two accounts never share it, nor does Guest. */
export function codevalancheDesktopAccountProfileScope(subject: CodevalancheDesktopProfileOwnerSession): string {
  return codevalancheDesktopAccountProfileKey(codevalancheDesktopProfileOwner(subject))
}

/** What was saved for this subject, under any key it may sit under. */
export function findCodevalancheDesktopAccountProfile(
  settings: CodevalancheDesktopProfileSettings,
  subject: CodevalancheDesktopProfileOwnerSession,
): CodevalancheDesktopAccountProfileSettings | undefined {
  return listCodevalancheDesktopAccountProfileKeys(subject)
    .map((key) => settings.accountProfiles?.[key])
    .find((entry) => entry !== undefined)
}

export function resolveCodevalancheDesktopAccountProfile(
  input: CodevalancheDesktopProfileSettings | null | undefined,
  subject: CodevalancheDesktopProfileOwnerSession,
): CodevalancheDesktopAccountProfileSettings {
  const settings = normalizeCodevalancheDesktopProfileSettings(input)
  const stored = findCodevalancheDesktopAccountProfile(settings, subject)
  const displayName = stored?.displayName
    || normalizeCodevalancheDesktopProfileText(subject.displayName, 120)
    || normalizeCodevalancheDesktopProfileText(subject.email, 120)
    || "Codevalanche"
  return {
    displayName,
    preferredName: stored?.preferredName || displayName.split(/\s+/)[0] || displayName,
    handle: stored?.handle || inferCodevalancheDesktopProfileHandle(subject),
    avatarInitials: stored?.avatarInitials || buildCodevalancheDesktopProfileInitials(displayName),
    avatarImageDataUrl: stored?.avatarUsesInitials
      ? ""
      : stored?.avatarImageDataUrl || normalizeCodevalancheDesktopAccountAvatar(subject.avatarUrl),
    avatarColorToken: stored?.avatarColorToken || "",
    avatarUsesInitials: stored?.avatarUsesInitials === true,
  }
}

export function updateCodevalancheDesktopAccountProfile(
  input: CodevalancheDesktopProfileSettings | null | undefined,
  subject: CodevalancheDesktopProfileOwnerSession,
  next: CodevalancheDesktopAccountProfileSettings,
): CodevalancheDesktopProfileSettings {
  const settings = normalizeCodevalancheDesktopProfileSettings(input)
  const key = codevalancheDesktopAccountProfileScope(subject)
  if (key === '["",""]') return settings
  const normalized = normalizeCodevalancheDesktopAccountProfile(next)
  if (!normalized) return settings
  // The write supersedes every key this subject could have been read from,
  // including the Guest-tenant key an account carried before profiles split.
  const supersededKeys = new Set(listCodevalancheDesktopAccountProfileKeys(subject))
  const entries = Object.entries(settings.accountProfiles ?? {}).filter(
    ([entryKey]) => !supersededKeys.has(entryKey),
  )
  const bounded = entries.slice(Math.max(0, entries.length - (CODEVALANCHE_DESKTOP_MAX_ACCOUNT_PROFILES - 1)))
  return {
    ...settings,
    accountProfiles: Object.fromEntries([...bounded, [key, normalized]]),
  }
}
