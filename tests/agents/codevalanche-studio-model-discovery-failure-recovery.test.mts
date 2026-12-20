import assert from "node:assert/strict"
import test from "node:test"

import {
  STUDIO_CHAT_MODEL_DISCOVERY_RECOVERY_BACKOFF_MS,
  createStudioChatModelDiscovery,
  readStudioChatModelDiscoveryCache,
} from "../../app/studio/_components/containers/studioChatModelDiscovery.ts"
import type { CodevalancheDesktopModelClientResult } from "../../lib/desktop/codevalancheDesktopModelPickerClient.ts"

/**
 * A single non-OK answer from the models route (the owner saw two 401s 13 ms
 * apart on 2026-09-10T20:18:42) used to dispatch `models: []` over the list the
 * picker was already showing, with no retry armed - the composer lost every
 * model for the rest of the session. A transport failure must never empty a
 * populated picker; it keeps the last good list, marks it degraded, and retries
 * with a bounded backoff.
 */

function liveResult(models: string[]): CodevalancheDesktopModelClientResult {
  return {
    status: "live",
    error: null,
    response: {
      source: "live",
      degraded: false,
      fallbackReason: null,
      defaultModelId: models[0] ?? "",
      models: models.map((id) => ({ id, label: id, provider: "codex" } as never)),
      selectedModelChoice: null,
      connections: [],
      revalidating: false,
    },
  }
}

/** Exactly what `fetchCodevalancheDesktopModels` returns for `!res.ok`. */
function nonOkResult(status: number): CodevalancheDesktopModelClientResult {
  return {
    status: "fallback",
    error: `Non-ok response: ${status}`,
    response: {
      source: "fallback",
      degraded: true,
      fallbackReason: "live_discovery_failed",
      defaultModelId: "",
      models: [],
      selectedModelChoice: null,
      connections: [],
    },
  }
}

/** An authoritative answer that legitimately carries no model. */
function emptyAuthoritativeResult(): CodevalancheDesktopModelClientResult {
  return {
    status: "fallback",
    error: null,
    response: {
      source: "fallback",
      degraded: false,
      fallbackReason: "empty_live_discovery",
      defaultModelId: "",
      models: [],
      selectedModelChoice: null,
      connections: [],
      revalidating: false,
    },
  }
}

type Dispatched = { type: string; models?: Array<{ id: string }>; status?: string; fallbackReason?: unknown }

function harness(results: Array<CodevalancheDesktopModelClientResult | Error>) {
  const dispatched: Dispatched[] = []
  const scheduled: Array<{ run: () => void; delayMs: number; cancelled: boolean }> = []
  let fetches = 0
  let observeRetry: ((effect: string | undefined) => void) | undefined
  const discovery = createStudioChatModelDiscovery({
    dispatch: (action) => {
      dispatched.push(action as never)
      if (action.type === "chat/setModelDiscovery") observeRetry?.(action.status)
    },
    readDesktopMode: () => ({ enabled: true }),
    fetchDesktopModels: async () => {
      const next = results[Math.min(fetches, results.length - 1)]!
      fetches += 1
      if (next instanceof Error) throw next
      return next
    },
    fetchCodevalancheModels: async () => { throw new Error("web path must not run") },
    fetchDesktopRuntimeModels: async () => [],
    mergeModelsWithDesktopRuntimeModels: (base) => base,
    scheduleRevalidationPoll: (run, delayMs) => {
      const entry = { run, delayMs, cancelled: false }
      scheduled.push(entry)
      observeRetry?.("scheduled")
      return () => { entry.cancelled = true }
    },
  })
  return {
    discovery,
    dispatched,
    scheduled,
    runRetry(index: number, until: "scheduled" | "mixed" | "live") {
      const previousFetches = fetches
      return new Promise<void>((resolve) => {
        observeRetry = (effect) => {
          // A synchronous cache replay precedes the new request.
          if (fetches > previousFetches && effect === until) {
            observeRetry = undefined
            resolve()
          }
        }
        scheduled[index]!.run()
      })
    },
    fetches: () => fetches,
    painted: () => dispatched.filter((a) => a.type === "chat/setModelDiscovery"),
  }
}

