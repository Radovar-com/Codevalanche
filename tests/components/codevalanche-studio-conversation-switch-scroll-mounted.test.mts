import assert from "node:assert/strict"
import path from "node:path"
import test from "node:test"

import type { Page } from "@playwright/test"
import ts from "typescript"

import {
  buildCodevalancheChromiumBundle,
  CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
  CODEVALANCHE_ICON_STUB,
  openCodevalancheChromiumBundle,
  readCommittedSource,
} from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { motionRegressionCss } from "../_helpers/codevalancheMotionRegression.mts"

/**
 * WHERE THE READER LEFT A THREAD IS WHERE THEY FIND IT (owner, 14 Oct 2026,
 * EXE 0.2.9416): "I am at the bottom of A, I open B and scroll in it, I go back
 * to A and it is not where I left it." With or without an agent running.
 *
 * The REAL transcript (CodevalancheStudioChatTranscriptView: the deferred mount
 * keyed by conversation, the visible window, its rows and their Markdown) and
 * the REAL scroll owner (useAgentChatScrollController), styled by the app's own
 * stylesheet, in Chromium. A switch lands the way the shell lands it: the other
 * thread's payload in a render of its own, the panes the conversation's own.
 * The reader scrolls with the mouse wheel.
 *
 * Run against the code before the fix with CODEVALANCHE_REMEDIATION_BASELINE=1.
 */

const BASELINE_SHA = "7f6cf277df9a56057c14e651a85206314e86e75a"
const BASELINE = process.env.CODEVALANCHE_REMEDIATION_BASELINE === "1"
const BASELINE_FILES = [
  "app/studio/_components/containers/useAgentChatScrollController.ts",
  "app/studio/_components/transcript/scrollRestore.ts",
]

