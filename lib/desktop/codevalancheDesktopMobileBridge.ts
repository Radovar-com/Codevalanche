/**
 * The phone-pairing bridge the desktop shell exposes, and the one place that
 * decides whether it is usable.
 *
 * Two surfaces read this now — the Connections settings section and the
 * sidebar's status button — and the capability check is the whole safety of it:
 * a shell that advertises `mobileBridge` but ships no `getState` would
 * otherwise light up a green dot over an object that cannot answer. Keeping the
 * check in one function means the button and the section can never disagree
 * about whether a phone is connected.
 */

export type CodevalancheMobileBridgeState = {
  ok?: boolean
  /**
   * The TRANSPORT's state, never the owner's decision — read `accessEnabled`
   * for that. `disabled` is inert by choice; `blocked` is a transport that
   * could not come up under a decision that still stands.
   */
  status?: string
  /** Whether remote access is switched on at all. The card's top-level state. */
  accessEnabled?: boolean
  /**
   * Whether the standing decision is a TRIAL, and when the authority will expire
   * it. `enable` with no paired device is a trial — "let me try", not "keep this
   * open" — and the authority owns its whole lifetime: it turns the access back
   * off and persists OFF when the pairing window closes with nothing paired, and
   * makes it durable when a phone arrives first.
   *
   * The renderer only REFLECTS this. It used to own it (`temporaryActivationRef`
   * plus a pairing-expiry effect in the settings section), so closing Settings
   * left the activation and the listener on with nobody watching the clock.
   */
  accessActivation?: { temporary?: boolean; expiresAt?: number | null }
  /**
   * Which account this bridge may act for. `unavailable` means the shell handed
   * it no delegated identity — the Accounts branch — and the sidecar's
   * session-gated routes will refuse it, so the card says so instead of
   * promising a usable connection.
   */
  delegation?: "local-owner" | "unavailable"
  endpoints?: string[]
  deviceCount?: number
  lastAuditAt?: number | null
  /** `lan`, or `lan_relay` while the encrypted companion relay is connected. */
  transport?: "lan" | "lan_relay"
  /** The address actually bound. Loopback means no phone can reach it. */
  boundHost?: string
  /** LAN transport only: whether a pairing window can be opened at all. */
  pairing?: "available" | "requires_tls"
  error?: string
  errorDetail?: string
}

export type CodevalancheMobilePairingResult = {
  ok?: boolean
  code?: string
  expiresAt?: number
  endpoints?: string[]
  qrPayload?: string
  /** Several PCs: the same envelope as one line (`cva-pair:` + base64url), present while PCs may pair. */
  pairingKey?: string
  error?: string
}

export type CodevalancheMobileBridgeDevice = {
  deviceId: string
  name: string
  createdAt: number
  lastSeenAt: number
  /**
   * The phone's real platform, when the bridge learned it (owner, 12 Oct 2026):
   * from the phone's HTTP client at pairing or on a signed LAN request, or from
   * its push-token registration. Absent: not known, never guessed.
   */
  platform?: "android" | "ios"
  /** What the record says the device is; absent for an unclassified old record.
   * `pc`: another Codevalanche desktop (several PCs, 18 Dec 2026). */
  deviceKind?: "phone" | "browser" | "pc"
  /** A PC that waits for the owner's "Allow" on this PC. */
  approval?: "pending"
  /** The 4 digits the waiting PC shows too; present exactly while waiting. */
  matchNumber?: string
}

/** Is this device a PC still waiting for the owner's approval? */
export function isCodevalancheMobileDeviceAwaitingApproval(device: CodevalancheMobileBridgeDevice): boolean {
  return device.approval === "pending" && typeof device.matchNumber === "string"
}

export type CodevalancheMobileDeviceListResult = {
  ok?: boolean
  devices?: CodevalancheMobileBridgeDevice[]
  error?: string
}

type CodevalancheMobileBridgeActionResult = {
  ok?: boolean
  error?: string
  accessRevoked?: boolean
}