test("an authoritative empty answer retires memory and replay before a later transport failure", async () => {
  const storage = new Map<string, string>()
  const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage")
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  } })
  try {
    const h = harness([liveResult(["codex:removed-model"]), emptyAuthoritativeResult(), nonOkResult(503)])
    await h.discovery.loadCodevalancheChatModels()
    assert.ok(readStudioChatModelDiscoveryCache(true))
    await h.discovery.loadCodevalancheChatModels()
    assert.equal(readStudioChatModelDiscoveryCache(true), null, "remount cannot replay a withdrawn authority")
    const afterWithdrawal = h.dispatched.length
    await h.discovery.loadCodevalancheChatModels()
    assert.ok(h.dispatched.slice(afterWithdrawal).every(action => !action.models?.some(model => model.id === "codex:removed-model")))
  } finally {
    if (previous) Object.defineProperty(globalThis, "localStorage", previous)
    else Reflect.deleteProperty(globalThis, "localStorage")
  }
})

test("an empty still-loading provider answer keeps resilience until it settles", async () => {
  const pending = emptyAuthoritativeResult()
  const h = harness([liveResult(["codex:retained-model"]), {
    ...pending, response: { ...pending.response, revalidating: true,
      providerCatalogs: [{ providerId: "codex", state: "loading", error: null, modelCount: 0 }] },
  }, nonOkResult(503)])
  await h.discovery.loadCodevalancheChatModels()
  await h.discovery.loadCodevalancheChatModels()
  await h.discovery.loadCodevalancheChatModels()
  assert.ok(h.painted().at(-1)?.models?.some(model => model.id === "codex:retained-model"))
})

test("an incomplete degraded live answer does not withdraw the last known catalog", async () => {
  const empty = emptyAuthoritativeResult()
  const h = harness([liveResult(["codex:retained-model"]), {
    ...empty, status: "mixed", response: { ...empty.response, source: "live", degraded: true,
      providerCatalogs: [{ providerId: "codex", state: "error", error: "unavailable", modelCount: 0 }] },
  }, nonOkResult(503)])
  await h.discovery.loadCodevalancheChatModels()
  await h.discovery.loadCodevalancheChatModels()
  await h.discovery.loadCodevalancheChatModels()
  assert.ok(h.painted().at(-1)?.models?.some(model => model.id === "codex:retained-model"))
})

test("a storage removal refusal cannot revive a withdrawn catalog on remount", async () => {
  const storage = new Map<string, string>()
  const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage")
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: () => { throw new Error("fixture storage unavailable") },
  } })
  try {
    const h = harness([liveResult(["codex:removed-model"]), emptyAuthoritativeResult(), nonOkResult(503)])
    await h.discovery.loadCodevalancheChatModels()
    await h.discovery.loadCodevalancheChatModels()
    await h.discovery.loadCodevalancheChatModels()
    assert.equal(readStudioChatModelDiscoveryCache(true), null)
    const remounted = harness([nonOkResult(503)])
    await remounted.discovery.loadCodevalancheChatModels()
    assert.ok(remounted.painted().every(action => !action.models?.some(model => model.id === "codex:removed-model")))
  } finally {
    if (previous) Object.defineProperty(globalThis, "localStorage", previous)
    else Reflect.deleteProperty(globalThis, "localStorage")
  }
})

test("settings authority unavailable withdraws a successful list before a later error", async () => {
  const empty = emptyAuthoritativeResult()
  const h = harness([liveResult(["codex:removed-model"]), {
    ...empty, response: { ...empty.response, fallbackReason: "settings_authority_unavailable" },
  }, nonOkResult(503)])
  await h.discovery.loadCodevalancheChatModels()
  await h.discovery.loadCodevalancheChatModels()
  await h.discovery.loadCodevalancheChatModels()
  assert.deepEqual(h.painted().at(-1)?.models, [])
})

