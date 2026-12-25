/**
 * 13 Oct 2026 (lane A; owner: "we are not like Codex", #24 the subagent where
 * it ran, #30 the question and its answer kept): a turn's steps BETWEEN its
 * words, on the real components, real Tailwind and real Chromium layout.
 *
 *  - a finished turn from history asks the steps route once, when it comes
 *    near the viewport -- a turn far below asks nothing until scrolled to;
 *  - it reads words, "Read src/config.ts ›", words, "Ran 3 commands
 *    ›" (a command that exited 1 is no red failure), the answer; a row opens to its steps, a step to its output;
 *  - a question row keeps what was answered ("You answered: Postgres") or
 *    says it was not, and opens to its options with the chosen one marked;
 *  - plan in chat 2.2 (Maintainer, 7 Dec 2026): a running turn keeps its words in
 *    the conversation while its step rows wait in the list under the status
 *    line (never the same steps twice);
 *  - nothing scrolls sideways at a phone's width.
 */
import assert from "node:assert/strict"
import test from "node:test"

import { CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { mountMotionRegression } from "../_helpers/codevalancheMotionRegression.mts"
import type { CodevalancheAgentEvent } from "../../lib/agent/codevalancheAgentPlatformKernel.ts"
import { foldCodevalancheAgentRunSteps } from "../../lib/agent/codevalancheAgentRunSteps.ts"
import { buildResponseGalleryClaudeToolRunEvents, RESPONSE_GALLERY_TOOL_RUN_ANSWER } from "../_fixtures/response-gallery/responseGalleryToolRun.ts"

const PROJECT = "C:\\Users\\me\\projects\\shop"
const M1 = "I will read the configuration first."
const M2 = "The test failed because the port is fixed. Fixing it now."
const ANSWER = "Done: the port comes from the environment, with 3000 as the default.\n\n- all 12 tests pass."

function journal(runId: string) {
  let seq = 0
  const events: CodevalancheAgentEvent[] = []
  const push = (kind: CodevalancheAgentEvent["kind"], payload: unknown) => {
    seq += 1
    events.push({ v: 1, runId, seq, ts: new Date(Date.parse("2026-10-13T08:00:00.000Z") + seq * 1000).toISOString(), kind, payloadV: 1, payload } as CodevalancheAgentEvent)
  }
  const line = (frame: Record<string, unknown>) => push("evidence.added", {
    toolCallId: "tc", capabilityId: "external_agent.run", providerId: "external-agent", kind: "stream_json", content: JSON.stringify(frame),
  })
  const text = (id: string, words: string) => line({ type: "assistant", message: { id, content: [{ type: "text", text: words }] }, parent_tool_use_id: null })
  const toolUse = (id: string, name: string, input: Record<string, unknown>) =>
    line({ type: "assistant", message: { id: `msg_${id}`, content: [{ type: "tool_use", id, name, input }] }, parent_tool_use_id: null })
  const toolResult = (id: string, content: string, isError = false) =>
    line({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content, is_error: isError }] }, parent_tool_use_id: null })
  push("run.started", { actor: { id: "u", kind: "local_user" }, workspace: { id: "w1", rootRef: `local:${PROJECT}` } })
  return { events, push, line, text, toolUse, toolResult }
}

/** Words, Read, words, three Bash (the first fails), a question answered and one not, the answer. */
function finishedTurn(runId: string) {
  const run = journal(runId)
  run.text("msg_1", M1)
  run.toolUse("toolu_read", "Read", { file_path: `${PROJECT}\\src\\config.ts` })
  run.toolResult("toolu_read", "export const config = { port: 3000 }")
  run.text("msg_2", M2)
  run.toolUse("toolu_bash_1", "Bash", { command: "npm test -- config" })
  run.toolResult("toolu_bash_1", "Exit code 1\nFAIL src/config.test.ts", true)
  run.toolUse("toolu_bash_2", "Bash", { command: "npm run lint" })
  run.toolResult("toolu_bash_2", "ok")
  run.toolUse("toolu_bash_3", "Bash", { command: "npm test" })
  run.toolResult("toolu_bash_3", "12 passed")
  const ask = (requestId: string, prompt: string) => run.push("user_question.requested", {
    requestId, toolCallId: "tc", providerId: "external-agent", expiresAt: "2026-10-13T09:00:00.000Z",
    questions: [{ id: "q", prompt, multiSelect: false, allowOther: true, options: [{ id: "pg", label: "Postgres" }, { id: "sqlite", label: "SQLite" }, { id: "mysql", label: "MySQL" }] }],
  })
  ask("r1", "Which database should we use?")
  run.push("user_question.answered", { requestId: "r1", toolCallId: "tc", providerId: "external-agent", answers: { q: { selectedOptionIds: ["pg"] } } })
  ask("r2", "")
  run.push("user_question.cancelled", { requestId: "r2", toolCallId: "tc", providerId: "external-agent", reason: "turn_ended" })
  run.text("msg_3", ANSWER)
  run.line({ type: "result", subtype: "success", is_error: false, result: ANSWER, session_id: "s" })
  const body = [M1, M2, ANSWER].join("\n\n")
  run.push("tool.resolved", { toolCallId: "tc", capabilityId: "external_agent.run", providerId: "external-agent", output: { assistantMessage: body } })
  run.push("run.finished", { status: "finished" })
  return { events: run.events, body }
}

