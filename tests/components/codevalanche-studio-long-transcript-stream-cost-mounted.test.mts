import assert from "node:assert/strict"
import test from "node:test"

import { chromium, type Page } from "@playwright/test"

import type { CodevalancheAgentEvent } from "../../lib/agent/codevalancheAgentPlatformKernel.ts"
import { recordedRunState } from "../_helpers/recordedRunStates.mts"
import { buildCodevalancheAgentStudioProjection } from "../../lib/agent/codevalancheAgentStudioProjection.ts"
import {
  requestTextsWhenLoaded,
  buildCodevalancheChromiumBundle,
  CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
  CODEVALANCHE_ICON_STUB,
} from "../_helpers/codevalancheChromiumComponentBundle.mts"

/**
 * #170 (live, 13 Oct 2026 00:14): while an agent works in a LONG conversation
 * the WebView2 renderer burned ~18-21% of one core. This mounts the REAL
 * transcript (CodevalancheStudioChatTranscriptView, its rows, ChatMessage,
 * the Markdown body, the steps disclosure and the live response timeline) in
 * Chromium, fed by the same projection functions the chat panel calls, and
 * drives it the way the chat container does while a run streams: one render
 * per streamed text delta and one per elapsed-clock second, each with a new
 * props object and new inline callbacks (exactly what AgentChatContainer
 * passes down).
 *
 * It counts, per streamed tick, which components rendered (through the same
 * commit hook React DevTools uses) and how much Markdown work ran (the
 * transcript's own render-timing sink). A settled message has nothing new to
 * show while another one streams, so it must not render at all.
 */

const SETTLED_TURNS = 320
const TICKS = 30

function event(seq: number, kind: CodevalancheAgentEvent["kind"], payload: unknown): CodevalancheAgentEvent {
  return { v: 1, runId: "run_live", seq, kind, payloadV: 1, payload, ts: new Date(Date.UTC(2026, 9, 13, 0, 0, seq)).toISOString() } as CodevalancheAgentEvent
}

/** A run that is running, built by the real projection, as the poll hands it to the panel. */
function runningProjection() {
  const events = [
    event(1, "run.started", {
      actor: { id: "local-user", kind: "local_user" },
      workspace: { id: "workspace-long", rootRef: "local:C:/fixture", conversationId: "conversation-long" },
      engine: { selectedModelId: "claude-code:claude-opus-5-5", source: "manual" },
      permissionSnapshot: [],
    }),
    event(2, "tool.requested", {
      toolCallId: "external_live", capabilityId: "external_agent.run", providerId: "external-agent",
      cancelPolicy: "boundary_only", input: { prompt: "Hunt bugs", workspaceRoot: "C:/fixture" },
    }),
    event(3, "tool.started", { toolCallId: "external_live", capabilityId: "external_agent.run", providerId: "external-agent" }),
  ]
  const state = recordedRunState(events)
  return JSON.parse(JSON.stringify(buildCodevalancheAgentStudioProjection({ state, events })))
}