const ENTRY = `
  import React from "react";
  import { createRoot } from "react-dom/client";
  import { publishCodevalancheVoiceModeLive } from "@/app/studio/_components/codevalancheVoiceModeLive.ts";
  import { CodevalancheStudioChatTranscriptView } from "@/app/studio/_components/CodevalancheStudioChatTranscriptView";
  import { useAgentChatScrollController } from "@/app/studio/_components/containers/useAgentChatScrollController";
  import { buildCodevalancheStudioPendingPromptEntry, isCodevalancheStudioPendingPromptRepresented, projectCodevalancheStudioConversationReadModel } from "@/app/studio/_components/containers/codevalancheStudioConversationProjection";
  import { isCodevalancheStudioEarlierSteerSegment } from "@/app/studio/_components/containers/codevalancheStudioSteerSegments";
  import { isVisibleChatConversationEntry, isVisibleStudioChatLocalEntry } from "@/app/studio/_components/codevalancheStudioChatPanelModel";
  import { isAgentRunRepresentedInConversation } from "@/app/studio/_components/chatTimelineModel";
  import { splitCodevalancheTranscriptTurns } from "@/app/studio/_components/transcript/visibleWindow.ts";
  import { useCodevalancheTranscriptWindow } from "@/app/studio/_components/transcript/useCodevalancheTranscriptWindow.ts";
  import { useStudioTranscriptSearchTarget } from "@/app/studio/_components/transcript/useStudioTranscriptSearchTarget.ts";
  import { useStudioConversationResourceOwner } from "@/app/studio/_components/useStudioConversationResourceOwner.ts";
  import { CodevalancheStudioSidebarOverlays } from "@/app/studio/_components/CodevalancheStudioSidebarOverlays.tsx";
  import { useCodevalancheStudioSidebarSearchResults } from "@/app/studio/_components/useCodevalancheStudioSidebarSearchResults.ts";
  import { publishCodevalancheTranscriptRevealRequest } from "@/app/studio/_components/transcript/revealRequest.ts";
  import { deriveTranscriptRows, planTranscriptForkPresentation } from "@/app/studio/_components/transcript/timelineRowModel";
  import { buildCodevalancheStudioComposerFollowUpNotice } from "@/app/studio/_components/codevalancheStudioComposerFollowUpNoticeModel";
  import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization";

  const WORKSPACE = { id: "workspace-switch", name: "Switch", rootDir: "C:/fixture", createdAt: "2026-10-01T00:00:00.000Z" };
  const none = { changedPaths: [], changedFiles: [], changedFileDiffs: [], coordinationFileDiffs: [] };
  function turn(prefix, index) {
    const at = new Date(Date.UTC(2026, 9, 14, 8, 0, 0) + index * 20000).toISOString();
    const answer = "Round " + index + " of " + prefix + ". " + "The row at src/feature.ts still reads the old value, so the panel shows the previous thread. ".repeat(4 + (index % 5));
    return [
      { ...none, id: "message:" + prefix + "-user-" + index, kind: "user", title: "You", body: prefix + " question " + index + ": keep going.", createdAt: at, status: "neutral" },
      { ...none, id: "message:" + prefix + "-agent-" + index, kind: "agent", title: "Codevalanche", body: answer, createdAt: at, status: "success" },
    ];
  }
  const config = globalThis.__switchConfig;
  const threads = {};
  for (const id of ["A", "B"]) {
    threads[id] = [];
    for (let index = 0; index < config.turns[id]; index += 1) threads[id].push(...turn(id, index));
  }
  const summaries = Object.entries(threads).map(([id, rows]) => ({
    id, title: id === "A" ? "Long archive" : "Control thread", archived: false,
    updatedAt: rows.at(-1).createdAt, lastActivityOrder: rows.length, lastRunId: null,
  }));
  const workspaces = [WORKSPACE];
  const subject = { tenantId: "fixture", userId: "reader" };
  const router = { push: (href) => window.history.pushState(null, "", href), refresh() {} };
  function pageFor(id, limit = 80) {
    return { selectedConversationId: id, selectedConversationArchived: false,
      conversationReport: { entries: threads[id].slice(-limit), entryTotal: threads[id].length },
      agentLoopHistory: [], sourceDecisionDiagnostics: [], startProvenance: null };
  }
  const boot = config.historySearch ? { workspace: WORKSPACE, conversationSummaries: summaries, ...pageFor("A") } : null;
  if (boot) {
    window.history.replaceState(null, "", "?" + new URLSearchParams({ workspaceId: WORKSPACE.id, conversationId: "A" }));
    for (const method of ["pushState", "replaceState"]) {
      const original = window.history[method].bind(window.history);
      window.history[method] = (...args) => { original(...args); window.dispatchEvent(new Event("fixture-route")); };
    }
    window.__historyRows = (id) => threads[id];
  }

  function SearchOverlay({ conversationId }) {
    const [searchOpen, setSearchOpen] = React.useState(false);
    const [searchQuery, setSearchQuery] = React.useState("");
    const results = useCodevalancheStudioSidebarSearchResults({
      workspaces, selectedWorkspaceId: WORKSPACE.id, conversations: summaries, searchOpen, searchQuery,
    });
    return React.createElement(React.Fragment, null,
      React.createElement("button", { onClick: () => setSearchOpen(true) }, "Search this project"),
      ...summaries.map((summary) => React.createElement("button", { key: summary.id,
        onClick: () => router.push("/studio?" + new URLSearchParams({ workspaceId: WORKSPACE.id, conversationId: summary.id })) },
        "Open " + summary.title)),
      React.createElement(CodevalancheStudioSidebarOverlays, {
        ...results, workspaces, selectedWorkspace: WORKSPACE, selectedConversationId: conversationId,
        projectWorkspaces: workspaces, projectRenameValue: "", router, searchOpen, searchInProject: true, searchQuery, setSearchQuery,
        projectPendingRename: null, projectPendingRemoval: null, projectPendingArchive: null, archivedPendingDelete: null,
        closeStudioOverlay: () => setSearchOpen(false), setSimpleOverlayOpen: (_kind, open) => setSearchOpen(open),
      }));
  }

  /** The chat panel's transcript derivation (CodevalancheStudioChatPanel.tsx). */
  function Panel({ input }) {
    const { translator: studioTranslator } = useCodevalancheStudioLocalization();
    const chatTranscriptSurfaceId = "chat";
    const visibleLocalEntryCandidates = input.localEntries.filter(isVisibleStudioChatLocalEntry);
    const pendingPromptEntry = buildCodevalancheStudioPendingPromptEntry(input, visibleLocalEntryCandidates, "You");
    const conversationReadModel = projectCodevalancheStudioConversationReadModel({
      serverEntries: input.conversation.entries, localEntries: visibleLocalEntryCandidates,
      isServerChatTurn: isVisibleChatConversationEntry, pendingPromptEntry,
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
    const pendingPromptAlreadyInConversation = isCodevalancheStudioPendingPromptRepresented({
      turns: visibleConversationTurns, prompt: input.pendingPrompt, createdAt: input.pendingPromptCreatedAt, runId: pendingPromptEntry?.runId,
    });
    const transcriptWindow = useCodevalancheTranscriptWindow({
      conversationKey: input.conversationId, totalTurns: visibleConversationTurns.length,
      turnMessageIds: visibleConversationTurns.map((turn) => turn.steerSegment ? turn.id : turn.serverEntry?.id ?? turn.localEntry?.id ?? null),
      hasUnreadHistory: false, onRevealUnreadHistory: () => {},
    });
    const transcriptTurnSplit = splitCodevalancheTranscriptTurns(visibleConversationTurns, transcriptWindow.window);
    return React.createElement(CodevalancheStudioChatTranscriptView, {
      input, chatTranscriptSurfaceId, conversationEntries,
      collapsedConversationTurns: transcriptTurnSplit.collapsed.map((turn) => ({
        id: turn.id, role: turn.role, title: String(turn.serverEntry?.title ?? turn.localEntry?.title ?? ""),
        body: turn.steerSegment ? turn.body : String(turn.serverEntry?.body ?? turn.localEntry?.body ?? ""),
      })),
      deferredTranscriptSize: transcriptTurnSplit.rendered.length,
      followUpNotice: buildCodevalancheStudioComposerFollowUpNotice({ isRunningAgent: input.isRunningAgent, capability: null, steers: [], harnessLabel: null }),
      handleQuoteSelection: () => {}, hasVisibleThreadContent: true, isNewConversationDraft: false,
      latestRunAlreadyInConversation: isAgentRunRepresentedInConversation(conversationEntries, input.latestRun?.id),
      openAttachmentPreview: () => {}, pendingPromptAlreadyInConversation,
      renderedConversationTurns: input.blockedMessageId
        ? transcriptTurnSplit.rendered.filter((turn) => turn.serverEntry?.id !== input.blockedMessageId)
        : transcriptTurnSplit.rendered,
      selectedChatModelDriverId: "anthropic", shouldRenderResponseTimeline: false, shouldShowActivityLedgerInThread: false,
      studioTranslator, terminalVerdictAlreadyInTranscript: false,
      transcriptOriginLabelByEntryId: transcriptOriginPresentation.labels, transcriptOriginPresentation, transcriptWindow,
      visibleConversationTurns, visibleLocalEntries,
    });
  }

  const noopAsync = async () => undefined;
  function Studio() {
    const [shownFixture, setShown] = React.useState({ conversationId: "A", entries: threads.A });
    const [serverSelected, setServerSelected] = React.useState(boot);
    const resource = useStudioConversationResourceOwner({ initialSelected: boot, serverSelected, composerDraftStorageSubject: subject, router });
    const shown = config.historySearch ? {
      conversationId: resource.selected.selectedConversationId, entries: resource.selected.conversationReport.entries,
    } : shownFixture;
    if (config.historySearch) window.__resourceSnapshot = {
      conversationId: shown.conversationId, ids: shown.entries.map((entry) => entry.id),
      remaining: resource.conversationHistoryLoad.olderRemaining,
    };
    const [showScrollToBottom, setShowScrollToBottom] = React.useState(false);
    const [mounted, setMounted] = React.useState(true);
    const [search, setSearch] = React.useState(null);
    const [blockedMessageId, setBlockedMessageId] = React.useState(null);
    // A turn sent in a thread, and the words its run has streamed so far.
    const [sent, setSent] = React.useState({ A: null, B: null });
    const [streamed, setStreamed] = React.useState({ A: "", B: "" });
    const conversationId = shown.conversationId;
    useStudioTranscriptSearchTarget({
      workspaceId: WORKSPACE.id, conversationId, messageId: search, entries: shown.entries,
      olderRemaining: 0, historyStatus: "complete", requestOlder: () => {},
    });
    const prompt = sent[conversationId];
    const promptDay = config.historySearch ? "2026-10-15" : "2026-10-14";
    const localEntries = prompt ? [
      { id: "desktop-user-" + prompt, role: "user", title: "You", body: "One more thing.", createdAt: promptDay + "T09:00:00.000Z" },
      { id: "desktop-assistant-" + prompt, role: "assistant", title: "Codevalanche", body: "Working. " + streamed[conversationId], createdAt: promptDay + "T09:00:01.000Z", status: "responding" },
    ] : [];
    const scroll = useAgentChatScrollController({
      workspaceId: WORKSPACE.id, conversationId, conversationEntryCount: shown.entries.length,
      transcriptMessageIds: shown.entries.map((entry) => entry.id), latestRunId: null,
      pendingPromptId: prompt, pendingPromptCreatedAt: prompt ? promptDay + "T09:00:00.000Z" : null,
      streamingContentLength: localEntries.reduce((total, entry) => total + entry.body.length, 0),
      noticeCount: 0, isRunningAgent: Boolean(prompt), showScrollToBottom, onRequestOlderHistory: resource.conversationHistoryLoad.requestOlder,
      dispatch: (action) => { if (action.type === "chat/setShowScrollToBottom") setShowScrollToBottom(action.show); },
    });
    globalThis.__studio = {
      hide() { setMounted(false); },
      show() { setMounted(true); },
      block(messageId) { setBlockedMessageId(messageId); },
      link(messageId) {
        window.history.replaceState(null, "", "?" + new URLSearchParams({ workspaceId: WORKSPACE.id, conversationId, messageId }));
        setSearch(messageId);
      },
      find(messageId) { publishCodevalancheTranscriptRevealRequest({ conversationKey: conversationId, workspaceId: WORKSPACE.id, messageId, intent: "search" }); },
      reveal(messageId) { publishCodevalancheTranscriptRevealRequest({ conversationKey: conversationId, messageId }); },
      // The other thread's payload lands in a render of its own, as the
      // conversation resource's answer does, not inside the click.
      open(id) {
        window.history.pushState(null, "", "?" + new URLSearchParams({ workspaceId: WORKSPACE.id, conversationId: id }));
        setSearch(null);
        setTimeout(() => setShown({ conversationId: id, entries: threads[id] }));
      },
      // The composer's send: primed to land on the turn, which then renders.
      caption(text) { publishCodevalancheVoiceModeLive(WORKSPACE.id + ":" + conversationId, {forming: text ? {text,settled:false} : null, waiting:[], handed:null}); },
      send(id, source) { scroll.primeSubmittedTurnAutoFollow(source); setSent((current) => ({ ...current, [id]: "prompt-" + id })); },
      stream(id, text) { setStreamed((current) => ({ ...current, [id]: current[id] + text })); },
      finish(id) { setSent((current) => ({ ...current, [id]: null })); },
      // Settled turns the thread gained, on screen or not.
      grow(id, turns) {
        const from = threads[id].length / 2;
        for (let index = from; index < from + turns; index += 1) threads[id] = [...threads[id], ...turn(id, index)];
        if (config.historySearch) setServerSelected({ ...boot, ...pageFor(id) });
        else setShown((current) => current.conversationId === id ? { ...current, entries: threads[id] } : current);
      },
    };
    // A switch that clamps the previous thread's offset to the new thread's
    // height makes the browser queue a scroll event for its next frame, and
    // React may run the switch's effects before or after that frame (it yields
    // to the browser first). The fixture delivers that event before them, every
    // time: the order in which the arriving thread's position was lost.
    const chatInputRef = React.useRef(null);
    const scrollTopRef = React.useRef(0);
    React.useEffect(() => {
      const scroller = scroll.chatScrollRef.current;
      const remember = () => { scrollTopRef.current = scroller.scrollTop; };
      scroller.addEventListener("scroll", remember);
      return () => scroller.removeEventListener("scroll", remember);
    }, []);
    React.useLayoutEffect(() => {
      const scroller = scroll.chatScrollRef.current;
      if (scroller && scroller.scrollTop !== scrollTopRef.current) scroller.dispatchEvent(new Event("scroll"));
    }, [conversationId]);
    const input = {
      selectedWorkspace: WORKSPACE, workspaces: [WORKSPACE], conversationId, blockedMessageId,
      intakeReport: null, conversation: { id: conversationId, workspaceId: WORKSPACE.id, title: conversationId, entries: shown.entries },
      agentLoopHistory: [], activityLedger: null, latestRun: null, runPlan: null, showInitialBrief: false,
      pendingPrompt: null, pendingPromptCreatedAt: null, pendingPromptAttachments: [], pendingPromptProviderDriverId: null,
      queuedPrompts: [], localEntries, workspaceRevisionNotice: null, chatModelNotices: [],
      desktopAgentProjection: null, contextOccupancySnapshot: null, desktopAgentRunHistory: [],
      followUpCapability: null, followUpSteers: [], followUpHarnessLabel: null, desktopAgentRevertState: null,
      runningStatusLabel: "Working", runningMode: "write", runningElapsedMs: 0,
      latestReviewCompare: null, latestReviewRunId: null, runningReviewCompare: null,
      copiedChatMessageId: null, collapsedChangedFilesByMessageId: {},
      showScrollToBottom, chatInputRef, chatScrollRef: scroll.chatScrollRef, anchorSpacerRef: scroll.anchorSpacerRef,
      isRunningAgent: Boolean(prompt), selectedChatModel: null, selectedChatModelId: "claude-code:claude-opus-5-5",
      lifecycleAction: null, aiReviewDecisions: {}, aiReviewComments: {},
      backgroundWorkRow: null, historyIncomplete: false, historyLoading: resource.conversationHistoryLoad.status === "loading",
      historyOlderRemaining: resource.conversationHistoryLoad.olderRemaining,
      onScroll: scroll.handleChatScroll, onWheel: scroll.handleChatWheel, onScrollToBottom: scroll.scrollChatToBottom,
      onCancelDesktopAgentRun: () => {}, onRecoverDesktopAgentRun: () => {},
      onSubmitDesktopAgentUserQuestion: noopAsync, onApproveDesktopAgentApproval: noopAsync, onDenyDesktopAgentApproval: noopAsync,
      onReviewRunningChanges: () => {}, onRefreshWorkspaceRevisionNotice: () => {}, onDismissWorkspaceRevisionNotice: () => {},
      onBackgroundWorkAction: () => {}, onRetryHistory: () => {}, onRequestWholeHistory: () => {},
      onCopyChatMessage: () => {}, onBranchChatMessage: () => {}, onToggleChangedFiles: () => {}, onUndoChangedFiles: () => {},
      onReviewFileDecision: () => {}, onReviewHunkDecision: () => {}, onApplyHunkChoices: noopAsync,
      onReviewHunkComment: async () => ({ ok: true }), onReviewHunkCommentEdit: async () => ({ ok: true }), onReviewHunkCommentDelete: noopAsync,
    };
    // The content area: the conversation's container and, beside it, the
    // region its own panes take (CodevalancheStudioPaneWorkspace).
    return React.createElement("div", { className: "flex min-h-0 min-w-0", style: { height: "100vh" } },
      config.historySearch ? React.createElement(SearchOverlay, { conversationId }) : null,
      React.createElement("section", { className: "relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden" },
        React.createElement("div", { className: "flex h-full min-h-0 flex-col overflow-hidden" },
          mounted ? React.createElement(Panel, { input }) : null,
          React.createElement("div", { "data-testid": "composer", style: { height: 140, flexShrink: 0 } }))),
      config.panes?.[conversationId] ? React.createElement("div", { "data-testid": "pane-region", style: { width: 520, flexShrink: 0 } }) : null);
  }

  createRoot(document.getElementById("root")).render(React.createElement(Studio));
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

/** The scroll owner as it was at `BASELINE_SHA`, for the red half of the proof. */
function baselineModules(): Record<string, string> {
  if (!BASELINE) return {}
  return Object.fromEntries(BASELINE_FILES.map((file) => {
    const code = ts.transpileModule(readCommittedSource(BASELINE_SHA, file), {
      compilerOptions: { esModuleInterop: true, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
      fileName: file,
    }).outputText.replace(/require\((['"])(\.[^'"]+)\1\)/gu, (_match, quote: string, relative: string) =>
      `require(${quote}@/${path.posix.normalize(path.posix.join(path.posix.dirname(file), relative))}${quote})`)
    return [file.replace(/\.ts$/u, ""), code]
  }))
}

let bundlePromise: Promise<string> | undefined
function bundle(): Promise<string> {
  return bundlePromise ??= buildCodevalancheChromiumBundle({
    entry: ENTRY,
    stubsBySpec: {
      "lucide-react": CODEVALANCHE_ICON_STUB,
      "next/dynamic": DYNAMIC_STUB,
      "next/link": `const React=require('react');exports.__esModule=true;exports.default=({onClick,onNavigate,scroll,...props})=>
        React.createElement('a',{...props,onClick(event){
          onClick?.(event);
          if (event.defaultPrevented || !window.__switchConfig.historySearch) return;
          event.preventDefault();
          let handled=false;
          onNavigate?.({preventDefault(){handled=true;}});
          if(!handled) window.history.pushState(null,'',props.href);
        }});`,
      "next/navigation": `const React=require('react');
        const subscribe = (onChange) => {
          window.addEventListener('fixture-route', onChange);
          window.addEventListener('popstate', onChange);
          return () => { window.removeEventListener('fixture-route', onChange); window.removeEventListener('popstate', onChange); };
        };
        exports.useRouter=()=>({push(){},replace(){},refresh(){},prefetch(){}});
        exports.usePathname=()=>'/studio';
        exports.useSearchParams=()=>new URLSearchParams(React.useSyncExternalStore(subscribe,()=>window.location.search));`,
    },
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": `${CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB}
        const fullTranslator = { locale: "en", formattingLocale: "en-US", pseudo: false, t: translate, has: (key) => COPY[key] !== undefined };
        exports.useCodevalancheStudioLocalization = () => ({ translator: fullTranslator, t: translate });
      `,
      // The localization runtime reads a fresh install's settings, with no network.
      "lib/desktop/settings/codevalancheDesktopSettingsClient": "const {createDefaultCodevalancheDesktopSettings}=require('@/lib/desktop/codevalancheDesktopSettings.ts');exports.fetchCodevalancheDesktopSettings=async()=>({ok:true,settings:createDefaultCodevalancheDesktopSettings()});",
      "lib/ui/browserTimer": "exports.scheduleCancellableBrowserTimeout = () => () => {};",
      "app/studio/_components/CodevalancheStudioAutomationsDialog": "exports.CodevalancheStudioAutomationsDialog = exports.CodevalancheStudioAutomationsBoard = () => null;",
      "app/studio/_components/CodevalancheLogoutConfirmDialog": "exports.CodevalancheLogoutConfirmDialog = () => null;",
      ...baselineModules(),
    },
  })
}

type Thread = "A" | "B"
type SwitchConfig = { turns: Record<Thread, number>; panes?: Partial<Record<Thread, boolean>>; historySearch?: boolean }
type Place = {
  conversation: string | null
  scrollTop: number
  distanceFromBottom: number
  /** The message at the top of the viewport, and where its top sits below the viewport's top. */
  topMessage: string | null
  topOffset: number | null
  /** The scroll owner's own account of its last restore decision. */
  restore: string | null
}

async function mountStudio(t: import("node:test").TestContext, config: SwitchConfig) {
  // 28 Nov 2026: the session store now asks who is signed in when the transcript mounts. This fixture
  // has no account, so it says so; unanswered, the request failed by name and every test here was red
  // on that console line alone, before its own assertions were read.
  // Likewise the emoji reactions of the opened conversation (22 Dec 2026): it has none.
  const signedOut = `{ const real = globalThis.fetch; globalThis.fetch = (input, init) => { const url = String(typeof input === "string" ? input : input?.url ?? input)
    const answer = url.includes("/api/codevalanche/auth/session") ? { ok: true, session: null } : url.endsWith("/reactions") ? { ok: true, reactions: [] } : null
    return answer ? Promise.resolve(new Response(JSON.stringify(answer), { headers: { "content-type": "application/json" } })) : real(input, init) } }`
  const script = `${signedOut}\nglobalThis.__switchConfig = ${JSON.stringify(config)};\n${await bundle()}`
  const { page, errors } = await openCodevalancheChromiumBundle(t, script, { viewport: { width: 1280, height: 800 } })
  await page.addStyleTag({ content: await motionRegressionCss() })
  await page.waitForSelector("[data-testid=studio-chat-message-assistant]", { state: "attached" })
  await settle(page)
  return { page, errors }
}

function place(page: Page): Promise<Place> {
  return page.evaluate(() => {
    const boundary = document.querySelector<HTMLElement>("[data-testid=codevalanche-deferred-chat-transcript]")!
    const scroller = boundary.closest<HTMLElement>(".overflow-auto")!
    const top = scroller.getBoundingClientRect().top
    const first = Array.from(scroller.querySelectorAll<HTMLElement>("[data-message-id]"))
      .find((element) => element.getBoundingClientRect().bottom > top + 1) ?? null
    return {
      conversation: boundary.getAttribute("data-conversation-key"),
      scrollTop: Math.round(scroller.scrollTop),
      distanceFromBottom: Math.round(scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight),
      topMessage: first?.dataset.messageId ?? null,
      topOffset: first ? Math.round(first.getBoundingClientRect().top - top) : null,
      restore: scroller.dataset.transcriptRestore ?? null,
    }
  })
}

/** Until the transcript has held still for a few frames. */
async function settle(page: Page): Promise<Place> {
  let last = await place(page)
  for (let i = 0; i < 40; i++) {
    await page.waitForTimeout(80)
    const now = await place(page)
    if (now.scrollTop === last.scrollTop && now.distanceFromBottom === last.distanceFromBottom) return now
    last = now
  }
  return last
}

/** One of the fixture's drivers (`globalThis.__studio`): open, send, stream, grow. */
function drive(page: Page, action: "caption" | "find" | "open" | "send" | "stream" | "grow" | "hide" | "show" | "link" | "reveal" | "block" | "finish", ...args: unknown[]): Promise<void> {
  return page.evaluate(({ action, args }) => {
    const studio = (globalThis as unknown as { __studio: Record<string, (...values: unknown[]) => void> }).__studio
    studio[action]!(...args)
  }, { action, args })
}

async function open(page: Page, id: Thread): Promise<Place> {
  await drive(page, "open", id)
  await page.waitForFunction((conversationId) =>
    document.querySelector("[data-testid=codevalanche-deferred-chat-transcript]")?.getAttribute("data-conversation-key") === conversationId, id)
  return settle(page)
}

/** The reader's own mouse wheel over the transcript. */
async function wheel(page: Page, deltaY: number, steps: number): Promise<Place> {
  await page.mouse.move(640, 300)
  for (let step = 0; step < steps; step++) {
    await page.mouse.wheel(0, deltaY)
    await page.waitForTimeout(60)
  }
  return settle(page)
}

async function streamWords(page: Page, id: Thread, deltas: number): Promise<Place> {
  for (let index = 0; index < deltas; index++) {
    await drive(page, "stream", id, "More words arrive while the agent works. ".repeat(6))
    await page.waitForTimeout(50)
  }
  return settle(page)
}

/** Where a message's top sits below the viewport's top now. */
function offsetOf(page: Page, messageId: string): Promise<number | null> {
  return page.evaluate((id) => {
    const scroller = document.querySelector<HTMLElement>("[data-testid=codevalanche-deferred-chat-transcript]")!.closest<HTMLElement>(".overflow-auto")!
    const element = Array.from(scroller.querySelectorAll<HTMLElement>("[data-message-id]")).find((candidate) => candidate.dataset.messageId === id)
    return element ? Math.round(element.getBoundingClientRect().top - scroller.getBoundingClientRect().top) : null
  }, messageId)
}

/** The reader opens the other thread and reads part of the way up it. */
async function readOtherThreadMidWay(page: Page): Promise<void> {
  assert.equal((await open(page, "B")).conversation, "B")
  const inB = await wheel(page, -700, 3)
  assert.ok(inB.distanceFromBottom > 1000, `the reader is part of the way up B: ${JSON.stringify(inB)}`)
}

test("a thread left at its end comes back at its end, whether the reader scrolled there, used Scroll to latest, or the panes differ", async (t) => {
  const cases: Array<{ name: string; how: "scroll" | "jump"; panes?: SwitchConfig["panes"] }> = [
    { name: "scrolled back down", how: "scroll" },
    { name: "Scroll to latest", how: "jump" },
    { name: "Scroll to latest; B has its panes open", how: "jump", panes: { B: true } },
    { name: "Scroll to latest; A has its panes open", how: "jump", panes: { A: true } },
  ]
  for (const { name, how, panes } of cases) {
    const { page, errors } = await mountStudio(t, { turns: { A: 30, B: 30 }, panes })
    // The reader read back in A once: that place is saved for A.
    const readingBack = await wheel(page, -600, 2)
    assert.ok(readingBack.distanceFromBottom > 1000, `${name}: the reader is reading back in A`)
    if (how === "scroll") await wheel(page, 800, 4)
    else await page.getByRole("button", { name: "Scroll to latest message" }).click()
    const atEnd = await settle(page)
    assert.equal(atEnd.distanceFromBottom, 0, `${name}: A is at its end before the switch`)

    await readOtherThreadMidWay(page)
    const back = await open(page, "A")
    assert.equal(back.conversation, "A")
    assert.ok(back.distanceFromBottom <= 1,
      `${name}: A comes back at its end, not at the place the reader had read back to: ${JSON.stringify(back)}`)
    assert.match(back.restore ?? "", /^follow-end/u, name)
    assert.deepEqual(errors, [], name)
    await page.close()
  }
})

test("hands-free submission leaves a reader in place with a live caption on the return control", async (t) => {
  const { page, errors } = await mountStudio(t, { turns: { A: 30, B: 30 } })
  const reading = await wheel(page, -600, 2)
  assert.ok(reading.distanceFromBottom > 600)
  const jump = page.getByTestId("studio-chat-scroll-to-latest")
  await drive(page, "caption", "Explain the previous step.")
  await settle(page)
  const caption = await jump.innerText()
  const bounds = await jump.boundingBox()
  assert.ok(bounds && bounds.x >= 0 && bounds.x + bounds.width <= page.viewportSize()!.width)
  assert.ok(Math.abs(bounds.x + bounds.width / 2 - page.viewportSize()!.width / 2) <= 2)
  await drive(page, "send", "A", "voice")
  await drive(page, "caption", null)
  const after = await streamWords(page, "A", 4)
  // A virtual window can shed offscreen rows. Compare the visible text at its pixel, not the document offset.
  assert.equal(after.topMessage, reading.topMessage, JSON.stringify({reading,after}))
  assert.ok(reading.topOffset !== null && after.topOffset !== null && Math.abs(after.topOffset - reading.topOffset) <= 2, JSON.stringify({reading,after}))
  assert.match(caption, /Explain the previous step/)
  assert.doesNotMatch(await jump.innerText(), /Explain the previous step/)
  await jump.click()
  await page.waitForFunction(() => !document.querySelector("[data-testid=studio-chat-scroll-to-latest]"))
  assert.ok((await settle(page)).distanceFromBottom <= 2)
  assert.deepEqual(errors, [])
})

test("a thread whose run is streaming comes back at its end and keeps following it, though it grew while the reader was away", async (t) => {
  const { page, errors } = await mountStudio(t, { turns: { A: 30, B: 30 } })
  await wheel(page, -600, 2)
  // The reader sends a turn in A: the transcript goes to its end and follows the run.
  await drive(page, "send", "A")
  const following = await streamWords(page, "A", 6)
  assert.equal(following.distanceFromBottom, 0, `A follows its run: ${JSON.stringify(following)}`)

  await readOtherThreadMidWay(page)
  // Meanwhile A's run goes on, and the thread gains settled turns.
  await streamWords(page, "A", 4)
  await drive(page, "grow", "A", 2)

  const back = await open(page, "A")
  assert.ok(back.distanceFromBottom <= 1, `A comes back at its end: ${JSON.stringify(back)}`)
  const stillFollowing = await streamWords(page, "A", 6)
  assert.ok(stillFollowing.distanceFromBottom <= 1, `and keeps following the run: ${JSON.stringify(stillFollowing)}`)
  assert.equal(await page.getByRole("button", { name: "Scroll to latest message" }).count(), 0, "nothing offers a jump to the end the reader is at")
  assert.deepEqual(errors, [])
})

test("a thread left mid-way comes back at the same message, at the same height, though the other thread was read further down than this one is long", async (t) => {
  const { page, errors } = await mountStudio(t, { turns: { A: 12, B: 30 } })
  const left = await wheel(page, -600, 2)
  assert.ok(left.topMessage && left.topOffset !== null && left.distanceFromBottom > 1000, `the reader is mid-way in A: ${JSON.stringify(left)}`)

  await readOtherThreadMidWay(page)
  const back = await open(page, "A")
  assert.equal(back.restore, "restored-anchor", `A restores the reader's place: ${JSON.stringify(back)}`)
  const offset = await offsetOf(page, left.topMessage!)
  assert.ok(offset !== null && Math.abs(offset - left.topOffset!) <= 1,
    `${left.topMessage} sits where it sat: ${left.topOffset}px then, ${offset}px now (${JSON.stringify(back)})`)
  assert.deepEqual(errors, [])
})

