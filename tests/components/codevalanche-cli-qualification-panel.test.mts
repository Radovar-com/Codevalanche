/**
 * Rendered smoke for the Settings CLI qualification panel.
 *
 * This renders the REAL component with the REAL contract types through
 * react-dom/server and asserts on the markup a user would read. It is not a
 * substitute for a browser: it proves content and structure, not styling or
 * click behaviour, and it says so rather than implying more.
 */

import assert from "node:assert/strict"
import * as qualificationDisplay from "../../lib/generated/contracts/qualification-display.ts"
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { codevalancheNativeButtonModuleMap } from "../_helpers/codevalancheNativeButtonModuleMap.mts"

const commonButtonModules = await codevalancheNativeButtonModuleMap()

// The panel resolves its copy through the live locale registry, which loads
// non-English bundles lazily. Every locale below must be resident before the
// first render or the assertions would only ever see the English fallback.
import "../helpers/codevalancheLocalizationTestBundles.mts"

import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import ts from "typescript"

import * as maintenanceReplies from "../../lib/generated/contracts/maintenance-replies.ts"
import * as cliAccountDisplay from "../../lib/generated/contracts/cli-account-display.ts"
import * as workspaceRoutes from "../../lib/generated/contracts/workspace-routes/index.ts"
import * as qualificationContract from "../../lib/desktop/codevalancheDesktopCliQualification.ts"
import * as cliUpdateContract from "../../lib/desktop/codevalancheDesktopCliUpdateContract.ts"
import * as versionPolicy from "../../lib/desktop/codevalancheDesktopCliVersionPolicy.ts"
import * as inventoryClient from "../../lib/desktop/codevalancheDesktopRuntimeInventoryClient.ts"
import * as cliHostSchema from "../../lib/desktop/host-contract/codevalancheDesktopHostCliUpdateSchemas.ts"
import * as buildInfoClient from "../../lib/desktop/codevalancheDesktopBuildInfoClient.ts"
import * as providerRuntimeEvents from "../../app/studio/settings/_components/codevalancheDesktopProviderRuntimeEvents.ts"
import * as cliSignInTerminal from "../../app/studio/_components/codevalancheStudioCliSignInTerminal.ts"
import * as settingsLayoutStyles from "../../lib/ui/settings-layout-styles.ts"
import { createCodevalancheTranslator } from "../../lib/localization/codevalancheLocaleMessages.ts"
import type {
  CodevalancheDesktopCliQualification,
  CodevalancheDesktopCliQualificationReport,
  CodevalancheDesktopCliUpdateRoute,
} from "../../lib/desktop/codevalancheDesktopCliQualification.ts"
import {
  deriveCodevalancheDesktopCliUpdateRouteFingerprint,
  deriveCodevalancheDesktopCliUpdateRouteId,
} from "../../lib/desktop/codevalancheDesktopCliQualification.ts"
import { buildCodevalancheDesktopCliUnavailableUpdateRoute } from "../../lib/desktop/codevalancheDesktopCliQualification.ts"
import type { CodevalancheDesktopCliUpdateReport } from "../../lib/desktop/codevalancheDesktopCliUpdateAvailability.ts"
import type { CodevalancheDesktopRuntimeInventory } from "../../lib/desktop/codevalancheDesktopRuntimeInventory.ts"
import * as routeRequest from "../../lib/client-runtime/codevalancheRouteRequest.ts"
import * as codexSignInLink from "../../lib/desktop/codevalancheCodexSignInLink.ts"

const nodeRequire = createRequire(import.meta.url)

test("S9 invalid progress cannot replace the last valid CLI state", () => {
  const { mergeCodevalancheDesktopCliUpdateProgress: merge } = loadCodevalancheDesktopCliQualificationPanel()
  const valid = { schema: "codevalanche.desktop.cli-update-progress@2", cliId: "claude", operationId: "cli/1",
    sequence: 1, phase: "updating", routeKind: "claude_npm_global", beforeVersion: "1.2.3",
    afterVersion: null, pendingRestart: false, error: null, updatedAt: 1 }
  const current = { claude: valid }
  for (const patch of [{ beforeVersion: "latest" }, { error: "bad error" }, { updatedAt: -1 }, { extra: true }]) {
    assert.equal(merge(current as never, { ...valid, sequence: 2, ...patch } as never), current)
  }
})

type CliMaintenanceNotice = Readonly<{
  key: string
  values?: Record<string, unknown>
}>

/**
 * Loads the real panel by transpiling its TSX and evaluating it against a
 * controlled module resolver — the harness this repository already uses for
 * component rendering. The contract and version-policy modules are passed
 * through unmocked, so the markup below is produced by production code.
 */
