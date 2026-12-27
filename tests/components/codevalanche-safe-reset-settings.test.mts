import * as resetContract from "../../lib/generated/contracts/desktop-host/index.ts"
import { loadScreenStates } from "../astra77/load-ui.mts"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import path from "node:path"
import test from "node:test"

import "../helpers/codevalancheLocalizationTestBundles.mts"

import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import ts from "typescript"
import { createCodevalancheTranslator } from "../../lib/localization/codevalancheLocaleMessages.ts"
import { codevalancheNativeButtonModuleMap } from "../_helpers/codevalancheNativeButtonModuleMap.mts"
import * as settingsLayoutStyles from "../../lib/ui/settings-layout-styles.ts"

const commonButtonModules = await codevalancheNativeButtonModuleMap()

const ROOT = path.join(import.meta.dirname, "..", "..")
const COMPONENT_PATH = "app/studio/settings/_components/CodevalancheDesktopSafeResetSection.tsx"
const CHECKBOX_PATH = "components/ui/checkbox.tsx"
const ABOUT_PATH = "app/studio/settings/_components/CodevalancheDesktopAboutReleaseHistory.tsx"
const nodeRequire = createRequire(import.meta.url)

function loadComponentModule(): Record<string, unknown> {
  function transpile(fileName: string) {
    return ts.transpileModule(readFileSync(path.join(ROOT, fileName), "utf8"), {
      compilerOptions: {
        esModuleInterop: true,
        jsx: ts.JsxEmit.ReactJSX,
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
      },
      fileName,
    }).outputText
  }

  const compiled = transpile(COMPONENT_PATH)
  const componentModules: Record<string, string> = {
    ...commonButtonModules,
    "@/components/ui/checkbox": transpile(CHECKBOX_PATH),
  }
  const moduleRecord = { exports: {} as Record<string, unknown> }
  const commonButtonCache = new Map<string, { exports: Record<string, unknown> }>()
  const runtimeRequire = (specifier: string) => {
    if (specifier === "../../../../lib/generated/contracts/desktop-host/index.ts") return resetContract
    if (specifier === "@/components/ui/screen-states") return loadScreenStates()
    if (specifier === "react" || specifier === "react/jsx-runtime") return nodeRequire(specifier)
    if (Object.hasOwn(componentModules, specifier)) {
      if (commonButtonCache.has(specifier)) return commonButtonCache.get(specifier)!.exports
      const commonModule = { exports: {} as Record<string, unknown> }
      commonButtonCache.set(specifier, commonModule)
      new Function("require", "module", "exports", componentModules[specifier]!)(runtimeRequire, commonModule, commonModule.exports)
      return commonModule.exports
    }
    if (specifier === "@/lib/localization/codevalancheSettingsLocalization") {
      return {
        createCodevalancheSettingsMessage: (key: string, values?: Record<string, unknown>) => values ? { key, values } : { key },
        translateCodevalancheSettings: createCodevalancheTranslator("en").t,
        translateCodevalancheSettingsMessage: (message: { key: string; values?: Record<string, unknown> }) =>
          createCodevalancheTranslator("en").t(message.key, message.values),
      }
    }
    if (specifier === "@/lib/localization/codevalancheSettingsTranslationKey") {
      return { asCodevalancheSettingsTranslationKey: (key: string) => key }
    }
    if (specifier === "@/components/ui/confirm-dialog") {
      // Static markup: the dialog is represented by its props, open or not.
      return {
        ConfirmDialog: (props: { open: boolean; title: string; objectName?: string; confirmLabel: string }) =>
          createElement("template", {
            "data-open": String(props.open),
            "data-confirm": props.title,
            "data-object": props.objectName,
            "data-confirm-label": props.confirmLabel,
          }),
      }
    }
    if (specifier === "@/lib/ui/settings-layout-styles") return settingsLayoutStyles
    throw new Error(`Unmocked dependency for ${COMPONENT_PATH}: ${specifier}`)
  }
  new Function("require", "module", "exports", compiled)(
    runtimeRequire,
    moduleRecord,
    moduleRecord.exports,
  )
  return moduleRecord.exports
}

test("safe reset preview renders exact targets, preservation, and native refusals", () => {
  const Preview = loadComponentModule().CodevalancheDesktopSafeResetPlanPreview as never
  const markup = renderToStaticMarkup(createElement(Preview, {
    plan: {
      schemaVersion: 1,
      planId: "a".repeat(64),
      targets: [
        {
          path: "C:\\Users\\owner\\AppData\\Roaming\\Codevalanche Desktop\\settings.json",
          category: "settings",
          kind: "file",
          fingerprint: "settings-fingerprint",
        },
        {
          path: "C:\\Users\\owner\\Projects\\Codevalanche sample",
          category: "selected_project",
          kind: "directory",
          fingerprint: "project-fingerprint",
          workspaceId: "sample-id",
        },
      ],
      preserved: [
        {
          path: "C:\\Users\\owner\\Projects\\kept-project",
          category: "selected_project",
          reason: "project_not_selected",
        },
      ],
      refused: [
        {
          path: "C:\\Users\\owner\\Projects\\Commsuite",
          category: "selected_project",
          reason: "protected_commsuite_path",
        },
      ],
    },
  }))

  assert.match(markup, /Exact reset preview/)
  assert.match(markup, /Codevalanche Desktop\\settings\.json/)
  assert.match(markup, /Settings · file/)
  assert.match(markup, /Codevalanche sample/)
  assert.match(markup, /Project folder · directory/)
  assert.match(markup, /kept-project/)
  assert.match(markup, /Project files are preserved\./)
  assert.match(markup, /Commsuite/)
  assert.match(markup, /Protected communication-suite path/)
  assert.match(markup, /Downloaded local model files are preserved/)
})

