import assert from "node:assert/strict"
import fs from "node:fs/promises"
import path from "node:path"
import { createRequire } from "node:module"
import test from "node:test"
import { chromium } from "@playwright/test"
import ts from "typescript"

import { operationContracts } from "../../lib/generated/contracts/agent-actions/index.ts"
import { CODEVALANCHE_STUDIO_MESSAGES_EN } from "../../lib/localization/bundles/enStudio.ts"

const requireFromTest = createRequire(import.meta.url)
const ROOT = path.join(import.meta.dirname, "..", "..")

test("mounted recovery uses the engine's choices after reconnect and preserves legacy reads", async (t) => {
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  const page = await browser.newPage()
  const errors: string[] = []
  page.on("pageerror", error => errors.push(error.message))
  await page.setContent('<div id="root"></div>')
  await page.addScriptTag({ content: await bundle("recovery", {
    nativeRecovery: {
      a: { ok: true, outcomeUnknown: false, choices: ["verify", "stop"] },
      b: { ok: false, status: 403, error: "codevalanche_agent_run_workspace_not_authorized" },
    },
  }) })
  const recoveryUrl = (runId: string) => `/api/codevalanche-desktop/agent/runs/${runId}/recover`
  await page.waitForFunction(url => globalThis.__recoveryHarness.reads.includes(url), recoveryUrl("run_original"))
  assert.deepEqual(errors, [], "the real timeline loads")
  const choices = () => page.getByRole("button", { name: /^(Continue|Verify|Repeat|Stop)$/ }).allTextContents()
  await page.getByRole("button", { name: "Verify" }).waitFor()
  assert.deepEqual((await choices()).map(label => label.trim()), ["Verify", "Stop"])

  await page.evaluate(() => globalThis.__recoveryHarness.switchConversation())
  await page.waitForFunction(url => globalThis.__recoveryHarness.reads.includes(url), recoveryUrl("run_other"))
  assert.deepEqual(await choices(), [], "a refused first read cannot borrow choices or activate legacy decisions")

  await page.evaluate(() => {
    globalThis.__recoveryHarness.nativeRecovery.a = { ok: true, outcomeUnknown: false }
    globalThis.__recoveryHarness.switchConversation()
  })
  await page.getByRole("button", { name: "Continue" }).waitFor()
  assert.deepEqual((await choices()).map(label => label.trim()), ["Continue", "Verify", "Repeat", "Stop"],
    "an accepted response from an older engine still allows the legacy projection")
})

test("mounted recovery clears choices on a current 403 and ignores an older revision's refusal", async (t) => {
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  const page = await browser.newPage()
  await page.clock.install()
  await page.setContent('<div id="root"></div>')
  await page.addScriptTag({ content: await bundle("recovery", {
    nativeRecovery: { a: { ok: true, choices: ["verify", "stop"] } },
  }) })
  const choices = async () => (await page.getByRole("button", { name: /^(Continue|Verify|Repeat|Stop)$/ }).allTextContents())
    .map(label => label.trim())
  await page.getByRole("button", { name: "Verify" }).waitFor()
  assert.deepEqual(await choices(), ["Verify", "Stop"])

  await page.evaluate(() => {
    globalThis.__recoveryHarness.nativeRecovery.a = { ok: false, status: 403, error: "codevalanche_agent_run_workspace_not_authorized" }
  })
  await page.clock.runFor(5_100)
  assert.equal(await page.evaluate(() => globalThis.__recoveryHarness.reads.length), 2)
  assert.deepEqual(await choices(), [], "the same run's next refused read withdraws the accepted choices")

  await page.evaluate(() => {
    globalThis.__recoveryHarness.nativeRecovery.a = { ok: true, choices: ["stop"] }
  })
  await page.clock.runFor(5_100)
  assert.deepEqual(await choices(), ["Stop"], "the next accepted read recovers its choices")

  await page.evaluate(() => {
    const fetchNext = globalThis.fetch
    globalThis.fetch = () => {
      globalThis.fetch = fetchNext
      return new Promise(resolve => {
        globalThis.__recoveryHarness.refuseHeldRead = () => resolve(new Response(null, { status: 403 }))
      })
    }
  })
  await page.clock.runFor(5_100)
  assert.equal(await page.evaluate(() => typeof globalThis.__recoveryHarness.refuseHeldRead), "function")
  await page.evaluate(() => {
    globalThis.__recoveryHarness.nativeRecovery.a = { ok: true, choices: ["verify"] }
    globalThis.__recoveryHarness.update({ nativeSnapshotSeq: 5 })
  })
  await page.getByRole("button", { name: "Verify" }).waitFor()
  await page.evaluate(() => globalThis.__recoveryHarness.refuseHeldRead!())
  await page.clock.runFor(50)
  assert.deepEqual(await choices(), ["Verify"], "a late 403 cannot clear a newer accepted revision")

  await page.evaluate(() => {
    globalThis.__recoveryHarness.nativeRecovery.a = { ok: true, choices: [], outcomeUnknown: true }
  })
  await page.clock.runFor(5_100)
  assert.deepEqual(await choices(), [], "an explicitly empty list remains authoritative")
})