function loadCodevalancheDesktopCliQualificationPanel(options: {
  locale?: "en" | "fr"
  initialMaintenanceNotice?: CliMaintenanceNotice | string
  /** The code the panel keeps behind the notice's Details disclosure. */
  initialMaintenanceNoticeCode?: string
} = {}): {
  CodevalancheDesktopCliQualificationPanel: (input: Record<string, unknown>) => unknown
  openCodevalancheDesktopZCodeInstallDocs: (globalLike: Record<string, unknown>) => Promise<{
    ok: boolean
    error: string | null
  }>
  openCodevalancheDesktopZCodeConnectDocs: (globalLike: Record<string, unknown>) => Promise<{
    ok: boolean
    error: string | null
  }>
  openCodevalancheDesktopClaudeSetupDocs: (globalLike: Record<string, unknown>) => Promise<{
    ok: boolean
    error: string | null
  }>
  runCodevalancheDesktopCliUpdate: (cliId: "claude" | "gemini" | "kimi" | "codex", globalLike: Record<string, unknown>) => Promise<{
    ok: boolean
    error: string | null
    outcome?: "updated" | "pending_restart"
    beforeVersion?: string
    afterVersion?: string
    pendingRestart?: boolean
    stagedVersion?: string
  }>
  runCodevalancheDesktopCodexRuntimePackInstall: (fetchImpl: (input: string, init?: RequestInit) => Promise<Response>) => Promise<{
    ok: boolean
    error: string | null
  }>
  runCodevalancheDesktopNativeCliSignIn: (cliId: "codex" | "claude" | "gemini" | "kimi", fetchImpl: (input: string, init?: RequestInit) => Promise<Response>) => Promise<{ ok: boolean; error: string | null; authUrl?: string | null }>
  describeCodevalancheDesktopCliInstallOutcome: (input: { label: string; ok: boolean; afterVersion?: string; error?: string | null }) => string
  describeCodevalancheDesktopCliUpdateOutcome: (input: { label: string; ok: boolean; beforeVersion?: string; afterVersion?: string; error?: string | null }) => string
  describeCodevalancheDesktopCliFailureReason: (label: string, error: string | null | undefined) => string
  recoverCodevalancheDesktopCliUpdateProgress: (globalLike: Record<string, unknown>) => Promise<{
    ok: boolean
    progress: Record<string, { phase: string; pendingRestart: boolean; updatedAt: number } | undefined>
  }>
  isCodevalancheDesktopCliUpdateActionDisabled: (
    progress: { phase: string; pendingRestart: boolean; error?: string | null } | undefined,
    recovered: boolean,
    currentRouteKind?: string,
  ) => boolean
  mergeCodevalancheDesktopCliUpdateProgress: (
    current: Record<string, unknown>,
    incoming: Record<string, unknown>,
  ) => Record<string, unknown>
  runCodevalancheDesktopRuntimeInventoryCheck: (input: {
    fetchImpl: (path: string, init?: { method?: string; cache?: string }) => Promise<{ ok: boolean; json(): Promise<unknown> }>
    refresh: boolean
    previousInventory?: CodevalancheDesktopRuntimeInventory | null
  }) => Promise<{
    inventory: CodevalancheDesktopRuntimeInventory | null
    error: string | null
    stale: boolean
  }>
  convergeCodevalancheDesktopRuntimeInventoryOnMount: (input: {
    fetchImpl: (path: string, init?: { method?: string; cache?: string }) => Promise<{ ok: boolean; json(): Promise<unknown> }>
    initialInventory?: CodevalancheDesktopRuntimeInventory | null
    onSnapshot: (result: {
      inventory: CodevalancheDesktopRuntimeInventory | null
      error: string | null
      stale: boolean
    }) => void
  }) => Promise<void>
} {
  const relativePath = "app/studio/settings/_components/CodevalancheDesktopCliQualificationPanel.tsx"
  const source = readFileSync(path.join(process.cwd(), relativePath), "utf8")
  const compiled = ts.transpileModule(source, {
    compilerOptions: {
      esModuleInterop: true,
      jsx: ts.JsxEmit.ReactJSX,
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
    fileName: relativePath,
  }).outputText
  const moduleRecord = { exports: {} as Record<string, unknown> }
  const reactModule = nodeRequire("react") as Record<PropertyKey, unknown>
  let useStateIndex = 0
  const commonButtonCache = new Map<string, { exports: Record<string, unknown> }>()
  const runtimeRequire = (specifier: string) => {
    if (specifier === "react") {
      if (options.initialMaintenanceNotice === undefined) return reactModule
      return new Proxy(reactModule, {
        get(target, property, receiver) {
          if (property !== "useState") return Reflect.get(target, property, receiver)
          return (initialValue: unknown) => {
            const index = useStateIndex++
            if (index === 4) return [options.initialMaintenanceNotice, () => {}]
            if (index === 5 && options.initialMaintenanceNoticeCode !== undefined) {
              return [options.initialMaintenanceNoticeCode, () => {}]
            }
            return (target.useState as (value: unknown) => unknown)(initialValue)
          }
        },
      })
    }
    if (specifier === "react/jsx-runtime") return nodeRequire(specifier)
    if (specifier === "@/components/ui/icons") return new Proxy({}, { get: () => () => null })
    if (Object.hasOwn(commonButtonModules, specifier)) {
      if (commonButtonCache.has(specifier)) return commonButtonCache.get(specifier)!.exports
      const commonModule = { exports: {} as Record<string, unknown> }
      commonButtonCache.set(specifier, commonModule)
      new Function("require", "module", "exports", commonButtonModules[specifier]!)(runtimeRequire, commonModule, commonModule.exports)
      return commonModule.exports
    }
    if (specifier === "../../../../lib/generated/contracts/qualification-display.ts") return qualificationDisplay
    if (specifier === "../../../../lib/generated/contracts/maintenance-replies.ts") return maintenanceReplies
    if (specifier === "../../../../lib/generated/contracts/cli-account-display.ts") return cliAccountDisplay
    if (specifier === "@/lib/generated/contracts/workspace-routes/index") return workspaceRoutes
    if (specifier === "@/lib/desktop/codevalancheDesktopCliQualification") return qualificationContract
    if (specifier === "@/lib/desktop/codevalancheDesktopCliUpdateContract") return cliUpdateContract
    if (specifier === "@/lib/desktop/codevalancheDesktopCliVersionPolicy") return versionPolicy
    if (specifier === "@/lib/desktop/codevalancheDesktopRuntimeInventoryClient") return inventoryClient
    if (specifier === "@/lib/desktop/host-contract/codevalancheDesktopHostCliUpdateSchemas") return cliHostSchema
    if (specifier === "@/lib/desktop/codevalancheDesktopBuildInfoClient") return buildInfoClient
    // Linux 1.1.85.2: the one Codex sign-in link rule (pure).
    if (specifier === "@/lib/desktop/codevalancheCodexSignInLink") return codexSignInLink
    // 5 Dec 2026 (P18): the panel and its maintenance actions ask through the door with a limit.
    if (/(?:^|\/)lib\/client-runtime\/codevalancheRouteRequest(?:\.ts)?$/u.test(specifier)) return routeRequest
    if (/(?:^|\/)generated\/contracts\/workspace-routes\/index(?:\.ts)?$/u.test(specifier)) {
      // Since 5 Dec 2026 the panel's route client builds its addresses from the generated catalog (5e0756e076); it is pure.
      const file="lib/generated/contracts/workspace-routes/index.ts"
      const leaf=ts.transpileModule(readFileSync(path.join(process.cwd(),file),"utf8"),{fileName:file,compilerOptions:{module:ts.ModuleKind.CommonJS,esModuleInterop:true,target:ts.ScriptTarget.ES2022}}).outputText
      const module={exports:{}}
      new Function("require","module","exports",leaf)(runtimeRequire,module,module.exports)
      return module.exports
    }
    if (specifier === "./codevalancheDesktopCliMaintenanceActions") {
      const file="app/studio/settings/_components/codevalancheDesktopCliMaintenanceActions.ts"
      const source=readFileSync(path.join(process.cwd(),file),"utf8")
      const leaf=ts.transpileModule(source,{fileName:file,compilerOptions:{module:ts.ModuleKind.CommonJS,esModuleInterop:true,target:ts.ScriptTarget.ES2022}}).outputText
      const module={exports:{}}
      new Function("require","module","exports",leaf)(runtimeRequire,module,module.exports)
      return module.exports
    }
    if (specifier === "@/app/studio/settings/_components/codevalancheDesktopProviderRuntimeEvents") return providerRuntimeEvents
    if (specifier === "@/app/studio/_components/codevalancheStudioCliSignInTerminal") return cliSignInTerminal
    if (specifier === "@/lib/ui/settings-layout-styles") return settingsLayoutStyles
    if (specifier === "@/lib/localization/codevalancheSettingsLocalization") {
      const translator = createCodevalancheTranslator(options.locale ?? "en")
      return {
        createCodevalancheSettingsMessage: (key: string, values?: Record<string, unknown>) => values ? { key, values } : { key },
        translateCodevalancheSettings: translator.t,
        translateCodevalancheSettingsMessage: (message: CliMaintenanceNotice) => translator.t(message.key as never, message.values),
        // Deterministic stand-ins: the row's sentence carries whatever the locale formatters return.
        formatCodevalancheSettingsTime: (value: number) => {
          const date = new Date(value)
          return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`
        },
        formatCodevalancheSettingsDate: (value: number, options?: { month?: string; year?: boolean }) =>
          `D(${new Date(value).getDate()}|${options?.month}|${options?.year})`,
      }
    }
    throw new Error(`Unmocked CLI qualification panel dependency: ${specifier}`)
  }
  new Function("require", "module", "exports", compiled)(
    runtimeRequire,
    moduleRecord,
    moduleRecord.exports,
  )
  return moduleRecord.exports as {
    CodevalancheDesktopCliQualificationPanel: (input: Record<string, unknown>) => unknown
    openCodevalancheDesktopZCodeInstallDocs: (globalLike: Record<string, unknown>) => Promise<{
      ok: boolean
      error: string | null
    }>
    openCodevalancheDesktopZCodeConnectDocs: (globalLike: Record<string, unknown>) => Promise<{
      ok: boolean
      error: string | null
    }>
    openCodevalancheDesktopClaudeSetupDocs: (globalLike: Record<string, unknown>) => Promise<{
      ok: boolean
      error: string | null
    }>
    runCodevalancheDesktopCliUpdate: (cliId: "claude" | "gemini" | "kimi" | "codex", globalLike: Record<string, unknown>) => Promise<{
      ok: boolean
      error: string | null
      outcome?: "updated" | "pending_restart"
      beforeVersion?: string
      afterVersion?: string
      pendingRestart?: boolean
      stagedVersion?: string
    }>
    recoverCodevalancheDesktopCliUpdateProgress: (globalLike: Record<string, unknown>) => Promise<{
      ok: boolean
      progress: Record<string, { phase: string; pendingRestart: boolean; updatedAt: number } | undefined>
    }>
    isCodevalancheDesktopCliUpdateActionDisabled: (
      progress: { phase: string; pendingRestart: boolean; error?: string | null } | undefined,
      recovered: boolean,
      currentRouteKind?: string,
    ) => boolean
    mergeCodevalancheDesktopCliUpdateProgress: (
      current: Record<string, unknown>,
      incoming: Record<string, unknown>,
    ) => Record<string, unknown>
    runCodevalancheDesktopRuntimeInventoryCheck: (input: {
      fetchImpl: (path: string, init?: { method?: string; cache?: string }) => Promise<{ ok: boolean; json(): Promise<unknown> }>
      refresh: boolean
      previousInventory?: CodevalancheDesktopRuntimeInventory | null
    }) => Promise<{
      inventory: CodevalancheDesktopRuntimeInventory | null
      error: string | null
      stale: boolean
    }>
    convergeCodevalancheDesktopRuntimeInventoryOnMount: (input: {
      fetchImpl: (path: string, init?: { method?: string; cache?: string }) => Promise<{ ok: boolean; json(): Promise<unknown> }>
      initialInventory?: CodevalancheDesktopRuntimeInventory | null
      onSnapshot: (result: {
        inventory: CodevalancheDesktopRuntimeInventory | null
        error: string | null
        stale: boolean
      }) => void
    }) => Promise<void>
  }
}

function qualification(
  overrides: Partial<CodevalancheDesktopCliQualification> & Pick<CodevalancheDesktopCliQualification, "cliId" | "label">,
): CodevalancheDesktopCliQualification {
  const updateRoute = overrides.updateRoute ?? (overrides.cliId === "claude"
    ? NATIVE_ROUTE
    : buildCodevalancheDesktopCliUnavailableUpdateRoute({
      cliId: overrides.cliId,
      executablePath: overrides.executablePath ?? null,
      detectedVersion: overrides.detectedVersion ?? null,
      reason: "no_verified_update_authority",
      detail: "No verified update authority exists for this CLI.",
    }))
  return {
    state: "ready",
    executablePath: "C:\\Users\\u\\.local\\bin\\claude.exe",
    executableRole: "the Claude Code binary Codevalanche spawns for Claude turns.",
    signInExecutablePath: null,
    runtimeRouteNote: null,
    discoverySource: "official_location",
    discoveryTrail: [
      {
        source: "configured_path",
        path: "",
        exists: false,
        selectable: false,
        detail: "CODEVALANCHE_CLAUDE_CLI_PATH is not set.",
      },
      {
        source: "inherited_path",
        path: "C:\\decoy\\claude.exe",
        exists: true,
        selectable: false,
        detail: '"claude" found on the PATH Codevalanche inherited.',
      },
      {
        source: "official_location",
        path: "C:\\Users\\u\\.local\\bin\\claude.exe",
        exists: true,
        selectable: true,
        detail: "resolveCodevalancheDesktopClaudeCliExecutable selected this.",
      },
    ],
    detectedVersion: "1.0.60",
    compatibility: { kind: "not_asserted", reason: "Codevalanche declares no minimum Claude Code version." },
    readiness: { kind: "local_verification_passed", detail: "verification passed." },
    remediation: { kind: "none", message: "Claude Code CLI is ready.", command: null },
    checkedAt: "2026-08-04T12:00:00.000Z",
    error: null,
    updateRoute,
    ...overrides,
  }
}

function sealTestUpdateRoute<T extends Omit<CodevalancheDesktopCliUpdateRoute, "routeId" | "fingerprint">>(payload: T) {
  const withIdentity = { ...payload, routeId: deriveCodevalancheDesktopCliUpdateRouteId(payload) }
  return { ...withIdentity, fingerprint: deriveCodevalancheDesktopCliUpdateRouteFingerprint(withIdentity) }
}

const NATIVE_ROUTE = sealTestUpdateRoute({
  schema: "codevalanche.desktop.cli-update-route@2",
  kind: "claude_native_self_update",
  cliId: "claude",
  selectedExecutable: { path: "C:\\Users\\u\\.local\\bin\\claude.exe", version: "1.0.60" },
  evidence: {
    kind: "claude_native_install",
    officialInstallPath: "C:\\Users\\u\\.local\\bin\\claude.exe",
    canonicalExecutablePath: "C:\\Users\\u\\.local\\bin\\claude.exe",
    filesystemEntry: "regular_file",
    symbolicLink: false,
  },
})

const NPM_ROUTE = sealTestUpdateRoute({
  schema: "codevalanche.desktop.cli-update-route@2",
  kind: "claude_npm_global",
  cliId: "claude",
  selectedExecutable: { path: "C:\\npm\\node_modules\\@anthropic-ai\\claude-code\\cli.js", version: "1.0.60" },
  evidence: {
    kind: "npm_global_package",
    packageName: "@anthropic-ai/claude-code",
    packageVersion: "1.0.60",
    prefixPath: "C:\\npm",
    canonicalPrefixPath: "C:\\npm",
    packageRootPath: "C:\\npm\\node_modules\\@anthropic-ai\\claude-code",
    canonicalPackageRootPath: "C:\\npm\\node_modules\\@anthropic-ai\\claude-code",
    packageJsonPath: "C:\\npm\\node_modules\\@anthropic-ai\\claude-code\\package.json",
    binName: "claude",
    binTargetPath: "C:\\npm\\node_modules\\@anthropic-ai\\claude-code\\cli.js",
    canonicalBinTargetPath: "C:\\npm\\node_modules\\@anthropic-ai\\claude-code\\cli.js",
    canonicalExecutablePath: "C:\\npm\\node_modules\\@anthropic-ai\\claude-code\\cli.js",
    ownership: "package_containment",
  },
})

function officialNpmRoute(cliId: "gemini" | "kimi") {
  const descriptor = cliId === "gemini"
    ? { kind: "gemini_npm_global" as const, packageName: "@google/gemini-cli" as const, binName: "gemini" as const, version: "0.2.0" }
    : { kind: "kimi_npm_global" as const, packageName: "@moonshot-ai/kimi-code" as const, binName: "kimi" as const, version: "1.2.0" }
  const root = `C:\\npm\\node_modules\\${descriptor.packageName.replace("/", "\\")}`
  const target = `${root}\\dist\\index.js`
  return sealTestUpdateRoute({
    schema: "codevalanche.desktop.cli-update-route@2",
    kind: descriptor.kind,
    cliId,
    selectedExecutable: { path: `C:\\npm\\${descriptor.binName}.cmd`, version: descriptor.version },
    evidence: {
      kind: "npm_global_package",
      packageName: descriptor.packageName,
      packageVersion: descriptor.version,
      prefixPath: "C:\\npm",
      canonicalPrefixPath: "C:\\npm",
      packageRootPath: root,
      canonicalPackageRootPath: root,
      packageJsonPath: `${root}\\package.json`,
      binName: descriptor.binName,
      binTargetPath: target,
      canonicalBinTargetPath: target,
      canonicalExecutablePath: `C:\\npm\\${descriptor.binName}.cmd`,
      ownership: "global_bin_shim",
    },
  })
}

test("Gemini and Kimi run from the person's own install: no Install or Update control, whatever the route says", () => {
  for (const cliId of ["gemini", "kimi"] as const) {
    const route = officialNpmRoute(cliId)
    const ready = rowOf(renderPanel(withNpmCli(cliId), { initialUpdateStateRecovered: true }), cliId)
    assert.ok(!ready.includes(`update-${cliId}`), `${cliId} Update`)
    assert.ok(!ready.includes(`install-${cliId}`), `${cliId} Install`)
    assert.ok(!ready.includes("Update available"), `${cliId} badge`)
    assert.ok(!ready.includes("<button"), `${cliId} offers no action: ${ready}`)
    const missing = rowOf(renderPanel(withNpmCli(cliId, { state: "missing", executablePath: null, detectedVersion: null }), { initialUpdateStateRecovered: true }), cliId)
    assert.ok(!missing.includes(`install-${cliId}`), `${cliId} missing Install`)
    assert.ok(!missing.includes("<button"), `${cliId} missing offers no action: ${missing}`)
    assert.ok(route.kind.endsWith("_npm_global"))
  }
})

test("Gemini and Kimi maintenance notices use the actual row label and returned version", () => {
  const { describeCodevalancheDesktopCliInstallOutcome, describeCodevalancheDesktopCliUpdateOutcome } = loadCodevalancheDesktopCliQualificationPanel()
  assert.equal(describeCodevalancheDesktopCliInstallOutcome({ label: "Google Gemini CLI", ok: true, afterVersion: "0.3.0" }), "Google Gemini CLI installed at v0.3.0.")
  // A code no authority emits is not given an invented reassurance or an
  // invented cause (#138: it used to say "close any terminal"): it gets the
  // neutral next step, and the code itself stays out of the sentence.
  assert.equal(describeCodevalancheDesktopCliInstallOutcome({ label: "Moonshot/Kimi CLI", ok: false, error: "denied" }), "Moonshot/Kimi CLI installation did not complete. Something went wrong, and the cause is not known. Try again.")
  assert.equal(describeCodevalancheDesktopCliUpdateOutcome({ label: "Moonshot/Kimi CLI", ok: true, beforeVersion: "1.0.0", afterVersion: "1.1.0" }), "Moonshot/Kimi CLI updated from v1.0.0 to v1.1.0.")
  assert.equal(describeCodevalancheDesktopCliUpdateOutcome({ label: "Google Gemini CLI", ok: false, error: "offline" }), "Google Gemini CLI update did not complete. Something went wrong, and the cause is not known. Try again.")
})

/**
 * Installed 0.2.7793, 23 Sep 2026: Settings said "Google Gemini CLI update did
 * not complete (cli_update_command_failed)." and "Update failed
 * (cli_update_command_failed).". The sentence must say what state the CLI is in
 * and what to do; the code belongs in the details disclosure and main.log.
 */
test("a failed CLI update reads as a plain sentence without internal codes", () => {
  const { describeCodevalancheDesktopCliUpdateOutcome, describeCodevalancheDesktopCliFailureReason } = loadCodevalancheDesktopCliQualificationPanel()
  const label = "Google Gemini CLI"
  assert.equal(
    describeCodevalancheDesktopCliUpdateOutcome({ label, ok: false, error: "cli_update_command_failed" }),
    "Google Gemini CLI update did not complete. Google Gemini CLI was left as it was before. Close any terminal or app that is using Google Gemini CLI, then try again.",
  )
  const expected: Record<string, string> = {
    cli_update_download_failed: "Nothing was changed. Check your internet connection, then try again.",
    cli_update_version_unchanged: "There is no newer version of Google Gemini CLI that Codevalanche can install yet. Your current version was kept.",
    cli_update_restore_failed: "Codevalanche could not put the previous version back. If Google Gemini CLI no longer starts, reinstall it.",
    cli_update_executable_untrusted: "This copy of Google Gemini CLI is not a standard npm installation that Codevalanche can safely change. Update or reinstall it from a terminal.",
    cli_update_host_unavailable: "Codevalanche's built-in updater could not run. Update or reinstall Codevalanche, then try again.",
    cli_update_recheck_version_stale: "Something went wrong, and the cause is not known. Try again.",
    // #138: the terminal advice belongs to the codes where a running copy is the known cause.
    cli_update_file_identity_changed: "Close any terminal or app that is using Google Gemini CLI, then try again.",
    canary_timed_out: "Nothing was changed. The check of the update didn't finish in time. Try again.",
    canary_failed: "Google Gemini CLI was left as it was before. Close any terminal or app that is using Google Gemini CLI, then try again.",
    runtime_pack_busy: "Close any terminal or app that is using Google Gemini CLI, then try again.",
  }
  for (const [code, sentence] of Object.entries(expected)) {
    assert.equal(describeCodevalancheDesktopCliFailureReason(label, code), sentence, code)
  }

  const failedProgress = {
    schema: "codevalanche.desktop.cli-update-progress@2",
    beforeVersion: "1.2.3", afterVersion: null,
    cliId: "gemini",
    operationId: "codevalanche.cli-update/gemini/1",
    sequence: 3,
    phase: "failed",
    routeKind: "gemini_npm_global",
    beforeVersion: null,
    afterVersion: null,
    pendingRestart: false,
    error: "cli_update_command_failed",
    updatedAt: 1_790_000_000_000,
  }
  const { CodevalancheDesktopCliQualificationPanel } = loadCodevalancheDesktopCliQualificationPanel()
  const route = officialNpmRoute("gemini")
  const inventory = {
    ...INVENTORY,
    providers: INVENTORY.providers.map((provider) => provider.cli?.cliId !== "gemini" ? provider : {
      ...provider,
      cli: {
        ...provider.cli!, state: "ready" as const,
        executablePath: route.selectedExecutable.path,
        detectedVersion: route.selectedExecutable.version,
        updateRoute: route,
        updateRunnable: true,
        qualifiedTarget: "0.61.0",
        installableNewer: true,
        update: { kind: "update_available" as const, installedVersion: route.selectedExecutable.version!, latestVersion: "0.60.0", channel: "@google/gemini-cli@latest" },
      },
    }),
  }
  const html = renderToStaticMarkup(createElement(CodevalancheDesktopCliQualificationPanel as never, {
    initialInventory: inventory,
    initialUpdateProgress: { gemini: failedProgress },
    initialUpdateStateRecovered: true,
  }))
  const sentence = /data-testid="codevalanche-cli-qualification-failure-gemini"[^>]*>([^<]*)<\/p>/u.exec(html)
  assert.ok(sentence, `no failure sentence rendered: ${html}`)
  assert.equal(sentence[1], "Google Gemini CLI was left as it was before. Close any terminal or app that is using Google Gemini CLI, then try again.")
  assert.doesNotMatch(sentence[1]!, /cli_update_/u)
  assert.doesNotMatch(html, /cli_update_command_failed|<details/u)
})

const CODEVALANCHE_RELEASE_ROUTE = sealTestUpdateRoute({
  schema: "codevalanche.desktop.cli-update-route@2",
  kind: "codevalanche_release",
  cliId: "codex",
  selectedExecutable: { path: "C:\\ws\\runtime\\codex.exe", version: "0.145.0" },
  evidence: {
    kind: "codevalanche_bundled_codex",
    canonicalExecutablePath: "C:\\ws\\runtime\\codex.exe",
    pinnedCodexVersion: "0.145.0",
    codevalancheVersion: "1.0.0",
    applicationUpdateAuthority: "codevalanche_application_release",
    immediateCliReplacement: false,
  },
})

const REPORT: CodevalancheDesktopCliQualificationReport = {
  schema: "codevalanche.desktop.cli-qualification@2",
  platform: "win32",
  checkedAt: "2026-08-04T12:00:00.000Z",
  clis: [
    qualification({
      cliId: "codex",
      label: "Codex CLI",
      state: "auth_required",
      executablePath: "C:\\ws\\node_modules\\@openai\\codex-win32-x64\\vendor\\codex.exe",
      executableRole: "the Codex binary Codevalanche runs for Codex turns.",
      runtimeRouteNote: "Codevalanche runs only the Codex binary it ships. A codex CLI installed separately is listed below for diagnosis and is never executed.",
      discoverySource: "runtime_resolver",
      detectedVersion: "0.145.0",
      compatibility: {
        kind: "supported",
        requirement: "exactly 0.145.0",
        authority: "Codevalanche's Codex quick-chat binary pin (enforced by SHA-256)",
        detectedVersion: "0.145.0",
      },
      readiness: { kind: "credential_absent", detail: "no Codex auth.json was found on this machine." },
      remediation: {
        kind: "login",
        message: "Codex CLI is installed but no signed-in session was found. Sign in in a terminal, then re-run this check.",
        command: "codex login",
      },
    }),
    qualification({ cliId: "claude", label: "Claude Code CLI" }),
    qualification({
      cliId: "zcode",
      label: "ZCode",
      state: "error",
      executablePath: null,
      executableRole: "not determined: the check did not complete.",
      discoverySource: null,
      detectedVersion: null,
      discoveryTrail: [],
      readiness: { kind: "none", detail: "the check did not complete." },
      error: "zcode_probe_failed",
      remediation: {
        kind: "fix_path",
        message: "ZCode could not be qualified: zcode_probe_failed. Re-run the check; if it repeats, set an explicit path for ZCode and restart Codevalanche.",
        command: null,
      },
    }),
    ...([
      ["gemini", "Google Gemini CLI"],
      ["grok", "Grok CLI"],
      ["kimi", "Moonshot/Kimi CLI"],
    ] as const).map(([cliId, label]) => qualification({
      cliId,
      label,
      state: "blocked",
      executablePath: null,
      detectedVersion: null,
      discoverySource: null,
      discoveryTrail: [],
      readiness: { kind: "none", detail: "no verified Codevalanche execution authority exists." },
      remediation: {
        kind: "blocked",
        message: `Codevalanche can't safely run ${label} here, so it offers no install or update for it.`,
        command: null,
      },
    })),
  ],
}

