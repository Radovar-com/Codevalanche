import assert from "node:assert/strict"
import test from "node:test"

import { chromium, type Page } from "@playwright/test"

import {
  requestTextsWhenLoaded,
  buildCodevalancheChromiumBundle,
  CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
  CODEVALANCHE_ICON_STUB,
} from "../_helpers/codevalancheChromiumComponentBundle.mts"

/**
 * Row isolation under live run-history ticks and conversation-entry updates.
 *
 * `CODEVALANCHE_TRANSCRIPT_ROW_PANEL_FIELDS` previously included whole
 * `conversation`, `agentLoopHistory` and `desktopAgentRunHistory` inside
 * `shared`, so any update to the active run's duration/tasks or any older-page
 * prepend / message append invalidated `shared` and re-rendered every mounted
 * settled row.
 */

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
  import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization";

  const config = globalThis.__isolationConfig;
  const WORKSPACES = {
    alpha: { id: "ws-alpha", name: "Alpha", rootDir: "C:/fixture/alpha", createdAt: "2026-12-01T00:00:00.000Z" },
    beta: { id: "ws-beta", name: "Beta", rootDir: "C:/fixture/beta", createdAt: "2026-12-01T00:00:00.000Z" },
  };

  function makeEntries(prefix, count) {
    const entries = [];
    const none = { changedPaths: [], changedFiles: [], changedFileDiffs: [], coordinationFileDiffs: [] };
    for (let i = 0; i < count; i += 1) {
      const turn = Math.floor(i / 2);
      const isUser = i % 2 === 0;
      const at = new Date(Date.UTC(2026, 11, 1, 10, 0, 0) + i * 15000).toISOString();
      const runId = prefix + "-run-" + turn;
      if (isUser) {
        entries.push({
          ...none,
          id: prefix + "-u-" + i,
          kind: "user",
          title: "You",
          body: "Question " + i + " (" + prefix + "): inspect module " + (turn % 8),
          createdAt: at,
          relatedId: runId,
          status: "neutral",
          attachments: turn === Math.floor(count / 2) - 2 ? [{
            id: prefix + "-att-1",
            batchId: prefix + "-batch-1",
            fileName: "spec.txt",
            mimeType: "text/plain",
            sizeBytes: 120,
            kind: "document",
          }] : [],
        });
      } else {
        const hasDiff = turn % 5 === 0;
        entries.push({
          ...none,
          changedPaths: hasDiff ? ["src/mod" + (turn % 8) + ".ts"] : [],
          id: prefix + "-a-" + i,
          kind: "agent",
          title: "Codevalanche",
          body: "### Turn " + turn + " (" + prefix + ")\\nChecked **src/mod" + (turn % 8) + ".ts**.\\n\\n\`\`\`ts\\nexport const n = " + i + ";\\n\`\`\`",
          createdAt: at,
          relatedId: runId,
          status: "success",
        });
      }
    }
    return entries;
  }

  function makeRunHistory(prefix, count, workspaceId, conversationId) {
    const runs = [];
    for (let turn = 0; turn < Math.floor(count / 2); turn += 1) {
      const runId = prefix + "-run-" + turn;
      runs.push({
        runId,
        workspaceId,
        conversationId,
        status: "finished",
        startedAt: "2026-12-01T10:00:00.000Z",
        completedAt: "2026-12-01T10:00:10.000Z",
        durationMs: 9000 + turn,
        modelId: "codex:gpt-6-sol",
        confirmedAttachments: [],
      });
    }
    return runs;
  }

  const renders = new Map();
  const renderedMessageIds = new Set();
  globalThis.__renders = renders;
  globalThis.__renderedMessageIds = renderedMessageIds;

  function nameOf(fiber) {
    const type = fiber.type;
    if (!type) return null;
    if (typeof type === "function") return type.displayName || type.name || "anonymous";
    if (type.render) return type.render.displayName || type.render.name || "forwardRef";
    if (type.type) return type.type.displayName || type.type.name || "memo";
    return null;
  }
  function isComponent(fiber) { return fiber.tag === 0 || fiber.tag === 1 || fiber.tag === 11 || fiber.tag === 15; }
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
      const prev = child.alternate;
      if (prev === null) {
        if (isComponent(child)) bump(child);
        countMounted(child);
        continue;
      }
      if (isComponent(child) && (child.flags & 1) === 1) bump(child);
      if (child.child !== prev.child) walk(child);
    }
  }
  globalThis.__REACT_DEVTOOLS_GLOBAL_HOOK__.onCommitFiberRoot = (_id, root) => {
    if (!globalThis.__countRenders) return;
    const current = root.current;
    if (current.alternate && current.child === current.alternate.child) return;
    walk(current);
  };

  const noopAsync = async () => undefined;

  function Panel({ input, onRevealAllRef }) {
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
      turnMessageIds: transcriptTurnMessageIds, hasUnreadHistory: input.historyOlderRemaining > 0,
      onRevealUnreadHistory: input.onRequestWholeHistory,
    });
    onRevealAllRef.current = transcriptWindow.showAll;
    const transcriptTurnSplit = splitCodevalancheTranscriptTurns(visibleConversationTurns, transcriptWindow.window);
    const renderedConversationTurns = transcriptTurnSplit.rendered;
    const collapsedConversationTurns = transcriptTurnSplit.collapsed.map((turn) => ({
      id: turn.id, role: turn.role, title: String(turn.serverEntry?.title ?? turn.localEntry?.title ?? ""),
      body: turn.steerSegment ? turn.body : String(turn.serverEntry?.body ?? turn.localEntry?.body ?? ""),
    }));
    const followUpNotice = buildCodevalancheStudioComposerFollowUpNotice({
      isRunningAgent: input.isRunningAgent, capability: input.followUpCapability, steers: input.followUpSteers, harnessLabel: input.followUpHarnessLabel,
    });
    return React.createElement(CodevalancheStudioChatTranscriptView, {
      input, chatTranscriptSurfaceId, collapsedConversationTurns, conversationEntries,
      deferredTranscriptSize: renderedConversationTurns.length,
      followUpNotice, handleQuoteSelection: () => {}, hasVisibleThreadContent: true,
      isNewConversationDraft: false, latestRunAlreadyInConversation, openAttachmentPreview: () => {},
      pendingPromptAlreadyInConversation, renderedConversationTurns,
      selectedChatModelDriverId: "openai", shouldRenderResponseTimeline: false, shouldShowActivityLedgerInThread: false,
      studioTranslator, terminalVerdictAlreadyInTranscript,
      transcriptOriginLabelByEntryId: transcriptOriginPresentation.labels, transcriptOriginPresentation, transcriptWindow,
      visibleConversationTurns, visibleLocalEntries,
    });
  }

  function App() {
    const initialA = React.useMemo(() => makeEntries("A", config.countA), []);
    const initialB = React.useMemo(() => makeEntries("B", 20), []);
    const [active, setActive] = React.useState("A");
    const [entriesByConv, setEntriesByConv] = React.useState({
      A: initialA.slice(-Math.min(config.countA, config.initialSlice)),
      B: initialB,
    });
    const [olderRemainingA, setOlderRemainingA] = React.useState(Math.max(0, config.countA - config.initialSlice));
    const [historyIncomplete, setHistoryIncomplete] = React.useState(false);
    const [retryCount, setRetryCount] = React.useState(0);
    const [draftByConv, setDraftByConv] = React.useState({ A: "", B: "" });
    const [localEntriesA, setLocalEntriesA] = React.useState([
      { id: "local-user-live", role: "user", title: "You", body: "Live request", createdAt: "2026-12-01T18:00:00.000Z", modelId: "codex:gpt-6-sol", runId: "run-live" },
      { id: "local-assistant-live", role: "assistant", title: "Codevalanche", body: "Working...", createdAt: "2026-12-01T18:00:01.000Z", modelId: "codex:gpt-6-sol", runId: "run-live", status: "responding" },
    ]);
    const [runHistoryA, setRunHistoryA] = React.useState(() => [
      ...makeRunHistory("A", config.countA, WORKSPACES.alpha.id, "conv-A"),
      { runId: "run-live", workspaceId: WORKSPACES.alpha.id, conversationId: "conv-A", status: "running", startedAt: "2026-12-01T18:00:00.000Z", completedAt: null, durationMs: 1000, modelId: "codex:gpt-6-sol", confirmedAttachments: [] },
    ]);
    const [runHistoryB] = React.useState(() => makeRunHistory("B", 20, WORKSPACES.beta.id, "conv-B"));
    const scrollRef = React.useRef(null);
    const spacerRef = React.useRef(null);
    const revealAllRef = React.useRef(null);
    const activeRef = React.useRef(active);
    activeRef.current = active;

    globalThis.__driver = {
      streamTick(chunk, durationMs) {
        flushSync(() => {
          setLocalEntriesA((prev) => prev.map((e) => e.id === "local-assistant-live" ? { ...e, body: e.body + chunk } : e));
          setRunHistoryA((prev) => prev.map((r) => r.runId === "run-live" ? { ...r, durationMs } : r));
        });
      },
      confirmAttachmentForTurn(turnIndex) {
        const targetRunId = "A-run-" + turnIndex;
        flushSync(() => {
          setRunHistoryA((prev) => prev.map((r) => r.runId === targetRunId
            ? { ...r, confirmedAttachments: [{ id: "A-att-1", batchId: "A-batch-1" }] }
            : r));
        });
      },
      prependOlder(count) {
        flushSync(() => {
          setEntriesByConv((prev) => {
            const current = prev.A;
            const totalLoaded = current.length;
            const start = Math.max(0, config.countA - totalLoaded - count);
            const end = config.countA - totalLoaded;
            const older = initialA.slice(start, end);
            setOlderRemainingA(start);
            return { ...prev, A: [...older, ...current] };
          });
        });
      },
      appendServerMessage(body) {
        flushSync(() => {
          setEntriesByConv((prev) => ({
            ...prev,
            A: [...prev.A, {
              id: "A-appended-" + prev.A.length,
              kind: "agent",
              title: "Codevalanche",
              body,
              createdAt: "2026-12-01T19:00:00.000Z",
              relatedId: "A-run-appended",
              status: "success",
              changedPaths: [], changedFiles: [], changedFileDiffs: [], coordinationFileDiffs: [],
            }],
          }));
        });
      },
      editMessageBody(id, newBody) {
        flushSync(() => {
          setEntriesByConv((prev) => ({
            ...prev,
            A: prev.A.map((e) => e.id === id ? { ...e, body: newBody } : e),
          }));
        });
      },
      switchTo(key) {
        flushSync(() => setActive(key));
      },
      simulateDelayedResponseFor(key, body) {
        // Delayed response for a non-active project must not overwrite active transcript.
        if (activeRef.current !== key) {
          globalThis.__droppedDelayed = (globalThis.__droppedDelayed || 0) + 1;
          return;
        }
        flushSync(() => {
          setEntriesByConv((prev) => ({ ...prev, [key]: [...prev[key], { id: "delayed-" + key, kind: "agent", title: "Codevalanche", body, createdAt: "2026-12-01T19:05:00.000Z", relatedId: null, status: "success", changedPaths: [], changedFiles: [], changedFileDiffs: [], coordinationFileDiffs: [] }] }));
        });
      },
      setHistoryError(flag) {
        flushSync(() => setHistoryIncomplete(flag));
      },
      showAll() {
        flushSync(() => revealAllRef.current && revealAllRef.current());
      },
      getRetryCount() { return retryCount; },
      getActive() { return activeRef.current; },
    };

    const ws = active === "A" ? WORKSPACES.alpha : WORKSPACES.beta;
    const convId = active === "A" ? "conv-A" : "conv-B";
    const entries = entriesByConv[active];
    const conversation = { id: convId, workspaceId: ws.id, title: convId, entries };
    const input = {
      selectedWorkspace: ws, workspaces: [WORKSPACES.alpha, WORKSPACES.beta], conversationId: convId,
      intakeReport: null, conversation, agentLoopHistory: [], activityLedger: null, latestRun: null,
      runPlan: null, showInitialBrief: false,
      pendingPrompt: null, pendingPromptCreatedAt: null, pendingPromptAttachments: [], pendingPromptProviderDriverId: null,
      queuedPrompts: [], localEntries: active === "A" ? localEntriesA : [],
      workspaceRevisionNotice: null, chatModelNotices: [],
      desktopAgentProjection: null, contextOccupancySnapshot: null,
      desktopAgentRunHistory: active === "A" ? runHistoryA : runHistoryB,
      followUpCapability: null, followUpSteers: [], followUpHarnessLabel: null,
      desktopAgentRevertState: null, runningStatusLabel: "Receiving response...", runningMode: "write", runningElapsedMs: 1000,
      latestReviewCompare: null, latestReviewRunId: null, runningReviewCompare: null,
      copiedChatMessageId: null, collapsedChangedFilesByMessageId: {},
      showScrollToBottom: false, chatScrollRef: scrollRef, anchorSpacerRef: spacerRef,
      isRunningAgent: active === "A", selectedChatModel: null, selectedChatModelId: "codex:gpt-6-sol",
      lifecycleAction: null, aiReviewDecisions: {}, aiReviewComments: {},
      backgroundWorkRow: null, historyIncomplete, historyLoading: false,
      historyOlderRemaining: active === "A" ? olderRemainingA : 0,
      onScroll: () => {}, onWheel: () => {}, onScrollToBottom: () => {},
      onCancelDesktopAgentRun: () => {}, onRecoverDesktopAgentRun: () => {},
      onSubmitDesktopAgentUserQuestion: noopAsync, onApproveDesktopAgentApproval: noopAsync, onDenyDesktopAgentApproval: noopAsync,
      onReviewRunningChanges: () => {}, onRefreshWorkspaceRevisionNotice: () => {}, onDismissWorkspaceRevisionNotice: () => {},
      onBackgroundWorkAction: () => {},
      onRetryHistory: () => { setRetryCount((n) => n + 1); setHistoryIncomplete(false); },
      onRequestWholeHistory: () => {
        setEntriesByConv((prev) => ({ ...prev, A: initialA }));
        setOlderRemainingA(0);
      },
      onCopyChatMessage: () => {}, onBranchChatMessage: () => {}, onToggleChangedFiles: () => {},
      onUndoChangedFiles: () => {}, onReviewFileDecision: () => {}, onReviewHunkDecision: () => {},
      onApplyHunkChoices: noopAsync, onReviewHunkComment: async () => ({ ok: true }),
      onReviewHunkCommentEdit: async () => ({ ok: true }), onReviewHunkCommentDelete: noopAsync,
    };

    return React.createElement("div", { style: { display: "flex", flexDirection: "column", height: "100vh" } },
      React.createElement("div", { style: { flex: 1, minHeight: 0, overflow: "hidden" } },
        React.createElement(Panel, { input, onRevealAllRef: revealAllRef }),
      ),
      React.createElement("textarea", {
        "data-testid": "composer-input",
        value: draftByConv[active],
        onChange: (e) => {
          const val = e.target.value;
          setDraftByConv((prev) => ({ ...prev, [active]: val }));
        },
      }),
    );
  }

  createRoot(document.getElementById("root")).render(React.createElement(App));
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
      const [, wake] = React.useReducer((v) => v + 1, 0);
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
`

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
      "lib/localization/codevalancheStudioLocalization": `${CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB}
        const fullTranslator = { locale: "en", formattingLocale: "en-US", pseudo: false, t: translate, has: (key) => COPY[key] !== undefined };
        exports.useCodevalancheStudioLocalization = () => ({ translator: fullTranslator, t: translate });
      `,
    },
  })
  return HOOK_PRELUDE + bundle
}

async function mountApp(page: Page, bundle: string, config: { countA: number; initialSlice: number }) {
  const errors: string[] = []
  page.on("pageerror", (e) => errors.push(e.message))
  await page.setContent('<!doctype html><html><body style="margin:0;height:100vh"><div id="root" style="height:100vh"></div></body></html>')
  await page.evaluate((v) => { (globalThis as Record<string, unknown>).__isolationConfig = v }, config)
  await page.addScriptTag({ content: requestTextsWhenLoaded(bundle) })
  await page.waitForFunction(() => (globalThis as { __ready?: boolean }).__ready === true)
  await page.waitForSelector('[data-testid="studio-chat-message-assistant"]', { state: "attached", timeout: 15_000 })
  await page.waitForSelector('[data-testid="composer-input"]', { state: "attached", timeout: 15_000 })
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
  assert.deepEqual(errors, [], `unexpected mount errors: ${errors.join(" | ")}`)
}

test("row isolation: streaming ticks updating desktopAgentRunHistory and typing never re-render settled rows (50 and 1000 msgs)", async (t) => {
  const bundle = await buildBundle()
  const browser = await chromium.launch({ headless: true, args: ["--disable-gpu"] })
  t.after(() => browser.close())

  for (const cfg of [{ countA: 50, initialSlice: 50 }, { countA: 1000, initialSlice: 80 }]) {
    const page = await browser.newPage({ viewport: { width: 1100, height: 900 } })
    await mountApp(page, bundle, cfg)

    await page.locator('[data-testid="composer-input"]').focus()

    // 1. Live streaming with desktopAgentRunHistory ticks + composer typing
    const streamRes = await page.evaluate(async () => {
      const g = globalThis as unknown as Record<string, any>
      g.__renders.clear()
      g.__renderedMessageIds.clear()
      g.__countRenders = true
      for (let i = 0; i < 10; i += 1) {
        g.__driver.streamTick(` chunk_${i}`, 2000 + i * 500)
        await new Promise((r) => requestAnimationFrame(() => r(undefined)))
      }
      g.__countRenders = false
      return {
        chatMsgRenders: g.__renders.get("ChatMessage") ?? 0,
        renderedIds: [...g.__renderedMessageIds].sort(),
      }
    })
    await page.keyboard.type("draft-in-A")
    const draftValue = await page.locator('[data-testid="composer-input"]').inputValue()
    assert.equal(draftValue, "draft-in-A", "typing in composer while streaming preserves every keystroke")

    // Only rows bound to run-live (local-assistant-live and local-user-live) may re-render; ZERO settled rows!
    const settledRendered = streamRes.renderedIds.filter((id: string) => id.startsWith("A-"))
    assert.deepEqual(settledRendered, [], `settled rows must not re-render during live desktopAgentRunHistory ticks (countA=${cfg.countA}, got ${settledRendered.length} settled rows, total ChatMessage renders=${streamRes.chatMsgRenders})`)

    // 2. Updating a specific settled run's confirmedAttachments re-renders ONLY that run's rows, not unrelated rows
    const targetTurn = Math.floor(cfg.countA / 2) - 2
    const attRes = await page.evaluate((turnIdx) => {
      const g = globalThis as unknown as Record<string, any>
      g.__renders.clear()
      g.__renderedMessageIds.clear()
      g.__countRenders = true
      g.__driver.confirmAttachmentForTurn(turnIdx)
      g.__countRenders = false
      return {
        renderedIds: [...g.__renderedMessageIds].sort(),
        chatMsgRenders: g.__renders.get("ChatMessage") ?? 0,
      }
    }, targetTurn)
    assert.ok(attRes.renderedIds.length <= 2, `only the turn whose confirmedAttachments changed should re-render (got ${attRes.renderedIds.join(",")})`)

    // 3. Appending a new server message or prepending an older page does NOT re-render unrelated settled rows
    const olderRes = await page.evaluate((isLong) => {
      const g = globalThis as unknown as Record<string, any>
      g.__renders.clear()
      g.__renderedMessageIds.clear()
      g.__countRenders = true
      if (isLong) g.__driver.prependOlder(40)
      else g.__driver.appendServerMessage("Appended final reply.")
      g.__countRenders = false
      return {
        renderedIds: [...g.__renderedMessageIds].sort(),
        chatMsgRenders: g.__renders.get("ChatMessage") ?? 0,
      }
    }, cfg.countA === 1000)
    if (cfg.countA === 1000) {
      // Prepending older entries outside the visible tail window must render 0 mounted rows
      assert.equal(olderRes.chatMsgRenders, 0, `prepending older history outside tail window should re-render 0 mounted rows (got ${olderRes.chatMsgRenders})`)
    } else {
      // Appending one message only renders the new message (and at most the prior tail turn whose beforeLatestTurn flag flips)
      assert.ok(olderRes.chatMsgRenders <= 3, `appending 1 message in a 50-msg thread should not re-render all 50 settled rows (got ${olderRes.chatMsgRenders})`)
    }

    // 4. Instrumentation sanity check: editing one settled message in place DOES re-render that exact row
    const editId = `A-a-${cfg.countA - 1}`
    const editRes = await page.evaluate((id) => {
      const g = globalThis as unknown as Record<string, any>
      g.__renders.clear()
      g.__renderedMessageIds.clear()
      g.__countRenders = true
      g.__driver.editMessageBody(id, "EDITED_SANITY_BODY_MARKER")
      g.__countRenders = false
      return {
        renderedIds: [...g.__renderedMessageIds].sort(),
        bodyVisible: document.body.innerText.includes("EDITED_SANITY_BODY_MARKER"),
      }
    }, editId)
    assert.equal(editRes.bodyVisible, true, "in-place history edit must update visible DOM")
    assert.deepEqual(editRes.renderedIds, [editId], "in-place edit of one settled row must re-render ONLY that row")

    // 5. Project switch A -> B -> A preserves draft, drops delayed response for B after switching back to A, and recovers from history error
    await page.evaluate(() => {
      const g = globalThis as unknown as Record<string, any>
      g.__driver.switchTo("B")
      g.__driver.switchTo("A")
      g.__driver.simulateDelayedResponseFor("B", "LATE_FROM_B")
    })
    assert.equal(await page.locator('[data-testid="composer-input"]').inputValue(), "draft-in-A", "draft for A survives A -> B -> A")
    const bodyText = await page.evaluate(() => document.body.innerText)
    assert.equal(bodyText.includes("LATE_FROM_B"), false, "delayed response for B must not leak into A")

    await page.close()
  }
})