test("mounted recovery: Stop reaches the interrupted run while Continue admission is pending", async (t) => {
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  const page = await browser.newPage()
  const errors: string[] = []
  page.on("pageerror", error => errors.push(error.message))
  await page.setContent('<div id="root"></div>')
  await page.addScriptTag({ content: await bundle() })
  assert.deepEqual(errors, [], "the real components load")
  await page.getByRole("button", { name: "Continue" }).click()
  await page.waitForFunction(() => globalThis.__recoveryHarness.decisions.includes("continue"))
  assert.equal(await page.getByRole("button", { name: "Stop" }).isEnabled(), true,
    "Stop stays actionable while the Continue request has not settled")
  await page.getByRole("button", { name: "Stop" }).click()
  await page.waitForFunction(() => globalThis.__recoveryHarness.decisions.includes("stop"), null, { timeout: 1_500 })
  assert.deepEqual(await page.evaluate(() => globalThis.__recoveryHarness.decisions), ["continue", "stop"],
    "Stop is sent against the interrupted run before Continue answers")
  await page.evaluate(() => globalThis.__recoveryHarness.releaseContinue())
  assert.deepEqual(errors, [])
})

test("switching conversations remounts the timeline so A's pending action cannot block B", async (t) => {
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  const page = await browser.newPage()
  await page.setContent('<div id="root"></div>')
  await page.addScriptTag({ content: await bundle() })
  await page.getByRole("button", { name: "Continue" }).click()
  await page.waitForFunction(() => globalThis.__recoveryHarness.routed.includes("a:continue"))
  await page.evaluate(() => globalThis.__recoveryHarness.switchConversation())
  await page.waitForFunction(() => globalThis.__recoveryHarness.currentConversationId === "b")
  assert.equal(await page.getByRole("button", { name: "Verify" }).isEnabled(), true,
    "A's pending Continue must not disable B's actions")
  await page.getByRole("button", { name: "Verify" }).click()
  await page.waitForFunction(() => globalThis.__recoveryHarness.routed.includes("b:verify"))
  assert.deepEqual(await page.evaluate(() => globalThis.__recoveryHarness.routed), ["a:continue", "b:verify"])
  await page.evaluate(() => globalThis.__recoveryHarness.releaseContinue())
})

test("switching two live conversations resets the provider mark to B's run", async (t) => {
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  const page = await browser.newPage()
  await page.setContent('<div id="root"></div>')
  // The composer keeps showing A's Codex across the switch render, as it does
  // until B's own selection is restored: only B's run may name B's vendor.
  await page.addScriptTag({ content: await bundle("running", {
    selected: "codex", runIdentity: { a: "codex", b: "anthropic-cli" },
  }) })
  assert.equal(await page.getByTestId("provider-mark").innerText(), "codex")
  await page.evaluate(() => globalThis.__recoveryHarness.switchConversation())
  await page.waitForFunction(() => globalThis.__recoveryHarness.currentConversationId === "b")
  assert.equal(await page.getByTestId("provider-mark").innerText(), "anthropic-cli")
})

