import { buildCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { codevalancheSharedSurfaceStandIns } from "../_helpers/codevalancheSharedSurfaceStandIns.mts"
import assert from "node:assert/strict"
import { existsSync, readFileSync } from "node:fs"
import { createRequire } from "node:module"
import path from "node:path"
import test from "node:test"
import { createElement, type ReactNode } from "react"
import { renderToStaticMarkup } from "react-dom/server"

import { chromium } from "@playwright/test"
import ts from "typescript"

import type { CodevalancheAgentEvent } from "../../lib/agent/codevalancheAgentPlatformKernel.ts"
import { encodeCodevalancheCodexSubagentThreadEvent } from "../../lib/agent/codevalancheAgentCodexSubagentThreadEvents.ts"
import { foldCodevalancheAgentRunSteps } from "../../lib/agent/codevalancheAgentRunSteps.ts"
import { foldCodevalancheAgentSubagentTranscript } from "../../lib/agent/codevalancheAgentSubagentTranscripts.ts"
import { createCodexSubagentThreadForwarder } from "../../lib/desktop/codexCliSubagentThreadForwarder.ts"
import { projectCodevalancheHarnessSemanticEvent } from "../../lib/desktop/codevalancheDesktopHarnessSemanticEvent.ts"
import { CODEVALANCHE_STUDIO_MESSAGES_EN } from "../../lib/localization/bundles/enStudio.ts"

/**
 * Lane ST, owner's top wish (25 Sep 2026): see what the agent did.
 *
 * Mounted in Chromium with the REAL steps disclosure and list
 * (CodevalancheAgentRunSteps.tsx), the REAL store, the REAL fold, the REAL
 * shell-command formatter and redaction, and the real English copy. Only the
 * network (the steps route), the icons and the spinner are stubbed. It proves:
 *  - a conversation opening with finished turns asks for NO step data;
 *  - opening one turn's steps asks once, for that run only, and shows its rows
 *    as a list with the command, the project-relative path, status and time;
 *  - a row opens to its last output lines; rows are reached with the keyboard;
 *  - closing and reopening does not ask again; a failed read offers Try again;
 *  - a running turn's list, folded from the streamed events, updates as steps
 *    arrive without asking the server, and the finished turn then shows its
 *    count and rows without a request.
 */

const ROOT = path.join(import.meta.dirname, "..", "..")
const PROJECT = "C:\\Users\\me\\projects\\vite-app"
const POWERSHELL = "\"C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe\" -Command"

function journal(runId: string) {
  let seq = 0
  const events: CodevalancheAgentEvent[] = []
  const push = (kind: CodevalancheAgentEvent["kind"], payload: unknown) => {
    seq += 1
    const event = { v: 1, runId, seq, ts: new Date(Date.parse("2026-09-25T20:00:00.000Z") + seq * 1500).toISOString(), kind, payloadV: 1, payload } as CodevalancheAgentEvent
    events.push(event)
    return event
  }
  const codex = (method: string, params: Record<string, unknown>) => push("evidence.added", {
    toolCallId: "tc", capabilityId: "external_agent.run", providerId: "external-agent", kind: "stream_json",
    content: JSON.stringify(projectCodevalancheHarnessSemanticEvent({ harnessId: "codex", raw: { type: method, ...params } })),
  })
  push("run.started", { actor: { id: "u", kind: "local_user" }, workspace: { id: "w1", rootRef: `local:${PROJECT}` } })
  return { events, push, codex }
}

function command(id: string, text: string, extra: Record<string, unknown> = {}) {
  return { type: "commandExecution", id, command: text, cwd: PROJECT, status: "inProgress", commandActions: [], aggregatedOutput: null, exitCode: null, durationMs: null, ...extra }
}

/** The 2 min 47 s Vite turn, as the server folds it for the steps route. */
function viteTurnSnapshot() {
  const run = journal("run_A")
  run.codex("item/completed", { item: command("c1", `${POWERSHELL} 'npm create vite@latest . -- --template react-ts'`, { status: "completed", exitCode: 0, durationMs: 9_400, aggregatedOutput: "Scaffolding project in .\nDone.\n" }), threadId: "t", turnId: "u" })
  run.codex("item/completed", { item: command("c2", `${POWERSHELL} 'npm install'`, { status: "completed", exitCode: 0, durationMs: 41_000, aggregatedOutput: Array.from({ length: 60 }, (_, index) => `npm http fetch GET 200 package-${index}`).concat(["added 212 packages in 41s"]).join("\n") }), threadId: "t", turnId: "u" })
  run.codex("item/completed", { item: { type: "fileChange", id: "f1", status: "completed", changes: [{ path: `${PROJECT}\\src\\App.tsx`, kind: { type: "update", move_path: null }, diff: "@@ -1 +1 @@\n-export default App\n+export default TodoApp\n" }] }, threadId: "t", turnId: "u" })
  run.codex("item/completed", { item: command("c3", `${POWERSHELL} 'npm run build'`, { status: "failed", exitCode: 2, durationMs: 3_200, aggregatedOutput: "src/App.tsx(4,7): error TS2304: Cannot find name 'useStat'.\n" }), threadId: "t", turnId: "u" })
  run.push("run.finished", {})
  return foldCodevalancheAgentRunSteps(run.events)
}

test("mounted: restored Codex steps distinguish a cancelled turn from a confirmed command exit", async (t) => {
  const run = journal("run_stop")
  run.codex("item/completed", { item: command("done", "echo done", { status: "completed", exitCode: 0 }) })
  run.codex("item/started", { item: command("open", "Write-Output sample") })
  run.push("run.cancelled", { reason: "user" })
  const steps = foldCodevalancheAgentRunSteps(run.events)
  assert.deepEqual(steps.steps.map(step => step.status), ["done", "stopped"])
  const browser = await chromium.launch({ headless: true, args: ["--disable-gpu"] })
  t.after(() => browser.close())
  const page = await browser.newPage()
  await page.setContent('<div id="root"></div>')
  await page.addScriptTag({ content: await buildBundle() })
  await page.evaluate(body => {
    globalThis.__stepsHarness.respond("run_stop", body)
    globalThis.__stepsHarness.render({ finished: [{ runId: "run_stop", summary: "Stopped by you after 19s" }], live: null })
  }, { ok: true, runId: "run_stop", steps })
  const toggle = page.getByTestId("codevalanche-agent-run-steps-toggle")
  await toggle.click()
  for (let view = 0; view < 2; view++) {
    const rows = page.getByTestId("codevalanche-agent-run-step")
    await rows.nth(1).waitFor()
    assert.equal(await rows.first().locator('[data-status="done"]').count(), 1)
    assert.doesNotMatch(await rows.first().innerText(), /may still be running/i)
    assert.match(await rows.nth(1).innerText(), /Command may still be running/)
    assert.doesNotMatch(await rows.nth(1).innerText(), /Stopped|Canceled/)
    if (view === 0) { await toggle.click(); await toggle.click() }
  }
})

// Recorded from Codex 0.179.0: its agent tools encrypt the task, and the report is only in the agent's own thread.
test("mounted: a Codex helper agent's row opens to what it reported, live and from history", async (t) => {
  const recorded = JSON.parse(readFileSync(path.join(ROOT, "tests/fixtures/fn3-agent-runtime/codex-v2-agent.json"), "utf8")) as {
    notifications: { method: string; params: { threadId: string; item?: unknown } }[]
  }
  const run = journal("run_helper")
  const forwarder = createCodexSubagentThreadForwarder({
    emit: (event) => run.push("evidence.added", { toolCallId: "tc", capabilityId: "external_agent.run", providerId: "external-agent", kind: "stream_json", content: encodeCodevalancheCodexSubagentThreadEvent(event) }),
  })
  for (const { method, params } of recorded.notifications) {
    if (params.threadId !== "root") { forwarder.forward(method, params, params.threadId); continue }
    if (params.item) run.codex(method, params)
    forwarder.observeRoot(method, params)
  }
  run.push("run.finished", {})
  const browser = await chromium.launch({ headless: true, args: ["--disable-gpu"] })
  t.after(() => browser.close())
  for (const source of ["live", "history"]) {
    const page = await browser.newPage()
    await page.setContent('<div id="root"></div>')
    await page.addScriptTag({ content: await buildBundle() })
    if (source === "live") await page.evaluate(events => globalThis.__stepsHarness.accept(events), run.events)
    else await page.evaluate(body => globalThis.__stepsHarness.respond("run_helper", body), {
      ok: true, runId: "run_helper", steps: foldCodevalancheAgentRunSteps(run.events),
      transcript: foldCodevalancheAgentSubagentTranscript(run.events, "child"),
    })
    await page.evaluate(() => globalThis.__stepsHarness.render({ finished: [{ runId: "run_helper", summary: "Worked for 20s" }], live: null }))
    await page.getByTestId("codevalanche-agent-run-steps-toggle").click()
    const row = page.locator("[data-step-kind='subagent']")
    await row.waitFor()
    assert.match(await row.innerText(), /card73/u)
    assert.equal(await row.locator("button[data-step-row]").count(), 1, `${source}: the row can be opened`)
    await row.locator("button[data-step-row]").click()
    const detail = row.getByTestId("codevalanche-agent-run-subagent-detail")
    await detail.waitFor({ timeout: 5_000 })
    assert.match(await detail.innerText(), /second result failed/u, source)
  }
})

test("mounted: finished turns ask for nothing until one is opened, then show its steps", async (t) => {
  const browser = await chromium.launch({ headless: true, args: ["--disable-gpu"] })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 1100, height: 900 } })
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  await page.setContent("<div id=\"root\"></div>")
  await page.addScriptTag({ content: await buildBundle() })
  const calls = () => page.evaluate(() => [...globalThis.__stepsHarness.calls])
  const snapshotA = viteTurnSnapshot()
  await page.evaluate((body) => globalThis.__stepsHarness.respond("run_A", body), { ok: true, runId: "run_A", steps: snapshotA })

  // 1. The conversation opens: each finished turn on screen asks ONCE whether
  // it has steps (9 Nov 2026, ui-1141: only a turn with steps gets a chevron).
  // run_B answers "no steps", run_C's read fails.
  await page.evaluate((body) => globalThis.__stepsHarness.respond("run_B", body), { ok: true, runId: "run_B", steps: { ...viteTurnSnapshot(), runId: "run_B", steps: [], narration: [], totalStepCount: 0 } })
  await page.evaluate(() => globalThis.__stepsHarness.render({
    finished: [
      { runId: "run_A", summary: "Worked for 2m 47s" },
      { runId: "run_B", summary: "Worked for 12s" },
      { runId: "run_C", summary: "Failed after 3s" },
    ],
    live: null,
  }))
  const toggles = page.getByTestId("codevalanche-agent-run-steps-toggle")
  await toggles.first().waitFor()
  await page.waitForTimeout(250)
  assert.equal(await toggles.count(), 1, "only the turn with steps can be opened")
  assert.deepEqual((await calls()).sort(), ["run_A", "run_B", "run_C"].map((id) => `/api/codevalanche-desktop/agent/runs/${id}/steps`))
  assert.equal(await toggles.first().getAttribute("aria-expanded"), "false")
  const lines = page.getByTestId("studio-chat-message-run-duration")
  assert.equal((await lines.nth(1).innerText()).trim(), "Worked for 12s", "a turn with no steps is plain text")
  assert.equal((await lines.nth(2).innerText()).trim(), "Failed after 3s")
  assert.equal(await lines.nth(1).locator("[data-icon=ChevronRight]").count(), 0, "no chevron on a turn that recorded no steps")
  assert.equal(await lines.nth(2).locator("[data-icon=ChevronRight]").count(), 0, "nor on one whose steps are not known")

  // 2. The turn with steps opens at once: no second request.
  await toggles.first().click()
  const list = page.getByRole("list", { name: "Steps the agent took" })
  await list.waitFor()
  assert.equal((await calls()).length, 3)
  assert.equal(await toggles.first().getAttribute("aria-expanded"), "true")
  // 11 Oct 2026 ("like Claude desktop"): what the steps did, not how many there were.
  assert.match((await toggles.first().textContent()) ?? "", /Worked for 2m 47s·Ran 3 commands and edited 1 file/u, "what the steps did joins the summary once it is known")
  assert.equal(await toggles.first().getByTestId("codevalanche-agent-run-steps-summary").getAttribute("title"), "Ran 3 commands and edited 1 file")
  const rows = list.getByTestId("codevalanche-agent-run-step")
  assert.equal(await rows.count(), 4)
  const labels = await list.getByTestId("codevalanche-agent-run-step-label").allTextContents()
  assert.deepEqual(labels, [
    "npm create vite@latest . -- --template react-ts",
    "npm install",
    "src/App.tsx",
    "npm run build",
  ], "the commands as the agent meant them, the file relative to the project")
  assert.deepEqual(await rows.evaluateAll((items) => items.map((item) => item.getAttribute("data-step-status"))), ["done", "done", "done", "failed"])
  const failedText = (await rows.nth(3).textContent()) ?? ""
  assert.match(failedText, /Exit code 2/u)
  assert.match(failedText, /3s$/u, "the transcript's own duration words")
  assert.match((await rows.nth(1).textContent()) ?? "", /Command/u, "the kind is named for screen readers")

  // 3. A row opens to its last output lines, bounded.
  const install = rows.nth(1).getByRole("button")
  assert.equal(await install.getAttribute("aria-expanded"), "false")
  await install.click()
  assert.equal(await install.getAttribute("aria-expanded"), "true")
  const output = rows.nth(1).getByTestId("codevalanche-agent-run-step-output")
  const outputLines = ((await output.textContent()) ?? "").split("\n")
  assert.equal(outputLines.length, 40)
  assert.equal(outputLines.at(-1), "added 212 packages in 41s")
  assert.match((await rows.nth(1).textContent()) ?? "", /Lines not shown: 21/u)

  // 4. Keyboard: arrows move between the rows that open.
  await rows.nth(0).getByRole("button").focus()
  await page.keyboard.press("ArrowDown")
  assert.equal(await page.evaluate(() => document.activeElement?.closest("li")?.getAttribute("data-step-kind")), "command")
  assert.match(await page.evaluate(() => document.activeElement?.textContent ?? ""), /npm install/u)
  await page.keyboard.press("End")
  assert.match(await page.evaluate(() => document.activeElement?.textContent ?? ""), /npm run build/u)
  await page.keyboard.press("Enter")
  await rows.nth(3).getByTestId("codevalanche-agent-run-step-output").waitFor()
  assert.match((await rows.nth(3).getByTestId("codevalanche-agent-run-step-output").textContent()) ?? "", /Cannot find name 'useStat'/u)

  // 5. Closing and reopening does not ask again.
  await toggles.first().click()
  assert.equal(await toggles.first().getAttribute("aria-expanded"), "false")
  await toggles.first().click()
  await list.waitFor()
  assert.equal((await calls()).length, 3)

  // 6. A failed read is retried quietly; it never becomes an empty list with
  // "Try again". When the retry finds steps, the chevron appears.
  assert.equal(await page.getByText("The steps could not be loaded.").count(), 0)
  assert.equal(await page.getByRole("button", { name: "Try again" }).count(), 0)
  assert.equal(await page.getByText("No steps were recorded for this turn.").count(), 0)
  await page.evaluate((body) => globalThis.__stepsHarness.respond("run_C", body), { ok: true, runId: "run_C", steps: { ...viteTurnSnapshot(), runId: "run_C" } })
  await page.waitForFunction(() => globalThis.__stepsHarness.calls.filter((url) => url.includes("/run_C/")).length >= 2, null, { timeout: 5_000 })
  await toggles.nth(1).waitFor()
  assert.equal(await toggles.count(), 2, "run_C can be opened once its steps were read")
  assert.equal(await toggles.nth(1).locator("xpath=ancestor::*[@data-testid='studio-chat-message-run-duration']").innerText().then((text) => text.startsWith("Failed after 3s")), true)
  assert.equal(await lines.nth(1).getByTestId("codevalanche-agent-run-steps-toggle").count(), 0, "run_B stays plain text")
  assert.deepEqual(errors, [])
})

