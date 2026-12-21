import assert from "node:assert/strict"
import path from "node:path"
import test, { type TestContext } from "node:test"
import {
  buildCodevalancheChromiumBundle,
  CODEVALANCHE_TEST_REPO_ROOT,
  openCodevalancheChromiumBundle,
} from "../_helpers/codevalancheChromiumComponentBundle.mts"

async function mountConnectedServicesFixture(t: TestContext, options: { sourceRevision?: string; fakeClock?: boolean } = {}) {
  const script = await buildCodevalancheChromiumBundle({
    sourceRevision: options.sourceRevision,
    entry: `
      const React = require("react");
      const { createRoot } = require("react-dom/client");
      const { useConnectedServiceConversation } = require("@/app/studio/_components/useConnectedServiceConversation");

      const state = {
        availableByWorkspace: { "ws-alpha": [], "ws-beta": ["vercel"] },
        actionsByKey: {},
      };
      const keyOf = (ws, conv) => ws + "::" + conv;

      const metrics = {
        reads: 0,
        responses: 0,
        aborted: 0,
        readLog: [],
        visibleUpdates: 0,
        latestSnapshot: null,
      };

      window.fetch = async (input, init = {}) => {
        const url = new URL(typeof input === "string" ? input : input.url, location.href);
        if (url.pathname !== "/api/codevalanche-desktop/connected-services") {
          throw new Error("Unexpected route: " + url.pathname);
        }
        const workspaceId = url.searchParams.get("workspaceId") || "";
        const conversationId = url.searchParams.get("conversationId") || "";
        metrics.reads++;
        const startedAt = performance.now();
        if (init.signal?.aborted) {
          metrics.aborted++;
          throw new DOMException("Aborted", "AbortError");
        }
        const actions = state.actionsByKey[keyOf(workspaceId, conversationId)] || [];
        const available = state.availableByWorkspace[workspaceId] || [];
        metrics.responses++;
        metrics.readLog.push({ workspaceId, conversationId, startedAt, endedAt: performance.now(), actions: actions.length, available: [...available] });
        return new Response(JSON.stringify({ ok: true, actions, available }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      };

      const controls = {};
      function Harness() {
        const [workspaceId, setWorkspaceId] = React.useState("ws-alpha");
        const [conversationId, setConversationId] = React.useState("conv-main");
        const [active, setActive] = React.useState(false);
        controls.setWorkspaceId = setWorkspaceId;
        controls.setConversationId = setConversationId;
        controls.setActive = setActive;
        const snapshot = useConnectedServiceConversation(workspaceId, conversationId, active);
        const signature = JSON.stringify(snapshot);
        const prevRef = React.useRef(null);
        React.useEffect(() => {
          if (signature !== prevRef.current) {
            prevRef.current = signature;
            metrics.visibleUpdates++;
            metrics.latestSnapshot = snapshot;
          }
        }, [signature, snapshot]);
        return React.createElement("div", {
          "data-testid": "cs-view",
          "data-available": snapshot.available.join(","),
          "data-actions": String(snapshot.actions.length),
          "data-last-target": snapshot.actions.at(-1)?.target || "",
        });
      }

      createRoot(document.getElementById("root")).render(React.createElement(Harness));
      window.__cs = {
        state,
        metrics,
        controls,
        setAvailable: (ws, available) => { state.availableByWorkspace[ws] = available; },
        setActions: (ws, conv, actions) => { state.actionsByKey[keyOf(ws, conv)] = actions; },
        resetCounters: () => {
          metrics.reads = 0;
          metrics.responses = 0;
          metrics.aborted = 0;
          metrics.readLog.length = 0;
          metrics.visibleUpdates = 0;
        },
      };
      window.__ready = true;
    `,
  })

  assert.ok(
    script.includes(JSON.stringify(path.join(CODEVALANCHE_TEST_REPO_ROOT, "app/studio/_components/useConnectedServiceConversation.ts"))),
    "bundle must compile the real useConnectedServiceConversation hook",
  )
  return openCodevalancheChromiumBundle(t, script, { fakeClock: options.fakeClock })
}

test("50 active turns + idle: avoids redundant connected-services read on turn start while detecting first agent action on completion", async (t) => {
  const { page, errors } = await mountConnectedServicesFixture(t, { fakeClock: true })

  // Initial mount read
  await page.clock.runFor(50)
  const initialReads = await page.evaluate(() => (window as any).__cs.metrics.reads)
  assert.equal(initialReads, 1, "initial mount reads once")

  await page.evaluate(() => (window as any).__cs.resetCounters())

  // Simulate 50 normal turns (~1.5s each: active false -> true -> false).
  // On turn 25, the agent performs its FIRST connected-service action during the 1.5s turn!
  let detectedOnTurn25 = false
  for (let i = 1; i <= 50; i++) {
    const readsBeforeStart = await page.evaluate(() => (window as any).__cs.metrics.reads)
    await page.evaluate(() => (window as any).__cs.controls.setActive(true))
    await page.clock.runFor(500)
    const readsAtStart = await page.evaluate(() => (window as any).__cs.metrics.reads)
    if (i === 1) {
      assert.equal(readsAtStart - readsBeforeStart, 0, "turn start must not issue a redundant immediate connected-services read")
    }
    if (i === 25) {
      await page.evaluate(() => {
        ;(window as any).__cs.setActions("ws-alpha", "conv-main", [{
          id: "act-1",
          service: "supabase",
          operation: "read",
          target: "Primary DB",
          outcome: "success",
          at: "2026-12-20T10:10:00.000Z",
        }])
      })
    }
    await page.clock.runFor(1000)
    await page.evaluate(() => (window as any).__cs.controls.setActive(false))
    await page.clock.runFor(50)
    if (i === 25) {
      detectedOnTurn25 = await page.evaluate(() => {
        const snap = (window as any).__cs.metrics.latestSnapshot
        return snap?.actions?.length === 1 && snap.actions[0].target === "Primary DB"
      })
    }
  }

  const activeCounts = await page.evaluate(() => ({
    reads: (window as any).__cs.metrics.reads,
    responses: (window as any).__cs.metrics.responses,
    aborted: (window as any).__cs.metrics.aborted,
    actions: (window as any).__cs.metrics.latestSnapshot?.actions?.length ?? 0,
  }))

  // Idle phase: 30s with no activity -> 0 reads
  await page.evaluate(() => (window as any).__cs.resetCounters())
  await page.clock.runFor(30_000)
  const idleReads = await page.evaluate(() => (window as any).__cs.metrics.reads)

  t.diagnostic(JSON.stringify({ activeCounts, detectedOnTurn25, idleReads }))
  assert.deepEqual(errors, [])
  assert.equal(detectedOnTurn25, true, "first agent action during a <5s turn must be detected on completion")
  assert.equal(activeCounts.actions, 1)
  assert.equal(activeCounts.reads, 50, `Expected 50 reads across 50 turns (0 on turn start, 1 on turn end), got ${activeCounts.reads}`)
  assert.equal(idleReads, 0, "idle conversation must emit 0 connected-services reads")
})