test("a thread left mid-way above its newest turns comes back there: the window opens onto the message", async (t) => {
  // 80 turns: the transcript renders the newest 40 when the thread opens.
  const { page, errors } = await mountStudio(t, { turns: { A: 40, B: 30 } })
  await wheel(page, -1500, 24)
  const left = await wheel(page, 900, 2)
  assert.ok(left.topMessage && left.topOffset !== null, `the reader is on a message: ${JSON.stringify(left)}`)
  assert.ok(Number(left.topMessage.split("-").pop()) < 20, `the message is older than the newest 40 turns: ${left.topMessage}`)

  await readOtherThreadMidWay(page)
  const back = await open(page, "A")
  assert.equal(back.restore, "restored-anchor", `A restores the reader's place: ${JSON.stringify(back)}`)
  const offset = await offsetOf(page, left.topMessage!)
  assert.ok(offset !== null && Math.abs(offset - left.topOffset!) <= 1,
    `${left.topMessage} sits where it sat: ${left.topOffset}px then, ${offset}px now (${JSON.stringify(back)})`)
  assert.deepEqual(errors, [])
})

test("in 2,000 messages a search jump holds its visible marker during a response and on return", async (t) => {
  const { page, errors } = await mountStudio(t, { turns: { A: 1_000, B: 30 } })
  const marker = "message:A-user-900"
  await drive(page, "send", "A")
  await streamWords(page, "A", 2)
  const beforeSearch = await offsetOf(page, marker)
  assert.ok(beforeSearch === null || Math.abs(beforeSearch) > 800, "the matched turn starts outside the viewport")

  await drive(page, "find", marker)
  await page.waitForFunction((id) => [...document.querySelectorAll<HTMLElement>("[data-message-id]")].some((row) =>
    row.dataset.messageId === id && Math.abs(row.getBoundingClientRect().top - row.closest(".overflow-auto")!.getBoundingClientRect().top) < 100), marker,
    { timeout: 5_000 })
  const atMarker = await offsetOf(page, marker)
  assert.ok(atMarker !== null)

  await drive(page, "grow", "A", 3)
  await streamWords(page, "A", 3)
  const whileStreaming = await offsetOf(page, marker)
  assert.ok(whileStreaming !== null && Math.abs(whileStreaming - atMarker) <= 1, "new turns preserve the marker's height")

  await readOtherThreadMidWay(page)
  await open(page, "A")
  const returned = await offsetOf(page, marker)
  assert.ok(returned !== null && Math.abs(returned - atMarker) <= 1, "return restores the marker's exact position")
  assert.deepEqual(errors, [])
})

