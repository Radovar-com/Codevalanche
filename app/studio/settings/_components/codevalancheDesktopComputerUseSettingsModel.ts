import type { CodevalancheDesktopComputerUseSettings } from
  "@/lib/desktop/codevalancheDesktopSettings.ts"
import type {
  CodevalancheComputerUseApplication,
  CodevalancheComputerUseApplicationIdentity,
  CodevalancheComputerUseApplicationRule,
  CodevalancheComputerUseCapabilitySnapshot,
  CodevalancheComputerUseSession,
} from "@/lib/desktop/codevalancheDesktopComputerUseProtocol.ts"
import type { CodevalancheSettingsTranslationKey } from "@/lib/localization/codevalancheSettingsLocaleKeys.ts"

/**
 * The sentence for a refused Computer Use action, by the host's code
 * (`src-tauri/src/commands/authorities/computer_use.rs`): a host that is not
 * running says so whatever was asked; a permission page macOS would not open
 * says where to allow Codevalanche by hand.
 */
export function codevalancheComputerUseActionFailureKey(error: unknown, fallback: CodevalancheSettingsTranslationKey): CodevalancheSettingsTranslationKey {
  if (error === "computer_use_authority_unavailable") return "settings.computerUse.authorityUnavailable"
  if (error === "computer_use_permission_settings_open_failed") return "settings.computerUse.permissionPageOpenManually"
  return fallback
}

/**
 * Linux 1.1.85.2: no Computer Use host is built for Linux (capture, input and
 * accessibility all stay unavailable), so the switch is not offered there and
 * the page says why. Every other platform is unchanged.
 */
export function isCodevalancheComputerUseUnsupportedOnDesktop(platform: string | null | undefined): boolean {
  return platform === "linux"
}

export type CodevalancheDesktopComputerUseAuthorityView = Readonly<{
  capabilities: CodevalancheComputerUseCapabilitySnapshot
  activeSession: CodevalancheComputerUseSession | null
  rules: readonly CodevalancheComputerUseApplicationRule[]
  apps: readonly CodevalancheComputerUseApplication[]
}>

type CodevalancheDesktopComputerUseMissingPermission =
  | "screen_recording"
  | "accessibility"

export type CodevalancheDesktopComputerUseSettingsView = Readonly<{
  preferences: CodevalancheDesktopComputerUseSettings
  platform: CodevalancheComputerUseCapabilitySnapshot["platform"]
  available: boolean
  missingPermissions: readonly CodevalancheDesktopComputerUseMissingPermission[]
  activeSession: CodevalancheComputerUseSession | null
  /** "Always allow" rules the host honours: not covered by a deny, not
   *  stored before content identity, not for an unreadable executable. */
  alwaysAllowedApps: readonly CodevalancheComputerUseApplicationRule[]
  /** Live "Always allow" rules the host no longer honours (the person is
   *  asked again); kept apart so they are never shown as allowed. */
  inactiveAlwaysAllowedApps: readonly CodevalancheComputerUseApplicationRule[]
  deniedApps: readonly CodevalancheComputerUseApplicationRule[]
  availableApps: readonly CodevalancheComputerUseApplication[]
}>

// CU-W05: the host matches identities as below
// (desktop/native/rust/computer-use/codevalanche-computer-use-host/src/application_identity.rs).
// Settings must use the same rules, or it shows a state the host does not apply.
const WINDOWS_PREFIX = "windows-exe:"
const CONTENT_MARKER = "#content-sha256:"
const UNVERIFIED_MARKER = "#content-unverified"
/** Grant-id prefix of the path-only deny the host keeps next to a
 *  content-bound deny for rollback safety (grants.rs). Not a separate entry
 *  for the person: removing the deny withdraws it too. */
const CODEVALANCHE_COMPUTER_USE_ROLLBACK_DENY_PREFIX = "rollback-deny:"

type ParsedIdentity = Readonly<{
  base: string
  evidence: "legacy" | "unverified" | Readonly<{ content: string }>
}>

function parseIdentity(identity: CodevalancheComputerUseApplicationIdentity): ParsedIdentity {
  const canonical = identity.canonicalId
  if (canonical.startsWith(WINDOWS_PREFIX)) {
    const index = canonical.indexOf(CONTENT_MARKER)
    if (index >= 0) {
      const content = canonical.slice(index + CONTENT_MARKER.length)
      if (/^[0-9a-fA-F]{64}$/.test(content)) {
        return { base: canonical.slice(0, index), evidence: { content } }
      }
    }
    if (canonical.endsWith(UNVERIFIED_MARKER)) {
      return { base: canonical.slice(0, -UNVERIFIED_MARKER.length), evidence: "unverified" }
    }
  }
  return { base: canonical, evidence: "legacy" }
}

