/**
 * D2 (0.2.7040): the Copy / "Fork from here" toolbar showed on the EMPTY
 * in-progress assistant message.
 *
 * AssistantMessageBody stands down while the run streams into an empty buffer,
 * which left a zero-height message whose only content was the hover toolbar,
 * floating between the user's bubble and the live status row. The toolbar now
 * follows the body's predicate: nothing to copy or fork from, no row.
 *
 * Asserted on markup from the REAL `ChatMessage` (CodevalancheStudioChatTimeline.tsx),
 * loaded through the same recursive TS transpiler the decision-card render
 * test uses, because the body's own silence is two component layers down.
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
import { buildCodevalancheStudioPendingPromptEntry, projectCodevalancheStudioConversationReadModel } from "../../app/studio/_components/containers/codevalancheStudioConversationProjection.ts"
import { createCodevalancheTranslator } from "../../lib/localization/codevalancheLocaleMessages.ts"

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..")
const nodeRequire = createRequire(import.meta.url)
const NOW_ISO = "2026-09-08T12:00:00.000Z"

const moduleCache = new Map<string, Record<string, unknown>>()

function resolveLocalModulePath(fromFile: string, specifier: string): string | null {
  let base: string
  if (specifier.startsWith("@/")) base = path.join(REPO_ROOT, specifier.slice(2))
  else if (specifier.startsWith(".")) base = path.resolve(path.dirname(fromFile), specifier)
  else return null
  const candidates = [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    base.replace(/\.ts$/, ".tsx"),
    path.join(base, "index.ts"),
    path.join(base, "index.tsx"),
  ]
  for (const candidate of candidates) {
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
  const source = readFileSync(absolutePath, "utf8")
  const compiled = ts.transpileModule(source, {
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

function loadChatMessage(): (input: Record<string, unknown>) => unknown {
  const exports = loadLocalModule(path.join(REPO_ROOT, "app/studio/_components/CodevalancheStudioChatTimeline.tsx"))
  return exports.ChatMessage as (input: Record<string, unknown>) => unknown
}

function renderAssistant(input: { body: string; isStreaming: boolean }) {
  const ChatMessage = loadChatMessage()
  return renderToStaticMarkup(createElement(ChatMessage, {
    id: "assistant-live",
    role: "assistant",
    title: "Assistant",
    body: input.body,
    isStreaming: input.isStreaming,
    status: input.isStreaming ? "thinking" : null,
    statusLabel: null,
    errorMessage: null,
    agentRun: null,
    showChangeReview: true,
    attachments: [],
    createdAt: NOW_ISO,
    workspaceId: "workspace-1",
    conversationId: "conversation-1",
    copied: false,
    onCopy: () => {},
    onBranch: () => {},
    changedPaths: [],
    changedFiles: [],
    changedFileDiffs: [],
    changedFilesCollapsed: true,
    onToggleChangedFiles: () => {},
    onUndoChangedFiles: () => {},
    onReviewFileDecision: () => {},
    onReviewHunkDecision: () => {},
    onApplyHunkChoices: () => {},
    onReviewHunkComment: () => {},
    onReviewHunkCommentEdit: () => {},
    onReviewHunkCommentDelete: () => {},
    aiReviewDecisions: {},
    aiReviewComments: {},
  }))
}

test("RENDER: an in-progress assistant message with an empty body shows no Copy / Fork row", () => {
  const markup = renderAssistant({ body: "", isStreaming: true })
  assert.doesNotMatch(markup, /studio-chat-message-actions/)
  assert.doesNotMatch(markup, /Fork from here/)
  assert.doesNotMatch(markup, /Branch from here/)
})

test("RENDER: the row stays off while the message streams, and appears on every finished message", () => {
  // Item 14 (owner, 7 Oct 2026): this row used to appear as soon as the
  // streaming message had text. A 25-minute run then wore the finished
  // message's time, Copy and Branch the whole time, above the person's later
  // messages, and read as done ("proiectul pare că e terminat dar el încă
  // lucrează de 25 min"). Completion affordances belong to finished text.
  const streamingWithText = renderAssistant({ body: "Reading the workspace...", isStreaming: true })
  assert.doesNotMatch(streamingWithText, /studio-chat-message-actions/)

  const finished = renderAssistant({ body: "Done: the fix is in.", isStreaming: false })
  assert.match(finished, /data-testid="studio-chat-message-actions"/)
  // Owner (14 Oct 2026): the hover action is a fork, named and drawn like "Fork chat" in the conversation menu.
  const forkButton = finished.match(/<button\b[^>]*\saria-label="Fork from this message"[^>]*\stitle="Fork from here"[^>]*>.*?<\/button>/su)?.[0]
  assert.ok(forkButton, "the Fork button keeps its accessible label and tooltip")
  assert.match(forkButton, /<svg\b[^>]*\sdata-app-icon="GitBranch"/u)
  assert.doesNotMatch(finished, /Branch from/)

  // A finished message with nothing in it is still a message the user can act
  // on (copy an empty answer to report it); only the LIVE empty one is silent.
  const finishedEmpty = renderAssistant({ body: "", isStreaming: false })
  assert.match(finishedEmpty, /data-testid="studio-chat-message-actions"/)
})

test("RENDER: the real transcript row adapter keeps the prompt before live commentary, steps and final answer", () => {
  const rowModule = loadLocalModule(path.join(REPO_ROOT, "app/studio/_components/codevalancheStudioChatTranscriptRow.tsx"))
  const renderRow = rowModule.renderCodevalancheStudioConversationTurn as (options: Record<string, unknown>) => ReturnType<typeof createElement> | null
  const input = {
    isRunningAgent: true, pendingPrompt: "QA BROWSER N30", pendingPromptCreatedAt: "2026-09-30T00:00:01.000Z",
    pendingPromptAttachments: [
      { localId: "image-local", fileName: "ready-image.png", mimeType: "image/png", sizeBytes: 10, kind: "image" as const, previewUrl: "blob:pending-image", status: "ready" as const, error: null },
      { localId: "doc-local", fileName: "ready-document.pdf", mimeType: "application/pdf", sizeBytes: 20, kind: "document" as const, previewUrl: "blob:pending-document", status: "ready" as const, error: null },
      { localId: "upload-local", fileName: "uploading.png", mimeType: "image/png", sizeBytes: 10, kind: "image" as const, previewUrl: "blob:uploading", status: "uploading" as const, error: null },
    ], desktopAgentProjection: { runId: "run-browser", status: "running" }, selectedChatModel: { id: "codex-fixture" },
    selectedWorkspace: { id: "workspace-fixture" }, conversationId: "conversation-fixture", runningElapsedMs: 35_000,
    agentLoopHistory: [], desktopAgentRunHistory: [], collapsedChangedFilesByMessageId: {}, aiReviewDecisions: {}, aiReviewComments: {},
  }
  for (const [status, body] of [["responding", "Voi folosi doar browserul"], ["running_tool", "Inspecting the browser page"], ["done", "Final browser answer"]] as const) {
    const live = { id: "assistant-live", role: "assistant" as const, title: "Assistant", body, createdAt: "2026-09-30T00:00:00.000Z", modelId: "codex-fixture", runId: "run-browser", status }
    const pendingPromptEntry = buildCodevalancheStudioPendingPromptEntry(input, [live], "You")
    assert.ok(pendingPromptEntry)
    const model = projectCodevalancheStudioConversationReadModel({ serverEntries: [], localEntries: [live], pendingPromptEntry })
    const markup = renderToStaticMarkup(createElement("div", null, ...model.turns.map((turn) => renderRow({
      turn, input, chatTranscriptSurfaceId: "chronology-fixture", handleQuoteSelection: () => {}, openAttachmentPreview: () => {},
      studioTranslator: createCodevalancheTranslator("en"), transcriptOriginLabelByEntryId: new Map(), transcriptOriginPresentation: { dividers: new Map() },
    }))))
    assert.ok(markup.indexOf("QA BROWSER N30") >= 0)
    assert.ok(markup.indexOf(body) > markup.indexOf("QA BROWSER N30"), `the ${status} assistant body must follow the user prompt`)
    assert.equal((markup.match(/QA BROWSER N30/g) ?? []).length, 1)
    assert.match(markup, /src="blob:pending-image"/)
    assert.match(markup, /ready-document\.pdf/)
    assert.doesNotMatch(markup, /uploading\.png/)
  }
})