test("a search link remains pending until the mounted transcript can place an old assistant answer", async (t) => {
  const { page, errors } = await mountStudio(t, { turns: { A: 105, B: 30 } })
  const marker = "message:A-agent-17"
  await drive(page, "hide")
  await page.waitForSelector("[data-testid=codevalanche-deferred-chat-transcript]", { state: "detached" })
  await drive(page, "link", marker)
  await page.waitForTimeout(100)
  assert.equal(new URL(page.url()).searchParams.get("messageId"), marker, "the route is still pending without a viewport")
  await drive(page, "show")
  await page.waitForFunction(() => !new URLSearchParams(window.location.search).has("messageId"), null, { timeout: 5_000 })
  const placed = await offsetOf(page, marker)
  assert.ok(placed !== null && placed >= 0 && placed < 100, "the assistant answer is visible before the link is consumed")
  assert.deepEqual(errors, [])
})

test("an ordinary reveal of a rendered turn does not pin the moving window", async (t) => {
  const { page } = await mountStudio(t, { turns: { A: 100, B: 30 } })
  const first = await page.locator("[data-message-id]").first().getAttribute("data-message-id")
  assert.ok(first)
  await drive(page, "reveal", first)
  await drive(page, "grow", "A", 10)
  await settle(page)
  assert.equal(await offsetOf(page, first), null, "following the end can discard the former first rendered row")
})