test("safe reset presents app data controls without a physical project deletion option", () => {
  const Section = loadComponentModule().CodevalancheDesktopSafeResetSection as never
  const markup = renderToStaticMarkup(createElement(Section, { currentProjectName: "Creator", currentProjectPath: "C:\\project" }))
  assert.doesNotMatch(markup, /Also permanently delete|Always preserved|safe-reset-delete-project-folder/)
  const source = readFileSync(path.join(ROOT, COMPONENT_PATH), "utf8")
  assert.doesNotMatch(source, /confirmProjectFolderOpen|removeCurrentProject, set|planDeletesProjectFolder/)

})

/**
 * Lot C — C4 (R2 §7, the second half of the smallest honest fix): the preview
 * says how many files a deletion covers. The native host counts them on the
 * walk that refuses any link or junction in the tree, and caps the count.
 */
test("safe reset preview counts only app-owned directory targets", () => {
  const module = loadComponentModule()
  const Preview = module.CodevalancheDesktopSafeResetPlanPreview as never
  const markup = renderToStaticMarkup(createElement(Preview, { plan: { schemaVersion: 1, planId: "a".repeat(64), targets: [{ path: "C:\\state\\Cache", category: "cache", kind: "directory", fingerprint: "cache", fileCount: { files: 3, moreThanCap: false } }], preserved: [], refused: [] } }))
  assert.match(markup, /3 files/)
  assert.doesNotMatch(markup, /safe-reset-plan-deletes-project-folder/)
  assert.equal(module.CodevalancheDesktopSafeResetPlanDeletions, undefined)

})

test("the file count reads in the interface language's own plural forms", () => {
  const ro = createCodevalancheTranslator("ro")
  const ru = createCodevalancheTranslator("ru")
  assert.equal(ro.t("settings.restore.fileCount", { count: 1 }), "1 fișier")
  assert.equal(ro.t("settings.restore.fileCount", { count: 3 }), "3 fișiere")
  assert.equal(ro.t("settings.restore.fileCount", { count: 25 }), "25 de fișiere")
  assert.equal(ru.t("settings.restore.fileCount", { count: 1 }), "1 файл")
  assert.equal(ru.t("settings.restore.fileCount", { count: 3 }), "3 файла")
  assert.equal(ru.t("settings.restore.fileCount", { count: 7 }), "7 файлов")
})

test("safe reset ignores project selection and binds apply to the previewed plan", () => {
  const module = loadComponentModule()
  const selectedPaths = module.resolveCodevalancheDesktopSafeResetSelectedProjectPaths as (
    projectPath: string | null,
    removeCurrentProject: boolean,
  ) => readonly string[]
  const canApply = module.resolveCodevalancheDesktopSafeResetCanApply as (
    planId: string | null,
    confirmedPlanId: string | null,
    busy: boolean,
  ) => boolean

  assert.deepEqual(selectedPaths("C:\\Users\\owner\\Projects\\sample", false), [])
  assert.deepEqual(selectedPaths("C:\\Users\\owner\\Projects\\sample", true), [])
  assert.deepEqual(selectedPaths(null, true), [])
  assert.equal(canApply("a".repeat(64), "a".repeat(64), false), true)
  assert.equal(canApply("a".repeat(64), "b".repeat(64), false), false)
  assert.equal(canApply("a".repeat(64), "a".repeat(64), true), false)

  const source = readFileSync(path.join(ROOT, COMPONENT_PATH), "utf8")
  assert.match(source, /safeReset\?\.preview\(selectedProjectPaths\)/)
  assert.match(source, /setPreviewedProjectPaths\(selectedProjectPaths\)/)
  assert.match(source, /safeReset\?\.apply\(previewedProjectPaths,\s*plan\.planId\)/s)
  assert.match(source, /confirmedPlanId === plan\.planId/)
  assert.doesNotMatch(source, /from ["']node:fs|require\(["']node:fs|rmSync|unlinkSync|remove_dir_all/)
})

test("Safe Reset retains a semantic error so its localized prefix switches while raw native detail stays exact", () => {
  const createMessage = loadComponentModule().createCodevalancheDesktopSafeResetErrorMessage
  assert.equal(typeof createMessage, "function", "Safe Reset failures must be stored as semantic messages")
  if (typeof createMessage !== "function") return
  const message = createMessage({ ok: false, error: "native_reset_refused" }) as { key: string; values?: Record<string, unknown> }

  assert.equal(createCodevalancheTranslator("en").t(message.key, message.values), "Safe reset was refused: Reason: native_reset_refused.")
  assert.equal(createCodevalancheTranslator("ro").t(message.key, message.values), "Resetarea sigură a fost refuzată: Motiv: native_reset_refused.")
})

test("Settings About mounts app-data reset with current project context", () => {
  const source = readFileSync(path.join(ROOT, ABOUT_PATH), "utf8")
  assert.match(source, /CodevalancheDesktopSafeResetSection/)
  assert.match(source, /currentProjectName=\{input\.currentProjectName\}/)
  assert.match(source, /currentProjectPath=\{input\.currentProjectPath\}/)
})

test("W2 reset ignores legacy project selection and exposes no project deletion UI", () => {
  const module = loadComponentModule()
  const selected = module.resolveCodevalancheDesktopSafeResetSelectedProjectPaths as (path: string, remove: boolean) => string[]
  assert.deepEqual(selected("C:\\project", true), [])
  const Section = module.CodevalancheDesktopSafeResetSection as never
  const markup = renderToStaticMarkup(createElement(Section, { currentProjectName: "Creator", currentProjectPath: "C:\\project" }))
  assert.doesNotMatch(markup, /Always preserved|Also permanently delete|safe-reset-delete-project-folder/)
})
