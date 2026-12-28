import { buildCodevalancheSharedBrowserModules } from "../_helpers/codevalancheSharedBrowserModules.mts"
import { addGeneratedContractModules } from "../_helpers/generatedContractModules.mts"
import assert from "node:assert/strict"
import { existsSync, readFileSync } from "node:fs"
import fs from "node:fs/promises"
import { createRequire } from "node:module"
import path from "node:path"
import test from "node:test"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"

import { chromium, type Page } from "@playwright/test"
import ts from "typescript"

import type { CodevalancheAgentEvent } from "../../lib/agent/codevalancheAgentPlatformKernel.ts"
import { foldCodevalancheAgentRunSteps } from "../../lib/agent/codevalancheAgentRunSteps.ts"
import { buildCodevalancheHarnessSteerDeliveredEnvelope } from "../../lib/agent/codevalancheAgentHarnessTelemetry.ts"
import { projectCodevalancheHarnessSemanticEvent } from "../../lib/desktop/codevalancheDesktopHarnessSemanticEvent.ts"
import { operationContracts } from "../../lib/generated/contracts/agent-actions/index.ts"
import { CODEVALANCHE_STUDIO_MESSAGES_EN } from "../helpers/localizedTexts.mts"
import { ROUTE_CATALOG_SPECIFIERS, routeCatalogCommonJs } from "../helpers/routeCatalogModule.mts"

/**
 * Lot D — D3: a finished Codex turn reads as Codex shows it.
 *
 * Mounted in Chromium with the REAL steps disclosure (CodevalancheAgentRunSteps.tsx),
 * the REAL store and fold and the real English copy (only the network, the
 * icons and the spinner are stood in for). It proves, for one turn with
 * narration, a steered message and a subagent:
 *  - Q77: opened, "Worked for … · N steps" shows the agent's words between the
 *    steps they came between, in order, and never the final answer;
 *  - Q67: the steered message sits where it entered the turn;
 *  - Q76: the subagent is one row (name, task; opened: task and result), no
 *    "wait" row;
 *  - Q75: the turn this session streamed and the same turn loaded from history
 *    show the SAME list (the history asks the steps route once, the streamed
 *    one asks nothing);
 *  - while the turn runs, its words stay in the answer entry, not in the list.
 * And, on the real ChatMessage: "Worked for" is above the answer.
 */

const runtimeRequire = createRequire(import.meta.url)
const ROOT = path.join(import.meta.dirname, "..", "..")
const PROJECT = "C:\\Users\\me\\projects\\vite-app"
const THREAD = "019a0000-0000-7000-8000-0000000000a0"
const CHILD = "019a0000-0000-7000-8000-0000000000c1"

function journal(runId: string) {
  let seq = 0
  const events: CodevalancheAgentEvent[] = []
  const push = (kind: CodevalancheAgentEvent["kind"], payload: unknown) => {
    seq += 1
    const event = { v: 1, runId, seq, ts: new Date(Date.parse("2026-09-25T09:00:00.000Z") + seq * 1500).toISOString(), kind, payloadV: 1, payload } as CodevalancheAgentEvent
    events.push(event)
    return event
  }
  const codex = (method: string, item: Record<string, unknown>) => push("evidence.added", {
    toolCallId: "tc", capabilityId: "external_agent.run", providerId: "external-agent", kind: "stream_json",
    content: JSON.stringify(projectCodevalancheHarnessSemanticEvent({ harnessId: "codex", raw: { type: method, threadId: THREAD, turnId: "turn-1", item } })),
  })
  const stdout = (chunk: string) => push("tool.stdout", { toolCallId: "tc", capabilityId: "external_agent.run", chunk })
  push("run.started", { actor: { id: "u", kind: "local_user" }, workspace: { id: "w1", rootRef: `local:${PROJECT}` } })
  return { events, push, codex, stdout }
}

const message = (id: string, text: string) => ({ type: "agentMessage", id, text, phase: null, memoryCitation: null, delivery: null, questions: null })

