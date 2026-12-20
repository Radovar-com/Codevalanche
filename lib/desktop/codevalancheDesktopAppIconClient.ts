import {
  DEFAULT_CODEVALANCHE_APP_ICON_ID,
  normalizeCodevalancheAppIconId,
  type CodevalancheAppIconId,
} from "../ui/codevalanche-app-icon.ts"

/**
 * The renderer half of the app-icon setting.
 *
 * Only an id from the catalog crosses the bridge; the host resolves it to a
 * packaged file. A browser tab has no bridge at all, and every function here
 * fails closed rather than pretending the icon changed -- which is what lets
 * the settings row honestly go dead outside the desktop app instead of showing
 * a control that writes to nothing.
 *
 * THE SURFACES ARE PART OF THE ANSWER. The host (`desktop/src-tauri/src/commands/
 * platform.rs`) answers `appIcon.set` with the native surfaces it applied and
 * the ones it skipped -- `window`, `taskbar`, `shortcut`, `dock`. An earlier
 * client dropped both lists and kept only `ok`, so the panel could only say
 * "changed" while the owner's taskbar visibly had not. The lists are passed
 * through here, filtered to the names the contract allows, so the panel can
 * repeat what the host said instead of claiming what it hoped.
 */

/**
 * A native surface an icon apply can reach.
 *
 * Names only, and only these four: the host's response validator refuses
 * anything else, and a PATH in one of these would leak where the icons live
 * -- the same thing the `iconPath` ban across the bridge exists for.
 */
export const CODEVALANCHE_DESKTOP_APP_ICON_SURFACES = Object.freeze([
  "window",
  "taskbar",
  "shortcut",
  "dock",
] as const)

type CodevalancheDesktopAppIconSurface =
  (typeof CODEVALANCHE_DESKTOP_APP_ICON_SURFACES)[number]

export type CodevalancheDesktopAppIconResult = {
  readonly ok: boolean
  readonly iconId: CodevalancheAppIconId
  /**
   * Surfaces the host says now wear `iconId`. Empty when the answer named none.
   *
   * WHY THE CALLER NEEDS THIS. "The icon was set" and "the taskbar shows it"
   * are different facts on Windows: an app that has never been pinned has no
   * pinned shortcut to rewrite, so a perfectly successful apply can still
   * leave "shortcut" un-reached. A caller that only reads `ok` cannot tell
   * the user which of the two happened. Empty for a read, which applies nothing.
   */
  readonly applied: readonly CodevalancheDesktopAppIconSurface[]
  /** Surfaces the host did not touch, or could not. Empty when the answer named none. */
  readonly skipped: readonly CodevalancheDesktopAppIconSurface[]
  /** The host's verdict on the preference file; null when the answer carried none (a read, or no bridge). */
  readonly persisted: boolean | null
  /** The host's error code when it refused; null otherwise. */
  readonly error: string | null
}

type CodevalancheDesktopAppIconGlobalLike = {
  codevalancheDesktop?: {
    capabilities?: { appIcon?: unknown }
    appIcon?: {
      get?: () => Promise<unknown>
      set?: (iconId: string) => Promise<unknown>
    }
  }
}

/** True only when the desktop host exposed the icon bridge. */
export function isCodevalancheDesktopAppIconSupported(
  globalLike: CodevalancheDesktopAppIconGlobalLike = globalThis as CodevalancheDesktopAppIconGlobalLike,
): boolean {
  return globalLike.codevalancheDesktop?.capabilities?.appIcon === true
    && typeof globalLike.codevalancheDesktop.appIcon?.get === "function"
    && typeof globalLike.codevalancheDesktop.appIcon?.set === "function"
}

function isCodevalancheDesktopAppIconSurface(value: unknown): value is CodevalancheDesktopAppIconSurface {
  return typeof value === "string"
    && (CODEVALANCHE_DESKTOP_APP_ICON_SURFACES as readonly string[]).includes(value)
}

function asObject(response: unknown): Record<string, unknown> | null {
  return response && typeof response === "object" ? (response as Record<string, unknown>) : null
}

function readIconIdFromResponse(response: unknown): CodevalancheAppIconId {
  return normalizeCodevalancheAppIconId(asObject(response)?.iconId ?? null)
}

