import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"
import type { Locator } from "@playwright/test"
import {
  buildCodevalancheChromiumBundle,
  CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
  CODEVALANCHE_ICON_STUB,
  openCodevalancheChromiumBundle,
} from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { motionRegressionCss } from "../_helpers/codevalancheMotionRegression.mts"

/**
 * A half-filled answer to a waiting agent: what the person picked and typed, before it is sent.
 *
 * REAL here: the conversation switch (`useStudioConversationResourceOwner`, with the project switch
 * through the Studio bootstrap), the transcript with the response timeline it keys by conversation,
 * the slot above the composer, the projection of each run's own events, the answer sends, and the
 * "Waiting on you" panel with its cards and Undo. Stood in for: the desktop server (`window.fetch`),
 * and the container and chat panel around them, which only pass the props through.
 */

const ENTRY = `
  import React from "react";
  import { createRoot } from "react-dom/client";
  import { CodevalancheStudioChatTranscriptView } from "@/app/studio/_components/CodevalancheStudioChatTranscriptView";
  import { CodevalancheStudioSidebarDecisions } from "@/app/studio/_components/CodevalancheStudioSidebarDecisions";
  import { CodevalancheStudioDecisionsPopover } from "@/app/studio/_components/CodevalancheStudioDecisionsPopover";
  import { buildCodevalancheStudioDecisions } from "@/app/studio/_components/codevalancheStudioDecisionsModel";
  import { useCodevalancheStudioDecisionSends } from "@/app/studio/_components/codevalancheStudioDecisionSends";
  import { AgentChatBlockingSlotProvider, useAgentChatBlockingSlot } from "@/app/studio/_components/containers/agentChatBlockingSlot";
  import { sendCodevalancheAgentApprovalAnswer, sendCodevalancheAgentElicitationAnswer, sendCodevalancheAgentQuestionAnswer } from "@/app/studio/_components/containers/agentChatHumanAnswerSend";
  import { buildStudioConversationAuthorityProjectionKey, useStudioConversationOwnedRecord } from "@/app/studio/_components/containers/studioConversationProjectionState";
  import { buildCodevalancheStudioConversationRevision } from "@/app/studio/_components/containers/studioConversationResource";
  import { useStudioConversationResourceOwner } from "@/app/studio/_components/useStudioConversationResourceOwner";
  import { loadCodevalancheStudioBootstrap } from "@/app/studio/_components/boot/loadCodevalancheStudioBootstrap";
  import { canCodevalancheStudioUseMountedConversationRoute } from "@/app/studio/_components/boot/codevalancheStudioBootstrapRoute";
  import { useCodevalancheTranscriptWindow } from "@/app/studio/_components/transcript/useCodevalancheTranscriptWindow.ts";
  import { deriveTranscriptRows, planTranscriptForkPresentation } from "@/app/studio/_components/transcript/timelineRowModel";
  import { buildCodevalancheStudioComposerFollowUpNotice } from "@/app/studio/_components/codevalancheStudioComposerFollowUpNoticeModel";
  import { windowRunState as replayCodevalancheAgentRunState } from "@/tests/_helpers/windowRunStates";
  import { buildCodevalancheAgentStudioProjection } from "@/lib/agent/codevalancheAgentStudioProjection";
  import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization";

  if (!crypto.randomUUID) crypto.randomUUID = () => "00000000-0000-4000-8000-" + Math.random().toString(16).slice(2, 14).padEnd(12, "0");
  const AT = "2026-12-23T08:00:00.000Z";
  const noop = () => {}, noopAsync = async () => undefined;

  const workspace = (id) => ({ id, name: "Project " + id, rootDir: "C:/lab/" + id, templateId: "general_code_project", createdAt: AT });
  const workspaces = { "ws-1": workspace("ws-1"), "ws-2": workspace("ws-2") };
  // The same conversation id in both projects: only the project tells them apart.
  const threads = ["ws-1::conv-A", "ws-1::conv-B", "ws-1::conv-A-copy", "ws-2::conv-A", ...Array.from({ length: 20 }, (_, index) => "ws-1::conv-" + (index + 1))];
  const entriesOf = (key) => [{ id: "message-" + key, kind: "user", title: "You", body: "Work in " + key, createdAt: AT, status: "neutral",
    changedPaths: [], changedFiles: [], changedFileDiffs: [], coordinationFileDiffs: [] }];
  const summaryOf = (key) => { const [workspaceId, id] = key.split("::");
    return { id, workspaceId, title: "Chat " + id, archived: false, updatedAt: AT, lastActivityOrder: "1", lastRunId: null } };

  // account|workspace::conversation -> the run that waits there, as its own events tell it.
  const lab = window.lab = { runs: {}, posts: [], stops: 0, errors: [], refuse: null, hold: false, publish: noop };
  let runNumber = 0;
  const ownerOf = (runId) => Object.keys(lab.runs).find((key) => lab.runs[key]?.runId === runId);
  function projectionOf(key) {
    const run = lab.runs[key];
    return run ? buildCodevalancheAgentStudioProjection({ state: replayCodevalancheAgentRunState(run.events), events: run.events }) : null;
  }
  const waits = (projection) => projection?.pendingUserQuestion?.status === "waiting" || !!projection?.pendingApproval;
  const append = (run, kind, payload) => {
    const seq = run.events.length + 1;
    run.events = [...run.events, { v: 1, id: run.runId + seq, runId: run.runId, seq, ts: new Date(Date.parse(AT) + seq * 1000).toISOString(), payloadV: 1, kind, payload }];
  };
  // The run goes on without its request: cancelled, answered elsewhere, or replaced by the next one.
  const settle = (run) => {
    const { kind, payload } = run.events.at(-1);
    if (kind === "user_question.requested") append(run, "user_question.cancelled", { requestId: payload.requestId, toolCallId: payload.toolCallId, providerId: payload.providerId, reason: "withdrawn" });
    if (kind === "approval.requested") append(run, "approval.rejected", { approvalId: payload.approvalId, scope: payload.scope });
  };
  lab.ask = (key, kind, payload, runId = "run-" + ++runNumber) => {
    const [workspaceId, conversationId] = key.split("|")[1].split("::");
    if (lab.runs[key]?.runId === runId) settle(lab.runs[key]);
    else {
      lab.runs[key] = { runId, workspaceId, conversationId, events: [] };
      append(lab.runs[key], "run.started", { prompt: "Go", permissionSnapshot: [], workspace: { id: workspaceId, conversationId } });
    }
    append(lab.runs[key], kind, payload);
    lab.publish(key);
  };
  // The same turn asks for one more thing while the earlier request still waits.
  lab.also = (key, kind, payload) => { append(lab.runs[key], kind, payload); lab.publish(key); };
  lab.withdraw = (key) => { settle(lab.runs[key]); lab.publish(key); };

  const json = (body, status = 200) => Response.json(body, { status });
  window.fetch = async (address, init = {}) => {
    const url = new URL(typeof address === "string" ? address : address.url ?? String(address), location.href), path = url.pathname;
    if (path.includes("/agent/runs/") && init.method === "POST") {
      const runId = path.split("/").at(-2);
      lab.posts.push({ runId, route: path.split("/").at(-1), body: JSON.parse(init.body) });
      if (lab.hold) await new Promise(noop);
      if (lab.refuse) return json({ ok: false, error: lab.refuse }, 503);
      const key = ownerOf(runId);
      if (key) lab.withdraw(key);
      return json({ ok: true, runId, state: { runId, status: "running" } });
    }
    if (path === "/api/codevalanche/workspaces") return json({ ok: true, workspaces: Object.values(workspaces) });
    const [, workspaceId, leaf] = path.match(/^\\/api\\/codevalanche\\/workspaces\\/([^/]+)(?:\\/([^/]+))?$/) ?? [];
    if (workspaceId && !leaf) return json({ ok: true, workspace: workspaces[workspaceId], studioModelPreference: null });
    if (leaf === "conversations") return json({ ok: true, conversations: threads.filter((key) => key.startsWith(workspaceId + "::")).map(summaryOf) });
    if (leaf === "conversation") {
      const conversationId = url.searchParams.get("conversationId"), key = workspaceId + "::" + conversationId, entries = entriesOf(key);
      return json({ ok: true, revision: buildCodevalancheStudioConversationRevision(summaryOf(key)),
        page: { total: 1, returned: 1, olderRemaining: 0, limit: 120, revisionChanged: false },
        slice: { workspaceId, selectedConversationId: conversationId, selectedConversationArchived: false,
          conversationReport: { workspaceId, entries, entryTotal: 1, entriesTruncated: false }, agentLoopHistory: [], startProvenance: null } });
    }
    return json({ ok: true, settings: {}, items: [], runs: [], requests: [], openActions: [] });
  };
  history.replaceState(null, "", "/studio?workspaceId=ws-1&conversationId=conv-A");
  const push = history.pushState.bind(history);
  history.pushState = (...args) => { push(...args); window.dispatchEvent(new Event("lab-route")); };

  function Slot() {
    const { registerSlot } = useAgentChatBlockingSlot();
    return <div ref={registerSlot} data-testid="composer-slot" style={{ flexShrink: 0 }} />;
  }

  function Chat({ subject, selected, projection, republish }) {
    const { translator } = useCodevalancheStudioLocalization();
    const { workspace, selectedConversationId: conversationId, conversationReport: { entries } } = selected;
    const scrollRef = React.useRef(null), spacerRef = React.useRef(null);
    const chatInputRef = React.useRef(null);
    const turns = entries.map((entry) => ({ id: entry.id, role: "user", source: "server", serverEntry: entry, localEntry: null, body: entry.body }));
    const transcriptWindow = useCodevalancheTranscriptWindow({ conversationKey: conversationId, totalTurns: turns.length,
      turnMessageIds: turns.map((turn) => turn.id), hasUnreadHistory: false, onRevealUnreadHistory: noop });
    const origin = planTranscriptForkPresentation(deriveTranscriptRows(entries.map((entry) => ({ id: entry.id, kind: "message" })),
      { currentTaskId: conversationId, surfaceId: "chat" }), conversationId);
    // As the run-control actions do: a refused answer leaves the run as the server has it, and the card with it.
    const answered = async (sending) => {
      const outcome = await sending;
      if (outcome && !outcome.ok) lab.errors.push(outcome.message);
      republish();
    };
    const waiting = waits(projection);
    const input = {
      composerDraftStorageSubject: subject, selectedWorkspace: workspace, workspaces: Object.values(workspaces), conversationId, intakeReport: null,
      conversation: { id: conversationId, workspaceId: workspace.id, title: conversationId, entries }, agentLoopHistory: [], activityLedger: null,
      latestRun: null, runPlan: null, showInitialBrief: false, pendingPrompt: null, pendingPromptCreatedAt: null, pendingPromptAttachments: [],
      pendingPromptProviderDriverId: null, queuedPrompts: [], localEntries: [], workspaceRevisionNotice: null, chatModelNotices: [],
      desktopAgentProjection: projection, contextOccupancySnapshot: null, desktopAgentRunHistory: [], followUpCapability: null, followUpSteers: [],
      followUpHarnessLabel: null, desktopAgentRevertState: null, runningStatusLabel: "Working", runningMode: "write", runningElapsedMs: 0,
      latestReviewCompare: null, latestReviewRunId: null, runningReviewCompare: null, copiedChatMessageId: null, collapsedChangedFilesByMessageId: {},
      showScrollToBottom: false, chatInputRef, chatScrollRef: scrollRef, anchorSpacerRef: spacerRef, isRunningAgent: waiting, selectedChatModel: null,
      selectedChatModelId: "", lifecycleAction: null, aiReviewDecisions: {}, aiReviewComments: {}, backgroundWorkRow: null,
      historyIncomplete: false, historyLoading: false, historyOlderRemaining: 0, onScroll: noop, onWheel: noop, onScrollToBottom: noop,
      onCancelDesktopAgentRun: async () => { lab.stops += 1; lab.withdraw(ownerOf(projection.runId)); }, onRecoverDesktopAgentRun: noop,
      onSubmitDesktopAgentUserQuestion: (answers) => answered(sendCodevalancheAgentQuestionAnswer({ projection, answers })),
      onAnswerDesktopAgentElicitation: (answer) => answered(sendCodevalancheAgentElicitationAnswer({ projection, answer })),
      onApproveDesktopAgentApproval: (approvalId, scope) => answered(sendCodevalancheAgentApprovalAnswer({ projection, approvalId, scope, choice: "once" })),
      onDenyDesktopAgentApproval: (approvalId, scope, reason) => answered(sendCodevalancheAgentApprovalAnswer({ projection, approvalId, scope, choice: "deny", reason })),
      onReviewRunningChanges: noop, onRefreshWorkspaceRevisionNotice: noop, onDismissWorkspaceRevisionNotice: noop, onBackgroundWorkAction: noop,
      onRetryHistory: noop, onRequestWholeHistory: noop, onCopyChatMessage: noop, onBranchChatMessage: noop, onToggleChangedFiles: noop,
      onUndoChangedFiles: noop, onReviewFileDecision: noop, onReviewHunkDecision: noop, onApplyHunkChoices: noopAsync,
      onReviewHunkComment: noopAsync, onReviewHunkCommentEdit: noopAsync, onReviewHunkCommentDelete: noopAsync,
    };
    return <AgentChatBlockingSlotProvider>
      <main data-testid="chat" data-conversation={workspace.id + "::" + conversationId} style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column" }}>
        <div style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column" }}>
          <CodevalancheStudioChatTranscriptView input={input} chatTranscriptSurfaceId="chat" conversationEntries={entries} collapsedConversationTurns={[]}
            deferredTranscriptSize={turns.length} followUpNotice={buildCodevalancheStudioComposerFollowUpNotice({ isRunningAgent: waiting, capability: null, steers: [], harnessLabel: null })}
            handleQuoteSelection={noop} hasVisibleThreadContent isNewConversationDraft={false} latestRunAlreadyInConversation={false} openAttachmentPreview={noop}
            pendingPromptAlreadyInConversation={false} renderedConversationTurns={turns} selectedChatModelDriverId={null}
            shouldRenderResponseTimeline={waiting} shouldShowActivityLedgerInThread={false} studioTranslator={translator}
            terminalVerdictAlreadyInTranscript={false} transcriptOriginLabelByEntryId={origin.labels} transcriptOriginPresentation={origin}
            transcriptWindow={transcriptWindow} visibleConversationTurns={turns} visibleLocalEntries={[]} />
        </div>
        <Slot />
      </main>
    </AgentChatBlockingSlotProvider>;
  }

  /** The Coordinator header's "Waiting on you" button and its panel, for the project on screen. */
  function Waiting({ account, workspaceId }) {
    const [anchor, setAnchor] = React.useState(null), [open, setOpen] = React.useState(false);
    const prefix = workspaceId + "|";
    const hidden = new Set(useCodevalancheStudioDecisionSends().filter((send) => send.key.startsWith(prefix)).map((send) => send.key.slice(prefix.length)));
    const keys = Object.keys(lab.runs).filter((key) => key.startsWith(account + "|" + workspaceId + "::") && waits(projectionOf(key)));
    const view = buildCodevalancheStudioDecisions({ workspaceId, hidden, tasks: [], overview: null,
      conversations: threads.filter((key) => key.startsWith(workspaceId + "::")).map(summaryOf),
      projections: new Map(keys.map((key) => [lab.runs[key].runId, projectionOf(key)])),
      running: keys.map((key) => ({ runId: lab.runs[key].runId, workspaceId, conversationId: lab.runs[key].conversationId, liveness: "live", startedAt: AT,
        needsAttention: projectionOf(key).pendingUserQuestion?.status === "waiting" ? "question" : "approval" })) });
    return <header style={{ position: "fixed", top: 0, right: 8, zIndex: 5 }}><div ref={setAnchor} />
      {anchor ? <CodevalancheStudioDecisionsPopover anchor={anchor} count={view.count} open={open} onOpenChange={setOpen}>
        <CodevalancheStudioSidebarDecisions workspaceId={workspaceId} view={view} hrefOf={(id) => "#" + id} onOpenConversation={(event) => event.preventDefault()}
          expandGroup={noop} refreshOverview={noop} elsewhere={[]} onOpenProject={noop} />
      </CodevalancheStudioDecisionsPopover> : null}
    </header>;
  }

  function Studio({ account }) {
    const subject = React.useMemo(() => ({ tenantId: "lab", userId: account }), [account]);
    const [search, setSearch] = React.useState(() => location.search.slice(1));
    const [resolved, setResolved] = React.useState(null);
    React.useEffect(() => {
      const follow = () => setSearch(location.search.slice(1));
      window.addEventListener("lab-route", follow);
      return () => window.removeEventListener("lab-route", follow);
    }, []);
    const mounted = resolved?.account === account && resolved.result.kind === "ready" && (resolved.search === search
      || canCodevalancheStudioUseMountedConversationRoute({ loadedSearch: resolved.search, search, selected: resolved.result.props.selected }));
    const wanted = mounted ? null : search;
    React.useEffect(() => {
      if (wanted === null) return undefined;
      const stop = new AbortController();
      void loadCodevalancheStudioBootstrap({ searchParams: new URLSearchParams(wanted), subject, signal: stop.signal, fetcher: window.fetch })
        .then((result) => { if (!stop.signal.aborted) setResolved({ account, search: wanted, result }); });
      return () => stop.abort();
    }, [wanted, account, subject]);
    const router = React.useMemo(() => ({ push: (href) => history.pushState(null, "", href), refresh: noop }), []);
    const initial = resolved?.result.kind === "ready" ? resolved.result.props.selected : null;
    const owner = useStudioConversationResourceOwner({ initialSelected: initial, serverSelected: initial, composerDraftStorageSubject: subject, router });
    const selected = owner.selected;
    const conversationKey = (selected?.workspace.id ?? "") + "::" + (selected?.selectedConversationId ?? "");
    // The container's own projection owner: one record per conversation and signed-in account.
    const authority = (key) => buildStudioConversationAuthorityProjectionKey(key.split("|")[1], JSON.stringify(["lab", key.split("|")[0]]));
    const record = useStudioConversationOwnedRecord(authority(account + "|" + conversationKey));
    const [, redraw] = React.useReducer((count) => count + 1, 0);
    lab.publish = (key) => { record.write(authority(key), projectionOf(key)); redraw(); };
    lab.open = (id) => owner.openConversation(summaryOf(selected.workspace.id + "::" + id));
    lab.openProject = (id) => router.push("/studio?workspaceId=" + id + "&conversationId=conv-A");
    if (!selected) return null;
    return <div data-account={mounted ? account : undefined} style={{ display: "flex", height: "100vh" }}>
      <Waiting key={selected.workspace.id} account={account} workspaceId={selected.workspace.id} />
      <Chat key={selected.workspace.id} subject={subject} selected={selected} projection={record.value} republish={() => lab.publish(account + "|" + conversationKey)} />
    </div>;
  }
  function App() {
    const [account, setAccount] = React.useState("ana");
    lab.signIn = setAccount;
    return <Studio account={account} />;
  }
  createRoot(document.getElementById("root")).render(<App />);
  window.__ready = true;
`