/** The turn: narration, a preview, a steer, more narration, a subagent, the answer. */
function turn(runId: string) {
  const run = journal(runId)
  const before = run.events.length
  run.codex("item/completed", { type: "userMessage", id: "item_prompt", clientId: null, content: [{ type: "text", text: "Run the project and count the files.", text_elements: [] }] })
  run.codex("item/completed", message("msg_1", "I'll start the project preview and check that the page loads in the browser."))
  run.codex("item/started", { type: "commandExecution", id: "cmd_dev", command: "npm run dev", cwd: PROJECT, status: "inProgress", commandActions: [], aggregatedOutput: null, exitCode: null, durationMs: null })
  run.codex("item/completed", { type: "commandExecution", id: "cmd_dev", command: "npm run dev", cwd: PROJECT, status: "completed", commandActions: [], aggregatedOutput: "VITE ready in 312 ms\n", exitCode: 0, durationMs: 2_400 })
  run.stdout(`${buildCodevalancheHarnessSteerDeliveredEnvelope({ source: "codex_cli", runId, messageId: "steer_q1", turnId: "turn-1" })}\n`)
  run.codex("item/completed", { type: "userMessage", id: "item_steer", clientId: "steer_q1", content: [{ type: "text", text: "Also count the files under src.", text_elements: [] }] })
  run.codex("item/completed", message("msg_2", "The page loads. Now a helper counts the files in `src`."))
  const started = { type: "subAgentActivity", id: "call_act_1", kind: "started", agentThreadId: CHILD, agentPath: "/root/src_files" }
  run.codex("item/started", started)
  run.codex("item/completed", started)
  const wait = { type: "collabAgentToolCall", id: "call_wait_1", tool: "wait", status: "inProgress", senderThreadId: THREAD, receiverThreadIds: [], prompt: null, model: null, reasoningEffort: null, agentsStates: {} }
  run.codex("item/started", wait)
  run.codex("item/completed", { ...wait, status: "completed", receiverThreadIds: [CHILD], agentsStates: { [CHILD]: { status: "completed", message: "There are 12 files under src." } } })
  const done = { type: "subAgentActivity", id: "call_act_2", kind: "completed", agentThreadId: CHILD, agentPath: "/root/src_files" }
  run.codex("item/started", done)
  run.codex("item/completed", done)
  run.codex("item/completed", message("msg_3", "The preview runs at http://localhost:5173; src has 12 files."))
  const finished = run.push("run.finished", {})
  return { events: run.events, streamed: run.events.slice(before), finished }
}

const EXPECTED_LOG = [
  ["codevalanche-agent-run-message", "I'll start the project preview and check that the page loads in the browser."],
  ["codevalanche-agent-run-step", "npm run dev"],
  // Owner mockup, 24 Oct 2026: the steered message (it carries the Studio's
  // id, steer_q1) is its own user bubble in the conversation, "Read by the
  // agent", never a second copy in this list. RETIRED HERE: its steer row.
  ["codevalanche-agent-run-message", "The page loads. Now a helper counts the files in src."],
  ["codevalanche-agent-run-step", "src_files"],
]

async function readLog(page: Page) {
  const list = page.getByRole("list", { name: "Steps the agent took" })
  await list.waitFor()
  return list.evaluate((element) => [...element.children].map((child) => {
    const testId = child.getAttribute("data-testid") ?? ""
    const label = child.querySelector("[data-testid='codevalanche-agent-run-step-label']")?.textContent
    // What a sighted reader sees: the screen-reader-only words left out.
    const visible = child.cloneNode(true) as HTMLElement
    for (const hidden of visible.querySelectorAll(".sr-only")) hidden.remove()
    return [testId, (label ?? visible.textContent ?? "").trim()]
  }))
}

