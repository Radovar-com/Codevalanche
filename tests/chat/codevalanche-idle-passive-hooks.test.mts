import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import test from "node:test"
import ts from "typescript"
import * as automations from "../../app/studio/_components/codevalancheStudioAutomationsData.ts"
import * as power from "../../lib/desktop/codevalancheDesktopPowerSources.ts"
import * as routes from "../../lib/generated/contracts/workspace-routes/index.ts"

const settle = () => new Promise<void>(resolve => setImmediate(resolve))
const deferred = () => Response.json({
  ok: false, error: "native_route_unavailable", reason: "background_deferred",
}, { status: 503, headers: { "retry-after": "274", "x-codevalanche-demand": "background" } })

/** Exercise the production effect and scheduler with a fake DOM and one controllable timer. */
function harness(file: string, imports: Record<string, unknown>, invoke: (api: Record<string, Function>) => void) {
  const url = new URL("../../app/studio/_components/" + file, import.meta.url)
  const relative = createRequire(url)
  const source = ts.transpileModule(readFileSync(url, "utf8"), {
    fileName: file,
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  }).outputText
  let pending: { callback: () => void; ms: number } | null = null
  let notify: (() => void) | undefined
  const page = Object.assign(new EventTarget(), {
    setTimeout(callback: () => void, ms: number) {
      assert.equal(pending, null)
      pending = { callback, ms }
      return 1
    },
    clearTimeout() { pending = null },
  })
  const updates: unknown[] = []
  const availability: boolean[] = []
  const effects: (() => (() => void) | void)[] = []
  const direct = (read: () => unknown) => read()
  const dependencies: Record<string, unknown> = {
    react: {
      createContext: () => ({}), useCallback: (callback: unknown) => callback, useMemo: direct,
      useRef: (current: unknown) => ({ current }), useEffect: (effect: () => () => void) => effects.push(effect),
      useState: (initial: unknown) => [initial, (value: unknown) => updates.push(value)],
    },
    "react/jsx-runtime": { jsx: () => null },
    "@/lib/desktop/notifications/stateNotificationClient": {
      getStateNotificationClient: () => ({
        healthy: () => false,
        reportRead: (_: string, ok: boolean) => availability.push(ok),
        subscribe: (_: string, onChange: () => void) => { notify = onChange; return () => {} },
      }),
      observeWithStateNotifications: (_: string, onChange: () => void, poll: () => () => void) => {
        notify = onChange
        return poll()
      },
    },
    "@/lib/ui/codevalancheStudioBackgroundReads": { runAfterCodevalancheStudioBootAdmission: direct, runCodevalancheStudioBackgroundRead: direct },
    "../../../lib/generated/contracts/workspace-routes/index.ts": routes,
    ...imports,
  }
  const api: Record<string, Function> = {}
  const load = (id: string) => dependencies[id] ?? (id.endsWith("/backgroundDemand.ts") ? relative(id) : {})
  Function("exports", "require", "window", "document", source)(api, load, page, Object.assign(new EventTarget(), { visibilityState: "visible" }))
  invoke(api)
  // The approval watcher keeps its cleanup in a separate effect.
  const stop = effects[0]!() ?? effects[1]!()
  assert.ok(stop)
  return {
    stop, updates, availability,
    change: async () => { notify?.(); await settle() },
    delay: () => pending?.ms,
    async fire() {
      const current = pending
      assert.ok(current)
      pending = null
      current.callback()
      await settle()
    },
  }
}

test("idle power polling defers, a change interrupts the wait and active claims still poll in full", async t => {
  const requests: (string | null)[] = []
  let active = false
  t.mock.method(globalThis, "fetch", async (_: unknown, init?: RequestInit) => {
    requests.push(new Headers(init?.headers).get("x-codevalanche-demand"))
    if (requests.length === 2) return deferred()
    return Response.json({ ok: true, health: { schedulerAlive: true, lastTickAt: null, lastTickFired: 0, lastTickSkipped: 0,
      runningCount: active ? 1 : 0, runningRunIds: active ? ["live"] : [] } })
  })
  const hook = harness("useCodevalancheStudioAutomationPowerActivity.ts", {
    "@/lib/desktop/codevalancheDesktopPowerSources": power,
    "./useCodevalancheDesktopPowerActivity": { useCodevalancheDesktopPowerActivities: () => {} },
    "./codevalancheStudioAutomationsData": {
      ...automations, fetchCodevalancheStudioAutomations: async () => ({ ok: true, items: [{ running: true, runningRunId: "live" }] }),
    },
  }, api => api.useCodevalancheStudioAutomationPowerActivity!(["workspace"]))
  t.after(hook.stop)
  await settle()
  const initial = hook.updates.length
  assert.equal(hook.delay(), 30_000)
  await hook.fire()
  assert.deepEqual(requests, [null, "background"])
  assert.equal(hook.delay(), 274_000)
  assert.equal(hook.updates.length, initial)
  assert.deepEqual(hook.availability, [true])
  active = true
  await hook.change()
  assert.equal(hook.delay(), 5_000)
  await hook.fire()
  assert.deepEqual(requests, [null, "background", null, null])
})

