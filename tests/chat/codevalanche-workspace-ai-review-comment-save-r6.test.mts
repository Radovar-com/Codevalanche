import assert from "node:assert/strict"
import fs from "node:fs/promises"
import { createRequire } from "node:module"
import path from "node:path"
import test, { type TestContext } from "node:test"
import { runInNewContext } from "node:vm"
import { translateCodevalancheStudio } from "../../lib/localization/codevalancheStudioLocalization.ts"
import * as React from "react"
import * as changedFilesCardModel from "../../app/studio/_components/changedFilesCardModel.ts"
import { persistCodevalancheStudioAiReviewComment, persistCodevalancheStudioAiReviewCommentEdit } from "../../app/studio/_components/containers/agentChatAiReviewDecisions.ts"
import {
  CodevalancheStudioServerRefusalError,
  formatCodevalancheStudioFailure,
  readCodevalancheStudioServerReason,
} from "../../app/studio/_components/codevalancheStudioFailureMessage.ts"

const require = createRequire(import.meta.url)
const CARD = path.join(process.cwd(), "app/studio/_components/CodevalancheStudioChangedFilesCard.tsx")
const CONTAINER = path.join(process.cwd(), "app/studio/_components/containers/useAgentChatAiReview.ts")
const DIFF = "a".repeat(64)
const HUNK = `hunk_${"1".repeat(32)}`

type Element = { type: unknown; props: Record<string, unknown> }

function findElement(tree: unknown, name: string): Element {
  const stack = [tree]
  while (stack.length) {
    const value = stack.pop()
    if (Array.isArray(value)) { stack.push(...value); continue }
    if (!value || typeof value !== "object" || !("props" in value)) continue
    const element = value as Element
    if (typeof element.type === "function" && element.type.name === name) return element
    stack.push(element.props.children)
  }
  throw new Error(`${name} missing from card`)
}

function findByTestId(tree: unknown, testId: string): Element | null {
  const stack = [tree]
  while (stack.length) {
    const value = stack.pop()
    if (Array.isArray(value)) { stack.push(...value); continue }
    if (!value || typeof value !== "object" || !("props" in value)) continue
    const element = value as Element
    if (element.props["data-testid"] === testId) return element
    stack.push(element.props.children)
  }
  return null
}