test("mounted: a finished turn shows its words, its steered message and its subagent where they happened, the same live and from history", async (t) => {
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 1100, height: 900 } })
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  await page.setContent("<div id=\"root\"></div>")
  await page.addScriptTag({ content: await buildBundle() })
  assert.deepEqual(errors, [], "the real components load")
  const calls = () => page.evaluate(() => [...globalThis.__turnLogHarness.calls])

  // 1. Streamed in this session, still running: the list shows steps only.
  const live = turn("run_live")
  const running = live.events.filter((event) => event !== live.finished)
  await page.evaluate((events) => globalThis.__turnLogHarness.accept(events), running)
  await page.evaluate(() => globalThis.__turnLogHarness.render({ finished: [], liveRunId: "run_live" }))
  const liveToggle = page.getByTestId("codevalanche-agent-run-steps-live").getByTestId("codevalanche-agent-run-steps-toggle")
  await liveToggle.waitFor()
  // 11 Oct 2026 ("like Claude desktop"): what the steps did; a wait is not a step.
  assert.equal((await liveToggle.textContent())?.trim(), "Ran 1 command and started 1 subagent")
  // Folded until asked; the click below folds it again.
  assert.equal(await liveToggle.getAttribute("aria-expanded"), "false")
  await liveToggle.click()
  assert.deepEqual((await readLog(page)).map(([kind]) => kind), ["codevalanche-agent-run-step", "codevalanche-agent-run-step"],
    "while the turn runs its words are in the answer entry above, not repeated here")
  await liveToggle.click()

  // 2. It ends: the finished turn's list, with no request.
  await page.evaluate((events) => globalThis.__turnLogHarness.accept(events), [live.finished])
  await page.evaluate(() => globalThis.__turnLogHarness.render({ finished: [{ runId: "run_live", summary: "Worked for 47s" }], liveRunId: null }))
  const finishedToggle = page.locator('[data-run-id="run_live"]').getByTestId("codevalanche-agent-run-steps-toggle")
  await finishedToggle.waitFor()
  assert.match((await finishedToggle.textContent()) ?? "", /Worked for 47s·Ran 1 command and started 1 subagent/u)
  assert.equal(await finishedToggle.getAttribute("aria-expanded"), "false", "folded by the person while it ran, still folded")
  await finishedToggle.click()
  const liveLog = await readLog(page)
  assert.deepEqual(liveLog, EXPECTED_LOG)
  assert.deepEqual(await calls(), [], "a turn this session streamed asks nothing")
  const text = await page.getByTestId("codevalanche-agent-run-steps-region").textContent()
  assert.doesNotMatch(text ?? "", /src has 12 files\./u, "the final answer is not repeated in the list")
  assert.doesNotMatch(text ?? "", /\bwait\b/u, "no wait row")
  // Inline code in the agent's words reads as code.
  assert.equal(await page.locator("[data-testid='codevalanche-agent-run-message'] code").first().textContent(), "src")
  // The subagent row: its name, its task line if any, and it opens to what it returned.
  const subagentRow = page.locator("[data-step-kind='subagent']")
  assert.equal(await subagentRow.getAttribute("data-step-status"), "done")
  await subagentRow.getByRole("button").click()
  const detail = subagentRow.getByTestId("codevalanche-agent-run-subagent-detail")
  await detail.waitFor()
  assert.match((await detail.textContent()) ?? "", /Result\s*There are 12 files under src\./u)
  await finishedToggle.click()

  // 3. The same turn loaded from history: one request, the same list.
  const history = turn("run_history")
  await page.evaluate((body) => globalThis.__turnLogHarness.respond("run_history", body), {
    ok: true, runId: "run_history", steps: foldCodevalancheAgentRunSteps(history.events),
  })
  await page.evaluate(() => globalThis.__turnLogHarness.render({ finished: [{ runId: "run_history", summary: "Worked for 47s" }], liveRunId: null }))
  const historyToggle = page.locator('[data-run-id="run_history"]').getByTestId("codevalanche-agent-run-steps-toggle")
  await historyToggle.click()
  assert.deepEqual(await readLog(page), EXPECTED_LOG, "history renders the turn exactly as the live view ended it")
  assert.deepEqual(await calls(), ["/api/codevalanche-desktop/agent/runs/run_history/steps"])
  assert.deepEqual(errors, [])
})

test("rendered ChatMessage: 'Worked for' is above the answer, and the time/copy row is under it", () => {
  const ChatMessage = loadLocalModule(path.join(ROOT, "app/studio/_components/CodevalancheStudioChatTimeline.tsx")).ChatMessage as (input: Record<string, unknown>) => unknown
  const markup = renderToStaticMarkup(createElement(ChatMessage, {
    id: "answer", role: "assistant", title: "Assistant", body: "The preview runs at http://localhost:5173.", isStreaming: false,
    createdAt: "2026-09-25T09:00:45.000Z", workspaceId: "w1", conversationId: "c1", showChangeReview: false,
    copied: false, onCopy: () => {}, onBranch: () => {}, changedPaths: [], changedFiles: [], changedFileDiffs: [],
    changedFilesCollapsed: true, onToggleChangedFiles: () => {}, onUndoChangedFiles: () => {},
    onReviewFileDecision: () => {}, onReviewHunkDecision: () => {}, onApplyHunkChoices: () => {},
    onReviewHunkComment: () => {}, onReviewHunkCommentEdit: () => {}, onReviewHunkCommentDelete: () => {},
    aiReviewDecisions: {}, aiReviewComments: {},
    agentRun: { id: "run_live", durationMs: 47_000, status: "finished" },
  }))
  const workedFor = markup.indexOf("Worked for 47s")
  const answer = markup.indexOf("The preview runs at")
  const actions = markup.indexOf("data-testid=\"studio-chat-message-actions\"")
  assert.ok(workedFor >= 0 && answer >= 0 && actions >= 0)
  assert.ok(workedFor < answer, "the work, then the answer")
  assert.ok(answer < actions, "the time and Copy row stays under the answer")
})

