/**
 * Items 2, 3 and 14 (owner, 7 Oct 2026), asserted on markup from the REAL row
 * adapter, `ChatMessage` and timeline rows, loaded through the same recursive
 * TS transpiler the streaming-actions render test uses.
 *
 *  2. While a steered run streams, what it wrote after a steer renders under
 *     that steer, as its own piece of the answer.
 *  14. "The project looks finished but it has been working for 25 min": a
 *     live answer wore the finished-message footer (time, Copy, Branch) and
 *     its own "Receiving response · 25m 26s" marker ABOVE the person's later
 *     messages. While the run is live no piece of its answer has a footer or a
 *     marker; the run's one status line sits under the transcript.
 *  3. That line is one muted line -- "Working · 13m 42s · Running a command:
 *     rg -n …" -- not a bordered card that pops in and out.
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
import { projectCodevalancheStudioConversationReadModel } from "../../app/studio/_components/containers/codevalancheStudioConversationProjection.ts"
import { buildCodevalancheResponseTimelineParts } from "../../app/studio/_components/codevalancheResponseTimelineModel.ts"
import { createCodevalancheTranslator } from "../../lib/localization/codevalancheLocaleMessages.ts"
import type { StudioChatLocalEntry } from "../../app/studio/_state/studioReducer.ts"

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..")
const nodeRequire = createRequire(import.meta.url)
const moduleCache = new Map<string, Record<string, unknown>>()

function resolveLocalModulePath(fromFile: string, specifier: string): string | null {
  let base: string
  if (specifier.startsWith("@/")) base = path.join(REPO_ROOT, specifier.slice(2))
  else if (specifier.startsWith(".")) base = path.resolve(path.dirname(fromFile), specifier)
  else return null
  for (const candidate of [base, `${base}.ts`, `${base}.tsx`, base.replace(/\.ts$/, ".tsx"), path.join(base, "index.ts"), path.join(base, "index.tsx")]) {
    if (!existsSync(candidate) || candidate.endsWith(path.sep)) continue
    try {
      readFileSync(candidate)
      return candidate
    } catch {
      continue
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

const RUN = "run_31_b7e2"
const STEER = `desktop-run-steer:${RUN}:steer_a1`
const FIRST = "Am găsit cauza exactă: panoul are height 100%."
const SECOND = "Da, verific. Repornesc preview-ul dacă procesul s-a oprit."
const STEER_TEXT = "vezi ca s-a oprit browserul"

function entry(input: Partial<StudioChatLocalEntry> & Pick<StudioChatLocalEntry, "id" | "role" | "body" | "createdAt">): StudioChatLocalEntry {
  return { title: input.role === "user" ? "You" : "Codex", modelId: "codex:gpt-6-luna", ...input }
}

function renderTranscript(answer: Partial<StudioChatLocalEntry>, followUpSteerReceipts: readonly Record<string, unknown>[] = []) {
  const rowModule = loadLocalModule(path.join(REPO_ROOT, "app/studio/_components/codevalancheStudioChatTranscriptRow.tsx"))
  const renderRow = rowModule.renderCodevalancheStudioConversationTurn as (options: Record<string, unknown>) => ReturnType<typeof createElement> | null
  const input = {
    isRunningAgent: answer.status === "responding", runningElapsedMs: 808_000,
    pendingPromptAttachments: [], selectedWorkspace: { id: "workspace-fixture" }, conversationId: "conversation-fixture",
    agentLoopHistory: [], desktopAgentRunHistory: [], collapsedChangedFilesByMessageId: {}, aiReviewDecisions: {}, aiReviewComments: {},
  }
  const localEntries = [
    entry({ id: "desktop-user-d1", role: "user", body: "vreau sa citesti proiectul", createdAt: "2026-10-07T20:00:00.000Z", runId: RUN }),
    entry({
      id: "desktop-assistant-d1", role: "assistant", body: `${FIRST}\n\n${SECOND}`, createdAt: "2026-10-07T20:00:01.000Z",
      steerSegments: [{ steerMessageId: STEER, at: FIRST.length + 2 }], ...answer,
    }),
    entry({ id: STEER, role: "user", body: STEER_TEXT, createdAt: "2026-10-07T20:05:00.000Z", runId: null }),
  ]
  const model = projectCodevalancheStudioConversationReadModel({ serverEntries: [], localEntries })
  return renderToStaticMarkup(createElement("div", null, ...model.turns.map((turn) => renderRow({
    turn, input, conversationKey: "steer-key", followUpSteerReceipts, chatTranscriptSurfaceId: "steer-fixture", handleQuoteSelection: () => {}, openAttachmentPreview: () => {},
    studioTranslator: createCodevalancheTranslator("en"), transcriptOriginLabelByEntryId: new Map(), transcriptOriginPresentation: { dividers: new Map() },
  }))))
}

/** The markup of each rendered message, in transcript order. */
function articles(markup: string): Array<{ role: string; html: string }> {
  return [...markup.matchAll(/<article[^>]*data-testid="studio-chat-message-(user|assistant)"[\s\S]*?<\/article>/g)]
    .map((match) => ({ role: match[1]!, html: match[0] }))
}