test("mounted: a running turn's steps follow the stream under the status line, with no request", async (t) => {
  const browser = await chromium.launch({ headless: true, args: ["--disable-gpu"] })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 1100, height: 900 } })
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  await page.setContent("<div id=\"root\"></div>")
  await page.addScriptTag({ content: await buildBundle() })
  const calls = () => page.evaluate(() => [...globalThis.__stepsHarness.calls])
  const render = (live: { runLive: boolean; projectionRunId: string | null } | null, finished: Array<{ runId: string; summary: string }> = []) =>
    page.evaluate((state) => globalThis.__stepsHarness.render(state), { finished, live })

  const run = journal("run_L")
  await render({ runLive: true, projectionRunId: null })
  // Nothing streamed yet: nothing to open, nothing asked.
  await page.waitForTimeout(200)
  assert.equal(await page.getByTestId("codevalanche-agent-run-steps-live").count(), 0)

  const first = [
    ...run.events,
    run.codex("item/started", { item: command("c1", `${POWERSHELL} 'npm install'`), threadId: "t", turnId: "u" }),
    run.codex("item/commandExecution/outputDelta", { threadId: "t", turnId: "u", itemId: "c1", delta: "resolving dependencies\n" }),
  ]
  await page.evaluate((events) => globalThis.__stepsHarness.accept(events), first)
  await render({ runLive: true, projectionRunId: "run_L" })
  const liveToggle = page.getByTestId("codevalanche-agent-run-steps-live").getByTestId("codevalanche-agent-run-steps-toggle")
  await liveToggle.waitFor()
  assert.equal((await liveToggle.textContent())?.trim(), "Ran 1 command")
  // Owner, 11 Oct 2026 ("like Claude desktop"), reversing 9 Oct: a running
  // turn's steps start FOLDED under a header that says what they did; the
  // header opens them as quiet rows with no box around them.
  assert.equal(await liveToggle.getAttribute("aria-expanded"), "false", "folded until asked")
  const list = page.getByRole("list", { name: "Steps the agent took" })
  assert.equal(await list.count(), 0)
  const tail = page.getByTestId("codevalanche-agent-command-tail")
  assert.equal(await tail.innerText(), "resolving dependencies")
  await page.evaluate(events => globalThis.__stepsHarness.accept(events), [
    run.codex("item/commandExecution/outputDelta", { threadId: "t", turnId: "u", itemId: "c1", delta: "1\n2\n3\n4\n5\n" }),
  ])
  await page.waitForFunction(() => document.querySelector('[data-testid="codevalanche-agent-command-tail"]')?.lastElementChild?.textContent === "5")
  assert.deepEqual(await tail.locator("span").allTextContents(), ["2", "3", "4", "5"])
  await liveToggle.click()
  await list.waitFor()
  const rows = list.getByTestId("codevalanche-agent-run-step")
  assert.equal(await rows.count(), 1)
  assert.equal(await tail.count(), 1, "opening history keeps one live preview")
  assert.equal(await rows.first().getAttribute("data-step-status"), "running")
  const boxed = await page.getByTestId("codevalanche-agent-run-steps-live").evaluate((root) =>
    [...root.querySelectorAll("*")].filter((node) => /(?:^|\s)border(?:\s|$)/u.test(node.getAttribute("class") ?? "")).length)
  assert.equal(boxed, 0, "no bordered box around the rows")
  // The kind is a visible, muted word before what it acted on ("Command npm install").
  const kind = rows.first().getByTestId("codevalanche-agent-run-step-kind")
  assert.equal((await kind.textContent())?.trim(), "Command")
  assert.ok(await kind.isVisible())
  assert.match(await rows.first().getByTestId("codevalanche-agent-run-step-label").getAttribute("class") ?? "", /\bfont-mono\b/u, "a command reads as code")

  // More steps arrive: the open list follows.
  await page.evaluate((events) => globalThis.__stepsHarness.accept(events), [
    run.codex("item/completed", { item: command("c1", `${POWERSHELL} 'npm install'`, { status: "completed", exitCode: 0, durationMs: 41_000, aggregatedOutput: "added 212 packages\n" }), threadId: "t", turnId: "u" }),
    run.codex("item/started", { item: { type: "fileChange", id: "f1", status: "inProgress", changes: [{ path: `${PROJECT}\\src\\App.tsx`, kind: { type: "add" }, diff: "+export default App\n" }] }, threadId: "t", turnId: "u" }),
  ])
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="codevalanche-agent-run-step"]').length === 2)
  // Astra's Linux audit, 17 Dec 2026: a change Codex has not applied yet (it
  // may be waiting for approval) is not "created"; it is once Codex says so.
  assert.equal((await liveToggle.textContent())?.trim(), "Ran 1 command and wants to change 1 file")
  assert.equal(await liveToggle.getAttribute("aria-expanded"), "true", "an opened group stays open while the run streams")
  assert.deepEqual(await list.getByTestId("codevalanche-agent-run-step-label").allTextContents(), ["npm install", "src/App.tsx"])
  assert.equal(await rows.first().getAttribute("data-step-status"), "done")
  assert.match((await rows.nth(1).textContent()) ?? "", /File change/u)
  assert.doesNotMatch((await rows.nth(1).textContent()) ?? "", /Created/u)
  assert.doesNotMatch(await rows.nth(1).getByTestId("codevalanche-agent-run-step-label").getAttribute("class") ?? "", /\bfont-mono\b/u,
    "a path reads as words; only a command reads as code")
  // The header still folds the rows away, and opens them again.
  await liveToggle.click()
  assert.equal(await liveToggle.getAttribute("aria-expanded"), "false")
  assert.equal(await list.count(), 0)
  await liveToggle.click()
  await list.waitFor()

  // The run ends: the finished turn shows its count and rows at once, unasked.
  await page.evaluate((events) => globalThis.__stepsHarness.accept(events), [
    run.codex("item/completed", { item: { type: "fileChange", id: "f1", status: "completed", changes: [{ path: `${PROJECT}\\src\\App.tsx`, kind: { type: "add" }, diff: "+export default App\n" }] }, threadId: "t", turnId: "u" }),
    run.push("run.finished", {}),
  ])
  await render(null, [{ runId: "run_L", summary: "Worked for 47s" }])
  const history = page.getByTestId("studio-chat-message-run-duration")
  const finished = history.getByTestId("codevalanche-agent-run-steps-toggle")
  await finished.waitFor()
  assert.match((await finished.textContent()) ?? "", /Worked for 47s·Ran 1 command and created 1 file/u)
  // Opened while it ran, it is still open now that the turn ended.
  assert.equal(await finished.getAttribute("aria-expanded"), "true")
  await history.getByRole("list", { name: "Steps the agent took" }).waitFor()
  assert.match(await history.getByTestId("codevalanche-agent-run-step").nth(1).textContent() ?? "", /Created file/u, "applied, the change says what it did")
  assert.deepEqual(await calls(), [], "a turn this session streamed is never asked for")
  assert.deepEqual(errors, [])
})