const UPDATE_REPORT: CodevalancheDesktopCliUpdateReport = {
  schema: "codevalanche.desktop.cli-updates@2",
  platform: "win32",
  checkedAt: "2026-08-04T12:00:00.000Z",
  clis: [
    {
      cliId: "claude",
      label: "Claude Code CLI",
      updateRoute: NATIVE_ROUTE,
      updateRunnable: true,
      availability: {
        kind: "update_available",
        installedVersion: "1.0.60",
        latestVersion: "1.1.0",
        channel: "@anthropic-ai/claude-code@latest",
      },
    },
  ],
}

const INVENTORY: CodevalancheDesktopRuntimeInventory = {
  schema: "codevalanche.desktop.runtime-inventory@2",
  observedAt: "2026-08-04T12:00:00.000Z",
  freshness: { source: "observed", ageMs: 0, ttlMs: 60_000 },
  settings: {
    source: "file",
    state: "file",
    authority: { declared: true, ready: true, state: "settings_file", error: null },
  },
  providers: REPORT.clis.map((qualification) => ({
    providerId: qualification.cliId === "claude" ? "anthropic-cli" : qualification.cliId === "zcode" ? "zai-plan" : "codex",
    label: qualification.cliId === "claude" ? "Anthropic" : qualification.cliId === "zcode" ? "Z.ai" : "OpenAI Codex",
    kind: "remote_subscription" as const,
    connectionMethod: "cli_session" as const,
    catalog: { secretRequired: false, apiKeyEnvironmentVariable: null, capabilities: ["text-chat"] },
    settings: { activation: "auto" as const, configured: true, effectiveEnabled: qualification.state === "ready", secretConfigured: false },
    effectiveReadiness: {
      providerId: qualification.cliId === "claude" ? "anthropic-cli" : qualification.cliId === "zcode" ? "zai-plan" : "codex",
      label: qualification.label,
      status: qualification.state === "ready" ? "ready" as const : "not_signed_in" as const,
      isLocal: false,
      requiresSecret: false,
      message: qualification.readiness.detail,
    },
    runtime: qualification.cliId === "claude" ? {
      providerId: "anthropic-cli",
      status: "ready" as const,
      authMode: "unknown" as const,
      accountRef: "owner@example.test",
      message: "Existing Claude subscription session is ready.",
      capabilities: { textChat: true, externalAgent: true },
    } : null,
    nativePermissionContract: null,
    cli: {
      cliId: qualification.cliId,
      label: qualification.label,
      state: qualification.state,
      executablePath: qualification.executablePath,
      executableRole: qualification.executableRole,
      signInExecutablePath: qualification.signInExecutablePath,
      runtimeRouteNote: qualification.runtimeRouteNote,
      discoverySource: qualification.discoverySource,
      discoveryTrail: qualification.discoveryTrail,
      detectedVersion: qualification.detectedVersion,
      compatibility: qualification.compatibility,
      readiness: qualification.readiness,
      remediation: qualification.remediation,
      checkedAt: qualification.checkedAt,
      error: qualification.error,
      update: UPDATE_REPORT.clis.find((row) => row.cliId === qualification.cliId)?.availability ?? null,
      updateRoute: UPDATE_REPORT.clis.find((row) => row.cliId === qualification.cliId)?.updateRoute ?? qualification.updateRoute,
      updateRunnable: UPDATE_REPORT.clis.find((row) => row.cliId === qualification.cliId)?.updateRunnable ?? false,
    },
  })),
}

const INVENTORY_WITHOUT_GROK: CodevalancheDesktopRuntimeInventory = {
  ...INVENTORY,
  providers: INVENTORY.providers.filter((provider) => provider.cli?.cliId !== "grok"),
}

/** INVENTORY with one row replaced: `overrides` win over the row's own fields. */
function withCli(cliId: string, overrides: Record<string, unknown>): CodevalancheDesktopRuntimeInventory {
  return {
    ...INVENTORY,
    providers: INVENTORY.providers.map((provider) => provider.cli?.cliId !== cliId ? provider : {
      ...provider,
      cli: { ...provider.cli!, ...overrides },
    }),
  } as CodevalancheDesktopRuntimeInventory
}

/** A Gemini or Kimi row on its verified npm route, with a newer qualified pin installable. */
function withNpmCli(cliId: "gemini" | "kimi", overrides: Record<string, unknown> = {}): CodevalancheDesktopRuntimeInventory {
  const route = officialNpmRoute(cliId)
  return withCli(cliId, {
    state: "ready",
    executablePath: route.selectedExecutable.path,
    detectedVersion: route.selectedExecutable.version,
    updateRoute: route,
    updateRunnable: true,
    qualifiedTarget: cliId === "gemini" ? "0.61.0" : "2.1.1",
    installableNewer: true,
    update: { kind: "update_available", installedVersion: route.selectedExecutable.version, latestVersion: "9.9.9", channel: `${route.evidence.packageName}@latest` },
    ...overrides,
  })
}

/** The Codex row on Codevalanche's own runtime, signed in and ready. */
function withCodexCli(overrides: Record<string, unknown> = {}): CodevalancheDesktopRuntimeInventory {
  return withCli("codex", {
    state: "ready",
    readiness: { kind: "credential_present", detail: "fixture" },
    executablePath: CODEVALANCHE_RELEASE_ROUTE.selectedExecutable.path,
    detectedVersion: CODEVALANCHE_RELEASE_ROUTE.selectedExecutable.version,
    updateRoute: CODEVALANCHE_RELEASE_ROUTE,
    updateRunnable: true,
    ...overrides,
  })
}