async function loadCard() {
  const ts = require("typescript") as typeof import("typescript")
  const source = await fs.readFile(CARD, "utf8")
  const compiled = ts.transpileModule(source, { fileName: CARD, compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX,
  } }).outputText
  const exports: Record<string, unknown> = {}
  runInNewContext(compiled, {
    exports,
    require(specifier: string) {
      if (specifier === "react" || specifier === "react/jsx-runtime") return require(specifier)
      if (specifier === "next/link") return () => null
      if (specifier === "@/components/ui/icons") return new Proxy({}, { get: () => () => null })
      if (specifier === "@/components/ui/button") return { Button: () => null }
      if (specifier === "@/components/ui/input") return { Input: () => null }
      if (specifier === "@/components/ui/disclosure-chevron") return { DisclosureChevron: () => null }
      if (specifier === "@/components/ui/show-more") return { ShowMore: () => null }
      if (specifier === "@/lib/ui/conversation-styles") return { CHAT_TITLE_CLASS: "" }
      if (specifier === "@/lib/localization/codevalancheStudioLocalization.ts") return { translateCodevalancheStudio: (key: string) => key }
      if (specifier === "@/lib/ui/codevalancheAppearanceRuntime.ts") return { useCodevalancheAppearance: () => ({ state: { timestampFormat: "locale" } }) }
      if (specifier === "@/lib/ui/status-tone-styles") return { STATUS_TONE_BG_TEXT_STRONG: {} }
      if (specifier === "./CodevalancheFileRowIcon") return { CodevalancheFileRowIcon: () => null }
      if (specifier === "@/lib/codevalanche/workspace/visualDiffContract.ts") return { buildCodevalancheWorkspaceVisualDiffContract: () => ({ artifacts: [], status: "not_applicable" }) }
      if (specifier === "./changedFilesCardModel") return changedFilesCardModel
      if (specifier === "./codevalancheStudioChangedFilesDiffStats") return { projectCodevalancheStudioChangedFilesDiffStats: () => null }
      if (specifier === "./CodevalancheStudioChangedFilesStatsSummary") return { CodevalancheStudioChangedFilesStatsSummary: () => null }
      if (specifier === "./codevalancheStudioFileRoute") return { buildCodevalancheStudioFileRoute: () => "/studio" }
      if (specifier === "./containers/agentChatAiReviewDecisions") return {
        buildAiReviewHunkDecisionKey: () => "hunk-key",
        collectCodevalancheStudioHunkChoices: () => ({ complete: false, hasRejected: false, choices: [] }),
        resolveCodevalancheStudioAiReviewFileTarget: () => ({ decision: null, operationId: null }),
      }
      if (specifier === "./codevalancheStudioChatTimelineFormat") return { formatChatHoverTimestamp: () => "" }
      if (specifier === "./CodevalancheStudioChangedFilesReviewDecisionButton") return { ReviewDecisionButton: () => null }
      if (specifier === "./codevalancheStudioDiffWindowing") return { CODEVALANCHE_STUDIO_DIFF_ROW_HEIGHT: 1 }
      if (specifier === "./CodevalancheStudioDiff") return { CodevalancheStudioDiff: () => null }
      if (specifier === "./transcript/renderTiming.ts") return { startCodevalancheTranscriptRenderTiming: () => 0, finishCodevalancheTranscriptRenderTiming: () => {} }
      throw new Error(`Unexpected import ${specifier}`)
    },
  }, { filename: CARD })
  return exports.ChangedFilesCard as (props: Record<string, unknown>) => Element
}

function renderCard(card: (props: Record<string, unknown>) => Element, onSave: () => Promise<unknown>, onEdit: () => Promise<unknown> = async () => ({ status: "committed" }), comments: unknown[] = []) {
  const internals = (React as unknown as { __CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE: { H: unknown } }).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE
  const previous = internals.H
  const slots: unknown[] = []
  let cursor = 0
  const render = () => {
    cursor = 0
    internals.H = {
      useRef(value: unknown) { const index = cursor++; return slots[index] ||= { current: value } },
      useState(value: unknown) { const index = cursor++; slots[index] ??= typeof value === "function" ? (value as () => unknown)() : value; return [slots[index], (next: unknown) => { slots[index] = typeof next === "function" ? (next as (value: unknown) => unknown)(slots[index]) : next }] },
      useLayoutEffect() { cursor++ },
    }
    try {
      return findElement(card({
        id: "card", messageId: "message", changedPaths: ["src/a.ts"], changedFiles: [],
        changedFileDiffs: [{ path: "src/a.ts", diffSha256: DIFF, hunks: [{ id: HUNK, header: "@@", lines: [], oldStart: 1, newStart: 1, truncated: false }] }],
        workspaceId: "ws", conversationId: "conversation", runId: "run", visualDiff: { artifacts: [], status: "not_applicable" }, collapsed: false,
        onToggle: () => {}, onUndo: () => {}, onReviewFileDecision: () => {}, onReviewHunkDecision: () => {}, onApplyHunkChoices: () => {},
        onReviewHunkComment: onSave, onReviewHunkCommentEdit: onEdit, onReviewHunkCommentDelete: () => {},
        aiReviewDecisions: {}, aiReviewComments: { "hunk-key": comments },
      }), "HunkCommentThread")
    } finally { internals.H = previous }
  }
  return render
}

async function submitComment(t: TestContext, render: () => Element) {
  const thread = render()
  ;(thread.props.onSubmit as () => void)()
  if (thread.props.submissionUnconfirmed) {
    assert.equal(render().props.busy, false, "an unconfirmed save cannot start a second submission")
    return
  }
  assert.equal(render().props.busy, true, "the save started")
  await t.waitFor(() => assert.equal(render().props.busy, false))
}