test("mounted: late steps from a previous run stay out of the native active run", async (t) => {
  const browser = await chromium.launch({ headless: true, args: ["--disable-gpu"] })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 1100, height: 900 } })
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  await page.setContent("<div id=\"root\"></div>")
  await page.addScriptTag({ content: await buildBundle() })

  const old = journal("run_A")
  const current = journal("run_B")
  old.codex("item/started", { item: command("old-1", "echo old-initial"), threadId: "t", turnId: "old" })
  current.codex("item/started", { item: command("current-1", "echo native-current"), threadId: "t", turnId: "current" })

  const live = page.getByTestId("codevalanche-agent-run-steps-live")
  const toggle = live.getByTestId("codevalanche-agent-run-steps-toggle")
  const labels = live.getByTestId("codevalanche-agent-run-step-label")
  const show = async (projectionRunId: string, events: CodevalancheAgentEvent[]) => {
    await page.evaluate(({ projectionRunId, events }) => {
      globalThis.__stepsHarness.accept(events)
      globalThis.__stepsHarness.render({ finished: [], live: { runLive: true, projectionRunId } })
    }, { projectionRunId, events })
  }
  await show("run_A", old.events)
  await toggle.click()
  await labels.getByText("echo old-initial", { exact: true }).waitFor()
  await show("run_B", current.events)
  await live.locator('[data-testid="codevalanche-agent-run-steps-toggle"][aria-expanded="false"]').click()
  await labels.getByText("echo native-current", { exact: true }).waitFor()

  const late = old.codex("item/started", { item: command("old-2", "echo old-late"), threadId: "t", turnId: "old" })
  await page.evaluate(event => globalThis.__stepsHarness.acceptSync([event]), late)
  assert.deepEqual(await page.evaluate(() => [...globalThis.__stepsHarness.calls]), [], "late activity does not read the previous run")
  assert.deepEqual(await labels.allTextContents(), ["echo native-current"], "the native active run owns the visible steps")

  await page.evaluate(event => {
    globalThis.__stepsHarness.accept([event])
    globalThis.__stepsHarness.render({
      finished: [{ runId: "run_A", summary: "Worked for 3s" }],
      live: { runLive: true, projectionRunId: "run_B" },
    })
  }, old.push("run.finished", {}))
  const historical = page.getByTestId("studio-chat-message-run-duration")
  const historyLabels = historical.getByTestId("codevalanche-agent-run-step-label")
  await historyLabels.getByText("echo old-late", { exact: true }).waitFor()
  assert.deepEqual(await historyLabels.allTextContents(), ["echo old-initial", "echo old-late"])
  assert.deepEqual(await labels.allTextContents(), ["echo native-current"])
  assert.deepEqual(await page.evaluate(() => [...globalThis.__stepsHarness.calls]), [])
  assert.deepEqual(errors, [])
})