const MESSAGE_COMPONENT = `
  function Message({ finishedRunId, liveRunId, body, testId }) {
    const activity = useCodevalancheAgentTurnActivity({ finishedRunId, liveRunId, body });
    return (
      <article ref={activity.observeRef} data-testid={testId}>
        {activity.timeline ? (
          <AgentTurnActivity timeline={activity.timeline} runId={activity.runId} running={activity.running}
            renderText={(piece) => <div data-testid="piece" data-first={String(piece.first)} data-last={String(piece.last)} data-tail={String(piece.tail)} style={{ whiteSpace: "pre-wrap" }}>{piece.text}</div>} />
        ) : <div data-testid="plain">{body}</div>}
      </article>
    );
  }
`

const ROUTE_STUB = `
  window.__fetches = [];
  window.__routeBodies = {};
  window.fetch = async (input) => {
    const url = String(input);
    window.__fetches.push(url);
    const body = window.__routeBodies[url];
    return new Response(JSON.stringify(body || { ok: false, error: "run_not_found" }), { status: body ? 200 : 404, headers: { "content-type": "application/json" } });
  };
`

const IMPORTS = `
  import React from "react";
  import { createRoot } from "react-dom/client";
  import { flushSync } from "react-dom";
  import { AgentTurnActivity, useCodevalancheAgentTurnActivity } from "@/app/studio/_components/CodevalancheAgentTurnActivity";
  import { AgentRunStepsLiveSlot } from "@/app/studio/_components/CodevalancheAgentRunSteps";
  import { acceptCodevalancheAgentRunStepsLiveEvent } from "@/app/studio/_components/codevalancheAgentRunStepsStore";
`

const STUBS = {
  stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB },
  stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB },
}

const stepsPath = (runId: string) => `/api/codevalanche-desktop/agent/runs/${encodeURIComponent(runId)}/steps`