for (const failure of ["read_throws", "corrupt_json", "storage_getter_throws"] as const) test(`withdrawal remains safe when replay ${failure}`, async () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage")
  const entries = new Map<string, string>([["fixture-legitimate-preference", "keep"]])
  let broken = false, reads = 0
  const storage = {
    getItem(key: string) { reads++; if (broken && failure === "read_throws") throw new Error("fixture storage read refused"); return broken && failure === "corrupt_json" ? "{invalid-json" : entries.get(key) ?? null },
    setItem(key: string, value: string) { entries.set(key, value) },
    removeItem(key: string) { entries.delete(key) },
  }
  Object.defineProperty(globalThis, "localStorage", { configurable: true, get() {
    if (broken && failure === "storage_getter_throws") throw new Error("fixture storage getter refused")
    return storage
  } })
  try {
    const h = harness([liveResult(["codex:fixture-revoked"]), emptyAuthoritativeResult(), nonOkResult(503)])
    await h.discovery.loadCodevalancheChatModels()
    assert.ok(readStudioChatModelDiscoveryCache(true), "a real fixture success first clears prior withdrawal")
    broken = true
    const before = reads
    assert.equal(readStudioChatModelDiscoveryCache(true), null)
    if (failure !== "storage_getter_throws") assert.equal(reads, before + 1, "exercise the storage read, not an old tombstone")
    await h.discovery.loadCodevalancheChatModels()
    await h.discovery.loadCodevalancheChatModels()
    const remounted = harness([nonOkResult(503)])
    await remounted.discovery.loadCodevalancheChatModels()
    assert.ok(remounted.painted().every(action => !action.models?.some(model => model.id === "codex:fixture-revoked")))
    assert.equal(entries.get("fixture-legitimate-preference"), "keep")
  } finally {
    if (previous) Object.defineProperty(globalThis, "localStorage", previous)
    else Reflect.deleteProperty(globalThis, "localStorage")
  }
})

test("a non-ok models answer keeps the last good list instead of emptying the picker", async () => {
  const h = harness([liveResult(["codex:gpt-5.6-luna", "anthropic-cli:opus"]), nonOkResult(401)])
  await h.discovery.loadCodevalancheChatModels()
  await h.discovery.loadCodevalancheChatModels()
  const last = h.painted().at(-1)!
  assert.deepEqual(
    (last.models ?? []).map((m) => m.id),
    ["codex:gpt-5.6-luna", "anthropic-cli:opus"],
    "the 401 must not replace the painted list with an empty one",
  )
  assert.equal(last.status, "mixed", "the retained list is marked degraded, not live")
  assert.equal(last.fallbackReason, "live_discovery_failed")
})

test("a settings refresh cannot resurrect models hidden under the new authority when discovery fails", async t => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage")
  const entries = new Map<string, string>()
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: (key: string) => entries.get(key) ?? null,
    setItem: (key: string, value: string) => entries.set(key, value),
    removeItem: (key: string) => entries.delete(key),
  } })
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, "localStorage", previous)
    else delete (globalThis as { localStorage?: unknown }).localStorage
  })
  const h = harness([liveResult(["codex:gpt-5.4"]), nonOkResult(503)])
  await h.discovery.loadCodevalancheChatModels()
  assert.equal(readStudioChatModelDiscoveryCache(true)?.models[0]?.id, "codex:gpt-5.4")
  h.discovery.invalidateModelAuthority()
  await h.discovery.loadCodevalancheChatModels({ fresh: true })
  assert.deepEqual(h.painted().at(-1)?.models, [])
  assert.equal(readStudioChatModelDiscoveryCache(true), null, "a later remount cannot replay the withdrawn catalog")
})

