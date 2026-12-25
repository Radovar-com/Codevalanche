/**
 * Messages sent while the agent works, mounted (owner mockup, 24 Oct 2026,
 * "like Claude Code").
 *
 * A queued message stands at the bottom of the conversation as the SAME user
 * bubble as any other message (the transcript's ChatMessage, files and all).
 * Owner, 3 Nov 2026 (1.1.12): once sent it is sent -- a message waiting for the
 * end of the turn is at full strength, with no line, no Edit and no "⋯". A
 * held one (paused, did not start) is faded, says why, and keeps Edit and its
 * "⋯" with its order and Delete. A steered message the agent has read is at
 * full strength, "Read by the agent", with nothing to press.
 * SOL-H W19 #40 (15 Nov): this test still asked a sent message to be faded,
 * as the 24 Oct mockup did; the product follows the owner's 3 Nov rule.
 * RETIRED HERE: the queue panel's rows with their own Steer.
 *
 * Mounted in Chromium: the REAL `CodevalancheStudioMidRunMessage.tsx`, its
 * presentation model, the queue model and the floating-menu geometry, with
 * the real English copy. The transcript's ChatMessage is stood in for by a
 * recorder of what it is handed: it is the shared bubble, pinned elsewhere.
 */
import "./_helpers/declareTestRuntime.mts"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import { createRequire } from "node:module"
import path from "node:path"
import test from "node:test"

import { chromium } from "@playwright/test"
import ts from "typescript"

import { CODEVALANCHE_STUDIO_MESSAGES_EN as EN } from "../lib/localization/bundles/enStudio.ts"
import { motionRegressionCss } from "./_helpers/codevalancheMotionRegression.mts"

const runtimeRequire = createRequire(import.meta.url)
const ROOT = path.join(import.meta.dirname, "..")

