"use client"

import { useSyncExternalStore } from "react"

import {
  CODEVALANCHE_APPEARANCE_CODE_FONT_TOKEN,
  buildCodevalancheAppearanceThemeSeeds,
} from "./codevalancheAppearanceProjection.ts"
import {
  deriveCodevalancheFontStacks,
  resolveCodevalancheWindowMaterial,
  type CodevalancheWindowMaterial,
} from "./theme-derivation.ts"
import {
  CODEVALANCHE_THEME_PREFERENCE_STORAGE_KEY,
  CODEVALANCHE_THEME_STORAGE_KEY,
  DEFAULT_CODEVALANCHE_THEME_STATE,
  normalizeCodevalancheThemeState,
  parseStoredCodevalancheThemeStateOrNull,
  resolveCodevalancheThemeVariant,
  serializeCodevalancheThemeState,
  setCodevalancheThemePreference,
  type CodevalancheThemePreference,
  type CodevalancheThemeState,
  type CodevalancheThemeVariant,
} from "./theme-state.ts"
import { codevalancheInstallDefaultThemeState } from "./codevalancheInstallDefaultTheme.ts"
import { codevalancheDensityCssVariables } from "./codevalanche-appearance-density.ts"
import { applyTypographyScale, typographyScaleToCssVars } from "./typography-scale.ts"
import { projectStudioTheme, STUDIO_FIRST_PAINT_SCHEMA_VERSION, STUDIO_SURFACE_PROPERTIES } from "./studio-palette-projection.ts"
import { applyThemeTokens } from "./theme-tokens.ts"
import { setCodevalancheDesktopWindowMaterialFromGlobal } from "../desktop/codevalancheDesktopWindowMaterialClient.ts"
import { readRenamedWebStorageValue } from "./codevalancheRenamedWebStorage.ts"
import { announceCodevalancheDurableRendererPreference } from "./codevalancheDurableRendererPreferenceEvents.ts"

/**
 * A cache of exact, already-derived CSS values that the inline first-paint
 * script can apply before React's client modules have loaded. It is tied to the
 * serialized rich state, so an old cache is never used for a newer preference.
 */
export const CODEVALANCHE_THEME_FIRST_PAINT_STORAGE_KEY = "codevalanche-appearance-first-paint-v1"

type CodevalancheAppearanceFirstPaintVariant = {
  readonly codeThemeId: string
  readonly css: Readonly<Record<string, string>>
  readonly wantsTranslucency: boolean
}

export type CodevalancheAppearanceFirstPaintProjection = {
  readonly schemaVersion: typeof STUDIO_FIRST_PAINT_SCHEMA_VERSION
  readonly state: string
  readonly variants: Readonly<Record<CodevalancheThemeVariant, CodevalancheAppearanceFirstPaintVariant>>
}

type CodevalancheAppearanceDocumentRoot = {
  readonly classList: Pick<DOMTokenList, "toggle">
  readonly style: Pick<CSSStyleDeclaration, "setProperty" | "removeProperty">
  setAttribute(name: string, value: string): void
}

type CodevalancheAppearanceStorage = Pick<Storage, "getItem" | "setItem">

export type CodevalancheAppearanceSnapshot = {
  readonly state: CodevalancheThemeState
  readonly systemDark: boolean
  readonly variant: CodevalancheThemeVariant
}

export type CodevalancheAppearanceRuntimeEnvironment = {
  readonly root: CodevalancheAppearanceDocumentRoot | null
  readonly storage: CodevalancheAppearanceStorage | null
  readonly platform?: { readonly isElectron?: boolean; readonly isMac?: boolean }
  getSystemDark(): boolean
  subscribeToStorage(listener: (key: string) => void): () => void
  subscribeToSystemTheme(listener: () => void): () => void
}