test("a non-ok answer arms a bounded 5s/15s/45s retry that recovers the live list", async () => {
  const h = harness([
    liveResult(["codex:gpt-5.6-luna"]),
    nonOkResult(401),
    nonOkResult(503),
    liveResult(["codex:gpt-5.6-luna", "deepseek:deepseek-chat"]),
  ])
  await h.discovery.loadCodevalancheChatModels()
  await h.discovery.loadCodevalancheChatModels()
  assert.equal(h.scheduled.length, 1)
  assert.equal(h.scheduled[0]!.delayMs, STUDIO_CHAT_MODEL_DISCOVERY_RECOVERY_BACKOFF_MS[0])
  await h.runRetry(0, "scheduled")
  assert.equal(h.scheduled.length, 2)
  assert.equal(h.scheduled[1]!.delayMs, STUDIO_CHAT_MODEL_DISCOVERY_RECOVERY_BACKOFF_MS[1])
  await h.runRetry(1, "live")
  const recovered = h.painted().at(-1)!
  assert.deepEqual(
    (recovered.models ?? []).map((m) => m.id),
    ["codex:gpt-5.6-luna", "deepseek:deepseek-chat"],
  )
  assert.equal(recovered.status, "live")
})

test("the retry backoff is bounded and never loops forever", async () => {
  const h = harness([liveResult(["codex:gpt-5.6-luna"]), nonOkResult(401)])
  await h.discovery.loadCodevalancheChatModels()
  await h.discovery.loadCodevalancheChatModels()
  const attempts = STUDIO_CHAT_MODEL_DISCOVERY_RECOVERY_BACKOFF_MS.length
  for (let index = 0; index < attempts; index += 1) {
    await h.runRetry(index, index + 1 === attempts ? "mixed" : "scheduled")
  }
  assert.equal(h.fetches(), 2 + attempts)
  assert.equal(h.scheduled.length, STUDIO_CHAT_MODEL_DISCOVERY_RECOVERY_BACKOFF_MS.length)
  assert.deepEqual(
    h.scheduled.map((entry) => entry.delayMs),
    [...STUDIO_CHAT_MODEL_DISCOVERY_RECOVERY_BACKOFF_MS],
  )
})

test("a network exception keeps the last good list and retries too", async () => {
  const h = harness([liveResult(["codex:gpt-5.6-luna"]), new Error("fetch failed")])
  await h.discovery.loadCodevalancheChatModels()
  await h.discovery.loadCodevalancheChatModels()
  const last = h.painted().at(-1)!
  assert.deepEqual((last.models ?? []).map((m) => m.id), ["codex:gpt-5.6-luna"])
  assert.equal(last.status, "mixed")
  assert.equal(h.scheduled.length, 1)
  assert.equal(h.scheduled[0]!.delayMs, STUDIO_CHAT_MODEL_DISCOVERY_RECOVERY_BACKOFF_MS[0])
})

test("an authoritative empty answer still empties the picker", async () => {
  const h = harness([liveResult(["codex:gpt-5.6-luna"]), emptyAuthoritativeResult()])
  await h.discovery.loadCodevalancheChatModels()
  await h.discovery.loadCodevalancheChatModels()
  const last = h.painted().at(-1)!
  assert.deepEqual(last.models ?? [], [], "the authority said there is no model; that is the truth")
  assert.equal(last.status, "fallback")
  assert.equal(h.scheduled.length, 0, "an authoritative answer is not a transport failure")
})

test("a workspace or settings change cancels a pending recovery retry", async () => {
  const h = harness([liveResult(["codex:gpt-5.6-luna"]), nonOkResult(401)])
  await h.discovery.loadCodevalancheChatModels()
  await h.discovery.loadCodevalancheChatModels()
  assert.equal(h.scheduled.length, 1)
  h.discovery.invalidateModelAuthority()
  assert.equal(h.scheduled[0]!.cancelled, true)
})

test("a cancelled load neither paints nor retries", async () => {
  const h = harness([liveResult(["codex:gpt-5.6-luna"]), nonOkResult(401)])
  await h.discovery.loadCodevalancheChatModels()
  const before = h.painted().length
  await h.discovery.loadCodevalancheChatModels({ isCancelled: () => true })
  assert.equal(h.painted().length, before)
  assert.equal(h.scheduled.length, 0)
})