test("deferred badge reads keep the badge and notification health until an actual change", async t => {
  const requests: (string | null)[] = []
  let poll: () => Promise<void>
  const hook = harness("CodevalancheAppIconBadge.tsx", {
    "@/lib/ui/browserTimer": { startCompletionScheduledBrowserPoll: (fn: typeof poll) => { poll = fn; void poll(); return () => {} } },
    "@/lib/ui/codevalancheWakeSignal": { subscribeToCodevalancheWake: () => () => {} },
    "./codevalancheConversationChanges.ts": { observeConversationChangesAcrossWindows: () => () => {} },
    "./codevalancheStudioActivityReplies.ts": { readUnreadNotifications: (reply: Response) => reply.ok ? reply.json() : null },
    "@/lib/client-runtime/codevalancheRouteRequest": { requestCodevalancheRoute: async (_: string, init?: RequestInit) => {
      requests.push(new Headers(init?.headers).get("x-codevalanche-demand"))
      return requests.length === 2 ? deferred() : Response.json({ items: [{ title: "first" }], unreadCount: 1 })
    } },
  }, api => api.CodevalancheAppIconBadgeProvider!({}))
  t.after(hook.stop)
  await settle()
  const initial = hook.updates.length
  assert.equal(initial, 2)
  await poll!()
  assert.deepEqual(requests, [null, "background"])
  assert.equal(hook.updates.length, initial)
  assert.deepEqual(hook.availability, [true])
  await poll!()
  assert.equal(requests.length, 2)
  await hook.change()
  assert.deepEqual(requests, [null, "background", null])
})

test("human approvals still read on change and retain the full fallback when notifications fail", async t => {
  let connected = true
  let required!: () => boolean
  let refresh!: (signal: AbortSignal, cause: "change" | "quiet") => Promise<void>
  const requests: string[] = []
  const get = (kind: string) => async (workspace: string, signal: AbortSignal, ...extra: unknown[]) => {
    assert.ok(signal instanceof AbortSignal)
    assert.deepEqual(extra, [])
    requests.push(kind + "/" + workspace)
    return {}
  }
  const hook = harness("useCodevalancheStudioOwnerApprovals.ts", {
    "../../../lib/desktop/notifications/stateNotificationClient.ts": {
      getStateNotificationClient: () => ({ healthy: () => connected, reportRead: () => {} }),
    },
    "../../../lib/desktop/notifications/observeStateWithQuietFallback.ts": {
      observeStateWithQuietFallback: (name: string, read: typeof refresh, delay: number, fallback: typeof required) => {
        assert.equal(name, "approvals")
        assert.equal(delay, 15_000)
        required = fallback
        refresh = read
        return { release: () => {} }
      },
    },
    "./codevalancheStudioOwnerApprovalsModel.ts": {
      fetchCodevalancheStudioOwnerApprovals: get("approval"), mergeCodevalancheStudioOwnerCopy: () => null,
    },
    "./codevalancheStudioWakeGaveUpCardModel.ts": { fetchCodevalancheStudioOwnerCards: get("card") },
  }, api => api.useCodevalancheStudioWatchOwnerApprovals!(["w", "w"]))
  t.after(hook.stop)
  await settle()
  assert.deepEqual(requests.splice(0), ["approval/w", "card/w"])
  assert.equal(required(), false)
  const signal = new AbortController().signal
  await refresh(signal, "change")
  assert.deepEqual(requests.splice(0), ["approval/w", "card/w"])
  connected = false
  assert.equal(required(), true)
  await refresh(signal, "quiet")
  assert.deepEqual(requests, ["approval/w", "card/w"])
})