/** The Codex row with a newer qualified runtime the app may activate: its one Update button. */
function withUpdatableCodex(overrides: Record<string, unknown> = {}): CodevalancheDesktopRuntimeInventory {
  return withCodexCli({
    qualifiedTarget: "0.146.0",
    installableNewer: true,
    recommendation: { source: "manifest", status: "accepted", revision: 3, generatedAt: "2026-10-10T00:00:00.000Z", expiresAt: null, canActivate: true, minAppVersion: null, errorCode: null },
    ...overrides,
  })
}

function renderPanel(inventory: CodevalancheDesktopRuntimeInventory, props: Record<string, unknown> = {}): string {
  const { CodevalancheDesktopCliQualificationPanel } = loadCodevalancheDesktopCliQualificationPanel()
  return renderToStaticMarkup(createElement(CodevalancheDesktopCliQualificationPanel as never, { initialInventory: inventory, initialUpdateStateRecovered: true, ...props }))
}

/** The rendered row for one CLI, so a badge or button elsewhere cannot satisfy an assertion. */
function rowOf(html: string, cliId: string): string {
  const start = html.indexOf(`data-testid="codevalanche-cli-qualification-row-${cliId}"`)
  assert.ok(start >= 0, `no ${cliId} row: ${html}`)
  const end = html.indexOf("</li>", start)
  return html.slice(start, end)
}

function render(): string {
  const { CodevalancheDesktopCliQualificationPanel } = loadCodevalancheDesktopCliQualificationPanel()
  return renderToStaticMarkup(
    createElement(CodevalancheDesktopCliQualificationPanel as never, { initialInventory: INVENTORY, initialUpdateStateRecovered: true }),
  )
}

test("the panel renders every CLI with its state, and a sentence only where the badge is not enough", () => {
  const html = render()

  for (const cli of REPORT.clis) {
    assert.ok(
      html.includes(`codevalanche-cli-qualification-row-${cli.cliId}`),
      `${cli.cliId} row is missing`,
    )
    assert.ok(html.includes(cli.label), `${cli.cliId} label is missing`)
    assert.ok(html.includes(`codevalanche-cli-qualification-state-${cli.cliId}`), `${cli.cliId} state badge is missing`)
  }
  // A failed check and a CLI that cannot run say why; a ready row and a plain
  // signed-out row with its Sign in button say nothing beyond the badge.
  for (const cliId of ["zcode", "gemini", "grok", "kimi"]) {
    assert.ok(html.includes(`codevalanche-cli-qualification-remediation-${cliId}`), `${cliId} needs its sentence`)
  }
  for (const cliId of ["codex", "claude"]) {
    assert.ok(!html.includes(`codevalanche-cli-qualification-remediation-${cliId}`), `${cliId} repeats its badge`)
  }
  assert.ok(!html.includes("Claude Code CLI is ready."))

  // Distinct states render as distinct badges rather than one generic chip.
  assert.ok(html.includes("Sign-in required"))
  assert.ok(html.includes("Ready"))
  assert.ok(html.includes("Check failed"))
})

test("Installed CLIs hides technical inventory from the normal UI", () => {
  const html = render()

  assert.ok(!html.includes("Technical details"))
  assert.ok(!html.includes("codevalanche-cli-qualification-technical-"))
  assert.ok(!html.includes("Codevalanche runs:"))
  assert.ok(!html.includes("Where Codevalanche looked"))
  assert.ok(!html.includes("C:\\decoy\\claude.exe"))
  assert.ok(!html.includes("Users\\u\\.local\\bin\\claude.exe"))
  assert.ok(!html.includes("owner@example.test"))
  // Owner, 11 Oct 2026: no recommendation comparison, runtime source or
  // recommendation revision on the rows, and no way back to an older CLI.
  for (const removed of ["Recommended by Codevalanche", "Latest from provider", "Runtime source", "Recommendations from", "Revert to", "Review update", "Repair Codex runtime"]) {
    assert.ok(!html.includes(removed), removed)
  }
  assert.ok(!html.includes("cli-recommendation-"))
})

test("Installed CLIs includes all approved CLI families and blocks unverified actions", () => {
  const html = render()

  for (const [cliId, label] of [
    ["gemini", "Google Gemini CLI"],
    ["grok", "Grok CLI"],
    ["kimi", "Moonshot/Kimi CLI"],
  ] as const) {
    assert.ok(html.includes(`codevalanche-cli-qualification-row-${cliId}`), cliId)
    assert.ok(html.includes(label), label)
    assert.ok(html.includes(`codevalanche-cli-qualification-state-${cliId}`), cliId)
  }
  assert.equal((html.match(/>Not runnable</gu) ?? []).length, 3)
  assert.ok(!html.includes("codevalanche-cli-qualification-install-gemini"))
  assert.ok(!html.includes("codevalanche-cli-qualification-install-grok"))
  assert.ok(!html.includes("codevalanche-cli-qualification-install-kimi"))
  assert.ok(!html.includes("codevalanche-cli-qualification-update-gemini"))
  assert.ok(!html.includes("codevalanche-cli-qualification-update-grok"))
  assert.ok(!html.includes("codevalanche-cli-qualification-update-kimi"))
})

test("the panel prints detected versions without exposing compatibility internals", () => {
  const html = render()

  assert.ok(html.includes("v1.0.60"))
  assert.ok(html.includes("v0.145.0"))
  assert.ok(!html.includes("compatibility not asserted"))
  assert.ok(!html.includes("Meets exactly 0.145.0"))
})

test("the panel offers one Check for updates control without a technical snapshot footer", () => {
  const html = render()

  assert.match(html, /<button[^>]*data-testid="codevalanche-cli-qualification-refresh"[^>]*>Check for updates<\/button>/u)
  assert.equal((html.match(/>Check for updates</gu) ?? []).length, 1, "one control for the whole card, none per row")
  assert.ok(!html.includes("Re-check"))
  assert.ok(!html.includes("Snapshot:"))
  assert.ok(!html.includes("no tokens were spent by this check"))
})

test("the panel presents Installed CLIs rows without ambiguous Configure links", () => {
  const html = render()

  assert.ok(html.includes("AI apps on this PC"))
  assert.ok(!html.includes("What Codevalanche itself can see and run"))
  assert.ok(html.includes("codevalanche-cli-qualification-row-claude"))
  assert.ok(!html.includes("Configure Claude Code"))
  assert.ok(!html.includes("Configure Codex"))
  assert.ok(!html.includes("codevalanche-cli-qualification-configure-"))
  assert.ok(!html.includes('href="#codevalanche-provider-openai"'))
  assert.ok(!html.includes('href="#codevalanche-provider-anthropic"'))
  assert.ok(!html.includes("codevalanche-provider-zcode"), "ZCode has no Codevalanche settings form to navigate to")
})

test("Claude Code keeps its own updater: no update action and no version comparison on its row", () => {
  // The fixture's Claude row has a newer release on its native route.
  const html = renderPanel(INVENTORY)
  const claude = rowOf(html, "claude")

  assert.ok(!claude.includes("Update available"))
  assert.ok(!claude.includes("v1.0.60 → v1.1.0"))
  assert.ok(!claude.includes("Update Claude Code"))
  assert.ok(!html.includes("codevalanche-cli-qualification-update-claude"))
  assert.ok(!html.includes("codevalanche-cli-qualification-maintenance-claude-update"))
})

test("a forged route kind and fingerprint never create an actionable update button", () => {
  const route = officialNpmRoute("gemini")
  const forgedRoute = {
    ...route,
    routeId: "codevalanche.cli-update-route/gemini_npm_global/forged",
    fingerprint: "sha256:forged",
  }
  const html = renderPanel(withNpmCli("gemini", { updateRoute: forgedRoute }), { initialUpdateStateRecovered: true })

  assert.ok(!html.includes("codevalanche-cli-qualification-update-gemini"))
  assert.ok(!rowOf(html, "gemini").includes("Update available"), "no badge for an update nothing can install")
})

test("Claude Code offers no update action even on a verified npm-global route with a newer pin", () => {
  const html = renderPanel(withCli("claude", { updateRoute: NPM_ROUTE, updateRunnable: false, qualifiedTarget: "2.1.282", installableNewer: true }))

  assert.ok(!html.includes("codevalanche-cli-qualification-update-claude"))
  assert.ok(!html.includes("revalidate this exact global npm package"))
  assert.ok(!html.includes("v1.0.60 → v2.1.282"))
  assert.ok(!rowOf(html, "claude").includes("Update available"))
})

test("a registry update cannot offer an npm action when the qualified pin is already installed", () => {
  const html = renderPanel(withNpmCli("gemini", { qualifiedTarget: "0.2.0", installableNewer: false }), { initialUpdateStateRecovered: true })
  assert.ok(!html.includes("codevalanche-cli-qualification-update-gemini"))
  assert.ok(!html.includes("Update available"))
})

test("a newer qualified Codex runtime stays updatable when registry observation is unavailable", () => {
  const html = renderPanel(withUpdatableCodex({
    update: { kind: "unknown", reason: "channel_unavailable", detail: "fixture" },
  }), { initialUpdateStateRecovered: true })
  const codex = rowOf(html, "codex")
  assert.match(codex, /<button[^>]*data-testid="codevalanche-cli-qualification-update-codex"[^>]*>Update Codex CLI<\/button>/u)
  assert.ok(codex.includes(">Update available<"))
  assert.ok(!codex.includes("→"), "no installed-to-target comparison line")
})

test("Codex offers Update only for a newer qualified runtime and Install only when its copy is missing", () => {
  // A newer provider release Codevalanche has not qualified: nothing to do.
  const providerRelease = rowOf(renderPanel(withCodexCli({
    update: { kind: "update_available", installedVersion: "0.145.0", latestVersion: "0.146.0", channel: "@openai/codex" },
  })), "codex")
  for (const absent of ["codevalanche-cli-qualification-update-codex", "codevalanche-cli-qualification-install-codex", "repair-codex", "Update available", "Repair"]) {
    assert.ok(!providerRelease.includes(absent), absent)
  }

  // A qualified newer runtime the app may activate: one Update button and its badge.
  const recommendation = { source: "manifest", status: "accepted", revision: 3, generatedAt: "2026-10-10T00:00:00.000Z", expiresAt: null, canActivate: true, minAppVersion: null, errorCode: null }
  // Also when Codex already runs from an earlier verified pack (11 Oct 2026).
  for (const runtimeSource of ["bundled", "active-pack"] as const) {
    const qualified = rowOf(renderPanel(withCodexCli({ qualifiedTarget: "0.146.0", installableNewer: true, recommendation, runtimeSource }), { initialUpdateStateRecovered: true }), "codex")
    assert.match(qualified, /<button[^>]*data-testid="codevalanche-cli-qualification-update-codex"[^>]*>Update Codex CLI<\/button>/u, runtimeSource)
    assert.equal((qualified.match(/<button/gu) ?? []).length, 1, "the one action on the row")
    assert.ok(qualified.includes(">Update available<"))
    for (const absent of ["Revert", "revert-codex", "Roll back", "Previous version", "install-codex"]) assert.ok(!qualified.includes(absent), absent)
  }

  // A newer version this app is too old to activate is not offered.
  const blocked = rowOf(renderPanel(withCodexCli({ qualifiedTarget: "0.146.0", installableNewer: true, recommendation: { ...recommendation, canActivate: false, minAppVersion: "9.9.9", errorCode: "harness_manifest_app_too_old" } })), "codex")
  assert.ok(!blocked.includes("update-codex"))
  assert.ok(!blocked.includes("Update available"))
  assert.ok(!blocked.includes("Requires Codevalanche"))

  // The copy that ships with this build is missing: Install puts it back.
  const missing = rowOf(renderPanel(withCodexCli({ state: "missing", executablePath: null, detectedVersion: null })), "codex")
  assert.match(missing, /<button[^>]*data-testid="codevalanche-cli-qualification-install-codex"[^>]*>Install Codex CLI<\/button>/u)
  assert.ok(!missing.includes("update-codex"))
  assert.ok(!missing.includes("runtime pack"), "no explanation paragraph")
  assert.ok(!missing.includes("Download Codevalanche update"))
})