test("mounted: a sent message waiting for the turn is a plain user bubble; a held one is faded with its files, Edit and a ⋯ menu; a read steer is plain", async (t) => {
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 700, height: 800 } })
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  await page.setContent("<div id=\"root\"></div>")
  await page.addStyleTag({ content: `${await motionRegressionCss()} .opacity-60 { opacity: .6 }` })
  await page.addScriptTag({ content: await buildBundle() })
  assert.deepEqual(errors, [], "the real components load")
  await page.evaluate(() => globalThis.__midRunHarness.render())
  const queued = page.getByTestId("codevalanche-queued-message")
  await queued.first().waitFor()
  assert.deepEqual(errors, [])

  // Two held messages, in the order they will run, then one sent and waiting: all user bubbles.
  assert.equal(await queued.count(), 3)
  const bubbles = await page.evaluate(() => globalThis.__midRunHarness.bubbles)
  assert.deepEqual(bubbles.map((bubble) => [bubble.role, bubble.body, bubble.hideMessageActions]),
    [["user", "uite capturile", true], ["user", "and the README", true], ["user", "also the tests", true]])
  assert.deepEqual(bubbles[0].attachments, ["image.png"], "the ready file rides in the bubble; the failed one is not shown")
  const opacity = (index: number) => queued.nth(index).evaluate((element) => Number(getComputedStyle(element.firstElementChild!).opacity))

  // Sent is sent (owner, 3 Nov 2026): full strength, nothing to press, no "⋯"; it says it is Queued (mandate A2, 5 Dec 2026).
  const sent = queued.nth(2)
  assert.equal(await sent.getAttribute("data-mid-run-phase"), "waiting")
  assert.equal(await opacity(2), 1, "a sent message is not faded")
  assert.equal((await sent.getByTestId("codevalanche-mid-run-message-meta").textContent())?.trim(), "Queued")
  assert.equal(await sent.locator("button").count(), 0, "no Edit, no ⋯ on a sent message")

  // A held one: faded, says why, Edit and its "⋯".
  const first = queued.first()
  assert.equal(await first.getAttribute("data-mid-run-phase"), "held")
  const faded = await opacity(0)
  assert.ok(Math.abs(faded - 0.6) < 0.01, `held: the bubble is faded (${faded})`)
  const meta = first.getByTestId("codevalanche-mid-run-message-meta")
  assert.match((await meta.textContent()) ?? "", new RegExp(EN["studio.core.goalStatusPaused"]))
  assert.equal(await first.getByTestId("codevalanche-mid-run-message-action").count(), 0, "no Retry offered here (the harness gives none)")
  assert.equal(await first.locator("button[disabled]").count(), 0, "no disabled controls")
  assert.equal(await page.getByText(EN["studio.core.steerQueuedFollowUp"], { exact: true }).count(), 0, "no per-row Steer")

  await first.getByRole("button", { name: EN["studio.midRun.edit"], exact: true }).click()
  assert.deepEqual(await page.evaluate(() => globalThis.__midRunHarness.calls), [["edit", "q-1"]])

  // The first message's menu: it is already next, so Move later and Delete.
  await first.getByTestId("codevalanche-mid-run-message-menu-trigger").click()
  const menu = page.getByTestId("codevalanche-mid-run-message-menu")
  await menu.waitFor()
  assert.deepEqual(await menu.getByRole("menuitem").allTextContents(), [EN["studio.core.moveLater"], EN["studio.midRun.delete"]])
  await page.getByTestId("codevalanche-mid-run-message-menu-delete").click()
  assert.equal(await menu.count(), 0, "the menu closes on its action")

  // The second one can be made next.
  await queued.nth(1).getByTestId("codevalanche-mid-run-message-menu-trigger").click()
  await page.getByTestId("codevalanche-mid-run-message-menu-make-next").click()
  assert.deepEqual(await page.evaluate(() => globalThis.__midRunHarness.calls),
    [["edit", "q-1"], ["remove", "q-1"], ["makeNext", "q-2"]])

  // A steered message the agent read: full strength, its one line, nothing to press.
  const read = page.getByTestId("studio-chat-message-with-steer-receipt")
  assert.equal(await read.getAttribute("data-mid-run-phase"), "read")
  assert.equal(await read.evaluate((element) => Number(getComputedStyle(element.firstElementChild!).opacity)), 1)
  assert.equal((await read.getByTestId("codevalanche-mid-run-message-meta").textContent())?.trim(), EN["studio.midRun.readByAgent"])
  assert.equal(await read.locator("button").count(), 0)

  // Really lost (the queue said no): the person's bubble, "Didn't get
  // through." and Send again -- no toast, and the box is not touched.
  await page.evaluate(() => globalThis.__midRunHarness.loseOne())
  const lost = page.getByTestId("codevalanche-lost-message")
  await lost.waitFor()
  assert.equal(await lost.getAttribute("data-mid-run-phase"), "lost")
  assert.match((await lost.getByTestId("codevalanche-mid-run-message-meta").textContent()) ?? "",
    new RegExp(`${EN["studio.midRun.notDelivered"]}\\s*${EN["studio.composer.steer.sendAgain"]}`))
  assert.ok((await lost.textContent())?.includes("the words the queue refused"), "the words stay, untouched")
  await lost.getByTestId("codevalanche-mid-run-message-action").click()
  await lost.waitFor({ state: "detached" })
  assert.deepEqual((await page.evaluate(() => globalThis.__midRunHarness.calls)).at(-1), ["sendAgain", "the words the queue refused"])

  // At phone width nothing spills sideways.
  await page.setViewportSize({ width: 360, height: 800 })
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth)
  assert.equal(overflow, false)
})

test("a failed turn is named once; retry targets the failure, send and delete target the selected waiting message", async (t) => {
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  const page = await browser.newPage()
  await page.setContent('<div id="root"></div>')
  await page.addStyleTag({ content: await motionRegressionCss() })
  await page.addScriptTag({ content: await buildBundle() })
  await page.evaluate(() => globalThis.__midRunHarness.renderFailed())
  const failure = page.getByTestId("codevalanche-queue-previous-failure")
  await failure.waitFor()
  assert.equal(await failure.count(), 1)
  assert.match(await failure.innerText(), /compile the app/)
  assert.deepEqual(await failure.evaluate(el => [el.getBoundingClientRect().height, getComputedStyle(el).fontSize]), [32, "12px"])
  await failure.getByRole("button", { name: EN["studio.core.retry"], exact: true }).click()
  const queued = page.getByTestId("codevalanche-queued-message")
  for (const i of [0, 1]) await queued.nth(i).getByRole("button", { name: EN["studio.runCard.elicitation.send"], exact: true }).click()
  await queued.nth(1).getByTestId("codevalanche-mid-run-message-menu-trigger").click()
  await page.getByRole("menuitem", { name: EN["studio.midRun.delete"] }).click()
  assert.deepEqual(await page.evaluate(() => globalThis.__midRunHarness.calls), [
    ["retry", "q-1", "failed-row"], ["makeNext", "q-1"], ["makeNext", "q-2"], ["remove", "q-2"],
  ])
})

