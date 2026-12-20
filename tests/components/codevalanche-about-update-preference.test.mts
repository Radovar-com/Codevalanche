import assert from "node:assert/strict"
import { existsSync, readFileSync } from "node:fs"
import { createRequire } from "node:module"
import path from "node:path"
import test from "node:test"

import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import ts from "typescript"

import * as automaticUpdateModule from "../../lib/desktop/updates/codevalancheDesktopUpdateAutoDownload.ts"
import { CODEVALANCHE_LOCALE_BUNDLE_EN } from "../../lib/localization/bundles/en.ts"

const ROOT = path.join(import.meta.dirname, "..", "..")
const COMPONENT_PATH = "app/studio/settings/_components/CodevalancheDesktopSettingsUpdatesSection.tsx"
const PANEL_PATH = "app/studio/settings/_components/CodevalancheDesktopSettingsPanel.tsx"
const nodeRequire = createRequire(import.meta.url)

// The shipped English words, so the promise checked below is the one the person reads.
const copy: Record<string, string> = Object.fromEntries(
  [
    "settings.updates.automaticDownload.label",
    "settings.updates.automaticDownload.description",
    "settings.updates.automaticDownload.descriptionOneClick",
    "settings.updates.automaticDownload.compactDescription",
    "settings.updates.automaticDownload.explicitRestart",
    "settings.updates.delivery.unavailable",
    "settings.updates.delivery.checking",
    "settings.updates.delivery.failed",
  ].map((key) => [key, String(CODEVALANCHE_LOCALE_BUNDLE_EN.messages[key as keyof typeof CODEVALANCHE_LOCALE_BUNDLE_EN.messages])]),
)

