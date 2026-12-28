import assert from "node:assert/strict"
import test from "node:test"
import {
  buildCodevalancheChromiumBundle,
  CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
  CODEVALANCHE_ICON_STUB,
  openCodevalancheChromiumBundle,
} from "../_helpers/codevalancheChromiumComponentBundle.mts"

/**
 * Reproduces Cause 2 in the real Studio parent + transcript + scroll controller flow:
 * - Same-project A -> B -> A on 1,000 messages after loading older history (80 -> 200):
 *   must retain all 200 entries with 0 reads when nothing changed, keep exact visible
 *   scroll anchor message in viewport, and preserve composer draft.
 * - Cross-project W1/A -> W2/C -> W1/A when nothing changed:
 *   bootstrap returns the newest 80 entries at the exact same revision; must NOT overwrite
 *   the remembered 200-entry slice in the bounded store and must restore all 200 entries
 *   with 0 extra older-page reads.
 * - Incompatible revision (edit/delete while away): must NOT mix old and new versions.
 * - Search jump & 20 returns keep store bounded (<= 8 MiB budget) with 0 extra reads.
 */

const ENTRY = `
  import React, { useEffect, useReducer, useRef, useState } from "react";
  import { createRoot } from "react-dom/client";
  import { CodevalancheStudioChatTranscriptView } from "@/app/studio/_components/CodevalancheStudioChatTranscriptView";
  import { useAgentChatScrollController } from "@/app/studio/_components/containers/useAgentChatScrollController";
  import { useStudioConversationResourceOwner } from "@/app/studio/_components/useStudioConversationResourceOwner";
  import { loadCodevalancheStudioBootstrap } from "@/app/studio/_components/boot/loadCodevalancheStudioBootstrap";
  import { canCodevalancheStudioUseMountedConversationRoute } from "@/app/studio/_components/boot/codevalancheStudioBootstrapRoute";
  import { buildCodevalancheStudioConversationRevision, STUDIO_CONVERSATION_CACHE_BYTE_BUDGET } from "@/app/studio/_components/containers/studioConversationResource";
  import { buildCodevalancheStudioPendingPromptEntry, isCodevalancheStudioPendingPromptRepresented, projectCodevalancheStudioConversationReadModel } from "@/app/studio/_components/containers/codevalancheStudioConversationProjection";
  import { isCodevalancheStudioEarlierSteerSegment } from "@/app/studio/_components/containers/codevalancheStudioSteerSegments";
  import { isVisibleChatConversationEntry, isVisibleStudioChatLocalEntry } from "@/app/studio/_components/codevalancheStudioChatPanelModel";
  import { isAgentRunRepresentedInConversation } from "@/app/studio/_components/chatTimelineModel";
  import { splitCodevalancheTranscriptTurns } from "@/app/studio/_components/transcript/visibleWindow.ts";
  import { useCodevalancheTranscriptWindow } from "@/app/studio/_components/transcript/useCodevalancheTranscriptWindow.ts";
  import { publishCodevalancheTranscriptRevealRequest } from "@/app/studio/_components/transcript/revealRequest.ts";
  import { deriveTranscriptRows, planTranscriptForkPresentation } from "@/app/studio/_components/transcript/timelineRowModel";
  import { buildCodevalancheStudioComposerFollowUpNotice } from "@/app/studio/_components/codevalancheStudioComposerFollowUpNoticeModel";
  import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization";
  import { createInitialStudioState, studioReducer } from "@/app/studio/_state/studioReducer";

  const none = { changedPaths: [], changedFiles: [], changedFileDiffs: [], coordinationFileDiffs: [] };
  function makeEntries(prefix, count) {
    return Array.from({ length: count }, (_, i) => {
      const at = new Date(Date.UTC(2026, 11, 1, 8, 0, 0) + i * 2000).toISOString();
      return {
        ...none,
        id: prefix + "-m-" + i,
        kind: i % 2 === 0 ? "user" : "agent",
        title: i % 2 === 0 ? "You" : "Codevalanche",
        body: prefix + " message #" + i + " — " + "detail line for realistic height. ".repeat(3),
        createdAt: at,
        relatedId: prefix + "-run-" + Math.floor(i / 2),
        status: i % 2 === 0 ? "neutral" : "success",
      };
    });
  }

  const server = {
    subject: { tenantId: "tenant-1", userId: "user-1" },
    sliceReads: [],
    olderPageReads: [],
    workspaces: {
      "ws-1": { id: "ws-1", name: "Alpha", rootDir: "C:/ws-1", templateId: "general_code_project", createdAt: "2026-12-01T00:00:00.000Z" },
      "ws-2": { id: "ws-2", name: "Beta", rootDir: "C:/ws-2", templateId: "general_code_project", createdAt: "2026-12-01T00:00:00.000Z" },
    },
    threads: {
      "ws-1::conv-A": { entries: makeEntries("A", 1000), archived: false, rev: 1 },
      "ws-1::conv-B": { entries: makeEntries("B", 60), archived: false, rev: 1 },
      "ws-2::conv-C": { entries: makeEntries("C", 40), archived: false, rev: 1 },
    },
  };

  function summaryFor(wsId, convId) {
    const t = server.threads[wsId + "::" + convId];
    if (!t) return null;
    const last = t.entries[t.entries.length - 1];
    return {
      id: convId,
      workspaceId: wsId,
      title: convId,
      archived: t.archived,
      updatedAt: "2026-12-01T10:00:" + String(t.rev).padStart(2, "0") + ".000Z",
      lastActivityOrder: String(t.entries.length * 10 + t.rev),
      lastRunId: last?.relatedId ?? null,
    };
  }
  function listSummaries(wsId) {
    return Object.keys(server.threads)
      .filter((k) => k.startsWith(wsId + "::"))
      .map((k) => summaryFor(wsId, k.split("::")[1]));
  }
  function jsonResp(body, status = 200) {
    return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  }

  globalThis.fetch = async (input) => {
    const urlStr = typeof input === "string" ? input : input.url;
    const url = new URL(urlStr, "http://127.0.0.1");
    const p = url.pathname;
    if (p === "/api/codevalanche/workspaces") return jsonResp({ ok: true, workspaces: Object.values(server.workspaces) });
    const wsMatch = p.match(/^\\/api\\/codevalanche\\/workspaces\\/([^/]+)$/);
    if (wsMatch) {
      const ws = server.workspaces[decodeURIComponent(wsMatch[1])];
      return ws ? jsonResp({ ok: true, workspace: ws, studioModelPreference: null }) : jsonResp({ ok: false }, 404);
    }
    const listMatch = p.match(/^\\/api\\/codevalanche\\/workspaces\\/([^/]+)\\/conversations$/);
    if (listMatch) return jsonResp({ ok: true, conversations: listSummaries(decodeURIComponent(listMatch[1])) });
    const sliceMatch = p.match(/^\\/api\\/codevalanche\\/workspaces\\/([^/]+)\\/conversation$/);
    if (sliceMatch) {
      const wid = decodeURIComponent(sliceMatch[1]);
      const cid = url.searchParams.get("conversationId") || "";
      const limit = Number(url.searchParams.get("limit") || 120);
      const beforeEntryId = url.searchParams.get("beforeEntryId");
      if (beforeEntryId) server.olderPageReads.push({ wid, cid, limit, beforeEntryId });
      else server.sliceReads.push({ wid, cid, limit });

      const t = server.threads[wid + "::" + cid];
      const s = summaryFor(wid, cid);
      const rev = buildCodevalancheStudioConversationRevision(s);
      const anchorIdx = beforeEntryId ? t.entries.findIndex((e) => e.id === beforeEntryId) : -1;
      const end = anchorIdx >= 0 ? anchorIdx : t.entries.length;
      const start = Math.max(0, end - limit);
      const pageEntries = t.entries.slice(start, end);
      return jsonResp({
        ok: true,
        revision: rev,
        page: { total: t.entries.length, returned: pageEntries.length, olderRemaining: start, limit, revisionChanged: false },
        slice: {
          selectedConversationId: cid,
          selectedConversationArchived: t.archived,
          conversationReport: { workspaceId: wid, entries: pageEntries, entryTotal: t.entries.length, entriesTruncated: start > 0 },
          agentLoopHistory: [],
          startProvenance: null,
        },
      });
    }
    return jsonResp({ ok: true });
  };

  window.history.replaceState(null, "", "/studio?workspaceId=ws-1&conversationId=conv-A");
  const origPush = window.history.pushState.bind(window.history);
  window.history.pushState = (...args) => {
    origPush(...args);
    window.dispatchEvent(new Event("test-route-change"));
  };

  const noopAsync = async () => undefined;

  function TranscriptWithScroll({ selected, historyLoad, draft, onDraftChange }) {
    const { translator: studioTranslator } = useCodevalancheStudioLocalization();
    const [, dispatch] = useReducer(studioReducer, null, () => createInitialStudioState({ previewSession: null, chatModelOptions: [], selectedChatModelId: "" }));
    const ws = selected.workspace;
    const convId = selected.selectedConversationId;
    const entries = selected.conversationReport?.entries ?? [];
    const conversationReadModel = projectCodevalancheStudioConversationReadModel({
      serverEntries: entries,
      localEntries: [],
      isServerChatTurn: isVisibleChatConversationEntry,
    });
    const visibleConversationTurns = conversationReadModel.turns;
    const conversationEntries = visibleConversationTurns.flatMap((t) => t.serverEntry && !isCodevalancheStudioEarlierSteerSegment(t) ? [t.serverEntry] : []);
    const transcriptTurnMessageIds = visibleConversationTurns.map((t) => t.serverEntry?.id ?? null);
    const transcriptWindow = useCodevalancheTranscriptWindow({
      conversationKey: convId,
      totalTurns: visibleConversationTurns.length,
      turnMessageIds: transcriptTurnMessageIds,
      hasUnreadHistory: historyLoad.olderRemaining > 0,
      onRevealUnreadHistory: historyLoad.requestWhole,
    });
    const split = splitCodevalancheTranscriptTurns(visibleConversationTurns, transcriptWindow.window);
    const scroll = useAgentChatScrollController({
      workspaceId: ws.id,
      conversationId: convId,
      conversationEntryCount: entries.length,
      latestRunId: null,
      pendingPromptId: null,
      pendingPromptCreatedAt: null,
      streamingContentLength: 0,
      noticeCount: 0,
      isRunningAgent: false,
      transcriptMessageIds: transcriptTurnMessageIds.filter(Boolean),
      surfaceId: "chat",
      onRequestOlderHistory: historyLoad.requestOlder,
      olderHistoryRemaining: historyLoad.olderRemaining,
      dispatch,
    });
    const originPres = planTranscriptForkPresentation(
      deriveTranscriptRows(conversationEntries.map((e) => ({ id: e.id, kind: "message", origin: e.origin })), { currentTaskId: convId, surfaceId: "chat" }),
      convId,
    );
    const chatInputRef = React.useRef(null);
    const input = {
      selectedWorkspace: ws, workspaces: Object.values(server.workspaces), conversationId: convId,
      intakeReport: null, conversation: { id: convId, workspaceId: ws.id, title: convId, entries },
      agentLoopHistory: [], activityLedger: null, latestRun: null, runPlan: null, showInitialBrief: false,
      pendingPrompt: null, pendingPromptCreatedAt: null, pendingPromptAttachments: [], pendingPromptProviderDriverId: null,
      queuedPrompts: [], localEntries: [], workspaceRevisionNotice: null, chatModelNotices: [],
      desktopAgentProjection: null, contextOccupancySnapshot: null, desktopAgentRunHistory: [],
      followUpCapability: null, followUpSteers: [], followUpHarnessLabel: null, desktopAgentRevertState: null,
      runningStatusLabel: "", runningMode: "chat", runningElapsedMs: 0,
      latestReviewCompare: null, latestReviewRunId: null, runningReviewCompare: null,
      copiedChatMessageId: null, collapsedChangedFilesByMessageId: {}, showScrollToBottom: false,
      chatInputRef, chatScrollRef: scroll.chatScrollRef, anchorSpacerRef: scroll.anchorSpacerRef,
      isRunningAgent: false, selectedChatModel: null, selectedChatModelId: "", lifecycleAction: null,
      aiReviewDecisions: {}, aiReviewComments: {}, backgroundWorkRow: null,
      historyIncomplete: historyLoad.status === "incomplete", historyLoading: historyLoad.status === "loading",
      historyOlderRemaining: historyLoad.olderRemaining,
      onScroll: scroll.handleChatScroll, onWheel: scroll.handleChatWheel, onScrollToBottom: scroll.scrollChatToBottom,
      onCancelDesktopAgentRun: () => {}, onRecoverDesktopAgentRun: () => {},
      onSubmitDesktopAgentUserQuestion: noopAsync, onApproveDesktopAgentApproval: noopAsync, onDenyDesktopAgentApproval: noopAsync,
      onReviewRunningChanges: () => {}, onRefreshWorkspaceRevisionNotice: () => {}, onDismissWorkspaceRevisionNotice: () => {},
      onBackgroundWorkAction: () => {}, onRetryHistory: historyLoad.retry, onRequestWholeHistory: historyLoad.requestWhole,
      onCopyChatMessage: () => {}, onBranchChatMessage: () => {}, onToggleChangedFiles: () => {},
      onUndoChangedFiles: () => {}, onReviewFileDecision: () => {}, onReviewHunkDecision: () => {},
      onApplyHunkChoices: noopAsync, onReviewHunkComment: async () => ({ ok: true }),
      onReviewHunkCommentEdit: async () => ({ ok: true }), onReviewHunkCommentDelete: noopAsync,
    };

    globalThis.__scrollRef = scroll.chatScrollRef;
    globalThis.__showEarlier = transcriptWindow.showEarlier;

    return React.createElement("div", { style: { display: "flex", flexDirection: "column", height: "100vh" } },
      React.createElement("div", { style: { flex: 1, minHeight: 0, display: "flex", flexDirection: "column" } },
        React.createElement(CodevalancheStudioChatTranscriptView, {
          input, chatTranscriptSurfaceId: "chat",
          collapsedConversationTurns: split.collapsed.map((t) => ({ id: t.id, role: t.role, title: String(t.serverEntry?.title ?? ""), body: String(t.serverEntry?.body ?? "") })),
          conversationEntries, deferredTranscriptSize: split.rendered.length,
          followUpNotice: buildCodevalancheStudioComposerFollowUpNotice({ isRunningAgent: false, capability: null, steers: [], harnessLabel: null }),
          handleQuoteSelection: () => {}, hasVisibleThreadContent: true, isNewConversationDraft: false,
          latestRunAlreadyInConversation: false, openAttachmentPreview: () => {}, pendingPromptAlreadyInConversation: false,
          renderedConversationTurns: split.rendered, selectedChatModelDriverId: null,
          shouldRenderResponseTimeline: false, shouldShowActivityLedgerInThread: false, studioTranslator,
          terminalVerdictAlreadyInTranscript: false, transcriptOriginLabelByEntryId: originPres.labels,
          transcriptOriginPresentation: originPres, transcriptWindow, visibleConversationTurns, visibleLocalEntries: [],
        }),
      ),
      React.createElement("textarea", {
        "data-testid": "composer-draft",
        value: draft,
        onChange: (e) => onDraftChange(e.target.value),
      }),
    );
  }

  function App() {
    const [search, setSearch] = useState(() => window.location.search.replace(/^\\?/, ""));
    const [resolved, setResolved] = useState(null);
    const [drafts, setDrafts] = useState({});

    useEffect(() => {
      const onRoute = () => setSearch(window.location.search.replace(/^\\?/, ""));
      window.addEventListener("test-route-change", onRoute);
      window.addEventListener("popstate", onRoute);
      return () => {
        window.removeEventListener("test-route-change", onRoute);
        window.removeEventListener("popstate", onRoute);
      };
    }, []);

    const shellOwnsRoute = resolved !== null && resolved.result.kind === "ready" && (
      resolved.search === search || canCodevalancheStudioUseMountedConversationRoute({
        loadedSearch: resolved.search, search, selected: resolved.result.props.selected,
      })
    );
    const requestSearch = shellOwnsRoute ? null : search;

    useEffect(() => {
      if (requestSearch === null) return;
      const ctrl = new AbortController();
      let live = true;
      loadCodevalancheStudioBootstrap({
        searchParams: new URLSearchParams(requestSearch),
        subject: server.subject,
        signal: ctrl.signal,
        fetcher: globalThis.fetch,
      }).then((ans) => {
        if (!live || ctrl.signal.aborted) return;
        setResolved({ search: requestSearch, result: ans });
      });
      return () => { live = false; ctrl.abort(); };
    }, [requestSearch]);

    const router = React.useMemo(() => ({
      push(href) { window.history.pushState(null, "", href); },
      refresh() {},
    }), []);

    const initialSelected = resolved?.result.kind === "ready" ? resolved.result.props.selected : null;
    const owner = useStudioConversationResourceOwner({
      initialSelected,
      serverSelected: initialSelected,
      composerDraftStorageSubject: server.subject,
      router,
    });

    const activeKey = (owner.selected?.workspace?.id ?? "") + "::" + (owner.selected?.selectedConversationId ?? "");

    globalThis.__app = {
      state: () => {
        const scroller = globalThis.__scrollRef?.current;
        let topVisibleId = null;
        if (scroller) {
          const box = scroller.getBoundingClientRect();
          const nodes = [...scroller.querySelectorAll("[data-message-id]")];
          for (const el of nodes) {
            const r = el.getBoundingClientRect();
            if (r.bottom > box.top + 8 && r.top < box.bottom - 8) {
              topVisibleId = el.getAttribute("data-message-id");
              break;
            }
          }
        }
        return {
          workspaceId: owner.selected?.workspace?.id ?? null,
          conversationId: owner.selected?.selectedConversationId ?? null,
          entryCount: owner.selected?.conversationReport?.entries?.length ?? 0,
          entryTotal: owner.selected?.conversationReport?.entryTotal ?? 0,
          firstId: owner.selected?.conversationReport?.entries?.[0]?.id ?? null,
          lastBody: owner.selected?.conversationReport?.entries?.at(-1)?.body ?? null,
          olderRemaining: owner.conversationHistoryLoad.olderRemaining,
          sliceReads: [...server.sliceReads],
          olderPageReads: [...server.olderPageReads],
          topVisibleId,
          restoreState: scroller?.dataset?.transcriptRestore ?? null,
          renderedCount: scroller?.querySelectorAll("[data-message-id]").length ?? 0,
          scrollTop: scroller?.scrollTop ?? 0,
          draft: drafts[activeKey] ?? "",
          storeBytes: owner.conversationStoreRef.current?.bytes ?? 0,
          storeBudget: STUDIO_CONVERSATION_CACHE_BYTE_BUDGET,
          storeSize: owner.conversationStoreRef.current?.entries.size ?? 0,
        };
      },
      requestOlder() { owner.conversationHistoryLoad.requestOlder(); },
      showEarlier() { globalThis.__showEarlier?.(); },
      searchReveal(wsId, convId, messageId) {
        publishCodevalancheTranscriptRevealRequest({
          workspaceId: wsId,
          conversationKey: convId,
          messageId,
          intent: "search",
        });
      },
      openSameProject(convId) {
        const wsId = owner.selected.workspace.id;
        owner.openConversation(summaryFor(wsId, convId));
      },
      navigateUrl(href) { router.push(href); },
      clearReads() { server.sliceReads = []; server.olderPageReads = []; },
      scrollToMessage(id) {
        const scroller = globalThis.__scrollRef?.current;
        const el = scroller?.querySelector('[data-message-id="' + id + '"]');
        if (!scroller || !el) return false;
        const delta = el.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
        scroller.scrollTop = Math.max(0, scroller.scrollTop + delta);
        scroller.dispatchEvent(new Event("scroll"));
        return true;
      },
      isMessageVisible(id) {
        const scroller = globalThis.__scrollRef?.current;
        const el = scroller?.querySelector('[data-message-id="' + id + '"]');
        if (!scroller || !el) return false;
        const box = scroller.getBoundingClientRect();
        const r = el.getBoundingClientRect();
        return r.top >= box.top - 4 && r.top < box.bottom - 16;
      },
      mutateDeleteOldAndBump(wsId, convId) {
        const t = server.threads[wsId + "::" + convId];
        // Delete an older entry + edit newest so version is incompatible with old 200-entry cache
        t.entries = t.entries.filter((e) => e.id !== "A-m-850").map((e, idx, arr) => idx === arr.length - 1 ? { ...e, body: "INCOMPATIBLE_V2_TAIL" } : e);
        t.rev += 1;
      },
      appendReplyToA() {
        const t = server.threads["ws-1::conv-A"];
        t.entries = [...t.entries, {
          ...none, id: "A-m-new-" + t.rev, kind: "agent", title: "Codevalanche",
          body: "FRESH_REPLY_WHILE_ON_B", createdAt: "2026-12-01T11:00:00.000Z", relatedId: "A-run-new", status: "success",
        }];
        t.rev += 1;
      },
    };

    if (!owner.selected) return React.createElement("div", null, "booting...");
    return React.createElement(TranscriptWithScroll, {
      selected: owner.selected,
      historyLoad: owner.conversationHistoryLoad,
      draft: drafts[activeKey] ?? "",
      onDraftChange: (v) => setDrafts((prev) => ({ ...prev, [activeKey]: v })),
    });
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
    loader().then((c) => { Loaded = c.default || c; for (const w of waiting) w(); });
    return function DynamicComponent(props) {
      const [, wake] = React.useReducer((v) => v + 1, 0);
      React.useEffect(() => { if (Loaded) return undefined; waiting.add(wake); return () => waiting.delete(wake); }, []);
      return Loaded ? React.createElement(Loaded, props) : null;
    };
  };
`