test("mounted: phrases said one after another while the agent works are one bubble of their words, never the hidden instruction", async (t) => {
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 700, height: 800 } })
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  await page.setContent("<div id=\"root\"></div>")
  await page.addScriptTag({ content: await buildBundle() })
  await page.evaluate(() => globalThis.__midRunHarness.renderVoice())
  const queued = page.getByTestId("codevalanche-queued-message")
  await queued.first().waitFor()
  assert.deepEqual(errors, [])
  assert.equal(await queued.count(), 1, "one bubble for the two phrases")
  const bubbles = await page.evaluate(() => globalThis.__midRunHarness.bubbles)
  assert.deepEqual(bubbles.map((bubble) => bubble.body), ["Trebuie să o eliminăm. Doar pe personal loan, doar pe Europa."])
  const shown = (await queued.first().textContent()) ?? ""
  assert.doesNotMatch(shown, /codevalanche_voice_turn|talking to you by voice/u)
})

// 1.1.85.2 R2 Chat run #2 (17 Dec 2026, t05-stop-1): after a reopen the transcript was still settling and
// scrolled by itself; the held row's "⋯" menu opened and vanished 15 ms later, so Delete was never reachable.
// The same happens while the agent streams and the transcript follows new text. A scroll that leaves the
// trigger in sight moves the menu with it; only a scroll that takes the trigger out of sight closes it.
test("mounted: a held row's ⋯ menu follows its trigger when the transcript scrolls by itself, and closes once the trigger is out of sight", async (t) => {
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 700, height: 800 } })
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  await page.setContent("<div id=\"root\"></div>")
  // The harness has no Tailwind: give the menu its fixed placement and width and the icons their size, as the app's classes do.
  await page.addStyleTag({ content: "[data-testid=codevalanche-mid-run-message-menu] { position: fixed; width: 12rem } svg { width: 16px; height: 16px }" })
  await page.addScriptTag({ content: await buildBundle() })
  await page.evaluate(() => globalThis.__midRunHarness.renderInScroller())
  const queued = page.getByTestId("codevalanche-queued-message")
  await queued.first().waitFor()
  await page.evaluate(() => { const scroller = document.getElementById("scroller")!; scroller.scrollTop = scroller.scrollHeight })
  const trigger = queued.first().getByTestId("codevalanche-mid-run-message-menu-trigger")
  await trigger.click()
  const menu = page.getByTestId("codevalanche-mid-run-message-menu")
  await menu.waitFor()
  const gap = async () => page.evaluate(() => {
    const menuTop = document.querySelector("[data-testid=codevalanche-mid-run-message-menu]")!.getBoundingClientRect().top
    const triggerBox = document.querySelector("[data-testid=codevalanche-queued-message] [data-testid=codevalanche-mid-run-message-menu-trigger]")!.getBoundingClientRect()
    return Math.round(triggerBox.top - menuTop)
  })
  const before = await gap()

  // The transcript moves by itself (late content, stick-to-bottom): the trigger stays in sight.
  await page.evaluate(() => { document.getElementById("scroller")!.scrollTop -= 40 })
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  assert.equal(await menu.count(), 1, "the menu stays open while its trigger is still in sight")
  assert.equal(await gap(), before, "the menu moved with its trigger")
  await page.getByTestId("codevalanche-mid-run-message-menu-delete").click()
  assert.deepEqual((await page.evaluate(() => globalThis.__midRunHarness.calls)).at(-1), ["remove", "q-1"])

  // Scrolled out of sight: nothing left to anchor to, the menu closes.
  await trigger.click()
  await menu.waitFor()
  await page.evaluate(() => { document.getElementById("scroller")!.scrollTop = 0 })
  await menu.waitFor({ state: "detached" })
  assert.deepEqual(errors, [])
})

// ── the Chromium bundle ─────────────────────────────────────────────────────