// Lot D · D2 (Q72): the installed 0.2.7820 read "Worked for 5s · 0 steps".
test("mounted: a finished turn that took no steps reads 'Worked for 5s', never '· 0 steps'", async (t) => {
  const browser = await chromium.launch({ headless: true, args: ["--disable-gpu"] })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 1100, height: 900 } })
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  await page.setContent("<div id=\"root\"></div>")
  await page.addScriptTag({ content: await buildBundle() })
  // A turn this session streamed: it started, answered, and ended with no step.
  const run = journal("run_Q72")
  const finished = run.push("run.finished", {})
  await page.evaluate((events) => globalThis.__stepsHarness.accept(events), [...run.events.filter((event) => event !== finished), finished])
  await page.evaluate(() => globalThis.__stepsHarness.render({ finished: [{ runId: "run_Q72", summary: "Worked for 5s" }], live: null }))
  // 9 Nov 2026 (ui-1141): and nothing to open -- plain text, no chevron, no expander.
  const line = page.getByTestId("studio-chat-message-run-duration")
  await line.waitFor()
  assert.equal((await line.innerText()).trim(), "Worked for 5s", "no count is printed for a turn that took no steps")
  assert.equal(await page.getByTestId("codevalanche-agent-run-steps-toggle").count(), 0)
  assert.equal(await line.locator("[data-icon=ChevronRight]").count(), 0)
  assert.equal(await page.getByTestId("codevalanche-agent-run-steps-region").count(), 0)
  assert.deepEqual(await page.evaluate(() => [...globalThis.__stepsHarness.calls]), [], "a turn this session streamed is never asked for")
  assert.deepEqual(errors, [])
})

