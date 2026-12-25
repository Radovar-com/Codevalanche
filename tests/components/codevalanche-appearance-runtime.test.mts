import assert from "node:assert/strict"
import fs from "node:fs/promises"
import path from "node:path"
import test from "node:test"
import vm from "node:vm"

import {
  applyCodevalancheAppearanceState,
  createCodevalancheAppearanceFirstPaintProjection,
  createCodevalancheAppearanceRuntime,
  type CodevalancheAppearanceRuntimeEnvironment,
} from "../../lib/ui/codevalancheAppearanceRuntime.ts"
import {
  DEFAULT_CODEVALANCHE_THEME_STATE,
  getCodevalancheCodeThemeSeeds,
  serializeCodevalancheThemeState,
  setCodevalancheChatFontSize,
  setCodevalancheNativeFontSmoothing,
  setCodevalancheTerminalFontFamily,
  setCodevalancheTerminalFontSize,
  setCodevalancheThemeCodeThemeId,
  setCodevalancheThemePreference,
  setCodevalancheUiDensity,
  updateCodevalancheThemeSeeds,
} from "../../lib/ui/theme-state.ts"
import {
  listCodevalancheOnboardingAccents,
} from "../../app/studio/_components/codevalancheAppearanceSettingsModel.ts"
import { CODEVALANCHE_THEME_BOOT_SCRIPT } from "../../lib/theme-script-source.ts"

const REPO_ROOT = path.join(import.meta.dirname, "..", "..")
const THEME_PROVIDER_PATH = path.join(REPO_ROOT, "lib", "theme-provider.tsx")
const THEME_SCRIPT_PATH = path.join(REPO_ROOT, "lib", "theme-script-source.ts")
const ROOT_LAYOUT_PATH = path.join(REPO_ROOT, "app", "layout.tsx")

type FakeRoot = {
  attributes: Map<string, string>
  classes: Set<string>
  styleValues: Map<string, string>
  style: CSSStyleDeclaration
  classList: DOMTokenList
  setAttribute(name: string, value: string): void
}

function createFakeRoot(): FakeRoot {
  const attributes = new Map<string, string>()
  const classes = new Set<string>()
  const styleValues = new Map<string, string>()
  return {
    attributes,
    classes,
    styleValues,
    style: {
      setProperty(name: string, value: string) {
        styleValues.set(name, value)
      },
      removeProperty(name: string) {
        styleValues.delete(name)
        return ""
      },
    } as CSSStyleDeclaration,
    classList: {
      toggle(name: string, enabled?: boolean) {
        if (enabled) classes.add(name)
        else classes.delete(name)
        return enabled === true
      },
    } as DOMTokenList,
    setAttribute(name: string, value: string) {
      attributes.set(name, value)
    },
  }
}

function createEnvironment(input?: {
  appearance?: string | null
  legacyTheme?: string | null
  isMac?: boolean
  systemDark?: boolean
}): {
  environment: CodevalancheAppearanceRuntimeEnvironment
  emitStorage(key: string): void
  emitSystemDark(next: boolean): void
  root: FakeRoot
  storage: Map<string, string>
} {
  const root = createFakeRoot()
  const storage = new Map<string, string>()
  if (input?.appearance !== null && input?.appearance !== undefined) {
    storage.set("codevalanche-appearance-v1", input.appearance)
  }
  if (input?.legacyTheme !== null && input?.legacyTheme !== undefined) {
    storage.set("theme", input.legacyTheme)
  }
  let systemDark = input?.systemDark === true
  const systemListeners = new Set<() => void>()
  const storageListeners = new Set<(key: string) => void>()
  return {
    environment: {
      root,
      storage: {
        getItem(key) {
          return storage.get(key) ?? null
        },
        setItem(key, value) {
          storage.set(key, value)
        },
      },
      getSystemDark() {
        return systemDark
      },
      subscribeToStorage(listener) {
        storageListeners.add(listener)
        return () => storageListeners.delete(listener)
      },
      subscribeToSystemTheme(listener) {
        systemListeners.add(listener)
        return () => systemListeners.delete(listener)
      },
      platform: { isMac: input?.isMac === true },
    },
    emitStorage(key) {
      for (const listener of storageListeners) listener(key)
    },
    emitSystemDark(next) {
      systemDark = next
      for (const listener of systemListeners) listener()
    },
    root,
    storage,
  }
}