export type CodevalancheAppearanceRuntime = {
  getSnapshot(): CodevalancheAppearanceSnapshot
  subscribe(listener: () => void): () => void
  updateState(mutator: (state: CodevalancheThemeState) => CodevalancheThemeState): CodevalancheAppearanceSnapshot
  setPreference(preference: CodevalancheThemePreference): CodevalancheAppearanceSnapshot
}

const SERVER_SNAPSHOT: CodevalancheAppearanceSnapshot = Object.freeze({
  state: DEFAULT_CODEVALANCHE_THEME_STATE,
  systemDark: false,
  variant: "light",
})

export function createCodevalancheAppearanceFirstPaintProjection(
  state: CodevalancheThemeState,
): CodevalancheAppearanceFirstPaintProjection {
  const normalized = normalizeCodevalancheThemeState(state)
  const buildVariant = (variant: CodevalancheThemeVariant): CodevalancheAppearanceFirstPaintVariant => {
    const seeds = buildCodevalancheAppearanceThemeSeeds(normalized, variant)
    const fontStacks = deriveCodevalancheFontStacks(seeds)
    return Object.freeze({
      codeThemeId: normalized.codeThemeIds[variant],
      css: Object.freeze({
        ...projectStudioTheme(seeds, variant, normalized.codeThemeIds[variant]),
        "--ui-text-scale": String(normalized.textScalePercent / 100),
        [CODEVALANCHE_APPEARANCE_CODE_FONT_TOKEN]: fontStacks.code,
        "--terminal-font-family": fontStacks.code,
        ...typographyScaleToCssVars(normalized.chatFontSizePx, normalized.terminalFontSizePx),
        ...codevalancheDensityCssVariables(normalized.uiDensity),
      }),
      wantsTranslucency: seeds.opaqueWindows === false,
    })
  }
  return Object.freeze({
    schemaVersion: STUDIO_FIRST_PAINT_SCHEMA_VERSION,
    state: serializeCodevalancheThemeState(normalized),
    variants: Object.freeze({ light: buildVariant("light"), dark: buildVariant("dark") }),
  })
}

function safeStorageRead(storage: CodevalancheAppearanceStorage | null, key: string): string | null {
  if (!storage) return null
  try {
    return storage.getItem(key)
  } catch {
    return null
  }
}

function safeStorageWrite(storage: CodevalancheAppearanceStorage | null, key: string, value: string): boolean {
  if (!storage) return true
  try {
    storage.setItem(key, value)
    return true
  } catch {
    // The live projection remains valid when storage is unavailable. The choice
    // is only lost on the next process start, never in the current session.
    return false
  }
}

/**
 * The appearance state this profile actually holds.
 *
 * Exported so the rename fallback is provable rather than only inspectable:
 * `ea39fa1a9` renamed `creator-appearance-v1` to `codevalanche-appearance-v1`,
 * and an installed user who upgraded across it kept a fully configured theme —
 * pack, seeds, fonts, density — under the old key while this read looked only
 * at the new one and reverted them to the shipped defaults.
 *
 * The bare `theme` mirror is NOT renamed and keeps its own direct read: it was
 * never part of the rename, and it is the last resort below the rich state in
 * either spelling.
 */
export function readCodevalanchePersistedAppearanceState(
  storage: CodevalancheAppearanceStorage | null,
): CodevalancheThemeState {
  const fullState = readRenamedWebStorageValue({
    storage,
    key: CODEVALANCHE_THEME_STORAGE_KEY,
    // The owning store's own parser, over the ORIGINAL bytes, answering null
    // for anything it does not recognise so unreadable legacy bytes are absent
    // rather than promoted.
    validate: (raw) => parseStoredCodevalancheThemeStateOrNull(raw),
  })
  if (fullState !== null) return fullState
  return setCodevalancheThemePreference(
    codevalancheInstallDefaultThemeState(),
    safeStorageRead(storage, CODEVALANCHE_THEME_PREFERENCE_STORAGE_KEY),
  )
}

function readPersistedState(storage: CodevalancheAppearanceStorage | null): CodevalancheThemeState {
  return readCodevalanchePersistedAppearanceState(storage)
}