function renderThread(thread: Element) {
  const internals = (React as unknown as { __CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE: { H: unknown } }).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE
  const previous = internals.H
  const slots: unknown[] = []
  let cursor = 0
  return () => {
    cursor = 0
    internals.H = {
      useRef(value: unknown) { const index = cursor++; return slots[index] ||= { current: value } },
      useState(value: unknown) { const index = cursor++; slots[index] ??= value; return [slots[index], (next: unknown) => { slots[index] = typeof next === "function" ? (next as (value: unknown) => unknown)(slots[index]) : next }] },
    }
    try { return (thread.type as (props: Record<string, unknown>) => Element)(thread.props) }
    finally { internals.H = previous }
  }
}

test("R6: refused comment save preserves the typed draft; confirmed save clears it", async (t) => {
  const card = await loadCard()
  let outcome: unknown = { status: "refused", message: "server refused" }
  const render = renderCard(card, async () => outcome)
  let thread = render()
  ;(thread.props.onDraftChange as (value: string) => void)("Keep this note")
  thread = render()
  assert.equal(thread.props.draft, "Keep this note")
  await submitComment(t, render)
  assert.equal(render().props.draft, "Keep this note")
  outcome = { status: "committed", decision: { id: "comment-1" } }
  await submitComment(t, render)
  assert.equal(render().props.draft, "")
})

test("R6: a successful POST returns its confirmed comment without a follow-up read", async () => {
  let calls = 0
  const record = { kind: "comment", workspaceId: "ws", id: "cwarc_1", commentId: "cwarc_1", deleted: false, runId: "run", path: "src/a.ts", scope: "hunk", hunkId: HUNK, diffSha256: DIFF, comment: "saved", revision: 1, createdAt: "2026-09-26T00:00:00.000Z" }
  const saved = await persistCodevalancheStudioAiReviewComment({
    workspaceId: "ws", runId: "run", path: "src/a.ts", hunkId: HUNK, diffSha256: DIFF, comment: "saved",
    fetchImpl: async () => { calls++; return new Response(JSON.stringify({ ok: true, decision: record }), { status: 201 }) },
  })
  assert.equal(calls, 1)
  assert.equal(saved?.id, "cwarc_1")
  assert.equal(saved?.comment, "saved")
})

test("R6: a lost response leaves the draft and never retries the POST", async (t) => {
  const card = await loadCard()
  let calls = 0
  const render = renderCard(card, async () => { calls++; return { status: "unconfirmed", message: "response lost" } })
  ;(render().props.onDraftChange as (value: string) => void)("Possibly saved")
  await submitComment(t, render)
  assert.equal(render().props.draft, "Possibly saved")
  assert.equal(calls, 1)
})

test("R6: an unconfirmed comment cannot be submitted again before verification", async (t) => {
  const card = await loadCard()
  let posts = 0
  const render = renderCard(card, async () => {
    posts++
    return { status: "unconfirmed", message: "Nu știm dacă s-a salvat. Reîncarcă pentru a verifica." }
  })
  ;(render().props.onDraftChange as (value: string) => void)("Maybe already on the server")
  await submitComment(t, render)
  const thread = render()
  assert.equal(thread.props.draft, "Maybe already on the server")
  await submitComment(t, render)
  assert.equal(posts, 1, "a second click must not create a duplicate while the first save is uncertain")
  const visible = renderThread(render())()
  assert.equal(findByTestId(visible, "studio-review-hunk-comment-submit")?.props.disabled, true)
})

test("R6: an HTTP refusal and a lost response stay distinguishable at the client boundary", async () => {
  const input = { workspaceId: "ws", runId: "run", path: "src/a.ts", hunkId: HUNK, diffSha256: DIFF, comment: "note" }
  await assert.rejects(
    persistCodevalancheStudioAiReviewComment({ ...input, fetchImpl: async () => new Response(JSON.stringify({ ok: false, error: "conflict" }), { status: 409 }) }),
    CodevalancheStudioServerRefusalError,
  )
  let calls = 0
  await assert.rejects(
    persistCodevalancheStudioAiReviewComment({ ...input, fetchImpl: async () => { calls++; throw new TypeError("network response lost") } }),
    TypeError,
  )
  assert.equal(calls, 1)
})

