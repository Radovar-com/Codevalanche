/**
 * #200 (13 Oct 2026): THE PICTURES OF AN ASSISTANT TURN ARE DRAWN IN THE TURN.
 *
 * An image Codex generated never showed, and a chart the agent wrote into the
 * project was a 192x128 crop in the chip strip. Asserted on markup from the
 * REAL `ChatMessage` and the real live slot, loaded through the recursive TS
 * transpiler the streaming-actions render test uses:
 *   - a generated picture is drawn whole ABOVE the answer, opens the preview,
 *     and is no file chip;
 *   - a raster file the agent wrote is drawn inline below the answer AND keeps
 *     its chip (which opens the preview); an SVG stays a document chip;
 *   - the running turn shows "generating", then the picture, from the live
 *     stream's reference alone, and gives way once the run has ended;
 *   - a failed or unshowable picture says so instead of leaving a blank.
 */

import assert from "node:assert/strict"
import { existsSync, readFileSync } from "node:fs"
import { createRequire } from "node:module"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import ts from "typescript"

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..")
const nodeRequire = createRequire(import.meta.url)
const NOW_ISO = "2026-10-13T12:00:00.000Z"
const IMAGE_ID = "2fbd2740646927f853bde3e09a360511b13c420d30dfa1f397486f883b880774"
const GENERATED_URL = `/api/codevalanche/workspaces/workspace-1/chat-attachments/generated?id=${IMAGE_ID}`
const PRODUCED_PNG_URL = "/api/codevalanche/workspaces/workspace-1/chat-attachments/produced?path=charts%2Fsales.png"
const PRODUCED_SVG_URL = "/api/codevalanche/workspaces/workspace-1/chat-attachments/produced?path=diagram.svg"

const moduleCache = new Map<string, Record<string, unknown>>()

function resolveLocalModulePath(fromFile: string, specifier: string): string | null {
  let base: string
  if (specifier.startsWith("@/")) base = path.join(REPO_ROOT, specifier.slice(2))
  else if (specifier.startsWith(".")) base = path.resolve(path.dirname(fromFile), specifier)
  else return null
  for (const candidate of [base, `${base}.ts`, `${base}.tsx`, base.replace(/\.ts$/, ".tsx"), path.join(base, "index.ts"), path.join(base, "index.tsx")]) {
    if (existsSync(candidate) && !candidate.endsWith(path.sep)) {
      try {
        if (readFileSync(candidate)) return candidate
      } catch {
        continue
      }
    }
  }
  return null
}