test("items 2 + 14: a live steered answer renders in order, with no footer and no marker on any piece", () => {
  const markup = renderTranscript({ status: "responding", runId: null })
  const rendered = articles(markup)
  assert.deepEqual(rendered.map((article) => article.role), ["user", "assistant", "user", "assistant"])
  assert.ok(rendered[1]!.html.includes(FIRST) && !rendered[1]!.html.includes(SECOND), "the words written before the steer stay above it")
  assert.ok(rendered[2]!.html.includes(STEER_TEXT))
  assert.ok(rendered[3]!.html.includes(SECOND), "the words written after the steer render under it")
  for (const piece of [rendered[1]!, rendered[3]!]) {
    assert.doesNotMatch(piece.html, /studio-chat-message-actions/, "no time/Copy/Branch footer while the run is live")
    assert.doesNotMatch(piece.html, /Receiving response/, "the live marker is the transcript's status line, not a message's")
  }
})

test("items 2 + 14: once the run ended, only the answer's last piece carries its footer", () => {
  const rendered = articles(renderTranscript({ status: "done", runId: RUN }))
  assert.deepEqual(rendered.map((article) => article.role), ["user", "assistant", "user", "assistant"])
  assert.doesNotMatch(rendered[1]!.html, /studio-chat-message-actions/, "a piece a steer closed is not the end of the answer")
  assert.match(rendered[3]!.html, /data-testid="studio-chat-message-actions"/)
  assert.match(rendered[3]!.html, /data-message-id="desktop-assistant-d1"/, "the footer acts on the answer's own id")
})

test("a message nobody could confirm has its ⋯ menu beside Send again; one still being checked has neither", () => {
  const receipt = { conversationKey: "steer-key", runId: RUN, messageId: "steer_a1", state: "unconfirmed", sameTurn: null, text: "" }
  const spent = renderTranscript({ status: "done", runId: RUN }, [{ ...receipt, retry: () => {}, discard: () => {} }])
  assert.match(spent, /codevalanche-mid-run-message-action/)
  assert.match(spent, /codevalanche-mid-run-message-menu-trigger/)
  assert.doesNotMatch(renderTranscript({ status: "done", runId: RUN }, [receipt]), /codevalanche-mid-run-message-(action|menu-trigger)/)
})

const BASE_PARTS = {
  runHistory: [], isRunningAgent: true, runningMode: "chat" as const, runningElapsedMs: 822_000,
  runningReviewCompare: null, workspaceRevisionNotice: null, showLiveStatus: true,
}
const COMMAND = 'rg -n "antd/dist|antd/es|CDPTable|AccountsTable" src --glob "*.tsx" --glob "*.ts"'

function runRows() {
  return loadLocalModule(path.join(REPO_ROOT, "app/studio/_components/CodevalancheResponseTimelineRunRows.tsx")) as {
    LiveRow: (props: unknown) => unknown
    PlanRow: (props: unknown) => unknown
  }
}