test("a finished turn asks once, near the viewport, and reads words, rows, words; rows open; a question keeps its answer; no sideways scroll at 360px", async (t) => {
  const near = finishedTurn("run_near")
  const far = finishedTurn("run_far")
  const routes = {
    [stepsPath("run_near")]: { ok: true, steps: foldCodevalancheAgentRunSteps(near.events, { workspaceRoot: PROJECT }) },
    [stepsPath("run_far")]: { ok: true, steps: foldCodevalancheAgentRunSteps(far.events, { workspaceRoot: PROJECT }) },
  }
  const { page, errors } = await mountMotionRegression(t, {
    ...STUBS,
    entry: `${IMPORTS}
    ${ROUTE_STUB}
    window.__routeBodies = ${JSON.stringify(routes)};
    ${MESSAGE_COMPONENT}
    flushSync(() => createRoot(document.getElementById("root")).render(
      <div style={{ padding: "0 16px" }}>
        <Message finishedRunId="run_near" liveRunId={null} body={${JSON.stringify(near.body)}} testId="near" />
        <div style={{ height: "4000px" }} />
        <Message finishedRunId="run_far" liveRunId={null} body={${JSON.stringify(far.body)}} testId="far" />
      </div>));
    window.__ready = true;`,
  }, { viewport: { width: 360, height: 800 } })

  const nearMessage = page.getByTestId("near")
  await nearMessage.getByTestId("codevalanche-agent-turn-activity").waitFor()
  assert.deepEqual(await page.evaluate(() => (window as unknown as { __fetches: string[] }).__fetches), [stepsPath("run_near")], "only the turn near the viewport asks, once")
  assert.equal(await page.getByTestId("far").getByTestId("plain").count(), 1, "the far turn keeps its plain answer until it comes near")

  // The turn's own order.
  const order = await nearMessage.getByTestId("codevalanche-agent-turn-activity").evaluate((root) =>
    [...root.querySelectorAll("[data-testid='piece'], [data-testid='codevalanche-agent-turn-activity-group'], [data-testid='codevalanche-agent-run-step'][data-step-kind='question']")]
      .map((node) => node.getAttribute("data-testid") === "piece"
        ? `text:${(node.textContent ?? "").trim().slice(0, 12)}`
        : node.getAttribute("data-group-family") ?? `question:${node.getAttribute("data-step-status")}`))
  assert.deepEqual(order, ["text:I will read ", "explore", "text:The test fai", "command", "question:done", "question:failed", "text:Done: the po"])
  const groups = nearMessage.getByTestId("codevalanche-agent-turn-activity-group")
  assert.equal((await groups.nth(0).getByTestId("codevalanche-agent-turn-activity-label").innerText()).trim(), "Read src/config.ts")
  assert.equal((await groups.nth(1).getByTestId("codevalanche-agent-turn-activity-label").innerText()).trim(), "Ran 3 commands")
  // Maintainer, 5 Dec 2026: a command that exited 1 answered the agent; no red "1 failed" on its row.
  assert.equal(await groups.nth(1).getByTestId("codevalanche-agent-turn-activity-failed").count(), 0)
  // 1.1.36, bug 7: the row hugs its words; its marks and chevron follow the label, not the column's far end.
  for (const index of [0, 1]) {
    const geometry = await groups.nth(index).evaluate((group) => {
      const row = group.querySelector("button[aria-expanded]")!.getBoundingClientRect()
      const label = group.querySelector("[data-testid='codevalanche-agent-turn-activity-label']")!.getBoundingClientRect()
      const chevron = [...group.querySelector("button[aria-expanded]")!.querySelectorAll("svg, [data-icon]")].at(-1)!.getBoundingClientRect()
      const mark = group.querySelector("[data-testid='codevalanche-agent-turn-activity-failed']")?.getBoundingClientRect()
      const gap = mark ? Math.max(mark.left - label.right, chevron.left - mark.right) : chevron.left - label.right
      return { rowWidth: row.width, column: group.getBoundingClientRect().width, gap, right: row.right - chevron.right }
    })
    assert.ok(geometry.gap <= 8, `adjacent row elements have at most one gap-2 (${JSON.stringify(geometry)})`)
    assert.ok(geometry.rowWidth < geometry.column - 40, `the row hugs its content (${JSON.stringify(geometry)})`)
    assert.ok(geometry.right <= 8, `nothing after the chevron (${JSON.stringify(geometry)})`)
  }
  assert.equal(await nearMessage.getByTestId("codevalanche-agent-run-step-output").count(), 0, "folded: no raw command or output on screen")
  assert.doesNotMatch(await nearMessage.innerText(), /npm test -- config/u, "the raw command waits inside the opened row")

  // A row opens to its steps; a step to its output.
  await groups.nth(1).locator("button[aria-expanded]").first().click()
  const commandRows = groups.nth(1).locator("[data-testid='codevalanche-agent-run-step'][data-step-kind='command']")
  assert.equal(await commandRows.count(), 3)
  assert.deepEqual(await commandRows.evaluateAll((nodes) => nodes.map((node) => node.getAttribute("data-step-status"))), ["failed", "done", "done"])
  // Its own row says the exit code, muted, never the red "Failed".
  assert.equal((await commandRows.first().getByTestId("codevalanche-agent-run-step-exit-code").innerText()).trim(), "Exit code 1")
  assert.doesNotMatch(await commandRows.first().innerText(), /Failed/u)
  await commandRows.first().locator("button[aria-expanded]").click()
  assert.match(await groups.nth(1).getByTestId("codevalanche-agent-run-step-output").first().innerText(), /Exit code 1/u)
  // A lone step opens straight to its output.
  await groups.nth(0).locator("button[aria-expanded]").first().click()
  assert.match(await groups.nth(0).getByTestId("codevalanche-agent-run-step-output").innerText(), /port: 3000/u)

  // The question keeps what was answered, and says when it was not.
  const answers = await nearMessage.getByTestId("codevalanche-agent-turn-question-answer").allInnerTexts()
  assert.deepEqual(answers.map((text) => text.trim()), ["You answered: Postgres", "Not answered"])
  const question = nearMessage.locator("[data-testid='codevalanche-agent-run-step'][data-step-kind='question']").first()
  await question.locator("button[aria-expanded]").click()
  // A question the agent left without words says so instead of showing an empty line.
  const unworded = nearMessage.locator("[data-testid='codevalanche-agent-run-step'][data-step-kind='question']").nth(1)
  await unworded.locator("button[aria-expanded]").click()
  assert.match(await unworded.getByTestId("codevalanche-agent-turn-question-detail").innerText(), /The agent asked a question without wording it\./u)
  await unworded.locator("button[aria-expanded]").click()
  const options = question.getByTestId("codevalanche-agent-turn-question-detail").locator("li")
  assert.deepEqual(await options.evaluateAll((nodes) => nodes.map((node) => `${node.getAttribute("data-chosen")}:${(node.textContent ?? "").replace("Chosen", "").trim()}`)), [
    "true:Postgres", "false:SQLite", "false:MySQL",
  ])

  // Nothing scrolls sideways at a phone's width, rows opened.
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
  assert.ok(overflow <= 0, `no horizontal page scroll at 360px (overflow ${overflow}px)`)

  // Scrolled to, the far turn asks too.
  await page.getByTestId("far").scrollIntoViewIfNeeded()
  await page.getByTestId("far").getByTestId("codevalanche-agent-turn-activity").waitFor()
  assert.deepEqual(await page.evaluate(() => (window as unknown as { __fetches: string[] }).__fetches), [stepsPath("run_near"), stepsPath("run_far")])
  assert.deepEqual(errors, [])
})