function createSnapshot(state: CodevalancheThemeState, systemDark: boolean): CodevalancheAppearanceSnapshot {
  return Object.freeze({
    state,
    systemDark,
    variant: resolveCodevalancheThemeVariant(state.preference, systemDark),
  })
}

/**
 * The sole DOM projection for complete Codevalanche appearance state.
 *
 * Kept separate from storage so tests and future desktop surfaces can project a
 * known state without borrowing browser globals. A Settings view only mutates
 * state; this function is what makes that mutation visible across the product.
 */
export function applyCodevalancheAppearanceState(
  snapshot: CodevalancheAppearanceSnapshot,
  root: CodevalancheAppearanceDocumentRoot | null,
  platform: { readonly isElectron?: boolean; readonly isMac?: boolean } = {},
): void {
  if (!root) return
  const seeds = buildCodevalancheAppearanceThemeSeeds(snapshot.state, snapshot.variant)
  const themeTokens = projectStudioTheme(seeds, snapshot.variant, snapshot.state.codeThemeIds[snapshot.variant])
  const preset = Boolean(themeTokens["--cv-palette-card"])
  root.setAttribute("data-studio-palette", preset ? "preset" : "custom")
  if (!preset) for (const name of STUDIO_SURFACE_PROPERTIES) root.style.removeProperty(name)
  applyThemeTokens(root, themeTokens)
  root.style.setProperty("--ui-text-scale", String(snapshot.state.textScalePercent / 100))
  root.setAttribute("data-reduce-motion", String(snapshot.state.reduceMotion))
  if (typeof window !== "undefined" && root === document.documentElement) {
    window.dispatchEvent(new Event("codevalanche-motion-preference"))
  }
  const fontStacks = deriveCodevalancheFontStacks(seeds)
  root.style.setProperty(CODEVALANCHE_APPEARANCE_CODE_FONT_TOKEN, fontStacks.code)
  root.style.setProperty(
    "--terminal-font-family",
    fontStacks.code,
  )
  applyTypographyScale(root, snapshot.state.chatFontSizePx, snapshot.state.terminalFontSizePx)
  for (const [name, value] of Object.entries(codevalancheDensityCssVariables(snapshot.state.uiDensity))) {
    root.style.setProperty(name, value)
  }
  root.classList.toggle("dark", snapshot.variant === "dark")
  root.setAttribute("data-theme-mode", snapshot.state.preference)
  root.setAttribute("data-theme-variant", snapshot.variant)
  root.setAttribute("data-codevalanche-code-theme", snapshot.state.codeThemeIds[snapshot.variant])
  root.setAttribute("data-ui-density", snapshot.state.uiDensity)
  const material: CodevalancheWindowMaterial = resolveCodevalancheWindowMaterial(seeds, platform)
  root.setAttribute("data-window-material", material)
  if (platform.isElectron === true) {
    setCodevalancheDesktopWindowMaterialFromGlobal(
      material,
      themeTokens["--codevalanche-studio-titlebar-bg"],
    )
  }
  if (platform.isMac === true && snapshot.state.nativeFontSmoothing) {
    root.style.setProperty("-webkit-font-smoothing", "antialiased")
    root.style.setProperty("-moz-osx-font-smoothing", "grayscale")
  } else {
    root.style.removeProperty("-webkit-font-smoothing")
    root.style.removeProperty("-moz-osx-font-smoothing")
  }
}

/**
 * Creates a deterministic runtime around a browser environment. The factory is
 * public primarily so runtime behaviour can be exercised in Node without a
 * DOM shim; the application uses the singleton below.
 */