type CodevalancheMobileRenameResult = {
  ok?: boolean
  name?: string
  error?: string
}

type CodevalancheMobileRevokeAllResult = {
  ok?: boolean
  deviceCount?: number
  revokedCount?: number
  error?: string
}

type CodevalancheMobileAccessResult = {
  ok?: boolean
  accessEnabled?: boolean
  error?: string
}

export type CodevalancheMobileBridgeApi = {
  getState(request?: { scope: "local_pc" }): Promise<CodevalancheMobileBridgeState>
  openPairing(): Promise<CodevalancheMobilePairingResult>
  listDevices?(): Promise<CodevalancheMobileDeviceListResult>
  revokeDevice?(deviceId: string): Promise<CodevalancheMobileBridgeActionResult>
  /** Devices screen. Optional: an older shell cannot rename, and then offers no rename. */
  renameDevice?(deviceId: string, name: string): Promise<CodevalancheMobileRenameResult>
  /** "Allow" on a PC waiting for approval. Optional: an older shell has no PCs. */
  approveDevice?(deviceId: string): Promise<CodevalancheMobileBridgeActionResult>
  /** "Revoke all others": every paired device, i.e. every device other than this PC. */
  revokeAllDevices?(): Promise<CodevalancheMobileRevokeAllResult>
  /**
   * The ONLY call that may bring a certificate, a helper or a LAN listener into
   * existence. Optional because an older shell does not have it — and a build
   * without it is a build where the card must not offer to connect a phone.
   */
  enable?(): Promise<CodevalancheMobileAccessResult>
  disable?(): Promise<CodevalancheMobileAccessResult>
}

/** The bridge, or null when this host cannot actually serve one. */
export function readCodevalancheDesktopMobileBridge(): CodevalancheMobileBridgeApi | null {
  if (typeof window === "undefined") return null
  const desktop = (window as typeof window & {
    codevalancheDesktop?: {
      capabilities?: { mobileBridge?: unknown }
      mobileBridge?: Partial<CodevalancheMobileBridgeApi>
    }
  }).codevalancheDesktop
  if (desktop?.capabilities?.mobileBridge !== true) return null
  if (
    typeof desktop.mobileBridge?.getState !== "function"
    || typeof desktop.mobileBridge.openPairing !== "function"
  ) {
    return null
  }
  return desktop.mobileBridge as CodevalancheMobileBridgeApi
}

/**
 * Whether a phone is actually paired RIGHT NOW.
 *
 * A running bridge is not a connection: a listener is up whenever remote access
 * is on, whether or not anyone ever scanned the code. The status dot has to
 * mean "a device is paired and can reach this desktop", so it reads the device
 * count as well as the transport — otherwise it would show green on a machine
 * that has never seen a phone, or on one whose owner has turned remote access
 * off with pairings still on file.
 */
export function isCodevalancheMobileBridgeConnected(
  state: CodevalancheMobileBridgeState | null,
): boolean {
  if (!state || state.ok !== true || state.status !== "ready") return false
  return (state.deviceCount ?? 0) > 0
}

/**
 * The card's top-level state, derived in ONE place so the settings section and
 * the sidebar button can never disagree.
 *
 * `accessEnabled` is the owner's decision and `status` is what the transport
 * managed to do about it. Reading either alone is what produced the two
 * confusions this separation removes: a listener treated as consent, and a
 * failed bind treated as a retracted decision.
 */
export type CodevalancheMobileAccessPhase =
  | "unsupported"
  | "disabled"
  | "preparing"
  | "waiting-for-phone"
  | "connected"
  | "blocked"
  | "error"

/**
 * The trial activation as the card should show it, derived in ONE place.
 *
 * Null unless the authority says this standing decision is a trial with a
 * deadline: a renderer must never infer a trial from "access is on and no device
 * is paired", which is also what an owner who revoked their last phone looks
 * like. The deadline is the authority's, so a card that is closed, unmounted or
 * never opened changes nothing about when it lands.
 */