test("13 Oct 2026 (lane A): a turn whose steps are known reads in order on the real ChatMessage -- folded under 'Worked for ›' with the answer standing", () => {
  const store = loadLocalModule(path.join(ROOT, "app/studio/_components/codevalancheAgentRunStepsStore.ts")) as {
    acceptCodevalancheAgentRunStepsLiveEvent: (input: { conversationKey: string | null; event: CodevalancheAgentEvent; workspaceRoot: string | null }) => void
  }
  const run = turn("run_inline")
  for (const event of run.events) store.acceptCodevalancheAgentRunStepsLiveEvent({ conversationKey: "w1:c1", event, workspaceRoot: PROJECT })
  const ChatMessage = loadLocalModule(path.join(ROOT, "app/studio/_components/CodevalancheStudioChatTimeline.tsx")).ChatMessage as (input: Record<string, unknown>) => unknown
  const answerText = "The preview runs at http://localhost:5173; src has 12 files."
  const markup = renderToStaticMarkup(createElement(ChatMessage, {
    id: "answer", role: "assistant", title: "Assistant", body: answerText, isStreaming: false,
    createdAt: "2026-09-25T09:00:45.000Z", workspaceId: "w1", conversationId: "c1", showChangeReview: false,
    copied: false, onCopy: () => {}, onBranch: () => {}, changedPaths: [], changedFiles: [], changedFileDiffs: [],
    changedFilesCollapsed: true, onToggleChangedFiles: () => {}, onUndoChangedFiles: () => {},
    onReviewFileDecision: () => {}, onReviewHunkDecision: () => {}, onApplyHunkChoices: () => {},
    onReviewHunkComment: () => {}, onReviewHunkCommentEdit: () => {}, onReviewHunkCommentDelete: () => {},
    aiReviewDecisions: {}, aiReviewComments: {},
    agentRun: { id: "run_inline", durationMs: 47_000, status: "finished" },
  })) as string
  // Plan in chat 2.3 (Maintainer, 7 Dec 2026): once the turn ends its work folds
  // under "Worked for 47s ›" and the final answer stands; opened, the turn
  // reads in order (words, the command, words, the subagent, the answer).
  assert.match(markup, /<button[^>]*data-testid="studio-chat-message-run-duration"[^>]*data-turn-fold=""[^>]*aria-expanded="false"[^>]*>.*?Worked for 47s/u)
  const at = (needle: string) => markup.indexOf(needle)
  assert.equal(at("I&#x27;ll start the project preview"), -1, "the words in between fold under the line")
  assert.equal(at("data-group-family=\"command\""), -1, "the rows fold under the line")
  assert.equal(at("data-step-kind=\"subagent\""), -1)
  assert.ok(at("The preview runs at") > at("Worked for 47s"), "the final answer stands under the line")
  // 14 Oct 2026: the steered message is the conversation's own turn (it names the message the Studio sent), not a row of the answer too.
  assert.equal(at("Also count the files under src."), -1, "the steered message is not drawn inside the answer")
  assert.doesNotMatch(markup, /codevalanche-agent-run-steer/u)
  assert.equal(markup.split("cv-response-body").length - 1, 1, "the answer is drawn once")
  // A piece of a steered answer keeps the old shape: "Worked for" opens the whole list.
  const steered = renderToStaticMarkup(createElement(ChatMessage, {
    id: "answer", role: "assistant", title: "Assistant", body: answerText, isStreaming: false, interleaveActivity: false,
    createdAt: "2026-09-25T09:00:45.000Z", workspaceId: "w1", conversationId: "c1", showChangeReview: false,
    copied: false, onCopy: () => {}, onBranch: () => {}, changedPaths: [], changedFiles: [], changedFileDiffs: [],
    changedFilesCollapsed: true, onToggleChangedFiles: () => {}, onUndoChangedFiles: () => {},
    onReviewFileDecision: () => {}, onReviewHunkDecision: () => {}, onApplyHunkChoices: () => {},
    onReviewHunkComment: () => {}, onReviewHunkCommentEdit: () => {}, onReviewHunkCommentDelete: () => {},
    aiReviewDecisions: {}, aiReviewComments: {},
    agentRun: { id: "run_inline", durationMs: 47_000, status: "finished" },
  })) as string
  assert.match(steered, /<button[^>]*aria-expanded="false"[^>]*>.*Worked for 47s/u)
  assert.doesNotMatch(steered, /codevalanche-agent-turn-activity/u)
})