test("an unavailable update route offers no action and prints no route internals", () => {
  const unavailableRoute = buildCodevalancheDesktopCliUnavailableUpdateRoute({
    cliId: "gemini",
    executablePath: "C:\\unknown\\gemini.cmd",
    detectedVersion: "0.2.0",
    reason: "unmanaged_install",
    detail: "The selected Gemini executable has no verified npm package owner.",
  })
  const html = renderPanel(withNpmCli("gemini", { updateRoute: unavailableRoute }), { initialUpdateStateRecovered: true })

  assert.ok(!html.includes("no verified npm package owner"))
  assert.ok(!html.includes("codevalanche-cli-qualification-update-gemini"))
  assert.ok(!rowOf(html, "gemini").includes("Update available"))
})

test("Installed CLIs renders state and version, with no update review", () => {
  const html = renderPanel(INVENTORY)
  const claude = rowOf(html, "claude")

  assert.ok(claude.includes("v1.0.60"))
  assert.match(claude, /data-testid="codevalanche-cli-qualification-state-claude"[^>]*>(?:<span aria-hidden="true"[^>]*><\/span>)?<span[^>]*>Ready</u)
  assert.ok(!claude.includes("Claude Code CLI is ready."))
  assert.ok(!html.includes("owner@example.test"))
  assert.ok(!html.includes("Review update"))
  assert.ok(!html.includes("<details"), "nothing is tucked behind a disclosure on a healthy list")
})

test("Installed CLIs offers an explicit real action for every missing CLI the app can install", () => {
  const missingInventory = {
    ...INVENTORY,
    providers: INVENTORY.providers.map((provider) => ({
      ...provider,
      cli: provider.cli ? { ...provider.cli, state: "missing" as const, executablePath: null } : null,
    })),
  }
  const { CodevalancheDesktopCliQualificationPanel } = loadCodevalancheDesktopCliQualificationPanel()
  const html = renderToStaticMarkup(createElement(CodevalancheDesktopCliQualificationPanel as never, {
    initialInventory: missingInventory,
    initialUpdateStateRecovered: true,
  }))

  assert.ok(html.includes("codevalanche-cli-qualification-install-claude"))
  assert.ok(html.includes(">Install Claude Code CLI<"))
  // Gemini and Kimi run from the person's own install: nothing here would be refused, so nothing is offered.
  assert.ok(!html.includes("codevalanche-cli-qualification-install-gemini"))
  assert.ok(!html.includes("codevalanche-cli-qualification-install-kimi"))
  // The missing bundled Codex is recovered by the same Install action, not a separate Repair.
  assert.match(html, /data-testid="codevalanche-cli-qualification-install-codex"[^>]*>Install Codex CLI</u)
  assert.ok(!html.includes("repair-codex"))
  assert.ok(!html.includes("Repair"))
  assert.ok(html.includes("codevalanche-cli-qualification-install-zcode"))
  assert.ok(html.includes("Open ZCode install guide"))
  assert.ok(!html.includes(">Install Claude Code<"))
  assert.ok(!html.includes(">Install ZCode<"))
  assert.ok(!html.includes("codevalanche-cli-qualification-update-codex"))
  assert.ok(!html.includes("codevalanche-cli-qualification-manual-install-zcode"))
  assert.ok(!html.includes("Configure Codex"))
  assert.ok(!html.includes("Configure Claude"))
})

/**
 * The row actions and the maintenance notices are provider-bound resources:
 * each one names the CLI it acted on and each one is authored per language.
 * These tests render the real panel under a French translator, so a resource
 * that silently fell back to English, or a hard-coded English literal, fails
 * them. The oracle is behavioural: the label is present, no other CLI's name
 * leaks in, no placeholder survives, and the French text is not the English
 * text.
 */
test("the French panel interpolates every provider label inside its install action", () => {
  const missingInventory = {
    ...INVENTORY,
    providers: INVENTORY.providers.map((provider) => ({
      ...provider,
      cli: provider.cli ? { ...provider.cli, state: "missing" as const, executablePath: null } : null,
    })),
  }
  const render = (locale: "en" | "fr") => {
    const { CodevalancheDesktopCliQualificationPanel } = loadCodevalancheDesktopCliQualificationPanel({ locale })
    return renderToStaticMarkup(createElement(CodevalancheDesktopCliQualificationPanel as never, {
      initialInventory: missingInventory,
      initialUpdateStateRecovered: true,
    }))
  }
  const english = render("en")
  const french = render("fr")

  for (const label of ["Claude Code CLI", "Codex CLI"]) {
    assert.ok(english.includes(`>Install ${label}<`), `English install action missing for ${label}`)
    assert.ok(french.includes(`>Installer ${label}<`), `French install action missing for ${label}: ${french}`)
    assert.ok(!french.includes(`>Install ${label}<`), `French install action fell back to English for ${label}`)
  }
  for (const label of ["Google Gemini CLI", "Moonshot/Kimi CLI"]) {
    assert.ok(!english.includes(`>Install ${label}<`), `${label} is the person's own install: no Install`)
    assert.ok(!french.includes(`>Installer ${label}<`), `${label} is the person's own install: no Install`)
  }
  assert.ok(!french.includes("{label}"), french)
})

test("the French panel interpolates the Codex label inside its update action", () => {
  const inventory = withUpdatableCodex()
  const render = (locale: "en" | "fr") => {
    const { CodevalancheDesktopCliQualificationPanel } = loadCodevalancheDesktopCliQualificationPanel({ locale })
    return renderToStaticMarkup(createElement(CodevalancheDesktopCliQualificationPanel as never, {
      initialInventory: inventory,
      initialUpdateStateRecovered: true,
    }))
  }
  const english = render("en")
  const french = render("fr")

  for (const label of ["Codex CLI"]) {
    assert.ok(english.includes(`>Update ${label}<`), `English update action missing for ${label}`)
    assert.ok(french.includes(`>Mettre à jour ${label}<`), `French update action missing for ${label}: ${french}`)
    assert.ok(!french.includes(`>Update ${label}<`), `French update action fell back to English for ${label}`)
  }
  assert.ok(!french.includes("{label}"), french)
})

/**
 * The maintenance notice is what the panel says after it actually ran an
 * install or an update. It is produced by the exported outcome describers,
 * so these tests build the notice with the same function the panel calls and
 * then read it back out of the rendered status line.
 */
function renderCodevalancheCliMaintenanceNotice(
  locale: "en" | "fr",
  notice: CliMaintenanceNotice | string,
): string {
  const { CodevalancheDesktopCliQualificationPanel } = loadCodevalancheDesktopCliQualificationPanel({
    locale,
    initialMaintenanceNotice: notice,
  })
  const html = renderToStaticMarkup(createElement(CodevalancheDesktopCliQualificationPanel as never, {
    initialInventory: INVENTORY,
  }))
  const match = /role="status">([^<]*)<\/p>/u.exec(html)
  assert.ok(match, `no maintenance notice rendered: ${html}`)
  return match[1]!
}

function assertCodevalancheCliNoticeIsProviderBound(text: string, label: string): void {
  assert.ok(text.includes(label), `notice does not name the provider: ${text}`)
  assert.doesNotMatch(text, /Claude Code|Codex CLI/u, text)
  assert.doesNotMatch(text, /[{}]/u, text)
}

test("the French panel renders a provider-bound Gemini install result", () => {
  const build = (locale: "en" | "fr") => loadCodevalancheDesktopCliQualificationPanel({ locale })
    .describeCodevalancheDesktopCliInstallOutcome({ label: "Google Gemini CLI", ok: true, afterVersion: "0.3.0" })
  const english = build("en")
  const french = build("fr")
  assert.equal(english, "Google Gemini CLI installed at v0.3.0.")
  assert.notEqual(french, english, "the French install result fell back to the English resource")

  const rendered = renderCodevalancheCliMaintenanceNotice("fr", french)
  assert.equal(rendered, french)
  assertCodevalancheCliNoticeIsProviderBound(rendered, "Google Gemini CLI")
  assert.ok(rendered.includes("0.3.0"), rendered)
})

test("the French panel renders a provider-bound Kimi update result", () => {
  const build = (locale: "en" | "fr") => loadCodevalancheDesktopCliQualificationPanel({ locale })
    .describeCodevalancheDesktopCliUpdateOutcome({
      label: "Moonshot/Kimi CLI", ok: true, beforeVersion: "0.2.0", afterVersion: "0.3.0",
    })
  const english = build("en")
  const french = build("fr")
  assert.equal(english, "Moonshot/Kimi CLI updated from v0.2.0 to v0.3.0.")
  assert.notEqual(french, english, "the French update result fell back to the English resource")

  const rendered = renderCodevalancheCliMaintenanceNotice("fr", french)
  assert.equal(rendered, french)
  assertCodevalancheCliNoticeIsProviderBound(rendered, "Moonshot/Kimi CLI")
  assert.ok(rendered.includes("0.2.0") && rendered.includes("0.3.0"), rendered)
})

test("the French panel renders a provider-bound install failure", () => {
  const build = (locale: "en" | "fr") => loadCodevalancheDesktopCliQualificationPanel({ locale })
    .describeCodevalancheDesktopCliInstallOutcome({ label: "Moonshot/Kimi CLI", ok: false, error: "denied" })
  const english = build("en")
  const french = build("fr")
  assert.equal(english, "Moonshot/Kimi CLI installation did not complete. Something went wrong, and the cause is not known. Try again.")
  assert.notEqual(french, english, "the French install failure fell back to the English resource")

  const rendered = renderCodevalancheCliMaintenanceNotice("fr", french)
  assertCodevalancheCliNoticeIsProviderBound(rendered, "Moonshot/Kimi CLI")
  // The error code is diagnosis, not the sentence: it stays out of the notice.
  assert.ok(!rendered.includes("denied"), rendered)
})

test("the French panel renders the provider that failed its post-update inventory refresh", () => {
  // The panel stores this one as a semantic message so a later locale switch
  // re-renders it, which is why it is injected as {key, values} rather than
  // as an already-translated string.
  //
  // Lot C (C3): the refresh's code used to be spliced into the sentence. It is
  // now a plain sentence, and the code is still visible — under the notice's
  // Details disclosure, which is where the panel puts it (asserted below on
  // the panel's own call).
  const notice: CliMaintenanceNotice = {
    key: "settings.cli.inventoryRefreshAfterUpdateFailed",
    values: { label: "Google Gemini CLI" },
  }
  const rendered = (["en", "fr"] as const).map((locale) => {
    const { CodevalancheDesktopCliQualificationPanel } = loadCodevalancheDesktopCliQualificationPanel({
      locale,
      initialMaintenanceNotice: notice,
      initialMaintenanceNoticeCode: "inventory_refresh_failed",
    })
    const html = renderToStaticMarkup(createElement(CodevalancheDesktopCliQualificationPanel as never, {
      initialInventory: INVENTORY,
    }))
    const sentence = /role="status">([^<]*)<\/p>/u.exec(html)?.[1] ?? ""
    const details = /data-testid="codevalanche-cli-qualification-notice-code"[^>]*>([^<]*)</u.exec(html)?.[1] ?? ""
    return { sentence, details }
  })
  const [english, french] = rendered
  assert.notEqual(french!.sentence, english!.sentence, "the French refresh failure fell back to the English resource")
  for (const { sentence, details } of rendered) {
    assertCodevalancheCliNoticeIsProviderBound(sentence, "Google Gemini CLI")
    assert.ok(!sentence.includes("inventory_refresh_failed"), `the code is not the sentence: ${sentence}`)
    assert.equal(details, "", "internal refresh codes are never shown")
  }
  const panel = readFileSync(
    path.join(process.cwd(), "app/studio/settings/_components/CodevalancheDesktopCliQualificationPanel.tsx"),
    "utf8",
  )
  assert.match(
    panel,
    /settingsMessage\("settings\.cli\.inventoryRefreshAfterUpdateFailed", \{ label \}\)[\s\S]{0,400}?\}\), refreshed\.error\)/u,
    "the refresh result remains provider-bound before presentation",
  )
})

/**
 * Lot C (C3, R3 F8): a row with the in-app Sign in button points to it. It used
 * to say "Sign in in a terminal" above a raw command (`codex login`), which a
 * new person does not have.
 */
