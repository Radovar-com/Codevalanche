/**
 * A queued message offers no Steer of its own (owner mockup, 24 Oct 2026,
 * "like Claude Code"): there is ONE Send, and the Studio picks steer or queue
 * by itself. A message that waits for the end of the turn is a faded bubble
 * at the bottom of the conversation -- "It will read this at the next step",
 * Edit, and a "⋯" menu for its order and Delete.
 *
 * RETIRED HERE (lane MB, 24 Sep 2026 and its follow-ups): a per-row "Steer
 * now" in the queued list, enabled or disabled by harness, saved preference,
 * run state, files and session commands, with a tooltip for each reason. The
 * rules it carried now live where the one Send decides
 * (`agentChatFollowUpSubmitPlan.ts`, `agentChatSteerFiles.ts`).
 *
 * Same transpile-and-resolve harness as `composer-queued-follow-up-states`.
 */
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import path from "node:path"
import test from "node:test"

import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import ts from "typescript"
import { build } from "esbuild"

import { registerRepositoryImportResolution } from "../_helpers/sessionTestHelpers.mts"
import type { StudioChatPendingAttachment } from "../../app/studio/_state/studioReducer.ts"
import type { CodevalancheStudioQueuedPrompt } from "../../app/studio/_components/codevalancheStudioChatPanelShared.ts"

registerRepositoryImportResolution()
const studioLocalization = await import("../../lib/localization/codevalancheStudioLocalization.ts")
const chatPanelShared = await import("../../app/studio/_components/codevalancheStudioChatPanelShared.ts")
const queuedPromptOperations = await import("../../app/studio/_components/containers/agentChatQueuedPromptOperations.ts")
const followUpQueueModel = await import("../../app/studio/_components/codevalancheStudioComposerFollowUpQueueModel.ts")
const runningAgentProgressModel = await import("../../app/studio/_components/runningAgentProgressModel.ts")
const interactionStyles = await import("../../lib/ui/interaction-styles.ts")
const floatingMenuGeometry = await import("../../app/studio/_components/codevalancheStudioFloatingMenuGeometry.ts")
// Lot E — E2 (D-8): a queued row reads through the transcript's own formatter. The real module.
const previewAnnotationDisplay = await import("../../app/studio/_components/previewAnnotationDisplay.ts")
const workspaceRevisionNoticeModel = await import("../../app/studio/_components/workspaceRevisionNoticeModel.ts")
const utils = await import("../../lib/utils.ts")
const midRunMessageModel = await import("../../app/studio/_components/codevalancheStudioMidRunMessageModel.ts")
const { presentCodevalancheStudioMidRunQueuedRow } = midRunMessageModel

const nodeRequire = createRequire(import.meta.url)
const REPO_ROOT = path.join(import.meta.dirname, "..", "..")
const PANELS_PATH = path.join(REPO_ROOT, "app", "studio", "_components", "CodevalancheStudioChatCoordinationPanels.tsx")
const BUTTON_PATH = path.join(REPO_ROOT, "components", "ui", "button.tsx")
const COMPOSER_SURFACE_PATH = path.join(REPO_ROOT, "app", "studio", "_components", "CodevalancheStudioComposerSurface.tsx")

// Use the panel's real shared controls, including the icon registry.
const controls = await build({
  stdin: { resolveDir: REPO_ROOT, contents: [
    'export * as icons from "./components/ui/icons"',
    'export * as banner from "./components/ui/banner"',
    'export * as decision from "./components/ui/decision-surface"',
  ].join("\n") },
  bundle: true, write: false, format: "cjs", platform: "node", jsx: "automatic", external: ["react", "react-dom"],
})
const shared = { exports: {} as Record<string, unknown> }
new Function("require", "module", "exports", controls.outputFiles[0]!.text)(nodeRequire, shared, shared.exports)