test("leaving before a search jump lands preserves the conversation's last reading position", async (t) => {
  const { page, errors } = await mountStudio(t, { turns: { A: 105, B: 30 } })
  const reading = await wheel(page, -500, 2)
  assert.ok(reading.topMessage && reading.topOffset !== null && reading.distanceFromBottom > 500)
  const target = "message:A-agent-17"
  await drive(page, "block", target)
  await drive(page, "link", target)
  await page.waitForFunction(() => document.querySelector("[data-transcript-restore]")?.getAttribute("data-transcript-restore")?.startsWith("revealing:"))
  assert.equal(await offsetOf(page, target), null, "the search is pending on a row not mounted yet")
  await open(page, "B")
  await drive(page, "block", null)
  await open(page, "A")
  assert.ok(!new URL(page.url()).searchParams.has("messageId"), "leaving cancelled the search navigation")
  const restored = await offsetOf(page, reading.topMessage)
  assert.ok(restored !== null && Math.abs(restored - reading.topOffset) <= 1,
    `the saved point ${reading.topMessage} should return at ${reading.topOffset}px, got ${restored}`)
  assert.deepEqual(errors, [])
})

test("project search fetches the absent assistant page on click and holds the marker through a live delta and return", async (t) => {
  const { page, errors } = await mountStudio(t, { turns: { A: 1_000, B: 30 }, historySearch: true })
  type ResourceSnapshot = { conversationId: string; ids: string[]; remaining: number }
  type Row = { id: string; body: string; createdAt: string }
  const hitMessageId = "A-agent-870"
  const oldId = `message:${hitMessageId}`
  const query = "Round 870 of A."
  const snapshot = () => page.evaluate(() => (window as unknown as { __resourceSnapshot: ResourceSnapshot }).__resourceSnapshot)
  const reads: Array<{ conversation: string; before: number; cursor: string | null; receivedTarget: boolean }> = []
  const searchQueries: string[] = []
  const threads = await page.evaluate(() => {
    const rows = (window as unknown as { __historyRows: (id: string) => Row[] }).__historyRows
    return { A: rows("A"), B: rows("B") }
  })
  const target = threads.A.find((row) => row.id === oldId)!
  await page.route(/\/api\/codevalanche\/workspaces\/workspace-switch\/conversations\/search\?/u, async (route) => {
    const requested = new URL(route.request().url()).searchParams.get("q") ?? ""
    searchQueries.push(requested)
    await route.fulfill({ json: { ok: true, results: requested === query ? [{
      conversationId: "A", messageId: hitMessageId, createdAt: target.createdAt, role: "assistant",
      snippet: target.body.slice(0, 90), snippetMatchStart: 0, snippetMatchLength: query.length,
    }] : [] } })
  })
  let releaseTargetPage!: () => void
  const targetPageGate = new Promise<void>((resolve) => { releaseTargetPage = resolve })
  t.after(releaseTargetPage)
  await page.route(/\/api\/codevalanche\/workspaces\/workspace-switch\/conversation\?/u, async (route) => {
    const params = new URL(route.request().url()).searchParams
    const conversation = params.get("conversationId") as Thread
    const rows = threads[conversation]
    const before = Number(params.get("before") ?? 0)
    const cursor = params.get("beforeEntryId")
    const end = cursor ? rows.findIndex((row) => row.id === cursor) : rows.length - before
    const start = Math.max(0, end - Number(params.get("limit")))
    const entries = rows.slice(start, end)
    const receivedTarget = entries.some((row) => row.id === oldId)
    reads.push({ conversation, before, cursor, receivedTarget })
    if (receivedTarget) await targetPageGate
    await route.fulfill({ json: { ok: true, revision: "fixture-" + conversation,
      slice: { selectedConversationId: conversation, selectedConversationArchived: false,
        conversationReport: { workspaceId: "workspace-switch", entries, entryTotal: rows.length }, agentLoopHistory: [], sourceDecisionDiagnostics: [], startProvenance: null },
    } })
  })

  await drive(page, "send", "A")
  await page.getByRole("button", { name: "Search this project", exact: true }).click()
  await page.getByRole("searchbox").fill(query)
  const result = page.getByRole("link", { name: /Long archive.*Round 870 of A/u })
  await result.waitFor()
  assert.equal(new URL((await result.getAttribute("href"))!, page.url()).searchParams.get("messageId"), oldId)
  const beforeClick = await snapshot()
  assert.equal(beforeClick.ids.length, 80)
  assert.equal(beforeClick.remaining, 1_920)
  assert.ok(!beforeClick.ids.includes(oldId))
  assert.deepEqual(searchQueries, [query])
  assert.deepEqual(reads, [], "the search response has a hit and has not fetched conversation history")

  const targetRequest = page.waitForRequest((request) => request.url().includes("before=200"))
  await result.click()
  await targetRequest
  assert.ok(!(await snapshot()).ids.includes(oldId), "the actual history response is held at the transport boundary")
  assert.equal(new URL(page.url()).searchParams.get("messageId"), oldId)
  assert.deepEqual(reads, [
    { conversation: "A", before: 80, cursor: "message:A-user-960", receivedTarget: false },
    { conversation: "A", before: 200, cursor: "message:A-user-900", receivedTarget: true },
  ])
  releaseTargetPage()
  await page.waitForFunction(() => !new URLSearchParams(location.search).has("messageId"))
  assert.ok((await snapshot()).ids.includes(oldId))
  assert.equal((await snapshot()).remaining, 1_680)
  const landed = await offsetOf(page, oldId)
  assert.ok(landed !== null && landed >= 0 && landed < 100, "the returned answer is placed in the transcript viewport")

  await drive(page, "stream", "A", "P16 intermediate content")
  await page.getByTestId("studio-chat-message-assistant").filter({ hasText: "P16 intermediate content" }).waitFor({ state: "attached" })
  const intermediate = await offsetOf(page, oldId)
  assert.ok(intermediate !== null && Math.abs(intermediate - landed) <= 1, "the same marker holds while the turn is still streaming")
  await drive(page, "finish", "A")
  await page.getByRole("button", { name: "Open Control thread" }).click()
  await page.waitForFunction(() => (window as unknown as { __resourceSnapshot: ResourceSnapshot }).__resourceSnapshot.conversationId === "B")
  await page.getByRole("button", { name: "Open Long archive" }).click()
  await page.waitForFunction(() => (window as unknown as { __resourceSnapshot: ResourceSnapshot }).__resourceSnapshot.conversationId === "A")
  const returned = await settle(page)
  const returnedOffset = await offsetOf(page, oldId)
  assert.ok(returnedOffset !== null && Math.abs(returnedOffset - landed) <= 1, `return preserves the same reading position: ${JSON.stringify(returned)}`)
  assert.deepEqual(errors, [])
  console.log("[P1-6 journey]", JSON.stringify({ beforeClick: beforeClick.ids.length, remaining: beforeClick.remaining, reads: reads.slice(0, 2), landed, intermediate, returnedOffset }))
})