test("an auth-required row with the in-app Sign in lets the button speak, never a terminal command", () => {
  const renderIn = (locale: "en" | "fr", inventory: CodevalancheDesktopRuntimeInventory) => {
    const { CodevalancheDesktopCliQualificationPanel } = loadCodevalancheDesktopCliQualificationPanel({ locale })
    return renderToStaticMarkup(createElement(CodevalancheDesktopCliQualificationPanel as never, { initialInventory: inventory }))
  }
  const remediation = (html: string, cliId: string) =>
    new RegExp(`data-testid="codevalanche-cli-qualification-remediation-${cliId}"[^>]*>([^<]*)<`, "u").exec(html)?.[1] ?? ""

  // Not signed in yet: the "Sign-in required" badge and the Sign in button say it all.
  const english = renderIn("en", INVENTORY)
  assert.equal(remediation(english, "codex"), "")
  assert.match(rowOf(english, "codex"), /data-testid="codevalanche-cli-qualification-state-codex"[^>]*>(?:<span aria-hidden="true"[^>]*><\/span>)?<span[^>]*>Sign-in required</u)
  assert.ok(english.includes("codevalanche-cli-qualification-sign-in-codex"))
  assert.ok(!english.includes(">codex login<"), "no terminal command beside an in-app sign-in")
  assert.ok(!english.includes("terminal"))

  // A refused session is news the badge cannot carry: one sentence naming the same button.
  const rejected = {
    ...INVENTORY,
    providers: INVENTORY.providers.map((provider) => provider.cli?.cliId === "codex"
      ? { ...provider, cli: { ...provider.cli, readiness: { kind: "credential_rejected" as const, detail: "fixture" } } }
      : provider),
  }
  assert.equal(
    remediation(renderIn("en", rejected), "codex"),
    "Codex CLI is installed, but its saved sign-in no longer works. Select Sign in to sign in again.",
  )
  assert.match(remediation(renderIn("fr", rejected), "codex"), /« Se connecter »/u)

  // Gemini with no row-bound sign-in executable has no in-app Sign in, so the
  // terminal advice and its command stay: that install is the person's own.
  const selfInstalled = {
    ...INVENTORY,
    providers: INVENTORY.providers.map((provider) => provider.cli?.cliId === "gemini"
      ? {
          ...provider,
          cli: {
            ...provider.cli,
            state: "auth_required" as const,
            executablePath: "C:\\tools\\gemini.cmd",
            signInExecutablePath: null,
            readiness: { kind: "credential_absent" as const, detail: "fixture" },
            remediation: { kind: "login" as const, message: "fixture", command: "gemini" },
          },
        }
      : provider),
  }
  const html = renderIn("en", selfInstalled)
  assert.ok(!html.includes("codevalanche-cli-qualification-sign-in-gemini"))
  assert.match(remediation(html, "gemini"), /Sign in in a terminal/u)
  assert.ok(html.includes(">gemini<"), "the command stays where there is no in-app sign-in")
})

test("the terminal sign-in asks the sign-in route for its line by CLI name only", async () => {
  const { requestCodevalancheDesktopCliSignInTerminalCommand } = loadCodevalancheDesktopCliQualificationPanel() as unknown as {
    requestCodevalancheDesktopCliSignInTerminalCommand: (
      cliId: "gemini" | "kimi",
      fetchImpl: (input: string, init?: RequestInit) => Promise<Response>,
    ) => Promise<{ ok: true; command: string | null } | { ok: false; error: string }>
  }
  const calls: Array<{ path: string; body: unknown }> = []
  const answering = (body: unknown, status = 200) => async (input: string, init?: RequestInit) => {
    calls.push({ path: input, body: JSON.parse(String(init?.body)) })
    return new Response(JSON.stringify(body), { status })
  }
  const line = "& 'C:\\node.exe' 'C:\\npm\\kimi\\main.mjs' 'login'; exit $LASTEXITCODE"
  assert.deepEqual(
    await requestCodevalancheDesktopCliSignInTerminalCommand("kimi", answering({ ok: true, outcome: "terminal_command", command: line })),
    { ok: true, command: line },
  )
  assert.deepEqual(calls, [{
    path: "/api/codevalanche-desktop/providers/qualification/sign-in",
    body: { cliId: "kimi", surface: "terminal" },
  }])
  assert.deepEqual(
    await requestCodevalancheDesktopCliSignInTerminalCommand("gemini", answering({ ok: true, outcome: "terminal_unavailable", reason: "environment_withheld" })),
    { ok: true, command: null },
    "a sign-in that must keep its window gets no line",
  )
  assert.deepEqual(
    await requestCodevalancheDesktopCliSignInTerminalCommand("gemini", answering({ ok: false, error: "cli_sign_in_authority_mismatch" }, 409)),
    { ok: false, error: "cli_sign_in_authority_mismatch" },
  )
})

test("Gemini updates stay with the user installation and never invoke the bridge", async () => {
  const calls: string[] = []
  const { runCodevalancheDesktopCliUpdate } = loadCodevalancheDesktopCliQualificationPanel()
  const result = await runCodevalancheDesktopCliUpdate("gemini", {
    codevalancheDesktop: {
      cliUpdates: {
        update: async (cliId: string) => {
          calls.push(cliId)
          return { ok: true, outcome: "updated", beforeVersion: "0.2.0", afterVersion: "0.61.0" }
        },
      },
    },
  })

  assert.deepEqual(calls, [])
  assert.deepEqual(result, { ok: false, error: "cli_update_route_unavailable" })
})

test("Codex Install invokes only the verified app-pinned runtime-pack route", async () => {
  const calls: Array<{ path: string; body: unknown }> = []
  const { runCodevalancheDesktopCodexRuntimePackInstall } = loadCodevalancheDesktopCliQualificationPanel()
  const result = await runCodevalancheDesktopCodexRuntimePackInstall(async (input, init) => {
    calls.push({ path: String(input), body: JSON.parse(String(init?.body)) })
    return new Response(JSON.stringify({ ok: true, packId: "codex-cli-win32-x64" }), { status: 200 })
  })

  assert.deepEqual(calls, [{
    path: "/api/codevalanche-desktop/runtime-packs",
    body: { action: "install", packId: "codex-cli-win32-x64" },
  }])
  assert.deepEqual(result, { ok: true, error: null })
})

test("panel recovery reads both main-owned update states before enabling actions", async () => {
  const calls: string[] = []
  const {
    recoverCodevalancheDesktopCliUpdateProgress,
    isCodevalancheDesktopCliUpdateActionDisabled,
  } = loadCodevalancheDesktopCliQualificationPanel()
  const busy = {
    schema: "codevalanche.desktop.cli-update-progress@2",
    beforeVersion: "1.2.3", afterVersion: null,
    cliId: "claude",
    phase: "updating",
    error: null,
    pendingRestart: false,
    updatedAt: 42,
    routeKind: "claude_native_self_update",
    operationId: "operation/live",
    sequence: 2,
  }
  const recovered = await recoverCodevalancheDesktopCliUpdateProgress({
    codevalancheDesktop: {
      cliUpdates: {
        getState: async (cliId: string) => {
          calls.push(cliId)
          return cliId === "claude" ? busy : null
        },
      },
    },
  })

  assert.deepEqual(calls, ["claude", "codex"])
  assert.equal(recovered.ok, true)
  assert.deepEqual(recovered.progress.claude, busy)
  assert.equal(isCodevalancheDesktopCliUpdateActionDisabled(undefined, false), true)
  assert.equal(isCodevalancheDesktopCliUpdateActionDisabled(recovered.progress.claude, true), true)
  assert.equal(isCodevalancheDesktopCliUpdateActionDisabled({ phase: "failed", pendingRestart: false }, true), false)
  assert.equal(isCodevalancheDesktopCliUpdateActionDisabled({
    phase: "failed",
    pendingRestart: false,
    error: "cli_update_host_unavailable",
  }, true, "claude_npm_global"), true)
  assert.equal(isCodevalancheDesktopCliUpdateActionDisabled({
    phase: "failed",
    pendingRestart: false,
    error: "cli_update_host_unavailable",
  }, true, "claude_native_self_update"), false)
  assert.equal(isCodevalancheDesktopCliUpdateActionDisabled({ phase: "complete", pendingRestart: true }, true), true)
})

test("Codex progress recovers on remount and hides its busy action", async () => {
  const { recoverCodevalancheDesktopCliUpdateProgress, CodevalancheDesktopCliQualificationPanel } = loadCodevalancheDesktopCliQualificationPanel()
  const frame = {
    schema: "codevalanche.desktop.cli-update-progress@2", cliId: "codex", phase: "updating",
    beforeVersion: "1.2.3", afterVersion: null,
    error: null, pendingRestart: false, updatedAt: 43, routeKind: "codevalanche_release",
    operationId: "operation/codex", sequence: 3,
  }
  const recovered = await recoverCodevalancheDesktopCliUpdateProgress({
    codevalancheDesktop: { cliUpdates: { getState: async (cliId: string) => cliId === "codex" ? frame : null } },
  })
  assert.equal(recovered.ok, true)
  assert.deepEqual(recovered.progress.codex, frame)
  const inventory = withUpdatableCodex()
  const html = renderToStaticMarkup(createElement(CodevalancheDesktopCliQualificationPanel as never, {
    initialInventory: inventory, initialUpdateStateRecovered: true, initialUpdateProgress: recovered.progress,
  }))
  assert.doesNotMatch(html, /data-testid="codevalanche-cli-qualification-update-codex"|disabled=""/u)
  assert.ok(html.includes("codevalanche-cli-qualification-progress-codex"))
  assert.ok(!html.includes("codevalanche-cli-qualification-progress-kimi"))
})

test("panel recovery fails closed when the progress bridge is absent or malformed", async () => {
  const { recoverCodevalancheDesktopCliUpdateProgress } = loadCodevalancheDesktopCliQualificationPanel()
  assert.deepEqual(await recoverCodevalancheDesktopCliUpdateProgress({}), { ok: false, progress: {} })
  assert.deepEqual(await recoverCodevalancheDesktopCliUpdateProgress({
    codevalancheDesktop: {
      cliUpdates: {
        getState: async () => ({ phase: "updating", rawStdout: "secret" }),
      },
    },
  }), { ok: false, progress: {} })
})

function codexProgress(phase: string, overrides: Record<string, unknown> = {}) {
  return {
    schema: "codevalanche.desktop.cli-update-progress@2",
    beforeVersion: "0.145.0", afterVersion: null,
    cliId: "codex",
    phase,
    error: null,
    pendingRestart: false,
    updatedAt: 42,
    routeKind: "codevalanche_release",
    operationId: `operation/${phase}`,
    sequence: 2,
    ...overrides,
  }
}

test("a remounted panel renders recovered in-flight progress without a disabled action", () => {
  const html = renderPanel(withUpdatableCodex(), {
    initialUpdateStateRecovered: true,
    initialUpdateProgress: { codex: codexProgress("updating") },
  })

  assert.doesNotMatch(html, /data-testid="codevalanche-cli-qualification-update-codex"|disabled=""/u)
  assert.match(html, /<progress[^>]*data-testid="codevalanche-cli-qualification-progress-codex"[^>]*max="100"(?![^>]*value=)/u)
})

test("CLI maintenance progress shows only while it runs and stays bound to its provider row", () => {
  const progressOf = (phase: string, overrides: Record<string, unknown> = {}) => rowOf(renderPanel(withUpdatableCodex(), {
    initialUpdateStateRecovered: true,
    initialUpdateProgress: { codex: codexProgress(phase, overrides) },
  }), "codex")

  assert.match(progressOf("validating"), /<progress[^>]*data-testid="codevalanche-cli-qualification-progress-codex"[^>]*value="10"[^>]*max="100"/u)
  assert.match(progressOf("rechecking"), /<progress[^>]*data-testid="codevalanche-cli-qualification-progress-codex"[^>]*value="85"[^>]*max="100"/u)
  // Finished: no bar and no "Complete" left behind; the version says what happened.
  const complete = progressOf("complete")
  assert.ok(!complete.includes("<progress"), complete)
  assert.ok(!complete.includes("Complete"), complete)
  assert.match(complete, /data-testid="codevalanche-cli-qualification-update-codex"[^>]*>Update Codex CLI</u)
  // Staged for a restart: one line says so, still without a bar.
  const staged = progressOf("complete", { pendingRestart: true })
  assert.ok(!staged.includes("<progress"))
  assert.ok(staged.includes("Restart Codevalanche to use the bundled CLI update."))
  // Failed: the row's sentence, never a full bar or a "Failed" label.
  const failed = progressOf("failed", { error: "cli_update_command_failed" })
  assert.ok(!failed.includes("<progress"))
  assert.ok(failed.includes("codevalanche-cli-qualification-failure-codex"))
  assert.ok(!failed.includes(">Failed<"))
})

