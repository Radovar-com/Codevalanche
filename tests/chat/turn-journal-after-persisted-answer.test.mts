import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import test from "node:test"
import { chromium } from "@playwright/test"
import {
  buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle,
  CODEVALANCHE_ICON_STUB, CODEVALANCHE_ROMANIAN_STUDIO_TRANSLATOR_STUB,
} from "../_helpers/codevalancheChromiumComponentBundle.mts"

const answer = "Am primit ALTUL-2"
const digest = createHash("sha256").update(answer, "utf16le").digest("hex")

// Keep the journal row and the desktop lifecycle in one real window. Only the
// engine and the journal transport know when a new turn has sealed its predecessor.
const entry = `
  import React from "react"
  import { createRoot } from "react-dom/client"
  import { flushSync } from "react-dom"
  import { CodevalancheStudioAgentTurnJournalRow as Row } from "@/app/studio/_components/CodevalancheStudioAgentTurnJournalRow"
  import { runAgentChatDesktopProtocolLifecycle as run } from "@/app/studio/_components/containers/agentChatDesktopProtocolRunLifecycle"
  import { createStudioActiveRunRegistry } from "@/app/studio/_components/containers/useStudioRunController"
  const root = createRoot(document.getElementById("root"))
  const registry = createStudioActiveRunRegistry()
  const trace = { reads: [], posts: [], completed: [], fileRefreshes: 0, unexpected: [] }
  const snapshots = new Map()
  const nothing = () => {}
  let unblock, answerRun
  window.addEventListener("codevalanche:studio-workspace-files-changed", () => trace.fileRefreshes++)
  window.fetch = async (path, init = {}) => {
    const url = new URL(path, location.href)
    if (!url.pathname.endsWith("/agent-turns")) {
      trace.unexpected.push(url.pathname)
      return Response.json({ ok: false }, { status: 500 })
    }
    const changes = Array.from({ length: 15 }, (_, i) => ({ kind: "modified", path: "part" + i + ".txt" }))
    if (init.method === "POST") {
      const body = JSON.parse(init.body)
      trace.posts.push(body)
      snapshots.set(body.runId, "undone")
      return Response.json({ ok: true, turn: { id: body.runId, status: "undone", createdAtMs: 1, updatedAtMs: 2, changes } })
    }
    const id = url.searchParams.get("runId")
    const status = snapshots.get(id) ?? "active"
    trace.reads.push(id)
    if (id === "held" && status === "active") await new Promise(resolve => { unblock = resolve })
    return Response.json({ ok: true, needsRestore: status === "active",
      summary: { status, counts: { created: 0, modified: 15, renamed: 0, deleted: 0 } } })
  }
  window.show = (runId, conversationId) => flushSync(() => root.render(
    React.createElement(Row, { key: runId, workspaceId: "work", runId, conversationId, running: false })))
  window.begin = async (runId, predecessor) => {
    const start = Promise.withResolvers()
    const reply = Promise.withResolvers()
    const text = ${JSON.stringify(answer)}
    const runContext = { workspaceId: "work", conversationId: "main", conversationKey: "work:main", selectedPath: null, projectContext: null }
    const running = run({
      runContext, draft: { id: "draft-" + runId, conversationId: "main", body: "ALTUL-2",
        createdAt: new Date().toISOString(), attachments: [], modelId: "codex:fixture", reasoningEffort: null, mode: "chat" },
      activeRunKind: "native_full", workspaceRoot: "C:/fixture", workspaceName: "Fixture", activeStudioRunRegistry: registry,
      authoritySignal: new AbortController().signal, isModelAuthorityCurrent: () => true, isAgentRunContextCurrent: () => true,
      throwIfAgentRunContextStale: nothing, abortAgentRunIfContextStale: () => false, isAbortError: () => false,
      getConversationChatState: () => ({ localEntries: [] }), dispatchChatActionForConversation: nothing,
      clearSubmittedComposerDraft: nothing, clearSubmittedLocalChatAttachments: nothing, setDesktopAgentProjection: nothing,
      setError: error => { if (error) trace.unexpected.push(String(error)) }, setStudioFeedbackToast: nothing,
      checkpointLocalChatEntries: nothing, clearCheckpointLocalChatEntries: nothing, removeTransientLocalChatEntries: nothing,
      restoreSubmittedDraftToComposer: nothing, writeDesktopAgentRunId: nothing, refreshDesktopAgentRunHistory: nothing,
      notifyRunCompleted: nothing, notifyRunFailed: nothing, isCodexOrClaudeModel: () => true,
      readCodevalancheDesktopRateLimitNotice: async () => null,
      routerRefresh: () => trace.unexpected.push("route refresh"),
      persistLocalChatEntriesAndReplaceRegeneratedTurn: async () => { trace.unexpected.push("extra persistence"); return true },
      reportRunOutcome: (_, completed, outcome) => trace.completed.push([outcome?.admittedRunId, completed]),
      startExternalRun: async options => {
        await options.onRunStarted(runId)
        if (predecessor) snapshots.set(predecessor, "complete")
        start.resolve()
        await reply.promise
        return { ok: true, runId, sendStream: true, finalText: text, assistantBodySha256: "${digest}",
          projection: { runId, status: "finished", nativeRunStatus: "finished", nativeTerminalOutcome: "succeeded",
            timeline: [], assistantMessage: text } }
      },
    })
    answerRun = () => { reply.resolve(); return running }
    await Promise.race([start.promise, running.then(() => { throw Error("not admitted") })])
  }
  window.finish = () => answerRun()
  window.release = () => unblock()
  window.trace = trace
  window.__ready = true
`