test("R6: a 2xx POST whose JSON response is lost stays unconfirmed and cannot post twice", async (t) => {
  const ts = require("typescript") as typeof import("typescript")
  const source = await fs.readFile(CONTAINER, "utf8")
  const parsed = ts.createSourceFile(CONTAINER, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  let handlerSource = ""
  function visit(node: import("typescript").Node) {
    if (ts.isFunctionDeclaration(node) && node.name?.text === "handleReviewHunkComment") {
      handlerSource = node.getText(parsed)
      return
    }
    ts.forEachChild(node, visit)
  }
  visit(parsed)
  assert.ok(handlerSource)
  const compiled = ts.transpileModule(`${handlerSource}\nhandleReviewHunkComment;`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  }).outputText
  let posts = 0
  let displayError: unknown = null
  const handler = runInNewContext(compiled, {
    studioT: translateCodevalancheStudio,
    input: { selectedWorkspace: { id: "ws" }, setError: (value: unknown) => { displayError = value } },
    pendingAiReviewCommentsRef: { current: new Set<string>() },
    workspaceRevisionWorkspaceIdRef: { current: "ws" },
    aiReviewCommentGenerationRef: { current: 0 },
    buildAiReviewHunkDecisionKey: () => "hunk-key",
    persistCodevalancheStudioAiReviewComment: (value: {
      workspaceId: string; runId: string; path: string; hunkId: string; diffSha256: string; comment: string
    }) =>
      persistCodevalancheStudioAiReviewComment({ ...value, fetchImpl: async () => {
        posts++
        return new Response("{unreadable", { status: 201 })
      } }),
    setAiReviewComments: () => {},
    loadCodevalancheStudioAiReviewLedger: () => { throw new Error("no refresh without confirmation") },
    CodevalancheStudioServerRefusalError,
    formatCodevalancheStudioFailure,
    readCodevalancheStudioServerReason,
  }) as (value: Record<string, string>) => Promise<{ status: string }>
  const card = await loadCard()
  const render = renderCard(card, () => handler({
    runId: "run", path: "src/a.ts", hunkId: HUNK, diffSha256: DIFF, comment: "Maybe saved",
  }))
  ;(render().props.onDraftChange as (value: string) => void)("Maybe saved")
  await submitComment(t, render)
  assert.equal(displayError, translateCodevalancheStudio("studio.componentCopy.saveUnconfirmed"))
  assert.equal(render().props.draft, "Maybe saved")
  await submitComment(t, render)
  assert.equal(posts, 1)
  assert.equal(findByTestId(renderThread(render())(), "studio-review-hunk-comment-submit")?.props.disabled, true)
})

test("R6: a refused edit keeps its draft and editor open until a confirmed edit", async (t) => {
  const card = await loadCard()
  let result: unknown = { status: "refused", message: "revision conflict" }
  const thread = renderCard(card, async () => ({ status: "committed" }), async () => result, [{ id: "cwarc_1", comment: "Original", createdAt: "", revision: 1 }])()
  const render = renderThread(thread)
  ;(findByTestId(render(), "studio-review-hunk-comment-edit")!.props.onClick as () => void)()
  ;(findByTestId(render(), "studio-review-hunk-comment-edit-input")!.props.onChange as (event: { target: { value: string } }) => void)({ target: { value: "Edited note" } })
  ;(findByTestId(render(), "studio-review-hunk-comment-edit-input")!.props.onKeyDown as (event: { key: string; shiftKey: boolean; preventDefault: () => void }) => void)({ key: "Enter", shiftKey: false, preventDefault() {} })
  assert.equal(findByTestId(render(), "studio-review-hunk-comment-edit-input")?.props.disabled, true, "the edit started")
  await t.waitFor(() => assert.equal(findByTestId(render(), "studio-review-hunk-comment-edit-input")?.props.disabled, false))
  assert.equal(findByTestId(render(), "studio-review-hunk-comment-edit-input")?.props.value, "Edited note")
  result = { status: "committed" }
  ;(findByTestId(render(), "studio-review-hunk-comment-edit-input")!.props.onKeyDown as (event: { key: string; shiftKey: boolean; preventDefault: () => void }) => void)({ key: "Enter", shiftKey: false, preventDefault() {} })
  assert.equal(findByTestId(render(), "studio-review-hunk-comment-edit-input")?.props.disabled, true, "the edit started")
  await t.waitFor(() => assert.equal(findByTestId(render(), "studio-review-hunk-comment-edit-input"), null))
  assert.equal(findByTestId(render(), "studio-review-hunk-comment-edit-input"), null)
})