function sameIdentity(
  left: CodevalancheComputerUseApplicationIdentity,
  right: CodevalancheComputerUseApplicationIdentity,
): boolean {
  return left.canonicalId === right.canonicalId && left.digest === right.digest
}

/** Mirrors `deny_covers`: exact, same name at the same path whatever the
 *  content, or the same content anywhere. */
function codevalancheComputerUseDenyCovers(
  rule: CodevalancheComputerUseApplicationIdentity,
  current: CodevalancheComputerUseApplicationIdentity,
): boolean {
  if (sameIdentity(rule, current)) return true
  const ruleParsed = parseIdentity(rule)
  const currentParsed = parseIdentity(current)
  if (ruleParsed.base === currentParsed.base && rule.digest === current.digest) return true
  return typeof ruleParsed.evidence === "object"
    && typeof currentParsed.evidence === "object"
    && ruleParsed.evidence.content.toLowerCase() === currentParsed.evidence.content.toLowerCase()
}

/** Mirrors `allow_covers` for a live Allow rule. */
function allowCovers(
  rule: CodevalancheComputerUseApplicationRule,
  current: CodevalancheComputerUseApplicationIdentity,
): boolean {
  return sameIdentity(rule.identity, current)
    && !(rule.scope === "always" && parseIdentity(rule.identity).evidence === "unverified")
}

/** Whether a live "Always allow" can ever take effect in the host. */
function alwaysAllowCanTakeEffect(
  rule: CodevalancheComputerUseApplicationRule,
  denies: readonly CodevalancheComputerUseApplicationRule[],
): boolean {
  const parsed = parseIdentity(rule.identity)
  if (parsed.evidence === "unverified") return false
  // Stored before content identity: every Windows identity the host builds
  // now carries a content marker, so the exact match never succeeds.
  if (parsed.evidence === "legacy" && rule.identity.canonicalId.startsWith(WINDOWS_PREFIX)) {
    return false
  }
  return !denies.some((deny) => codevalancheComputerUseDenyCovers(deny.identity, rule.identity))
}

export function buildCodevalancheDesktopComputerUseSettingsView(input: {
  preferences: CodevalancheDesktopComputerUseSettings
  authority: CodevalancheDesktopComputerUseAuthorityView
}): CodevalancheDesktopComputerUseSettingsView {
  const missingPermissions: CodevalancheDesktopComputerUseMissingPermission[] = []
  if (input.authority.capabilities.platform === "macos") {
    if (input.authority.capabilities.screenRecordingPermission !== "granted") {
      missingPermissions.push("screen_recording")
    }
    if (input.authority.capabilities.accessibilityPermission !== "granted") {
      missingPermissions.push("accessibility")
    }
  }
  const liveRules = input.authority.rules.filter((rule) => rule.revokedAtMs === null)
  const liveDenies = liveRules.filter((rule) => rule.decision === "deny")
  const liveAlwaysAllows = liveRules.filter((rule) =>
    rule.decision === "allow" && rule.scope === "always"
  )
  return {
    preferences: input.preferences,
    platform: input.authority.capabilities.platform,
    available:
      input.preferences.enabled
      && input.authority.capabilities.capture
      && input.authority.capabilities.accessibility
      && input.authority.capabilities.input
      && missingPermissions.length === 0,
    missingPermissions,
    activeSession: input.authority.activeSession,
    alwaysAllowedApps: liveAlwaysAllows.filter((rule) =>
      alwaysAllowCanTakeEffect(rule, liveDenies)
    ),
    inactiveAlwaysAllowedApps: liveAlwaysAllows.filter((rule) =>
      !alwaysAllowCanTakeEffect(rule, liveDenies)
    ),
    // The rollback companion is hidden only behind a live deny it shadows; if
    // that deny was removed elsewhere (an older build revokes only the
    // content-bound rule), the companion still denies and must stay visible.
    deniedApps: liveDenies.filter((rule) =>
      !rule.grantId.startsWith(CODEVALANCHE_COMPUTER_USE_ROLLBACK_DENY_PREFIX)
      || !liveDenies.some((other) =>
        other !== rule
        && !other.grantId.startsWith(CODEVALANCHE_COMPUTER_USE_ROLLBACK_DENY_PREFIX)
        && parseIdentity(other.identity).base === rule.identity.canonicalId
        && other.identity.digest === rule.identity.digest
      )
    ),
    // Offered for "Never allow": not an app a deny already covers, nor one an
    // effective "Always allow" covers (remove that first), as the host sees it.
    availableApps: input.authority.apps.filter((app) =>
      !liveDenies.some((rule) => codevalancheComputerUseDenyCovers(rule.identity, app.identity))
      && !liveAlwaysAllows.some((rule) =>
        alwaysAllowCanTakeEffect(rule, liveDenies) && allowCovers(rule, app.identity)
      )
    ),
  }
}
