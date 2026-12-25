/**
 * The queued list under the composer, rendered from the real
 * `QueuedFollowUpPanel` (lane steering-queue, 2026-09-05).
 *
 * One row per delivery state. The assertions are the owner's complaints
 * turned into checks: a message the harness has picked up (Sending, Sent)
 * leaves the list and lives in the conversation only (#159, owner 12 Oct
 * 2026 -- it used to stay listed as the queue's first row, the running
 * message shown twice under a header that counted one row fewer); a row that
 * refused to start says so and offers Retry, once; a row nobody can confirm
 * cannot be removed, reordered or edited; and the header counts exactly the
 * rows it draws.
 *
 * Loaded through the transpile-and-resolve harness this repository uses for
 * component rendering (`tests/components/agent-working-mark.test.mts`): the
 * `.tsx` is compiled with the TypeScript API, its `.ts` dependencies are the
 * real ESM modules, and the diff preview (unused by this panel) is the only
 * stub.
 */
import assert from "node:assert/strict"
import { existsSync, readFileSync } from "node:fs"
import { createRequire } from "node:module"
import path from "node:path"
import test from "node:test"

import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import ts from "typescript"

import { registerRepositoryImportResolution } from "../_helpers/sessionTestHelpers.mts"
import type { CodevalancheStudioQueuedPrompt } from "../../app/studio/_components/codevalancheStudioChatPanelShared.ts"

// The `@/` alias is a module hook: it has to be registered before any module
// whose import chain uses it is evaluated, so the pass-throughs load after it.
registerRepositoryImportResolution()
const studioLocalization = await import("../../lib/localization/codevalancheStudioLocalization.ts")
const chatPanelShared = await import("../../app/studio/_components/codevalancheStudioChatPanelShared.ts")
const queuedPromptOperations = await import("../../app/studio/_components/containers/agentChatQueuedPromptOperations.ts")
const followUpQueueModel = await import("../../app/studio/_components/codevalancheStudioComposerFollowUpQueueModel.ts")
const runningAgentProgressModel = await import("../../app/studio/_components/runningAgentProgressModel.ts")
const interactionStyles = await import("../../lib/ui/interaction-styles.ts")
const floatingMenuGeometry = await import("../../app/studio/_components/codevalancheStudioFloatingMenuGeometry.ts")
const midRunMessageModel = await import("../../app/studio/_components/codevalancheStudioMidRunMessageModel.ts")
// Lot E — E2 (D-8): a queued row reads through the transcript's own formatter. The real module.
const previewAnnotationDisplay = await import("../../app/studio/_components/previewAnnotationDisplay.ts")
const workspaceRevisionNoticeModel = await import("../../app/studio/_components/workspaceRevisionNoticeModel.ts")
const utils = await import("../../lib/utils.ts")
const userFacingFailure = await import("../../lib/agent/codevalancheUserFacingFailure.ts")
const surfaceStyles = await import("../../lib/ui/surface-styles.ts")

const nodeRequire = createRequire(import.meta.url)
const REPO_ROOT = path.join(import.meta.dirname, "..", "..")
const PANELS_PATH = path.join(REPO_ROOT, "app", "studio", "_components", "CodevalancheStudioChatCoordinationPanels.tsx")
const BUTTON_PATH = path.join(REPO_ROOT, "components", "ui", "button.tsx")
const COMPOSER_SURFACE_PATH = path.join(REPO_ROOT, "app", "studio", "_components", "CodevalancheStudioComposerSurface.tsx")
// The shared surfaces the panels now draw with (icon registry, banner, decision
// surface and the card it sits on): real modules, compiled like the button.
const ICONS_ROOT = path.join(REPO_ROOT, "components", "ui", "icons")
const UI_LEAVES = ["banner", "decision-surface", "card"].map(name => path.join(REPO_ROOT, "components", "ui", name))