test("item 3: the running status is one line saying what happens, from the harness's own activity", () => {
  const parts = buildCodevalancheResponseTimelineParts({
    ...BASE_PARTS,
    runningStatusLabel: "Receiving response...",
    projection: {
      runId: RUN, status: "running_external_agent", childActivities: [],
      agentPlan: { planId: "codex_plan", steps: [], currentStepId: null, activity: { kind: "run", target: COMMAND } },
    } as never,
  })
  const plan = parts.find((part) => part.kind === "plan")
  assert.ok(plan && plan.kind === "plan")
  const markup = renderToStaticMarkup(createElement(runRows().PlanRow as never, { part: plan } as never))
  assert.match(markup, /Working · 13m 42s/)
  // Plan in chat 2.1 (7 Dec 2026): the line says what happens in plain words, never the raw command.
  assert.match(markup, /Running a command</)
  assert.doesNotMatch(markup, /rg -n/)
  assert.doesNotMatch(markup, /rounded-\[var\(--ui-radius-xl\)\] border/, "no bordered card around the running line")
  assert.doesNotMatch(markup, /codevalanche-agent-plan-body/, "nothing opens under the line unless asked")
  assert.match(markup, /data-testid="codevalanche-live-status-activity"[^>]*class="[^"]*\btruncate\b/, "the activity is truncated to the one line")
})

test("item 3: with no plan, a streaming answer keeps the one line under the transcript, in plain words", () => {
  const parts = buildCodevalancheResponseTimelineParts({
    ...BASE_PARTS,
    runningStatusLabel: "Receiving response...",
    projection: { runId: RUN, status: "running_external_agent", childActivities: [], agentPlan: null } as never,
  })
  const live = parts.find((part) => part.kind === "live")
  assert.ok(live && live.kind === "live")
  assert.equal(live.headline, "Working · 13m 42s")
  assert.equal(live.activity, "Receiving response")
  const markup = renderToStaticMarkup(createElement(runRows().LiveRow as never, { part: live, providerDriverId: null } as never))
  assert.match(markup, /data-testid="codevalanche-live-status-line"/)
  assert.doesNotMatch(markup, /rounded-full border/, "no pill around the status line")
})

test("review 10: the last piece's Copy/Branch act on the whole answer, not on the piece", () => {
  const rowModule = loadLocalModule(path.join(REPO_ROOT, "app/studio/_components/codevalancheStudioChatTranscriptRow.tsx"))
  const renderRow = rowModule.renderCodevalancheStudioConversationTurn as (options: Record<string, unknown>) => { props: Record<string, unknown> } | null
  const input = {
    isRunningAgent: false, runningElapsedMs: 0, pendingPromptAttachments: [], selectedWorkspace: { id: "workspace-fixture" },
    conversationId: "conversation-fixture", agentLoopHistory: [], desktopAgentRunHistory: [], collapsedChangedFilesByMessageId: {},
    aiReviewDecisions: {}, aiReviewComments: {},
  }
  const model = projectCodevalancheStudioConversationReadModel({
    serverEntries: [],
    localEntries: [
      entry({ id: "desktop-user-d1", role: "user", body: "vreau sa citesti proiectul", createdAt: "2026-10-07T20:00:00.000Z", runId: RUN }),
      entry({ id: "desktop-assistant-d1", role: "assistant", body: `${FIRST}\n\n${SECOND}`, createdAt: "2026-10-07T20:00:01.000Z", status: "done", runId: RUN, steerSegments: [{ steerMessageId: STEER, at: FIRST.length + 2 }] }),
      entry({ id: STEER, role: "user", body: STEER_TEXT, createdAt: "2026-10-07T20:05:00.000Z", runId: null }),
    ],
  })
  const rows = model.turns.map((turn) => renderRow({
    turn, input, chatTranscriptSurfaceId: "steer-fixture", handleQuoteSelection: () => {}, openAttachmentPreview: () => {},
    studioTranslator: createCodevalancheTranslator("en"), transcriptOriginLabelByEntryId: new Map(), transcriptOriginPresentation: { dividers: new Map() },
  })!)
  assert.equal(rows[3]!.props.body, SECOND, "the bubble shows its own piece")
  assert.equal(rows[3]!.props.messageBody, `${FIRST}\n\n${SECOND}`, "its footer copies and branches the whole answer")
  const timeline = readFileSync(path.join(REPO_ROOT, "app/studio/_components/CodevalancheStudioChatTimeline.tsx"), "utf8")
  assert.match(timeline, /input\.onCopy\(input\.id, input\.messageBody \?\? input\.body\)/)
  assert.match(timeline, /input\.onBranch\(input\.id, input\.messageBody \?\? input\.body,/)
})

test("review 9: the status line's tooltip is the whole activity, not the 96-character detail", () => {
  const command = `Running rg -n "antd/dist|antd/es|CDPTable|AccountsTable" src --glob "*.tsx" --glob "*.ts"; Get-Content src/features/accounts/pages/AccountsOverviewPage.tsx | Select-Object -Skip 200 -First 230`
  const parts = buildCodevalancheResponseTimelineParts({
    ...BASE_PARTS,
    runningStatusLabel: command,
    projection: { runId: RUN, status: "running_external_agent", childActivities: [], agentPlan: null } as never,
  })
  const live = parts.find((part) => part.kind === "live")
  assert.ok(live && live.kind === "live")
  assert.equal(live.activity, command)
  assert.ok((live.detail ?? "").length < command.length, "the detail is the shortened form")
  const markup = renderToStaticMarkup(createElement(runRows().LiveRow as never, { part: live, providerDriverId: null } as never))
  const title = /data-testid="codevalanche-live-status-activity"[^>]*title="([^"]*)"/.exec(markup)?.[1]
  assert.equal(title?.replaceAll("&quot;", "\"").replaceAll("&amp;", "&").replaceAll("&gt;", ">").replaceAll("&lt;", "<"), command)
})

