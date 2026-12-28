import type { BrowserDownloadConsent as CodevalancheDesktopBrowserConsentMode } from "../../generated/contracts/workspace-routes/settings-reads.ts"

/** Where a link the built-in browser is asked to open should land. */
export type CodevalancheDesktopBrowserLinkDestination = "in_app" | "default_browser"
/** Whether an annotation sent to the agent carries the element screenshot. */
export type CodevalancheDesktopBrowserAnnotationScreenshotMode = "always" | "ask" | "never"
/** What the agent's browser may do before the user is consulted. */
export type { CodevalancheDesktopBrowserConsentMode }
/** A remembered per-site answer; `inherit` defers to the global mode. */
export type CodevalancheDesktopBrowserSiteOverride = {
  readonly origin: string
  readonly openWebsites: "allow" | "block" | "inherit"
  readonly downloads: "allow" | "block" | "inherit"
}
/**
 * Built-in browser preferences. Read by the Studio browser panel (address bar,
 * link routing, annotation screenshots, history) and by the agent's browser
 * tools (per-site consent, downloads). Autofill, passwords and contact
 * information are deliberately absent: the app never handles them.
 *
 * There is no master switch (owner decision 2026-09-23): the agent may use the
 * built-in browser, as in Claude, and the person decides per site. A legacy
 * `agentControlEnabled` key on disk is read and dropped by
 * `normalizeCodevalancheDesktopBrowserSettings`.
 */
export type CodevalancheDesktopBrowserSettings = {
  readonly webLinkDestination: CodevalancheDesktopBrowserLinkDestination
  readonly localLinkDestination: CodevalancheDesktopBrowserLinkDestination
  /** Address bar shows the scheme and full URL instead of the trimmed form. */
  readonly showFullUrl: boolean
  readonly annotationScreenshots: CodevalancheDesktopBrowserAnnotationScreenshotMode
  /** Absolute folder for agent-browser downloads; empty means the user's Downloads folder. */
  readonly downloadDirectory: string
  /** Every download prompt offers a destination folder before the file is saved. */
  readonly askWhereToSaveDownloads: boolean
  /**
   * Consent before the agent's browser opens a site it has not been allowed on.
   * `ask` shows the question in the conversation that asked, once per site and
   * run; "Always allow" / "Always block" become a `siteOverrides` row.
   */
  readonly openWebsites: CodevalancheDesktopBrowserConsentMode
  /** Consent before a page the agent drives may save a file. */
  readonly downloads: CodevalancheDesktopBrowserConsentMode
  readonly siteOverrides: readonly CodevalancheDesktopBrowserSiteOverride[]
}
export const CODEVALANCHE_DESKTOP_BROWSER_SITE_OVERRIDE_LIMIT = 200

export function createDefaultCodevalancheDesktopBrowserSettings(): CodevalancheDesktopBrowserSettings {
  return {
    webLinkDestination: "in_app",
    localLinkDestination: "in_app",
    showFullUrl: false,
    annotationScreenshots: "always",
    downloadDirectory: "",
    askWhereToSaveDownloads: false,
    // Maintainer's rule (15 Nov 2026, "browserul fără aprobare"), replacing the
    // owner decision of 2026-09-23: an agent opens a site with no approval,
    // as in its CLI. Ask and Block stay the owner's own choice, and a site
    // can still be blocked on its own.
    openWebsites: "allow",
    // "block" is what every existing install already does: on the base commit
    // the download authorization had no caller, so every agent browser context
    // was created with acceptDownloads: false and no file could be saved.
    // "ask" (accept at browser level, decide per file) is a looser default
    // and therefore an owner decision, not a lane decision.
    downloads: "block",
    siteOverrides: [],
  }
}

/** Origins are the only site identity the agent's browser reasons about; anything else is not an override. */
export function normalizeCodevalancheDesktopBrowserSiteOrigin(value: unknown): string | null {
  if (typeof value !== "string") return null
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > 2_048) return null
  try {
    const url = new URL(trimmed)
    if ((url.protocol !== "http:" && url.protocol !== "https:") || !url.hostname) return null
    return url.origin
  } catch {
    return null
  }
}