test("a persisted answer refreshes the interrupted turn without Restore, and never reopens an undone turn", async t => {
  const script = await buildCodevalancheChromiumBundle({
    entry, stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB },
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ROMANIAN_STUDIO_TRANSLATOR_STUB + "\ntranslator.has=key=>key in COPY;",
      "lib/codevalanche/session/codevalancheDesktopAccountAnalytics": "exports.recordDesktopAccountEvent = async () => {}",
      "app/studio/_components/codevalancheVisualProofClient": "exports.requestCompletedVisualProof = async () => {}",
    },
  })
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  const target = await browser.newPage()
  await target.route("**/*", route => route.abort())
  const { page, errors } = await openCodevalancheChromiumBundle(t, script, { page: target, origin: "http://127.0.0.1" })
  const show = (id: string, conversation = "main") => page.evaluate(([run, chat]) => (window as any).show(run, chat), [id, conversation])
  const begin = (id: string, previous?: string) => page.evaluate(([run, prior]) => (window as any).begin(run, prior), [id, previous])
  const paint = () => page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
  const finish = async () => { await page.evaluate(() => (window as any).finish()); await paint() }
  const read = () => page.evaluate(() => (window as any).trace)
  const restore = page.getByRole("button", { name: "Restaurezi fișierele?", exact: true })
  const undo = page.getByTestId("codevalanche-changed-files-undo")
  const confirm = page.getByTestId("codevalanche-changed-files-undo-confirm-confirm")
  await show("a")
  await restore.waitFor()
  await begin("b", "a")
  await finish()
  assert.deepEqual((await read()).completed, [["b", true]])
  assert.deepEqual((await read()).unexpected, [])
  assert.deepEqual((await read()).reads, ["a", "a"], "the old journal needs exactly one new read after the persisted answer")
  await undo.waitFor()
  assert.equal(await restore.count(), 0)
  assert.equal(await undo.innerText(), "Anulează modificările acestei ture")
  assert.equal((await read()).fileRefreshes, 0)
  await undo.click()
  await confirm.waitFor()
  assert.deepEqual((await read()).posts, [])
  await confirm.click()
  const redo = page.getByRole("button", { name: "Refă", exact: true })
  await redo.waitFor()
  assert.equal((await read()).fileRefreshes, 1, "only the requested Undo changed files")
  await begin("c")
  await finish()
  assert.ok(await redo.isVisible())
  assert.deepEqual((await read()).reads, ["a", "a"])
  assert.deepEqual((await read()).posts, [{ runId: "a", action: "undo" }])

  // Leave before the answer. A different conversation in the same workspace
  // keeps its own recovery choice. Returning reads the sealed turn once.
  await show("d")
  await restore.waitFor()
  await begin("e", "d")
  await show("sibling", "other")
  await restore.waitFor()
  await finish()
  assert.ok(await restore.isVisible())
  assert.deepEqual((await read()).reads, ["a", "a", "d", "sibling"])
  await show("d")
  await undo.waitFor()

  // An initial GET captured active before the later turn ended.
  await show("held")
  await page.waitForFunction(() => (window as any).trace.reads.includes("held"))
  await begin("f", "held")
  await finish()
  await page.evaluate(() => (window as any).release())
  await undo.waitFor()
  assert.deepEqual(await read(), {
    reads: ["a", "a", "d", "sibling", "d", "held", "held"],
    posts: [{ runId: "a", action: "undo" }],
    completed: [["b", true], ["c", true], ["e", true], ["f", true]],
    fileRefreshes: 1, unexpected: [],
  })
  assert.deepEqual(errors, [])
})
