import assert from "node:assert/strict"
import { registerHooks } from "node:module"
import test, { before } from "node:test"
import { setImmediate } from "node:timers/promises"

const source = "../../app/studio/_components/useCodevalancheStudioClaudeSettingsTrust.ts"
const hookUrl = new URL(source, import.meta.url).href

type HookState = { values: unknown[]; nextState: number; renderEffects: Array<() => void | (() => void)>; renderRef?: { current: unknown } }
let hooks: HookState

// Render the production hook with the state, ref, and effect lifetime it needs.
// Resolve only its React import here. The route client and abort signals are real.
export function useState(initial: unknown) {
  const instance = hooks
  const index = instance.nextState++
  if (!(index in instance.values)) instance.values[index] = initial
  return [instance.values[index], (value: unknown) => { instance.values[index] = value }]
}
export function useRef(initial: unknown) { return hooks.renderRef ??= { current: initial } }
export function useEffect(effect: HookState["renderEffects"][number]) { hooks.renderEffects.push(effect) }
export function useCallback<T>(callback: T) { return callback }

let useCodevalancheStudioClaudeSettingsTrust: typeof import("../../app/studio/_components/useCodevalancheStudioClaudeSettingsTrust.ts").useCodevalancheStudioClaudeSettingsTrust
before(async () => {
  const resolver = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === "react" && context.parentURL === hookUrl) return { url: import.meta.url, shortCircuit: true }
      return next(specifier, context)
    },
  })
  try {
    const module = await import(source)
    useCodevalancheStudioClaudeSettingsTrust = module.useCodevalancheStudioClaudeSettingsTrust
  } finally { resolver.deregister() }
})

function mountTrust() {
  const instance: HookState = { values: [], nextState: 0, renderEffects: [] }
  function render() {
    hooks = instance
    instance.nextState = 0
    instance.renderEffects = []
    return useCodevalancheStudioClaudeSettingsTrust("project + fixture", true)
  }
  const initial = render()
  const cleanup = instance.renderEffects.map(effect => effect())
  return { render, change: initial.change, close: () => { for (const effect of cleanup) effect?.() } }
}

const path = "/api/codevalanche/workspaces/project%20%2B%20fixture/claude-settings-trust"
const deadlineMs = 35_000
const trustResponse = (state: "trusted" | "declined") => Response.json({ ok: true, state })

function withoutAnswer(signal: AbortSignal | null | undefined): Promise<Response> {
  return new Promise((_resolve, reject) => {
    if (signal?.aborted) reject(signal.reason)
    else signal?.addEventListener("abort", () => reject(signal.reason), { once: true })
  })
}

test("trust save times out, shows its existing error, and accepts one explicit retry", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const writes: RequestInit[] = []
  t.mock.method(globalThis, "fetch", (url: string, init?: RequestInit) => {
    assert.equal(url, path)
    if (init?.method !== "PUT") return Promise.resolve(trustResponse("declined"))
    writes.push(init)
    return writes.length === 1 ? withoutAnswer(init.signal) : Promise.resolve(trustResponse("trusted"))
  })

  const trust = mountTrust()
  t.after(trust.close)
  await setImmediate()
  assert.equal(trust.render().trusted, false)
  const first = trust.change(true)
  await trust.change(true)
  assert.equal(writes.length, 1, "a repeated click while saving must not send another write")
  t.mock.timers.tick(deadlineMs - 1)
  assert.equal(Boolean(writes[0].signal?.aborted), false)
  t.mock.timers.tick(1)
  assert.equal(writes[0].signal?.reason?.code, "native_request_timeout", "the first write must be cancelled at its deadline")
  await first
  assert.equal(trust.render().failed, "studio.controls.projectMenu.trustClaudeSettingsFailed")
  assert.equal(trust.render().trusted, false)
  assert.equal(writes.length, 1, "the timeout must not replay the write")

  await trust.change(true)
  assert.equal(writes.length, 2)
  assert.deepEqual(writes.map(write => JSON.parse(String(write.body))), [{ trusted: true }, { trusted: true }])
  assert.equal(trust.render().trusted, true)
  assert.equal(trust.render().failed, null)
})

test("trust read is cancelled at its deadline or when its owner closes earlier", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const reads: Array<AbortSignal | null | undefined> = []
  t.mock.method(globalThis, "fetch", (url: string, init?: RequestInit) => {
    assert.equal(url, path)
    reads.push(init?.signal)
    return withoutAnswer(init?.signal)
  })

  const first = mountTrust()
  t.after(first.close)
  t.mock.timers.tick(deadlineMs - 1)
  assert.equal(reads[0]?.aborted, false)
  t.mock.timers.tick(1)
  assert.equal(reads[0]?.reason?.code, "native_request_timeout")
  assert.equal(first.render().trusted, null)
  assert.equal(reads.length, 1)

  const second = mountTrust()
  second.close()
  assert.equal(reads[1]?.reason?.name, "AbortError")
  assert.equal(reads.length, 2)
})