const PASS_THROUGH: Record<string, unknown> = {
  [path.join(REPO_ROOT, "lib/localization/codevalancheStudioLocalization")]: studioLocalization,
  [path.join(REPO_ROOT, "app/studio/_components/codevalancheStudioChatPanelShared")]: chatPanelShared,
  [path.join(REPO_ROOT, "app/studio/_components/containers/agentChatQueuedPromptOperations")]: queuedPromptOperations,
  [path.join(REPO_ROOT, "app/studio/_components/codevalancheStudioComposerFollowUpQueueModel")]: followUpQueueModel,
  [path.join(REPO_ROOT, "app/studio/_components/runningAgentProgressModel")]: runningAgentProgressModel,
  [path.join(REPO_ROOT, "lib/ui/interaction-styles")]: interactionStyles,
  [path.join(REPO_ROOT, "app/studio/_components/codevalancheStudioFloatingMenuGeometry")]: floatingMenuGeometry,
  [path.join(REPO_ROOT, "app/studio/_components/codevalancheStudioMidRunMessageModel")]: midRunMessageModel,
  [path.join(REPO_ROOT, "app/studio/_components/previewAnnotationDisplay")]: previewAnnotationDisplay,
  [path.join(REPO_ROOT, "app/studio/_components/workspaceRevisionNoticeModel")]: workspaceRevisionNoticeModel,
  [path.join(REPO_ROOT, "lib/utils")]: utils,
  [path.join(REPO_ROOT, "lib/agent/codevalancheUserFacingFailure")]: userFacingFailure,
  [path.join(REPO_ROOT, "lib/ui/surface-styles")]: surfaceStyles,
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
    if (UI_LEAVES.includes(bare)) return loadComponentModule(bare + ".tsx")
    if (bare === ICONS_ROOT || bare.startsWith(ICONS_ROOT + path.sep)) {
      const file = [bare + ".tsx", bare + ".ts", path.join(bare, "index.ts")].find(candidate => existsSync(candidate))
      if (file) return loadComponentModule(file)
    }
    throw new Error(`Unmapped QueuedFollowUpPanel dependency: ${specifier} (from ${path.basename(absolutePath)})`)
  }
  new Function("require", "module", "exports", compiled)(runtimeRequire, moduleRecord, moduleRecord.exports)
  return moduleRecord.exports
}

type PanelProps = Record<string, unknown>
function renderPanel(props: PanelProps): string {
  const { QueuedFollowUpPanel } = loadComponentModule(PANELS_PATH) as {
    QueuedFollowUpPanel: (props: PanelProps) => unknown
  }
  return renderToStaticMarkup(createElement(QueuedFollowUpPanel as never, props as never))
}

function queued(id: string, body: string, queueDelivery?: CodevalancheStudioQueuedPrompt["queueDelivery"]): CodevalancheStudioQueuedPrompt {
  return { id, body, createdAt: "2026-09-05T00:00:00.000Z", attachments: [], ...(queueDelivery ? { queueDelivery } : {}) }
}

/** The rendered rows, each as its own HTML segment, in order. */
function rowsOf(html: string): string[] {
  return html.split('data-testid="studio-queued-follow-up-row"').slice(1)
}
function stateOf(rowHtml: string): string {
  return /data-queue-state="([a-z_]+)"/u.exec(rowHtml)?.[1] ?? "(none)"
}
function badgeOf(rowHtml: string): string {
  return />([^<]*)<\/span>/u.exec(rowHtml.slice(rowHtml.indexOf('data-testid="studio-queued-follow-up-state"')))?.[1] ?? "(none)"
}
function buttonIsDisabled(rowHtml: string, ariaLabel: string): boolean {
  const index = rowHtml.indexOf(`aria-label="${ariaLabel}"`)
  assert.ok(index >= 0, `row has no button labelled ${JSON.stringify(ariaLabel)}`)
  const open = rowHtml.lastIndexOf("<button", index)
  const close = rowHtml.indexOf(">", index)
  return /\sdisabled(?:=""|\s|>)/u.test(rowHtml.slice(open, close + 1))
}

const noop = () => undefined
const baseProps = {
  connectedAbove: false,
  onRemoveQueuedPrompt: noop,
  onMoveQueuedPrompt: noop,
  onMakeQueuedPromptNext: noop,
  onEditQueuedPrompt: noop,
  onClearQueuedPrompts: noop,
  onRetryQueuedPrompt: noop,
}