function normalizeCodevalancheDesktopBrowserLinkDestination(
  value: unknown,
  fallback: CodevalancheDesktopBrowserLinkDestination,
): CodevalancheDesktopBrowserLinkDestination {
  return value === "in_app" || value === "default_browser" ? value : fallback
}

function normalizeCodevalancheDesktopBrowserConsentMode(
  value: unknown,
  fallback: CodevalancheDesktopBrowserConsentMode,
): CodevalancheDesktopBrowserConsentMode {
  return value === "ask" || value === "allow" || value === "block" ? value : fallback
}

function normalizeCodevalancheDesktopBrowserSiteDecision(value: unknown): "allow" | "block" | "inherit" {
  return value === "allow" || value === "block" ? value : "inherit"
}

/**
 * The download folder as it is stored: an absolute path, or "" for the default
 * Downloads folder. Exported so the Settings field checks a typed path with the
 * very same rule before it saves, instead of saving text this turns into "".
 */
export function normalizeCodevalancheDesktopBrowserDownloadDirectory(value: unknown): string {
  if (typeof value !== "string") return ""
  // Windows Explorer's "Copy as path" (Ctrl+Shift+C) wraps the folder in double
  // quotes. Those quotes are not part of the folder name, so one surrounding
  // pair is dropped; otherwise "C:\Users\me\Downloads" failed the absolute-path
  // test below and the folder the person pasted was silently stored as "".
  const trimmed = value.trim().replace(/^"([\s\S]*)"$/, "$1").trim()
  if (!trimmed || trimmed.length > 1_024 || trimmed.includes("\0")) return ""
  // Only an absolute path can name a folder the user meant; a relative one
  // would resolve against whatever the server's cwd happens to be.
  return /^(?:[A-Za-z]:[\\/]|\\\\|\/)/.test(trimmed) ? trimmed : ""
}

export function normalizeCodevalancheDesktopBrowserSiteOverrides(
  input: unknown,
): CodevalancheDesktopBrowserSiteOverride[] {
  if (!Array.isArray(input)) return []
  const byOrigin = new Map<string, CodevalancheDesktopBrowserSiteOverride>()
  for (const raw of input) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue
    const origin = normalizeCodevalancheDesktopBrowserSiteOrigin((raw as { origin?: unknown }).origin)
    if (!origin) continue
    const override: CodevalancheDesktopBrowserSiteOverride = {
      origin,
      openWebsites: normalizeCodevalancheDesktopBrowserSiteDecision((raw as { openWebsites?: unknown }).openWebsites),
      downloads: normalizeCodevalancheDesktopBrowserSiteDecision((raw as { downloads?: unknown }).downloads),
    }
    // An override that decides nothing is not remembered: it would only be a
    // row the user has to delete to understand.
    if (override.openWebsites === "inherit" && override.downloads === "inherit") {
      byOrigin.delete(origin)
      continue
    }
    byOrigin.set(origin, override)
    if (byOrigin.size >= CODEVALANCHE_DESKTOP_BROWSER_SITE_OVERRIDE_LIMIT) break
  }
  return [...byOrigin.values()]
}

/**
 * The key the retired master switch was stored under. Its presence marks a
 * Browser block written before 2026-09-23 by a build whose "Opening websites"
 * default was Allow; see `normalizeCodevalancheDesktopBrowserOpenWebsites`.
 */
export const CODEVALANCHE_DESKTOP_BROWSER_LEGACY_AGENT_CONTROL_KEY = "agentControlEnabled"

/**
 * "Opening websites". Maintainer's rule (15 Nov 2026): an older Browser block's
 * Allow stays Allow (it no longer moves to Ask); the retired switch's key is
 * only read and dropped. A saved value that is none of the three is a damaged
 * choice that may have been Ask or Block, so it reads as Ask, never as Allow.
 */