test("R6: an edit returns the confirmed revision under the original thread ID", async () => {
  const saved = await persistCodevalancheStudioAiReviewCommentEdit({
    workspaceId: "ws", commentId: "cwarc_original", expectedRevision: 1, comment: "Edited note",
    fetchImpl: async () => new Response(JSON.stringify({ ok: true, decision: {
      kind: "comment", workspaceId: "ws", runId: "run", path: "src/a.ts", scope: "hunk", hunkId: HUNK, diffSha256: DIFF, deleted: false,
      id: "cwarc_revision", commentId: "cwarc_original", comment: "Edited note", revision: 2,
      createdAt: "2026-09-26T00:00:00.000Z",
    } }), { status: 200 }),
  })
  assert.equal(saved?.id, "cwarc_original")
  assert.equal(saved?.revision, 2)
})

test("R6: a failed post-save GET retries separately and does not duplicate the confirmed POST", async (t) => {
  const ts = require("typescript") as typeof import("typescript")
  const source = await fs.readFile(CONTAINER, "utf8")
  const parsed = ts.createSourceFile(CONTAINER, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  let handlerSource = ""
  function visit(node: import("typescript").Node) {
    if (ts.isFunctionDeclaration(node) && node.name?.text === "handleReviewHunkComment") {
      handlerSource = node.getText(parsed)
      return
    }
    ts.forEachChild(node, visit)
  }
  visit(parsed)
  assert.ok(handlerSource)
  const compiled = ts.transpileModule(`${handlerSource}\nhandleReviewHunkComment;`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  }).outputText
  const decision = { id: "cwarc_saved", comment: "Confirmed", revision: 1, createdAt: "2026-09-26T00:00:00.000Z" }
  let posts = 0
  let gets = 0
  let error: unknown = null
  let comments: Record<string, typeof decision[]> = {}
  const handler = runInNewContext(compiled, {
    studioT: translateCodevalancheStudio,
    input: { selectedWorkspace: { id: "ws" }, setError: (value: unknown) => { error = value } },
    pendingAiReviewCommentsRef: { current: new Set<string>() },
    workspaceRevisionWorkspaceIdRef: { current: "ws" },
    aiReviewCommentGenerationRef: { current: 0 },
    buildAiReviewHunkDecisionKey: () => "hunk-key",
    persistCodevalancheStudioAiReviewComment: async () => { posts++; return decision },
    loadCodevalancheStudioAiReviewLedger: async () => { gets++; throw new Error("GET unavailable") },
    setAiReviewComments: (update: (current: typeof comments) => typeof comments) => { comments = update(comments) },
    CodevalancheStudioServerRefusalError,
  }) as (value: Record<string, string>) => Promise<{ status: string; decision?: typeof decision }>
  const result = await handler({ runId: "run", path: "src/a.ts", hunkId: HUNK, diffSha256: DIFF, comment: "Confirmed" })
  await t.waitFor(() => assert.equal(gets, 2))
  assert.equal(result.status, "committed")
  assert.equal(result.decision?.id, decision.id)
  assert.equal(posts, 1)
  assert.equal(gets, 2)
  assert.equal(comments["hunk-key"]?.[0]?.id, decision.id)
  assert.equal(error, null)
})