const ENTRY = `
  import React from "react";
  import { createRoot } from "react-dom/client";
  import { flushSync } from "react-dom";
  import { CodevalancheStudioChatTranscriptView } from "@/app/studio/_components/CodevalancheStudioChatTranscriptView";
  import { buildCodevalancheStudioPendingPromptEntry, isCodevalancheStudioPendingPromptRepresented, projectCodevalancheStudioConversationReadModel } from "@/app/studio/_components/containers/codevalancheStudioConversationProjection";
  import { isCodevalancheStudioEarlierSteerSegment } from "@/app/studio/_components/containers/codevalancheStudioSteerSegments";
  import { isVisibleChatConversationEntry, isVisibleStudioChatLocalEntry } from "@/app/studio/_components/codevalancheStudioChatPanelModel";
  import { isAgentRunRepresentedInConversation } from "@/app/studio/_components/chatTimelineModel";
  import { splitCodevalancheTranscriptTurns } from "@/app/studio/_components/transcript/visibleWindow.ts";
  import { useCodevalancheTranscriptWindow } from "@/app/studio/_components/transcript/useCodevalancheTranscriptWindow.ts";
  import { deriveTranscriptRows, planTranscriptForkPresentation } from "@/app/studio/_components/transcript/timelineRowModel";
  import { buildCodevalancheStudioComposerFollowUpNotice } from "@/app/studio/_components/codevalancheStudioComposerFollowUpNoticeModel";
  import { hasCodevalancheTerminalVerdictInTranscript } from "@/app/studio/_components/codevalancheResponseTimelineModel";
  import { createInitialStudioChatState, studioReducer } from "@/app/studio/_state/studioReducer";
  import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization";

  const config = globalThis.__longTranscriptConfig;
  const WORKSPACE = { id: "workspace-long", name: "Long", rootDir: "C:/fixture", createdAt: "2026-10-01T00:00:00.000Z" };
  const CONVERSATION_ID = "conversation-long";
  const RUN_ID = "run_live";

  function answerBody(index) {
    const lines = ["## Round " + index, "", "I checked **app/studio/page.tsx** and \`lib/agent/run.ts\` in round " + index + ".", ""];
    for (let item = 0; item < 6; item += 1) lines.push("- Finding " + item + ": the row at src/feature" + item + ".ts:" + (index + item) + " still reads the old value.");
    lines.push("", "\`\`\`ts", ...Array.from({ length: 24 }, (_, line) => "const value" + line + " = compute(" + index + ", " + line + ") // round " + index), "\`\`\`", "");
    lines.push("Next I will look at the queue and the composer. ".repeat(12));
    return lines.join("\\n");
  }
  function hugeBody() {
    const line = "2026-10-13T00:05:00.000Z INFO probe chunk 0123456789abcdefghijklmnopqrstuvwxyz ABCDEFGHIJKLMNOPQRSTUVWXYZ";
    const count = Math.ceil(config.hugeBytes / (line.length + 1));
    return "The command printed this:\\n\\n\`\`\`text\\n" + Array.from({ length: count }, (_, index) => line + " " + index).join("\\n") + "\\n\`\`\`\\n\\nThat was the 3 MB probe.";
  }
  const serverEntries = [];
  for (let index = 0; index < config.settledTurns; index += 1) {
    const at = new Date(Date.UTC(2026, 9, 12, 20, 0, 0) + index * 20000).toISOString();
    const runId = "run_settled_" + index;
    const none = { changedPaths: [], changedFiles: [], changedFileDiffs: [], coordinationFileDiffs: [] };
    serverEntries.push({ ...none, id: "message:user-" + index, kind: "user", title: "You", body: "Round " + index + ": keep hunting, then report.", createdAt: at, relatedId: runId, status: "neutral" });
    const huge = config.hugeBytes > 0 && index === config.settledTurns - 3;
    const changed = index % 10 === 0 ? { ...none, changedPaths: ["src/feature" + index + ".ts", "tests/feature" + index + ".test.ts"] } : none;
    serverEntries.push({ ...changed, id: "message:agent-" + index, kind: "agent", title: "Codevalanche", body: huge ? hugeBody() : answerBody(index), createdAt: at, relatedId: runId, status: "success" });
  }
  const runHistory = Array.from({ length: config.settledTurns }, (_, index) => ({
    runId: "run_settled_" + index, status: "finished", startedAt: serverEntries[index * 2].createdAt,
    completedAt: serverEntries[index * 2 + 1].createdAt, durationMs: 15000 + index, modelId: "claude-code:claude-opus-5-5",
  }));
  const conversation = { id: CONVERSATION_ID, workspaceId: WORKSPACE.id, title: "Long", entries: serverEntries };

  // React DevTools' own commit hook: which components did work in each commit.
  const renders = new Map();
  globalThis.__renders = renders;
  function nameOf(fiber) {
    const type = fiber.type;
    if (!type) return null;
    if (typeof type === "function") return type.displayName || type.name || "anonymous";
    if (type.render) return type.render.displayName || type.render.name || "forwardRef";
    if (type.type) return type.type.displayName || type.type.name || "memo";
    return null;
  }
  function isComponent(fiber) { return fiber.tag === 0 || fiber.tag === 1 || fiber.tag === 11 || fiber.tag === 15; }
  const renderedMessageIds = new Set();
  globalThis.__renderedMessageIds = renderedMessageIds;
  function bump(fiber) {
    const name = nameOf(fiber);
    if (!name) return;
    renders.set(name, (renders.get(name) || 0) + 1);
    if (name === "ChatMessage") renderedMessageIds.add(fiber.memoizedProps.id);
  }
  function countMounted(fiber) {
    for (let child = fiber.child; child; child = child.sibling) {
      if (isComponent(child)) bump(child);
      countMounted(child);
    }
  }
  function walk(fiber) {
    for (let child = fiber.child; child; child = child.sibling) {
      const previous = child.alternate;
      if (previous === null) {
        if (isComponent(child)) bump(child);
        countMounted(child);
        continue;
      }
      if (isComponent(child) && (child.flags & 1) === 1) bump(child);
      if (child.child !== previous.child) walk(child);
    }
  }
  globalThis.__REACT_DEVTOOLS_GLOBAL_HOOK__.onCommitFiberRoot = (_id, root) => {
    if (!globalThis.__countRenders) return;
    const current = root.current;
    if (current.alternate && current.child === current.alternate.child) return;
    walk(current);
  };

  const noopAsync = async () => undefined;
  /** What AgentChatContainer passes: a NEW object with NEW inline callbacks on every render. */
  function buildPanelInput(chat, tick, render, copiedId, setCopiedId) {
    return {
      selectedWorkspace: WORKSPACE, workspaces: [WORKSPACE], conversationId: CONVERSATION_ID,
      intakeReport: null, conversation, agentLoopHistory: [], activityLedger: null, latestRun: null,
      runPlan: chat.plan, showInitialBrief: false,
      pendingPrompt: chat.pendingPrompt ? chat.pendingPrompt.body : null,
      pendingPromptCreatedAt: chat.pendingPrompt ? chat.pendingPrompt.createdAt : null,
      pendingPromptAttachments: [], pendingPromptProviderDriverId: null,
      queuedPrompts: chat.queuedPrompts, localEntries: chat.localEntries,
      workspaceRevisionNotice: null, chatModelNotices: [],
      desktopAgentProjection: config.projection, contextOccupancySnapshot: null,
      desktopAgentRunHistory: runHistory,
      followUpCapability: null, followUpSteers: [], followUpHarnessLabel: null,
      desktopAgentRevertState: null,
      runningStatusLabel: tick.label, runningMode: "write", runningElapsedMs: tick.elapsedMs,
      latestReviewCompare: null, latestReviewRunId: null, runningReviewCompare: null,
      copiedChatMessageId: copiedId, collapsedChangedFilesByMessageId: chat.collapsedChangedFilesByMessageId,
      showScrollToBottom: false, chatScrollRef: scrollRef, anchorSpacerRef: spacerRef,
      isRunningAgent: true, selectedChatModel: null, selectedChatModelId: "claude-code:claude-opus-5-5",
      lifecycleAction: null, aiReviewDecisions: {}, aiReviewComments: {},
      backgroundWorkRow: null, historyIncomplete: false, historyLoading: false, historyOlderRemaining: 0,
      onScroll: () => {}, onWheel: () => {}, onScrollToBottom: () => {},
      onCancelDesktopAgentRun: () => {}, onRecoverDesktopAgentRun: () => {},
      onSubmitDesktopAgentUserQuestion: noopAsync, onApproveDesktopAgentApproval: noopAsync, onDenyDesktopAgentApproval: noopAsync,
      onReviewRunningChanges: () => {}, onRefreshWorkspaceRevisionNotice: () => {}, onDismissWorkspaceRevisionNotice: () => {},
      onBackgroundWorkAction: () => {}, onRetryHistory: () => {}, onRequestWholeHistory: () => {},
      // Bound to the render that built it: a row that did not render again must still call the newest one.
      onCopyChatMessage: (messageId) => { globalThis.__copied = { messageId, render }; setCopiedId(messageId); },
      onBranchChatMessage: (messageId, body, run) => void [messageId, body, run],
      onToggleChangedFiles: (messageId) => void messageId,
      onUndoChangedFiles: (selection) => void selection,
      onReviewFileDecision: (runId, path) => void [runId, path],
      onReviewHunkDecision: (runId, path) => void [runId, path],
      onApplyHunkChoices: noopAsync, onReviewHunkComment: async () => ({ ok: true }),
      onReviewHunkCommentEdit: async () => ({ ok: true }), onReviewHunkCommentDelete: noopAsync,
    };
  }
  const scrollRef = { current: null };
  const spacerRef = { current: null };

  /** The chat panel's transcript derivation, line for line (CodevalancheStudioChatPanel.tsx). */
  function Panel({ input }) {
    const derivationStartedAt = performance.now();
    const { translator: studioTranslator } = useCodevalancheStudioLocalization();
    const chatTranscriptSurfaceId = "chat";
    const visibleLocalEntryCandidates = input.localEntries.filter(isVisibleStudioChatLocalEntry);
    const pendingPromptEntry = buildCodevalancheStudioPendingPromptEntry(input, visibleLocalEntryCandidates, "You");
    const conversationReadModel = projectCodevalancheStudioConversationReadModel({
      serverEntries: input.conversation?.entries || [],
      localEntries: visibleLocalEntryCandidates,
      isServerChatTurn: isVisibleChatConversationEntry,
      pendingPromptEntry,
    });
    const visibleConversationTurns = conversationReadModel.turns;
    const conversationEntries = visibleConversationTurns.flatMap((turn) =>
      turn.serverEntry && !isCodevalancheStudioEarlierSteerSegment(turn) ? [turn.serverEntry] : []);
    const visibleLocalEntries = visibleConversationTurns.flatMap((turn) =>
      turn.source === "optimistic" && turn.localEntry && !isCodevalancheStudioEarlierSteerSegment(turn) ? [turn.localEntry] : []);
    const transcriptOriginPresentation = planTranscriptForkPresentation(
      deriveTranscriptRows(conversationEntries.map((entry) => ({ id: entry.id, kind: "message", origin: entry.origin })),
        { currentTaskId: input.conversationId, surfaceId: chatTranscriptSurfaceId }),
      input.conversationId);
    const terminalVerdictAlreadyInTranscript = hasCodevalancheTerminalVerdictInTranscript({
      projection: input.desktopAgentProjection, entries: conversationEntries, localEntries: visibleLocalEntries,
    });
    const pendingPromptAlreadyInConversation = isCodevalancheStudioPendingPromptRepresented({
      turns: visibleConversationTurns, prompt: input.pendingPrompt, createdAt: input.pendingPromptCreatedAt, runId: pendingPromptEntry?.runId,
    });
    const latestRunAlreadyInConversation = isAgentRunRepresentedInConversation(conversationEntries, input.latestRun?.id);
    const transcriptTurnMessageIds = visibleConversationTurns.map(
      (turn) => turn.steerSegment ? turn.id : turn.serverEntry?.id ?? turn.localEntry?.id ?? null);
    const transcriptWindow = useCodevalancheTranscriptWindow({
      conversationKey: input.conversationId, totalTurns: visibleConversationTurns.length,
      turnMessageIds: transcriptTurnMessageIds, hasUnreadHistory: false, onRevealUnreadHistory: input.onRequestWholeHistory,
    });
    const transcriptTurnSplit = splitCodevalancheTranscriptTurns(visibleConversationTurns, transcriptWindow.window);
    const renderedConversationTurns = transcriptTurnSplit.rendered;
    const collapsedConversationTurns = transcriptTurnSplit.collapsed.map((turn) => ({
      id: turn.id, role: turn.role, title: String(turn.serverEntry?.title ?? turn.localEntry?.title ?? ""),
      body: turn.steerSegment ? turn.body : String(turn.serverEntry?.body ?? turn.localEntry?.body ?? ""),
    }));
    const deferredTranscriptSize = renderedConversationTurns.length;
    const followUpNotice = buildCodevalancheStudioComposerFollowUpNotice({
      isRunningAgent: input.isRunningAgent, capability: input.followUpCapability, steers: input.followUpSteers, harnessLabel: input.followUpHarnessLabel,
    });
    globalThis.__derivationMs = (globalThis.__derivationMs || 0) + performance.now() - derivationStartedAt;
    return React.createElement(CodevalancheStudioChatTranscriptView, {
      input, chatTranscriptSurfaceId, collapsedConversationTurns, conversationEntries, deferredTranscriptSize,
      followUpNotice, handleQuoteSelection: () => {}, hasVisibleThreadContent: true,
      isNewConversationDraft: false, latestRunAlreadyInConversation, openAttachmentPreview: () => {},
      pendingPromptAlreadyInConversation, renderedConversationTurns,
      selectedChatModelDriverId: "anthropic", shouldRenderResponseTimeline: true, shouldShowActivityLedgerInThread: false,
      studioTranslator, terminalVerdictAlreadyInTranscript,
      transcriptOriginLabelByEntryId: transcriptOriginPresentation.labels, transcriptOriginPresentation, transcriptWindow,
      visibleConversationTurns, visibleLocalEntries,
    });
  }

  function Container() {
    const [chat, setChat] = React.useState(() => {
      let state = createInitialStudioChatState();
      const reduce = (action) => { state = studioReducer({ chat: state }, action).chat; };
      reduce({ type: "chat/addLocalEntries", entries: [
        { id: "local-user-live", role: "user", title: "You", body: "Round live: keep hunting.", createdAt: "2026-10-13T00:00:00.000Z", modelId: "claude-code:claude-opus-5-5", runId: RUN_ID },
        { id: "local-assistant-live", role: "assistant", title: "Codevalanche", body: "Starting the round. ", createdAt: "2026-10-13T00:00:01.000Z", modelId: "claude-code:claude-opus-5-5", status: "responding" },
      ] });
      return state;
    });
    const [tick, setTick] = React.useState({ elapsedMs: 0, label: "Receiving response..." });
    const [copiedId, setCopiedId] = React.useState(null);
    globalThis.__containerRenders = (globalThis.__containerRenders || 0) + 1;
    globalThis.__driver = {
      delta(text) { flushSync(() => setChat((current) => studioReducer({ chat: current }, { type: "chat/appendLocalEntryBody", entryId: "local-assistant-live", text }).chat)); },
      clock() { flushSync(() => setTick((current) => ({ ...current, elapsedMs: current.elapsedMs + 1000 }))); },
      label(label) { flushSync(() => setTick((current) => ({ ...current, label }))); },
    };
    return React.createElement(Panel, { input: buildPanelInput(chat, tick, globalThis.__containerRenders, copiedId, setCopiedId) });
  }

  createRoot(document.getElementById("root")).render(React.createElement(Container));
  globalThis.__ready = true;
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

const HOOK_PRELUDE = `
  globalThis.__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
    supportsFiber: true, renderers: new Map(), isDisabled: false,
    inject() { return 1; }, checkDCE() {}, onCommitFiberUnmount() {}, onPostCommitFiberRoot() {}, onCommitFiberRoot() {},
    onScheduleFiberRoot() {}, setStrictMode() {},
  };
  globalThis.__codevalancheTranscriptRenderTiming = { enabled: true, buckets: {} };