test("the gallery's Claude Code turn: its subagent is a row where it ran, opening to what it was asked", async (t) => {
  const events = buildResponseGalleryClaudeToolRunEvents({ root: PROJECT, endedAtMs: Date.parse("2026-10-13T09:00:00.000Z") })
  const runId = events[0]!.runId
  const routes = { [stepsPath(runId)]: { ok: true, steps: foldCodevalancheAgentRunSteps(events, { workspaceRoot: PROJECT }) } }
  const { page, errors } = await mountMotionRegression(t, {
    ...STUBS,
    entry: `${IMPORTS}
    ${ROUTE_STUB}
    window.__routeBodies = ${JSON.stringify(routes)};
    ${MESSAGE_COMPONENT}
    flushSync(() => createRoot(document.getElementById("root")).render(
      <div style={{ width: "640px" }}><Message finishedRunId=${JSON.stringify(runId)} liveRunId={null} body={${JSON.stringify(RESPONSE_GALLERY_TOOL_RUN_ANSWER)}} testId="gallery" /></div>));
    window.__ready = true;`,
  })
  const root = page.getByTestId("gallery").getByTestId("codevalanche-agent-turn-activity")
  await root.waitFor()
  const order = await root.evaluate((node) =>
    [...node.querySelectorAll("[data-testid='piece'], [data-testid='codevalanche-agent-run-message'], [data-testid='codevalanche-agent-turn-activity-group'], [data-testid='codevalanche-agent-run-step'][data-step-kind='subagent']")]
      .map((item) => item.getAttribute("data-testid") === "piece" ? "answer"
        : item.getAttribute("data-testid") === "codevalanche-agent-run-message" ? "words"
          : item.getAttribute("data-group-family") ?? "subagent"))
  assert.deepEqual(order, ["words", "explore", "command", "words", "subagent", "edit", "command", "answer"])
  const subagent = root.locator("[data-testid='codevalanche-agent-run-step'][data-step-kind='subagent']")
  assert.match(await subagent.innerText(), /Caută utilizările portului/u, "what it was asked, in its row")
  assert.equal(await subagent.getAttribute("data-step-status"), "done")
  assert.deepEqual(errors, [])
})

test("a failed turn keeps the journal's stopped step when old activity arrives during reconnect", async (t) => {
  const runId = "run_reconnected_failed"
  const run = journal(runId)
  run.toolUse("build", "Bash", { command: "npm run build" })
  const delayedEvents = [...run.events]
  run.push("run.failed", { error: { code: "fixture_failure", message: "The build ended." } })
  const steps = foldCodevalancheAgentRunSteps(run.events)
  assert.equal(steps.settled, true)
  assert.equal(steps.steps[0]?.status, "stopped")
  const { page, errors } = await mountMotionRegression(t, {
    ...STUBS,
    entry: `${IMPORTS}
      import { loadCodevalancheAgentRunSteps } from "@/app/studio/_components/codevalancheAgentRunStepsStore";
      ${MESSAGE_COMPONENT}
      const runId = ${JSON.stringify(runId)};
      window.__fetches = [];
      let release;
      window.fetch = (input) => {
        window.__fetches.push(String(input));
        return new Promise((resolve) => { release = resolve; });
      };
      window.__reconnect = async () => {
        for (const event of ${JSON.stringify(delayedEvents)}) acceptCodevalancheAgentRunStepsLiveEvent({ conversationKey: "w1:c1", event, workspaceRoot: ${JSON.stringify(PROJECT)} });
        const loading = loadCodevalancheAgentRunSteps(runId, { runOver: true });
        release(new Response(JSON.stringify({ ok: true, steps: ${JSON.stringify(steps)} })));
        await loading;
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      };
      flushSync(() => createRoot(document.getElementById("root")).render(
        <Message finishedRunId={runId} liveRunId={null} body="The build ended." testId="failed" />));
      window.__ready = true;`,
  })
  await page.waitForFunction(() => (window as unknown as { __fetches: string[] }).__fetches.length > 0)
  await page.evaluate(() => (window as unknown as { __reconnect: () => Promise<void> }).__reconnect())
  const answer = page.getByTestId("failed")
  const active = answer.locator('[data-step-status="running"], [data-group-status="running"]')
  const groups = answer.getByTestId("codevalanche-agent-turn-activity-group")
  assert.deepEqual([await active.count(), await groups.count()], [0, 1], "old tool progress must not animate a journal-settled turn")
  await groups.getByRole("button").click()
  assert.equal(await answer.getByTestId("codevalanche-agent-run-step").getAttribute("data-step-status"), "stopped")
  assert.deepEqual(await page.evaluate(() => (window as unknown as { __fetches: string[] }).__fetches), [stepsPath(runId)])
  assert.deepEqual(errors, [])
})

