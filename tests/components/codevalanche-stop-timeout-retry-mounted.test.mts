import assert from "node:assert/strict"
import test from "node:test"
import { CODEVALANCHE_STUDIO_MESSAGES_EN } from "../helpers/localizedTexts.mts"
import {
  buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, openCodevalancheChromiumBundle,
} from "../_helpers/codevalancheChromiumComponentBundle.mts"

const stopPath = "/api/codevalanche-desktop/agent/runs/run_a/cancel"

const bundle = () => buildCodevalancheChromiumBundle({
  stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB },
  entry: `
    import React, { useRef, useState } from "react";
    import { flushSync } from "react-dom";
    import { createRoot } from "react-dom/client";
    import { TooltipProvider } from "@/components/ui/tooltip";
    import { SonnerToastHost } from "@/app/_components/SonnerToastHost";
    import { CodevalancheStudioComposerEditorRow } from "@/app/studio/_components/CodevalancheStudioComposerEditorRowView";
    import { AgentChatComposerStopContext, createAgentChatAdmissionCancelLatch, createAgentChatStopRunActions } from "@/app/studio/_components/containers/agentChatStopRunActions";
    import { createStudioActiveRunRegistry } from "@/app/studio/_components/containers/useStudioRunController";
    import { buildCodevalancheAgentStudioProjection } from "@/lib/agent/codevalancheAgentStudioProjection";
    import { createEmptyCodevalancheChatKernelState as createEmptyCodevalancheAgentRunState } from "@/lib/agent/codevalancheAgentRunStateHelpers";

    const context = { workspaceId: "project", conversationId: "thread", conversationKey: "project:thread" };
    const scope = { ...context, visitGeneration: 1 };
    const workspace = { id: context.workspaceId, conversationId: context.conversationId, rootRef: "local:D:/synthetic" };
    const running = runId => ({ ...createEmptyCodevalancheAgentRunState(), runId, workspace, status: "running" });
    const first = new AbortController();
    const successor = new AbortController();
    const registry = createStudioActiveRunRegistry();
    registry.register(context, { kind: "exclusive", controller: first });
    registry.setServerRunId(context.conversationKey, "run_a");
    const latch = { current: createAgentChatAdmissionCancelLatch() };
    const noop = () => {};
    const requests = [], stacks = [], deadlines = [], queueReads = [], resultReads = [];
    let releaseCancel, queueSettled = false, applies = 0, failures = 0, redirects = 0;
    const nativeDeadline = AbortSignal.timeout.bind(AbortSignal);
    AbortSignal.timeout = ms => {
      if (ms !== 8_000) return nativeDeadline(ms);
      const controller = new AbortController();
      deadlines.push(controller);
      return controller.signal;
    };
    window.fetch = async (target, init = {}) => {
      const path = new URL(target, location.href).pathname;
      if (path.endsWith("/events")) {
        resultReads.push([requests.length, path, init.method, init.body ?? null]);
        return Response.json({ ok: true, requestId: "read", runId: "run_a", state: running("run_a"), events: [] });
      }
      if (path.endsWith("/cancel")) {
        stacks.push(new Error().stack);
        requests.push({ path, method: init.method, body: JSON.parse(init.body) });
        if (requests.length <= 2) {
          return new Promise((resolve, reject) => {
            init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true });
          });
        }
        return new Promise(resolve => { releaseCancel = resolve; });
      }
      if (path.endsWith("/prompt-queue") && (!init.method || init.method === "GET")) {
        return new Promise((resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(init.signal.reason), { once: true });
          queueReads.push(() => {
            queueSettled = true;
            resolve(Response.json({ ok: true, snapshot: { dispatchPaused: true, dispatchPauseReason: "stopped" } }));
          });
        });
      }
      if (path.endsWith("/settings")) return Response.json({ ok: true, settings: {} });
      throw Error("Unexpected request: " + init.method + " " + path);
    };

    function Fixture() {
      const [projection, setProjection] = useState(() => buildCodevalancheAgentStudioProjection({ state: running("run_a") }));
      const projectionRef = useRef(projection);
      const [active, setActive] = useState(true);
      const inputRef = useRef(null);
      const show = value => { projectionRef.current = value; setProjection(value); };
      const { handleStopAgentRun } = createAgentChatStopRunActions({
        captureGoalScope: () => scope, isGoalScopeCurrent: candidate => candidate === scope,
        getActiveRunContext: () => context, input: { setError: () => { failures++; } }, activeStudioRunRegistry: registry,
        activeConversationKey: context.conversationKey, desktopAgentProjection: projection,
        readDesktopAgentProjection: () => projectionRef.current, setDesktopAgentProjection: show,
        dispatchChatActionForConversation: (key, action) => {
          if (key === context.conversationKey && action.type === "chat/setRunning" && !action.isRunning) {
            applies++; setActive(false);
          }
        },
        router: { refresh: noop }, admissionCancelLatchRef: latch,
      });
      window.__timeoutStop = {
        status: () => ({ requests, stacks, failures, redirects, resultReads, queueReads: queueReads.length, queueSettled, applies,
          activeRun: projectionRef.current.runId, firstAborted: first.signal.aborted, successorAborted: successor.signal.aborted }),
        throwOnRead: () => {
          Object.defineProperty(inputRef.current, "value", { configurable: true, get() { throw Error("synthetic read failure"); } });
        },
        expire: index => deadlines[index].abort(new DOMException("Deadline expired", "TimeoutError")),
        finishQueue: () => queueReads.splice(0).forEach(finish => finish()),
        acknowledge: () => releaseCancel(Response.json({
          requestId: requests[0].body.id, ok: true, runId: "run_a", stoppedRunId: "run_a",
          state: { ...running("run_a"), status: "cancelled" },
          queuePause: { attempted: true, paused: true, error: null },
        })),
        replace: () => flushSync(() => {
          registry.unregister(context, first);
          registry.register(context, { kind: "exclusive", controller: successor });
          registry.setServerRunId(context.conversationKey, "run_b");
          show(buildCodevalancheAgentStudioProjection({ state: running("run_b") }));
        }),
      };
      return <TooltipProvider>
        <SonnerToastHost />
        <AgentChatComposerStopContext.Provider value={handleStopAgentRun}>
          <form onSubmit={event => event.preventDefault()}>
            <CodevalancheStudioComposerEditorRow
              input={{ selectedWorkspace: { id: "project" }, agentPrompt: "", onChangeAgentPrompt: noop,
                chatInputRef: inputRef, isRunningAgent: active, isSubmittingPrompt: false, onStopAgentRun: noop,
                followUpCapability: { effectiveBehavior: "steer", steerSupported: true } }}
              stopOrRedirect={() => { redirects++; }} canQueuePrompt={false} canSubmitPrompt={false} composerReadOnlyReason={null}
              composerTextareaDisabled={false} followUpNotice={null} isNewConversationDraft={false}
              slashCommandMenuOpen={false} slashMenuCommands={[]} handleComposerKeyDown={noop}
              handlePasteAttachment={noop} setSlashCommandTriggerFromTextarea={noop} syncAgentPromptFromTextarea={noop} />
          </form>
        </AgentChatComposerStopContext.Provider>
      </TooltipProvider>;
    }
    createRoot(document.getElementById("root")).render(<Fixture />);
    window.__ready = true;
  `,
})
let compiled: Promise<string> | undefined

