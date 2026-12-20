"use client"

import { useSyncExternalStore } from "react"
import { CodevalancheLocalizationError } from "./localizationErrors.ts"

import {
  createDefaultCodevalancheDesktopLocalizationSettings,
  normalizeCodevalancheDesktopLocalizationSettings,
  type CodevalancheDesktopLocalizationSettings,
} from "../desktop/localization/codevalancheDesktopLocalizationSettings.ts"
import { fetchCodevalancheDesktopSettings } from "../desktop/settings/codevalancheDesktopSettingsClient.ts"
import {
  getCodevalancheLocaleDefinition,
  resolveCodevalancheLocaleFontStack,
  type CodevalancheUiLocaleTag,
} from "./codevalancheLocaleCatalog.ts"
import {
  createCodevalancheTranslator,
  type CodevalancheTranslator,
} from "./codevalancheLocaleMessages.ts"
import { loadCodevalancheLocaleBundle } from "./codevalancheLocaleBundleRegistry.ts"
import {
  readCodevalancheSystemLocales,
  resolveCodevalancheUiLocale,
  type CodevalancheUiLocaleResolution,
} from "./codevalancheLocaleResolution.ts"
import {
  projectCodevalancheTimeFormatToTimestampFormat,
  resolveCodevalancheSystemTimeZone,
  type CodevalancheTimePresentation,
} from "./codevalancheTimeFormat.ts"
import { publishCodevalancheTimePresentation } from "./codevalancheLocalePresentationRef.ts"

/**
 * The live interface language and clock, read from the settings authority.
 *
 * ONE AUTHORITY, ONE DIRECTION. This runtime never writes settings. It reads
 * `settings.json` through the existing Desktop settings client, and everything
 * downstream — the `lang` and `dir` attributes, the script font stack, and the
 * legacy appearance `timestampFormat` — is PROJECTED from that read. Saving
 * stays where every other Desktop preference saves it, in the settings dialog's
 * PUT. That is what keeps the file the only place either preference lives.
 *
 * WHY IT PROJECTS INTO THE APPEARANCE STORE. Several surfaces this work does
 * not own (Activity, the chat timeline, the changed-files card) already read
 * `timestampFormat` from the appearance store. Rewriting them here would either
 * collide with their owners or leave the new control rendering with no runtime
 * effect — which is the failure mode worth avoiding most. So the authority
 * pushes its value into that store on every load and every change, in one
 * direction only, and the Appearance panel no longer offers a control that
 * could push back.
 */

export type CodevalancheLocalizationSnapshot = {
  readonly settings: CodevalancheDesktopLocalizationSettings
  readonly resolution: CodevalancheUiLocaleResolution
  /**
   * The OS languages the resolution was computed from, most preferred first.
   * Carried so a settings control can preview what ANOTHER selection would
   * resolve to without re-reading the platform.
   */
  readonly systemLocales: readonly string[]
  readonly translator: CodevalancheTranslator
  readonly presentation: CodevalancheTimePresentation
  /** The OS zone. Reported so the UI can name it, never to override it. */
  readonly timeZone: string
  /** False until the settings authority has answered at least once. */
  readonly loaded: boolean
  /** False when the settings file cannot be written; the UI says so. */
  readonly writable: boolean
}

type LocalizationDocumentRoot = {
  readonly style: Pick<CSSStyleDeclaration, "setProperty">
  setAttribute(name: string, value: string): void
}

export type CodevalancheLocalizationRuntimeEnvironment = {
  readonly root: LocalizationDocumentRoot | null
  /** OS languages, most preferred first. Empty when the host exposes none. */
  readSystemLocales(): readonly string[]
  /** Reads the settings authority. Never writes it. */
  loadLocalization(): Promise<{
    readonly settings: CodevalancheDesktopLocalizationSettings
    readonly writable: boolean
  }>
  /** One-way bridge into the legacy appearance store. */
  projectTimestampFormat(format: "locale" | "12-hour" | "24-hour"): void
  subscribeToSettingsChanged(listener: () => void): () => void
  readTimeZone(): string
  /** Development lens only; never a persisted user preference. */
  readPseudoLocaleFlag(): boolean
}

