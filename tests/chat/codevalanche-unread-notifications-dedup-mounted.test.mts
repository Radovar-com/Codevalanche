import assert from "node:assert/strict"
import path from "node:path"
import test, { type TestContext } from "node:test"
import type { Page } from "@playwright/test"
import {
  buildCodevalancheChromiumBundle,
  CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
  CODEVALANCHE_TEST_REPO_ROOT,
  openCodevalancheChromiumBundle,
} from "../_helpers/codevalancheChromiumComponentBundle.mts"

// The page asks the test to move Playwright's virtual clock forward, so a
// quiet window or a poll step inside one page.evaluate takes no real time and a
// loaded runner cannot stretch or shrink it.
async function driveVirtualClock(page: Page) {
  await page.exposeFunction("__advanceClock", (ms: number) => page.clock.runFor(ms))
}

async function mountBadgeFixture(t: TestContext, options: { sourceRevision?: string; fakeClock?: boolean } = {}) {
  const script = await buildCodevalancheChromiumBundle({
    sourceRevision: options.sourceRevision,
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
    },
    entry: `
      document.documentElement.setAttribute("data-codevalanche-node-on-demand", "1");

      class SyntheticEventSource {
        static instances = [];
        constructor(url) {
          this.url = url;
          this.readyState = 0;
          this.onmessage = null;
          this.onerror = null;
          this.closed = false;
          SyntheticEventSource.instances.push(this);
        }
        emit(payload) {
          if (this.closed) return;
          this.readyState = 1;
          this.onmessage?.({ data: JSON.stringify(payload) });
        }
        fail() {
          if (this.closed) return;
          this.onerror?.(new Event("error"));
        }
        close() {
          this.closed = true;
          this.readyState = 2;
        }
      }
      window.EventSource = SyntheticEventSource;

      const React = require("react");
      const { createRoot } = require("react-dom/client");
      const {
        CodevalancheAppIconBadgeProvider,
        useAppIconBadgeCurrentConversation,
        useCodevalancheUnreadConversationItems,
      } = require("@/app/studio/_components/CodevalancheAppIconBadge");
      const { mutateConversation } = require("@/app/studio/_components/codevalancheStudioConversationData");
      const { notifyCodevalancheDesktopEvent } = require("@/lib/desktop/codevalancheDesktopNotificationsClient");
      const { publishConversationChangeAcrossWindows } = require("@/app/studio/_components/codevalancheConversationChanges");

      const serverState = new Map();
      const keyOf = (ws, conv) => ws + "::" + conv;
      let seq = 0;
      let epoch = "epoch-1";
      let visibilityState = "visible";
      let focused = true;

      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        get: () => visibilityState,
      });
      document.hasFocus = () => focused;

      const metrics = {
        events: { sseReady: 0, sseChange: 0, sseHeartbeat: 0, sseError: 0, completedRun: 0, conversationChanged: 0, broadcast: 0, wake: 0 },
        requests: { unreadGet: 0, patch: 0, other: 0 },
        responses: { unreadGetOk: 0, unreadGetErr: 0, patchOk: 0, patchErr: 0 },
        visibleUpdates: 0,
        badgeCalls: 0,
        badgeHistory: [],
        lastBadge: 0,
        latestItems: [],
        getLogs: [],
        patchLogs: [],
      };

      const hooks = {
        nextGetHold: null,
        nextPatchHold: null,
        forceGetError: false,
        getDelayMs: 0,
        patchDelayMs: 0,
      };

      const latestSse = () => {
        for (let i = SyntheticEventSource.instances.length - 1; i >= 0; i--) {
          if (!SyntheticEventSource.instances[i].closed) return SyntheticEventSource.instances[i];
        }
        return null;
      };

      window.addEventListener("codevalanche-conversations-changed", () => {
        metrics.events.conversationChanged++;
      });

      window.codevalancheDesktop = {
        appIcon: {
          setBadge: async (count) => {
            metrics.badgeCalls++;
            metrics.lastBadge = count;
            metrics.badgeHistory.push({ count, at: performance.now() });
            return { ok: true, count, applied: true };
          },
        },
        notifications: {
          publish: async () => ({ ok: true, playSound: false }),
        },
      };

      const currentUnreadItems = () => {
        const items = [];
        for (const row of serverState.values()) {
          if (!row.archived && !row.deletedAt && row.readAt === null && row.lastActivityId && row.lastActivityOrder && row.lastActivityOrder.split("|")[1] === "1") {
            items.push({
              workspaceId: row.workspaceId,
              conversationId: row.id,
              workspaceName: row.workspaceName,
              title: row.title,
              updatedAt: row.updatedAt,
              lastActivityId: row.lastActivityId,
              lastActivityOrder: row.lastActivityOrder,
              href: "/studio?workspaceId=" + encodeURIComponent(row.workspaceId) + "&conversationId=" + encodeURIComponent(row.id),
            });
          }
        }
        return items;
      };

      window.fetch = async (input, init = {}) => {
        const url = new URL(typeof input === "string" ? input : input.url, location.href);
        const method = (init.method || "GET").toUpperCase();
        const signal = init.signal;
        if (url.pathname === "/api/codevalanche/unread-notifications" && method === "GET") {
          metrics.requests.unreadGet++;
          const reqId = metrics.requests.unreadGet;
          const startedAt = performance.now();
          const snapshot = currentUnreadItems();
          if (hooks.nextGetHold) {
            const hold = hooks.nextGetHold;
            hooks.nextGetHold = null;
            await hold(signal, reqId, snapshot);
          } else if (hooks.getDelayMs > 0) {
            await new Promise((resolve) => setTimeout(resolve, hooks.getDelayMs));
          }
          if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
          if (hooks.forceGetError) {
            metrics.responses.unreadGetErr++;
            metrics.getLogs.push({ reqId, startedAt, endedAt: performance.now(), status: 500, count: -1 });
            return new Response(JSON.stringify({ ok: false, error: "forced_error" }), { status: 500 });
          }
          metrics.responses.unreadGetOk++;
          metrics.getLogs.push({ reqId, startedAt, endedAt: performance.now(), status: 200, count: snapshot.length });
          return new Response(JSON.stringify({ ok: true, items: snapshot, unreadCount: snapshot.length }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        const patchMatch = url.pathname.match(/^\\/api\\/codevalanche\\/workspaces\\/([^/]+)\\/conversations\\/([^/]+)$/);
        if (patchMatch && method === "PATCH") {
          metrics.requests.patch++;
          const reqId = metrics.requests.patch;
          const startedAt = performance.now();
          const workspaceId = decodeURIComponent(patchMatch[1]);
          const conversationId = decodeURIComponent(patchMatch[2]);
          const body = init.body ? JSON.parse(String(init.body)) : {};
          if (hooks.nextPatchHold) {
            const hold = hooks.nextPatchHold;
            hooks.nextPatchHold = null;
            await hold(signal, reqId, { workspaceId, conversationId, body });
          } else if (hooks.patchDelayMs > 0) {
            await new Promise((resolve) => setTimeout(resolve, hooks.patchDelayMs));
          }
          if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
          const row = serverState.get(keyOf(workspaceId, conversationId));
          if (!row) {
            metrics.responses.patchErr++;
            return new Response(JSON.stringify({ ok: false, error: "not_found" }), { status: 404 });
          }
          const matchesActivity = !body.readActivity || (
            row.lastActivityId === body.readActivity.id && row.lastActivityOrder === body.readActivity.order
          );
          if (body.read === true && matchesActivity) {
            row.readAt = new Date().toISOString();
          }
          if (typeof body.title === "string") row.title = body.title;
          if (typeof body.archived === "boolean") row.archived = body.archived;
          metrics.responses.patchOk++;
          metrics.patchLogs.push({ reqId, workspaceId, conversationId, startedAt, endedAt: performance.now(), matched: matchesActivity });
          return new Response(JSON.stringify({ ok: true, conversation: { ...row } }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        metrics.requests.other++;
        throw new Error("Unexpected route: " + method + " " + url.pathname);
      };

      const renderCallbacks = { setMain: null };
      function Observer() {
        const [main, setMain] = React.useState({ workspaceId: "ws-alpha", conversationId: "conv-main" });
        renderCallbacks.setMain = setMain;
        useAppIconBadgeCurrentConversation(main?.workspaceId ?? null, main?.conversationId ?? null, "main");
        const items = useCodevalancheUnreadConversationItems();
        const prevRef = React.useRef(null);
        React.useEffect(() => {
          if (items !== null && items !== prevRef.current) {
            prevRef.current = items;
            metrics.visibleUpdates++;
            metrics.latestItems = items;
          }
        }, [items]);
        return React.createElement("div", {
          "data-testid": "unread-view",
          "data-count": items === null ? "null" : String(items.length),
          "data-titles": (items || []).map(i => i.workspaceId + ":" + i.conversationId + ":" + i.title).join("|"),
        });
      }

      createRoot(document.getElementById("root")).render(
        React.createElement(CodevalancheAppIconBadgeProvider, null, React.createElement(Observer))
      );

      window.__lab = {
        metrics,
        hooks,
        sseCount: () => SyntheticEventSource.instances.length,
        emitSseReady: (nextEpoch) => {
          if (nextEpoch) { epoch = nextEpoch; seq = 0; }
          metrics.events.sseReady++;
          latestSse()?.emit({ type: "ready", epoch, sequence: ++seq, sources: ["unread"] });
        },
        emitSseUnread: () => {
          metrics.events.sseChange++;
          latestSse()?.emit({ type: "change", epoch, sequence: ++seq, sources: ["unread"] });
        },
        emitSseHeartbeat: () => {
          metrics.events.sseHeartbeat++;
          latestSse()?.emit({ type: "heartbeat", epoch, sequence: ++seq, sources: [] });
        },
        emitSseError: () => {
          metrics.events.sseError++;
          latestSse()?.fail();
        },
        setConversation: (row) => {
          serverState.set(keyOf(row.workspaceId, row.id), { ...row });
        },
        setMain: (target) => {
          renderCallbacks.setMain?.(target);
        },
        setVisibility: (vis, hasFocus) => {
          visibilityState = vis;
          focused = hasFocus;
        },
        dispatchFocusWake: () => {
          metrics.events.wake++;
          window.dispatchEvent(new Event("focus"));
        },
        dispatchCompletedRun: async ({ workspaceId, conversationId, runId, workspaceName }) => {
          metrics.events.completedRun++;
          await notifyCodevalancheDesktopEvent({
            event: "finished",
            eventId: "codevalanche-run-completed:" + runId,
            providerTaskId: runId,
            workspaceId,
            conversationId,
            workspaceName: workspaceName || "Alpha",
          });
        },
        mutateRead: (workspaceId, conversationId, readActivity) =>
          mutateConversation({
            workspaceId,
            conversationId,
            body: readActivity ? { read: true, readActivity } : { read: true },
          }),
        publishRemoteChange: (workspaceId) => {
          metrics.events.broadcast++;
          const remote = new BroadcastChannel("codevalanche-conversation-changes-v1");
          remote.postMessage({ workspaceId });
          remote.close();
        },
        publishSameWindowRemote: (workspaceId) => {
          metrics.events.broadcast++;
          publishConversationChangeAcrossWindows(workspaceId);
        },
        getServerUnread: () => currentUnreadItems(),
        resetCounters: () => {
          for (const k of Object.keys(metrics.events)) metrics.events[k] = 0;
          for (const k of Object.keys(metrics.requests)) metrics.requests[k] = 0;
          for (const k of Object.keys(metrics.responses)) metrics.responses[k] = 0;
          metrics.visibleUpdates = 0;
          metrics.badgeCalls = 0;
          metrics.badgeHistory.length = 0;
          metrics.getLogs.length = 0;
          metrics.patchLogs.length = 0;
        },
      };
      window.__ready = true;
    `,
  })

  assert.ok(
    script.includes(JSON.stringify(path.join(CODEVALANCHE_TEST_REPO_ROOT, "app/studio/_components/CodevalancheAppIconBadge.tsx"))),
    "bundle must compile the real CodevalancheAppIconBadge component",
  )
  return openCodevalancheChromiumBundle(t, script, { fakeClock: options.fakeClock })
}