// 4 Oct 2026: Codex's automatic reviewer denied every command of the owner's
// local-model run; the rows read only "Failed" and the reason was nowhere.
test("mounted: a command Codex's automatic reviewer denied says why under its row; the reviewer's warning is a line of the list, running and finished", async (t) => {
  const browser = await chromium.launch({ headless: true, args: ["--disable-gpu"] })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 1100, height: 900 } })
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  await page.setContent("<div id=\"root\"></div>")
  await page.addScriptTag({ content: await buildBundle() })
  const render = (live: { runLive: boolean; projectionRunId: string | null } | null, finished: Array<{ runId: string; summary: string }> = []) =>
    page.evaluate((state) => globalThis.__stepsHarness.render(state), { finished, live })
  const failure = "Automatic approval review failed: unexpected status 404 Not Found: model not found: codex-auto-review, url: http://127.0.0.1:11540/v1/responses"
  const listCommand = `${POWERSHELL} 'Get-ChildItem -Force'`

  const run = journal("run_R")
  await page.evaluate((events) => globalThis.__stepsHarness.accept(events), [
    ...run.events,
    run.codex("item/started", { item: command("call_ls", listCommand), threadId: "t", turnId: "u" }),
    run.codex("guardianWarning", { threadId: "t", message: failure }),
    run.codex("item/autoApprovalReview/completed", {
      threadId: "t", turnId: "u", reviewId: "r1", targetItemId: "call_ls", decisionSource: "agent",
      review: { status: "denied", riskLevel: null, userAuthorization: null, rationale: failure },
      action: { type: "command", source: "unifiedExec", command: listCommand, cwd: PROJECT },
    }),
    run.codex("item/completed", { item: command("call_ls", listCommand, { status: "declined" }), threadId: "t", turnId: "u" }),
  ])
  await render({ runLive: true, projectionRunId: "run_R" })
  const liveToggle = page.getByTestId("codevalanche-agent-run-steps-live").getByTestId("codevalanche-agent-run-steps-toggle")
  await liveToggle.waitFor()
  // 11 Oct 2026: folded until asked, like Claude desktop.
  assert.equal(await liveToggle.getAttribute("aria-expanded"), "false")
  await liveToggle.click()
  const list = page.getByRole("list", { name: "Steps the agent took" })
  await list.waitFor()
  const row = list.getByTestId("codevalanche-agent-run-step")
  assert.equal(await row.count(), 1)
  assert.equal(await row.getAttribute("data-step-status"), "failed")
  assert.match((await row.textContent()) ?? "", /Denied/u, "the row names the denial, not a bare 'Failed'")
  assert.equal(
    (await row.getByTestId("codevalanche-agent-run-step-review").textContent())?.trim(),
    `Denied by Codex's automatic reviewer: ${failure}`,
    "the reviewer's own reason, visible without opening anything",
  )
  assert.equal(
    (await list.getByTestId("codevalanche-agent-run-warning").textContent())?.trim(),
    `Warning${failure}`,
    "the harness's warning is shown in the running turn's list (named for screen readers)",
  )

  await page.evaluate((events) => globalThis.__stepsHarness.accept(events), [run.push("run.finished", {})])
  await render(null, [{ runId: "run_R", summary: "Worked for 9s" }])
  const history = page.getByTestId("studio-chat-message-run-duration")
  const finished = history.getByTestId("codevalanche-agent-run-steps-toggle")
  await finished.waitFor()
  assert.equal(await finished.getAttribute("aria-expanded"), "true", "opened while it ran, still open")
  const finishedList = history.getByRole("list", { name: "Steps the agent took" })
  await finishedList.waitFor()
  assert.match((await finishedList.getByTestId("codevalanche-agent-run-step-review").textContent()) ?? "", /^Denied by Codex's automatic reviewer: Automatic approval review failed/u)
  assert.equal(await finishedList.getByTestId("codevalanche-agent-run-warning").count(), 1)
  assert.deepEqual(errors, [])
})