for (const mode of ["pending", "failed"] as const) {
  test(`turn start refreshes a ${mode} service read and a late old account cannot replace the new one`, async (t) => {
    const { page, errors } = await mountConnectedServicesFixture(t, { fakeClock: true })
    const view = page.getByTestId("cs-view")
    await page.clock.runFor(50)
    await page.evaluate((mode) => {
      const lab = (window as any).__cs
      const original = window.fetch
      lab.setAvailable("ws-alpha", ["supabase"])
      window.fetch = async (...args) => {
        window.fetch = original
        if (mode === "failed") return new Response("{}", { status: 503 })
        const old = await original(...args)
        await new Promise(resolve => { lab.releaseOld = resolve })
        return old
      }
      window.dispatchEvent(new Event("codevalanche-connected-services-changed"))
    }, mode)
    await page.clock.runFor(50)
    await page.evaluate(() => {
      const lab = (window as any).__cs
      lab.setAvailable("ws-alpha", ["vercel"])
      lab.controls.setActive(true)
    })
    await page.clock.runFor(50)
    const first = await view.getAttribute("data-available")
    await page.evaluate(() => (window as any).__cs.releaseOld?.())
    await page.clock.runFor(50)
    assert.deepEqual([first, await view.getAttribute("data-available")], ["vercel", "vercel"])
    assert.deepEqual(errors, [])
  })
}

test("preserves new connection detection, account switch, focus return, project switch, and long-run active 5s polling", async (t) => {
  const { page, errors } = await mountConnectedServicesFixture(t, { fakeClock: true })
  const view = page.getByTestId("cs-view")
  await page.clock.runFor(50)
  assert.equal(await view.getAttribute("data-available"), "")

  // 1. New connection via settings event while idle
  await page.evaluate(() => {
    ;(window as any).__cs.setAvailable("ws-alpha", ["supabase"])
    window.dispatchEvent(new Event("codevalanche-connected-services-changed"))
  })
  await page.clock.runFor(50)
  assert.equal(await view.getAttribute("data-available"), "supabase")

  // 2. Account switch / disconnect via settings event
  await page.evaluate(() => {
    ;(window as any).__cs.setAvailable("ws-alpha", ["vercel"])
    window.dispatchEvent(new Event("codevalanche-connected-services-changed"))
  })
  await page.clock.runFor(50)
  assert.equal(await view.getAttribute("data-available"), "vercel")

  // 3. Focus return (wake) while idle picks up external OAuth connection
  await page.clock.runFor(500)
  await page.evaluate(() => {
    ;(window as any).__cs.setAvailable("ws-alpha", ["supabase", "vercel"])
    window.dispatchEvent(new Event("focus"))
  })
  await page.clock.runFor(50)
  assert.equal(await view.getAttribute("data-available"), "supabase,vercel")

  // 4. First agent action during a >5s active run is detected by the 5s poll BEFORE turn ends
  await page.evaluate(() => {
    ;(window as any).__cs.controls.setActive(true)
    ;(window as any).__cs.setActions("ws-alpha", "conv-main", [{
      id: "act-live",
      service: "vercel",
      operation: "publish",
      target: "team/site",
      outcome: "success",
      at: "2026-12-20T10:15:00.000Z",
    }])
  })
  await page.clock.runFor(50)
  await page.clock.runFor(5100)
  await page.clock.runFor(50)
  assert.equal(await view.getAttribute("data-actions"), "1")
  assert.equal(await view.getAttribute("data-last-target"), "team/site")

  // 5. Focus return while active refreshes immediately
  await page.evaluate(() => {
    ;(window as any).__cs.setAvailable("ws-alpha", ["supabase"])
    window.dispatchEvent(new Event("focus"))
  })
  await page.clock.runFor(50)
  assert.equal(await view.getAttribute("data-available"), "supabase")

  // 6. Project switch immediately loads the new project and never leaks old project's actions
  await page.evaluate(() => {
    ;(window as any).__cs.controls.setActive(false)
    ;(window as any).__cs.controls.setWorkspaceId("ws-beta")
    ;(window as any).__cs.controls.setConversationId("conv-beta")
  })
  await page.clock.runFor(50)
  assert.equal(await view.getAttribute("data-available"), "vercel")
  assert.equal(await view.getAttribute("data-actions"), "0")
  assert.deepEqual(errors, [])
})