async function runThemeFirstPaint(state: typeof DEFAULT_CODEVALANCHE_THEME_STATE, input?: { isMac?: boolean; systemDark?: boolean }) {
  // The bootstrap moved out of `theme-script.tsx` into its own module so it can
  // be imported and executed instead of scraped back out of a template literal.
  // The escape processing this used to model by re-evaluating that literal
  // (notably `\\n`/`\\r` inside the sanitizer regexp) is now the module
  // loader's, which is the same processing the browser sees.
  const script = CODEVALANCHE_THEME_BOOT_SCRIPT
  const root = createFakeRoot()
  const serializedState = serializeCodevalancheThemeState(state)
  const storage = new Map([
    ["codevalanche-appearance-v1", serializedState],
    ["codevalanche-appearance-first-paint-v1", JSON.stringify(createCodevalancheAppearanceFirstPaintProjection(state))],
  ])
  vm.runInNewContext(script, {
    Number,
    document: { documentElement: root },
    localStorage: { getItem: (key: string) => storage.get(key) ?? null },
    navigator: { platform: input?.isMac === true ? "MacIntel" : "Win32" },
    window: { matchMedia: () => ({ matches: input?.systemDark === true }) },
  })
  return root
}

test("a saved full appearance state applies outside Settings", () => {
  const state = setCodevalancheThemeCodeThemeId(
    setCodevalancheThemePreference(DEFAULT_CODEVALANCHE_THEME_STATE, "dark"),
    "dark",
    "ruby",
  )
  const fixture = createEnvironment({ appearance: JSON.stringify(state) })
  const runtime = createCodevalancheAppearanceRuntime(fixture.environment)

  const snapshot = runtime.getSnapshot()

  assert.equal(snapshot.variant, "dark")
  assert.equal(fixture.root.classes.has("dark"), true)
  assert.equal(fixture.root.styleValues.get("--ui-bg-surface"), "#1f1e1f")
  assert.equal(fixture.root.attributes.get("data-codevalanche-code-theme"), "ruby")
  assert.equal(fixture.root.attributes.get("data-window-material"), "opaque")
})

test("Surface and Text seed edits project the Studio chrome tokens that render visible panels", () => {
  const state = updateCodevalancheThemeSeeds(DEFAULT_CODEVALANCHE_THEME_STATE, "light", {
    surface: "#f7ead4",
    ink: "#1d2939",
  })
  const fixture = createEnvironment({ appearance: JSON.stringify(state) })
  const runtime = createCodevalancheAppearanceRuntime(fixture.environment)

  runtime.getSnapshot()

  assert.equal(fixture.root.styleValues.get("--ui-bg-surface"), "#f7ead4")
  assert.equal(fixture.root.styleValues.get("--ui-text-primary"), "#1d2939")
  assert.equal(fixture.root.styleValues.get("--codevalanche-studio-panel-bg"), "#f7ead4")
  assert.equal(fixture.root.styleValues.get("--codevalanche-studio-titlebar-fg"), "#1d2939")
})

test("Electron receives the exact rendered title-bar color instead of the panel surface", () => {
  const root = createFakeRoot()
  const calls: Array<{ material: string; backgroundColor: string }> = []
  const previousDesktopBridge = Reflect.get(globalThis, "codevalancheDesktop")
  Reflect.set(globalThis, "codevalancheDesktop", {
    capabilities: { windowMaterial: true },
    windowMaterial: {
      set(material: string, backgroundColor: string) {
        calls.push({ material, backgroundColor })
      },
    },
  })

  try {
    const state = setCodevalancheThemePreference(DEFAULT_CODEVALANCHE_THEME_STATE, "dark")
    applyCodevalancheAppearanceState(
      { state, systemDark: false, variant: "dark" },
      root,
      { isElectron: true, isMac: false },
    )
  } finally {
    if (previousDesktopBridge === undefined) Reflect.deleteProperty(globalThis, "codevalancheDesktop")
    else Reflect.set(globalThis, "codevalancheDesktop", previousDesktopBridge)
  }

  // The owner's default exterior palette is shared with the native title bar.
  assert.equal(root.styleValues.get("--codevalanche-studio-titlebar-bg"), "#070707")
  assert.deepEqual(calls, [{ material: "opaque", backgroundColor: "#070707" }])
})