export function createCodevalancheAppearanceRuntime(
  environment: CodevalancheAppearanceRuntimeEnvironment,
): CodevalancheAppearanceRuntime {
  const listeners = new Set<() => void>()
  let started = false
  let stopStorage: (() => void) | null = null
  let stopSystemTheme: (() => void) | null = null
  let snapshot = SERVER_SNAPSHOT
  let projected = false
  let retryPersistence = false
  let firstPaint: CodevalancheAppearanceFirstPaintProjection | null = null
  let firstPaintVisualKey: string | null = null

  // Clock wording is durable state, but has no palette/typography projection.
  // Keep this key local to Appearance; it is not a universal store comparator.
  function visualKey(state: CodevalancheThemeState): string {
    return serializeCodevalancheThemeState({ ...state, timestampFormat: "locale" })
  }

  function firstPaintFor(state: CodevalancheThemeState): CodevalancheAppearanceFirstPaintProjection {
    const key = visualKey(state)
    if (!firstPaint || key !== firstPaintVisualKey) {
      firstPaint = createCodevalancheAppearanceFirstPaintProjection(state)
      firstPaintVisualKey = key
    } else {
      const serialized = serializeCodevalancheThemeState(state)
      if (firstPaint.state !== serialized) firstPaint = Object.freeze({ ...firstPaint, state: serialized })
    }
    return firstPaint
  }

  function project(nextState: CodevalancheThemeState): CodevalancheAppearanceSnapshot {
    const systemDark = environment.getSystemDark()
    const previous = snapshot
    snapshot = createSnapshot(nextState, systemDark)
    if (!projected || visualKey(previous.state) !== visualKey(nextState) || previous.systemDark !== systemDark) {
      applyCodevalancheAppearanceState(snapshot, environment.root, environment.platform)
      projected = true
    }
    return snapshot
  }

  function notify(): void {
    for (const listener of listeners) listener()
  }

  function persist(state: CodevalancheThemeState, announceStartup = false): void {
    const serialized = serializeCodevalancheThemeState(state)
    const cachedProjection = JSON.stringify(firstPaintFor(state))
    // `theme` remains a compatibility mirror for existing menus and older
    // versions. It is never the source of the rich theme state when that state
    // is present, so it cannot overwrite fonts, seeds or the selected pack.
    retryPersistence = false
    for (const [key, value] of [
      [CODEVALANCHE_THEME_STORAGE_KEY, serialized],
      [CODEVALANCHE_THEME_FIRST_PAINT_STORAGE_KEY, cachedProjection],
      [CODEVALANCHE_THEME_PREFERENCE_STORAGE_KEY, state.preference],
    ] as const) {
      const changed = safeStorageRead(environment.storage, key) !== value
      if (changed && !safeStorageWrite(environment.storage, key, value)) retryPersistence = true
      // Keep the startup handoff even when localStorage was already seeded.
      if (changed || announceStartup) announceCodevalancheDurableRendererPreference(key, value)
    }
  }

  function adoptState(candidate: CodevalancheThemeState): CodevalancheAppearanceSnapshot {
    const nextState = normalizeCodevalancheThemeState(candidate)
    if (serializeCodevalancheThemeState(nextState) === serializeCodevalancheThemeState(snapshot.state)) {
      // A failed write is not memoized as persisted. The same intent can retry
      // storage after recovery without repainting or announcing a state change.
      if (retryPersistence) persist(snapshot.state)
      return snapshot
    }
    persist(nextState)
    const nextSnapshot = project(nextState)
    notify()
    return nextSnapshot
  }

  function start(): void {
    if (started) return
    started = true
    const persistedState = readPersistedState(environment.storage)
    // Migrates a pre-cache rich state as soon as the runtime is available;
    // every subsequent navigation gets the exact pre-hydration projection.
    persist(persistedState, true)
    project(persistedState)
    stopSystemTheme = environment.subscribeToSystemTheme(() => {
      if (snapshot.state.preference !== "system" || environment.getSystemDark() === snapshot.systemDark) return
      project(snapshot.state)
      notify()
    })
    stopStorage = environment.subscribeToStorage((key) => {
      if (key === CODEVALANCHE_THEME_STORAGE_KEY) {
        const nextState = readPersistedState(environment.storage)
        adoptState(nextState)
        return
      }
      if (key !== CODEVALANCHE_THEME_PREFERENCE_STORAGE_KEY) return
      const preference = safeStorageRead(environment.storage, CODEVALANCHE_THEME_PREFERENCE_STORAGE_KEY)
      const nextState = setCodevalancheThemePreference(readPersistedState(environment.storage), preference)
      adoptState(nextState)
    })
  }

  function updateState(
    mutator: (state: CodevalancheThemeState) => CodevalancheThemeState,
  ): CodevalancheAppearanceSnapshot {
    start()
    return adoptState(mutator(snapshot.state))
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
        // Browser listeners intentionally stay alive after the final React
        // subscriber leaves. The document must continue to follow System mode
        // while a settings dialog or other consumer is unmounted.
        void stopStorage
        void stopSystemTheme
      }
    },
    updateState,
    setPreference(preference) {
      return updateState((state) => setCodevalancheThemePreference(state, preference))
    },
  }
}