test("a running turn keeps its words in the conversation and its step rows in the list under the status line", async (t) => {
  const run = journal("run_live")
  run.text("msg_1", M1)
  run.toolUse("toolu_read", "Read", { file_path: `${PROJECT}\\src\\config.ts` })
  run.toolResult("toolu_read", "export const config = {}")
  run.toolUse("toolu_bash_1", "Bash", { command: "npm test", description: "Run the tests" })
  const { page, errors } = await mountMotionRegression(t, {
    ...STUBS,
    entry: `${IMPORTS}
    ${ROUTE_STUB}
    ${MESSAGE_COMPONENT}
    for (const event of ${JSON.stringify(run.events)}) acceptCodevalancheAgentRunStepsLiveEvent({ conversationKey: "w1:c1", event, workspaceRoot: ${JSON.stringify(PROJECT)} });
    const root = createRoot(document.getElementById("root"));
    window.__render = (withAnswer) => flushSync(() => root.render(
      <div style={{ width: "640px" }}>
        {withAnswer ? <Message finishedRunId={null} liveRunId="run_live" body={${JSON.stringify(`${M1}\n\nRunning`)}} testId="live" /> : null}
        <AgentRunStepsLiveSlot runLive projectionRunId="run_live" />
      </div>));
    window.__render(false);
    window.__ready = true;`,
  })
  await page.getByTestId("codevalanche-agent-run-steps-live").waitFor()
  await page.evaluate(() => (window as unknown as { __render: (withAnswer: boolean) => void }).__render(true))
  const live = page.getByTestId("live")
  await live.getByTestId("codevalanche-agent-turn-activity").waitFor()
  const order = await live.evaluate((node) =>
    [...node.querySelectorAll("[data-testid='piece'], [data-testid='codevalanche-agent-turn-activity-group'], [data-step-kind=command]")]
      .map((item) => item.getAttribute("data-testid") === "piece"
        ? `text:${(item.textContent ?? "").trim().slice(0, 7).trim()}:${item.getAttribute("data-tail")}`
        : `${item.getAttribute("data-group-family") ?? item.getAttribute("data-step-kind")}:${item.getAttribute("data-group-status") ?? item.getAttribute("data-step-status")}`))
  assert.deepEqual(order, ["text:I will:false", "text:Running:true"], "the words stay, the newest last and still arriving; the rows are not between them")
  assert.equal(await page.getByTestId("codevalanche-agent-run-steps-live").count(), 1, "the list under the status line keeps the rows")
  assert.deepEqual(await page.evaluate(() => (window as unknown as { __fetches: string[] }).__fetches), [], "a streamed run asks nothing")
  assert.deepEqual(errors, [])
})

