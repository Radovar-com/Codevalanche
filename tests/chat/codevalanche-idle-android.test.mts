import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import ts from "typescript"
import * as presence from "../../app/studio/_components/codevalancheStudioAndroidPresence.ts"
import * as status from "../../lib/generated/contracts/workspace-routes/android-status.ts"
import * as demand from "../../lib/client-runtime/backgroundDemand.ts"

const settle = () => new Promise<void>(resolve => setImmediate(resolve))
const source = readFileSync(new URL("../../app/studio/_components/useCodevalancheStudioAndroidPresence.ts", import.meta.url), "utf8")
const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText

function fixture(agentRunning: boolean | undefined, first: Record<string, unknown> = {}) {
  const page = new EventTarget()
  const requests: (string | undefined)[] = []
  const updates: unknown[] = []
  const effects: (() => void | (() => void))[] = []
  const input = { workspaceId: "test", conversationId: "chat", agentRunning, onAgentAction() {} }
  let timer: { run: () => void; delay: number } | undefined
  let release: (() => void) | undefined
  let hold = false
  const mock = {
    ...presence, ...status, ...demand,
    useEffect(effect: () => void) { effects.push(effect) },
    useRef(current: unknown) { return { current } },
    useState(initial: unknown) { return [initial, (value: unknown) => updates.push(value)] },
    codevalancheRoutePath: () => "/test",
    async studioRequest(_: string, init: RequestInit) {
      const background = new Headers(init.headers).get("x-codevalanche-demand")
      requests.push(background ?? undefined)
      if (background) {
        if (hold) await new Promise<void>(resolve => { release = resolve })
        return { ok: false, status: 503, response: new Response(null, {
          status: 503, headers: { "x-codevalanche-demand": "background", "retry-after": "203" },
        }) }
      }
      return { ok: true, status: 200, body: { ok: true, status: {
        phase: "idle", mobileProject: false, agentSeq: 0, agentUsing: false, ...first,
      } } }
    },
  }
  const api: Record<string, Function> = {}
  Function("exports", "require", "window", "setTimeout", "clearTimeout", js)(
    api, () => mock, page, (run: () => void, delay: number) => { timer = { run, delay }; return 1 }, () => { timer = undefined },
  )
  api.useCodevalancheStudioAndroidPresence!(input)
  effects[0]!()
  const stop = effects[1]!()
  assert.ok(stop)
  return {
    requests, updates, stop,
    delay: () => timer?.delay,
    fire: async () => { assert.ok(timer); timer.run(); await settle() },
    focus: async () => { page.dispatchEvent(new Event("focus")); await settle() },
    hold() { hold = true },
    release() { release?.() },
    start: async () => { input.agentRunning = true; effects[0]!(); await settle() },
  }
}

test("only the confirmed idle Android timer can defer, preserving the view and immediate focus", async t => {
  const hook = fixture(false)
  t.after(hook.stop)
  await settle()
  const count = hook.updates.length
  assert.equal(hook.delay(), 60_000)
  await hook.fire()
  assert.deepEqual(hook.requests, [undefined, "background"])
  assert.equal(hook.delay(), 203_000)
  assert.equal(hook.updates.length, count)
  await hook.focus()
  assert.deepEqual(hook.requests, [undefined, "background", undefined])
  assert.equal(hook.delay(), 60_000)
})

test("an agent start overtakes a passive Android read and restores active cadence", async t => {
  const hook = fixture(false)
  t.after(hook.stop)
  await settle()
  hook.hold()
  await hook.fire()
  await hook.start()
  assert.deepEqual(hook.requests, [undefined, "background", undefined])
  hook.release()
  await settle()
  assert.equal(hook.delay(), 5_000)
  await hook.fire()
  assert.equal(hook.requests.at(-1), undefined)
})

test("mobile projects, unknown agent state and device activity always read in full", async () => {
  for (const [running, fields] of [[true, {}], [undefined, {}], [false, { mobileProject: true }],
    [false, { agentSeq: 1 }], [false, { agentUsing: true }], [false, { phase: "starting", step: "device" }]] as const) {
    const hook = fixture(running, fields)
    try {
      await settle()
      assert.equal(hook.delay(), 5_000)
      await hook.fire()
      assert.deepEqual(hook.requests, [undefined, undefined])
    } finally { hook.stop() }
  }
})