test("a mutation persists the full state and notifies subscribers", () => {
  const fixture = createEnvironment()
  const runtime = createCodevalancheAppearanceRuntime(fixture.environment)
  const seen: string[] = []
  const unsubscribe = runtime.subscribe(() => seen.push(runtime.getSnapshot().state.codeThemeIds.dark))

  runtime.updateState((state) => setCodevalancheThemeCodeThemeId(state, "dark", "ruby"))
  unsubscribe()

  assert.deepEqual(seen, ["ruby"])
  assert.match(fixture.storage.get("codevalanche-appearance-v1") ?? "", /ruby/)
  assert.equal(fixture.storage.get("theme"), "system")
})

test("the legacy preference migrates without discarding its choice", () => {
  const fixture = createEnvironment({ legacyTheme: "dark" })
  const runtime = createCodevalancheAppearanceRuntime(fixture.environment)

  const snapshot = runtime.getSnapshot()

  assert.equal(snapshot.state.preference, "dark")
  assert.equal(snapshot.state.codeThemeIds.dark, "codevalanche")
  assert.equal(fixture.root.classes.has("dark"), true)
})

test("system mode reprojects the saved light and dark packs when the OS changes", () => {
  const state = setCodevalancheThemeCodeThemeId(DEFAULT_CODEVALANCHE_THEME_STATE, "dark", "ruby")
  const fixture = createEnvironment({ appearance: JSON.stringify(state), systemDark: false })
  const runtime = createCodevalancheAppearanceRuntime(fixture.environment)
  const variants: string[] = []
  const unsubscribe = runtime.subscribe(() => variants.push(runtime.getSnapshot().variant))

  assert.equal(runtime.getSnapshot().variant, "light")
  fixture.emitSystemDark(true)
  unsubscribe()

  assert.deepEqual(variants, ["dark"])
  assert.equal(fixture.root.styleValues.get("--ui-bg-surface"), "#1f1e1f")
})

test("an external full-state storage update applies the selected pack", () => {
  const fixture = createEnvironment()
  const runtime = createCodevalancheAppearanceRuntime(fixture.environment)
  runtime.subscribe(() => {})
  const state = setCodevalancheThemeCodeThemeId(
    setCodevalancheThemePreference(DEFAULT_CODEVALANCHE_THEME_STATE, "dark"),
    "dark",
    "ruby",
  )
  fixture.storage.set("codevalanche-appearance-v1", JSON.stringify(state))
  fixture.emitStorage("codevalanche-appearance-v1")

  assert.equal(runtime.getSnapshot().state.codeThemeIds.dark, "ruby")
  assert.equal(fixture.root.styleValues.get("--ui-bg-surface"), "#1f1e1f")
})

test("an external full-state update refreshes the restart first-paint projection", () => {
  const fixture = createEnvironment()
  const runtime = createCodevalancheAppearanceRuntime(fixture.environment)
  runtime.subscribe(() => {})
  const state = setCodevalancheThemeCodeThemeId(
    setCodevalancheThemePreference(DEFAULT_CODEVALANCHE_THEME_STATE, "dark"),
    "dark",
    "ruby",
  )
  const serializedState = serializeCodevalancheThemeState(state)

  fixture.storage.set("codevalanche-appearance-v1", serializedState)
  fixture.emitStorage("codevalanche-appearance-v1")

  const firstPaint = JSON.parse(
    fixture.storage.get("codevalanche-appearance-first-paint-v1") ?? "null",
  ) as ReturnType<typeof createCodevalancheAppearanceFirstPaintProjection> | null
  assert.equal(firstPaint?.state, serializedState)
  assert.equal(firstPaint?.variants.dark.codeThemeId, "ruby")
  assert.equal(firstPaint?.variants.dark.css["--ui-bg-surface"], "#1f1e1f")
})