test("a folded watched turn finds the next command, and a read in flight cannot undo Stop", async (t) => {
  const run = journal("watched")
  run.toolUse("read", "Read", { file_path: "config.ts" })
  run.toolResult("read", "ok")
  const first = foldCodevalancheAgentRunSteps(run.events)
  run.toolUse("build", "Bash", { command: "npm run build" })
  run.line({ format: "codevalanche.claude_command_tail.v1", toolUseId: "build", output: "compiling" })
  const active = foldCodevalancheAgentRunSteps(run.events)
  run.push("run.cancelled", {})
  const { page, errors } = await mountMotionRegression(t, {
    ...STUBS,
    entry: `${IMPORTS}
      import { readCodevalancheAgentRunSteps } from "@/app/studio/_components/codevalancheAgentRunStepsStore";
      const first = ${JSON.stringify(first)}, active = ${JSON.stringify(active)};
      const response = steps => new Response(JSON.stringify({ok:true, steps}));
      window.calls = 0;
      window.fetch = async () => {
        window.calls++;
        if (window.calls <= 2) return response(window.calls === 1 ? first : active);
        return new Promise(resolve => { window.reply = () => resolve(response(active)); });
      };
      window.stopRun = () => {
        for (const event of ${JSON.stringify(run.events)}) acceptCodevalancheAgentRunStepsLiveEvent({ conversationKey:"w:c", event });
      };
      window.snapshot = () => readCodevalancheAgentRunSteps("watched").snapshot;
      flushSync(() => createRoot(document.getElementById("root")).render(
        <AgentRunStepsLiveSlot runLive projectionRunId="watched" />));
      window.__ready = true;`,
  }, { fakeClock: true })
  await page.getByTestId("codevalanche-agent-run-steps-live").waitFor()
  assert.equal(await page.locator("[data-step-kind=command]").count(), 0)
  await page.clock.runFor(5100)
  const tail = page.getByTestId("codevalanche-agent-command-tail")
  assert.equal(await tail.innerText(), "compiling")
  await page.clock.runFor(5100)
  await page.evaluate(() => {
    const w = window as unknown as { stopRun(): void; reply(): void }
    w.stopRun()
    w.reply()
  })
  await page.clock.runFor(5500)
  assert.equal(await tail.count(), 0)
  assert.deepEqual(await page.evaluate(() => {
    const w = window as unknown as { calls: number; snapshot(): { settled: boolean } }
    return [w.calls, w.snapshot().settled]
  }), [3, true])
  assert.deepEqual(errors, [])
})

test("two foreground commands keep separate live tails and clocks until the turn is stopped", async (t) => {
  const run = journal("parallel")
  const lead = "I’m running the build and the tests."
  run.text("note", lead)
  run.toolUse("build", "Bash", { command: "npm run build", description: "Build the app" })
  run.toolUse("test", "PowerShell", { command: "npm test" })
  const tail = (toolUseId: string, output: string) => run.line({ format: "codevalanche.claude_command_tail.v1", toolUseId, output })
  tail("build", "Compiling modules\nBundling assets")
  tail("test", "8 suites passed\n12 suites passed")
  const { page, errors } = await mountMotionRegression(t, {
    stubsByModule: STUBS.stubsByModule,
    entry: `${IMPORTS}
      import { getSharedClock } from "@/lib/ui/sharedClock";
      import { rememberCodevalancheAgentRunStepsExpanded } from "@/app/studio/_components/CodevalancheAgentRunStepsHeader";
      ${MESSAGE_COMPONENT}
      window.accept = events => events.forEach(event => acceptCodevalancheAgentRunStepsLiveEvent({ conversationKey: "w:c", event, workspaceRoot: null }));
      window.subscribers = () => getSharedClock(1000).subscriberCount();
      // Plan in chat 2.2: the rows stand under the status line once it is opened.
      rememberCodevalancheAgentRunStepsExpanded("parallel", true);
      window.accept(${JSON.stringify(run.events)}.map((event, i) => ({ ...event, ts: new Date(Date.now() - 127000 + i * 1000).toISOString() })));
      flushSync(() => createRoot(document.getElementById("root")).render(
        <main style={{maxWidth: 520, padding: 16}}><Message finishedRunId={null} liveRunId="parallel" body={${JSON.stringify(lead)}} testId="turn" />
          <AgentRunStepsLiveSlot runLive projectionRunId="parallel" underStatusLine /></main>));
      window.__ready = true;`,
  }, { viewport: { width: 520, height: 320 }, fakeClock: true })
  const rows = page.locator("[data-step-kind=command]")
  const tails = rows.getByTestId("codevalanche-agent-command-tail")
  await tails.nth(1).waitFor()
  assert.deepEqual(await rows.getByTestId("codevalanche-agent-run-step-label").allTextContents(), ["npm run build", "npm test"])
  assert.equal(await rows.first().locator("button").evaluate(el => el.getBoundingClientRect().height), 32)
  assert.equal(await tails.first().evaluate(el => getComputedStyle(el).fontSize), "12px")
  const elapsed = rows.first().locator(".tabular-nums")
  const before = await elapsed.innerText()
  assert.match(before, /^2:\d\d$/)
  await page.clock.runFor(2000)
  assert.notEqual(await elapsed.innerText(), before, "a quiet command still ticks")
  const send = (events: CodevalancheAgentEvent[]) => page.evaluate(events => (window as unknown as { accept(e: CodevalancheAgentEvent[]): void }).accept(events), events)
  tail("build", "Compiling modules\nBundling assets\nWriting manifest")
  await send(run.events.slice(-1))
  await page.clock.runFor(200)
  assert.deepEqual(await tails.first().locator("span").allTextContents(), ["Compiling modules", "Bundling assets", "Writing manifest"])
  assert.deepEqual(await tails.nth(1).locator("span").allTextContents(), ["8 suites passed", "12 suites passed"])
  if (process.env.CODEVALANCHE_COMMAND_PROGRESS_SCREENSHOT) {
    await page.locator("main").screenshot({ path: process.env.CODEVALANCHE_COMMAND_PROGRESS_SCREENSHOT })
  }
  run.push("run.cancelled", {})
  tail("build", "late reply")
  await send(run.events.slice(-2))
  await page.clock.runFor(500)
  assert.equal(await tails.count(), 0)
  assert.equal(await page.evaluate(() => (window as unknown as { subscribers(): number }).subscribers()), 0)
  assert.deepEqual(errors, [])
})