function requireComponent(): Record<string, unknown> | null {
  const absolute = path.join(ROOT, COMPONENT_PATH)
  if (!existsSync(absolute)) return null
  const source = readFileSync(absolute, "utf8")
  const compiled = ts.transpileModule(source, {
    compilerOptions: {
      esModuleInterop: true,
      jsx: ts.JsxEmit.ReactJSX,
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
    fileName: COMPONENT_PATH,
  }).outputText
  const moduleRecord = { exports: {} as Record<string, unknown> }
  const runtimeRequire = (specifier: string) => {
    if (specifier === "react" || specifier === "react/jsx-runtime") return nodeRequire(specifier)
    if (specifier.includes("components/ui/switch")) {
      return { Switch: (props: Record<string, unknown>) => createElement("button", props) }
    }
    if (specifier.includes("codevalancheLocalizationRuntime")) {
      return { useCodevalancheLocalization: () => ({ translator: { t: (key: string) => copy[key] ?? key } }) }
    }
    if (specifier.includes("codevalancheDesktopUpdateAutoDownload")) {
      // The real constructor: the marker it writes is persisted data.
      return {
        createCodevalancheDesktopUpdateSettings: automaticUpdateModule.createCodevalancheDesktopUpdateSettings,
        runCodevalancheDesktopAutomaticUpdateDownload: async () => ({ outcome: "disabled" }),
      }
    }
    if (specifier.includes("codevalancheDesktopUpdateStateOwner")) {
      // H26: the section subscribes to the one owner of the update state
      // instead of reading it itself. This render is static, so the owner only
      // has to exist and answer "nothing known yet".
      return {
        getCodevalancheDesktopUpdateStateOwner: () => ({
          snapshot: () => null,
          subscribe: () => () => {},
          observe: () => ({ setIntervalMs() {}, release() {} }),
          publishCommandResult() {},
          refreshNow: async () => {},
        }),
      }
    }
    if (specifier.includes("codevalancheDesktopStagedInstallClient")) {
      return { checkCodevalancheDesktopUpdateInstallsAtQuit: async () => true }
    }
    if (specifier.includes("codevalancheDesktopUpdateUiContract")) {
      return {
        isCodevalancheDesktopUpdateReadyToInstall: (status: string) => status === "ready_to_install",
        isCodevalancheDesktopUpdateSurfaceAvailable: () => true,
        readCodevalancheDesktopUpdateState: async () => ({ status: "idle", enabled: true, latestVersion: "" }),
        sendCodevalancheDesktopUpdateCommand: async () => ({ ok: true, state: { status: "up-to-date", enabled: true, latestVersion: "" } }),
      }
    }
    // Linux 1.1.85.2: the section asks which platform it runs on (pure reader of the desktop marker).
    if (specifier === "@/lib/desktop/codevalancheDesktopModeClient") return nodeRequire("../../lib/desktop/codevalancheDesktopModeClient.ts")
    throw new Error(`Unmocked dependency for ${COMPONENT_PATH}: ${specifier}`)
  }
  new Function("require", "module", "exports", compiled)(runtimeRequire, moduleRecord, moduleRecord.exports)
  return moduleRecord.exports
}

function render(input: Record<string, unknown>): string {
  const loaded = requireComponent()
  assert.ok(loaded, `${COMPONENT_PATH} is missing`)
  if (!loaded) return ""
  const Component = loaded.CodevalancheDesktopSettingsUpdatesSection as never
  return renderToStaticMarkup(createElement(Component, input as never))
}

test("About names the one application-update preference and renders it off", () => {
  const markup = render({
    settings: { automaticDownload: false },
    canSave: true,
    isSaving: false,
    deliveryAvailability: "available",
    onChange: () => undefined,
  })
  assert.match(markup, /Update automatically/)
  assert.match(markup, /aria-checked="false"/)
})

test("the About toggle reflects persisted consent", () => {
  const markup = render({
    settings: { automaticDownload: true },
    canSave: true,
    isSaving: false,
    deliveryAvailability: "available",
    onChange: () => undefined,
  })
  assert.match(markup, /aria-checked="true"/)
})

test("the toggle publishes only the next automatic-update preference, marked as the person's choice", () => {
  const loaded = requireComponent()
  assert.ok(loaded, `${COMPONENT_PATH} is missing`)
  if (!loaded) return
  const build = loaded.buildCodevalancheDesktopAutomaticUpdatePreference as (checked: boolean) => unknown
  // Owner, 10 Oct 2026: without the marker a saved "off" would be read as a
  // pre-migration profile and flipped back on.
  assert.deepEqual(build(true), { automaticDownload: true, automaticDownloadMigration: "default-on-2026-10-10" })
  assert.deepEqual(build(false), { automaticDownload: false, automaticDownloadMigration: "default-on-2026-10-10" })
})

test("the toggle keeps every other field of the updates block it writes", () => {
  const loaded = requireComponent()
  assert.ok(loaded, `${COMPONENT_PATH} is missing`)
  if (!loaded) return
  const build = loaded.buildCodevalancheDesktopAutomaticUpdatePreference as (checked: boolean, current?: unknown) => unknown
  // Another lane's preference in the same block (the CLI lane) survives the switch.
  assert.deepEqual(
    build(false, { automaticDownload: true, automaticDownloadMigration: "default-on-2026-10-10", automaticCliUpdates: false }),
    { automaticDownload: false, automaticDownloadMigration: "default-on-2026-10-10", automaticCliUpdates: false },
  )
})

test("owner, 10 Oct 2026: the preference says updates download by themselves and install when you quit, never mid-run, never with a relaunch", () => {
  const markup = render({
    settings: { automaticDownload: true },
    canSave: true,
    isSaving: false,
    deliveryAvailability: "available",
    onChange: () => undefined,
  })
  assert.match(markup, /Download in the background; install when you quit/ )
  // The install happens at quit; nothing restarts the app by itself.
  assert.doesNotMatch(markup, /automatically restart|restarts automatically/i)
  assert.doesNotMatch(markup, /Installation and restart always require you/)
})

test("unavailable delivery is stated and offers no fake check or download action", () => {
  const markup = render({
    settings: { automaticDownload: false },
    canSave: true,
    isSaving: false,
    deliveryAvailability: "unavailable",
    onChange: () => undefined,
  })
  assert.match(markup, /Automatic update delivery is unavailable in this build/)
  assert.match(markup, /disabled=""/)
  assert.doesNotMatch(markup, />Check now</)
  assert.doesNotMatch(markup, />Download now</)
})

test("persisted ON consent remains visible and can be turned off while delivery is unavailable", () => {
  const markup = render({
    settings: { automaticDownload: true },
    canSave: true,
    isSaving: false,
    deliveryAvailability: "unavailable",
    onChange: () => undefined,
  })
  assert.match(markup, /aria-checked="true"/)
  assert.doesNotMatch(markup, /disabled=""/)
  assert.match(markup, /Automatic update delivery is unavailable in this build/)
})

test("unwritable or saving settings disable the preference control", () => {
  for (const props of [
    { canSave: false, isSaving: false },
    { canSave: true, isSaving: true },
  ]) {
    const markup = render({
      settings: { automaticDownload: false },
      deliveryAvailability: "available",
      onChange: () => undefined,
      ...props,
    })
    assert.match(markup, /disabled=""/)
  }
})

test("the Settings panel keeps the existing manual update card and adds the About preference", () => {
  assert.ok(existsSync(path.join(ROOT, COMPONENT_PATH)), `${COMPONENT_PATH} is missing`)
  const panel = readFileSync(path.join(ROOT, PANEL_PATH), "utf8")
  assert.match(panel, /CodevalancheDesktopSettingsUpdatesSection/)
  assert.match(panel, /CodevalancheDesktopUpdateDownloadCard/)
  assert.match(panel, /normalizeCodevalancheDesktopUpdateSettings/)
  assert.match(panel, /onUpdatesChange/)
})

test("the CLI section's automatic CLI update switch reflects the setting and saves only through the dialog's callback", () => {
  const loaded = requireComponent()
  assert.ok(loaded, `${COMPONENT_PATH} is missing`)
  if (!loaded) return
  const Switch = loaded.CodevalancheDesktopSettingsCliAutoUpdateSwitch as never
  assert.ok(Switch, "CodevalancheDesktopSettingsCliAutoUpdateSwitch is exported")
  const markup = (props: Record<string, unknown>) => renderToStaticMarkup(createElement(Switch, { canSave: true, isSaving: false, onChange: () => undefined, ...props } as never))
  const on = markup({ enabled: true })
  assert.match(on, /data-action="toggle-automatic-cli-updates"/)
  assert.match(on, /aria-checked="true"/)
  assert.match(on, /settings\.cli\.autoUpdate\.label/)
  assert.doesNotMatch(on, /disabled=""/)
  assert.match(markup({ enabled: false }), /aria-checked="false"/)
  assert.match(markup({ enabled: true, canSave: false }), /disabled=""/)
  assert.match(markup({ enabled: true, isSaving: true }), /disabled=""/)
  const panel = readFileSync(path.join(ROOT, PANEL_PATH), "utf8")
  assert.match(panel, /cliAutoUpdateControl=\{input\.onCliAutoUpdateChange \? \(\s*<CodevalancheDesktopSettingsCliAutoUpdateSwitch\s+enabled=\{isCodevalancheDesktopAutomaticCliUpdateEnabled\(input\.result\?\.settings\.updates\)\}/u)
})

// Residual of the 10 Oct lot: About promised "installs them when you quit" for
// an update whose installer needs elevation (or whose one silent attempt did
// not take). Then it says the update installs from the update notice.
test("About does not promise install at quit for a ready update that cannot install at quit", () => {
  const base = { canSave: true, isSaving: false, deliveryAvailability: "available", onChange: () => undefined }
  const oneClick = render({ ...base, settings: { automaticDownload: true }, installsAtQuit: false })
  assert.doesNotMatch(oneClick, /installs them when you quit/)
  assert.match(oneClick, /installs only when you restart Codevalanche from the update notice/)
  const atQuit = render({ ...base, settings: { automaticDownload: true }, installsAtQuit: true })
  assert.match(atQuit, /install when you quit/)
  // Off: the description still says what turning it on does.
  const off = render({ ...base, settings: { automaticDownload: false }, installsAtQuit: false })
  assert.match(off, /install when you quit/)
  const source = readFileSync(path.join(ROOT, COMPONENT_PATH), "utf8")
  assert.match(source, /checkCodevalancheDesktopUpdateInstallsAtQuit\(ready\)/u, "the product asks the shell about the ready version")
})