test("50 distinct messages across 2 open projects + idle: eliminates redundant post-read and post-confirmed-completion unread reads", async (t) => {
  const { page, errors } = await mountBadgeFixture(t, { fakeClock: true })
  await driveVirtualClock(page)

  const result = await page.evaluate(async () => {
    const lab = (window as any).__lab
    const advance = (ms: number) => (window as any).__advanceClock(ms) as Promise<void>
    const waitIdle = async (ms = 25) => {
      await advance(ms)
    }
    const waitUntil = async (pred: () => boolean, timeoutMs = 4000) => {
      for (let waited = 0; waited < timeoutMs; waited += 2) {
        if (pred()) return
        await advance(2)
      }
      if (pred()) return
      throw new Error("Timed out waiting for condition")
    }

    // Boot SSE stream and wait for initial unread read.
    lab.emitSseReady("epoch-bench")
    await waitUntil(() => lab.metrics.responses.unreadGetOk >= 1)
    await waitIdle(15)
    lab.resetCounters()

    const visibleLatenciesMs: number[] = []
    let expectedBetaUnread = 0

    // 50 distinct messages:
    // - 20 in active visible conversation (SSE arrives first, then confirmed read, then 400ms completedRun; 10 also have a duplicate row PATCH)
    // - 20 in active visible conversation (completedRun arrives before SSE, then confirmed read)
    // - 10 in second open project ws-beta (background unread notifications)
    for (let i = 1; i <= 50; i++) {
      const runId = `run_${String(i).padStart(3, "0")}`
      const actId = `cwa_${String(i).padStart(3, "0")}`
      const order = `2026-12-20T10:00:${String(i).padStart(2, "0")}.000Z|1|${actId}`

      if (i <= 20) {
        // Active conversation: SSE arrives first -> GET -> markVisible PATCH -> completedRun arrives after read confirmed
        lab.setConversation({
          id: "conv-main",
          workspaceId: "ws-alpha",
          workspaceName: "Alpha",
          title: `Main chat ${i}`,
          updatedAt: `2026-12-20T10:00:${String(i).padStart(2, "0")}.000Z`,
          lastRunId: runId,
          lastActivityId: actId,
          lastActivityOrder: order,
          readAt: null,
          archived: false,
          deletedAt: null,
        })
        const patchBefore = lab.metrics.responses.patchOk
        lab.emitSseUnread()
        await waitUntil(() => lab.metrics.responses.patchOk > patchBefore)
        if (i <= 10) {
          // Simulate duplicate row PATCH for the exact same confirmed activity (as seen in 30/50 turns in net.jsonl)
          await lab.mutateRead("ws-alpha", "conv-main", { id: actId, order })
        }
        // Then queueRunningWorkCompletion fires notifyCodevalancheDesktopEvent for the already-read runId
        await lab.dispatchCompletedRun({ workspaceId: "ws-alpha", conversationId: "conv-main", runId, workspaceName: "Alpha" })
        await waitIdle(8)
      } else if (i <= 40) {
        // Active conversation: completedRun arrives BEFORE SSE -> GET -> markVisible PATCH
        lab.setConversation({
          id: "conv-main",
          workspaceId: "ws-alpha",
          workspaceName: "Alpha",
          title: `Main chat ${i}`,
          updatedAt: `2026-12-20T10:00:${String(i).padStart(2, "0")}.000Z`,
          lastRunId: runId,
          lastActivityId: actId,
          lastActivityOrder: order,
          readAt: null,
          archived: false,
          deletedAt: null,
        })
        const patchBefore = lab.metrics.responses.patchOk
        await lab.dispatchCompletedRun({ workspaceId: "ws-alpha", conversationId: "conv-main", runId, workspaceName: "Alpha" })
        await waitUntil(() => lab.metrics.responses.patchOk > patchBefore)
        await waitIdle(8)
      } else {
        // Second open project ws-beta: NOT currently viewed -> must show up in badge and UnreadItemsContext
        const betaIdx = i - 40
        const convId = `conv-beta-${betaIdx}`
        lab.setConversation({
          id: convId,
          workspaceId: "ws-beta",
          workspaceName: "Beta",
          title: `Beta task ${betaIdx}`,
          updatedAt: `2026-12-20T10:00:${String(i).padStart(2, "0")}.000Z`,
          lastRunId: runId,
          lastActivityId: actId,
          lastActivityOrder: order,
          readAt: null,
          archived: false,
          deletedAt: null,
        })
        expectedBetaUnread++
        const targetCount = expectedBetaUnread
        const t0 = performance.now()
        lab.emitSseUnread()
        await waitUntil(() => lab.metrics.lastBadge === targetCount && lab.metrics.latestItems.length === targetCount)
        visibleLatenciesMs.push(performance.now() - t0)
        await waitIdle(4)
      }
    }

    // Mark 5 of ws-beta's unread conversations as read (like opening/reading them)
    for (let b = 1; b <= 5; b++) {
      const idx = 40 + b
      const actId = `cwa_${String(idx).padStart(3, "0")}`
      const order = `2026-12-20T10:00:${String(idx).padStart(2, "0")}.000Z|1|${actId}`
      const targetCount = 10 - b
      const t0 = performance.now()
      await lab.mutateRead("ws-beta", `conv-beta-${b}`, { id: actId, order })
      await waitUntil(() => lab.metrics.lastBadge === targetCount && lab.metrics.latestItems.length === targetCount)
      visibleLatenciesMs.push(performance.now() - t0)
      await waitIdle(4)
    }

    const activeSnapshot = {
      events: { ...lab.metrics.events },
      requests: { ...lab.metrics.requests },
      responses: { ...lab.metrics.responses },
      visibleUpdates: lab.metrics.visibleUpdates,
      badgeCalls: lab.metrics.badgeCalls,
      lastBadge: lab.metrics.lastBadge,
      finalItems: lab.metrics.latestItems.map((x: any) => ({
        workspaceId: x.workspaceId,
        workspaceName: x.workspaceName,
        conversationId: x.conversationId,
        title: x.title,
      })),
      serverUnread: lab.getServerUnread().map((x: any) => ({
        workspaceId: x.workspaceId,
        workspaceName: x.workspaceName,
        conversationId: x.conversationId,
        title: x.title,
      })),
      visibleLatenciesMs,
    }

    // Idle phase: 300ms quiet window with heartbeats, zero new activity
    lab.resetCounters()
    lab.emitSseHeartbeat()
    await waitIdle(150)
    lab.emitSseHeartbeat()
    await waitIdle(150)

    const idleSnapshot = {
      events: { ...lab.metrics.events },
      requests: { ...lab.metrics.requests },
      responses: { ...lab.metrics.responses },
      visibleUpdates: lab.metrics.visibleUpdates,
      badgeCalls: lab.metrics.badgeCalls,
    }

    return { activeSnapshot, idleSnapshot }
  })

  assert.deepEqual(errors, [])
  // Final state must match server 100% (5 remaining unread in ws-beta with exact titles & project)
  assert.equal(result.activeSnapshot.lastBadge, 5)
  assert.deepEqual(result.activeSnapshot.finalItems, result.activeSnapshot.serverUnread)
  assert.deepEqual(
    result.activeSnapshot.finalItems.map((x: any) => x.title),
    ["Beta task 6", "Beta task 7", "Beta task 8", "Beta task 9", "Beta task 10"],
  )
  // Idle phase: zero reads and zero visible updates while SSE is healthy
  assert.equal(result.idleSnapshot.requests.unreadGet, 0)
  assert.equal(result.idleSnapshot.visibleUpdates, 0)
  assert.equal(result.idleSnapshot.badgeCalls, 0)

  // RED BEFORE FIX / GREEN AFTER FIX:
  // 50 distinct messages need at most 50 GETs (1 per new activity discovery);
  // confirmed PATCH read receipts (55 PATCHes) and already-read completedRuns (20) must NOT trigger extra GETs!
  t.diagnostic(JSON.stringify({
    unreadGet: result.activeSnapshot.requests.unreadGet,
    patch: result.activeSnapshot.requests.patch,
    visibleUpdates: result.activeSnapshot.visibleUpdates,
    badgeCalls: result.activeSnapshot.badgeCalls,
  }))
  assert.equal(
    result.activeSnapshot.requests.unreadGet,
    50,
    `Expected exactly 50 unread-notifications GETs for 50 messages (0 redundant post-read/post-confirmed-run GETs), got ${result.activeSnapshot.requests.unreadGet}`,
  )
})