test("global appearance preferences project typography, density and a safe terminal font stack", () => {
  const state = setCodevalancheNativeFontSmoothing(
    setCodevalancheTerminalFontFamily(
      setCodevalancheTerminalFontSize(
        setCodevalancheChatFontSize(
          setCodevalancheUiDensity(DEFAULT_CODEVALANCHE_THEME_STATE, "spacious"),
          18,
        ),
        15,
      ),
      "Fira Code",
    ),
    true,
  )
  const fixture = createEnvironment({ appearance: JSON.stringify(state) })
  const runtime = createCodevalancheAppearanceRuntime(fixture.environment)

  runtime.getSnapshot()

  assert.equal(fixture.root.attributes.get("data-ui-density"), "spacious")
  assert.equal(fixture.root.styleValues.get("--codevalanche-density-scale"), "1.125")
  assert.equal(fixture.root.styleValues.get("--type-body"), "18px")
  assert.equal(fixture.root.styleValues.get("--terminal-font-size-px"), "15px")
  assert.equal(fixture.root.styleValues.get("--terminal-font-family"), fixture.root.styleValues.get("--codevalanche-code-font-family"))
  assert.equal(fixture.root.styleValues.get("-webkit-font-smoothing"), undefined)
})

test("native font smoothing follows the saved setting only on macOS", () => {
  const enabled = setCodevalancheNativeFontSmoothing(DEFAULT_CODEVALANCHE_THEME_STATE, true)
  const fixture = createEnvironment({ appearance: JSON.stringify(enabled), isMac: true })
  const runtime = createCodevalancheAppearanceRuntime(fixture.environment)

  runtime.getSnapshot()
  assert.equal(fixture.root.styleValues.get("-webkit-font-smoothing"), "antialiased")
  assert.equal(fixture.root.styleValues.get("-moz-osx-font-smoothing"), "grayscale")

  runtime.updateState((state) => setCodevalancheNativeFontSmoothing(state, false))
  assert.equal(fixture.root.styleValues.get("-webkit-font-smoothing"), undefined)
  assert.equal(fixture.root.styleValues.get("-moz-osx-font-smoothing"), undefined)
})