test("S1 control: real model-produced command output and diff keep literal-aware code bytes through mounted RunSteps", async (t) => {
  const code = [
    'PASSWORD=hunter2 (rejected by server)', 'TOKEN=abc123xyz - expired',
    'SECRET=user.s3cr3tvalue', 'TOKEN=getToken(); PASSWORD = password;',
  ]
  const run = journal("run_code_control")
  run.codex("item/completed", { item: command("code_output", "cat fixture.txt", { status: "completed", exitCode: 0, aggregatedOutput: code.join("\n") }), threadId: "t", turnId: "u" })
  // The terminal's separate existing rule still masks *_KEY/*_TOKEN assignments; these controls were byte-identical before AC3.
  const diff = "@@ -1 +1 @@\n-TOKEN=getToken();\n+PASSWORD = password;\n"
  run.codex("item/completed", { item: { type: "fileChange", id: "code_diff", status: "completed", changes: [{ path: `${PROJECT}\\src\\fixture.txt`, kind: { type: "update", move_path: null }, diff }] }, threadId: "t", turnId: "u" })
  run.push("run.finished", {})
  const snapshot = foldCodevalancheAgentRunSteps(run.events)
  assert.deepEqual(snapshot.steps[0]!.output?.lines, code)
  assert.deepEqual(snapshot.steps[1]!.output?.lines, diff.trimEnd().split("\n"))
  const browser = await chromium.launch({ headless: true, args: ["--disable-gpu"] })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 900, height: 850 } })
  await page.setContent('<div id="root"></div>')
  await page.addScriptTag({ content: await buildBundle() })
  await page.evaluate(body => globalThis.__stepsHarness.respond("run_code_control", body), { ok: true, runId: "run_code_control", steps: snapshot })
  await page.evaluate(() => globalThis.__stepsHarness.render({ live: null, finished: [{ runId: "run_code_control", summary: "Worked for 9s" }] }))
  await page.getByTestId("codevalanche-agent-run-steps-toggle").click()
  const rows = page.getByTestId("codevalanche-agent-run-step")
  await rows.first().waitFor()
  for (let index = 0; index < 2; index++) await rows.nth(index).getByRole("button").click()
  const text = await page.getByRole("list", { name: "Steps the agent took" }).textContent() ?? ""
  for (const line of [...code, ...diff.trimEnd().split("\n")]) assert.ok(text.includes(line), line)
})

test("mounted: Codex's recovery warning shows the backup location and redacts secrets in live and finished steps", async (t) => {
  const browser = await chromium.launch({ headless: true, args: ["--disable-gpu"] })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 390, height: 850 } })
  await page.setContent('<div id="root"></div>')
  await page.addScriptTag({ content: await buildBundle() })
  const run = journal("run_recovery")
  await page.evaluate(events => globalThis.__stepsHarness.accept(events), [
    ...run.events,
    run.codex("configWarning", {
      summary: "Codex recovered its local state database.",
      details: "The original database was backed up to C:\\fixture\\state.sqlite.backup. api_key=sk-proj-abcdefghijklmnopqrstuvwxyz0123456789",
      path: null, range: null,
    }),
    run.codex("guardianWarning", { threadId: "t", message: "Automatic approval review approved (risk: low): allowed." }),
    run.codex("item/completed", { item: command("after_recovery", "npm test", { status: "completed", exitCode: 0 }), threadId: "t", turnId: "u" }),
  ])
  await page.evaluate(() => globalThis.__stepsHarness.render({ live: { runLive: true, projectionRunId: "run_recovery" }, finished: [] }))
  // 11 Oct 2026: the running list is folded until asked.
  await page.getByTestId("codevalanche-agent-run-steps-toggle").click()
  const warning = page.getByTestId("codevalanche-agent-run-warning")
  await warning.waitFor()
  assert.equal(await warning.count(), 1, "the approval adds no warning")
  assert.match(await warning.textContent() ?? "", /Codex recovered its local state database/u)
  assert.match(await warning.textContent() ?? "", /C:\\fixture\\state\.sqlite\.backup/u)
  assert.match(await warning.textContent() ?? "", /redacted/iu)
  assert.doesNotMatch(await warning.textContent() ?? "", /abcdefghijklmnopqrstuvwxyz/u)
  await page.evaluate(events => globalThis.__stepsHarness.accept(events), [run.push("run.finished", {})])
  await page.evaluate(() => globalThis.__stepsHarness.render({ live: null, finished: [{ runId: "run_recovery", summary: "Worked for 9s" }] }))
  const history = page.getByTestId("studio-chat-message-run-duration")
  const historyToggle = history.getByTestId("codevalanche-agent-run-steps-toggle")
  await historyToggle.waitFor()
  assert.equal(await historyToggle.getAttribute("aria-expanded"), "true", "opened while it ran, still open")
  assert.match(await history.getByTestId("codevalanche-agent-run-warning").textContent() ?? "", /C:\\fixture\\state\.sqlite\.backup/u)
})

// F5 (10 Oct 2026): a compaction the harness reported is one quiet line of the
// turn, in plain words, with what the harness named and nothing it did not.
test("mounted: a native compaction is a quiet line of the running turn, Claude Code's with trigger and tokens, Codex's bare", async (t) => {
  const browser = await chromium.launch({ headless: true, args: ["--disable-gpu"] })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 390, height: 850 } })
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  await page.setContent('<div id="root"></div>')
  await page.addScriptTag({ content: await buildBundle() })
  const run = journal("run_compaction")
  const claude = (line: Record<string, unknown>) => run.push("evidence.added", {
    toolCallId: "tc", capabilityId: "external_agent.run", providerId: "external-agent", kind: "stream_json", content: JSON.stringify(line),
  })
  await page.evaluate(events => globalThis.__stepsHarness.accept(events), [
    ...run.events,
    claude({ type: "system", subtype: "compact_boundary", session_id: "s", compact_metadata: { trigger: "auto", pre_tokens: 154_000, post_tokens: 12_000 } }),
    claude({ type: "assistant", message: { content: [{ type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "npm test" } }] }, parent_tool_use_id: null }),
    run.codex("item/completed", { item: { type: "contextCompaction", id: "compact_1" }, threadId: "t", turnId: "u" }),
  ])
  await page.evaluate(() => globalThis.__stepsHarness.render({ live: { runLive: true, projectionRunId: "run_compaction" }, finished: [] }))
  // 11 Oct 2026: folded until asked.
  await page.getByTestId("codevalanche-agent-run-steps-toggle").click()
  const lines = page.getByTestId("codevalanche-agent-run-compaction")
  await lines.first().waitFor()
  assert.deepEqual((await lines.allTextContents()).map((text) => text.trim()), [
    "Context compacted automatically (154k → 12.0k)", // #141: and what it left
    "Context compacted",
  ])
  // 26 Nov 2026 (522c2fdfa0): the conversation reads its colors from the Studio palette; --cv-fg-muted is
  // --ui-text-muted there (app/studio-palette.css), the grey the rest of the list uses.
  assert.match(await lines.first().getAttribute("class") ?? "", /--cv-fg-muted|--ui-text-muted/u, "grey, like the rest of the list")
  assert.deepEqual(errors, [])
})