test("durably paused follow-ups remain clearable and offer an explicit retry", () => {
  const html = renderPanel({ ...baseProps, queuedPrompts: [queued("held", "keep this text", { state: "paused" })] })
  const [row] = rowsOf(html)
  assert.equal(stateOf(row!), "paused")
  assert.equal(badgeOf(row!), "Paused")
  assert.equal(buttonIsDisabled(row!, "Remove queued follow-up"), false)
  assert.equal(buttonIsDisabled(row!, "More queued follow-up actions"), false)
  assert.equal(buttonIsDisabled(row!, "Retry this queued follow-up"), false,
    "Retry is a visible action on the held row, as the composer notice says")
  // Live register #84: the count is a Studio plural now, so one row reads in the singular.
  assert.ok(html.includes('aria-label="Discard 1 queued follow-up"'))
})

test("when every waiting row is paused, only the first offers Retry, so one press sends them in the order they were sent", () => {
  // Retry un-pauses the queue by moving ITS row to the front. With a Retry on
  // every paused row, pressing the one on the newest message ran it first —
  // while the composer tells the person "Press Retry to send them in order"
  // (lane L2-A, 22 Sep 2026).
  const html = renderPanel({
    ...baseProps,
    queuedPrompts: [
      queued("a", "the follow-up queued before Stop", { state: "paused" }),
      queued("b", "a second one", { state: "paused" }),
      queued("new", "the message typed after Stop", { state: "paused" }),
    ],
  })
  const rows = rowsOf(html)
  assert.deepEqual(rows.map(stateOf), ["paused", "paused", "paused"])
  assert.equal(html.split('data-testid="studio-queued-follow-up-retry"').length - 1, 1, "one Retry, not one per row")
  assert.ok(rows[0]!.includes('data-testid="studio-queued-follow-up-retry"'), "the Retry sits on the row that goes first")
  for (const row of rows) {
    assert.equal(badgeOf(row), "Paused", "every held row still says so")
    assert.equal(buttonIsDisabled(row, "Remove queued follow-up"), false, "and can still be removed")
  }

  // A row the harness is running is not listed (#159); the first HELD row
  // still carries the one Retry.
  const behindSent = renderPanel({
    ...baseProps,
    queuedPrompts: [
      queued("s", "running", { state: "sent", serverRunId: "run_1" }),
      queued("a", "held one", { state: "paused" }),
      queued("b", "held two", { state: "paused" }),
    ],
  })
  const behindRows = rowsOf(behindSent)
  assert.deepEqual(behindRows.map(stateOf), ["paused", "paused"])
  assert.equal(behindSent.split('data-testid="studio-queued-follow-up-retry"').length - 1, 1)
  assert.ok(behindRows[0]!.includes('data-testid="studio-queued-follow-up-retry"'), "the first HELD row carries it")
  assert.equal(buttonIsDisabled(behindRows[0]!, "More queued follow-up actions"), false,
    "the first held row keeps its Retry menu")
})

test("the delivery states still waiting render as words, in queue order, and only the failed row offers Retry", () => {
  const html = renderPanel({
    ...baseProps,
    queuedPrompts: [
      queued("s", "the one that is running", { state: "sent", serverRunId: "run_1" }),
      queued("c", "the one being claimed", { state: "sending" }),
      queued("f", "the one that refused to start", { state: "failed" }),
      queued("u", "the steer nobody confirmed", { state: "delivery_unknown" }),
      queued("q", "the one still waiting", { state: "queued" }),
    ],
  })
  const rows = rowsOf(html)
  assert.deepEqual(rows.map(stateOf), ["failed", "delivery_unknown", "queued"])
  assert.equal(badgeOf(rows[0]!), "Did not start")
  assert.equal(badgeOf(rows[2]!), "Queued")
  assert.equal(html.split('data-testid="studio-queued-follow-up-retry"').length - 1, 1, "exactly one Retry, on the failed row")
  assert.ok(rows[0]!.includes('data-testid="studio-queued-follow-up-retry"'))
  assert.equal(buttonIsDisabled(rows[0]!, "More queued follow-up actions"), false,
    "the failed row still opens its Retry menu")
  assert.equal(buttonIsDisabled(rows[2]!, "More queued follow-up actions"), false)
  // Every row that still waits keeps its words on screen; the picked-up ones
  // are the conversation's (#159).
  for (const body of ["the one that refused to start", "the steer nobody confirmed", "the one still waiting"]) {
    assert.ok(html.includes(body), `the list must still show ${JSON.stringify(body)}`)
  }
  for (const body of ["the one that is running", "the one being claimed"]) {
    assert.equal(html.includes(body), false, `a picked-up message is not listed: ${JSON.stringify(body)}`)
  }
})