test("edge cases: other project, two windows (BroadcastChannel), events ms apart, in-flight read without resurrection, late stale responses", async (t) => {
  const { page, errors } = await mountBadgeFixture(t, { fakeClock: true })
  await driveVirtualClock(page)

  const report = await page.evaluate(async () => {
    const lab = (window as any).__lab
    const advance = (ms: number) => (window as any).__advanceClock(ms) as Promise<void>
    const waitIdle = async (ms = 25) => {
      await advance(ms)
    }
    const waitUntil = async (pred: () => boolean, timeoutMs = 4000) => {
      for (let waited = 0; waited < timeoutMs; waited += 2) {
        if (pred()) return
        await advance(2)
      }
      if (pred()) return
      throw new Error("Timed out waiting for condition")
    }

    lab.emitSseReady("epoch-edge")
    await waitUntil(() => lab.metrics.responses.unreadGetOk >= 1)
    lab.resetCounters()

    // 1. Two windows via BroadcastChannel: remote window marks/creates unread in ws-beta
    lab.setConversation({
      id: "conv-b1", workspaceId: "ws-beta", workspaceName: "Beta", title: "Remote window reply",
      updatedAt: "2026-12-20T10:01:00.000Z", lastRunId: "run-b1",
      lastActivityId: "cwa-b1", lastActivityOrder: "2026-12-20T10:01:00.000Z|1|cwa-b1",
      readAt: null, archived: false, deletedAt: null,
    })
    lab.publishRemoteChange("ws-beta")
    await waitUntil(() => lab.metrics.lastBadge === 1 && lab.metrics.latestItems[0]?.title === "Remote window reply")
    const afterBroadcast = { count: lab.metrics.lastBadge, title: lab.metrics.latestItems[0]?.title, ws: lab.metrics.latestItems[0]?.workspaceId }

    // 2. Events ms apart + stale in-flight GET superseded by newer event:
    // Start GET #1 (held) while server only has conv-b1; while GET #1 is in flight, conv-b2 arrives and SSE fires!
    let releaseGet1!: () => void
    lab.hooks.nextGetHold = () => new Promise<void>((resolve) => { releaseGet1 = resolve })
    lab.emitSseUnread()
    await waitUntil(() => typeof releaseGet1 === "function")
    lab.setConversation({
      id: "conv-b2", workspaceId: "ws-beta", workspaceName: "Beta", title: "Second ms-apart reply",
      updatedAt: "2026-12-20T10:01:01.000Z", lastRunId: "run-b2",
      lastActivityId: "cwa-b2", lastActivityOrder: "2026-12-20T10:01:01.000Z|1|cwa-b2",
      readAt: null, archived: false, deletedAt: null,
    })
    lab.emitSseUnread()
    // Release stale GET #1 (which only saw conv-b1): it MUST NOT drop conv-b2; queued GET #2 must deliver both!
    releaseGet1()
    await waitUntil(() => lab.metrics.lastBadge === 2 && lab.metrics.latestItems.length === 2)
    const afterSupersededGet = lab.metrics.latestItems.map((i: any) => i.conversationId).sort()

    // 3. In-flight GET started BEFORE PATCH read(conv-b1) completes:
    // GET snapshot contains [conv-b1, conv-b2]. While GET is held, PATCH read(conv-b1) completes!
    // When held GET resolves late, it MUST NOT resurrect conv-b1 AND must retain conv-b2 WITHOUT firing an extra GET!
    const getsBeforeInFlightRead = lab.metrics.requests.unreadGet
    let releasePrePatchGet!: () => void
    lab.hooks.nextGetHold = () => new Promise<void>((resolve) => { releasePrePatchGet = resolve })
    lab.emitSseUnread()
    await waitUntil(() => typeof releasePrePatchGet === "function")
    await lab.mutateRead("ws-beta", "conv-b1", { id: "cwa-b1", order: "2026-12-20T10:01:00.000Z|1|cwa-b1" })
    await waitUntil(() => lab.metrics.lastBadge === 1)
    releasePrePatchGet()
    await waitIdle(30)
    const afterInFlightRead = {
      count: lab.metrics.lastBadge,
      ids: lab.metrics.latestItems.map((i: any) => i.conversationId),
      extraGets: lab.metrics.requests.unreadGet - getsBeforeInFlightRead,
    }

    // 4. Late/stale PATCH for older act1 after a NEWER reply act2 arrived on the SAME conversation:
    // Must NOT clear act2!
    lab.setConversation({
      id: "conv-b2", workspaceId: "ws-beta", workspaceName: "Beta", title: "Newer reply on b2",
      updatedAt: "2026-12-20T10:02:00.000Z", lastRunId: "run-b2-new",
      lastActivityId: "cwa-b2-new", lastActivityOrder: "2026-12-20T10:02:00.000Z|1|cwa-b2-new",
      readAt: null, archived: false, deletedAt: null,
    })
    lab.emitSseUnread()
    await waitUntil(() => lab.metrics.latestItems[0]?.lastActivityId === "cwa-b2-new")
    // Dispatch stale read receipt for older cwa-b2
    window.dispatchEvent(new CustomEvent("codevalanche-conversations-changed", {
      detail: {
        readConversation: {
          workspaceId: "ws-beta",
          conversationId: "conv-b2",
          lastActivityId: "cwa-b2",
          lastActivityOrder: "2026-12-20T10:01:01.000Z|1|cwa-b2",
        },
      },
    }))
    await waitIdle(30)
    const afterStaleReadReceipt = {
      count: lab.metrics.lastBadge,
      actId: lab.metrics.latestItems[0]?.lastActivityId,
      title: lab.metrics.latestItems[0]?.title,
    }

    return { afterBroadcast, afterSupersededGet, afterInFlightRead, afterStaleReadReceipt }
  })

  assert.deepEqual(errors, [])
  assert.deepEqual(report.afterBroadcast, { count: 1, title: "Remote window reply", ws: "ws-beta" })
  assert.deepEqual(report.afterSupersededGet, ["conv-b1", "conv-b2"])
  assert.deepEqual(report.afterInFlightRead, { count: 1, ids: ["conv-b2"], extraGets: 1 })
  assert.deepEqual(report.afterStaleReadReceipt, { count: 1, actId: "cwa-b2-new", title: "Newer reply on b2" })
})