const NAV_STUB = `
  const React = require("react");
  exports.useSearchParams = () => {
    const [search, setSearch] = React.useState(() => window.location.search);
    React.useEffect(() => {
      const update = () => setSearch(window.location.search);
      window.addEventListener("test-route-change", update);
      window.addEventListener("popstate", update);
      return () => {
        window.removeEventListener("test-route-change", update);
        window.removeEventListener("popstate", update);
      };
    }, []);
    return React.useMemo(() => new URLSearchParams(search), [search]);
  };
  exports.usePathname = () => window.location.pathname;
  exports.useRouter = () => ({ push() {}, replace() {}, refresh() {} });
`

async function waitFor(page: any, predicate: () => boolean, timeoutMs = 8000) {
  await page.waitForFunction(predicate, undefined, { timeout: timeoutMs })
}

test("unchanged return A -> B -> A retains loaded older pages (80 -> 200), scroll anchor, and draft in both same-project and cross-project flows without mixing incompatible versions", async (t) => {
  const script = await buildCodevalancheChromiumBundle({
    entry: ENTRY,
    stubsBySpec: {
      "lucide-react": CODEVALANCHE_ICON_STUB,
      "next/dynamic": DYNAMIC_STUB,
      "next/link": "const React=require('react');exports.__esModule=true;exports.default=props=>React.createElement('a',props);",
      "next/navigation": NAV_STUB,
    },
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": `${CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB}
        const fullTranslator = { locale: "en", formattingLocale: "en-US", pseudo: false, t: translate, has: (key) => COPY[key] !== undefined };
        exports.useCodevalancheStudioLocalization = () => ({ translator: fullTranslator, t: translate });
      `,
      "lib/ui/browserTimer": "exports.scheduleCancellableBrowserTimeout = () => () => {};",
      "lib/ui/codevalancheStudioBackgroundReads": "exports.runCodevalancheStudioBackgroundRead = (fn) => fn();",
    },
  })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script, {
    initialCss: `
      .flex { display: flex; }
      .flex-col { flex-direction: column; }
      .flex-1 { flex: 1 1 0%; }
      .min-h-0 { min-height: 0; }
      .overflow-hidden { overflow: hidden; }
      .overflow-auto { overflow-y: auto; height: 520px; min-height: 0; position: relative; }
      [data-message-id] { min-height: 44px; padding: 8px 0; box-sizing: border-box; }
    `,
  })
  await waitFor(page, () => (globalThis as any).__app?.state().entryCount === 80)

  // Save a draft in A and load one older page (80 -> 200), keeping olderRemaining = 800
  await page.locator('[data-testid="composer-draft"]').fill("keep-my-draft-A")
  await page.evaluate(() => (globalThis as any).__app.requestOlder())
  await waitFor(page, () => (globalThis as any).__app?.state().entryCount === 200)
  // Reveal earlier locally loaded turns without triggering requestWhole (stays at 200/1000)
  // Each step waits for the window to actually grow, and stops once every loaded entry is on screen.
  for (let i = 0; i < 6; i += 1) {
    const shown = await page.evaluate(() => {
      const s = (globalThis as any).__app.state()
      return { rendered: s.renderedCount, loaded: s.entryCount }
    })
    if (shown.rendered >= shown.loaded) break
    await page.evaluate(() => (globalThis as any).__app.showEarlier())
    await page.waitForFunction((before: number) => (globalThis as any).__app.state().renderedCount > before, shown.rendered, { timeout: 8000 })
  }
  const scrolled = await page.evaluate(() => (globalThis as any).__app.scrollToMessage("A-m-850"))
  assert.equal(scrolled, true, "older message A-m-850 must be rendered and scrollable")
  await waitFor(page, () => (globalThis as any).__app?.state().topVisibleId === "A-m-850")
  const beforeSwitch = await page.evaluate(() => (globalThis as any).__app.state())
  assert.equal(beforeSwitch.entryCount, 200, "loaded entries must stay at 200 (not full 1,000)")
  assert.equal(beforeSwitch.olderRemaining, 800, "800 older entries must remain unread")
  assert.equal(beforeSwitch.topVisibleId, "A-m-850", "viewport anchor must be A-m-850 before switch")

  // 1. Same-project A -> B -> A when nothing changed: retains 200 entries, 0 extra reads, keeps draft & exact visible message A-m-850
  await page.evaluate(() => (globalThis as any).__app.openSameProject("conv-B"))
  await waitFor(page, () => (globalThis as any).__app?.state().conversationId === "conv-B")
  await page.evaluate(() => {
    (globalThis as any).__app.clearReads()
    ;(globalThis as any).__app.openSameProject("conv-A")
  })
  await waitFor(page, () => (globalThis as any).__app?.state().conversationId === "conv-A")
  try {
    await waitFor(page, () => (globalThis as any).__app?.state().topVisibleId === "A-m-850", 3000)
  } catch (err) {
    const diag = await page.evaluate(() => (globalThis as any).__app.state())
    throw new Error(`sameProjReturn topVisibleId mismatch: ${JSON.stringify({ topVisibleId: diag.topVisibleId, restoreState: diag.restoreState, renderedCount: diag.renderedCount, entryCount: diag.entryCount, scrollTop: diag.scrollTop })}`, { cause: err })
  }
  const sameProjReturn = await page.evaluate(() => (globalThis as any).__app.state())
  assert.equal(sameProjReturn.entryCount, 200, `same-project return A -> B -> A must retain 200 loaded entries (got ${sameProjReturn.entryCount})`)
  assert.equal(sameProjReturn.olderRemaining, 800, "olderRemaining stays 800 (no full thread load)")
  assert.equal(sameProjReturn.sliceReads.length, 0, "unchanged same-project return must do 0 slice reads")
  assert.equal(sameProjReturn.olderPageReads.length, 0, "unchanged same-project return must do 0 older-page reads")
  assert.equal(sameProjReturn.topVisibleId, "A-m-850", "exact visible message A-m-850 must be restored in viewport")
  assert.equal(sameProjReturn.draft, "keep-my-draft-A", "draft in A survives A -> B -> A")

  // 2. Cross-project W1/A -> W2/C -> W1/A when nothing changed: retains 200 entries with 0 older-page reads & restores A-m-850
  await page.evaluate(() => (globalThis as any).__app.navigateUrl("/studio?workspaceId=ws-2&conversationId=conv-C"))
  await waitFor(page, () => (globalThis as any).__app?.state().workspaceId === "ws-2")
  await page.evaluate(() => {
    (globalThis as any).__app.clearReads()
    ;(globalThis as any).__app.navigateUrl("/studio?workspaceId=ws-1&conversationId=conv-A")
  })
  await waitFor(page, () => (globalThis as any).__app?.state().workspaceId === "ws-1")
  await waitFor(page, () => (globalThis as any).__app?.state().topVisibleId === "A-m-850")
  const crossProjReturn = await page.evaluate(() => (globalThis as any).__app.state())
  assert.equal(crossProjReturn.entryCount, 200, `cross-project return W1/A -> W2/C -> W1/A must retain 200 loaded entries when unchanged (got ${crossProjReturn.entryCount})`)
  assert.equal(crossProjReturn.olderPageReads.length, 0, "unchanged cross-project return must not re-fetch older pages")
  assert.equal(crossProjReturn.topVisibleId, "A-m-850", "exact visible message A-m-850 must be restored on cross-project return")
  assert.equal(crossProjReturn.draft, "keep-my-draft-A", "draft survives cross-project return")

  // 3. Search jump into loaded older history works without extra reads
  await page.evaluate(() => {
    (globalThis as any).__app.clearReads()
    ;(globalThis as any).__app.searchReveal("ws-1", "conv-A", "A-m-820")
  })
  await waitFor(page, () => (globalThis as any).__app?.isMessageVisible("A-m-820"))
  const afterSearch = await page.evaluate(() => (globalThis as any).__app.state())
  assert.equal(afterSearch.olderPageReads.length, 0, "search reveal inside retained 200 entries needs 0 older-page reads")
  assert.equal(await page.evaluate(() => (globalThis as any).__app.isMessageVisible("A-m-820")), true, "search jump lands directly on A-m-820")

  // 4. 20 returns A -> B -> A: 0 extra reads, 200 entries every time, store stays strictly within byte budget
  await page.evaluate(() => (globalThis as any).__app.clearReads())
  for (let i = 0; i < 20; i += 1) {
    await page.evaluate(() => (globalThis as any).__app.openSameProject("conv-B"))
    await waitFor(page, () => (globalThis as any).__app?.state().conversationId === "conv-B")
    await page.evaluate(() => (globalThis as any).__app.openSameProject("conv-A"))
    await waitFor(page, () => (globalThis as any).__app?.state().conversationId === "conv-A")
  }
  const after20 = await page.evaluate(() => (globalThis as any).__app.state())
  assert.equal(after20.entryCount, 200, "20 returns keep all 200 entries")
  assert.equal(after20.sliceReads.length, 0, "20 unchanged returns perform 0 slice reads")
  assert.equal(after20.olderPageReads.length, 0, "20 unchanged returns perform 0 older-page reads")
  assert.ok(after20.storeBytes <= after20.storeBudget, "bounded store never exceeds 8 MiB budget")

  // 5. Same-project return A -> B -> A after a new reply arrived while on B: URL pushState effect must NOT abort fresh slice read
  await page.evaluate(() => (globalThis as any).__app.openSameProject("conv-B"))
  await waitFor(page, () => (globalThis as any).__app?.state().conversationId === "conv-B")
  await page.evaluate(() => {
    (globalThis as any).__app.clearReads()
    ;(globalThis as any).__app.appendReplyToA()
    ;(globalThis as any).__app.openSameProject("conv-A")
  })
  await waitFor(page, () => (globalThis as any).__app?.state().lastBody === "FRESH_REPLY_WHILE_ON_B")
  const afterSameProjReply = await page.evaluate(() => (globalThis as any).__app.state())
  assert.equal(afterSameProjReply.sliceReads.length, 1, "updated same-project return fetches strictly 1 fresh slice")
  assert.equal(afterSameProjReply.entryTotal, 1001, "updated same-project return reflects new total 1001")

  // 6. Incompatible revision on cross-project return (older entry deleted + tail edited): MUST NOT mix old 200-entry version
  await page.evaluate(() => (globalThis as any).__app.navigateUrl("/studio?workspaceId=ws-2&conversationId=conv-C"))
  await waitFor(page, () => (globalThis as any).__app?.state().workspaceId === "ws-2")
  await page.evaluate(() => {
    (globalThis as any).__app.mutateDeleteOldAndBump("ws-1", "conv-A")
    ;(globalThis as any).__app.navigateUrl("/studio?workspaceId=ws-1&conversationId=conv-A")
  })
  await waitFor(page, () => (globalThis as any).__app?.state().workspaceId === "ws-1")
  const afterIncompatible = await page.evaluate(() => (globalThis as any).__app.state())
  assert.equal(afterIncompatible.lastBody, "INCOMPATIBLE_V2_TAIL", "new server version wins")
  assert.equal(afterIncompatible.entryTotal, 1000, "deleted older entry reduces total from 1001 to 1000")
  assert.equal(afterIncompatible.entryCount, 80, "incompatible old 200-entry cache must NOT be mixed into new revision")

  assert.deepEqual(errors, [])
})
