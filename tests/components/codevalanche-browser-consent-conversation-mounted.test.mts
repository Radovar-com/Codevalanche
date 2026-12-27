import { addGeneratedContractModules } from "../_helpers/generatedContractModules.mts"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import { createRequire } from "node:module"
import path from "node:path"
import test from "node:test"

import { chromium } from "@playwright/test"
import ts from "typescript"

import { CODEVALANCHE_STUDIO_MESSAGES_EN } from "../helpers/localizedTexts.mts"
import { CODEVALANCHE_ICON_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { buildCodevalancheSharedBrowserModules } from "../_helpers/codevalancheSharedBrowserModules.mts"

const runtimeRequire = createRequire(import.meta.url)
const ROOT = path.join(import.meta.dirname, "..", "..")

/**
 * Owner decision 2026-09-23: when the agent's built-in browser wants a site it
 * has no answer for, the question is shown IN THE CONVERSATION where the agent
 * asked, as a compact approval card.
 *
 * Mounted with the REAL response timeline, timeline model, consent row, row
 * primitives and the shared consent watch (Studio wiring and store). Only the
 * network (the consent route client), the poll timer and the timeline's
 * unrelated neighbour rows are stubbed. What this proves:
 *  - no poll and no row while the conversation has no live run;
 *  - with a live run, the project's question appears here, pinned above the
 *    composer like an approval, and another desktop run's question does not;
 *  - "Always allow" reaches the consent route with that decision and the row
 *    leaves at once; a download that asks for a folder sends the folder;
 *  - an answer that did not arrive says so and keeps the row;
 *  - the poll is the shared five-second one, and it stops with the run;
 *  - CU-W10 B04: while the run is live that poll is ONE held ask: a question
 *    asked (or withdrawn) later reaches the row at once, with no five-second
 *    read and no second tick, and the held ask is let go when the run ends.
 */
test("mounted conversation: the built-in browser's question is answered where the agent asked", async (t) => {
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  const page = await browser.newPage()
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  // The composer's blocking slot is rendered by the harness and registered
  // through the real owner boundary (3bb0314ce), as the composer does.
  await page.setContent('<div id="root"></div>')
  await page.addScriptTag({ content: await buildBundle() })
  assert.deepEqual(errors, [], "the bundle loads: every module the timeline imports is provided")

  const state = () => page.evaluate(() => globalThis.__consentHarness.state())
  const rows = page.getByTestId("codevalanche-browser-consent-row")

  // 1. A finished conversation: nothing is watched and nothing is shown.
  await page.evaluate(() => globalThis.__consentHarness.setPending([
    { id: "own", kind: "open_website", workspaceId: "w1", origin: "https://example.com", url: "https://example.com/pricing", filename: "", requestedAt: "2026-09-23T09:00:00.000Z", expiresAt: null, askWhereToSave: false, defaultDirectory: "", runKey: "run_7_abc" },
  ]))
  await page.evaluate(() => globalThis.__consentHarness.render({ isRunningAgent: false, projection: { status: "finished" } }))
  await page.waitForTimeout(150)
  assert.equal(await rows.count(), 0)
  assert.equal((await state()).fetches, 0, "no poll without a live run")
  assert.deepEqual((await state()).asks, [], "and no held ask")

  // 2. The run is live: the project's questions appear, above the composer.
  await page.evaluate(() => globalThis.__consentHarness.setPending([
    { id: "own", kind: "open_website", workspaceId: "w1", origin: "https://example.com", url: "https://example.com/pricing", filename: "", requestedAt: "2026-09-23T09:00:00.000Z", expiresAt: null, askWhereToSave: false, defaultDirectory: "", runKey: "run_7_abc" },
    { id: "other-run", kind: "open_website", workspaceId: "w1", origin: "https://elsewhere.dev", url: "https://elsewhere.dev/", filename: "", requestedAt: "2026-09-23T09:00:00.000Z", expiresAt: null, askWhereToSave: false, defaultDirectory: "", runKey: "run_9_zzz" },
    { id: "save", kind: "download", workspaceId: "w1", origin: "https://files.dev", url: "https://files.dev/report.pdf", filename: "report.pdf", requestedAt: "2026-09-23T09:00:00.000Z", expiresAt: null, askWhereToSave: true, defaultDirectory: "C:\\Users\\me\\Downloads", runKey: "turn-5" },
    { id: "fails", kind: "open_website", workspaceId: "w1", origin: "https://flaky.dev", url: "https://flaky.dev/", filename: "", requestedAt: "2026-09-23T09:00:00.000Z", expiresAt: null, askWhereToSave: false, defaultDirectory: "", runKey: "run_7_abc" },
    { id: "other-project", kind: "open_website", workspaceId: "w2", origin: "https://w2.dev", url: "https://w2.dev/", filename: "", requestedAt: "2026-09-23T09:00:00.000Z", expiresAt: null, askWhereToSave: false, defaultDirectory: "", runKey: null },
  ]))
  await page.evaluate(() => globalThis.__consentHarness.render({ isRunningAgent: true, projection: { runId: "run_7_abc", status: "running_external_agent" } }))
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="codevalanche-browser-consent-row"]').length === 3)
  assert.equal(await rows.first().getByTestId("decision-request-title").count(), 1, "the consent uses the shared decision heading")
  const text = await page.locator("[data-codevalanche-composer-blocking-slot]").textContent() ?? ""
  assert.match(text, /The agent wants to open https:\/\/example\.com/)
  assert.match(text, /https:\/\/example\.com\/pricing/)
  assert.match(text, /The agent's browser wants to save report\.pdf from https:\/\/files\.dev/)
  assert.match(text, /Always allow and Always block are remembered for this site in Settings > Browser\./)
  assert.doesNotMatch(text, /elsewhere\.dev/, "another desktop run's question stays in its own conversation")
  assert.doesNotMatch(text, /w2\.dev/, "another project's question is not this conversation's")
  assert.equal(await page.locator('[data-codevalanche-composer-blocking-slot] [data-testid="codevalanche-browser-consent-row"]').count(), 3, "pinned above the composer, like an approval")
  assert.equal(await page.getByTestId("stub-live-row").count(), 0, "the ask replaces the live row, as an approval does")
  assert.deepEqual((await state()).pollDelays, [5000], "the one shared poll, at the Browser panel's five-second cadence")
  // CU-W10 B04: with the run live, that poll is one held ask, not a five-second read.
  await page.waitForFunction(() => globalThis.__consentState.asks.length === 2)
  assert.equal((await state()).fetches, 0, "no five-second read while the run is live")
  assert.deepEqual((await state()).asks, [null, "c2"], "answered at once with the whole list, then held on its cursor")

  // 2b. A question asked later reaches the conversation at once, through the held ask.
  await page.evaluate(() => globalThis.__consentHarness.setPending([
    ...globalThis.__consentState.pending,
    { id: "late", kind: "open_website", workspaceId: "w1", origin: "https://late.dev", url: "https://late.dev/", filename: "", requestedAt: "2026-09-23T09:00:05.000Z", expiresAt: null, askWhereToSave: false, defaultDirectory: "", runKey: "run_7_abc" },
  ]))
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="codevalanche-browser-consent-row"]').length === 4, null, { timeout: 1_000 })
  assert.match(await page.locator("[data-codevalanche-composer-blocking-slot]").textContent() ?? "", /late\.dev/)
  // ...and a question that stops waiting leaves the same way.
  await page.evaluate(() => globalThis.__consentHarness.setPending(globalThis.__consentState.pending.filter((request) => request.id !== "late")))
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="codevalanche-browser-consent-row"]').length === 3, null, { timeout: 1_000 })
  assert.equal((await state()).ticks, 1, "no second tick of the five-second timer brought either")
  assert.equal((await state()).fetches, 0)

  // 3. "Always allow" answers through the consent route and the row leaves at once.
  const own = rows.filter({ hasText: "https://example.com/pricing" })
  await own.getByRole("button", { name: "Always allow" }).click()
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="codevalanche-browser-consent-row"]').length === 2)
  assert.deepEqual((await state()).decisions, [{ requestId: "own", decision: "allow_always", saveDirectory: null }])

  // 4. A download that asks for a folder sends the folder the person typed.
  const save = rows.filter({ hasText: "report.pdf" })
  const folder = save.getByTestId("codevalanche-browser-consent-row-save-directory")
  assert.equal(await folder.inputValue(), "C:\\Users\\me\\Downloads")
  await folder.fill("D:\\drops")
  await save.getByRole("button", { name: "Allow once" }).click()
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="codevalanche-browser-consent-row"]').length === 1)
  assert.deepEqual((await state()).decisions.at(-1), { requestId: "save", decision: "allow_once", saveDirectory: "D:\\drops" })

  // 5. An answer that did not arrive says so, and the question stays.
  const failing = rows.filter({ hasText: "flaky.dev" })
  await failing.getByRole("button", { name: "Block", exact: true }).click()
  await failing.getByText("The answer could not be delivered.").waitFor()
  assert.equal(await rows.count(), 1)
  assert.deepEqual((await state()).decisions.at(-1), { requestId: "fails", decision: "block_once", saveDirectory: null })

  // 6. The run ends: the rows go and the poll stops.
  await page.evaluate(() => globalThis.__consentHarness.render({ isRunningAgent: false, projection: { runId: "run_7_abc", status: "finished" } }))
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="codevalanche-browser-consent-row"]').length === 0)
  const fetchesAtEnd = (await state()).fetches
  const asksAtEnd = (await state()).asks.length
  await page.waitForTimeout(150)
  assert.equal((await state()).fetches, fetchesAtEnd, "the poll stops with the run")
  assert.equal((await state()).asks.length, asksAtEnd, "no held ask follows the run")
  assert.equal((await state()).letGo, 1, "the held ask is let go when the run ends")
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
  const copy = JSON.stringify(CODEVALANCHE_STUDIO_MESSAGES_EN)
  const translator = `
    const COPY = ${copy};
    exports.translateCodevalancheStudio = (key, values) => {
      let text = COPY[key];
      if (typeof text !== "string") return key;
      for (const [name, value] of Object.entries(values || {})) text = text.replaceAll("{" + name + "}", String(value));
      return text;
    };
  `
  const modules: Record<string, string> = {
    // d1e468fea: the timeline model formats durations through the shared display format (real).
    ...await buildCodevalancheSharedBrowserModules(),
    react,
    "react/jsx-runtime": jsxRuntime,
    "react-dom": reactDom,
    "react-dom/client": reactDomClient,
    scheduler,
    // a10c5b308: the save-folder field is the shared `Input` primitive (real, with its class helpers).
    "@/components/ui/input": await compile("components/ui/input.tsx"),
    "@/lib/utils": await compile("lib/utils.ts"),
    clsx: await fs.readFile(runtimeRequire.resolve("clsx"), "utf8"),
    "tailwind-merge": await fs.readFile(runtimeRequire.resolve("tailwind-merge"), "utf8"),
    // Real production modules.
    timeline: await compile("app/studio/_components/CodevalancheResponseTimeline.tsx"),
    // Emoji reactions (22 Dec 2026) have their own mounted test; here no step is one.
    "./codevalancheMessageReactions.ts": "exports.isCodevalancheReactionTool = () => false;",
    "./codevalancheResponseTimelineModel": await compile("app/studio/_components/codevalancheResponseTimelineModel.ts"),
    "./codevalancheAgentRunStepExit.ts": await compile("app/studio/_components/codevalancheAgentRunStepExit.ts"),
    "./codevalancheUnifiedDiffText.ts": await compile("app/studio/_components/codevalancheUnifiedDiffText.ts"),
    "../../../lib/agent/codevalancheAgentUnifiedDiffPaths.ts": await compile("lib/agent/codevalancheAgentUnifiedDiffPaths.ts"),
    "./codevalancheResponseTimelineRunFolder.ts": await compile("app/studio/_components/codevalancheResponseTimelineRunFolder.ts"),
    "./codevalancheStudioProjectSidebarGroupsModel.ts": await compile("app/studio/_components/codevalancheStudioProjectSidebarGroupsModel.ts"),
    "./codevalancheStudioAppOwnFolder.ts": await compile("app/studio/_components/codevalancheStudioAppOwnFolder.ts"),
    "./codevalancheStudioProjectSidebarGroupsModel.ts": await compile("app/studio/_components/codevalancheStudioProjectSidebarGroupsModel.ts"),
    "./codevalanchePlanAfterMessageModel.ts": await compile("app/studio/_components/codevalanchePlanAfterMessageModel.ts"),
    "./CodevalancheStudioDecisionCard": await compile("app/studio/_components/CodevalancheStudioDecisionCard.tsx"),
    "./changedFilesCardModel.ts": await compile("app/studio/_components/changedFilesCardModel.ts"),
    "@/lib/agent/codevalancheRunRecoveryRead": await compile("lib/agent/codevalancheRunRecoveryRead.ts"),
    "./codevalancheStudioRequestDrafts": await compile("app/studio/_components/codevalancheStudioRequestDrafts.ts"),
    "@/lib/agent/codevalancheAgentStudioPendingApproval": `exports.listCodevalancheAgentStudioPendingApprovals = projection => projection?.pendingApproval ? [...(projection.olderPendingApprovals ?? []), projection.pendingApproval] : [];`,
    "./codevalancheStudioRequestAnchor": await compile("app/studio/_components/codevalancheStudioRequestAnchor.ts"),
    "./codevalancheStudioMissingRequest.ts": await compile("app/studio/_components/codevalancheStudioMissingRequest.ts"),
    // A link to an old message asks the transcript for it (the REAL modules; nothing is asked here).
    "./codevalancheStudioMessageReach.ts": await compile("app/studio/_components/codevalancheStudioMessageReach.ts"),
    "./transcript/revealRequest.ts": await compile("app/studio/_components/transcript/revealRequest.ts"),
    "@/components/ui/status": await compile("components/ui/status.tsx"),
    "@/lib/ui/conversation-styles": await compile("lib/ui/conversation-styles.ts"),
    // Live defect #18: the timeline model looks the reader's words up for its stored English labels.
    "./codevalancheLiveStatusLabels.ts": await compile("app/studio/_components/codevalancheLiveStatusLabels.ts"),
    "./CodevalancheResponseTimelineBrowserConsentRow": await compile("app/studio/_components/CodevalancheResponseTimelineBrowserConsentRow.tsx"),
    "./CodevalancheResponseTimelinePrimitives": await compile("app/studio/_components/CodevalancheResponseTimelinePrimitives.tsx"),
    // 3bb0314ce: blocking rows reach the composer's slot through the real owner boundary.
    "./containers/agentChatBlockingSlot": await compile("app/studio/_components/containers/agentChatBlockingSlot.tsx"),
    "./codevalancheStudioBrowserConsentWatch": await compile("app/studio/_components/codevalancheStudioBrowserConsentWatch.ts"),
    "@/lib/desktop/codevalancheDesktopBrowserConsentWatch": await compile("lib/desktop/codevalancheDesktopBrowserConsentWatch.ts"),
    "../client-runtime/codevalancheHeldAsks.ts": await compile("lib/client-runtime/codevalancheHeldAsks.ts"),
    // Q2 (lane QA1): the timeline model words a command without its shell wrapper.
    "../../../lib/agent/codevalancheAgentShellCommandDisplay.ts": await compile("lib/agent/codevalancheAgentShellCommandDisplay.ts"),
    // Stop feedback reads the same status table as the parent timeline.
    "./containers/agentChatStopFeedback": await compile("app/studio/_components/containers/agentChatStopFeedback.ts"),
    "../../../lib/agent/codevalancheAgentRunStatusTable.ts": await compile("lib/agent/codevalancheAgentRunStatusTable.ts"),
    "../../../../lib/agent/codevalancheAgentRunStatusTable.ts": 'module.exports = require("../../../lib/agent/codevalancheAgentRunStatusTable.ts");',
    // The real English copy, through the same translate contract.
    "../../../lib/localization/codevalancheStudioLocalization.ts": translator,
    "@/lib/localization/codevalancheStudioLocalization": translator,
    // The network and the timer: the harness answers and counts.
    "@/lib/desktop/codevalancheDesktopBrowserDataClient": `
      const state = globalThis.__consentState;
      exports.fetchPendingCodevalancheDesktopBrowserConsentsViaApi = async (input) => {
        state.fetches += 1;
        return state.pending.filter((request) => request.workspaceId === input.workspaceId);
      };
      exports.decideCodevalancheDesktopBrowserConsentViaApi = async (input) => {
        state.decisions.push(input);
        if (input.requestId === "fails") return false;
        state.pending = state.pending.filter((request) => request.id !== input.requestId);
        globalThis.__consentChanged();
        return true;
      };
      // CU-W10 B04: the held ask, as the route answers it: at once for any
      // cursor but the current one, otherwise when the pending list changes.
      exports.waitForCodevalancheDesktopBrowserConsentChangeViaApi = (input) => new Promise((resolve) => {
        state.asks.push(input.after);
        const answer = () => resolve({
          requests: state.pending.filter((request) => request.workspaceId === input.workspaceId),
          cursor: "c" + state.revision,
        });
        if (input.after !== "c" + state.revision) return answer();
        globalThis.__consentWaiters.push(answer);
        input.signal.addEventListener("abort", () => { state.letGo += 1; resolve(null); }, { once: true });
      });
    `,
    "@/lib/ui/browserTimer": `
      exports.startCompletionScheduledBrowserPoll = (task, delayMs) => {
        globalThis.__consentState.pollDelays.push(delayMs);
        let stopped = false;
        const tick = async () => { if (stopped) return; globalThis.__consentState.ticks += 1; await task(); if (!stopped) setTimeout(tick, 30); };
        void tick();
        return () => { stopped = true; };
      };
    `,
    // The timeline's neighbours, which this test is not about.
    "./useCodevalancheCoordinatorStepsPlan.ts": "exports.useCodevalancheCoordinatorStepsPlan = () => null;",
    "./CodevalancheVercelCards.tsx": `exports.VercelResultCard = () => null; exports.VercelApprovalCard = () => null;`,
    "./AgentWorkingMark.tsx": `exports.useLatchedAgentRunProviderDriverId = () => null; exports.readAgentRunOwnProviderDriverId = () => null;`,
    "./CodevalancheResponseTimelineRecoveryRows": `exports.InterruptedRecoveryRow = () => null; exports.RevisionRow = () => null;`,
    "./CodevalancheResponseTimelineProviderQuestionRow": `exports.ProviderQuestionRow = () => null;`,
    "./CodevalancheStudioElicitationCard": `exports.CodevalancheStudioElicitationCard = () => null;`,
    "@/lib/agent/codevalancheAgentElicitation": `exports.readCodevalancheAgentElicitation = () => null;`,
    "./codevalancheStudioRunFailureDetail.ts": `exports.describeCodevalancheStudioRunFailureDetail = () => null;`,
    "./codevalancheStudioConversationData": `exports.formatConversationUpdatedAt = exports.formatConversationUpdatedAtTitle = () => "";`,
    // Lane ST: the running turn's steps list (mounted in its own test).
    "./CodevalancheAgentRunSteps": `exports.AgentRunStepsLiveSlot = () => null;`,
    "./CodevalancheResponseTimelineRunRows": `
      const React = require("react");
      exports.LiveRow = () => React.createElement("div", { "data-testid": "stub-live-row" });
      for (const name of ["ChangesRow", "SubagentGroupRow", "PlanRow", "RunningReviewRow", "ApprovalRow", "BackgroundWorkRow"]) exports[name] = () => null;
    `,
    "@/app/_components/Spinner": `const React = require("react"); exports.Spinner = () => React.createElement("span", null, "…");`,
    "@/components/ui/button": `
      const React = require("react");
      exports.Button = (props) => React.createElement("button", { type: props.type || "button", disabled: props.disabled, "aria-busy": props["aria-busy"], onClick: props.onClick, className: props.className }, props.children);
    `,
    "@/components/ui/decision-surface": `exports.DecisionButton = require("@/components/ui/button").Button;`,
    "@/components/ui/card": `
      const React = require("react");
      exports.Card = ({padding, ...props}) => React.createElement("div", props);
      exports.CardTitle = ({as, ...props}) => React.createElement(as || "h3", props);
    `,
    // 28 Nov 2026: the icon set is a folder since 26 Nov; the shared stub stands for it, as in the other fixtures.
    "@/components/ui/icons": CODEVALANCHE_ICON_STUB,
    // The shared door every screen request goes through since 27 Nov.
    "@/lib/client-runtime/codevalancheRouteRequest": await compile("lib/client-runtime/codevalancheRouteRequest.ts"),
    "@/lib/generated/contracts/agent-message/index.ts": await compile("lib/generated/contracts/agent-message/index.ts"),
    "lucide-react": `
      const React = require("react");
      const Icon = () => React.createElement("span", { "aria-hidden": "true" });
      for (const name of ["Ban", "Check", "Download", "ShieldQuestion"]) exports[name] = Icon;
    `,
    entry: ts.transpileModule(`
      import React from "react";
      import { createRoot } from "react-dom/client";
      import { CodevalancheResponseTimeline } from "timeline";
      import { AgentChatBlockingSlotProvider, useAgentChatBlockingSlot } from "./containers/agentChatBlockingSlot";
      const root = createRoot(document.getElementById("root"));
      const noop = () => undefined;
      // The composer's slot, registered the way the composer registers it.
      function ComposerBlockingSlot() {
        const { registerSlot } = useAgentChatBlockingSlot();
        return React.createElement("div", { ref: registerSlot, "data-codevalanche-composer-blocking-slot": "true" });
      }
      const projectionFor = (patch) => patch ? ({
        runId: null, status: "idle", recovery: null, pendingApproval: null, pendingRemoteApproval: null,
        externalDiff: null, externalDiffDecision: null, workspaceMutationAudit: null, pendingUserQuestion: null,
        childActivities: [], agentPlan: null, failedReason: null, ...patch,
      }) : null;
      globalThis.__consentHarness = {
        setPending: (pending) => { globalThis.__consentState.pending = pending; globalThis.__consentChanged(); },
        state: () => JSON.parse(JSON.stringify({ ...globalThis.__consentState, pending: undefined })),
        render: (input) => root.render(React.createElement(AgentChatBlockingSlotProvider, null, React.createElement(CodevalancheResponseTimeline, {
          projection: projectionFor(input.projection), runHistory: [], revertState: null,
          isRunningAgent: input.isRunningAgent, runningMode: "chat", runningStatusLabel: "Running desktop agent",
          runningElapsedMs: 0, selectedProviderDriverId: null, showLiveStatus: true, showChanges: true,
          runningReviewCompare: null, workspaceRevisionNotice: null, backgroundWorkRow: null,
          onBackgroundWorkAction: noop, onCancelDesktopAgentRun: noop, onRecoverDesktopAgentRun: noop,
          onReviewRunningChanges: noop, onSubmitProviderQuestion: noop, onApproveAgentRequest: noop,
          onDenyAgentRequest: noop, onRefreshWorkspaceRevisionNotice: noop, onDismissWorkspaceRevisionNotice: noop,
          workspaceId: "w1",
        }), React.createElement(ComposerBlockingSlot))),
      };
    `, { compilerOptions: { esModuleInterop: true, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText,
  }
  await addGeneratedContractModules(modules)
  const factories = Object.entries(modules).map(([id, source]) => (
    `${JSON.stringify(id)}: function(module, exports, require, process) {\n${source}\n}`
  )).join(",\n")
  return `
    (() => {
      globalThis.__consentState = { pending: [], fetches: 0, decisions: [], pollDelays: [], asks: [], ticks: 0, letGo: 0, revision: 0 };
      // The server's side of a held ask: every change of the pending list wakes the held asks.
      globalThis.__consentWaiters = [];
      globalThis.__consentChanged = () => {
        globalThis.__consentState.revision += 1;
        for (const answer of globalThis.__consentWaiters.splice(0)) answer();
      };
      const factories = { ${factories} };
      const cache = {};
      const process = { env: { NODE_ENV: "development" } };
      function require(id) {
        if (!Object.hasOwn(factories, id)) throw new Error("Unexpected conversation consent test dependency: " + id);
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
  var __consentHarness: {
    setPending: (pending: unknown[]) => void
    state: () => {
      fetches: number
      decisions: Array<Record<string, unknown>>
      pollDelays: number[]
      asks: Array<string | null>
      ticks: number
      letGo: number
    }
    render: (input: { isRunningAgent: boolean; projection: Record<string, unknown> | null }) => void
  }
  var __consentState: { pending: Array<{ id: string }>; asks: Array<string | null> }
}