test("deferred getState cannot overwrite a terminal operation even in the same millisecond", () => {
  const { mergeCodevalancheDesktopCliUpdateProgress } = loadCodevalancheDesktopCliQualificationPanel()
  const terminal = {
    schema: "codevalanche.desktop.cli-update-progress@2",
    beforeVersion: "1.2.3", afterVersion: null,
    cliId: "claude",
    phase: "complete",
    routeKind: "claude_native_self_update",
    error: null,
    pendingRestart: false,
    updatedAt: 42,
    operationId: "operation/new",
    sequence: 8,
  }
  const staleGetState = {
    ...terminal,
    phase: "updating",
    operationId: "operation/old",
    sequence: 7,
  }
  const equalSequence = { ...terminal, phase: "rechecking", sequence: 8 }
  assert.deepEqual(
    mergeCodevalancheDesktopCliUpdateProgress({ claude: terminal }, staleGetState),
    { claude: terminal },
  )
  assert.deepEqual(
    mergeCodevalancheDesktopCliUpdateProgress({ claude: terminal }, equalSequence),
    { claude: terminal },
  )
  const next = { ...terminal, operationId: "operation/next", sequence: 9, phase: "validating" }
  assert.deepEqual(
    mergeCodevalancheDesktopCliUpdateProgress({ claude: terminal }, next),
    { claude: next },
  )
})