const directStop = /at requestCodevalancheRoute\b[^\n]*\n\s*at handleStopAgentRun\b[^\n]*\n\s*at (?:processDispatchQueue|executeDispatch)\b/u

test("Stop refuses a failed redirect check without sending either command", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await (compiled ??= bundle()), { origin: "https://codevalanche-component.test" })
  const stop = page.getByRole("button", { name: "Stop generating", exact: true })
  await stop.waitFor()
  await page.evaluate(() => (window as any).__timeoutStop.throwOnRead())
  await stop.press("Enter")
  const state = await page.evaluate(() => (window as any).__timeoutStop.status())
  assert.equal(state.failures, 1)
  assert.equal(state.requests.length, 0)
  assert.equal(state.redirects, 0)
  assert.equal(state.firstAborted, false)
  assert.deepEqual(errors, [])
})

for (const changeOwner of [false, true]) {
  test("pointer Stop " + (changeOwner ? "keeps the previous run across a redraw" : "reaches the protocol directly"), async t => {
    const { page, errors } = await openCodevalancheChromiumBundle(t, await (compiled ??= bundle()), { origin: "https://codevalanche-component.test" })
    const stop = page.getByRole("button", { name: "Stop generating", exact: true })
    await stop.hover()
    await page.mouse.down()
    const pressedBy = await page.evaluate(() => Date.now())
    if (changeOwner) await page.evaluate(() => (window as any).__timeoutStop.replace())
    await page.mouse.up()
    await page.waitForFunction(() => (window as any).__timeoutStop.status().requests.length > 0, undefined, { timeout: 2_500 })
    const state = await page.evaluate(() => (window as any).__timeoutStop.status())
    assert.equal(state.requests.length, 1)
    assert.equal(state.requests[0].path, stopPath)
    assert.equal(state.requests[0].method, "POST")
    assert.ok(Date.parse(state.requests[0].body.pressedAt) <= pressedBy)
    assert.equal(state.activeRun, changeOwner ? "run_b" : "run_a")
    assert.equal(state.successorAborted, false)
    assert.equal(state.applies, 0)
    t.diagnostic(state.stacks[0])
    if (!changeOwner) {
      assert.equal(state.stacks[0].match(/at handleStopAgentRun\b/gu)?.length, 1)
      assert.match(state.stacks[0], directStop)
    }
    assert.deepEqual(errors, [])
  })
}