test("B02: a receipt stays on its exact conversation/run/message after the same-chat next turn", () => {
  const rowModule = loadLocalModule(path.join(REPO_ROOT, "app/studio/_components/codevalancheStudioChatTranscriptRow.tsx"))
  const renderRow = rowModule.renderCodevalancheStudioConversationTurn as (options: Record<string, unknown>) => ReturnType<typeof createElement> | null
  const nextRun = "run_32_c8f3"
  const oldSteerId = `desktop-run-steer:${RUN}:steer_a1`
  const nextRunSameClientId = `desktop-run-steer:${nextRun}:steer_a1`
  const conversationKey = "workspace-fixture:conversation-fixture"
  const receipt = {
    conversationKey,
    runId: RUN,
    messageId: "steer_a1",
    state: "picked_up" as const,
    sameTurn: false,
    text: "Picked up in the next turn",
  }
  const localEntries = [
    entry({ id: "desktop-user-old", role: "user", body: "Read the project.", createdAt: "2026-10-07T20:00:00.000Z", runId: RUN }),
    entry({
      id: "desktop-assistant-old", role: "assistant", body: `${FIRST}\n\n${SECOND}`, createdAt: "2026-10-07T20:00:01.000Z",
      status: "done", runId: RUN, steerSegments: [{ steerMessageId: oldSteerId, at: FIRST.length + 2 }],
    }),
    entry({ id: oldSteerId, role: "user", body: STEER_TEXT, createdAt: "2026-10-07T20:05:00.000Z", runId: null }),
    entry({ id: `desktop-user-${nextRun}`, role: "user", body: "Continue with an ordinary next-turn check.", createdAt: "2026-10-07T20:10:00.000Z", runId: nextRun }),
    // Reusing the same raw client id in another run must still be a different message identity.
    entry({ id: nextRunSameClientId, role: "user", body: "A separate later steer.", createdAt: "2026-10-07T20:11:00.000Z", runId: null }),
    entry({ id: `desktop-assistant-${nextRun}`, role: "assistant", body: "Checking.", createdAt: "2026-10-07T20:12:00.000Z", status: "responding", runId: nextRun }),
  ]
  const model = projectCodevalancheStudioConversationReadModel({ serverEntries: [], localEntries })
  const render = (key: string) => renderToStaticMarkup(createElement("div", null, ...model.turns.map((turn) => renderRow({
    turn,
    input: {
      isRunningAgent: true, runningElapsedMs: 12_000, pendingPromptAttachments: [], selectedWorkspace: { id: "workspace-fixture" },
      conversationId: "conversation-fixture", agentLoopHistory: [], desktopAgentRunHistory: [], collapsedChangedFilesByMessageId: {},
      aiReviewDecisions: {}, aiReviewComments: {},
    },
    chatTranscriptSurfaceId: "steer-scope-fixture", handleQuoteSelection: () => {}, openAttachmentPreview: () => {},
    studioTranslator: createCodevalancheTranslator("en"), transcriptOriginLabelByEntryId: new Map(),
    transcriptOriginPresentation: { dividers: new Map() },
    conversationKey: key,
    followUpSteerReceipts: [{ ...receipt, text: receipt.text }],
  })!)))

  const markup = render(conversationKey)
  const renderedArticles = articles(markup)
  const oldSteerArticle = renderedArticles.find((article) => article.role === "user" && article.html.includes(STEER_TEXT))
  const ordinaryNextTurnArticle = renderedArticles.find((article) =>
    article.role === "user" && article.html.includes("Continue with an ordinary next-turn check."),
  )
  assert.ok(oldSteerArticle, "the historical steer bubble remains in the transcript")
  assert.ok(ordinaryNextTurnArticle, "the ordinary next-turn prompt remains in the transcript")
  const oldSteerEnd = markup.indexOf(oldSteerArticle.html) + oldSteerArticle.html.length
  const ordinaryPromptStart = markup.indexOf(ordinaryNextTurnArticle.html)
  // Owner mockup, 24 Oct 2026: a read message says "Read by the agent".
  // RETIRED HERE: "Picked up in the next turn".
  const receiptText = "Read by the agent"
  const receiptTextStart = markup.indexOf(receiptText)
  assert.ok(oldSteerEnd < receiptTextStart && receiptTextStart < ordinaryPromptStart,
    "the real pickup text follows the user turn it describes and precedes the unrelated next-turn prompt")
  assert.equal([...markup.matchAll(/Read by the agent/g)].length, 1,
    "the picked-up receipt is not duplicated onto the ordinary next-turn prompt")
  assert.equal((markup.match(/data-testid="studio-chat-message-with-steer-receipt"/g) || []).length, 1)
  assert.match(markup, new RegExp(`data-transcript-message-id="${oldSteerId}"`))
  assert.match(markup, /Read by the agent/)
  assert.doesNotMatch(markup, new RegExp(`data-transcript-message-id="${nextRunSameClientId}"`))
  // The next run's live answer also ends its stretch at the steer sent into it (Maintainer, 5 Dec 2026): its later steps go under it.
  assert.deepEqual(model.turns.filter((turn) => turn.steerSegment && turn.runId !== nextRun).map((turn) => turn.body), [FIRST, SECOND],
    "scoping live receipts must not delete or flatten the old run's transcript segments")

  const switchedConversationMarkup = render("workspace-fixture:another-conversation")
  assert.doesNotMatch(switchedConversationMarkup, /Read by the agent/,
    "conversation B never renders conversation A's pickup text")
  assert.doesNotMatch(switchedConversationMarkup, /studio-chat-message-with-steer-receipt/,
    "a conversation A receipt cannot appear in conversation B even if the same turn rows are temporarily present")
})

test("Maintainer 5 Dec 2026: a finished answer is its words -- no Full/Summary toggle and no Export menu, however long it is", () => {
  const body = ["## Cause", "The panel height was fixed.", "## Fix", "It follows the window now.", "## Checks", "All tests pass.", "x".repeat(900)].join("\n\n")
  const markup = renderTranscript({ status: "done", runId: RUN, body, steerSegments: undefined })
  const answer = articles(markup).find((article) => article.role === "assistant")
  assert.ok(answer && answer.html.includes("The panel height was fixed."), "the answer itself is drawn")
  assert.doesNotMatch(markup, /studio-response-modes|studio-response-mode-(full|summary)|studio-response-export/u)
  assert.doesNotMatch(markup, />Summary</u)
})