function normalizeCodevalancheDesktopBrowserOpenWebsites(
  raw: Record<string, unknown>,
  fallback: CodevalancheDesktopBrowserConsentMode,
): CodevalancheDesktopBrowserConsentMode {
  return raw.openWebsites === undefined
    ? fallback
    : normalizeCodevalancheDesktopBrowserConsentMode(raw.openWebsites, "ask")
}

export function normalizeCodevalancheDesktopBrowserSettings(
  input: unknown,
): CodevalancheDesktopBrowserSettings {
  const defaults = createDefaultCodevalancheDesktopBrowserSettings()
  if (!input || typeof input !== "object" || Array.isArray(input)) return defaults
  const raw = input as Record<string, unknown>
  // The retired master switch (`agentControlEnabled`) is read and dropped: an
  // old file that had it off is read as allowed, the per-site answers and the
  // "Opening websites" mode decide from here on.
  return {
    webLinkDestination: normalizeCodevalancheDesktopBrowserLinkDestination(
      raw.webLinkDestination,
      defaults.webLinkDestination,
    ),
    localLinkDestination: normalizeCodevalancheDesktopBrowserLinkDestination(
      raw.localLinkDestination,
      defaults.localLinkDestination,
    ),
    showFullUrl: raw.showFullUrl === true,
    annotationScreenshots:
      raw.annotationScreenshots === "always" || raw.annotationScreenshots === "ask" || raw.annotationScreenshots === "never"
        ? raw.annotationScreenshots
        : defaults.annotationScreenshots,
    downloadDirectory: normalizeCodevalancheDesktopBrowserDownloadDirectory(raw.downloadDirectory),
    askWhereToSaveDownloads: raw.askWhereToSaveDownloads === true,
    openWebsites: normalizeCodevalancheDesktopBrowserOpenWebsites(raw, defaults.openWebsites),
    downloads: normalizeCodevalancheDesktopBrowserConsentMode(raw.downloads, defaults.downloads),
    siteOverrides: normalizeCodevalancheDesktopBrowserSiteOverrides(raw.siteOverrides),
  }
}

/**
 * One site's effective answer for one consent kind: a remembered override
 * wins, otherwise the global mode applies. Pure, so the agent's browser tools
 * and the Settings page cannot disagree about what a row means.
 */
export function resolveCodevalancheDesktopBrowserSiteConsent(
  settings: CodevalancheDesktopBrowserSettings,
  kind: "openWebsites" | "downloads",
  origin: string | null,
): CodevalancheDesktopBrowserConsentMode {
  const normalizedOrigin = origin ? normalizeCodevalancheDesktopBrowserSiteOrigin(origin) : null
  const override = normalizedOrigin
    ? settings.siteOverrides.find((candidate) => candidate.origin === normalizedOrigin)
    : undefined
  const remembered = override?.[kind]
  if (remembered === "allow" || remembered === "block") return remembered
  return settings[kind]
}

/** Returns the settings with one site's answer remembered (or forgotten when both kinds inherit). */
export function rememberCodevalancheDesktopBrowserSiteDecision(
  settings: CodevalancheDesktopBrowserSettings,
  input: { origin: string; kind: "openWebsites" | "downloads"; decision: "allow" | "block" | "inherit" },
): CodevalancheDesktopBrowserSettings {
  const origin = normalizeCodevalancheDesktopBrowserSiteOrigin(input.origin)
  if (!origin) return settings
  const existing = settings.siteOverrides.find((candidate) => candidate.origin === origin)
  const next: CodevalancheDesktopBrowserSiteOverride = {
    origin,
    openWebsites: existing?.openWebsites ?? "inherit",
    downloads: existing?.downloads ?? "inherit",
    [input.kind]: input.decision,
  }
  const others = settings.siteOverrides.filter((candidate) => candidate.origin !== origin)
  return {
    ...settings,
    siteOverrides: normalizeCodevalancheDesktopBrowserSiteOverrides([...others, next]),
  }
}