// ── the Chromium bundle (the steps test's, with this lane's module) ─────────

async function buildBundle(): Promise<string> {
  const readRuntime = async (packageName: string, fileName: string) => {
    const root = path.dirname(runtimeRequire.resolve(`${packageName}/package.json`))
    return fs.readFile(path.join(root, "cjs", fileName), "utf8")
  }
  const compile = async (relative: string) => ts.transpileModule(await fs.readFile(path.join(ROOT, relative), "utf8"), {
    compilerOptions: { esModuleInterop: true, jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    fileName: relative,
  }).outputText
  const [react, jsxRuntime, reactDom, reactDomClient, scheduler] = await Promise.all([
    readRuntime("react", "react.development.js"),
    readRuntime("react", "react-jsx-runtime.development.js"),
    readRuntime("react-dom", "react-dom.development.js"),
    readRuntime("react-dom", "react-dom-client.development.js"),
    readRuntime("scheduler", "scheduler.development.js"),
  ])
  const translator = `
    const COPY = ${JSON.stringify(CODEVALANCHE_STUDIO_MESSAGES_EN)};
    exports.translateCodevalancheStudio = (key, values) => {
      let text = COPY[key];
      if (text && typeof text === "object") text = text[new Intl.PluralRules("en").select(Number(values && values.count))] ?? text.other;
      if (typeof text !== "string") return key;
      for (const [name, value] of Object.entries(values || {})) text = text.replaceAll("{" + name + "}", String(value));
      return text;
    };
    exports.readCodevalancheStudioFormattingLocale = () => "en";
    exports.useCodevalancheStudioLocalization = () => ({ t: exports.translateCodevalancheStudio, translator: { locale: "en", pseudo: false, t: exports.translateCodevalancheStudio } });
  `
  const modules: Record<string, string> = {
    ...await buildCodevalancheSharedBrowserModules(),
    react,
    "react/jsx-runtime": jsxRuntime,
    "react-dom": reactDom,
    "react-dom/client": reactDomClient,
    scheduler,
    // Native helper adoption uses the real shared presentation and dependencies.
    "@/components/ui/button": await compile("components/ui/button.tsx"),
    "@/lib/ui/interaction-styles": await compile("lib/ui/interaction-styles.ts"),
    "@/lib/utils": await compile("lib/utils.ts"),
    "@radix-ui/react-slot": await fs.readFile(runtimeRequire.resolve("@radix-ui/react-slot"), "utf8"),
    "@radix-ui/react-compose-refs": await fs.readFile(runtimeRequire.resolve("@radix-ui/react-compose-refs"), "utf8"),
    "class-variance-authority": await fs.readFile(runtimeRequire.resolve("class-variance-authority"), "utf8"),
    clsx: await fs.readFile(runtimeRequire.resolve("clsx"), "utf8"),
    "tailwind-merge": await fs.readFile(runtimeRequire.resolve("tailwind-merge"), "utf8"),
    steps: await compile("app/studio/_components/CodevalancheAgentRunSteps.tsx"),
    "./codevalancheAgentRunStepsStore": await compile("app/studio/_components/codevalancheAgentRunStepsStore.ts"),
    // e6139b4c2e: the store lists the dev servers a turn started (the REAL modules; both are pure).
    "./codevalancheAgentRunServerUrls": await compile("app/studio/_components/codevalancheAgentRunServerUrls.ts"),
    "@/lib/codevalanche/browser/codevalancheLocalBrowserReachability.ts": await compile("lib/codevalanche/browser/codevalancheLocalBrowserReachability.ts"),
    // 11 Oct 2026: the folded header, what the steps did, and each subagent's transcript, fed by the same store.
    "./CodevalancheAgentRunStepsHeader": await compile("app/studio/_components/CodevalancheAgentRunStepsHeader.tsx"),
    "./CodevalancheAgentRunStepsNotes": await compile("app/studio/_components/CodevalancheAgentRunStepsNotes.tsx"),
    "./codevalancheAgentRunStepsSummary": await compile("app/studio/_components/codevalancheAgentRunStepsSummary.ts"),
    // Maintainer, 5 Dec 2026: a command that exited non-zero is its exit code, muted.
    // 1.1.90.3: the sentence of a notice the run carries.
    "./codevalancheAgentRunNotice.ts": await compile("app/studio/_components/codevalancheAgentRunNotice.ts"),
    "./codevalancheAgentRunStepExit.ts": await compile("app/studio/_components/codevalancheAgentRunStepExit.ts"),
    // Maintainer, 22 Dec 2026: the agent's emoji reaction has its own sentence in the list.
    "./codevalancheMessageReactions.ts": await compile("app/studio/_components/codevalancheMessageReactions.ts"),
    "./containers/codevalancheStudioConversationProjection.ts": "exports.readCodevalancheStudioSteeredMessageRunId = () => null;",
    "./codevalancheObservedRunningWork": await compile("app/studio/_components/codevalancheObservedRunningWork.ts"),
    // COR-S: the search reveal a step row reads (held folds, the marked match).
    "./transcript/codevalancheStepSearchReveal.ts": await compile("app/studio/_components/transcript/codevalancheStepSearchReveal.ts"),
    "./CodevalancheSubagentTranscriptDetail": await compile("app/studio/_components/CodevalancheSubagentTranscriptDetail.tsx"),
    "./SubagentPaneContext": await compile("app/studio/_components/SubagentPaneContext.tsx"),
    "./codevalancheSubagentTranscriptStore": await compile("app/studio/_components/codevalancheSubagentTranscriptStore.ts"),
    "./useCodevalancheRunningWork": "exports.runningWorkStreamEnabled = false;",
    "@/lib/desktop/notifications/notificationStateRead": "exports.notificationSessionScope = () => null;",
    // #200: the store hands each streamed event to the run's generated pictures too.
    "./codevalancheGeneratedImagesStore": await compile("app/studio/_components/codevalancheGeneratedImagesStore.ts"),
    "@/lib/desktop/codevalancheDesktopHarnessSemanticEvent": await compile("lib/desktop/codevalancheDesktopHarnessSemanticEvent.ts"),
    "@/lib/agent/codevalancheAgentSubagentTranscripts": await compile("lib/agent/codevalancheAgentSubagentTranscripts.ts"),
    "./codevalancheAgentSubagentTranscripts.ts": "module.exports = require(\"@/lib/agent/codevalancheAgentSubagentTranscripts\");",
    "../isRecord.ts": await compile("lib/isRecord.ts"),
    "./codevalancheAgentRunStepsWire.ts": await compile("lib/agent/codevalancheAgentRunStepsWire.ts"),
    // Lot E — E2 (decision 8): the store tells the queue view a run started or ended.
    "./containers/agentChatRunBoundarySignal.ts": await compile("app/studio/_components/containers/agentChatRunBoundarySignal.ts"),
    "./codevalancheStudioChatTimelineFormat": await compile("app/studio/_components/codevalancheStudioChatTimelineFormat.ts"),
    "@/lib/agent/codevalancheAgentRunSteps": await compile("lib/agent/codevalancheAgentRunSteps.ts"),
    "./codevalancheAgentRunSteps.ts": "module.exports = require(\"@/lib/agent/codevalancheAgentRunSteps\");",
    // The step model was split out of codevalancheAgentRunSteps.ts (R17 size caps).
    "./codevalancheAgentRunStepModel.ts": await compile("lib/agent/codevalancheAgentRunStepModel.ts"),
    // Lot fidelitate F1: the steps fold asks the kept answer before narrating a message.
    "./codevalancheAgentRunKeptAnswer.ts": await compile("lib/agent/codevalancheAgentRunKeptAnswer.ts"),
    // 13 Oct 2026 (lane A): the fold's item readers (a question's options and answers) live beside it.
    "./codevalancheAgentRunItemReaders.ts": await compile("lib/agent/codevalancheAgentRunItemReaders.ts"),
    // The question limits the item readers use: the REAL generated values, as data.
    "../generated/contracts/agent-actions/index.ts": `exports.operationContracts = ${JSON.stringify(operationContracts)};`,
    // F05: the kept answer is read by the one reader the transcript and the projection share.
    "./codevalancheAgentRunAnswerText.ts": await compile("lib/agent/codevalancheAgentRunAnswerText.ts"),
    "@/lib/agent/codevalancheAgentRunStepsClient": await compile("lib/agent/codevalancheAgentRunStepsClient.ts"),
    // The stores' and the client's transport: fetch with the 15 s limit.
    "@/lib/client-runtime/studioRequest": await compile("lib/client-runtime/studioRequest.ts"),
    "../client-runtime/studioRequest.ts": "module.exports = require(\"@/lib/client-runtime/studioRequest\");",
    "./codevalancheAgentShellCommandDisplay.ts": await compile("lib/agent/codevalancheAgentShellCommandDisplay.ts"),
    "./codevalancheAgentCodexSubagents.ts": await compile("lib/agent/codevalancheAgentCodexSubagents.ts"),
    "./codevalancheAgentCodexSubagentThreadEvents.ts": await compile("lib/agent/codevalancheAgentCodexSubagentThreadEvents.ts"),
    "./codevalancheAgentStudioProjectionRedaction.ts": await compile("lib/agent/codevalancheAgentStudioProjectionRedaction.ts"),
    // 11 Oct 2026 (every harness): ZCode / Gemini CLI agents read into one signal, and their tool calls as steps.
    "./codevalancheAgentNativeSubagentSignals.ts": await compile("lib/agent/codevalancheAgentNativeSubagentSignals.ts"),
    "../generated/contracts/wire-constants/wire-constants.ts": await compile("lib/generated/contracts/wire-constants/wire-constants.ts"),
    "./codevalancheAgentChildActivityEnvelope.ts": await compile("lib/agent/codevalancheAgentChildActivityEnvelope.ts"),
    "./codevalancheAgentRunHarnessToolCalls.ts": await compile("lib/agent/codevalancheAgentRunHarnessToolCalls.ts"),
    // Lot E — E4 (F9): the steps fold reads Codevalanche's own denial answer from here.
    "./codevalancheHarnessDeniedActionMessage.ts": await compile("lib/agent/codevalancheHarnessDeniedActionMessage.ts"),
    "./codevalancheAgentErrorPresentation.ts": await compile("lib/agent/codevalancheAgentErrorPresentation.ts"),
    "../desktop/codevalancheDesktopTerminalRedaction.ts": await compile("lib/desktop/codevalancheDesktopTerminalRedaction.ts"),
    "../codevalanche/redaction/secretShapes.ts": await compile("lib/codevalanche/redaction/secretShapes.ts"),
    "../../../contracts/redaction/shapes.json": `module.exports = ${await fs.readFile(path.join(ROOT, "contracts/redaction/shapes.json"), "utf8")};`,
    "@/hooks/useNowMs": await compile("hooks/useNowMs.ts"),
    "../lib/ui/sharedClock.ts": await compile("lib/ui/sharedClock.ts"),
    "@/lib/ui/browserTimer": await compile("lib/ui/browserTimer.ts"),
    "@/lib/localization/codevalancheStudioLocalization": translator,
    // Audit UI-13: the timeline format reads the interface locale through the same module.
    "../../../lib/localization/codevalancheStudioLocalization.ts": translator,
    // ui-1141: the chevron of every collapsible row, the real component.

    "@/components/ui/disclosure-chevron": await compile("components/ui/disclosure-chevron.tsx"),

    "@/components/ui/agent-activity": "const React = require(\"react\"); exports.ToolStatusMark = (props) => React.createElement(\"span\", { \"aria-hidden\": \"true\", \"data-slot\": \"tool-status-mark\", \"data-status\": props.status });",
    "@/app/_components/Spinner": "const React = require(\"react\"); exports.Spinner = () => React.createElement(\"span\", { \"aria-hidden\": \"true\" }, \"…\");",
    "lucide-react": "const React = require(\"react\"); module.exports = new Proxy({}, { get: (_target, name) => (props) => React.createElement(\"svg\", { \"data-icon\": String(name), \"aria-hidden\": \"true\", className: props && props.className }) });",
    // The icons moved to the library's own folder (26 Nov 2026).
    "@/components/ui/icons": "module.exports = require(\"lucide-react\");",
    entry: ts.transpileModule(`
      import React from "react";
      import { createRoot } from "react-dom/client";
      import { AgentRunStepsDisclosure, AgentRunStepsLiveSlot } from "steps";
      import { acceptCodevalancheAgentRunStepsLiveEvent } from "./codevalancheAgentRunStepsStore";
      const root = createRoot(document.getElementById("root"));
      const harness = { calls: [], responses: {} };
      window.fetch = async (url) => {
        const text = String(url);
        harness.calls.push(text);
        const runId = decodeURIComponent(text.split("/")[5] || "");
        const body = harness.responses[runId];
        return new Response(JSON.stringify(body || { ok: false, error: "run_not_found" }), {
          status: body ? 200 : 404,
          headers: { "content-type": "application/json" },
        });
      };
      globalThis.__turnLogHarness = {
        calls: harness.calls,
        respond: (runId, body) => { harness.responses[runId] = body; },
        accept: (events) => {
          for (const event of events) acceptCodevalancheAgentRunStepsLiveEvent({ conversationKey: "w1:c1", event, workspaceRoot: ${JSON.stringify(PROJECT)} });
        },
        render: (state) => root.render(React.createElement("main", null,
          ...state.finished.map((run) => React.createElement("article", { key: run.runId, "data-run-id": run.runId },
            React.createElement(AgentRunStepsDisclosure, { runId: run.runId, summary: run.summary, testId: "studio-chat-message-run-duration" }))),
          state.liveRunId ? React.createElement("section", { key: "live" },
            React.createElement(AgentRunStepsLiveSlot, { runLive: true, projectionRunId: state.liveRunId })) : null,
        )),
      };
    `, { compilerOptions: { esModuleInterop: true, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText,
  }
  // P07: the code under test builds its addresses from the generated route catalog.
  for (const id of ROUTE_CATALOG_SPECIFIERS) modules[id] ??= routeCatalogCommonJs()
  await addGeneratedContractModules(modules)
  const factories = Object.entries(modules).map(([id, source]) => (
    `${JSON.stringify(id)}: function(module, exports, require, process) {\n${source}\n}`
  )).join(",\n")
  return `
    (() => {
      const factories = { ${factories} };
      const cache = {};
      const process = { env: { NODE_ENV: "development" } };
      function require(id) {
        if (!Object.hasOwn(factories, id)) throw new Error("Unexpected turn-log test dependency: " + id);
        if (cache[id]) return cache[id].exports;
        const module = { exports: {} };
        cache[id] = module;
        factories[id](module, module.exports, require, process);
        return module.exports;
      }
      require("entry");
    })();
  `
}

// ── the server-render loader (the one the steps test uses) ──

const nodeRequire = createRequire(import.meta.url)
const moduleCache = new Map<string, Record<string, unknown>>()

function resolveLocalModulePath(fromFile: string, specifier: string): string | null {
  let base: string
  if (specifier.startsWith("@/")) base = path.join(ROOT, specifier.slice(2))
  else if (specifier.startsWith(".")) base = path.resolve(path.dirname(fromFile), specifier)
  else return null
  for (const candidate of [base, `${base}.ts`, `${base}.tsx`, base.replace(/\.ts$/u, ".tsx"), path.join(base, "index.ts"), path.join(base, "index.tsx")]) {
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
  const runtimeRequireLocal = (specifier: string) => {
    const local = resolveLocalModulePath(absolutePath, specifier)
    if (local?.endsWith(".json")) return nodeRequire(local)
    if (local) return loadLocalModule(local)
    return nodeRequire(specifier)
  }
  try {
    new Function("require", "module", "exports", compiled)(runtimeRequireLocal, moduleRecord, moduleRecord.exports)
  } catch (error) {
    moduleCache.delete(absolutePath)
    throw error
  }
  moduleCache.set(absolutePath, moduleRecord.exports)
  return moduleRecord.exports
}

declare global {
  var __turnLogHarness: {
    calls: string[]
    respond: (runId: string, body: unknown) => void
    accept: (events: unknown[]) => void
    render: (state: { finished: Array<{ runId: string; summary: string }>; liveRunId: string | null }) => void
  }
}