const PASS_THROUGH: Record<string, unknown> = {
  [path.join(REPO_ROOT, "components/ui/icons")]: shared.exports.icons,
  [path.join(REPO_ROOT, "components/ui/banner")]: shared.exports.banner,
  [path.join(REPO_ROOT, "components/ui/decision-surface")]: shared.exports.decision,
  [path.join(REPO_ROOT, "lib/localization/codevalancheStudioLocalization")]: studioLocalization,
  [path.join(REPO_ROOT, "app/studio/_components/codevalancheStudioChatPanelShared")]: chatPanelShared,
  [path.join(REPO_ROOT, "app/studio/_components/containers/agentChatQueuedPromptOperations")]: queuedPromptOperations,
  [path.join(REPO_ROOT, "app/studio/_components/codevalancheStudioComposerFollowUpQueueModel")]: followUpQueueModel,
  [path.join(REPO_ROOT, "app/studio/_components/runningAgentProgressModel")]: runningAgentProgressModel,
  [path.join(REPO_ROOT, "lib/ui/interaction-styles")]: interactionStyles,
  [path.join(REPO_ROOT, "app/studio/_components/codevalancheStudioFloatingMenuGeometry")]: floatingMenuGeometry,
  [path.join(REPO_ROOT, "app/studio/_components/previewAnnotationDisplay")]: previewAnnotationDisplay,
  // 8 Nov 2026: a paused row's line says why it is paused, through the shared model.
  [path.join(REPO_ROOT, "app/studio/_components/codevalancheStudioMidRunMessageModel")]: midRunMessageModel,
  [path.join(REPO_ROOT, "app/studio/_components/workspaceRevisionNoticeModel")]: workspaceRevisionNoticeModel,
  [path.join(REPO_ROOT, "lib/utils")]: utils,
  // Unused by QueuedFollowUpPanel; the only stub in this harness.
  // The row's More menu (Astra 40 MenuSurface) is portaled only while a menu is
  // open, which a static render never does.
  [path.join(REPO_ROOT, "components/ui/dropdown-menu")]: { MenuSurface: () => null },
  [path.join(REPO_ROOT, "app/studio/_components/CodevalancheStudioCoordinationDiffPreview")]: {
    CoordinationDiffPreview: () => null,
  },
}
const NODE_PACKAGES = new Set([
  "react", "react/jsx-runtime", "react-dom", "lucide-react", "@radix-ui/react-slot", "class-variance-authority",
])
const moduleCache = new Map<string, Record<string, unknown>>()