test("Claude install action still opens the official installation source", async () => {
  const opened: string[] = []
  const { openCodevalancheDesktopClaudeSetupDocs } = loadCodevalancheDesktopCliQualificationPanel()
  assert.equal(typeof openCodevalancheDesktopClaudeSetupDocs, "function")
  if (typeof openCodevalancheDesktopClaudeSetupDocs !== "function") return
  const result = await openCodevalancheDesktopClaudeSetupDocs({
    codevalancheDesktop: { openExternal: async (url: string) => { opened.push(url); return { ok: true } } },
  })

  assert.deepEqual(opened, ["https://code.claude.com/docs/en/installation"])
  assert.deepEqual(result, { ok: true, error: null })
  const panelSource = readFileSync(
    path.join(process.cwd(), "app/studio/settings/_components/CodevalancheDesktopCliQualificationPanel.tsx"),
    "utf8",
  )
  assert.doesNotMatch(panelSource, /child_process|execFile|spawn\(/u)
})

test("Install ZCode opens only the verified official install guide through the desktop bridge", async () => {
  const opened: string[] = []
  const { openCodevalancheDesktopZCodeInstallDocs } = loadCodevalancheDesktopCliQualificationPanel()
  assert.equal(typeof openCodevalancheDesktopZCodeInstallDocs, "function")
  if (typeof openCodevalancheDesktopZCodeInstallDocs !== "function") return

  const result = await openCodevalancheDesktopZCodeInstallDocs({
    codevalancheDesktop: {
      openExternal: async (url: string) => {
        opened.push(url)
        return { ok: true }
      },
    },
  })

  assert.deepEqual(opened, ["https://zcode.z.ai/en/docs/install"])
  assert.deepEqual(result, { ok: true, error: null })
})

test("an installed ZCode session that needs auth offers the official exact sign-in steps", async () => {
  const zcodeAuthInventory: CodevalancheDesktopRuntimeInventory = {
    ...INVENTORY,
    providers: INVENTORY.providers.map((provider) => provider.cli?.cliId === "zcode" ? {
      ...provider,
      cli: {
        ...provider.cli,
        state: "auth_required" as const,
        executablePath: "C:\\Program Files\\ZCode\\resources\\glm\\zcode.cjs",
        readiness: { kind: "credential_absent" as const, detail: "Sign in to the Coding Plan inside ZCode." },
      },
    } : provider),
  }
  const { CodevalancheDesktopCliQualificationPanel, openCodevalancheDesktopZCodeConnectDocs } = loadCodevalancheDesktopCliQualificationPanel()
  const html = renderToStaticMarkup(createElement(CodevalancheDesktopCliQualificationPanel as never, {
    initialInventory: zcodeAuthInventory,
  }))
  assert.ok(html.includes("codevalanche-cli-qualification-sign-in-zcode"))
  assert.ok(html.includes("Open ZCode sign-in steps"))

  const opened: string[] = []
  await openCodevalancheDesktopZCodeConnectDocs({
    codevalancheDesktop: { openExternal: async (url: string) => { opened.push(url); return { ok: true } } },
  })
  assert.deepEqual(opened, ["https://zcode.z.ai/en/docs/configuration"])
})

test("every executable CLI auth-required row offers a provider-owned sign-in action", async () => {
  const authInventory = {
    ...INVENTORY,
    providers: INVENTORY.providers.map((provider) => {
      if (!provider.cli || !["codex", "claude", "gemini", "kimi"].includes(provider.cli.cliId)) return provider
      const npmPath = provider.cli.cliId === "gemini" || provider.cli.cliId === "kimi"
        ? `C:\\npm\\${provider.cli.cliId}.cmd`
        : provider.cli.executablePath
      return { ...provider, cli: { ...provider.cli, state: "auth_required" as const, executablePath: npmPath, signInExecutablePath: npmPath } }
    }),
  }
  const { CodevalancheDesktopCliQualificationPanel, runCodevalancheDesktopNativeCliSignIn } = loadCodevalancheDesktopCliQualificationPanel()
  const html = renderToStaticMarkup(createElement(CodevalancheDesktopCliQualificationPanel as never, { initialInventory: authInventory }))
  assert.ok(html.includes("codevalanche-cli-qualification-sign-in-codex"))
  assert.ok(html.includes("codevalanche-cli-qualification-sign-in-claude"))
  assert.ok(html.includes("codevalanche-cli-qualification-sign-in-gemini"))
  assert.ok(html.includes("codevalanche-cli-qualification-sign-in-kimi"))

  const calls: Array<{ path: string; body: unknown }> = []
  const fetchImpl = async (input: string, init?: RequestInit) => {
    calls.push({ path: input, body: JSON.parse(String(init?.body)) })
    return new Response(JSON.stringify({ ok: true }), { status: 200 })
  }
  assert.deepEqual(await runCodevalancheDesktopNativeCliSignIn("codex", fetchImpl), { ok: true, error: null })
  assert.deepEqual(await runCodevalancheDesktopNativeCliSignIn("claude", fetchImpl), { ok: true, error: null })
  assert.deepEqual(await runCodevalancheDesktopNativeCliSignIn("gemini", fetchImpl), { ok: true, error: null })
  assert.deepEqual(await runCodevalancheDesktopNativeCliSignIn("kimi", fetchImpl), { ok: true, error: null })
  assert.deepEqual(calls, [
    { path: "/api/codevalanche-desktop/codex/auth", body: { action: "login" } },
    { path: "/api/codevalanche-desktop/claude/auth", body: { action: "login" } },
    { path: "/api/codevalanche-desktop/providers/qualification/sign-in", body: { cliId: "gemini" } },
    { path: "/api/codevalanche-desktop/providers/qualification/sign-in", body: { cliId: "kimi" } },
  ])

  // The Codex link is carried only when the answer holds the OpenAI authorize page;
  // any other answer keeps the `{ ok, error }` shape above on every platform.
  const link = "https://auth.openai.com/oauth/authorize?client_id=x&state=y"
  const answering = (authUrl: unknown) => async () => new Response(JSON.stringify({ ok: true, authUrl }), { status: 200 })
  assert.deepEqual(await runCodevalancheDesktopNativeCliSignIn("codex", answering(link)), { ok: true, error: null, authUrl: link })
  assert.deepEqual(await runCodevalancheDesktopNativeCliSignIn("codex", answering("https://evil.example/oauth/authorize?x")), { ok: true, error: null })
  assert.deepEqual(await runCodevalancheDesktopNativeCliSignIn("codex", answering(`${link} extra`)), { ok: true, error: null })
  assert.deepEqual(await runCodevalancheDesktopNativeCliSignIn("claude", answering(link)), { ok: true, error: null })
})

test("Check for updates re-reads the canonical machine inventory and replaces the rendered rows", async () => {
  // Node's test runner has no DOM and this repository ships no DOM test
  // library, so a click cannot be dispatched. The button's handler is an
  // exported function; this drives that exact function and then renders the
  // result, which is the honest maximum without adding a dependency.
  const calls: { path: string; method?: string; cache?: string }[] = []
  const refreshed: CodevalancheDesktopRuntimeInventory = {
    ...INVENTORY,
    observedAt: "2026-08-04T13:00:00.000Z",
    providers: INVENTORY_WITHOUT_GROK.providers.map((provider) => provider.cli?.cliId === "codex" ? {
      ...provider,
      cli: {
        ...provider.cli,
        state: "ready" as const,
        readiness: { kind: "credential_present" as const, detail: "Codex auth.json was found and validated on disk." },
        remediation: { kind: "none" as const, message: "Codex CLI is ready.", command: null },
      },
    } : provider),
  }
  const fetchImpl = async (path: string, init?: { method?: string; cache?: string }) => {
    calls.push({ path, method: init?.method, cache: init?.cache })
    return { ok: true, json: async () => ({ ok: true, inventory: refreshed }) }
  }

  const { runCodevalancheDesktopRuntimeInventoryCheck } = loadCodevalancheDesktopCliQualificationPanel()
  const result = await (runCodevalancheDesktopRuntimeInventoryCheck as (input: {
    fetchImpl: typeof fetchImpl
    refresh: boolean
  }) => Promise<{ inventory: CodevalancheDesktopRuntimeInventory | null; error: string | null }>)(
    { fetchImpl, refresh: true },
  )

  assert.deepEqual(calls, [{
    path: "/api/codevalanche-desktop/providers/inventory?fresh=1",
    method: "GET",
    cache: "no-store",
  }])
  assert.equal(result.error, null)

  const { CodevalancheDesktopCliQualificationPanel } = loadCodevalancheDesktopCliQualificationPanel()
  const html = renderToStaticMarkup(
    createElement(CodevalancheDesktopCliQualificationPanel as never, { initialInventory: result.inventory }),
  )
  // `fresh=1` is also what refreshes the CLI update report: one click, both answers.
  assert.match(rowOf(html, "codex"), /data-testid="codevalanche-cli-qualification-state-codex"[^>]*>(?:<span aria-hidden="true"[^>]*><\/span>)?<span[^>]*>Ready</u, "the refreshed verdict is what renders")
  assert.ok(!html.includes("codevalanche-cli-qualification-sign-in-codex"))
})

test("a startup-cache snapshot is shown and then converges through exactly one live refresh", async () => {
  const startupInventory: CodevalancheDesktopRuntimeInventory = {
    ...INVENTORY_WITHOUT_GROK,
    observedAt: "2026-08-04T11:59:00.000Z",
    freshness: { source: "startup_cache", ageMs: 60_000, ttlMs: 60_000 },
  }
  const observedInventory: CodevalancheDesktopRuntimeInventory = {
    ...INVENTORY_WITHOUT_GROK,
    observedAt: "2026-08-04T12:00:01.000Z",
    freshness: { source: "observed", ageMs: 0, ttlMs: 60_000 },
  }
  const calls: string[] = []
  const snapshots: Array<CodevalancheDesktopRuntimeInventory | null> = []
  const fetchImpl = async (requestPath: string) => {
    calls.push(requestPath)
    return {
      ok: true,
      json: async () => ({ ok: true, inventory: calls.length === 1 ? startupInventory : observedInventory }),
    }
  }

  const { convergeCodevalancheDesktopRuntimeInventoryOnMount } = loadCodevalancheDesktopCliQualificationPanel()
  assert.equal(typeof convergeCodevalancheDesktopRuntimeInventoryOnMount, "function")
  if (typeof convergeCodevalancheDesktopRuntimeInventoryOnMount !== "function") return
  await convergeCodevalancheDesktopRuntimeInventoryOnMount({
    fetchImpl,
    initialInventory: null,
    onSnapshot: (result) => snapshots.push(result.inventory),
  })

  assert.deepEqual(calls, [
    "/api/codevalanche-desktop/providers/inventory",
    "/api/codevalanche-desktop/providers/inventory?fresh=1",
  ])
  assert.deepEqual(snapshots.map((snapshot) => snapshot?.freshness.source), ["startup_cache", "observed"])
})

// Lot C (C3): the terminal sign-in closes Settings, so the row is usually not
// mounted when the sign-in ends. When a sign-in was out recently, the row reads
// fresh on mount even from an observed (not startup-cache) snapshot; without
// that flag an observed snapshot is used as it is, as before.
test("a recent CLI sign-in makes the mount take one live observation even from an observed snapshot", async () => {
  const observedBefore: CodevalancheDesktopRuntimeInventory = {
    ...INVENTORY_WITHOUT_GROK,
    observedAt: "2026-08-04T11:59:00.000Z",
    freshness: { source: "observed", ageMs: 30_000, ttlMs: 60_000 },
  }
  const observedAfter: CodevalancheDesktopRuntimeInventory = {
    ...INVENTORY_WITHOUT_GROK,
    observedAt: "2026-08-04T12:00:01.000Z",
    freshness: { source: "observed", ageMs: 0, ttlMs: 60_000 },
  }
  const { convergeCodevalancheDesktopRuntimeInventoryOnMount } = loadCodevalancheDesktopCliQualificationPanel()
  for (const forceRefresh of [false, true]) {
    const calls: string[] = []
    const snapshots: Array<string | undefined> = []
    await (convergeCodevalancheDesktopRuntimeInventoryOnMount as (input: Record<string, unknown>) => Promise<void>)({
      fetchImpl: async (requestPath: string) => {
        calls.push(requestPath)
        return { ok: true, json: async () => ({ ok: true, inventory: observedAfter }) }
      },
      initialInventory: observedBefore,
      forceRefresh,
      onSnapshot: (result: { inventory: CodevalancheDesktopRuntimeInventory | null }) => snapshots.push(result.inventory?.observedAt),
    })
    assert.deepEqual(calls, forceRefresh ? ["/api/codevalanche-desktop/providers/inventory?fresh=1"] : [], String(forceRefresh))
    assert.deepEqual(
      snapshots,
      forceRefresh ? ["2026-08-04T11:59:00.000Z", "2026-08-04T12:00:01.000Z"] : ["2026-08-04T11:59:00.000Z"],
      String(forceRefresh),
    )
  }
  const panel = readFileSync(
    path.join(process.cwd(), "app/studio/settings/_components/CodevalancheDesktopCliQualificationPanel.tsx"),
    "utf8",
  )
  assert.match(panel, /forceRefresh: hasRecentCodevalancheStudioCliSignInActivity\(\)/u, "the mount asks the sign-in broker")
})

test("a failed Re-check retains the last report and marks it stale for recovery", async () => {
  const { runCodevalancheDesktopRuntimeInventoryCheck } = loadCodevalancheDesktopCliQualificationPanel()
  const result = await runCodevalancheDesktopRuntimeInventoryCheck({
    refresh: true,
    previousInventory: INVENTORY,
    fetchImpl: async () => ({ ok: false, json: async () => ({ error: "cli_qualification_unavailable" }) }),
  })

  assert.equal(result.inventory, INVENTORY)
  assert.equal(result.error, "cli_qualification_unavailable")
  assert.equal(result.stale, true)
})

test("the button is wired to the same function the Re-check smoke drives", () => {
  const source = readFileSync(
    path.join(process.cwd(), "app/studio/settings/_components/CodevalancheDesktopCliQualificationPanel.tsx"),
    "utf8",
  )
  // The button calls the same canonical-inventory refresh the smoke drives.
  assert.match(source, /onClick=\{\(\) => void onRefresh\(\)\}/)
  assert.match(source, /load\(true, inventory\)/)
  assert.match(source, /runCodevalancheDesktopRuntimeInventoryCheck/)
  assert.doesNotMatch(source, /fetchCodevalancheDesktopCliQualification|fetchCodevalancheDesktopCliUpdates/)
})

test("an error row reports its own failure without erasing the other CLIs", () => {
  const html = render()

  assert.ok(!html.includes("zcode_probe_failed"))
  assert.match(rowOf(html, "zcode"), /ZCode could not be qualified/u)
  // The healthy rows are still fully rendered alongside the failed one.
  for (const cliId of ["codex", "claude"]) {
    assert.ok(html.includes(`codevalanche-cli-qualification-row-${cliId}`), cliId)
  }
})

test("the rendered panel is written out as inspectable evidence", () => {
  // Kept out of the repository: this is an artifact for a human to look at, not
  // a fixture to assert against.
  const directory = mkdtempSync(path.join(os.tmpdir(), "codevalanche-cli-qualification-"))
  const file = path.join(directory, "settings-cli-qualification.html")
  writeFileSync(file, render(), "utf8")
  assert.ok(file.endsWith(".html"))
})

test("CLI diagnostics publish Settings inventory without a second mount request", async () => {
  const { convergeCodevalancheDesktopRuntimeInventoryOnMount } = loadCodevalancheDesktopCliQualificationPanel()
  const snapshots: Array<CodevalancheDesktopRuntimeInventory | null> = []
  let requests = 0
  await convergeCodevalancheDesktopRuntimeInventoryOnMount({
    initialInventory: { ...INVENTORY, freshness: { ...INVENTORY.freshness, source: "cache" } },
    fetchImpl: async () => { requests++; throw Error("Settings already supplied inventory") },
    onSnapshot: result => snapshots.push(result.inventory),
  })
  assert.equal(requests, 0)
  assert.equal(snapshots.length, 1, "a later Settings inventory prop must replace loading/older diagnostics")
  // Connections: Settings > AI Connections reads the inventory Settings supplied instead of a second mount request.
  const familySource = readFileSync(path.join(process.cwd(), "app/studio/settings/_components/AiProviderFamiliesSection.tsx"), "utf8")
  assert.match(familySource, /return <AiConnectionsSettings \{\.\.\.input\} \/>/)
  const connectionsSource = readFileSync(path.join(process.cwd(), "app/studio/settings/_components/AiConnectionsSettings.tsx"), "utf8")
  assert.match(connectionsSource, /settingsInventory\.current = input\.runtimeInventory/)
  assert.match(connectionsSource, /const supplied = !refresh && settingsInventory\.current \? settingsInventory\.current : null/)
  // 4deed09ba: each observation publishes on its own; a supplied inventory skips the request entirely.
  assert.match(connectionsSource, /supplied \? Promise\.resolve\(\) : fetchCodevalancheDesktopRuntimeInventory\(\{ refresh \}\)/)
  assert.match(connectionsSource, /mergeAiConnectionsRuntimeClis\(qualification\?\.clis, runtimeInventory \?\? input\.runtimeInventory\)/)
  const panelSource = readFileSync(path.join(process.cwd(), "app/studio/settings/_components/CodevalancheDesktopSettingsPanel.tsx"), "utf8")
  assert.match(panelSource, /runtimeInventory=\{input\.result\?\.runtimeInventory\}/)
})

test("Installed CLIs carries the automatic-update control and says quietly which version an automatic update installed", () => {
  const { CodevalancheDesktopCliQualificationPanel } = loadCodevalancheDesktopCliQualificationPanel()
  const row = INVENTORY.providers.find((provider) => provider.cli?.detectedVersion)?.cli
  assert.ok(row?.detectedVersion)
  const markup = (autoUpdateControl?: unknown) => renderToStaticMarkup(createElement(CodevalancheDesktopCliQualificationPanel as never, {
    initialInventory: INVENTORY, ...(autoUpdateControl ? { autoUpdateControl } : {}),
  }))
  const line = `codevalanche-cli-qualification-auto-updated-${row.cliId}`
  try {
    assert.doesNotMatch(markup(), new RegExp(line), "nothing to say before an automatic update")
    providerRuntimeEvents.publishCodevalancheDesktopCliAutoUpdated({ cliId: row.cliId, version: `${row.detectedVersion}-other`, atMs: 1 }, new EventTarget())
    assert.doesNotMatch(markup(), new RegExp(line), "a version that is no longer running is not claimed")
    providerRuntimeEvents.publishCodevalancheDesktopCliAutoUpdated({ cliId: row.cliId, version: row.detectedVersion, atMs: 1 }, new EventTarget())
    const html = markup(createElement("span", { "data-testid": "cli-auto-update-control" }))
    assert.match(html, new RegExp(`data-testid="${line}"[^>]*>Updated automatically to v${row.detectedVersion.replaceAll(".", "\\.")}<`))
    assert.ok(html.indexOf("cli-auto-update-control") < html.indexOf("codevalanche-cli-qualification-row-"), "the control sits above the rows")
    assert.doesNotMatch(html, /role="alert"|role="dialog"/, "no toast, no modal")
  } finally {
    providerRuntimeEvents.forgetCodevalancheDesktopCliAutoUpdate(row.cliId)
  }
})

type AutoUpdateFailureDescriber = (input: {
  label: string
  qualifiedTarget: string | null | undefined
  failure: { target: string; code: string; count: number; retryAtMs: number } | null | undefined
  nowMs?: number
}) => string | null

// #151 (12 Oct 2026): Codex failed to download for 11 hours and only
// sidecar.log knew. From the second failure in a row the row says why, in
// plain words, and the local time of the next automatic try.
test("the failing sentence names the reason and the next try's local time, with the day when it is not today", () => {
  const describe = (loadCodevalancheDesktopCliQualificationPanel() as unknown as {
    describeCodevalancheDesktopCliAutoUpdateFailure: AutoUpdateFailureDescriber
  }).describeCodevalancheDesktopCliAutoUpdateFailure
  const nowMs = new Date(2026, 9, 12, 9, 0).getTime()
  const failure = { target: "0.163.0", code: "download_failed", count: 2, retryAtMs: new Date(2026, 9, 12, 13, 5).getTime() }
  const codex = { label: "Codex", qualifiedTarget: "0.163.0", nowMs }
  assert.equal(describe({ ...codex, failure }),
    "Can't update Codex to v0.163.0 automatically. Nothing was changed. Check your internet connection, then try again. Next automatic try: 13:05.")
  assert.equal(describe({ ...codex, failure: { ...failure, retryAtMs: new Date(2026, 9, 13, 2, 30).getTime() } }),
    "Can't update Codex to v0.163.0 automatically. Nothing was changed. Check your internet connection, then try again. Next automatic try: D(13|short|false) 02:30.")
  // #138: a Codex run holding the pack is the one cause that says to close it.
  assert.equal(describe({ ...codex, failure: { ...failure, code: "runtime_pack_busy" } }),
    "Can't update Codex to v0.163.0 automatically. Close any terminal or app that is using Codex, then try again. Next automatic try: 13:05.")
  assert.equal(describe({ ...codex, failure: { ...failure, code: "something_nobody_emits" } }),
    "Can't update Codex to v0.163.0 automatically. Something went wrong, and the cause is not known. Try again. Next automatic try: 13:05.")
  assert.equal(describe({ ...codex, failure: { ...failure, count: 1 } }), null, "one failure can be a blip")
  assert.equal(describe({ ...codex, failure: { ...failure, target: "0.162.1" } }), null, "a version the row no longer offers")
  assert.equal(describe({ ...codex, qualifiedTarget: null, failure }), null)
  assert.equal(describe({ ...codex, failure: null }), null)
})

test("a CLI whose automatic update keeps failing offers Try again without internal codes", () => {
  const { CodevalancheDesktopCliQualificationPanel } = loadCodevalancheDesktopCliQualificationPanel()
  const inventory = withUpdatableCodex({ qualifiedTarget: "0.61.0" })
  const markup = () => renderToStaticMarkup(createElement(CodevalancheDesktopCliQualificationPanel as never, {
    initialInventory: inventory,
    initialUpdateStateRecovered: true,
  }))
  const notice = "codevalanche-cli-qualification-auto-update-failing-codex"
  const quiet = new EventTarget()
  const retryAtMs = Date.now() + 60_000
  try {
    providerRuntimeEvents.publishCodevalancheDesktopCliAutoUpdateFailed({ cliId: "codex", target: "0.61.0", code: "cli_update_download_failed", count: 1, retryAtMs }, quiet)
    assert.doesNotMatch(markup(), new RegExp(notice), "one failure can be a blip: the row stays quiet")
    providerRuntimeEvents.publishCodevalancheDesktopCliAutoUpdateFailed({ cliId: "codex", target: "0.61.0", code: "cli_update_download_failed", count: 2, retryAtMs }, quiet)
    const html = markup()
    const sentence = new RegExp(`data-testid="${notice}"[^>]*>([^<]*)<`, "u").exec(html)
    assert.ok(sentence, `no failing sentence rendered: ${html}`)
    assert.match(sentence[1]!, /^Can(?:'|&#x27;)t update Codex CLI to v0\.61\.0 automatically\. Nothing was changed\. Check your internet connection, then try again\. Next automatic try: [^<]+\.$/u)
    assert.doesNotMatch(sentence[1]!, /cli_update_/u, "the code is never part of the sentence")
    assert.doesNotMatch(html, /cli_update_download_failed|<details/u)
    assert.match(html, /data-testid="codevalanche-cli-qualification-update-codex"[^>]*>Try again<\/button>/u, "the row's one button retries now")
    assert.doesNotMatch(html, /role="alert"|role="dialog"/u, "no toast, no modal")
  } finally {
    providerRuntimeEvents.forgetCodevalancheDesktopCliAutoUpdateFailure("codex", quiet)
  }
  const after = markup()
  assert.doesNotMatch(after, new RegExp(notice), "once the CLI moved, the row stops saying it fails")
  assert.match(after, /data-testid="codevalanche-cli-qualification-update-codex"[^>]*>Update Codex CLI<\/button>/u)
})