type CodevalancheLocalizationRuntime = {
  getSnapshot(): CodevalancheLocalizationSnapshot
  subscribe(listener: () => void): () => void
  /** Re-read the authority. Returns the snapshot it produced. */
  refresh(options?: { readonly invalidate?: boolean }): Promise<CodevalancheLocalizationSnapshot>
}

export const CODEVALANCHE_LOCALE_FONT_STACK_TOKEN = "--codevalanche-locale-font-stack"

let installedLocalizationSource: CodevalancheLocalizationRuntimeEnvironment["loadLocalization"] | null = null
/** A browser entry installs its viewer authority before Studio consumers mount. */
export function installCodevalancheLocalizationSource(load: CodevalancheLocalizationRuntimeEnvironment["loadLocalization"]): () => void {
  const previous = installedLocalizationSource
  installedLocalizationSource = load
  return () => { if (installedLocalizationSource === load) installedLocalizationSource = previous }
}

function buildSnapshot(input: {
  readonly settings: CodevalancheDesktopLocalizationSettings
  readonly systemLocales: readonly string[]
  readonly timeZone: string
  readonly loaded: boolean
  readonly writable: boolean
  readonly pseudo: boolean
  readonly bundleUnavailable?: boolean
}): CodevalancheLocalizationSnapshot {
  const requestedResolution = resolveCodevalancheUiLocale({
    selection: input.settings.uiLocale,
    systemLocales: input.systemLocales,
  })
  const resolution: CodevalancheUiLocaleResolution = input.bundleUnavailable
    ? { ...requestedResolution, resolvedLocale: "en", direction: "ltr",
      usesFallback: requestedResolution.requestedLocale !== "en",
      source: requestedResolution.selection === "system" ? requestedResolution.source : "explicit_fallback" }
    : requestedResolution
  return Object.freeze({
    settings: input.settings,
    resolution,
    systemLocales: Object.freeze([...input.systemLocales]),
    translator: createCodevalancheTranslator(resolution.resolvedLocale, { pseudo: input.pseudo }),
    presentation: Object.freeze({
      locale: resolution.resolvedLocale,
      timeFormat: input.settings.timeFormat,
    }),
    timeZone: input.timeZone,
    loaded: input.loaded,
    writable: input.writable,
  })
}

const SERVER_SNAPSHOT: CodevalancheLocalizationSnapshot = buildSnapshot({
  settings: createDefaultCodevalancheDesktopLocalizationSettings(),
  systemLocales: [],
  timeZone: "UTC",
  loaded: false,
  writable: false,
  pseudo: false,
})

/**
 * Write the resolved locale onto the document.
 *
 * `lang` is what screen readers and hyphenation use; `dir` is what turns the
 * whole layout around for Arabic; the font token is what stops a Devanagari or
 * Han UI from rendering as boxes when the theme's chosen face has no glyphs for
 * the script. All three come from the RESOLVED locale, never the requested one:
 * a user reading English because Japanese is not translated yet must get
 * `lang="en"`, or a screen reader will read English text with Japanese phonemes.
 */
export function applyCodevalancheLocalizationToDocument(
  snapshot: CodevalancheLocalizationSnapshot,
  root: LocalizationDocumentRoot | null,
): void {
  if (!root) return
  const locale: CodevalancheUiLocaleTag = snapshot.resolution.resolvedLocale
  root.setAttribute("lang", locale)
  root.setAttribute("dir", snapshot.resolution.direction)
  root.setAttribute("data-codevalanche-locale", locale)
  root.setAttribute("data-codevalanche-time-format", snapshot.settings.timeFormat)
  // The script is projected as well as the stack: `app/globals.css` only puts
  // the script face ahead of the brand face for languages that need one, so a
  // Latin interface's typography is untouched.
  root.setAttribute("data-codevalanche-locale-script", getCodevalancheLocaleDefinition(locale).script)
  root.style.setProperty(CODEVALANCHE_LOCALE_FONT_STACK_TOKEN, resolveCodevalancheLocaleFontStack(locale))
}

