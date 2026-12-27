import { buildCodevalancheSecretShapeBrowserModules } from "./codevalancheSecretShapeBrowserModules.mts"
import fs from "node:fs/promises"
import path from "node:path"
import ts from "typescript"

import { codevalancheSharedSurfaceStandIns } from "./codevalancheSharedSurfaceStandIns.mts"
import { buildSharedBrowserDependencies } from "./astra135SharedBrowserDependencies.mts"

// Strict browser registries need the new shared dependencies under the exact
// spellings emitted by their production callers. Every helper stays real.
export async function buildCodevalancheSharedBrowserModules(): Promise<Record<string, string>> {
  const root = path.resolve(import.meta.dirname, "..", "..")
  const modules: Record<string, string> = { ...await buildSharedBrowserDependencies(), ...codevalancheSharedSurfaceStandIns() }
  Object.assign(modules, await buildCodevalancheSecretShapeBrowserModules())
  // Registries cache by ID, so aliases must re-export one factory. Repeating
  // its source creates separate locale stores and React contexts per spelling.
  function registerAliases(ids: string[], code: string): void {
    const [canonical, ...aliases] = ids
    modules[canonical!] = code
    for (const id of aliases) modules[id] = `module.exports = require(${JSON.stringify(canonical)});`
  }
  for (const file of [
    "lib/client-runtime/codevalancheRunStreamSeatPlan.ts",
    "lib/client-runtime/codevalancheRunStreamSeats.ts",
    "lib/desktop/notifications/stateNotificationClient.ts",
    "lib/desktop/notifications/stateAnnouncements.ts",
    "lib/desktop/notifications/notificationStateRead.ts",
    "lib/desktop/notifications/notificationSettingsObserver.ts",
    "lib/desktop/notifications/notificationUpdateOwner.ts",
    "lib/desktop/notifications/updateObservationValidity.ts",
    "lib/codevalanche/session/codevalancheSessionStore.ts",
    "lib/codevalanche/session/sessionVerificationOutcome.ts",
    "lib/ui/codevalancheWakeSignal.ts",
    "lib/localization/codevalancheDisplayFormat.ts",
    "lib/localization/codevalancheLocalePresentationRef.ts",
    "lib/localization/codevalancheTimeFormat.ts",
    "lib/localization/codevalancheLocaleCatalog.ts",
    "lib/localization/generated/languages.ts",
    "lib/agent/codevalancheSecretLikeRedaction.ts",
    // E1-BUDGET (UPF 1.5): the steps fold and wire read a run-limit note from
    // this pure, dependency-free policy module (`./codevalancheAgentRunLimitPolicy.ts`).
    "lib/agent/codevalancheAgentRunLimitPolicy.ts",
    "lib/codevalanche/workspace/workspaceConversationSearchText.ts",
    // Recipes (Astra 70): the slash list appends saved recipes through this pure module.
    "lib/recipes/codevalancheRecipes.ts",
    "lib/jsonText.ts",
    "lib/desktop/codevalancheDesktopModelsAuthoritySnapshot.ts",
    "lib/ai/codevalancheProviderContracts.ts",
    "lib/ai/providerIdentity.ts",
    "lib/ui/provider-brand-identity.ts",
    "app/studio/_components/codevalancheStudioBrowserAgentActivity.ts",
    "app/studio/_components/codevalancheStudioEngineState.ts",
    "app/studio/_components/codevalancheStudioErrors.ts",
    "app/studio/_components/transcript/transcriptTurnRowMemo.ts",
  ]) {
    const code = ts.transpileModule(await fs.readFile(path.join(root, file), "utf8"), {
      fileName: file,
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText
    registerAliases([`@/${file}`, `@/${file.replace(/\.ts$/u, "")}`, `./${path.basename(file)}`, `./${path.basename(path.dirname(file))}/${path.basename(file)}`, ...["../", "../../", "../../../", "../../../../"].map(prefix => prefix + file)], code)
    // Production TSX imports shared local hooks without an extension. Resolve
    // that spelling to the same real source factory as its explicit .ts form.
    modules[`./${path.basename(file, ".ts")}`] = `module.exports = require(${JSON.stringify(`./${path.basename(file)}`)});`
    // PTY lives inside lib/desktop rather than above lib.
    if (file.startsWith("lib/localization/")) modules[`../${file.slice(4)}`] = `module.exports = require(${JSON.stringify(`@/${file}`)});`
  }
  modules["./transcript/transcriptTurnRowMemo"] = modules["./transcriptTurnRowMemo"]!
  for (const [alias, canonical] of Object.entries({
    '../notifications/notificationUpdateOwner.ts': 'lib/desktop/notifications/notificationUpdateOwner.ts',
    '../../client-runtime/codevalancheRunStreamSeats.ts': 'lib/client-runtime/codevalancheRunStreamSeats.ts',
    './notificationStateRead.ts': 'lib/desktop/notifications/notificationStateRead.ts',
    './stateNotificationClient.ts': 'lib/desktop/notifications/stateNotificationClient.ts',
    './updateObservationValidity.ts': 'lib/desktop/notifications/updateObservationValidity.ts',
    './notifications/updateObservationValidity.ts': 'lib/desktop/notifications/updateObservationValidity.ts',
    '../../codevalanche/session/codevalancheSessionStore.ts': 'lib/codevalanche/session/codevalancheSessionStore.ts',
    '../../ui/codevalancheWakeSignal.ts': 'lib/ui/codevalancheWakeSignal.ts',
    './sessionVerificationOutcome.ts': 'lib/codevalanche/session/sessionVerificationOutcome.ts',
  })) modules[alias] = `module.exports = require(${JSON.stringify('@/' + canonical)});`
  modules["../ai/providerIdentity.ts"] = "module.exports = require('./providerIdentity.ts');"
  const favoritesFile = "app/studio/_components/codevalancheStudioModelFavorites.ts"
  const favorites = ts.transpileModule(await fs.readFile(path.join(root, favoritesFile), "utf8"), {
    fileName: favoritesFile, compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText.replace(/require\((['"])(\.\/[^'"]+)\.ts\1\)/gu, (_match, quote, relative) => `require(${quote}${relative}${quote})`)
  modules["./codevalancheStudioModelFavorites"] = favorites
  modules["../../../lib/localization/codevalancheStudioLocalization.ts"] = "module.exports = require('@/lib/localization/codevalancheStudioLocalization');"
  // W7-CONT-LOCAL: the chat panel's "Continue locally?" question renders
  // nothing until a cloud outage is announced; its own mounted test
  // (`codevalanche-continue-local-offer-mounted.test.mts`) drives it for real.
  modules["./CodevalancheStudioContinueLocalOffer"] = "exports.CodevalancheStudioContinueLocalOffer = () => null;"
  for (const file of ["codevalancheConversationAdvisory.ts"]) {
    modules[`./${file.replace(/\.tsx?$/u, "")}`] = ts.transpileModule(await fs.readFile(path.join(root, "app/studio/_components", file), "utf8"), {
      fileName: file, compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
    }).outputText
  }
  // Recovery controls have their own real-component tests; older composer fixtures have no quota reading.
  modules["./CodevalancheQuotaRecoveryRow"] = "exports.CodevalancheQuotaRecoveryRow = () => null;"
  // Astra 92: the "continue on another model" offer has its own mounted tests.
  modules["./CodevalancheStudioContinueAlternateModelOffer"] = "exports.CodevalancheStudioContinueAlternateModelOffer = () => null;"
  // Recipes have their own lane; the composer path only passes through their provider.
  modules["./CodevalancheRecipes"] = "exports.CodevalancheRecipePinProvider = (props) => props.children; exports.CodevalancheUseRecipeDialog = () => null;"
  modules["./useCodevalancheRecipes"] = "exports.useCodevalancheRecipes = () => ({ ready: true, recipes: [] });"
  // Connected services (Supabase/Vercel chat) have their own lanes; none is connected here.
  modules["./useConnectedServiceConversation"] = "exports.useConnectedServiceConversation = () => ({ available: [] });"
  modules["./ConnectedServiceConversation"] = "exports.ConnectedServiceConversation = () => null;"
  modules["./codevalancheConnectedServiceCommands"] = "exports.connectedServiceCommands = () => [];"
  // GitHub task import has its own lane (test:github-task); no task is attached here.
  modules["./useGithubTaskComposer"] = "exports.useGithubTaskComposer = () => ({ task: null, reading: false, notice: null, onPaste() {}, onKeyDown() {}, importInput: () => false, submitted() {}, remove() {} });"
  modules["./CodevalancheGithubTaskCard"] = "exports.CodevalancheGithubTaskCard = () => null;"
  // Next-message suggestion (Astra 93) has its own lane; no local model is ready here.
  modules["./composerPredictionContext"] = "exports.buildComposerPredictionContext = () => null;"
  modules["./useComposerPrediction"] = "exports.useComposerPrediction = () => ({ action: null, dismiss() {}, accept() { return null } });"
  // Sol 1: the picker reads whether it is drawn in the browser. The real
  // context module, compiled with React in scope for its one Provider.
  const surfaceFile = "lib/browser-remote/BrowserRemoteSurfaceContext.tsx"
  const surface = `const React = require("react");
${ts.transpileModule(await fs.readFile(path.join(root, surfaceFile), "utf8"), {
    fileName: surfaceFile, compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React },
  }).outputText}`
  registerAliases([`@/${surfaceFile}`, "@/lib/browser-remote/BrowserRemoteSurfaceContext", ...["../", "../../", "../../../", "../../../../"].map(prefix => prefix + surfaceFile)], surface)
  return modules
}