test("the legacy theme provider is a compatibility view over the appearance runtime", async () => {
  const source = await fs.readFile(THEME_PROVIDER_PATH, "utf8")

  assert.match(source, /subscribeCodevalancheAppearance/)
  assert.match(source, /getCodevalancheAppearanceSnapshot/)
  assert.match(source, /setCodevalancheAppearancePreference/)
  assert.match(source, /useSyncExternalStore/)
  assert.doesNotMatch(source, /localStorage\.setItem\(STORAGE_KEY/)
})

test("the root layout inherits the live interface-font token instead of pinning the bundled font", async () => {
  const source = await fs.readFile(ROOT_LAYOUT_PATH, "utf8")

  assert.match(source, /fontFamily:\s*["']var\(--brand-font-family\)["']/)
  assert.doesNotMatch(source, /<body\s+className=\{`\$\{codevalancheFont\.className\}/)
})

test("first paint reads the full appearance storage key before the legacy mode key", async () => {
  const source = await fs.readFile(THEME_SCRIPT_PATH, "utf8")

  assert.match(source, /codevalanche-appearance-v1/)
  assert.match(source, /data-theme-mode/)
  assert.match(source, /data-theme-variant/)
  assert.match(source, /data-codevalanche-code-theme/)
  assert.match(source, /data-ui-density/)
  assert.match(source, /--terminal-font-size-px/)
  assert.match(source, /--terminal-font-family/)
  assert.match(source, /data-window-material/)
})

test("first paint projects persisted terminal appearance without waiting for React", async () => {
  const state = setCodevalancheNativeFontSmoothing(
    setCodevalancheTerminalFontFamily(
      setCodevalancheTerminalFontSize(setCodevalancheUiDensity(DEFAULT_CODEVALANCHE_THEME_STATE, "compact"), 15),
      "Fira Code",
    ),
    true,
  )

  const root = await runThemeFirstPaint(state, { isMac: true })

  assert.equal(root.attributes.get("data-ui-density"), "compact")
  assert.equal(root.styleValues.get("--terminal-font-size-px"), "15px")
  assert.equal(root.styleValues.get("--terminal-font-family"), root.styleValues.get("--codevalanche-code-font-family"))
  assert.equal(root.styleValues.get("-webkit-font-smoothing"), "antialiased")
})

test("first paint restores the complete cached variant projection before React hydrates", async () => {
  const state = setCodevalancheThemeCodeThemeId(
    setCodevalancheChatFontSize(DEFAULT_CODEVALANCHE_THEME_STATE, 18),
    "dark",
    "ruby",
  )
  const root = await runThemeFirstPaint(state, { systemDark: true })

  assert.equal(root.attributes.get("data-theme-variant"), "dark")
  assert.equal(root.styleValues.get("--ui-bg-surface"), "#1f1e1f")
  assert.equal(root.styleValues.get("--codevalanche-code-font-family"), "ui-monospace, SFMono-Regular, \"SF Mono\", Menlo, Consolas, \"Codevalanche Linux Mono\", \"Ubuntu Sans Mono\", \"Ubuntu Mono\", \"Liberation Mono\", monospace")
  assert.equal(root.styleValues.get("--type-body"), "18px")
  assert.equal(root.styleValues.get("--codevalanche-density-row-height"), "2rem")
})

function withInstallDefault<T>(theme: string | undefined, run: () => T): T {
  if (theme === undefined) return run()
  Reflect.set(globalThis, "codevalancheDefaultTheme", theme)
  try {
    return run()
  } finally {
    Reflect.deleteProperty(globalThis, "codevalancheDefaultTheme")
  }
}

function bootScriptPaint(input: { theme?: string; saved?: string; systemDark: boolean }) {
  const root = createFakeRoot()
  vm.runInNewContext(CODEVALANCHE_THEME_BOOT_SCRIPT, {
    Number,
    document: { documentElement: root },
    localStorage: { getItem: (key: string) => (key === "codevalanche-appearance-v1" ? input.saved ?? null : null) },
    navigator: { platform: "Win32" },
    window: { matchMedia: () => ({ matches: input.systemDark }), codevalancheDefaultTheme: input.theme },
  })
  return root
}

test("a new installation starts on Onyx in the system's mode, from the first paint on", () => {
  for (const systemDark of [false, true]) {
    const variant = systemDark ? "dark" : "light"
    const fixture = createEnvironment({ systemDark })
    const snapshot = withInstallDefault("onyx", () => createCodevalancheAppearanceRuntime(fixture.environment).getSnapshot())
    const firstPaint = bootScriptPaint({ theme: "onyx", systemDark })

    assert.equal(snapshot.state.preference, "system")
    assert.equal(snapshot.variant, variant)
    assert.deepEqual(snapshot.state.codeThemeIds, { light: "onyx", dark: "onyx" })
    assert.equal(fixture.root.attributes.get("data-studio-palette"), "preset")
    assert.equal(firstPaint.attributes.get("data-codevalanche-code-theme"), "onyx")
    // The first paint and the running app agree, so nothing changes colour in between.
    for (const name of ["--ui-bg-page", "--ui-text-primary", "--ui-brand-accent", "--codevalanche-studio-titlebar-bg", "--codevalanche-studio-sidebar-bg"]) {
      assert.ok(firstPaint.styleValues.get(name), name)
      assert.equal(firstPaint.styleValues.get(name), fixture.root.styleValues.get(name), `${variant} ${name}`)
    }
  }
})

test("an installation from before Onyx keeps Codevalanche when no theme was ever saved", () => {
  for (const systemDark of [false, true]) {
    const fixture = createEnvironment({ systemDark })
    const snapshot = createCodevalancheAppearanceRuntime(fixture.environment).getSnapshot()

    assert.deepEqual(snapshot.state, DEFAULT_CODEVALANCHE_THEME_STATE)
    assert.equal(bootScriptPaint({ systemDark }).attributes.get("data-codevalanche-code-theme"), "codevalanche")
  }
})

test("a saved theme wins over the one the installation starts on", () => {
  const saved = serializeCodevalancheThemeState(DEFAULT_CODEVALANCHE_THEME_STATE)
  const fixture = createEnvironment({ appearance: saved })
  const snapshot = withInstallDefault("onyx", () => createCodevalancheAppearanceRuntime(fixture.environment).getSnapshot())

  assert.deepEqual(snapshot.state.codeThemeIds, { light: "codevalanche", dark: "codevalanche" })
  assert.equal(bootScriptPaint({ theme: "onyx", saved, systemDark: true }).attributes.get("data-codevalanche-code-theme"), "codevalanche")
})

test("the first-run setup shows the accent of the theme in use among its choices", () => {
  for (const variant of ["light", "dark"] as const) {
    for (const id of ["onyx", "codevalanche"]) {
      const accents = listCodevalancheOnboardingAccents(id, variant)
      assert.ok(accents.some((preset) => preset.value === getCodevalancheCodeThemeSeeds(id, variant).accent), `${id} ${variant}`)
      assert.ok(accents.length <= 8, "a row of at most eight swatches")
    }
  }
})