export function readCodevalancheMobileTemporaryActivation(
  state: CodevalancheMobileBridgeState | null,
): { readonly expiresAt: number } | null {
  if (!state || state.accessEnabled !== true) return null
  const activation = state.accessActivation
  if (activation?.temporary !== true) return null
  const expiresAt = activation.expiresAt
  return typeof expiresAt === "number" && Number.isFinite(expiresAt) && expiresAt > 0
    ? { expiresAt }
    : null
}

/**
 * How recently a paired phone must have spoken to count as connected NOW.
 *
 * Every signed request a phone makes stamps its device record, and an open
 * Codevalanche Mobile long-polls with a 25-second ceiling
 * (`LONG_POLL_MAX_WAIT_MS` in desktop/bridge/server.mjs), so a phone that is
 * really there is never silent this long. A phone that is off, asleep or out
 * of Wi-Fi range is.
 */
export const CODEVALANCHE_MOBILE_ONLINE_WINDOW_MS = 90_000

/**
 * What the sidebar's phone button may truthfully say (audit B, D13).
 *
 * "Connected" used to mean "the bridge is up and something is paired", so a
 * phone switched off for weeks still showed green, and a user who never turned
 * access on saw a permanent amber warning. Now:
 *  - `off`        — access is switched off; nothing is wrong, nothing is shown as missing;
 *  - `not-paired` — access is on and no phone is paired (or the bridge is not up);
 *  - `paired`     — a phone is paired but has not been heard from recently;
 *  - `online`     — a paired phone was heard from within the online window.
 */
export type CodevalancheMobilePhonePresence = "off" | "not-paired" | "paired" | "online"

export function readCodevalancheMobilePhonePresence(
  state: CodevalancheMobileBridgeState | null,
  devices: readonly Pick<CodevalancheMobileBridgeDevice, "lastSeenAt">[] | null,
  nowMs: number,
): CodevalancheMobilePhonePresence {
  // An older shell reports no decision at all; only an explicit OFF is "off".
  if (state?.accessEnabled === false) return "off"
  if (!isCodevalancheMobileBridgeConnected(state)) return "not-paired"
  const online = (devices ?? []).some((device) =>
    Number.isFinite(device.lastSeenAt) && nowMs - device.lastSeenAt <= CODEVALANCHE_MOBILE_ONLINE_WINDOW_MS)
  return online ? "online" : "paired"
}

/** Whether one listed device was heard from within the online window. */
export function isCodevalancheMobileDeviceOnline(
  device: Pick<CodevalancheMobileBridgeDevice, "lastSeenAt">,
  state: CodevalancheMobileBridgeState | null,
  nowMs: number,
): boolean {
  if (!state || state.ok !== true || state.status !== "ready") return false
  return Number.isFinite(device.lastSeenAt) && nowMs - device.lastSeenAt <= CODEVALANCHE_MOBILE_ONLINE_WINDOW_MS
}

/**
 * A relative time ("Vor 1 Stunde", "Hace 1 hora") opens with a capital because
 * it was written as a sentence of its own. After "Last seen" it is mid-sentence,
 * so its first letter goes lower case, in the viewer's own language.
 */
export function formatCodevalancheMobileDeviceLastSeen(relativeTime: string): string {
  const first = Array.from(relativeTime)[0]
  return first ? first.toLowerCase() + relativeTime.slice(first.length) : relativeTime
}

/**
 * The name the owner typed, as the bridge will accept it (`normalizeDeviceRename`
 * in desktop/bridge/pairing.mjs), or null. Checked here first so the field can
 * say what is wrong before anything is sent.
 */