`

type Measurement = {
  ticks: number
  renders: Record<string, number>
  renderedMessageIds: string[]
  markdown: Record<string, { count: number; totalMs: number }>
  tickMs: { median: number; max: number; total: number }
  derivationMs: number
}

async function buildBundle(): Promise<string> {
  const bundle = await buildCodevalancheChromiumBundle({
    entry: ENTRY,
    stubsBySpec: {
      "lucide-react": CODEVALANCHE_ICON_STUB,
      "next/dynamic": DYNAMIC_STUB,
      "next/link": "const React=require('react');exports.__esModule=true;exports.default=props=>React.createElement('a',props);",
      "next/navigation": "exports.useRouter=()=>({push(){},replace(){},refresh(){},prefetch(){}});exports.usePathname=()=>'/studio';exports.useSearchParams=()=>new URLSearchParams();",
    },
    stubsByModule: {
      // The English copy, with the whole translator contract (the run-status localizer asks `has`).
      "lib/localization/codevalancheStudioLocalization": `${CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB}
        const fullTranslator = { locale: "en", formattingLocale: "en-US", pseudo: false, t: translate, has: (key) => COPY[key] !== undefined };
        exports.useCodevalancheStudioLocalization = () => ({ translator: fullTranslator, t: translate });
      `,
    },
  })
  return HOOK_PRELUDE + bundle
}

async function mount(page: Page, bundle: string, config: Record<string, unknown>): Promise<void> {
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  await page.setContent("<!doctype html><html><body style=\"margin:0;height:100vh\"><div id=\"root\" style=\"height:100vh\"></div></body></html>")
  await page.evaluate((value) => { (globalThis as Record<string, unknown>).__longTranscriptConfig = value }, config)
  await page.addScriptTag({ content: requestTextsWhenLoaded(bundle) })
  page.on("console", (message) => { if (message.type() === "error") errors.push(`console: ${message.text().slice(0, 600)}`) })
  await page.waitForFunction(() => (globalThis as { __ready?: boolean }).__ready === true)
  try {
    await page.waitForSelector("[data-testid=studio-chat-message-assistant]", { state: "attached", timeout: 15_000 })
  } catch (error) {
    const html = await page.evaluate(() => document.body.innerHTML.slice(0, 1500))
    throw new Error(`transcript did not mount: ${errors.join(" | ")}\n${html}`, { cause: error })
  }
  // Let the lazy timeline and GFM settle before measuring.
  await page.waitForTimeout(400)
  assert.deepEqual(errors, [], "the real transcript must mount without errors")
}

async function measure(page: Page, ticks: number): Promise<Measurement> {
  return page.evaluate(async (count) => {
    const g = globalThis as unknown as Record<string, any>
    g.__renders.clear()
    g.__renderedMessageIds.clear()
    g.__derivationMs = 0
    g.__codevalancheTranscriptRenderTiming.buckets = {}
    g.__countRenders = true
    const durations: number[] = []
    for (let index = 0; index < count; index += 1) {
      const startedAt = performance.now()
      if (index % 5 === 4) g.__driver.clock()
      else g.__driver.delta(` streamed word ${index}, and a few more words to read.`)
      durations.push(performance.now() - startedAt)
      await new Promise((resolve) => setTimeout(resolve, 0))
    }
    g.__countRenders = false
    const sorted = [...durations].sort((left, right) => left - right)
    return {
      ticks: count,
      renders: Object.fromEntries(g.__renders),
      renderedMessageIds: [...g.__renderedMessageIds].sort(),
      markdown: JSON.parse(JSON.stringify(g.__codevalancheTranscriptRenderTiming.buckets)),
      tickMs: { median: sorted[Math.floor(sorted.length / 2)], max: sorted[sorted.length - 1], total: durations.reduce((sum, value) => sum + value, 0) },
      derivationMs: g.__derivationMs,
    }
  }, ticks)
}

test("#170: a streamed tick in a long conversation renders only the live message, never the settled ones", async (t) => {
  const bundle = await buildBundle()
  const browser = await chromium.launch({ headless: true, args: ["--disable-gpu"] })
  t.after(() => browser.close())
  const projection = runningProjection()

  for (const hugeBytes of [0, 3 * 1024 * 1024]) {
    const page = await browser.newPage({ viewport: { width: 1100, height: 900 } })
    await mount(page, bundle, { settledTurns: SETTLED_TURNS, hugeBytes, projection })
    const rendered = await page.locator("[data-testid=studio-chat-message-assistant]").count()
    const result = await measure(page, TICKS)
    t.diagnostic(`hugeBytes=${hugeBytes} renderedAssistantRows=${rendered} ${JSON.stringify(result)}`)
    const text = await page.locator("[data-testid=studio-chat-message-assistant]").last().textContent()
    assert.ok(text?.includes(`streamed word ${TICKS - 2}`), "every streamed delta reaches the live message")
    // The live message renders on each streamed word; nothing settled renders at all.
    assert.deepEqual(result.renderedMessageIds, ["local-assistant-live"], "a streamed tick renders only the live message")
    assert.ok((result.renders.ChatMessage ?? 0) <= TICKS, `ChatMessage rendered ${result.renders.ChatMessage} times in ${TICKS} ticks`)
    assert.equal(result.renders.ChangedFilesCard ?? 0, 0, "a settled diff card is not rebuilt per tick")
    assert.equal(result.markdown.diff?.count ?? 0, 0, "no diff work per tick")

    // A settled row that did not render again still calls the newest handler,
    // and a change it reads (copied) re-renders it.
    const settled = page.locator("[data-message-id='message:agent-310']")
    const rendersBeforeClick = await page.evaluate(() => (globalThis as { __containerRenders?: number }).__containerRenders)
    await settled.hover()
    const copy = settled.getByRole("button", { name: "Copy message" })
    await copy.click()
    const copied = await page.evaluate(() => (globalThis as { __copied?: unknown }).__copied)
    assert.deepEqual(copied, { messageId: "message:agent-310", render: rendersBeforeClick }, "the settled row's Copy calls the newest handler")
    await copy.locator("svg[data-app-icon=Check]").waitFor({ state: "attached", timeout: 5_000 })
    await page.close()
  }
})