test("a delayed unread snapshot cannot revive an earlier reply after a different reply was read", async (t) => {
  const { page, errors } = await mountBadgeFixture(t, { fakeClock: true })
  await page.evaluate(() => (window as any).__lab.emitSseReady("epoch-delayed"))
  await page.clock.runFor(50)
  await page.evaluate(() => {
    const lab = (window as any).__lab
    lab.reply = (n: number) => ({
      id: "conv-b", workspaceId: "ws-beta", workspaceName: "Beta", title: "Reply " + n,
      updatedAt: "2026-12-20T10:01:0" + n + ".000Z", lastRunId: "run-" + n,
      lastActivityId: "cwa-" + n, lastActivityOrder: "2026-12-20T10:01:0" + n + ".000Z|1|cwa-" + n,
      readAt: null, archived: false, deletedAt: null,
    })
    lab.setConversation(lab.reply(1))
    lab.hooks.nextGetHold = () => new Promise(resolve => { lab.resume = resolve })
    lab.emitSseUnread()
  })
  await page.clock.runFor(50)
  await page.evaluate(async () => {
    const lab = (window as any).__lab
    const second = lab.reply(2)
    lab.setConversation(second)
    await lab.mutateRead("ws-beta", "conv-b", { id: second.lastActivityId, order: second.lastActivityOrder })
    lab.resume()
  })
  await page.clock.runFor(100)
  assert.deepEqual(await page.evaluate(() => (window as any).__lab.metrics.latestItems.map((item: { title: string }) => item.title)), [])
  assert.equal(await page.evaluate(() => (window as any).__lab.metrics.lastBadge), 0)
  assert.deepEqual(errors, [])
})