test("plan in chat 2.10: a finished turn folds under its line, and 'Always expand activity' keeps it open", async (t) => {
  const done = finishedTurn("run_fold")
  const routes = { [stepsPath("run_fold")]: { ok: true, steps: foldCodevalancheAgentRunSteps(done.events, { workspaceRoot: PROJECT }) } }
  const { page, errors } = await mountMotionRegression(t, {
    ...STUBS,
    entry: `${IMPORTS}
    import { setCodevalancheTranscriptDensity } from "@/lib/ui/codevalancheTranscriptDensityPreference";
    ${ROUTE_STUB}
    window.__routeBodies = ${JSON.stringify(routes)};
    function Folded({ testId }) {
      const activity = useCodevalancheAgentTurnActivity({ finishedRunId: "run_fold", liveRunId: null, body: ${JSON.stringify(done.body)} });
      return (
        <article ref={activity.observeRef} data-testid={testId}>
          {activity.timeline ? (
            <AgentTurnActivity timeline={activity.timeline} runId={activity.runId} running={activity.running}
              finished={{ line: "Worked for 47s", steps: [], planOpen: false }}
              renderText={(piece) => <div data-testid="piece">{piece.text}</div>} />
          ) : <div data-testid="plain" />}
        </article>
      );
    }
    window.__density = setCodevalancheTranscriptDensity;
    flushSync(() => createRoot(document.getElementById("root")).render(<Folded testId="turn" />));
    window.__ready = true;`,
  })
  const turn = page.getByTestId("turn")
  await turn.getByTestId("codevalanche-agent-turn-activity").waitFor()
  const line = turn.getByTestId("studio-chat-message-run-duration")
  assert.equal(await line.getAttribute("aria-expanded"), "false")
  assert.equal(await turn.getByTestId("codevalanche-agent-turn-activity-group").count(), 0, "compact: the rows fold under the line")
  assert.equal(await turn.getByTestId("piece").count(), 1, "the final answer stands")
  await page.evaluate(() => (window as unknown as { __density(value: string): void }).__density("expanded"))
  await page.waitForFunction(() => document.querySelector("[data-turn-fold]")?.getAttribute("aria-expanded") === "true")
  assert.ok(await turn.getByTestId("codevalanche-agent-turn-activity-group").count() > 0, "expanded: the whole turn reads in order")
  assert.equal(await turn.getByTestId("piece").count(), 3)
  await line.click()
  assert.equal(await line.getAttribute("aria-expanded"), "false", "a click still folds it")
  assert.deepEqual(errors, [])
})