function loadComponentModule(absolutePath: string): Record<string, unknown> {
  const cached = moduleCache.get(absolutePath)
  if (cached !== undefined) return cached
  const compiled = ts.transpileModule(readFileSync(absolutePath, "utf8"), {
    compilerOptions: {
      esModuleInterop: true,
      jsx: ts.JsxEmit.ReactJSX,
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
    fileName: absolutePath,
  }).outputText
  const moduleRecord = { exports: {} as Record<string, unknown> }
  moduleCache.set(absolutePath, moduleRecord.exports)
  const runtimeRequire = (specifier: string): unknown => {
    if (NODE_PACKAGES.has(specifier)) return nodeRequire(specifier)
    const resolved = specifier.startsWith("@/")
      ? path.join(REPO_ROOT, specifier.slice(2))
      : path.resolve(path.dirname(absolutePath), specifier)
    const bare = resolved.replace(/\.tsx?$/u, "")
    if (bare in PASS_THROUGH) return PASS_THROUGH[bare]
    if (bare === BUTTON_PATH.replace(/\.tsx$/u, "")) return loadComponentModule(BUTTON_PATH)
    // The composer surface radius classes the panel re-exports (FN): a real leaf module.
    if (bare === COMPOSER_SURFACE_PATH.replace(/\.tsx$/u, "")) return loadComponentModule(COMPOSER_SURFACE_PATH)
    throw new Error(`Unmapped QueuedFollowUpPanel dependency: ${specifier} (from ${path.basename(absolutePath)})`)
  }
  new Function("require", "module", "exports", compiled)(runtimeRequire, moduleRecord, moduleRecord.exports)
  return moduleRecord.exports
}

function renderPanel(props: Record<string, unknown>): string {
  const { QueuedFollowUpPanel } = loadComponentModule(PANELS_PATH) as {
    QueuedFollowUpPanel: (props: Record<string, unknown>) => unknown
  }
  return renderToStaticMarkup(createElement(QueuedFollowUpPanel as never, props as never))
}

const noop = () => undefined
const queuedRow: CodevalancheStudioQueuedPrompt = {
  id: "q", body: "pai si refa conexiunea", createdAt: "2026-09-24T12:47:41.000Z", attachments: [],
  queueDelivery: { state: "queued" },
}

const t = (key: string) => studioLocalization.translateCodevalancheStudio(key as never)

function panelWith(prompts: CodevalancheStudioQueuedPrompt[], extra: Record<string, unknown> = {}) {
  return renderPanel({
    queuedPrompts: prompts,
    connectedAbove: false,
    onRemoveQueuedPrompt: noop,
    onMoveQueuedPrompt: noop,
    onMakeQueuedPromptNext: noop,
    onEditQueuedPrompt: noop,
    onClearQueuedPrompts: noop,
    ...extra,
  })
}

const storedImage: StudioChatPendingAttachment = {
  localId: "cwaa_1de7c33e", id: "cwaa_1de7c33e", batchId: "cab_1", fileName: "image.png", mimeType: "image/png",
  sizeBytes: 77_000, kind: "image", previewUrl: null, status: "ready", error: null,
}
const withFiles: CodevalancheStudioQueuedPrompt = {
  ...queuedRow,
  id: "q-files",
  body: "uite capturile",
  attachments: [storedImage],
}

test("no queued row offers a Steer of its own, enabled or disabled, whatever it holds", () => {
  for (const prompt of [queuedRow, withFiles, { ...queuedRow, id: "q-session", body: "/compact" }]) {
    const html = panelWith([prompt])
    assert.match(html, /data-testid="studio-queued-follow-up-row"/u, "the row itself is still drawn where the panel lists rows")
    assert.doesNotMatch(html, /data-testid="studio-queued-follow-up-steer"/u, `${prompt.body}: no per-row Steer`)
    assert.doesNotMatch(html, new RegExp(t("studio.core.steerQueuedFollowUp")), "no Steer label or tooltip")
  }
})

test("the composer's panel lists no rows: queued messages stand in the conversation", () => {
  const html = panelWith([queuedRow, withFiles], { listRows: false })
  assert.doesNotMatch(html, /data-testid="studio-queued-follow-up-row"/u)
})

test("sent waiting messages stay at full strength without a footer, Edit or manual delivery action", () => {
  // Owner, 3 Nov 2026: once sent, it is sent. Held messages remain actionable below.
  for (const state of ["queued", "sending", "sent"] as const) {
    const waiting = presentCodevalancheStudioMidRunQueuedRow({ state, firstHeld: false, canRetry: true })
    assert.equal(waiting.faded, false)
    // Mandate A2 (5 Dec 2026): a message still waiting in the queue says so; leaving it, it says nothing.
    assert.equal(waiting.line, state === "queued" ? t("studio.core.queuedFollowUpStateQueued") : "")
    assert.equal(waiting.canEdit, false)
    assert.equal(waiting.action, null, "it goes by itself; there is no per-row Steer or Retry")
  }
})

test("paused and failed messages stay editable and only their first held row offers Retry", () => {
  for (const state of ["paused", "failed"] as const) {
    const first = presentCodevalancheStudioMidRunQueuedRow({ state, firstHeld: true, canRetry: true })
    assert.equal(first.phase, "held")
    assert.ok(first.line)
    assert.equal(first.canEdit, true)
    assert.equal(first.action, "retry")
    assert.equal(presentCodevalancheStudioMidRunQueuedRow({ state, firstHeld: false, canRetry: true }).action, null)
    assert.equal(presentCodevalancheStudioMidRunQueuedRow({ state, firstHeld: true, canRetry: false }).action, null)
  }
})