export function normalizeCodevalancheMobileDeviceRename(value: string): string | null {
  const name = value.trim()
  if (!name || name.length > 64 || !name.isWellFormed()) return null
  if (/[\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(name)) return null
  return name
}

export type CodevalancheMobileDevicePlatform = "android" | "ios" | "unknown"

/**
 * Which phone family a paired device is, for its icon only (owner 12 Oct).
 *
 * The platform the bridge learned (`device.platform`) decides when there is
 * one. Without it the name is the one hint, read conservatively: a whole word
 * "Android", or a whole word iPhone/iPad/iOS/iPadOS, decides; a name that says
 * both, or neither (a model name, "Owner phone", "unnamed device"), is
 * `unknown` and gets the generic phone.
 */
export function resolveCodevalancheMobileDevicePlatform(name: string, platform?: unknown): CodevalancheMobileDevicePlatform {
  if (platform === "android" || platform === "ios") return platform
  const android = /\bandroid\b/i.test(name)
  const ios = /\b(?:ios|ipados|iphone|ipad)\b/i.test(name)
  if (android === ios) return "unknown"
  return android ? "android" : "ios"
}

/**
 * Whether to show the "no device identity yet" remedy (audit B, D15).
 *
 * The shell reports `pairing: "requires_tls"` for EVERY state that is not a
 * running bridge — including the few seconds of a normal start — so showing it
 * whenever access was on flashed "…reinstall Codevalanche" at every start. It
 * is only true of a bridge that is up and still cannot pair.
 */
export function shouldShowCodevalancheMobilePairingIdentityRemedy(
  state: CodevalancheMobileBridgeState | null,
): boolean {
  return state?.ok === true && state.status === "ready" && state.pairing === "requires_tls"
}

/**
 * A bridge error code → the plain sentence (a Settings locale key) that
 * explains it (audit B, D14). The codes are the bridge's own; none of them is
 * ever put on screen. An unknown code gets the sentence for the action that
 * failed, never the code.
 */
export const CODEVALANCHE_MOBILE_BRIDGE_ERROR_REMEDY_KEYS: Readonly<Record<string, string>> = {
  remote_relay_not_configured: "settings.connections.error.remoteRelayNotConfigured",
  remote_relay_unavailable: "settings.connections.error.remoteRelayUnavailable",
  mobile_tunnel_unavailable: "settings.connections.error.mobileTunnelUnavailable",
  relay_connect_failed: "settings.connections.error.relayConnectFailed",
  relay_auth_invalid: "settings.connections.error.relayAuthInvalid",
  port_in_use: "settings.connections.error.portInUse",
  bridge_module_missing: "settings.connections.error.bridgeModuleMissing",
  host_authority_unavailable: "settings.connections.error.hostAuthorityUnavailable",
  bridge_not_ready: "settings.connections.error.bridgeNotReady",
  bridge_request_failed: "settings.connections.error.bridgeRequestFailed",
  unauthorized_sender: "settings.connections.error.unauthorizedSender",
  registry_unreadable: "settings.connections.error.registryUnreadable",
  invalid_configuration: "settings.connections.error.invalidConfiguration",
  unknown: "settings.connections.error.unknown",
  access_settings_persist_failed: "settings.connections.accessChangeFailed",
  access_change_failed: "settings.connections.accessChangeFailed",
  lan_pairing_requires_tls: "settings.connections.error.lanPairingRequiresTls",
  lan_pairing_no_network: "settings.connections.error.lanPairingNoNetwork",
  lan_pairing_nonce_unavailable: "settings.connections.error.lanPairingNonceUnavailable",
  lan_pairing_envelope_unavailable: "settings.connections.error.lanPairingEnvelopeUnavailable",
  lan_pairing_envelope_invalid: "settings.connections.error.lanPairingEnvelopeInvalid",
  device_not_found: "settings.connections.error.deviceNotFound",
  device_name_invalid: "settings.connections.error.deviceNameInvalid",
}

/**
 * #190 (13 Oct 2026): what a technician needs for a bridge error -- the
 * environment variables and the log line a sentence used to tell a person to
 * set and read. These are identifiers, not copy (never translated); the page
 * shows them only behind a closed "Technical details", beside the code.
 */
const CODEVALANCHE_MOBILE_BRIDGE_ERROR_TECHNICAL_NAMES: Readonly<Record<string, string>> = {
  remote_relay_not_configured: "CODEVALANCHE_MOBILE_RELAY_URL, CODEVALANCHE_MOBILE_RELAY_AUTH_TOKEN",
  remote_relay_unavailable: "CODEVALANCHE_MOBILE_RELAY_URL",
  relay_connect_failed: "CODEVALANCHE_MOBILE_RELAY_URL",
  relay_auth_invalid: "CODEVALANCHE_MOBILE_RELAY_AUTH_TOKEN",
  port_in_use: "CODEVALANCHE_BRIDGE_PORT",
  invalid_configuration: "CODEVALANCHE_BRIDGE_PORT",
  registry_unreadable: "<data directory>/mobile-bridge",
  lan_pairing_envelope_invalid: "desktop log",
  unknown: "desktop log: mobile bridge start failed",
}

/** The code and the names behind a bridge error, for a collapsed Details; null when the code carries nothing more. */
export function readCodevalancheMobileBridgeErrorTechnicalDetail(code: string | null | undefined): string | null {
  if (!code || !Object.hasOwn(CODEVALANCHE_MOBILE_BRIDGE_ERROR_REMEDY_KEYS, code)) return null
  const names = Object.hasOwn(CODEVALANCHE_MOBILE_BRIDGE_ERROR_TECHNICAL_NAMES, code)
    ? CODEVALANCHE_MOBILE_BRIDGE_ERROR_TECHNICAL_NAMES[code]!
    : null
  return names ? `${code}
${names}` : code
}

export type CodevalancheMobileBridgeErrorContext =
  | "access"
  | "bridge"
  | "revoke"
  | "revoke-all"
  | "rename"
  | "approve"
  | "list"
  | "pairing"

const CODEVALANCHE_MOBILE_BRIDGE_ERROR_FALLBACK_KEYS: Readonly<Record<CodevalancheMobileBridgeErrorContext, string>> = {
  access: "settings.connections.accessChangeFailed",
  bridge: "settings.connections.error.unknown",
  revoke: "settings.connections.error.revokeFailed",
  "revoke-all": "settings.connections.error.revokeAllFailed",
  rename: "settings.connections.error.renameFailed",
  approve: "settings.connections.error.approveFailed",
  list: "settings.connections.error.deviceListFailed",
  pairing: "settings.connections.error.pairingFailed",
}

export function resolveCodevalancheMobileBridgeErrorKey(
  code: string | null | undefined,
  context: CodevalancheMobileBridgeErrorContext,
): string {
  if (code && Object.hasOwn(CODEVALANCHE_MOBILE_BRIDGE_ERROR_REMEDY_KEYS, code)) {
    return CODEVALANCHE_MOBILE_BRIDGE_ERROR_REMEDY_KEYS[code]!
  }
  return CODEVALANCHE_MOBILE_BRIDGE_ERROR_FALLBACK_KEYS[context]
}

export function readCodevalancheMobileAccessPhase(
  state: CodevalancheMobileBridgeState | null,
  supportsAccessCommands: boolean,
): CodevalancheMobileAccessPhase {
  if (!supportsAccessCommands) return "unsupported"
  if (!state) return "disabled"
  // A failed read carries no decision at all. That is not "off": the bridge may
  // be listening, so the card says it failed and keeps the way to turn it off.
  if (state.accessEnabled === undefined && state.ok === false) return "error"
  if (state.accessEnabled !== true) return "disabled"
  switch (state.status) {
    case "blocked":
      return "blocked"
    case "error":
      return "error"
    case "ready":
      return isCodevalancheMobileBridgeConnected(state) ? "connected" : "waiting-for-phone"
    case "starting":
    case "stopping":
      return "preparing"
    default:
      // Access is on and the transport is neither up nor failed yet: the honest
      // word is "preparing", not "off".
      return "preparing"
  }
}