for (const successorArrives of [false, true]) {
  test("Stop shows a retry before the queue replies " + (successorArrives ? "and leaves a successor alone" : "and reuses the original intent"), async t => {
    const { page, errors } = await openCodevalancheChromiumBundle(t, await (compiled ??= bundle()), { origin: "https://codevalanche-component.test" })
    const read = () => page.evaluate(() => (window as any).__timeoutStop.status())
    const hasRequests = (count: number) => page.waitForFunction(
      count => (window as any).__timeoutStop.status().requests.length === count, count, { timeout: 2_500 },
    )
    const expire = (index: number) => page.evaluate(index => (window as any).__timeoutStop.expire(index), index)
    const stop = page.getByRole("button", { name: "Stop generating", exact: true })
    await stop.press("Enter")
    await hasRequests(1)
    await expire(0)
    await hasRequests(2)
    await expire(1)
    await page.waitForFunction(() => (window as any).__timeoutStop.status().queueReads === 1, undefined, { timeout: 2_500 })

    const before = await read()
    t.diagnostic(before.stacks[0])
    assert.equal(before.stacks[0].match(/at handleStopAgentRun\b/gu)?.length, 1)
    assert.match(before.stacks[0], directStop)
    assert.deepEqual(before.resultReads, [[2, "/api/codevalanche-desktop/agent/runs/run_a/events", "GET", null]])
    assert.equal(before.queueSettled, false)
    assert.equal(before.firstAborted, false)
    assert.equal(before.applies, 0)
    assert.equal(before.requests[0].path, stopPath)
    assert.equal(before.requests[0].method, "POST")
    assert.equal(before.requests[0].body.reason, "user")
    assert.ok(before.requests[0].body.id)
    assert.ok(before.requests[0].body.pressedAt)
    assert.deepEqual(before.requests[1], before.requests[0], "the automatic timeout retry keeps the original press")

    const reason = CODEVALANCHE_STUDIO_MESSAGES_EN["studio.core.agentBackgroundWorkStoppedUnconfirmed"]
    await page.getByText(String(reason), { exact: true }).waitFor({ timeout: 2_500 })
    const tryAgain = page.getByRole("button", { name: "Try again", exact: true })
    if (successorArrives) await page.evaluate(() => (window as any).__timeoutStop.replace())
    await tryAgain.press("Enter")
    if (successorArrives) {
      const later = await read()
      assert.equal(later.requests.length, 2)
      assert.equal(later.activeRun, "run_b")
      assert.equal(later.successorAborted, false)
      assert.equal(later.applies, 0)
    } else {
      await hasRequests(3)
      const retried = await read()
      assert.equal(retried.queueSettled, false, "Retry is actionable before the queue read resolves")
      assert.deepEqual(retried.requests[2], before.requests[0], "manual Retry uses the same run, id and press")
      await page.evaluate(() => (window as any).__timeoutStop.acknowledge())
      await page.waitForFunction(() => (window as any).__timeoutStop.status().firstAborted, undefined, { timeout: 2_500 })
      assert.equal((await read()).applies, 1)
    }
    assert.deepEqual((await read()).resultReads, before.resultReads)
    await page.evaluate(() => (window as any).__timeoutStop.finishQueue())
    assert.deepEqual(errors, [])
  })
}