// Owner, 11 Oct 2026 (EXE 0.2.9132): Claude Opus 5.5 running in one
// conversation, a Codex model picked in another, and back -- the Working row
// drew the Codex mark over the still-running Claude run.
test("returning to a running Claude conversation while the composer still shows Codex keeps the Claude mark", async (t) => {
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  const page = await browser.newPage()
  const errors: string[] = []
  page.on("pageerror", error => errors.push(error.message))
  await page.setContent('<div id="root"></div>')
  await page.addScriptTag({ content: await bundle("running", {
    conversationId: "b", selected: "codex", runIdentity: { a: "anthropic-cli", b: "codex" },
  }) })
  assert.equal(await page.getByTestId("provider-mark").innerText(), "codex")
  // Back to A. The composer still shows the Codex model picked in B.
  await page.evaluate(() => globalThis.__recoveryHarness.switchConversation())
  await page.waitForFunction(() => globalThis.__recoveryHarness.currentConversationId === "a")
  assert.equal(await page.getByTestId("provider-mark").innerText(), "anthropic-cli",
    "the remounted Working row named the composer's vendor, not the run's")
  // The composer restores A's own Opus, then the user picks Codex for the next
  // turn while A is still running: neither repaints the running row.
  for (const selected of ["anthropic-cli", "codex"]) {
    await page.evaluate(next => globalThis.__recoveryHarness.update({ selected: next }), selected)
    await page.waitForFunction(next => globalThis.__recoveryHarness.renderedSelection === next, selected)
    assert.equal(await page.getByTestId("provider-mark").innerText(), "anthropic-cli",
      `a picker change to ${selected} mid-run repainted the running row`)
  }
  assert.deepEqual(errors, [])
})

test("a mid-run remount names no vendor until the run's own identity is known", async (t) => {
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  const page = await browser.newPage()
  await page.setContent('<div id="root"></div>')
  await page.addScriptTag({ content: await bundle("running", {
    conversationId: "b", selected: "codex", runIdentity: { b: "codex" },
  }) })
  await page.evaluate(() => globalThis.__recoveryHarness.switchConversation())
  await page.waitForFunction(() => globalThis.__recoveryHarness.currentConversationId === "a")
  // A's record is not read yet and A has no pending turn here: the composer's
  // Codex proves nothing about a run this mount did not see start.
  assert.equal(await page.getByTestId("provider-mark").innerText(), "",
    "a mount that did not see the run start latched the composer's selection")
  // The conversation's own pending turn names it before the record arrives...
  await page.evaluate(() => globalThis.__recoveryHarness.update({ pending: { a: "anthropic-cli" } }))
  await page.waitForFunction(() => globalThis.__recoveryHarness.renderedPending === "anthropic-cli")
  assert.equal(await page.getByTestId("provider-mark").innerText(), "anthropic-cli")
  // ...and the record, once read, is the answer.
  await page.evaluate(() => globalThis.__recoveryHarness.update({ pending: {}, runIdentity: { a: "anthropic-cli", b: "codex" } }))
  await page.waitForFunction(() => globalThis.__recoveryHarness.renderedPending === null)
  assert.equal(await page.getByTestId("provider-mark").innerText(), "anthropic-cli")
})

type RecoveryRead = { ok: boolean; status?: number; outcomeUnknown?: boolean; choices?: string[]; error?: string }

type HarnessInitialView = {
  conversationId?: "a" | "b"
  /** The composer's provider; absent = each conversation's own (a: codex, b: anthropic-cli). */
  selected?: string | null
  /** The run identity each conversation's projection carries. */
  runIdentity?: Record<string, string>
  /** The driver each conversation's pending turn was handed. */
  pending?: Record<string, string>
  nativeRecovery?: Record<string, RecoveryRead>
}