test("mounted (SOL-24n 0026, drum-22): a waiting row whose run already drew its bubble is not drawn a second time", async (t) => {
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 700, height: 800 } })
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  await page.setContent("<div id=\"root\"></div>")
  await page.addScriptTag({ content: await buildBundle() })
  const shown = async (turns: Parameters<typeof globalThis.__midRunHarness.renderDrained>[0]) => {
    await page.evaluate((value) => { globalThis.__midRunHarness.bubbles = []; globalThis.__midRunHarness.renderDrained(value) }, turns)
    await page.waitForFunction(() => document.querySelectorAll("[data-testid=codevalanche-queued-message]").length > 0)
    const texts = await page.getByTestId("codevalanche-queued-message").allInnerTexts()
    // Each waiting row says so (mandate A2, 5 Dec 2026): its words, then "Queued".
    assert.ok(texts.every((text) => text.trim().endsWith("Queued")), texts.join(" / "))
    return texts.map((text) => text.split(/\r?\n/u)[0]!.trim())
  }
  // Nothing started yet: the three wait.
  assert.deepEqual(await shown([]), ["Q1", "Q2", "Q3"])
  // Q1's prompt is in the conversation, re-dated to its start: Q1 is that bubble (the saved prompt, or the watched run's own).
  assert.deepEqual(await shown([{ role: "user", runId: "run_2", serverEntry: { queueRowId: "pqr_1" } }]), ["Q2", "Q3"])
  assert.deepEqual(await shown([{ role: "user", runId: "run_2", localEntry: { queueRowId: "pqr_1" } }]), ["Q2", "Q3"])
  // Another run's prompt, or an answer, is not the row, whatever its words.
  assert.deepEqual(await shown([{ role: "user", runId: "run_1" }]), ["Q1", "Q2", "Q3"])
  assert.deepEqual(await shown([{ role: "assistant", runId: "run_2", serverEntry: { queueRowId: "pqr_1" } }]), ["Q1", "Q2", "Q3"])
  assert.deepEqual(errors, [])
})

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
    const COPY = ${JSON.stringify(EN)};
    exports.translateCodevalancheStudio = (key, values) => {
      let text = COPY[key];
      if (text && typeof text === "object") text = text[new Intl.PluralRules("en").select(Number(values && values.count))] ?? text.other;
      if (typeof text !== "string") return key;
      for (const [name, value] of Object.entries(values || {})) text = text.replaceAll("{" + name + "}", String(value));
      return text;
    };
  `
  const queueLimit = "exports.STUDIO_CHAT_QUEUED_PROMPT_LIMIT = 8;"
  const modules: Record<string, string> = {
    react,
    "react/jsx-runtime": jsxRuntime,
    "react-dom": reactDom,
    "react-dom/client": reactDomClient,
    scheduler,
    // Real production modules.
    midRun: await compile("app/studio/_components/CodevalancheStudioMidRunMessage.tsx"),
    "./codevalancheStudioMidRunMessageModel": await compile("app/studio/_components/codevalancheStudioMidRunMessageModel.ts"),
    "../../../lib/codevalanche/voice/codevalancheVoiceSpokenReply.ts": await compile("lib/codevalanche/voice/codevalancheVoiceSpokenReply.ts"),
    "./containers/agentChatLostFollowUps": await compile("app/studio/_components/containers/agentChatLostFollowUps.ts"),
    // n10-S5.7: the lost-message module reads the refused start's own files through these two.
    "./agentChatFollowUpAttachments.ts": await compile("app/studio/_components/containers/agentChatFollowUpAttachments.ts"),
    "./agentChatAttachmentSnapshot.ts": await compile("app/studio/_components/containers/agentChatAttachmentSnapshot.ts"),
    "./codevalancheStudioComposerFollowUpQueueModel": await compile("app/studio/_components/codevalancheStudioComposerFollowUpQueueModel.ts"),
    "./codevalancheStudioFloatingMenuGeometry": await compile("app/studio/_components/codevalancheStudioFloatingMenuGeometry.ts"),
    "./codevalancheStudioChatPanelShared": await compile("app/studio/_components/codevalancheStudioChatPanelShared.ts"),
    // Names a project from its folder, for another part of the shared module.
    "../../../lib/codevalanche/workspace/workspaceFolderName.ts": `exports.codevalancheWorkspaceNameFromFolder = () => { throw new Error("unexpected project name"); };`,
    "@/lib/localization/codevalancheStudioLocalization": translator,
    "../../../lib/localization/codevalancheStudioLocalization.ts": translator,
    "./containers/agentChatQueuedPromptOperations.ts": queueLimit,
    "@/lib/ui/interaction-styles": "exports.PLATFORM_FOCUS_RING_CLASS = \"\"; exports.PLATFORM_TRANSITION_COLORS_CLASS = \"\";",
    // The icons moved to the library's own folder (26 Nov 2026).
    "@/components/ui/icons": "module.exports = require(\"lucide-react\");",
    // e16978411a (27 Nov 2026): a waiting row reads the account; here the person is signed in, so no row offers
    // Sign in (that row has its own test in the model).
    "@/lib/codevalanche/session/useCodevalancheSession.ts": "exports.useCodevalancheSessionSelector = (select) => select({ status: \"authenticated\" });",
    "@/lib/codevalanche/session/codevalancheAccountEntryClient": `exports.requestCodevalancheAccountEntry = () => { throw new Error("unexpected sign-in"); };`,
    "@/components/ui/button": `
      const React = require("react");
      exports.Button = ({ variant, size, children, ...props }) => React.createElement("button", props, children);
    `,
    "lucide-react": "const React = require(\"react\"); module.exports = new Proxy({}, { get: (_target, name) => (props) => React.createElement(\"svg\", { \"data-icon\": String(name), \"aria-hidden\": \"true\", className: props && props.className }) });",
    // The transcript's shared bubble: recorded, drawn as a plain block.
    "./CodevalancheStudioChatTimeline": `
      const React = require("react");
      exports.ChatMessage = (props) => {
        globalThis.__midRunHarness.bubbles.push({ role: props.role, body: props.body, hideMessageActions: props.hideMessageActions === true,
          attachments: (props.attachments || []).map((attachment) => attachment.fileName) });
        return React.createElement("div", { "data-testid": "bubble", style: { padding: "8px", background: "#eee" } }, props.body);
      };
    `,
    // The app's own queued prompts (peer wake-ups) are not drawn here: no row in this test is one.
    "./codevalancheStudioPeerMessagePresentation": "exports.projectCodevalancheStudioQueuedAppPromptPresentation = () => null;",
    "./codevalancheStudioChatPanelModel": "exports.buildChatMessageAttachments = ({ attachments }) => attachments.map((attachment) => ({ fileName: attachment.fileName }));",
    entry: ts.transpileModule(`
      import React from "react";
      import { createRoot } from "react-dom/client";
      import { CodevalancheStudioQueuedMessageBubbles, CodevalancheStudioMidRunMessageFrame, CodevalancheStudioLostMessageBubbles, CodevalancheStudioMidRunQuietContext } from "midRun";
      import { buildCodevalancheVoiceTurnPrompt } from "../../../lib/codevalanche/voice/codevalancheVoiceSpokenReply.ts";
      import { keepAgentChatLostFollowUp, registerAgentChatLostFollowUpDoor } from "./containers/agentChatLostFollowUps";
      import { presentCodevalancheStudioMidRunSteer } from "./codevalancheStudioMidRunMessageModel";
      const root = createRoot(document.getElementById("root"));
      const calls = [];
      const record = (name) => (...args) => { calls.push([name, ...args.filter((arg) => typeof arg === "string" && arg !== "down")]) };
      const file = (localId, status) => ({ localId, id: localId, batchId: "b", fileName: localId, mimeType: "image/png", sizeBytes: 1, kind: "image", previewUrl: null, status, error: null });
      const input = {
        conversationId: "c", selectedWorkspace: { id: "w", rootDir: "/w" }, conversation: null,
        queuedPrompts: [
          { id: "q-1", queueRowId: "pqr_q1", queueRowRevision: 1, body: "uite capturile", createdAt: "2026-10-24T10:00:00.000Z", attachments: [file("image.png", "ready"), file("broken.png", "error")], queueDelivery: { state: "paused" } },
          { id: "q-2", queueRowId: "pqr_q2", queueRowRevision: 1, body: "and the README", createdAt: "2026-10-24T10:01:00.000Z", attachments: [], queueDelivery: { state: "paused" } },
          { id: "q-3", body: "also the tests", createdAt: "2026-10-24T10:02:00.000Z", attachments: [], queueDelivery: { state: "queued" } },
        ],
        // The row's own editor (tested in waiting-message-actions): here only where it stands.
        renderWaitingMessageActions: (row) => row.queueDelivery.state === "paused"
          ? React.createElement("button", { type: "button", onClick: () => record("edit")(row.id) }, "Edit") : null,
        onEditQueuedPrompt: () => { throw new Error("no waiting message goes into the box") }, onRemoveQueuedPrompt: record("remove"), onMakeQueuedPromptNext: record("makeNext"),
        onMoveQueuedPrompt: record("move"),
      };
      globalThis.__midRunHarness = {
        bubbles: [], calls,
        renderFailed: () => root.render(React.createElement(CodevalancheStudioQueuedMessageBubbles, {
          chatTranscriptSurfaceId: "s", openAttachmentPreview: () => {},
          input: { ...input, onRetryQueuedPrompt: record("retry"), queuedPrompts: input.queuedPrompts.slice(0, 2).map(row => ({
            ...row, queueDelivery: { state: "paused", pauseReason: "previous_failed", previousFailure: { rowId: "failed-row", body: "compile the app" } },
          })) },
        })),
        loseOne: () => {
          registerAgentChatLostFollowUpDoor("w:c", (send) => calls.push(["sendAgain", send.sentMessage]));
          keepAgentChatLostFollowUp({ conversationKey: "w:c", words: "the words the queue refused",
            send: { sentMessage: "the words the queue refused", reason: "run_starting", retryOf: null, fastModeSubmission: null, capturedAt: undefined, executionContext: undefined } });
        },
        // Hands-free: two phrases said while the agent works, each queued with the hidden
        // instruction after its words, drawn as one bubble (owner, 12 Nov 2026).
        renderVoice: () => root.render(React.createElement(CodevalancheStudioMidRunQuietContext.Provider, { value: true },
          React.createElement(CodevalancheStudioQueuedMessageBubbles, { chatTranscriptSurfaceId: "s", openAttachmentPreview: () => {}, input: { ...input, queuedPrompts: [
            { id: "v-1", body: buildCodevalancheVoiceTurnPrompt("Trebuie să o eliminăm."), createdAt: "2026-11-12T10:23:40.000Z", attachments: [], queueDelivery: { state: "queued" } },
            { id: "v-2", body: buildCodevalancheVoiceTurnPrompt("Doar pe personal loan, doar pe Europa."), createdAt: "2026-11-12T10:23:44.000Z", attachments: [], queueDelivery: { state: "queued" } },
          ] } }))),
        // SOL-24n 0026 (1.1.75 R2, drum-22): Q1 has just started by itself; its run's bubble is in the
        // conversation while the queue snapshot still lists Q1 as waiting.
        renderDrained: (turns) => root.render(React.createElement(CodevalancheStudioQueuedMessageBubbles, {
          chatTranscriptSurfaceId: "s", openAttachmentPreview: () => {}, conversationTurns: turns,
          input: { ...input, queuedPrompts: ["Q1", "Q2", "Q3"].map((body, index) => ({
            id: "d-" + (index + 1), queueRowId: "pqr_" + (index + 1), body, createdAt: "2026-11-24T21:01:5" + index + ".123Z", attachments: [], queueDelivery: { state: "queued" },
          })) },
        })),
        // The rows at the bottom of a scrolling transcript, under a long earlier conversation.
        renderInScroller: () => root.render(React.createElement("div", { id: "scroller", style: { height: "400px", overflowY: "auto" } },
          React.createElement("div", { style: { height: "1200px" } }, "earlier conversation"),
          React.createElement(CodevalancheStudioQueuedMessageBubbles, { input, chatTranscriptSurfaceId: "s", openAttachmentPreview: () => {} }),
        )),
        render: () => root.render(React.createElement("div", { style: { maxWidth: "680px", margin: "0 auto" } },
          React.createElement(CodevalancheStudioMidRunMessageFrame, {
            testId: "studio-chat-message-with-steer-receipt",
            presentation: presentCodevalancheStudioMidRunSteer({ state: "picked_up" }),
          }, React.createElement("div", null, "steered words")),
          React.createElement(CodevalancheStudioQueuedMessageBubbles, { input, chatTranscriptSurfaceId: "s", openAttachmentPreview: () => {} }),
          React.createElement(CodevalancheStudioLostMessageBubbles, { input, chatTranscriptSurfaceId: "s", openAttachmentPreview: () => {} }),
        )),
      };
    `, { compilerOptions: { esModuleInterop: true, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText,
  }
  const factories = Object.entries(modules).map(([id, source]) => (
    `${JSON.stringify(id)}: function(module, exports, require, process) {\n${source}\n}`
  )).join(",\n")
  return `
    (() => {
      const factories = { ${factories} };
      const cache = {};
      const process = { env: { NODE_ENV: "development" } };
      function require(id) {
        if (!Object.hasOwn(factories, id)) throw new Error("Unexpected mid-run test dependency: " + id);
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

declare global {
  var __midRunHarness: {
    render: () => void
    renderInScroller: () => void
    renderVoice: () => void
    renderFailed: () => void
    bubbles: Array<{ role: string; body: string; hideMessageActions: boolean; attachments: string[] }>
    calls: string[][]
    loseOne: () => void
    renderDrained: (turns: Array<{ role: string; runId?: string | null; serverEntry?: { queueRowId?: string } | null; localEntry?: { queueRowId?: string } | null }>) => void
  }
}