const DYNAMIC_STUB = `
  const React = require("react");
  exports.__esModule = true;
  exports.default = function dynamic(loader) {
    let Loaded = null;
    const waiting = new Set();
    loader().then((component) => { Loaded = component.default || component; for (const wake of waiting) wake(); });
    return function DynamicComponent(props) {
      const [, wake] = React.useReducer((value) => value + 1, 0);
      React.useEffect(() => { if (Loaded) return undefined; waiting.add(wake); return () => waiting.delete(wake); }, []);
      return Loaded ? React.createElement(Loaded, props) : null;
    };
  };
`

const NAVIGATION_STUB = `
  exports.useSearchParams = () => new URLSearchParams(window.location.search);
  exports.usePathname = () => window.location.pathname;
  const router = { push() {}, replace() {}, refresh() {} };
  exports.useRouter = () => router;
`

const A = "ana|ws-1::conv-A"
const requestBase = { toolCallId: "tool", providerId: "external-agent", expiresAt: "2099-01-01T00:00:00.000Z" }
const option = (label: string) => ({ id: label.toLowerCase(), label })
const question = (requestId: string) => ["user_question.requested", { ...requestBase, requestId, questions: [
  { id: "color", prompt: "Which color?", multiSelect: false, allowOther: false, options: [option("Red"), option("Blue")] },
  { id: "name", prompt: "What should it be called?", multiSelect: false, allowOther: true, options: [option("Home"), option("Start")] },
] }] as const
const form = (requestId: string) => ["user_question.requested", { ...requestBase, requestId,
  questions: [{ id: "fallback", prompt: "Answer the form", multiSelect: false, allowOther: false, options: [option("Yes"), option("No")] }],
  elicitation: { requestId, serverName: "tickets", message: "Where should the ticket go?", mode: "form", unsupported: false, url: null, fields: [
    { name: "title", type: "string", required: true, title: "Title" },
    { name: "urgent", type: "boolean", required: false, title: "Urgent" },
    { name: "team", type: "enum", required: true, title: "Team", options: [{ value: "web", label: "Web" }, { value: "app", label: "App" }] },
  ] } }] as const