/**
 * The surface names the host listed under `field`, in the host's order, with
 * anything the contract does not name dropped. An unknown surface is not an
 * error worth failing the whole answer over -- it is one the panel has no
 * label for, so it is simply not shown.
 *
 * Defensive rather than trusting: this array crossed a process boundary, and
 * a caller that rendered whatever arrived would be painting host-supplied
 * strings into the settings panel.
 */
export function readCodevalancheDesktopAppIconSurfaces(
  response: unknown,
  field: "applied" | "skipped",
): readonly CodevalancheDesktopAppIconSurface[] {
  const raw = asObject(response)?.[field]
  if (!Array.isArray(raw)) return []
  const surfaces: CodevalancheDesktopAppIconSurface[] = []
  for (const entry of raw) {
    if (isCodevalancheDesktopAppIconSurface(entry) && !surfaces.includes(entry)) surfaces.push(entry)
  }
  return surfaces
}

function readPersisted(response: unknown): boolean | null {
  const value = asObject(response)?.persisted
  return typeof value === "boolean" ? value : null
}

function readError(response: unknown): string | null {
  const value = asObject(response)?.error
  return typeof value === "string" && value.length > 0 ? value : null
}

function unavailable(iconId: CodevalancheAppIconId, error: string): CodevalancheDesktopAppIconResult {
  return { ok: false, iconId, applied: [], skipped: [], persisted: null, error }
}

/**
 * What the app is wearing right now, straight from the host.
 *
 * The renderer deliberately keeps no copy of its own: the icon is host state --
 * a second window, or a restart, would make a renderer-side cache disagree with
 * the dock. A read names no surfaces; only a change does.
 */
export async function readCodevalancheDesktopAppIconFromGlobal(
  globalLike: CodevalancheDesktopAppIconGlobalLike = globalThis as CodevalancheDesktopAppIconGlobalLike,
): Promise<CodevalancheDesktopAppIconResult> {
  const bridge = globalLike.codevalancheDesktop?.appIcon
  if (!isCodevalancheDesktopAppIconSupported(globalLike) || typeof bridge?.get !== "function") {
    return unavailable(DEFAULT_CODEVALANCHE_APP_ICON_ID, "app_icon_bridge_unavailable")
  }
  try {
    const response = await bridge.get()
    // A read applies nothing, so both lists are empty by construction --
    // never copied from the answer, which does not carry them.
    return {
      ok: true,
      iconId: readIconIdFromResponse(response),
      applied: [],
      skipped: [],
      persisted: null,
      error: null,
    }
  } catch {
    return unavailable(DEFAULT_CODEVALANCHE_APP_ICON_ID, "app_icon_read_failed")
  }
}

/**
 * Ask the trusted host to wear `iconId`.
 *
 * `ok: false` means the icon did NOT change, and the caller must show the
 * previous selection rather than the one the user clicked. `applied` and
 * `skipped` are the host's own account of which native surfaces the change
 * reached, so the panel can show them verbatim.
 */
export async function setCodevalancheDesktopAppIconFromGlobal(
  iconId: CodevalancheAppIconId,
  globalLike: CodevalancheDesktopAppIconGlobalLike = globalThis as CodevalancheDesktopAppIconGlobalLike,
): Promise<CodevalancheDesktopAppIconResult> {
  const bridge = globalLike.codevalancheDesktop?.appIcon
  if (!isCodevalancheDesktopAppIconSupported(globalLike) || typeof bridge?.set !== "function") {
    return unavailable(DEFAULT_CODEVALANCHE_APP_ICON_ID, "app_icon_bridge_unavailable")
  }
  const requested = normalizeCodevalancheAppIconId(iconId)
  try {
    const response = await bridge.set(requested)
    const accepted = asObject(response)?.ok === true
    return {
      ok: accepted,
      iconId: readIconIdFromResponse(response),
      // A REFUSED apply reached nothing, whatever it claims. The host's own
      // failure branches already send empty `applied` lists, but a caller
      // that trusted the array over `ok` would tell the user the taskbar
      // changed on the one answer that says it did not.
      applied: accepted ? readCodevalancheDesktopAppIconSurfaces(response, "applied") : [],
      skipped: readCodevalancheDesktopAppIconSurfaces(response, "skipped"),
      persisted: readPersisted(response),
      error: accepted ? null : readError(response) ?? "app_icon_apply_failed",
    }
  } catch {
    return unavailable(DEFAULT_CODEVALANCHE_APP_ICON_ID, "app_icon_apply_failed")
  }
}