async function bundle(mode: "recovery" | "running" = "recovery", initialView: HarnessInitialView = {}) {
  const runtime = async (name: string, file: string) => fs.readFile(
    path.join(path.dirname(requireFromTest.resolve(`${name}/package.json`)), "cjs", file), "utf8")
  const compile = async (file: string) => ts.transpileModule(await fs.readFile(path.join(ROOT, file), "utf8"), {
    fileName: file,
    compilerOptions: { esModuleInterop: true, jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText
  const [react, jsxRuntime, reactDom, reactDomClient, scheduler] = await Promise.all([
    runtime("react", "react.development.js"), runtime("react", "react-jsx-runtime.development.js"),
    runtime("react-dom", "react-dom.development.js"), runtime("react-dom", "react-dom-client.development.js"),
    runtime("scheduler", "scheduler.development.js"),
  ])
  const translator = `
    const copy = ${JSON.stringify(CODEVALANCHE_STUDIO_MESSAGES_EN)};
    exports.translateCodevalancheStudio = key => copy[key] ?? key;
  `
  // The REAL mark module and its identity tables: the provider the row names is
  // decided by the shipped hook, not by a re-typed copy of it.
  const providerIdentity = await compile("lib/ai/providerIdentity.ts")
  const providerBrandIdentity = await compile("lib/ui/provider-brand-identity.ts")
  const agentWorkingMotion = await compile("lib/ui/agent-working-motion.ts")
  const modules: Record<string, string> = {
    react, "react/jsx-runtime": jsxRuntime, "react-dom": reactDom, "react-dom/client": reactDomClient, scheduler,
    timeline: await compile("app/studio/_components/CodevalancheResponseTimeline.tsx"),
    "./containers/agentChatStopFeedback": await compile("app/studio/_components/containers/agentChatStopFeedback.ts"),
    "../../../lib/agent/codevalancheAgentRunStatusTable.ts": await compile("lib/agent/codevalancheAgentRunStatusTable.ts"),
    "../../../../lib/agent/codevalancheAgentRunStatusTable.ts": 'module.exports = require("../../../lib/agent/codevalancheAgentRunStatusTable.ts");',
    "@/lib/ui/browserTimer": await compile("lib/ui/browserTimer.ts"),
    "./uiDomainErrors.ts": await compile("lib/ui/uiDomainErrors.ts"),
    "@/lib/ui/conversation-styles": await compile("lib/ui/conversation-styles.ts"),
    // What the timeline gained since this fixture was written: the elicitation card (not shown here), its reader
    // the request anchors and the route door the recovery read goes through (the REAL modules).
    "./CodevalancheStudioElicitationCard": "exports.CodevalancheStudioElicitationCard = () => null;",
    "@/lib/agent/codevalancheAgentElicitation": await compile("lib/agent/codevalancheAgentElicitation.ts"),
    // The question limits it reads: the REAL generated values, as data.
    "../generated/contracts/agent-actions/index.ts": `exports.operationContracts = ${JSON.stringify(operationContracts)};`,
    "@/lib/agent/codevalancheRunRecoveryRead": await compile("lib/agent/codevalancheRunRecoveryRead.ts"),
    "./codevalancheStudioRequestDrafts": await compile("app/studio/_components/codevalancheStudioRequestDrafts.ts"),
    "@/lib/agent/codevalancheAgentStudioPendingApproval": `exports.listCodevalancheAgentStudioPendingApprovals = projection => projection?.pendingApproval ? [...(projection.olderPendingApprovals ?? []), projection.pendingApproval] : [];`,
    "./codevalancheStudioRequestAnchor": await compile("app/studio/_components/codevalancheStudioRequestAnchor.ts"),
    "./codevalancheStudioMissingRequest.ts": await compile("app/studio/_components/codevalancheStudioMissingRequest.ts"),
    // A link to an old message asks the transcript for it (the REAL modules; nothing is asked here).
    "./codevalancheStudioMessageReach.ts": await compile("app/studio/_components/codevalancheStudioMessageReach.ts"),
    "./transcript/revealRequest.ts": await compile("app/studio/_components/transcript/revealRequest.ts"),
    // No Quick Ask window here: nothing was asked for from outside the page.
    "@/lib/desktop/codevalancheDesktopQuickAsk.ts": "exports.readCodevalancheDesktopShellRequestRef = () => null;",
    "@/lib/client-runtime/codevalancheRouteRequest": await compile("lib/client-runtime/codevalancheRouteRequest.ts"),
    "@/lib/generated/contracts/agent-message/index.ts": await compile("lib/generated/contracts/agent-message/index.ts"),
    // The icons moved to the library's own folder (26 Nov 2026).
    "@/components/ui/icons": "const React = require(\"react\"); module.exports = new Proxy({}, { get: (_target, name) => name === \"__esModule\" ? true : () => React.createElement(\"span\") });",
    // The recovery row's buttons are the library's decision buttons (the REAL module), over this file's button.
    "@/components/ui/decision-surface": await compile("components/ui/decision-surface.tsx"),
    "./button": "module.exports = require(\"@/components/ui/button\");",
    "./card": "const React = require(\"react\"); exports.Card = ({ variant, padding, children, ...props }) => React.createElement(\"div\", props, children);",
    "@/lib/utils": "exports.cn = (...parts) => parts.filter(Boolean).join(\" \");",
    "./CodevalancheResponseTimelineRecoveryRows": await compile("app/studio/_components/CodevalancheResponseTimelineRecoveryRows.tsx"),
    "./CodevalancheResponseTimelinePrimitives": await compile("app/studio/_components/CodevalancheResponseTimelinePrimitives.tsx"),
    // 3bb0314ce: the timeline reads its approval portal slot from this context
    // (unowned here, so blocking rows render in place). The real module, not a stub.
    "./containers/agentChatBlockingSlot": await compile("app/studio/_components/containers/agentChatBlockingSlot.tsx"),
    "./codevalancheResponseTimelineModel": `
      exports.isCodevalancheConversationRunLive = input => Boolean(input.isRunningAgent)
        || (Boolean(input.projection?.runId) && input.projection?.status === "running");
      exports.selectCodevalancheBrowserConsentsForConversation = () => [];
      exports.buildCodevalancheResponseTimelineParts = input => input.projection?.status === "running" ? [{
        kind: "live", id: "live:" + input.projection.runId, label: "Working", detail: null,
        durationLabel: null, tone: "running", canCancel: true, cancelRequested: false,
      }] : input.projection?.status === "interrupted" ? [{
        kind: "recovery", id: "recovery:" + input.projection.runId + ":tool_1", uncertainToolCallId: "tool_1",
        lastConfirmedToolCallId: null, verification: "required", choices: ["continue", "verify", "repeat", "stop"], checkLines: [],
      }] : [];
    `,
    "./codevalancheStudioBrowserConsentWatch": `exports.useCodevalancheStudioBrowserConsentRequests = () => []; exports.codevalancheStudioBrowserConsentWatch = {};`,
    "./AgentWorkingMark.tsx": await compile("app/studio/_components/AgentWorkingMark.tsx"),
    "../../../lib/ai/providerIdentity.ts": providerIdentity,
    "../ai/providerIdentity.ts": providerIdentity,
    "../../../lib/ui/provider-brand-identity.ts": providerBrandIdentity,
    "./provider-brand-identity.ts": providerBrandIdentity,
    "../../../lib/ui/agent-working-motion.ts": agentWorkingMotion,
    "./ProviderIcon.tsx": `exports.ProviderIcon = () => null;`,
    "./CodevalancheResponseTimelineBrowserConsentRow": `exports.BrowserConsentRow = () => null;`,
    "./CodevalancheResponseTimelineProviderQuestionRow": `exports.ProviderQuestionRow = () => null;`,
    "./CodevalancheVercelCards.tsx": `exports.VercelResultCard = () => null;`,
    "./CodevalancheAgentRunSteps": `exports.AgentRunStepsLiveSlot = () => null;`,
    "./useCodevalancheCoordinatorStepsPlan.ts": `exports.useCodevalancheCoordinatorStepsPlan = () => null;`,
    "./codevalanchePlanAfterMessageModel.ts": await compile("app/studio/_components/codevalanchePlanAfterMessageModel.ts"),
    "../../../lib/localization/codevalancheStudioLocalization.ts": translator,
    "./workspaceRevisionNoticeModel": `exports.buildWorkspaceRevisionNoticePresentation = () => ({summary:""});`,
    "./CodevalancheResponseTimelineRunRows": `for (const name of ["ChangesRow", "SubagentGroupRow", "PlanRow", "RunningReviewRow", "ApprovalRow", "BackgroundWorkRow"]) exports[name] = () => null;
      const React = require("react"); exports.LiveRow = props => React.createElement("span", { "data-testid": "provider-mark" }, props.providerDriverId);`,
    "@/lib/localization/codevalancheStudioLocalization": translator,
    "@/components/ui/button": `const React = require("react"); exports.Button = props => React.createElement("button", {type:"button", disabled:props.disabled, onClick:props.onClick}, props.children);`,
    "lucide-react": `const React = require("react"); const Icon = () => React.createElement("span"); for (const name of ["Activity", "CircleAlert", "Play", "RefreshCcw", "SearchCheck", "Square", "X"]) exports[name] = Icon;`,
    entry: ts.transpileModule(`
      import React from "react";
      import { createRoot } from "react-dom/client";
      import { CodevalancheResponseTimeline } from "timeline";
      const mode = ${JSON.stringify(mode)};
      const initialView = ${JSON.stringify(initialView)};
      let release;
      const heldContinue = new Promise(resolve => { release = resolve; });
      const nativeRecovery = initialView.nativeRecovery ?? {};
      globalThis.__recoveryHarness = { decisions: [], routed: [], reads: [], nativeRecovery, releaseContinue: () => release(), switchConversation: () => {}, update: () => {},
        currentConversationId: initialView.conversationId ?? "a", renderedSelection: null, renderedPending: null };
      globalThis.fetch = async url => {
        const path = String(url);
        const response = nativeRecovery[path.includes("run_original") ? "a" : "b"] ?? { ok: true, outcomeUnknown: false };
        globalThis.__recoveryHarness.reads.push(path);
        return { ok: response.ok, status: response.status ?? (response.ok ? 200 : 503), json: async () => response };
      };
      const noop = () => undefined;
      function App() {
        const [view, setView] = React.useState({
          conversationId: initialView.conversationId ?? "a",
          selected: initialView.selected ?? null,
          runIdentity: initialView.runIdentity ?? {},
          pending: initialView.pending ?? {},
          nativeSnapshotSeq: 4,
        });
        const conversationId = view.conversationId;
        const selectedProviderDriverId = view.selected ?? (conversationId === "a" ? "codex" : "anthropic-cli");
        const pendingPromptProviderDriverId = view.pending[conversationId] ?? null;
        const runIdentity = view.runIdentity[conversationId];
        globalThis.__recoveryHarness.switchConversation = () => setView(current => ({ ...current, conversationId: current.conversationId === "a" ? "b" : "a" }));
        globalThis.__recoveryHarness.update = patch => setView(current => ({ ...current, ...patch }));
        globalThis.__recoveryHarness.currentConversationId = conversationId;
        globalThis.__recoveryHarness.renderedSelection = selectedProviderDriverId;
        globalThis.__recoveryHarness.renderedPending = pendingPromptProviderDriverId;
        return React.createElement(CodevalancheResponseTimeline, {
        key: JSON.stringify(["workspace", conversationId]),
        conversationId, workspaceId: "workspace",
        projection: { runId: conversationId === "a" ? "run_original" : "run_other", status: mode === "running" ? "running" : "interrupted", recovery: { uncertainToolCallId: "tool_1" },
          ...(initialView.nativeRecovery ? { nativeRunStatus: "interrupted", nativeSnapshotSeq: view.nativeSnapshotSeq } : {}),
          ...(runIdentity ? { runProviderDriverId: runIdentity } : {}) },
        runHistory: [], revertState: null, isRunningAgent: mode === "running", runningMode: "chat", runningStatusLabel: "",
        runningElapsedMs: 0, selectedProviderDriverId, pendingPromptProviderDriverId, showLiveStatus: true, showChanges: true,
        runningReviewCompare: null, workspaceRevisionNotice: null, backgroundWorkRow: null,
        onBackgroundWorkAction: noop, onCancelDesktopAgentRun: noop,
        onRecoverDesktopAgentRun: decision => {
          globalThis.__recoveryHarness.decisions.push(decision);
          globalThis.__recoveryHarness.routed.push(conversationId + ":" + decision);
          return decision === "continue" && conversationId === "a" ? heldContinue : Promise.resolve();
        },
        onReviewRunningChanges: noop, onSubmitProviderQuestion: noop, onApproveAgentRequest: noop,
        onDenyAgentRequest: noop, onRefreshWorkspaceRevisionNotice: noop, onDismissWorkspaceRevisionNotice: noop,
        });
      }
      createRoot(document.getElementById("root")).render(React.createElement(App));
    `, { compilerOptions: { esModuleInterop: true, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText,
  }
  const factories = Object.entries(modules).map(([id, source]) =>
    `${JSON.stringify(id)}: function(module, exports, require, process) {\n${source}\n}`).join(",\n")
  return `(() => {
    const factories = { ${factories} }; const cache = {}; const process = { env: { NODE_ENV: "development" } };
    function require(id) {
      if (!Object.hasOwn(factories, id)) throw new Error("Unexpected recovery test dependency: " + id);
      if (cache[id]) return cache[id].exports;
      const module = { exports: {} }; cache[id] = module;
      factories[id](module, module.exports, require, process); return module.exports;
    }
    require("entry");
  })();`
}

declare global {
  var __recoveryHarness: {
    decisions: string[]; routed: string[]; releaseContinue: () => void; switchConversation: () => void; currentConversationId: string
    reads: string[]; nativeRecovery: Record<string, RecoveryRead>
    refuseHeldRead?: () => void
    update: (patch: { selected?: string | null; runIdentity?: Record<string, string>; pending?: Record<string, string>; nativeSnapshotSeq?: number }) => void
    renderedSelection: string | null; renderedPending: string | null
  }
}

test('ASTRA57: interrupted recovery observation parks hidden and refreshes on return', async t => {
  const browser=await chromium.launch({headless:true})
  t.after(()=>browser.close())
  const page=await browser.newPage()
  await page.clock.install()
  await page.setContent('<div id="root"></div>')
  await page.addScriptTag({content:await bundle()})
  await page.getByRole('button',{name:'Continue'}).waitFor()
  await page.evaluate(()=>{
    const original=globalThis.fetch
    ;(globalThis as any).__astra57RecoveryReads=0
    globalThis.fetch=(...args)=>{(globalThis as any).__astra57RecoveryReads++;return original(...args)}
    Object.defineProperty(document,'visibilityState',{configurable:true,value:'hidden'})
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await page.clock.runFor(20_000)
  assert.equal(await page.evaluate(()=>(globalThis as any).__astra57RecoveryReads),0,'hidden recovery must not ask its route')
  await page.evaluate(()=>{Object.defineProperty(document,'visibilityState',{configurable:true,value:'visible'});document.dispatchEvent(new Event('visibilitychange'))})
  await page.waitForTimeout(50)
  assert.equal(await page.evaluate(()=>(globalThis as any).__astra57RecoveryReads),1)
  assert.equal(await page.getByRole('button',{name:'Continue'}).isEnabled(),true)
})