test("50 finished steps: one keyboard toggle reveals the full sequence and keeps decisions and exceptions visible", async (t) => {
  const run = journal("fifty")
  for (let i = 1; i <= 22; i++) {
    run.toolUse("read" + i, "Read", { file_path: PROJECT + "\\src\\config" + i + ".ts" })
    run.toolResult("read" + i, "export const port = 3000")
  }
  run.push("approval.requested", { approvalId: "check", nativeRequest: { commandPreview: "npm test" } })
  run.push("approval.granted", { approvalId: "check" })
  for (let i = 1; i <= 23; i++) {
    run.toolUse("check" + i, "Bash", { command: "npm test -- config" + i })
    run.toolResult("check" + i, i === 9 ? "Error: port in use" : "passed", i === 9)
  }
  run.push("user_question.requested", {
    requestId: "database", questions: [{ id: "db", prompt: "Database?", options: [{ id: "pg", label: "Postgres" }] }],
  })
  run.push("user_question.answered", { requestId: "database", answers: { db: { selectedOptionIds: ["pg"] } } })
  for (const name of ["config.ts", "config.test.ts"]) {
    run.toolUse(name, "Edit", { file_path: PROJECT + "\\src\\" + name, old_string: "3000", new_string: "4000" })
    run.toolResult(name, "updated")
  }
  run.toolUse("last", "Bash", { command: "npm run preview" })
  run.push("run.finished", { status: "finished" })
  const snapshot = foldCodevalancheAgentRunSteps(run.events, { workspaceRoot: PROJECT })
  assert.equal(snapshot.steps.length, 50)
  const { page, errors } = await mountMotionRegression(t, {
    ...STUBS,
    entry: `${IMPORTS}
    import { buildCodevalancheAgentTurnActivityTimeline, describeCodevalancheFinishedTurn } from "@/app/studio/_components/codevalancheAgentTurnActivityModel";
    import { beginCodevalancheStepSearchReveal } from "@/app/studio/_components/transcript/codevalancheStepSearchReveal";
    window.findStep = () => beginCodevalancheStepSearchReveal({
      runId: "fifty", stepId: ${JSON.stringify(snapshot.steps[0]!.id)}, query: "port", returnTo: null,
    });
    const timeline = buildCodevalancheAgentTurnActivityTimeline({ snapshot: ${JSON.stringify(snapshot)}, body: "The port is now 4000." });
    const finished = describeCodevalancheFinishedTurn({ durationLabel: "2m 10s", outcome: "succeeded", steps: null });
    flushSync(() => createRoot(document.getElementById("root")).render(
      <article style={{padding: 20, maxWidth: 720}}>
        <AgentTurnActivity timeline={timeline} runId="fifty" finished={finished}
          renderText={(piece) => <p data-testid="answer">{piece.text}</p>} />
      </article>));
    window.__ready = true;`,
  }, { viewport: { width: 720, height: 520 } })
  const line = page.locator("[data-turn-fold]")
  const rows = page.getByTestId("codevalanche-agent-run-step")
  const labels = () => rows.getByTestId("codevalanche-agent-run-step-label").allTextContents()
  assert.equal(await line.count(), 1)
  assert.match(await line.innerText(), /Detailed/u)
  assert.match(await line.innerText(), /22 files.*22 commands/u)
  assert.deepEqual(await labels(), ["npm test", "npm test -- config9", "Database?", "src/config.ts", "src/config.test.ts", "npm run preview"])
  assert.equal(await page.locator('[data-step-outcome="failed"]').count(), 1)
  assert.equal(await page.locator('[data-step-outcome="stopped"]').count(), 1)
  assert.match(await page.getByTestId("codevalanche-agent-turn-question-answer").innerText(), /Postgres/u)
  assert.equal(await page.getByTestId("answer").count(), 1)
  await line.press("Enter")
  assert.equal(await line.getAttribute("aria-expanded"), "true")
  assert.match(await line.innerText(), /Compact/u)
  assert.equal(await rows.count(), 50)
  assert.equal((await labels())[0], "src/config1.ts")
  assert.equal((await labels()).at(-1), "npm run preview")
  await line.press("Space")
  assert.equal(await line.getAttribute("aria-expanded"), "false")
  assert.equal(await rows.count(), 6)
  assert.equal(await line.evaluate((node) => node === document.activeElement), true)
  await page.setViewportSize({ width: 360, height: 520 })
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 360)
  await page.evaluate(() => (window as unknown as { findStep(): void }).findStep())
  await page.getByTestId("codevalanche-step-search-match").waitFor()
  assert.equal(await line.getAttribute("aria-expanded"), "true")
  await line.click()
  assert.equal(await line.getAttribute("aria-expanded"), "false", "the search releases the turn on request")
  assert.equal(await rows.count(), 6)
  assert.deepEqual(errors, [])
})

test("a background receipt without an end stays visible, with no empty toggle or false completion", async (t) => {
  const run = journal("background")
  run.toolUse("dev", "Bash", { command: "npm run dev", run_in_background: true })
  run.toolResult("dev", "Command running in background with ID: bash_7")
  run.push("run.finished", { status: "finished" })
  const snapshot = foldCodevalancheAgentRunSteps(run.events, { workspaceRoot: PROJECT })
  const { page, errors } = await mountMotionRegression(t, {
    ...STUBS,
    entry: `${IMPORTS}
    import { buildCodevalancheAgentTurnActivityTimeline } from "@/app/studio/_components/codevalancheAgentTurnActivityModel";
    const timeline = buildCodevalancheAgentTurnActivityTimeline({ snapshot: ${JSON.stringify(snapshot)}, body: "Preview." });
    flushSync(() => createRoot(document.getElementById("root")).render(
      <AgentTurnActivity timeline={timeline} runId="background" finished={{ line: "Worked for 3s", steps: [], planOpen: false }}
        renderText={(piece) => <p>{piece.text}</p>} />));
    window.__ready = true;`,
  })
  assert.equal(await page.locator("[data-turn-fold]").count(), 0)
  assert.match(await page.getByTestId("codevalanche-agent-run-step").innerText(), /Command may still be running/u)
  assert.deepEqual(errors, [])
})