test("R6: a GET started before a confirmed comment cannot erase its later refresh", async (t) => {
  const ts = require("typescript") as typeof import("typescript")
  const source = await fs.readFile(CONTAINER, "utf8")
  const parsed = ts.createSourceFile(CONTAINER, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  let effectSource = ""
  let handlerSource = ""
  function visit(node: import("typescript").Node) {
    if (ts.isCallExpression(node) && node.expression.getText(parsed) === "useEffect" && node.getText(parsed).includes("loadReviewLedger")) {
      effectSource = node.arguments[0]!.getText(parsed)
    }
    if (ts.isFunctionDeclaration(node) && node.name?.text === "handleReviewHunkComment") {
      handlerSource = node.getText(parsed)
    }
    ts.forEachChild(node, visit)
  }
  visit(parsed)
  assert.ok(effectSource && handlerSource)
  const compile = (expression: string) => ts.transpileModule(expression, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  }).outputText
  const saved = { id: "cwarc_confirmed", comment: "Confirmed", revision: 1, createdAt: "2026-09-26T00:00:00.000Z" }
  let releaseOldGet: (value: unknown) => void = () => {}
  const oldGet = new Promise((resolve) => { releaseOldGet = resolve })
  let gets = 0
  let comments: Record<string, typeof saved[]> = {}
  const commentGeneration = { current: 0 }
  const refreshes: Array<typeof comments> = []
  const context = {
    studioT: translateCodevalancheStudio,
    input: { selectedWorkspace: { id: "ws" }, setError: () => {} },
    pendingAiReviewCommentsRef: { current: new Set<string>() },
    workspaceRevisionWorkspaceIdRef: { current: "ws" },
    aiReviewDecisionsRef: { current: {} },
    aiReviewConfirmedDecisionsRef: { current: {} },
    aiReviewDecisionGenerationRef: { current: 0 },
    aiReviewCommentGenerationRef: commentGeneration,
    aiReviewDecisionRequestVersionRef: { current: new Map() },
    setAiReviewDecisions: () => {},
    setAiReviewComments: (update: Record<string, typeof saved[]> | ((current: typeof comments) => typeof comments)) => {
      comments = typeof update === "function" ? update(comments) : update
    },
    loadCodevalancheStudioAiReviewLedger: async () => {
      gets++
      if (gets === 1) return oldGet
      const refreshed = { "hunk-key": [saved] }
      refreshes.push(refreshed)
      return { decisions: {}, comments: refreshed }
    },
    mergeCodevalancheStudioAiReviewDecisionState: (loaded: unknown) => loaded,
    buildAiReviewHunkDecisionKey: () => "hunk-key",
    persistCodevalancheStudioAiReviewComment: async () => saved,
    CodevalancheStudioServerRefusalError,
  }
  const effect = runInNewContext(compile(`const selected = ${effectSource}; selected;`), context) as () => () => void
  const cleanup = effect()
  const handler = runInNewContext(compile(`${handlerSource}\nhandleReviewHunkComment;`), context) as (value: Record<string, string>) => Promise<unknown>
  await handler({ runId: "run", path: "src/a.ts", hunkId: HUNK, diffSha256: DIFF, comment: "Confirmed" })
  await t.waitFor(() => assert.ok(refreshes.length === 1 && comments === refreshes[0], "the POST refresh was applied"))
  assert.equal(comments["hunk-key"]?.[0]?.id, saved.id)
  releaseOldGet({ decisions: {}, comments: {} })
  await t.waitFor(() => assert.ok(refreshes.length === 2 && comments === refreshes[1], "the stale GET triggered a fresh ledger read and it was applied"))
  assert.equal(comments["hunk-key"]?.[0]?.id, saved.id, "the pre-POST GET must not erase a confirmed comment")
  cleanup()
})