// 23 Dec 2026, first-day tour of the built app: the first message of a new conversation left the screen
// the moment an approval card opened above the composer, with most of the transcript empty.
test("a card above the composer keeps a short conversation in view and a long one at its end", async (t) => {
  const { page, errors } = await mountStudio(t, { turns: { A: 1, B: 30 } })
  const composer = (height: number) => page.locator("[data-testid=composer]")
    .evaluate((element, height) => { element.style.height = `${height}px` }, height)
  const before = await settle(page)
  assert.equal(before.scrollTop, 0, "everything fits")
  for (const height of [340, 140]) {
    await composer(height)
    const now = await settle(page)
    assert.deepEqual({ scrollTop: now.scrollTop, distance: now.distanceFromBottom, top: now.topMessage },
      { scrollTop: 0, distance: 0, top: before.topMessage }, `composer ${height} px: the sent message stays at the top`)
  }

  await open(page, "B")
  const lastBottom = () => page.evaluate(() => {
    const scroller = document.querySelector<HTMLElement>("[data-testid=codevalanche-deferred-chat-transcript]")!.closest<HTMLElement>(".overflow-auto")!
    const last = Array.from(scroller.querySelectorAll<HTMLElement>("[data-message-id]")).at(-1)!
    return Math.round(scroller.getBoundingClientRect().bottom - last.getBoundingClientRect().bottom)
  })
  await settle(page)
  const room = await lastBottom()
  for (const height of [340, 140]) {
    await composer(height)
    const now = await settle(page)
    assert.ok(now.scrollTop > 1000 && now.distanceFromBottom <= 1, `composer ${height} px: ${JSON.stringify(now)}`)
    assert.ok(Math.abs(await lastBottom() - room) <= 1, "no blank room appears under the last message")
  }
  assert.deepEqual(errors, [])
})