test("the next refresh retries a refused or interrupted taskbar update until Windows confirms it", async (t) => {
  const { page, errors } = await mountBadgeFixture(t, { fakeClock: true })
  await page.evaluate(() => (window as any).__lab.emitSseReady("epoch-badge"))
  await page.clock.runFor(50)
  await page.evaluate(() => {
    const lab = (window as any).__lab
    lab.setVisibility("hidden", false)
    const icon = (window as any).codevalancheDesktop.appIcon
    const apply = icon.setBadge
    let attempts = 0
    icon.setBadge = async (count: number) => {
      attempts++
      if (attempts === 1) return { ok: false, error: "badge_update_failed" }
      if (attempts === 2) throw new Error("desktop bridge interrupted")
      await apply(count)
      return { ok: true, count, applied: true }
    }
    lab.setConversation({
      id: "conv-main", workspaceId: "ws-alpha", workspaceName: "Alpha", title: "Pending",
      updatedAt: "2026-12-20T10:05:00.000Z", lastRunId: "run-unseen",
      lastActivityId: "cwa-a", lastActivityOrder: "2026-12-20T10:05:00.000Z|1|cwa-a",
      readAt: null, archived: false, deletedAt: null,
    })
  })
  const states = []
  for (let i = 0; i < 4; i++) {
    await page.evaluate(() => (window as any).__lab.emitSseUnread())
    await page.clock.runFor(50)
    states.push(await page.evaluate(() => (window as any).__lab.metrics.lastBadge))
  }
  assert.deepEqual(states, [0, 0, 1, 1])
  const writes = await page.evaluate(() => (window as any).__lab.metrics.badgeHistory.filter((x: { count: number }) => x.count === 1).length)
  assert.equal(writes, 1)
  assert.deepEqual(errors, [])
})