// #141 (owner, 12 Oct 2026): Claude Code compacted the session three times and
// nothing on screen said so -- the line sat inside steps folded by default.
test("mounted: a compaction is said under a folded turn, with what it left, even before the turn's first step", async (t) => {
  const browser = await chromium.launch({ headless: true, args: ["--disable-gpu"] })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 390, height: 850 } })
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  await page.setContent('<div id="root"></div>')
  await page.addScriptTag({ content: await buildBundle() })
  const run = journal("run_compaction_folded")
  const claude = (line: Record<string, unknown>) => run.push("evidence.added", {
    toolCallId: "tc", capabilityId: "external_agent.run", providerId: "external-agent", kind: "stream_json", content: JSON.stringify(line),
  })
  await page.evaluate(events => globalThis.__stepsHarness.accept(events), [
    ...run.events,
    claude({ type: "system", subtype: "compact_boundary", session_id: "s", compact_metadata: { trigger: "auto", pre_tokens: 367_236, post_tokens: 10_091 } }),
  ])
  await page.evaluate(() => globalThis.__stepsHarness.render({ live: { runLive: true, projectionRunId: "run_compaction_folded" }, finished: [] }))
  const markers = page.getByTestId("codevalanche-agent-run-compaction-marker")
  await markers.first().waitFor()
  assert.deepEqual((await markers.allTextContents()).map((text) => text.trim()), ["Context compacted automatically (367k → 10.1k)"])
  assert.equal(await page.getByTestId("codevalanche-agent-run-steps-toggle").count(), 0, "no step yet: nothing to open, the compaction still said")

  await page.evaluate(events => globalThis.__stepsHarness.accept(events), [
    claude({ type: "assistant", message: { content: [{ type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "npm test" } }] }, parent_tool_use_id: null }),
  ])
  const toggle = page.getByTestId("codevalanche-agent-run-steps-toggle")
  await toggle.waitFor()
  assert.equal(await toggle.getAttribute("aria-expanded"), "false", "folded until asked")
  assert.deepEqual((await markers.allTextContents()).map((text) => text.trim()), ["Context compacted automatically (367k → 10.1k)"], "still said under the folded header")
  await toggle.click()
  const lines = page.getByTestId("codevalanche-agent-run-compaction")
  await lines.first().waitFor()
  assert.equal(await markers.count(), 0, "opened, it is said once, among the steps")
  assert.deepEqual((await lines.allTextContents()).map((text) => text.trim()), ["Context compacted automatically (367k → 10.1k)"])
  assert.deepEqual(errors, [])
})

// Owner, 11 Oct 2026 ("like Claude desktop"): a Claude Code turn's steps start
// folded under what they did -- background commands counted apart, and said
// finished once the harness says so -- and a row reads the harness's own
// description of the step, its command one click away.
test("mounted: a Claude Code turn starts folded under what its steps did; a row reads the description and keeps its command one click away", async (t) => {
  const browser = await chromium.launch({ headless: true, args: ["--disable-gpu"] })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 900, height: 850 } })
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  await page.setContent('<div id="root"></div>')
  await page.addScriptTag({ content: await buildBundle() })
  const run = journal("run_claude_desc")
  const claude = (line: Record<string, unknown>) => run.push("evidence.added", {
    toolCallId: "tc", capabilityId: "external_agent.run", providerId: "external-agent", kind: "stream_json", content: JSON.stringify(line),
  })
  const toolUse = (id: string, name: string, input: Record<string, unknown>) =>
    claude({ type: "assistant", message: { id: "msg_" + id, content: [{ type: "tool_use", id, name, input }] }, parent_tool_use_id: null })
  const toolResult = (id: string, content: string) =>
    claude({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content }] }, parent_tool_use_id: null })
  await page.evaluate(events => globalThis.__stepsHarness.accept(events), [
    ...run.events,
    toolUse("toolu_test", "Bash", { command: "npm test -- --run", description: "Run the unit tests" }),
    toolResult("toolu_test", "Tests: 42 passed"),
    toolUse("toolu_dev", "Bash", { command: "npm run dev", description: "Start the dev server", run_in_background: true }),
    toolResult("toolu_dev", "Command running in background with ID: bash_7"),
    toolUse("toolu_read", "Read", { file_path: PROJECT + "\\src\\App.tsx" }),
    toolResult("toolu_read", "export default App"),
  ])
  await page.evaluate(() => globalThis.__stepsHarness.render({ live: { runLive: true, projectionRunId: "run_claude_desc" }, finished: [] }))
  const toggle = page.getByTestId("codevalanche-agent-run-steps-live").getByTestId("codevalanche-agent-run-steps-toggle")
  await toggle.waitFor()
  assert.equal((await toggle.textContent())?.trim(), "Ran 1 command, started 1 background command, and read 1 file")
  assert.equal(await toggle.getAttribute("aria-expanded"), "false", "folded by default")
  assert.equal(await page.getByRole("list", { name: "Steps the agent took" }).count(), 0)
  // The chevron is the header's last element, after the words.
  // ui-1141: the chevron closes the line, inside its cap-height wrapper.
  assert.equal(await toggle.evaluate((button) => button.lastElementChild?.matches("[data-slot=disclosure-chevron]") ? button.lastElementChild.firstElementChild?.getAttribute("data-icon") : null), "ChevronRight")

  // The harness says the background command ended.
  await page.evaluate(events => globalThis.__stepsHarness.accept(events), [
    claude({ type: "system", subtype: "task_notification", task_id: "bash_7", status: "completed", summary: "done" }),
  ])
  await page.waitForFunction(() => /finished 1 background command/u.test(document.querySelector('[data-testid="codevalanche-agent-run-steps-live"]')?.textContent ?? ""))
  assert.equal((await toggle.textContent())?.trim(), "Ran 1 command, finished 1 background command, and read 1 file")

  await toggle.click()
  const list = page.getByRole("list", { name: "Steps the agent took" })
  await list.waitFor()
  const labels = list.getByTestId("codevalanche-agent-run-step-label")
  assert.deepEqual(await labels.allTextContents(), ["Run the unit tests", "Start the dev server", "src/App.tsx"],
    "the harness's description, never the raw command, when it gave one")
  assert.equal(await labels.first().getAttribute("title"), "npm test -- --run", "the command is the row's title")
  assert.doesNotMatch(await labels.first().getAttribute("class") ?? "", /\bfont-mono\b/u, "a description reads as words")
  const rows = list.getByTestId("codevalanche-agent-run-step")
  assert.equal(await rows.first().getByTestId("codevalanche-agent-run-step-kind").count(), 0, "a sentence needs no kind word in front")
  // One click away: the row opens to the command, whole, above what it printed.
  await rows.first().getByRole("button").click()
  assert.equal((await rows.first().getByTestId("codevalanche-agent-run-step-command").textContent())?.trim(), "npm test -- --run")
  assert.match(await rows.first().getByTestId("codevalanche-agent-run-step-output").textContent() ?? "", /Tests: 42 passed/u)
  assert.match(await rows.first().getByTestId("codevalanche-agent-run-step-command").getAttribute("class") ?? "", /\bfont-mono\b/u, "the command reads as code")
  assert.deepEqual(errors, [])
})