export function createCodevalancheLocalizationRuntime(
  environment: CodevalancheLocalizationRuntimeEnvironment,
): CodevalancheLocalizationRuntime {
  const listeners = new Set<() => void>()
  let snapshot = SERVER_SNAPSHOT
  let started = false
  let confirmed = false
  // Only a settings change retires a flight; ordinary refreshes still coalesce.
  let settingsGeneration = 0
  let inFlight: Promise<CodevalancheLocalizationSnapshot> | null = null

  function project(
    settings: CodevalancheDesktopLocalizationSettings,
    loaded: boolean,
    writable: boolean,
    systemLocales: readonly string[],
    bundleUnavailable = false,
  ): CodevalancheLocalizationSnapshot {
    snapshot = buildSnapshot({
      settings,
      systemLocales,
      timeZone: environment.readTimeZone(),
      loaded,
      writable,
      pseudo: environment.readPseudoLocaleFlag(),
      bundleUnavailable,
    })
    applyCodevalancheLocalizationToDocument(snapshot, environment.root)
    publishCodevalancheTimePresentation(snapshot.presentation)
    environment.projectTimestampFormat(
      projectCodevalancheTimeFormatToTimestampFormat(settings.timeFormat),
    )
    return snapshot
  }

  function notify(): void {
    for (const listener of listeners) listener()
  }

  async function load(): Promise<CodevalancheLocalizationSnapshot> {
    if (inFlight) return inFlight
    inFlight = (async () => {
      try {
        for (;;) {
          const readingGeneration = settingsGeneration
          try {
            const result = await environment.loadLocalization()
            if (readingGeneration !== settingsGeneration) continue
            const systemLocales = environment.readSystemLocales()
            const resolution = resolveCodevalancheUiLocale({
              selection: result.settings.uiLocale,
              systemLocales,
            })
            const bundle = await loadCodevalancheLocaleBundle(resolution.resolvedLocale)
            if (!bundle) throw new CodevalancheLocalizationError("locale_bundle_unavailable")
            if (readingGeneration !== settingsGeneration) continue
            confirmed = true
            return project(result.settings, true, result.writable, systemLocales)
          } catch {
            if (readingGeneration !== settingsGeneration) continue
            if (!confirmed) {
              // Nothing was ever confirmed: show what the app shows with no
              // settings at all (the system language), still `loaded: false`
              // so nothing is published or saved as the user's document.
              const systemLocales = environment.readSystemLocales()
              const defaults = createDefaultCodevalancheDesktopLocalizationSettings()
              const resolution = resolveCodevalancheUiLocale({ selection: defaults.uiLocale, systemLocales })
              const bundle = await loadCodevalancheLocaleBundle(resolution.resolvedLocale).catch(() => null)
              if (readingGeneration !== settingsGeneration) continue
              return project(defaults, false, false, systemLocales, bundle === null)
            }
            // An unreachable authority must not strand the UI in an unrendered
            // state: keep the confirmed language on screen, and stay `loaded:
            // false` so the panel can say the settings file has not answered.
            snapshot = Object.freeze({ ...snapshot, loaded: false, writable: false })
            applyCodevalancheLocalizationToDocument(snapshot, environment.root)
            publishCodevalancheTimePresentation(snapshot.presentation)
            environment.projectTimestampFormat(
              projectCodevalancheTimeFormatToTimestampFormat(snapshot.settings.timeFormat),
            )
            return snapshot
          }
        }
      } finally {
        inFlight = null
      }
    })()
    const next = await inFlight
    notify()
    return next
  }

  function start(): void {
    if (started) return
    started = true
    // Publish only the synchronous English bundle until the settings authority
    // and selected language payload have both answered. Advertising `ar/rtl`
    // while the translator can only render English is a worse flash than the
    // short, internally consistent English fallback.
    project(snapshot.settings, false, false, [])
    environment.subscribeToSettingsChanged(() => {
      settingsGeneration++
      void load()
    })
    void load()
  }

  return {
    getSnapshot() {
      start()
      return snapshot
    },
    subscribe(listener) {
      start()
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    refresh(options) {
      start()
      if (options?.invalidate) settingsGeneration++
      return load()
    },
  }
}

/**
 * The settings client answers a failed read (an HTTP error, an exhausted
 * transport) with a fallback document of defaults and `ok: false` instead of
 * throwing. That document is not the user's settings: an unconfirmed read is a
 * read failure, so the runtime keeps what is on screen and reports
 * `loaded: false`. A confirmed read of a read-only file (`ok: true`,
 * `writable: false`) is a real answer and is projected as one.
 */
export function readCodevalancheLocalizationFromSettingsResult(result: {
  readonly ok: boolean
  readonly settings: { readonly localization?: unknown }
  readonly writable: boolean
  readonly error?: string | null
}): { readonly settings: CodevalancheDesktopLocalizationSettings; readonly writable: boolean } {
  if (result.ok !== true) {
    const code = result.error || "settings_read_failed"
    throw new CodevalancheLocalizationError(code, code)
  }
  return {
    settings: normalizeCodevalancheDesktopLocalizationSettings(result.settings.localization),
    writable: result.writable,
  }
}

/**
 * A read the settings client cancelled because the session changed while it
 * was in flight (sign-in finishing during boot) says nothing about the
 * person's settings. Read again under the new session, a bounded number of
 * times, instead of showing the system language until the next settings
 * change.
 */
export async function readCodevalancheLocalizationWithSessionRetry(
  read: () => Promise<Parameters<typeof readCodevalancheLocalizationFromSettingsResult>[0]>,
  attempts = 3,
): Promise<ReturnType<typeof readCodevalancheLocalizationFromSettingsResult>> {
  for (let attempt = 1; ; attempt += 1) {
    const result = await read()
    if (result.ok === true || result.error !== "settings_request_cancelled" || attempt >= attempts) {
      return readCodevalancheLocalizationFromSettingsResult(result)
    }
  }
}

function readBrowserRoot(): LocalizationDocumentRoot | null {
  return typeof document === "undefined" ? null : document.documentElement
}

function createBrowserEnvironment(): CodevalancheLocalizationRuntimeEnvironment {
  return {
    root: readBrowserRoot(),
    readSystemLocales() {
      return readCodevalancheSystemLocales()
    },
    async loadLocalization() {
      if (installedLocalizationSource) return installedLocalizationSource()
      return readCodevalancheLocalizationWithSessionRetry(() => fetchCodevalancheDesktopSettings())
    },
    projectTimestampFormat(format) {
      // Imported lazily so this module stays loadable outside a browser: the
      // appearance runtime reaches for browser globals at import time.
      void import("../ui/codevalancheAppearanceRuntime.ts").then((appearance) =>
        import("../ui/theme-state.ts").then((themeState) => {
          appearance.updateCodevalancheAppearanceState((state) =>
            themeState.setCodevalancheTimestampFormat(state, format))
        })
      ).catch(() => {
        // The projection is a convenience for surfaces that have not migrated.
        // Failing it must never take the language change down with it.
      })
    },
    subscribeToSettingsChanged(listener) {
      if (typeof window === "undefined") return () => {}
      window.addEventListener("codevalanche-desktop-settings-changed", listener)
      return () => window.removeEventListener("codevalanche-desktop-settings-changed", listener)
    },
    readTimeZone() {
      return resolveCodevalancheSystemTimeZone()
    },
    readPseudoLocaleFlag() {
      if (typeof window === "undefined") return false
      return (window as typeof window & { codevalanchePseudolocale?: unknown }).codevalanchePseudolocale === true
    },
  }
}

const browserRuntime = createCodevalancheLocalizationRuntime(createBrowserEnvironment())

export function getCodevalancheLocalizationSnapshot(): CodevalancheLocalizationSnapshot {
  return browserRuntime.getSnapshot()
}

export function getCodevalancheLocalizationServerSnapshot(): CodevalancheLocalizationSnapshot {
  return SERVER_SNAPSHOT
}

export function subscribeCodevalancheLocalization(listener: () => void): () => void {
  return browserRuntime.subscribe(listener)
}

export function refreshCodevalancheLocalization(options?: { readonly invalidate?: boolean }): Promise<CodevalancheLocalizationSnapshot> {
  return browserRuntime.refresh(options)
}

export function useCodevalancheLocalization(): CodevalancheLocalizationSnapshot {
  return useSyncExternalStore(
    subscribeCodevalancheLocalization,
    getCodevalancheLocalizationSnapshot,
    getCodevalancheLocalizationServerSnapshot,
  )
}

export function useCodevalancheTextDirection(): "ltr" | "rtl" {
  return useCodevalancheLocalization().resolution.direction
}