test("edge cases: error recovery, SSE disconnect/reconnect, and minimized window observation", async (t) => {
  const { page, errors } = await mountBadgeFixture(t, { fakeClock: true })

  const step1 = await page.evaluate(async () => {
    const lab = (window as any).__lab
    lab.emitSseReady("epoch-rec-1")
    return true
  })
  assert.equal(step1, true)
  await page.clock.runFor(50)

  // Minimize window (visibilityState = "hidden", hasFocus = false)
  // Message arrives on the CURRENT main conversation while minimized -> must show unread on taskbar badge and NOT mark it read!
  const minimizedState = await page.evaluate(async () => {
    const lab = (window as any).__lab
    lab.setVisibility("hidden", false)
    lab.setConversation({
      id: "conv-main", workspaceId: "ws-alpha", workspaceName: "Alpha", title: "Reply while minimized",
      updatedAt: "2026-12-20T10:05:00.000Z", lastRunId: "run-min-1",
      lastActivityId: "cwa-min-1", lastActivityOrder: "2026-12-20T10:05:00.000Z|1|cwa-min-1",
      readAt: null, archived: false, deletedAt: null,
    })
    lab.emitSseUnread()
    return true
  })
  assert.equal(minimizedState, true)
  await page.clock.runFor(50)
  const afterMinimizedSse = await page.evaluate(() => {
    const lab = (window as any).__lab
    return { badge: lab.metrics.lastBadge, patches: lab.metrics.requests.patch, title: lab.metrics.latestItems[0]?.title }
  })
  assert.deepEqual(afterMinimizedSse, { badge: 1, patches: 0, title: "Reply while minimized" })

  // Error on GET: must keep last known badge count (1) and recover on fallback poll while still minimized!
  await page.evaluate(() => {
    const lab = (window as any).__lab
    lab.hooks.forceGetError = true
    lab.emitSseUnread()
  })
  await page.clock.runFor(50)
  const duringError = await page.evaluate(() => {
    const lab = (window as any).__lab
    return { badge: lab.metrics.lastBadge, errCount: lab.metrics.responses.unreadGetErr }
  })
  assert.equal(duringError.badge, 1, "keeps last known badge count on error")
  assert.ok(duringError.errCount >= 1)

  // Now server recovers AND another message arrives while SSE is unhealthy (in fallback polling mode, STILL minimized!)
  await page.evaluate(() => {
    const lab = (window as any).__lab
    lab.hooks.forceGetError = false
    lab.setConversation({
      id: "conv-beta-min", workspaceId: "ws-beta", workspaceName: "Beta", title: "Fallback poll while minimized",
      updatedAt: "2026-12-20T10:05:10.000Z", lastRunId: "run-min-2",
      lastActivityId: "cwa-min-2", lastActivityOrder: "2026-12-20T10:05:10.000Z|1|cwa-min-2",
      readAt: null, archived: false, deletedAt: null,
    })
  })
  // Advance 10.1s for fallback poll while minimized
  await page.clock.runFor(10_100)
  // The badge and the list are two updates: wait until both are there, not a fixed time.
  for (let waited = 0; waited < 4000; waited += 10) {
    const metrics = await page.evaluate(() => {
      const { lastBadge, latestItems } = (window as any).__lab.metrics
      return { lastBadge, listed: latestItems.length }
    })
    if (metrics.lastBadge === 2 && metrics.listed === 2) break
    await page.clock.runFor(10)
  }
  const afterMinimizedPollRecovery = await page.evaluate(() => {
    const lab = (window as any).__lab
    return { badge: lab.metrics.lastBadge, titles: lab.metrics.latestItems.map((i: any) => i.title).sort(), patches: lab.metrics.requests.patch }
  })
  assert.deepEqual(afterMinimizedPollRecovery, {
    badge: 2,
    titles: ["Fallback poll while minimized", "Reply while minimized"],
    patches: 0,
  })

  // SSE disconnect -> reconnect (new epoch ready) while a third message arrives during outage
  await page.evaluate(() => {
    const lab = (window as any).__lab
    lab.emitSseError()
    lab.setConversation({
      id: "conv-beta-reconn", workspaceId: "ws-beta", workspaceName: "Beta", title: "Arrived during disconnect",
      updatedAt: "2026-12-20T10:06:00.000Z", lastRunId: "run-reconn",
      lastActivityId: "cwa-reconn", lastActivityOrder: "2026-12-20T10:06:00.000Z|1|cwa-reconn",
      readAt: null, archived: false, deletedAt: null,
    })
  })
  // Wait for SSE retry timer (250ms) and emit ready on new EventSource instance
  await page.clock.runFor(350)
  await page.evaluate(() => {
    const lab = (window as any).__lab
    lab.emitSseReady("epoch-rec-2")
  })
  await page.clock.runFor(50)
  const afterReconnect = await page.evaluate(() => {
    const lab = (window as any).__lab
    return { badge: lab.metrics.lastBadge, titles: lab.metrics.latestItems.map((i: any) => i.title).sort() }
  })
  assert.deepEqual(afterReconnect, {
    badge: 3,
    titles: ["Arrived during disconnect", "Fallback poll while minimized", "Reply while minimized"],
  })

  // Restore window visibility & focus -> wake marks visible conv-main read cleanly, leaving the 2 Beta items unread!
  await page.evaluate(() => {
    const lab = (window as any).__lab
    lab.setVisibility("visible", true)
    lab.dispatchFocusWake()
  })
  await page.clock.runFor(100)
  const afterRestore = await page.evaluate(() => {
    const lab = (window as any).__lab
    return { badge: lab.metrics.lastBadge, titles: lab.metrics.latestItems.map((i: any) => i.title).sort(), patches: lab.metrics.requests.patch }
  })
  assert.deepEqual(afterRestore, {
    badge: 2,
    titles: ["Arrived during disconnect", "Fallback poll while minimized"],
    patches: 1,
  })
  assert.deepEqual(errors, [])
})