function loadLocalModule(absolutePath: string): Record<string, unknown> {
  const cached = moduleCache.get(absolutePath)
  if (cached) return cached
  const compiled = ts.transpileModule(readFileSync(absolutePath, "utf8"), {
    compilerOptions: { esModuleInterop: true, jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    fileName: absolutePath,
  }).outputText
  const moduleRecord = { exports: {} as Record<string, unknown> }
  moduleCache.set(absolutePath, moduleRecord.exports)
  const runtimeRequire = (specifier: string) => {
    const local = resolveLocalModulePath(absolutePath, specifier)
    if (local?.endsWith(".json")) return nodeRequire(local)
    if (local) return loadLocalModule(local)
    return nodeRequire(specifier)
  }
  try {
    new Function("require", "module", "exports", compiled)(runtimeRequire, moduleRecord, moduleRecord.exports)
  } catch (error) {
    moduleCache.delete(absolutePath)
    throw error
  }
  moduleCache.set(absolutePath, moduleRecord.exports)
  return moduleRecord.exports
}

const load = (relative: string) => loadLocalModule(path.join(REPO_ROOT, relative))

function renderAssistantTurn(attachments: unknown[]) {
  const ChatMessage = load("app/studio/_components/CodevalancheStudioChatTimeline.tsx").ChatMessage as (input: Record<string, unknown>) => unknown
  return renderToStaticMarkup(createElement(ChatMessage, {
    id: "assistant-200", role: "assistant", title: "Assistant", body: "Here is the picture you asked for.",
    isStreaming: false, status: null, statusLabel: null, errorMessage: null, agentRun: null, showChangeReview: true,
    attachments, createdAt: NOW_ISO, workspaceId: "workspace-1", conversationId: "conversation-1",
    onPreviewAttachment: () => {}, copied: false, onCopy: () => {}, onBranch: () => {},
    changedPaths: [], changedFiles: [], changedFileDiffs: [], changedFilesCollapsed: true,
    onToggleChangedFiles: () => {}, onUndoChangedFiles: () => {}, onReviewFileDecision: () => {}, onReviewHunkDecision: () => {},
    onApplyHunkChoices: () => {}, onReviewHunkComment: () => {}, onReviewHunkCommentEdit: () => {}, onReviewHunkCommentDelete: () => {},
    aiReviewDecisions: {}, aiReviewComments: {},
  }))
}

/** The persisted turn's attachments, as the transcript row builds them from the stored message. */
function persistedAttachments() {
  const buildChatMessageAttachments = load("app/studio/_components/codevalancheStudioChatPanelModel.ts").buildChatMessageAttachments as (input: unknown) => unknown[]
  return buildChatMessageAttachments({
    workspaceId: "workspace-1",
    attachments: [
      { id: `generated:${IMAGE_ID}`, fileName: `generated-image-${IMAGE_ID.slice(0, 12)}.png`, mimeType: "image/png", sizeBytes: 70, kind: "image", origin: "agent", generatedImageId: IMAGE_ID },
      { id: "produced:run_200:charts/sales.png", fileName: "sales.png", mimeType: "image/png", sizeBytes: 70, kind: "image", origin: "agent", sourcePath: "charts/sales.png" },
      { id: "produced:run_200:diagram.svg", fileName: "diagram.svg", mimeType: "image/svg+xml", sizeBytes: 120, kind: "document", origin: "agent", sourcePath: "diagram.svg" },
    ],
  })
}

function countOf(markup: string, needle: string): number {
  return markup.split(needle).length - 1
}

test("#200: a stored generated picture is served by its id; a malformed id is no URL", () => {
  const [generated, produced] = persistedAttachments() as Array<{ previewUrl: string | null; generatedImageId?: string }>
  assert.equal(generated!.previewUrl, GENERATED_URL)
  assert.equal(generated!.generatedImageId, IMAGE_ID)
  assert.equal(produced!.previewUrl, PRODUCED_PNG_URL)
  const buildChatMessageAttachments = load("app/studio/_components/codevalancheStudioChatPanelModel.ts").buildChatMessageAttachments as (input: unknown) => Array<{ previewUrl: string | null }>
  const [forged] = buildChatMessageAttachments({ workspaceId: "workspace-1", attachments: [{ id: "generated:x", fileName: "x.png", mimeType: "image/png", sizeBytes: 1, kind: "image", origin: "agent", generatedImageId: "../../secret" }] })
  assert.equal(forged!.previewUrl, null)
})

test("#200: the generated picture is drawn above the answer, opens the preview, and is no file chip", () => {
  const markup = renderAssistantTurn(persistedAttachments())
  const gallery = markup.indexOf("data-testid=\"studio-turn-generated-images\"")
  const answer = markup.indexOf("Here is the picture you asked for.")
  assert.ok(gallery >= 0, "the turn has a generated-picture gallery")
  assert.ok(answer > gallery, "the picture comes before the answer that follows it")
  assert.ok(markup.indexOf(`src="${GENERATED_URL}"`) > gallery && markup.indexOf(`src="${GENERATED_URL}"`) < answer)
  assert.match(markup, new RegExp(`aria-label="Preview generated-image-${IMAGE_ID.slice(0, 12)}\\.png"`, "u"))
  assert.equal(countOf(markup, GENERATED_URL), 1, "drawn once, and not again in the chip strip")
  const strip = markup.slice(markup.indexOf("data-testid=\"produced-attachments\""))
  assert.doesNotMatch(strip, /generated-image-/u)
})

test("#200: a raster file the agent wrote is drawn inline below the answer and keeps its chip; an SVG stays a document", () => {
  const markup = renderAssistantTurn(persistedAttachments())
  const answer = markup.indexOf("Here is the picture you asked for.")
  const inline = markup.indexOf("data-testid=\"studio-turn-produced-images\"")
  const strip = markup.indexOf("data-testid=\"produced-attachments\"")
  assert.ok(inline > answer, "the chart is drawn in the turn, after the answer")
  assert.ok(strip > inline, "and its chip strip follows")
  assert.equal(countOf(markup, `<img src="${PRODUCED_PNG_URL}"`), 1, "one picture: the inline one, no 192x128 crop in the strip")
  assert.ok(markup.indexOf(`src="${PRODUCED_PNG_URL}"`) > inline && markup.indexOf(`src="${PRODUCED_PNG_URL}"`) < strip)
  const stripMarkup = markup.slice(strip)
  assert.match(stripMarkup, /aria-label="Preview sales\.png"/u, "the chip names the file and opens the preview")
  assert.match(stripMarkup, />sales\.png</u)
  assert.equal(countOf(markup, `<img src="${PRODUCED_SVG_URL}"`), 0, "an SVG is never drawn as a picture here")
  // The FN line opens PDF and SVG chips in the preview dialog (as a document, never an inline picture).
  assert.match(stripMarkup, /aria-label="Preview diagram\.svg"/u)
  assert.match(stripMarkup, />diagram\.svg</u)
})

test("#200: a picture that is not there says why: generating, failed, or not one the app can show", () => {
  const { CodevalancheStudioTurnImages } = load("app/studio/_components/CodevalancheStudioTurnImages.tsx") as { CodevalancheStudioTurnImages: (input: unknown) => unknown }
  const markup = renderToStaticMarkup(createElement(CodevalancheStudioTurnImages as never, {
    images: [
      { key: "a", state: "generating", attachment: null },
      { key: "b", state: "failed", attachment: null },
      { key: "c", state: "unavailable", attachment: null },
    ],
  }))
  assert.equal(countOf(markup, "role=\"status\""), 3)
  assert.match(markup, /data-state="generating"[^]*Generating image…/u)
  assert.match(markup, /data-state="failed"[^]*Image generation failed/u)
  assert.match(markup, /data-state="unavailable"[^]*This image can’t be shown/u)
  assert.doesNotMatch(markup, /<img/u)
})

const LIVE_RUN_ID = "run_live_200"

function liveEvent(seq: number, kind: string, payload: unknown) {
  return { v: 1, runId: LIVE_RUN_ID, seq, ts: new Date(Date.parse(NOW_ISO) + seq * 1000).toISOString(), kind, payloadV: 1, payload }
}

function codexLine(seq: number, raw: Record<string, unknown>) {
  const { projectCodevalancheHarnessSemanticEvent } = load("lib/desktop/codevalancheDesktopHarnessSemanticEvent.ts") as { projectCodevalancheHarnessSemanticEvent: (input: unknown) => unknown }
  return liveEvent(seq, "evidence.added", {
    toolCallId: "tc_external", capabilityId: "external_agent.run", providerId: "external-agent", kind: "stream_json", stdoutLine: true,
    content: JSON.stringify(projectCodevalancheHarnessSemanticEvent({ harnessId: "codex", raw })),
  })
}

test("#200: the running turn shows 'generating', then the picture by its reference, and gives way once the run ends", () => {
  const steps = load("app/studio/_components/codevalancheAgentRunStepsStore.ts") as {
    acceptCodevalancheAgentRunStepsLiveEvent: (input: unknown) => void
    resetCodevalancheAgentRunStepsStoreForTests: () => void
  }
  const images = load("app/studio/_components/codevalancheGeneratedImagesStore.ts") as {
    readCodevalancheLiveGeneratedImages: (runId: string | null) => Array<{ itemId: string; status: string }>
    resetCodevalancheGeneratedImagesStoreForTests: () => void
  }
  const { CodevalancheStudioLiveTurnImages } = load("app/studio/_components/CodevalancheStudioLiveTurnImages.tsx") as { CodevalancheStudioLiveTurnImages: (input: unknown) => unknown }
  steps.resetCodevalancheAgentRunStepsStoreForTests()
  images.resetCodevalancheGeneratedImagesStoreForTests()
  const conversationKey = "workspace-1:conversation-1"
  const accept = (event: unknown) => steps.acceptCodevalancheAgentRunStepsLiveEvent({ conversationKey, event, workspaceRoot: null })
  const render = (runId = LIVE_RUN_ID) => renderToStaticMarkup(createElement(CodevalancheStudioLiveTurnImages as never, { runId, workspaceId: "workspace-1", onPreviewAttachment: () => {} }))
  const ids = { threadId: "thr", turnId: "turn" }
  const ref = { id: IMAGE_ID, mimeType: "image/png", sizeBytes: 70, sha256: IMAGE_ID }

  accept(liveEvent(1, "run.started", { actor: { id: "local-user", kind: "local_user" }, workspace: { id: "workspace-1", rootRef: "local:C:\\fixture" } }))
  assert.equal(render(), "", "nothing to show before a picture is started")

  accept(codexLine(2, { type: "item/started", ...ids, item: { type: "imageGeneration", id: "ig_live", status: "generating", result: "" } }))
  assert.match(render(), /data-state="generating"[^]*Generating image…/u)

  accept(codexLine(3, { type: "item/completed", ...ids, item: { type: "imageGeneration", id: "ig_live", status: "completed", codevalancheGeneratedImage: ref } }))
  // A start read again after the end (a replay) does not take the picture back.
  accept(codexLine(4, { type: "item/started", ...ids, item: { type: "imageGeneration", id: "ig_live", status: "generating" } }))
  accept(codexLine(5, { type: "item/completed", ...ids, item: { type: "imageGeneration", id: "ig_fail", status: "failed", failure: "content policy" } }))
  const live = render()
  assert.match(live, new RegExp(`src="${GENERATED_URL.replace(/[?.]/gu, "\\$&")}"`, "u"))
  assert.match(live, /data-state="failed"[^]*Image generation failed/u)
  assert.equal(render("run_next"), "", "images from the previous run do not follow a new run")
  assert.deepEqual(images.readCodevalancheLiveGeneratedImages(LIVE_RUN_ID).map((image) => [image.itemId, image.status]), [["ig_live", "completed"], ["ig_fail", "failed"]])

  accept(liveEvent(6, "run.finished", { status: "finished" }))
  assert.equal(render(), "", "the written turn carries the pictures from here")
})