const approval = (approvalId: string) => ["approval.requested", { approvalId, scope: "terminal.exec",
  nativeRequest: { commandPreview: "npm publish", denyReason: true } }] as const
type Ask = ReturnType<typeof question> | ReturnType<typeof form> | ReturnType<typeof approval>

let script: Promise<string> | undefined
async function open(t: TestContext) {
  script ??= buildCodevalancheChromiumBundle({
    entry: ENTRY,
    stubsBySpec: {
      "lucide-react": CODEVALANCHE_ICON_STUB,
      "next/dynamic": DYNAMIC_STUB,
      "next/link": "const React=require('react');exports.__esModule=true;exports.default=props=>React.createElement('a',props);",
      "next/navigation": NAVIGATION_STUB,
      "mermaid": "exports.__esModule=true;exports.default={};",
    },
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": `${CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB}
        const fullTranslator = { locale: "en", formattingLocale: "en-US", pseudo: false, t: translate, has: (key) => COPY[key] !== undefined };
        exports.useCodevalancheStudioLocalization = () => ({ translator: fullTranslator, t: translate });`,
    },
  })
  const { page, errors } = await openCodevalancheChromiumBundle(t, await script, { viewport: { width: 1280, height: 900 }, initialCss: await motionRegressionCss() })
  page.setDefaultTimeout(6000)
  const chat = page.getByTestId("chat"), panel = page.getByTestId("coordinator-decisions-panel")
  const lab = (method: string, ...args: unknown[]) => page.evaluate(([method, args]) => { (window as any).lab[method as string](...args as unknown[]) }, [method, args] as const)
  const shown = (key: string) => page.locator(`[data-testid="chat"][data-conversation="${key}"]`).waitFor()
  await shown("ws-1::conv-A")
  return {
    page, chat, panel, errors,
    ask: (key: string, request: Ask, runId?: string) => lab("ask", key, ...request, ...(runId ? [runId] : [])),
    also: (key: string, request: Ask) => lab("also", key, ...request),
    withdraw: (key: string) => lab("withdraw", key),
    /** Ends once this account's own conversation is on screen and painted. */
    signIn: async (account: string) => {
      await lab("signIn", account)
      await page.locator(`[data-account="${account}"]`).waitFor()
      await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
    },
    to: async (conversation: string) => { await lab("open", conversation); await shown(`ws-1::${conversation}`) },
    toProject: async (workspace: string) => { await lab("openProject", workspace); await shown(`${workspace}::conv-A`) },
    refuse: (error: string | null) => page.evaluate(value => { (window as any).lab.refuse = value }, error),
    holdSends: () => page.evaluate(() => { (window as any).lab.hold = true }),
    read: () => page.evaluate(() => { const { posts, stops, errors } = (window as any).lab; return { posts, stops, errors } }),
    togglePanel: async (open: boolean) => {
      await page.getByTestId("coordinator-decisions-toggle").click()
      await panel.waitFor({ state: open ? "visible" : "detached" })
    },
  }
}
type Studio = Awaited<ReturnType<typeof open>>

const gone = (place: Locator, timeout = 6000) => place.getByTestId("provider-question-progress").waitFor({ state: "detached", timeout })

async function fillQuestion(place: Locator) {
  await place.getByRole("radio", { name: "Blue" }).click()
  await place.getByTestId("provider-question-other").fill("Harbour")
  assert.deepEqual(await readQuestion(place), FILLED_QUESTION)
}
async function readQuestion(place: Locator) {
  await place.getByTestId("provider-question-other").waitFor()
  return { blue: await place.getByRole("radio", { name: "Blue" }).getAttribute("aria-checked"), other: await place.getByTestId("provider-question-other").inputValue() }
}
const EMPTY_QUESTION = { blue: "false", other: "" }
const FILLED_QUESTION = { blue: "true", other: "Harbour" }

async function fillForm(place: Locator) {
  await place.getByLabel("Title").fill("Broken login")
  await place.getByRole("switch", { name: "Urgent" }).click()
  await place.getByTestId("elicitation-option-team").filter({ hasText: "App" }).click()
  assert.deepEqual(await readForm(place), FILLED_FORM)
}
async function readForm(place: Locator) {
  return { title: await place.getByLabel("Title").inputValue(), urgent: await place.getByRole("switch", { name: "Urgent" }).getAttribute("aria-checked"),
    team: await place.getByTestId("elicitation-option-team").filter({ hasText: "App" }).getAttribute("aria-pressed") }
}
const EMPTY_FORM = { title: "", urgent: "false", team: "false" }
const FILLED_FORM = { title: "Broken login", urgent: "true", team: "true" }

const denyField = (place: Locator) => place.getByTestId("codevalanche-approval-deny-reason")
async function fillDeny(place: Locator) {
  await place.getByTestId("playlist-approval-deny-once").click()
  await denyField(place).fill("Use the staging registry")
}
/** The words as the person finds them: in the open field, or behind Deny. */
async function readDeny(place: Locator) {
  const deny = place.getByTestId("playlist-approval-deny-once")
  await denyField(place).or(deny).first().waitFor()
  if (await deny.count()) await deny.click()
  return denyField(place).inputValue()
}

const requests = [
  { name: "question", send: "provider-question-continue", ask: question, fill: fillQuestion, read: readQuestion, empty: EMPTY_QUESTION, filled: FILLED_QUESTION },
  { name: "form", send: "elicitation-send", ask: form, fill: fillForm, read: readForm, empty: EMPTY_FORM, filled: FILLED_FORM },
  { name: "deny words", send: "codevalanche-approval-deny-confirm", ask: approval, fill: fillDeny, read: readDeny, empty: "", filled: "Use the staging registry" },
]

for (const request of requests) {
  test(`${request.name}: a half-filled answer is there after a look at another conversation`, async t => {
    const studio = await open(t)
    await studio.ask(A, request.ask("ask-1"))
    await request.fill(studio.chat)
    await studio.to("conv-B")
    await studio.to("conv-A")
    await studio.chat.locator("[data-run-decision-ref]").waitFor()
    assert.equal(await studio.page.evaluate(() => document.activeElement?.tagName), "BODY", "the card comes back without taking the keyboard")
    assert.deepEqual(await request.read(studio.chat), request.filled)
    assert.deepEqual(studio.errors, [])
  })

  test(`${request.name}: a half-filled answer is there after a look at another project`, async t => {
    const studio = await open(t)
    await studio.ask(A, request.ask("ask-1"))
    await request.fill(studio.chat)
    await studio.toProject("ws-2")
    await studio.toProject("ws-1")
    assert.deepEqual(await request.read(studio.chat), request.filled)
  })

  test(`${request.name}: another request in the same conversation starts empty`, async t => {
    const studio = await open(t)
    await studio.ask(A, request.ask("ask-1"))
    await request.fill(studio.chat)
    // Replaced on screen, then replaced while the person is elsewhere.
    await studio.ask(A, request.ask("ask-2"), "run-1")
    assert.deepEqual(await request.read(studio.chat), request.empty)
    await studio.to("conv-B")
    await studio.ask(A, request.ask("ask-3"), "run-1")
    await studio.to("conv-A")
    assert.deepEqual(await request.read(studio.chat), request.empty)
  })

  test(`${request.name}: a request withdrawn or answered elsewhere leaves nothing for a later one that reuses its id`, async t => {
    const studio = await open(t)
    await studio.ask(A, request.ask("ask-1"), "run-1")
    await request.fill(studio.chat)
    await studio.withdraw(A)
    await studio.ask(A, request.ask("ask-1"), "run-1")
    assert.deepEqual(await request.read(studio.chat), request.empty, "withdrawn on screen")
    await studio.withdraw(A)
    await studio.ask(A, request.ask("ask-1"), "run-1")
    await request.fill(studio.chat)
    await studio.to("conv-B")
    await studio.withdraw(A)
    await studio.ask(A, request.ask("ask-1"), "run-2")
    await studio.to("conv-A")
    assert.deepEqual(await request.read(studio.chat), request.empty, "withdrawn while away")
  })

  test(`${request.name}: the same run asking again under the same id while the person is away starts empty`, async t => {
    const studio = await open(t)
    await studio.ask(A, request.ask("ask-1"), "run-1")
    await request.fill(studio.chat)
    await studio.to("conv-B")
    await studio.withdraw(A)
    await studio.ask(A, request.ask("ask-1"), "run-1")
    await studio.to("conv-A")
    assert.deepEqual(await request.read(studio.chat), request.empty)
  })

  test(`${request.name}: an answer on its way is no longer kept, even before the agent has it`, async t => {
    const studio = await open(t)
    await studio.ask(A, request.ask("ask-1"))
    await request.fill(studio.chat)
    // Kept while it was only typed, so that the send is what forgets it.
    await studio.to("conv-B")
    await studio.to("conv-A")
    assert.deepEqual(await request.read(studio.chat), request.filled)
    await studio.holdSends()
    await studio.chat.getByTestId(request.send).click()
    await studio.page.waitForFunction(() => (window as any).lab.posts.length === 1)
    await studio.to("conv-B")
    await studio.to("conv-A")
    assert.deepEqual(await request.read(studio.chat), request.empty)
  })

  test(`${request.name}: another project, a copy of the conversation and another account never see it`, async t => {
    const studio = await open(t)
    // One run id and one request id everywhere: only the project, the conversation and the account differ.
    for (const key of [A, "ana|ws-1::conv-A-copy", "ana|ws-2::conv-A", "mia|ws-1::conv-A"]) await studio.ask(key, request.ask("ask-1"), "run-1")
    await request.fill(studio.chat)
    await studio.to("conv-A-copy")
    assert.deepEqual(await request.read(studio.chat), request.empty, "a copy of the conversation")
    await studio.toProject("ws-2")
    assert.deepEqual(await request.read(studio.chat), request.empty, "another project")
    await studio.toProject("ws-1")
    await studio.signIn("mia")
    assert.deepEqual(await request.read(studio.chat), request.empty, "another account")
    await studio.signIn("ana")
    assert.deepEqual(await request.read(studio.chat), request.empty, "forgotten when the account changed")
  })
}

/** The list asks one question at a time: the second one is behind Next. */
async function fillInList({ panel }: Studio) {
  await panel.getByRole("radio", { name: "Blue" }).click()
  await panel.getByTestId("provider-question-next").click()
  await panel.getByTestId("provider-question-other").fill("Harbour")
}

test("question: a sent or cancelled answer is forgotten", async t => {
  const studio = await open(t)
  await studio.ask(A, question("ask-1"), "run-1")
  await fillQuestion(studio.chat)
  await studio.chat.getByTestId("provider-question-continue").click()
  await gone(studio.chat)
  const [sent] = (await studio.read()).posts
  assert.deepEqual(sent.body.answers.color.selectedOptionIds, ["blue"])
  assert.equal(sent.body.answers.name.freeText, "Harbour")
  await studio.ask(A, question("ask-1"), "run-1")
  assert.deepEqual(await readQuestion(studio.chat), EMPTY_QUESTION, "after a send")
  await fillQuestion(studio.chat)
  await studio.chat.getByRole("button", { name: "Cancel" }).click()
  await gone(studio.chat)
  assert.equal((await studio.read()).stops, 1)
  await studio.ask(A, question("ask-1"), "run-1")
  assert.deepEqual(await readQuestion(studio.chat), EMPTY_QUESTION, "after a cancel")
})

test("form: a sent, declined or cancelled answer is forgotten", async t => {
  const studio = await open(t)
  for (const [button, action] of [["elicitation-send", "accept"], ["elicitation-decline", "decline"], ["elicitation-cancel", "cancel"]]) {
    await studio.ask(A, form("ask-1"), "run-1")
    assert.deepEqual(await readForm(studio.chat), EMPTY_FORM, `before ${action}`)
    await fillForm(studio.chat)
    await studio.chat.getByTestId(button).click()
    await studio.chat.getByTestId("elicitation-card").waitFor({ state: "detached" })
    assert.equal((await studio.read()).posts.at(-1).body.elicitation.action, action)
  }
  await studio.ask(A, form("ask-1"), "run-1")
  assert.deepEqual(await readForm(studio.chat), EMPTY_FORM)
})

test("deny words: sent words are forgotten, and so are words left when the command is allowed", async t => {
  const studio = await open(t)
  await studio.ask(A, approval("ask-1"), "run-1")
  await fillDeny(studio.chat)
  await studio.chat.getByTestId("codevalanche-approval-deny-confirm").click()
  await denyField(studio.chat).waitFor({ state: "detached" })
  assert.equal((await studio.read()).posts[0].body.reason, "Use the staging registry")
  await studio.ask(A, approval("ask-1"), "run-1")
  assert.equal(await readDeny(studio.chat), "")
  await denyField(studio.chat).fill("Not today")
  await studio.chat.getByTestId("codevalanche-approval-deny-back").click()
  await studio.chat.getByTestId("playlist-approval-allow-once").click()
  await studio.chat.getByTestId("playlist-approval-allow-once").waitFor({ state: "detached" })
  await studio.ask(A, approval("ask-1"), "run-1")
  assert.equal(await readDeny(studio.chat), "")
})

test("question: an answer the app could not deliver stays on the card", async t => {
  const studio = await open(t)
  await studio.ask(A, question("ask-1"))
  await fillQuestion(studio.chat)
  await studio.refuse("native_unavailable")
  await studio.chat.getByTestId("provider-question-continue").click()
  await studio.page.waitForFunction(() => (window as any).lab.errors.length === 1)
  assert.deepEqual(await readQuestion(studio.chat), FILLED_QUESTION)
})

test("question: an answer the app could not deliver is there after a look at another conversation", async t => {
  const studio = await open(t)
  await studio.ask(A, question("ask-1"))
  await fillQuestion(studio.chat)
  await studio.refuse("native_unavailable")
  await studio.chat.getByTestId("provider-question-continue").click()
  await studio.page.waitForFunction(() => (window as any).lab.errors.length === 1)
  await studio.page.waitForFunction(() => document.querySelector<HTMLButtonElement>('[data-testid="provider-question-continue"]')?.disabled === false)
  await studio.to("conv-B")
  await studio.to("conv-A")
  assert.deepEqual(await readQuestion(studio.chat), FILLED_QUESTION)
})

test("question: an answer sent from the waiting list closes the same request in the chat and is forgotten there", async t => {
  const studio = await open(t)
  await studio.ask(A, question("ask-1"), "run-1")
  await studio.chat.getByRole("radio", { name: "Red" }).click()
  await studio.togglePanel(true)
  await fillInList(studio)
  await studio.panel.getByTestId("provider-question-continue").click()
  // The answer leaves after the wait with Undo.
  await gone(studio.chat, 12_000)
  const { posts } = await studio.read()
  assert.equal(posts.length, 1)
  assert.deepEqual(posts[0].body.answers.color.selectedOptionIds, ["blue"])
  assert.equal(posts[0].body.answers.name.freeText, "Harbour")
  await studio.ask(A, question("ask-1"), "run-1")
  assert.deepEqual(await readQuestion(studio.chat), EMPTY_QUESTION)
  assert.equal(await studio.chat.getByRole("radio", { name: "Red" }).getAttribute("aria-checked"), "false")
})

test("no more than 20 unsent answers are kept, and none of them reaches browser storage", async t => {
  const studio = await open(t)
  await studio.ask(A, question("ask-1"))
  await fillQuestion(studio.chat)
  for (let index = 1; index <= 20; index += 1) {
    await studio.ask(`ana|ws-1::conv-${index}`, question("ask-1"))
    await studio.to(`conv-${index}`)
    await studio.chat.getByTestId("provider-question-other").fill("Harbour")
  }
  assert.equal(await studio.page.evaluate(async () => JSON.stringify([{ ...localStorage }, { ...sessionStorage }, location.href, history.state]).includes("Harbour")), false)
  assert.deepEqual(await studio.page.evaluate(async () => (await indexedDB.databases()).map(database => database.name)), [])
  // 21 were typed; the one seen longest ago is the one let go, and the last one typed is kept.
  const kept: string[] = []
  for (const conversation of ["conv-A", ...Array.from({ length: 20 }, (_, index) => `conv-${index + 1}`)]) {
    await studio.to(conversation)
    if ((await readQuestion(studio.chat)).other === "Harbour") kept.push(conversation)
  }
  assert.equal(kept.length, 20)
  assert.equal(kept.at(-1), "conv-20")
})

test("deny words: another command asked for meanwhile takes nothing from the words being typed", async t => {
  const studio = await open(t), rows = studio.chat.getByTestId("codevalanche-approval-deny-reason")
  await studio.ask(A, approval("approval-old"))
  await studio.chat.getByRole("button", { name: "Deny" }).click()
  await rows.fill("use the staging registry")
  await studio.also(A, approval("approval-new"))
  await studio.page.waitForFunction(() => document.querySelectorAll('[data-run-decision-ref]').length === 2)
  assert.equal(await rows.count(), 1, "only the command it was typed for asks for words")
  assert.equal(await rows.inputValue(), "use the staging registry")
})

test("deny words: with two commands waiting, words come back only on the command they were typed for", async t => {
  const studio = await open(t), rows = studio.chat.getByTestId("codevalanche-approval-deny-reason")
  await studio.ask(A, approval("approval-old"))
  await studio.also(A, approval("approval-new"))
  await studio.chat.getByRole("button", { name: "Deny" }).first().click()
  await rows.fill("not this one")
  await studio.to("conv-B")
  await studio.to("conv-A")
  await studio.page.waitForFunction(() => document.querySelectorAll('[data-run-decision-ref]').length === 2)
  assert.equal(await rows.count(), 1)
  assert.equal(await rows.inputValue(), "not this one")
  const holder = await rows.evaluate(field => field.closest("[data-run-decision-ref]")!.getAttribute("data-run-decision-ref"))
  assert.match(holder!, /approval-old/)
})