function readBrowserStorage(): CodevalancheAppearanceStorage | null {
  if (typeof window === "undefined") return null
  try {
    return window.localStorage
  } catch {
    return null
  }
}

function createBrowserEnvironment(): CodevalancheAppearanceRuntimeEnvironment {
  const root = typeof document === "undefined" ? null : document.documentElement
  const query = typeof window === "undefined" || typeof window.matchMedia !== "function"
    ? null
    : window.matchMedia("(prefers-color-scheme: dark)")
  return {
    root,
    storage: readBrowserStorage(),
    platform: {
      isMac: typeof navigator !== "undefined" && /mac/i.test(navigator.platform),
      isElectron: typeof window !== "undefined"
        && (window as typeof window & { codevalancheDesktop?: { enabled?: unknown } }).codevalancheDesktop?.enabled === true,
    },
    getSystemDark() {
      return query?.matches === true
    },
    subscribeToStorage(listener) {
      if (typeof window === "undefined") return () => {}
      const handleStorage = (event: StorageEvent) => {
        if (event.key) listener(event.key)
      }
      window.addEventListener("storage", handleStorage)
      return () => window.removeEventListener("storage", handleStorage)
    },
    subscribeToSystemTheme(listener) {
      if (!query) return () => {}
      const handleChange = () => listener()
      query.addEventListener("change", handleChange)
      return () => query.removeEventListener("change", handleChange)
    },
  }
}

const browserRuntime = createCodevalancheAppearanceRuntime(createBrowserEnvironment())

export function getCodevalancheAppearanceSnapshot(): CodevalancheAppearanceSnapshot {
  return browserRuntime.getSnapshot()
}

export function getCodevalancheAppearanceServerSnapshot(): CodevalancheAppearanceSnapshot {
  return SERVER_SNAPSHOT
}

export function subscribeCodevalancheAppearance(listener: () => void): () => void {
  return browserRuntime.subscribe(listener)
}

export function updateCodevalancheAppearanceState(
  mutator: (state: CodevalancheThemeState) => CodevalancheThemeState,
): CodevalancheAppearanceSnapshot {
  return browserRuntime.updateState(mutator)
}

export function setCodevalancheAppearancePreference(
  preference: CodevalancheThemePreference,
): CodevalancheAppearanceSnapshot {
  return browserRuntime.setPreference(preference)
}

export function useCodevalancheAppearance(): CodevalancheAppearanceSnapshot & {
  readonly updateState: CodevalancheAppearanceRuntime["updateState"]
  readonly setPreference: CodevalancheAppearanceRuntime["setPreference"]
} {
  const snapshot = useSyncExternalStore(
    subscribeCodevalancheAppearance,
    getCodevalancheAppearanceSnapshot,
    getCodevalancheAppearanceServerSnapshot,
  )
  return {
    ...snapshot,
    setPreference: setCodevalancheAppearancePreference,
    updateState: updateCodevalancheAppearanceState,
  }
}
