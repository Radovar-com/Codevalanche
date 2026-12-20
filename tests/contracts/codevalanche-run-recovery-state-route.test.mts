import assert from "node:assert/strict"
import test from "node:test"
import { agentMessageRoutes } from "../../lib/generated/contracts/agent-message/index.ts"
import { createHookHost, loadWholeModule } from "../_helpers/repair-r13/searchReplaceHookHarness.mts"

type Element = { props: { part?: { kind: string; choices: string[] }; children?: unknown } }
const element = (_type: unknown, props: Element["props"]) => ({ props })
function recoveryChoices(node: unknown): string[] | undefined {
  if (Array.isArray(node)) {
    for (const child of node) {
      const choices = recoveryChoices(child)
      if (choices !== undefined) return choices
    }
    return undefined
  }
  const props = (node as Element | null)?.props
  return props?.part?.kind === "recovery" ? props.part.choices : props ? recoveryChoices(props.children) : undefined
}

test("the interrupted timeline reads choices through the generated GET and ignores a late refusal", async t => {
  const descriptor = agentMessageRoutes["runs.recoveryState"]
  const routeA = "old +ş"
  const routeB = "next +ș"
  assert.equal(descriptor.method, "GET")
  assert.equal(descriptor.path(routeB), "/api/codevalanche-desktop/agent/runs/next%20%2B%C8%99/recover")
  assert.equal(agentMessageRoutes["runs.recover"].method, "POST")
  const redirection = (runId: string) => descriptor.path(runId).replace(/\/recover$/u, "/recovery-authority-fixture")

  const host = createHookHost()
  t.after(() => host.dispose())
  const polls: { read: () => Promise<void>; everyMs: number; stopped: boolean }[] = []
  const neighborModules = Object.fromEntries([
    "./CodevalancheVercelCards.tsx",
    "./CodevalancheResponseTimelineBrowserConsentRow",
    "./CodevalancheResponseTimelineRecoveryRows",
    "./CodevalancheResponseTimelineProviderQuestionRow",
    "./CodevalancheStudioElicitationCard",
    "./CodevalancheAgentRunSteps",
    "./CodevalancheResponseTimelineRunRows",
  ].map(id => [id, {}]))
  const { CodevalancheResponseTimeline } = loadWholeModule("app/studio/_components/CodevalancheResponseTimeline.tsx", {
    ...neighborModules,
    react: host.react,
    "react/jsx-runtime": { jsx: element, jsxs: element },
    "react-dom": { createPortal: () => assert.fail("recovery stays inline") },
    "./containers/agentChatBlockingSlot": { useAgentChatBlockingSlot: () => ({ slot: null }) },
    "./AgentWorkingMark.tsx": { readAgentRunOwnProviderDriverId: () => null, useLatchedAgentRunProviderDriverId: () => null },
    "./codevalancheStudioBrowserConsentWatch": { useCodevalancheStudioBrowserConsentRequests: () => [] },
    "./codevalancheResponseTimelineModel": {
      isCodevalancheConversationRunLive: () => false,
      selectCodevalancheBrowserConsentsForConversation: () => [],
      buildCodevalancheResponseTimelineParts: ({ projection }: { projection: { runId: string } }) =>
        [{ id: projection.runId, kind: "recovery", choices: ["continue", "stop"] }],
    },
    "@/lib/generated/contracts/agent-message/index.ts": {
      agentMessageRoutes: { ...agentMessageRoutes, "runs.recoveryState": { ...descriptor, path: redirection } },
    },
    "@/lib/ui/browserTimer": {
      startVisibleCompletionScheduledBrowserPoll(read: () => Promise<void>, everyMs: number) {
        const poll = { read, everyMs, stopped: false }
        polls.push(poll)
        void read()
        return () => { poll.stopped = true }
      },
    },
  }) as typeof import("../../app/studio/_components/CodevalancheResponseTimeline.tsx")

  const old = Promise.withResolvers<Response>()
  const requests: { input: string; method: string | undefined; cache: RequestCache | undefined }[] = []
  const deadlines: (number | undefined)[] = []
  t.mock.method(globalThis, "setTimeout", (_callback: () => void, ms?: number) => {
    deadlines.push(ms)
    return { unref() {} }
  })
  let refused = false
  t.mock.method(globalThis, "fetch", async (input: string, init?: RequestInit) => {
    requests.push({ input, method: init?.method, cache: init?.cache })
    if (input === redirection(routeA)) return old.promise
    if (input !== redirection(routeB)) return Response.json({ ok: false }, { status: 404 })
    return refused ? new Response(null, { status: 403 }) : Response.json({ ok: true, choices: ["verify"] })
  })
  type Props = Parameters<typeof CodevalancheResponseTimeline>[0]
  const render = (runId: string, conversationId: string) => host.render(() => CodevalancheResponseTimeline({
    workspaceId: "workspace",
    conversationId,
    projection: { status: "interrupted", nativeRunStatus: "interrupted", nativeSnapshotSeq: 4, runId },
    liveStepsRunId: null,
    onRecoverDesktopAgentRun: () => assert.fail("a read cannot submit a recovery decision"),
  } as Props))

  assert.deepEqual(recoveryChoices(render(routeA, "first")), [])
  assert.deepEqual(recoveryChoices(render(routeB, "second")), [])
  assert.deepEqual(requests.map(request => request.input), [redirection(routeA), redirection(routeB)])
  assert.deepEqual(requests.map(({ method, cache }) => ({ method, cache })),
    [{ method: "GET", cache: "no-store" }, { method: "GET", cache: "no-store" }])
  assert.deepEqual(deadlines, [60_000, 60_000])
  assert.deepEqual(polls.map(({ everyMs, stopped }) => ({ everyMs, stopped })),
    [{ everyMs: 5_000, stopped: true }, { everyMs: 5_000, stopped: false }])
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.deepEqual(recoveryChoices(render(routeB, "second")), ["verify"])

  old.resolve(new Response(null, { status: 403 }))
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.deepEqual(recoveryChoices(render(routeB, "second")), ["verify"], "an older 403 cannot clear a different run's choices")

  refused = true
  await polls[1].read()
  assert.deepEqual(recoveryChoices(render(routeB, "second")), [])
  assert.deepEqual(requests.map(({ method }) => method), ["GET", "GET", "GET"])
})