test("rows another session holds cannot be removed, reordered or opened; waiting rows can", () => {
  // The held row is an unconfirmed Steer: still listed (it waits for the
  // person), but no longer the queue's to move or remove.
  const html = renderPanel({
    ...baseProps,
    queuedPrompts: [
      queued("s", "unconfirmed", { state: "delivery_unknown" }),
      queued("f", "failed", { state: "failed" }),
      queued("q", "queued", { state: "queued" }),
    ],
  })
  const [sent, failed, waiting] = rowsOf(html)
  assert.equal(buttonIsDisabled(sent!, "Remove queued follow-up"), true)
  assert.equal(buttonIsDisabled(sent!, "More queued follow-up actions"), true)
  assert.equal(buttonIsDisabled(failed!, "Remove queued follow-up"), false)
  assert.equal(buttonIsDisabled(failed!, "More queued follow-up actions"), false)
  assert.equal(buttonIsDisabled(waiting!, "Remove queued follow-up"), false)
  // The held row cannot open a menu; waiting rows retain keyboard-accessible
  // reorder entries inside their More actions menu.
  assert.equal(buttonIsDisabled(sent!, "More queued follow-up actions"), true)
  assert.equal(buttonIsDisabled(failed!, "More queued follow-up actions"), false)
  assert.equal(buttonIsDisabled(waiting!, "More queued follow-up actions"), false)
  assert.equal(failed!.includes('aria-label="Move queued follow-up later"'), false,
    "reorder is not an extra row-level action")
  assert.equal(sent!.includes('draggable="true"'), false)
  assert.equal(failed!.includes('draggable="true"'), true)
})

test("#159: the message already running is not listed, and the header counts exactly the rows drawn", () => {
  // The owner's screen (12 Oct 2026, Haiku on Claude Code, "Working 25s"):
  // "1 follow-up queued" over TWO rows -- the first was the message the run
  // had already picked up, shown again under the conversation that runs it.
  const ownerCase = renderPanel({
    ...baseProps,
    queuedPrompts: [
      queued("s", "the message Claude is answering", { state: "sent", serverRunId: "run_1" }),
      queued("q", "the follow-up typed while it works", { state: "queued" }),
    ],
  })
  const ownerRows = rowsOf(ownerCase)
  assert.equal(ownerRows.length, 1, "only the follow-up that still waits is listed")
  assert.ok(ownerCase.includes("1 follow-up queued"))
  assert.equal(ownerCase.includes("the message Claude is answering"), false,
    "the running message lives in the conversation only")
  // Owner mockup, 24 Oct 2026: no per-row Steer; the one Send decides.
  assert.equal(ownerRows[0]!.includes('data-testid="studio-queued-follow-up-steer"'), false, "the waiting row offers no Steer of its own")
  assert.equal(buttonIsDisabled(ownerRows[0]!, "More queued follow-up actions"), false,
    "the single waiting row still has its normal action menu")

  const html = renderPanel({
    ...baseProps,
    queuedPrompts: [
      queued("c", "being claimed", { state: "sending" }),
      queued("s", "sent", { state: "sent", serverRunId: "run_1" }),
      queued("q1", "waiting one", { state: "queued" }),
      queued("q2", "waiting two", { state: "queued" }),
    ],
  })
  assert.equal(rowsOf(html).length, 2)
  assert.ok(html.includes("2 follow-ups queued"), "the header counts the rows it draws")
  assert.ok(html.includes('aria-label="Discard 2 queued follow-ups"'))
})

test("a legacy row with no delivery state is Queued, and no Retry appears without a handler", () => {
  const html = renderPanel({ ...baseProps, onRetryQueuedPrompt: undefined, queuedPrompts: [queued("legacy", "no state"), queued("f", "failed", { state: "failed" })] })
  assert.deepEqual(rowsOf(html).map(stateOf), ["queued", "failed"])
  assert.equal(html.includes('data-testid="studio-queued-follow-up-retry"'), false)
})