test("rendered ChatMessage: a finished desktop turn's 'Worked for' is a closed disclosure, and rendering asks nothing", async () => {
  const originalFetch = globalThis.fetch
  let fetches = 0
  globalThis.fetch = (async () => {
    fetches += 1
    throw new Error("no request is expected while a conversation renders")
  }) as typeof fetch
  try {
    const ChatMessage = loadLocalModule(path.join(ROOT, "app/studio/_components/CodevalancheStudioChatTimeline.tsx")).ChatMessage as (input: Record<string, unknown>) => ReactNode
    const render = (extra: Record<string, unknown>) => renderToStaticMarkup(createElement(ChatMessage, {
      id: "answer", role: "assistant", title: "Assistant", body: "The Vite app is ready.", isStreaming: false,
      createdAt: "2026-09-25T20:03:00.000Z", workspaceId: "w1", conversationId: "c1", showChangeReview: false,
      copied: false, onCopy: () => {}, onBranch: () => {}, changedPaths: [], changedFiles: [], changedFileDiffs: [],
      changedFilesCollapsed: true, onToggleChangedFiles: () => {}, onUndoChangedFiles: () => {},
      onReviewFileDecision: () => {}, onReviewHunkDecision: () => {}, onApplyHunkChoices: () => {},
      onReviewHunkComment: () => {}, onReviewHunkCommentEdit: () => {}, onReviewHunkCommentDelete: () => {},
      aiReviewDecisions: {}, aiReviewComments: {}, ...extra,
    }))
    const desktop = render({ agentRun: { id: "run_7_vite", durationMs: 167_000, status: "finished" } })
    assert.match(desktop, /data-testid="studio-chat-message-run-duration"/u)
    // 9 Nov 2026 (ui-1141): until its steps are known to exist, the line is plain text -- no chevron, no expander.
    assert.match(desktop, /data-steps-state="unknown"><p[^>]*>Worked for 2m 47s<\/p>/u)
    assert.doesNotMatch(desktop, /aria-expanded/u)
    assert.doesNotMatch(desktop, /Steps the agent took/u, "the list is not rendered while closed")
    const failed = render({ agentRun: { id: "run_8", durationMs: 32_000, status: "failed" } })
    assert.match(failed, /Failed after 32s/u)
    // A workspace-loop run is its own workspaceAgentRun: it has no step journal to open.
    const loop = render({
      agentRun: { id: "loop-1", durationMs: 5_000, status: "completed" },
      workspaceAgentRun: { id: "loop-1", status: "completed", changedPaths: [] },
    })
    assert.match(loop, /Worked for 5s/u)
    assert.doesNotMatch(loop, /aria-expanded/u)
    assert.equal(fetches, 0)
  } finally {
    globalThis.fetch = originalFetch
  }
})
// ── the Chromium bundle ───────────────────────────────────────────────────

// Only the source text is shared. Each browser runs its own module cache,
// store and request harness when the script is injected.
let stepsBundle: Promise<string> | undefined
function buildBundle(): Promise<string> {
  return stepsBundle ??= compileBundle()
}

async function compileBundle(): Promise<string> {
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
    exports.useCodevalancheStudioLocalization = () => ({ translator: { locale: "en", pseudo: false }, t: exports.translateCodevalancheStudio });
  `
  return buildCodevalancheChromiumBundle({
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": translator,
      "app/studio/_components/useCodevalancheRunningWork": "exports.runningWorkStreamEnabled = false;",
      "lib/desktop/notifications/notificationStateRead": "exports.notificationSessionScope = () => null;",
    },
    stubsBySpec: {
      ...codevalancheSharedSurfaceStandIns(),
      "@/components/ui/agent-activity": "const React = require(\"react\"); exports.ToolStatusMark = (props) => React.createElement(\"span\", { \"aria-hidden\": \"true\", \"data-slot\": \"tool-status-mark\", \"data-status\": props.status });",
      // The icons moved to the library's own folder (26 Nov 2026).
      "@/components/ui/icons": "module.exports = require(\"lucide-react\");",
      "@/app/_components/Spinner": "const React = require(\"react\"); exports.Spinner = () => React.createElement(\"span\", { \"aria-hidden\": \"true\" }, \"…\");",
      "lucide-react": "const React = require(\"react\"); module.exports = new Proxy({}, { get: (_target, name) => (props) => React.createElement(\"svg\", { \"data-icon\": String(name), \"aria-hidden\": \"true\", className: props && props.className }) });",
    },
    entry: `
      globalThis.process.env.NODE_ENV = "development";
      const React = require("react");
      const { createRoot } = require("react-dom/client");
      const { flushSync } = require("react-dom");
      const { AgentRunStepsDisclosure, AgentRunStepsLiveSlot } = require("@/app/studio/_components/CodevalancheAgentRunSteps");
      const { acceptCodevalancheAgentRunStepsLiveEvent } = require("@/app/studio/_components/codevalancheAgentRunStepsStore");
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
      globalThis.__stepsHarness = {
        calls: harness.calls,
        respond: (runId, body) => { harness.responses[runId] = body; },
        accept: (events) => {
          for (const event of events) acceptCodevalancheAgentRunStepsLiveEvent({ conversationKey: "w1:c1", event, workspaceRoot: ${JSON.stringify(PROJECT)} });
        },
        acceptSync: (events) => flushSync(() => globalThis.__stepsHarness.accept(events)),
        render: (state) => root.render(React.createElement("main", null,
          ...state.finished.map((run) => React.createElement("article", { key: run.runId },
            React.createElement(AgentRunStepsDisclosure, { runId: run.runId, summary: run.summary, testId: "studio-chat-message-run-duration" }))),
          state.live ? React.createElement("section", { key: "live" },
            React.createElement(AgentRunStepsLiveSlot, { runLive: state.live.runLive, projectionRunId: state.live.projectionRunId })) : null,
        )),
      };
    `,
  })
}

// ── the server-render loader (the one the model decision card test uses) ──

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
  var __stepsHarness: {
    calls: string[]
    respond: (runId: string, body: unknown) => void
    accept: (events: unknown[]) => void
    acceptSync: (events: unknown[]) => void
    render: (state: { finished: Array<{ runId: string; summary: string }>; live: { runLive: boolean; projectionRunId: string | null } | null }) => void
  }
}
