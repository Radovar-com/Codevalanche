import assert from "node:assert/strict"
import test from "node:test"
import {
  buildCodevalancheChromiumBundle,
  CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
  CODEVALANCHE_ICON_STUB,
  openCodevalancheChromiumBundle,
} from "../_helpers/codevalancheChromiumComponentBundle.mts"

/**
 * Reproduces Cause 1 in the real Studio return flow:
 * - Same-project A -> B -> A (and A -> B -> A -> B) when the target conversation
 *   was updated on the server (added, edited, or deleted message) while away.
 * - Cross-project W1/A -> W2/B -> W1/A via real loadCodevalancheStudioBootstrap.
 * - Edge cases: delayed response after switch, account change with identical IDs,
 *   access revocation (401/403), archived, permanently deleted (410), and error recovery.
 */

const ENTRY = `
  import React, { useEffect, useRef, useState } from "react";
  import { createRoot } from "react-dom/client";
  import { flushSync } from "react-dom";
  import { useStudioConversationResourceOwner } from "@/app/studio/_components/useStudioConversationResourceOwner";
  import {
    buildCodevalancheStudioConversationRevision,
    buildStudioConversationResourceKey,
  } from "@/app/studio/_components/containers/studioConversationResource";
  import { buildStudioConversationHref } from "@/app/studio/_components/codevalancheStudioConversationData";
  import { isDraftWorkspaceConversationId } from "@/lib/codevalanche/workspace/workspaceConversationTypes";
  import { loadCodevalancheStudioBootstrap } from "@/app/studio/_components/boot/loadCodevalancheStudioBootstrap";
  import { canCodevalancheStudioUseMountedConversationRoute } from "@/app/studio/_components/boot/codevalancheStudioBootstrapRoute";

  // Controlled local server holding workspaces, conversations, revisions, and responses.
  const none = { changedPaths: [], changedFiles: [], changedFileDiffs: [], coordinationFileDiffs: [] };
  function makeEntry(prefix, index, body) {
    const at = new Date(Date.UTC(2026, 11, 1, 10, 0, 0) + index * 1000).toISOString();
    return {
      ...none,
      id: prefix + "-m-" + index,
      kind: index % 2 === 0 ? "user" : "agent",
      title: index % 2 === 0 ? "You" : "Codevalanche",
      body: body ?? (prefix + " body #" + index),
      createdAt: at,
      relatedId: prefix + "-run-" + Math.floor(index / 2),
      status: index % 2 === 0 ? "neutral" : "success",
    };
  }
  function makeEntries(prefix, count) {
    return Array.from({ length: count }, (_, i) => makeEntry(prefix, i));
  }

  const server = {
    subject: { tenantId: "tenant-1", userId: "user-1" },
    accessRevoked: false,
    failNextSlice: false,
    delaySliceFor: null,
    delayedResolvers: [],
    delayedSettled: [],
    sliceReads: [],
    workspaces: {
      "ws-1": { id: "ws-1", name: "Alpha", rootDir: "C:/ws-1", templateId: "general_code_project", createdAt: "2026-12-01T00:00:00.000Z" },
      "ws-2": { id: "ws-2", name: "Beta", rootDir: "C:/ws-2", templateId: "general_code_project", createdAt: "2026-12-01T00:00:00.000Z" },
    },
    threads: {
      "tenant-1::ws-1::conv-A": { entries: makeEntries("A", 120), archived: false, deleted: false, rev: 1 },
      "tenant-1::ws-1::conv-B": { entries: makeEntries("B", 30), archived: false, deleted: false, rev: 1 },
      "tenant-1::ws-2::conv-C": { entries: makeEntries("C", 25), archived: false, deleted: false, rev: 1 },
      // Same workspace/conversation IDs under a different account to prove account isolation!
      "tenant-2::ws-1::conv-A": { entries: makeEntries("T2A", 10), archived: false, deleted: false, rev: 1 },
    },
  };

  function summaryFor(tenantId, wsId, convId) {
    const t = server.threads[tenantId + "::" + wsId + "::" + convId];
    if (!t || t.deleted) return null;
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

  function listSummaries(tenantId, wsId) {
    const out = [];
    for (const key of Object.keys(server.threads)) {
      const [tid, wid, cid] = key.split("::");
      if (tid === tenantId && wid === wsId) {
        const s = summaryFor(tid, wid, cid);
        if (s) out.push(s);
      }
    }
    return out;
  }

  function jsonResp(body, status = 200) {
    return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  }

  globalThis.fetch = async (input, init) => {
    const urlStr = typeof input === "string" ? input : input.url;
    const url = new URL(urlStr, "http://127.0.0.1");
    const p = url.pathname;

    if (server.accessRevoked) {
      return jsonResp({ ok: false, error: "unauthorized" }, 401);
    }
    if (p === "/api/codevalanche/workspaces") {
      return jsonResp({ ok: true, workspaces: Object.values(server.workspaces) });
    }
    const wsMatch = p.match(/^\\/api\\/codevalanche\\/workspaces\\/([^/]+)$/);
    if (wsMatch) {
      const ws = server.workspaces[decodeURIComponent(wsMatch[1])];
      return ws ? jsonResp({ ok: true, workspace: ws, studioModelPreference: null }) : jsonResp({ ok: false }, 404);
    }
    const listMatch = p.match(/^\\/api\\/codevalanche\\/workspaces\\/([^/]+)\\/conversations$/);
    if (listMatch) {
      const wid = decodeURIComponent(listMatch[1]);
      return jsonResp({ ok: true, conversations: listSummaries(server.subject.tenantId, wid) });
    }
    const sliceMatch = p.match(/^\\/api\\/codevalanche\\/workspaces\\/([^/]+)\\/conversation$/);
    if (sliceMatch) {
      const wid = decodeURIComponent(sliceMatch[1]);
      const cid = url.searchParams.get("conversationId") || "";
      const limit = Number(url.searchParams.get("limit") || 120);
      const beforeEntryId = url.searchParams.get("beforeEntryId");
      server.sliceReads.push({ wid, cid, limit, beforeEntryId });

      if (server.delaySliceFor === cid) {
        await new Promise((resolve) => {
          server.delayedResolvers.push(resolve);
          init?.signal?.addEventListener("abort", () => resolve());
        });
        server.delayedSettled.push(cid);
        if (init?.signal?.aborted) throw new DOMException("Aborted", "AbortError");
      }
      if (server.failNextSlice) {
        server.failNextSlice = false;
        return jsonResp({ ok: false, error: "temporary_read_error" }, 503);
      }

      const key = server.subject.tenantId + "::" + wid + "::" + cid;
      const t = server.threads[key];
      if (!t || t.deleted) return jsonResp({ ok: false, code: "conversation_permanently_deleted", error: "deleted" }, 410);
      const s = summaryFor(server.subject.tenantId, wid, cid);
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

  // Wire history.pushState + searchParams listener just like Next's router.
  window.history.replaceState(null, "", "/studio?workspaceId=ws-1&conversationId=conv-A");
  const origPush = window.history.pushState.bind(window.history);
  window.history.pushState = (...args) => {
    origPush(...args);
    window.dispatchEvent(new Event("test-route-change"));
  };

  // Real parent-flow harness mirroring CodevalancheStudioClientBootstrap + CodevalancheStudioShellWorkspaceView.openMainConversation
  function Harness() {
    const [search, setSearch] = useState(() => window.location.search.replace(/^\\?/, ""));
    const [subject, setSubject] = useState(server.subject);
    const [resolved, setResolved] = useState(null);
    const [bootError, setBootError] = useState(null);
    const [refreshTick, setRefreshTick] = useState(0);
    const [routerPushes, setRouterPushes] = useState([]);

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
        loadedSearch: resolved.search,
        search,
        selected: resolved.result.props.selected,
      })
    );
    const requestSearch = shellOwnsRoute && resolved?.refreshTick === refreshTick && resolved?.tenantId === subject.tenantId ? null : search;

    useEffect(() => {
      if (requestSearch === null) return;
      const ctrl = new AbortController();
      let live = true;
      setBootError(null);
      loadCodevalancheStudioBootstrap({
        searchParams: new URLSearchParams(requestSearch),
        subject,
        signal: ctrl.signal,
        fetcher: globalThis.fetch,
      }).then((ans) => {
        if (!live || ctrl.signal.aborted) return;
        setResolved({ search: requestSearch, refreshTick, tenantId: subject.tenantId, result: ans });
      }).catch((err) => {
        if (!live || ctrl.signal.aborted) return;
        setBootError(err?.status ?? err?.message ?? String(err));
      });
      return () => { live = false; ctrl.abort(); };
    }, [requestSearch, refreshTick, subject.tenantId, subject.userId]);

    const router = React.useMemo(() => ({
      push(href) {
        setRouterPushes((prev) => [...prev, href]);
        window.history.pushState(null, "", href);
      },
      refresh() { setRefreshTick((n) => n + 1); },
    }), []);

    const initialSelected = resolved?.result.kind === "ready" ? resolved.result.props.selected : null;
    const owner = useStudioConversationResourceOwner({
      initialSelected,
      serverSelected: initialSelected,
      composerDraftStorageSubject: subject,
      router,
    });

    // Expose real sidebar click (same logic as CodevalancheStudioShellWorkspaceView.openMainConversation)
    // and URL navigation + server mutations.
    globalThis.__harness = {
      state: () => ({
        search,
        tenantId: subject.tenantId,
        workspaceId: owner.selected?.workspace?.id ?? null,
        conversationId: owner.selected?.selectedConversationId ?? null,
        archived: owner.selected?.selectedConversationArchived ?? false,
        entryCount: owner.selected?.conversationReport?.entries?.length ?? 0,
        entryTotal: owner.selected?.conversationReport?.entryTotal ?? 0,
        lastBody: owner.selected?.conversationReport?.entries?.at(-1)?.body ?? null,
        lastId: owner.selected?.conversationReport?.entries?.at(-1)?.id ?? null,
        firstId: owner.selected?.conversationReport?.entries?.[0]?.id ?? null,
        historyStatus: owner.conversationHistoryLoad.status,
        olderRemaining: owner.conversationHistoryLoad.olderRemaining,
        sliceReads: [...server.sliceReads],
        delayedSettled: [...server.delayedSettled],
        bootError,
        routerPushes: [...routerPushes],
        storeSize: owner.conversationStoreRef.current?.entries.size ?? 0,
        storeBytes: owner.conversationStoreRef.current?.bytes ?? 0,
      }),
      clickConversation(convId) {
        const wsId = owner.selected?.workspace?.id;
        // Sidebar hands the fresh summary it holds for the clicked conversation
        const freshSummary = summaryFor(subject.tenantId, wsId, convId);
        if (typeof owner.openConversation === "function") {
          if (!freshSummary || !owner.openConversation(freshSummary)) {
            router.push(buildStudioConversationHref(wsId, convId));
          }
          return;
        }
        // Fallback matching unmodified CodevalancheStudioShellWorkspaceView.openMainConversation
        const summaries = initialSelected?.conversationSummaries ?? [];
        const summary = summaries.find((r) => r.id === convId);
        if (!summary || summary.archived || isDraftWorkspaceConversationId(convId)) {
          router.push(buildStudioConversationHref(wsId, convId));
          return;
        }
        const fromConversationId = initialSelected?.selectedConversationId;
        const revision = owner.conversationRevisions.get(convId) ?? "absent";
        const key = buildStudioConversationResourceKey({
          tenantId: owner.conversationSubject.tenantId,
          userId: owner.conversationSubject.userId,
          workspaceId: wsId,
          conversationId: convId,
          revision,
        });
        window.history.pushState(null, "", buildStudioConversationHref(wsId, convId));
        if (fromConversationId === convId) {
          owner.setClientConversationSwitch(null);
          owner.setPendingConversationSlice(null);
          owner.setPendingConversationNavigation(null);
          return;
        }
        owner.setPendingConversationSlice(null);
        owner.setClientConversationSwitch({ workspaceId: wsId, fromConversationId, conversationId: convId, key });
        if (owner.conversationStoreRef.current.entries.has(key)) {
          owner.conversationRequestTicketRef.current += 1;
          owner.conversationRequestAbortRef.current?.abort();
          owner.setPendingConversationNavigation(null);
        } else {
          owner.requestConversationSlice({ workspaceId: wsId, conversationId: convId, key, revision });
        }
      },
      navigateUrl(href) { router.push(href); },
      requestOlder() { owner.conversationHistoryLoad.requestOlder(); },
      retryHistory() { owner.conversationHistoryLoad.retry(); },
      clearReads() { server.sliceReads = []; },
      mutateAdd(wsId, convId, body) {
        const t = server.threads[server.subject.tenantId + "::" + wsId + "::" + convId];
        t.entries = [...t.entries, makeEntry("ADDED", t.entries.length, body)];
        t.rev += 1;
        window.dispatchEvent(new CustomEvent("codevalanche-conversations-changed", {
          detail: { conversation: summaryFor(server.subject.tenantId, wsId, convId) },
        }));
      },
      mutateEditLast(wsId, convId, body) {
        const t = server.threads[server.subject.tenantId + "::" + wsId + "::" + convId];
        const last = t.entries[t.entries.length - 1];
        t.entries = [...t.entries.slice(0, -1), { ...last, body }];
        t.rev += 1;
        window.dispatchEvent(new CustomEvent("codevalanche-conversations-changed", {
          detail: { conversation: summaryFor(server.subject.tenantId, wsId, convId) },
        }));
      },
      mutateDeleteLast(wsId, convId) {
        const t = server.threads[server.subject.tenantId + "::" + wsId + "::" + convId];
        t.entries = t.entries.slice(0, -1);
        t.rev += 1;
        window.dispatchEvent(new CustomEvent("codevalanche-conversations-changed", {
          detail: { conversation: summaryFor(server.subject.tenantId, wsId, convId) },
        }));
      },
      mutateArchive(wsId, convId) {
        const t = server.threads[server.subject.tenantId + "::" + wsId + "::" + convId];
        t.archived = true;
        t.rev += 1;
        window.dispatchEvent(new CustomEvent("codevalanche-conversations-changed", {
          detail: { conversation: summaryFor(server.subject.tenantId, wsId, convId) },
        }));
      },
      mutateDeleteConversation(wsId, convId) {
        const t = server.threads[server.subject.tenantId + "::" + wsId + "::" + convId];
        t.deleted = true;
        t.rev += 1;
        window.dispatchEvent(new CustomEvent("codevalanche-conversations-changed", {
          detail: { conversation: { id: convId, workspaceId: wsId, deletedAt: new Date().toISOString() } },
        }));
      },
      setAccessRevoked(flag) { server.accessRevoked = flag; },
      setFailNextSlice(flag) { server.failNextSlice = flag; },
      setDelaySliceFor(cid) { server.delaySliceFor = cid; },
      releaseDelayed() {
        const list = server.delayedResolvers.splice(0);
        for (const r of list) r();
      },
      switchAccount(tenantId, userId) {
        server.subject = { tenantId, userId };
        flushSync(() => setSubject({ tenantId, userId }));
      },
    };

    return React.createElement("div", { "data-testid": "harness-state" }, owner.selected?.selectedConversationId ?? "loading");
  }

  createRoot(document.getElementById("root")).render(React.createElement(Harness));
  globalThis.__ready = true;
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

async function waitFor(page: any, predicate: () => boolean, timeoutMs = 5000) {
  await page.waitForFunction(predicate, undefined, { timeout: timeoutMs })
}

// Two painted frames: whatever a settled request or a click scheduled has been
// committed and drawn by then, so a "never shows X" check reads the outcome.
async function afterTwoFrames(page: any) {
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
}

test("same-project return A -> B -> A shows latest version once after add, edit, or delete (and handles delayed switch, account change, revocation, archive, delete)", async (t) => {
  const script = await buildCodevalancheChromiumBundle({
    entry: ENTRY,
    stubsBySpec: {
      "lucide-react": CODEVALANCHE_ICON_STUB,
      "next/navigation": NAV_STUB,
    },
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "lib/ui/browserTimer": "exports.scheduleCancellableBrowserTimeout = () => () => {};",
      "lib/ui/codevalancheStudioBackgroundReads": "exports.runCodevalancheStudioBackgroundRead = (fn) => fn();",
    },
  })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script)
  await waitFor(page, () => (globalThis as any).__harness?.state().conversationId === "conv-A")

  // 1. Switch A -> B, then ADD a new message to A on the server, then return to A
  await page.evaluate(() => (globalThis as any).__harness.clickConversation("conv-B"))
  await waitFor(page, () => (globalThis as any).__harness.state().conversationId === "conv-B")
  await page.evaluate(() => {
    const h = (globalThis as any).__harness
    h.clearReads()
    h.mutateAdd("ws-1", "conv-A", "NEW_ADDED_REPLY_V2")
    h.clickConversation("conv-A")
  })
  await waitFor(page, () => (globalThis as any).__harness.state().lastBody === "NEW_ADDED_REPLY_V2")
  await afterTwoFrames(page)
  const afterAdd = await page.evaluate(() => (globalThis as any).__harness.state())
  assert.equal(afterAdd.lastBody, "NEW_ADDED_REPLY_V2", "returning A -> B -> A must show the newly added message on A")
  assert.equal(afterAdd.sliceReads.filter((r: any) => r.cid === "conv-A").length, 1, "must fetch the new revision of A exactly once")

  // 2. Switch A -> B, EDIT last message of A in place, return to A
  await page.evaluate(() => (globalThis as any).__harness.clickConversation("conv-B"))
  await waitFor(page, () => (globalThis as any).__harness.state().conversationId === "conv-B")
  await page.evaluate(() => {
    const h = (globalThis as any).__harness
    h.clearReads()
    h.mutateEditLast("ws-1", "conv-A", "EDITED_REPLY_V3")
    h.clickConversation("conv-A")
  })
  await waitFor(page, () => (globalThis as any).__harness.state().lastBody === "EDITED_REPLY_V3")
  const afterEdit = await page.evaluate(() => (globalThis as any).__harness.state())
  assert.equal(afterEdit.sliceReads.filter((r: any) => r.cid === "conv-A").length, 1, "edited revision fetched once")

  // 3. Switch A -> B, DELETE last message of A, return to A
  await page.evaluate(() => (globalThis as any).__harness.clickConversation("conv-B"))
  await waitFor(page, () => (globalThis as any).__harness.state().conversationId === "conv-B")
  await page.evaluate(() => {
    const h = (globalThis as any).__harness
    h.clearReads()
    h.mutateDeleteLast("ws-1", "conv-A")
    h.clickConversation("conv-A")
  })
  await waitFor(page, () => (globalThis as any).__harness.state().lastBody === "A body #119")
  const afterDelete = await page.evaluate(() => (globalThis as any).__harness.state())
  assert.equal(afterDelete.entryTotal, 120, "deleted message must be gone and total must follow server")
  assert.equal(afterDelete.sliceReads.filter((r: any) => r.cid === "conv-A").length, 1, "deleted revision fetched once")

  // 4. Delayed response after switching away must be dropped cleanly
  await page.evaluate(() => {
    const h = (globalThis as any).__harness
    h.mutateAdd("ws-1", "conv-B", "DELAYED_B_BODY")
    h.setDelaySliceFor("conv-B")
    h.clickConversation("conv-B")
    // Immediately switch back to A before B answers!
    h.clickConversation("conv-A")
    h.setDelaySliceFor(null)
    h.releaseDelayed()
  })
  await waitFor(page, () => (globalThis as any).__harness.state().delayedSettled.includes("conv-B"))
  await afterTwoFrames(page)
  const afterDelayed = await page.evaluate(() => (globalThis as any).__harness.state())
  assert.equal(afterDelayed.conversationId, "conv-A", "delayed response for B must never overwrite A")
  assert.notEqual(afterDelayed.lastBody, "DELAYED_B_BODY")

  // 5. Account switch with identical workspace/conversation IDs (tenant-2::ws-1::conv-A)
  await page.evaluate(() => (globalThis as any).__harness.switchAccount("tenant-2", "user-2"))
  await waitFor(page, () => (globalThis as any).__harness.state().lastBody === "T2A body #9")
  const afterAccountSwitch = await page.evaluate(() => (globalThis as any).__harness.state())
  assert.equal(afterAccountSwitch.entryTotal, 10, "second account with same ws-1/conv-A IDs must never see tenant-1 data")

  // 6. Access revocation (401) blocks cross-project load cleanly
  await page.evaluate(() => {
    const h = (globalThis as any).__harness
    h.switchAccount("tenant-1", "user-1")
  })
  await waitFor(page, () => (globalThis as any).__harness.state().tenantId === "tenant-1")
  await page.evaluate(() => {
    const h = (globalThis as any).__harness
    h.setAccessRevoked(true)
    h.navigateUrl("/studio?workspaceId=ws-2&conversationId=conv-C")
  })
  await waitFor(page, () => (globalThis as any).__harness.state().bootError !== null)
  const afterRevoked = await page.evaluate(() => (globalThis as any).__harness.state())
  assert.equal(afterRevoked.bootError, 401, "revoked access surfaces 401 cleanly")
  await page.evaluate(() => {
    const h = (globalThis as any).__harness
    h.setAccessRevoked(false)
    h.navigateUrl("/studio?workspaceId=ws-1&conversationId=conv-A")
  })
  await waitFor(page, () => (globalThis as any).__harness.state().workspaceId === "ws-1" && (globalThis as any).__harness.state().conversationId === "conv-A")

  // 7. Workspace-wide change signal (bare codevalanche-conversations-changed from background agent) invalidates cached B -> fetched once on next return
  await page.evaluate(() => (globalThis as any).__harness.clickConversation("conv-B"))
  await waitFor(page, () => (globalThis as any).__harness.state().conversationId === "conv-B")
  await page.evaluate(() => (globalThis as any).__harness.clickConversation("conv-A"))
  await waitFor(page, () => (globalThis as any).__harness.state().conversationId === "conv-A")
  await page.evaluate(() => {
    const h = (globalThis as any).__harness
    h.clearReads()
    // Bare event (like signalCodevalancheConversationChange) + server mutated B silently
    h.mutateAdd("ws-1", "conv-B", "BG_AGENT_DONE_IN_B")
    window.dispatchEvent(new Event("codevalanche-conversations-changed"))
    h.clickConversation("conv-B")
  })
  await waitFor(page, () => (globalThis as any).__harness.state().lastBody === "BG_AGENT_DONE_IN_B")
  const afterBgSignal = await page.evaluate(() => (globalThis as any).__harness.state())
  assert.equal(afterBgSignal.sliceReads.filter((r: any) => r.cid === "conv-B").length, 1, "background signal triggers exactly one fresh slice read")

  // 8. Slice read failure (503) falls back cleanly and recovers on next open
  await page.evaluate(() => {
    const h = (globalThis as any).__harness
    h.mutateAdd("ws-1", "conv-A", "RECOVERED_AFTER_503")
    h.setFailNextSlice(true)
    h.clickConversation("conv-A")
  })
  await waitFor(page, () => (globalThis as any).__harness.state().routerPushes.some((u: string) => u.includes("conversationId=conv-A")))
  // Second attempt succeeds cleanly
  await page.evaluate(() => (globalThis as any).__harness.clickConversation("conv-A"))
  await waitFor(page, () => (globalThis as any).__harness.state().lastBody === "RECOVERED_AFTER_503")

  // 9. Archived conversation refuses client cache and falls back to server route; deleted conversation does too
  await page.evaluate(() => {
    const h = (globalThis as any).__harness
    h.mutateArchive("ws-1", "conv-B")
    h.clickConversation("conv-B")
  })
  await waitFor(page, () => (globalThis as any).__harness.state().archived === true || (globalThis as any).__harness.state().routerPushes.some((u: string) => u.includes("conversationId=conv-B")))

  await page.evaluate(() => {
    const h = (globalThis as any).__harness
    h.mutateDeleteConversation("ws-1", "conv-B")
    h.clickConversation("conv-B")
  })
  await afterTwoFrames(page)
  const afterDeleteConv = await page.evaluate(() => (globalThis as any).__harness.state())
  assert.notEqual(afterDeleteConv.lastBody, "BG_AGENT_DONE_IN_B", "deleted conversation must never be served from client cache")

  assert.deepEqual(errors, [])
})
