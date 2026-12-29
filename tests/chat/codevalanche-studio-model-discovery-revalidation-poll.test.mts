import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"

import {
  STUDIO_CHAT_MODEL_DISCOVERY_REVALIDATION_MAX_POLLS,
  STUDIO_CHAT_MODEL_DISCOVERY_REVALIDATION_POLL_MS,
  createStudioChatModelDiscovery,
} from "../../app/studio/_components/containers/studioChatModelDiscovery.ts"
import type { CodevalancheDesktopModelClientResult } from "../../lib/desktop/codevalancheDesktopModelPickerClient.ts"

/**
 * The composer never waits for a live model sweep: the host may answer from a
 * stale entry (`revalidating: true`), and the discovery client must then ask
 * again on its own until the corrected list arrives — bounded, cancellable,
 * and reset by any real load.
 */

function desktopResult(models: string[], revalidating: boolean): CodevalancheDesktopModelClientResult {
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
      revalidating,
    },
  }
}

function harness(results: CodevalancheDesktopModelClientResult[]) {
  const dispatched: Array<{ type: string; models?: unknown[]; status?: string }> = []
  const scheduled: Array<{ run: () => void; delayMs: number; cancelled: boolean }> = []
  let fetches = 0
  let pendingPoll: { fetchCount: number; resolve: () => void } | undefined
  const discovery = createStudioChatModelDiscovery({
    dispatch: (action) => {
      dispatched.push(action as never)
      // A replay can dispatch the cached list before the poll makes its read.
      if (action.type === "chat/setModelDiscovery" && pendingPoll?.fetchCount === fetches) {
        const { resolve } = pendingPoll
        pendingPoll = undefined
        resolve()
      }
    },
    readDesktopMode: () => ({ enabled: true }),
    fetchDesktopModels: async () => {
      const next = results[Math.min(fetches, results.length - 1)]
      fetches += 1
      return next
    },
    fetchCodevalancheModels: async () => { throw new Error("web path must not run") },
    fetchDesktopRuntimeModels: async () => [],
    mergeModelsWithDesktopRuntimeModels: (base) => base,
    scheduleRevalidationPoll: (run, delayMs) => {
      const entry = { run, delayMs, cancelled: false }
      scheduled.push(entry)
      return () => { entry.cancelled = true }
    },
  })
  const runPoll = (entry: (typeof scheduled)[number]) => new Promise<void>((resolve) => {
    pendingPoll = { fetchCount: fetches + 1, resolve }
    entry.run()
  })
  return { discovery, dispatched, scheduled, runPoll, fetches: () => fetches }
}

test("a revalidating answer schedules one follow-up poll, and the settled answer stops it", async () => {
  const h = harness([desktopResult(["stale"], true), desktopResult(["live"], false)])
  await h.discovery.loadCodevalancheChatModels()
  assert.equal(h.fetches(), 1)
  assert.equal(h.scheduled.length, 1)
  // STILL 5 s, and deliberately so (P5). This answer says only "I am
  // recomputing"; it states nothing about any provider, which is the original
  // situation this poll was written for — a stale on-disk snapshot being
  // corrected by a sweep measured at 43-90 s. The faster ladder P5 added
  // applies to the other situation, a provider with no verdict yet, and is
  // pinned in tests/codevalanche-studio-model-discovery-revalidation-ladder.test.mts.
  assert.equal(h.scheduled[0]!.delayMs, STUDIO_CHAT_MODEL_DISCOVERY_REVALIDATION_POLL_MS)
  // The stale list painted immediately.
  const painted = h.dispatched.filter((a) => a.type === "chat/setModelDiscovery")
  assert.deepEqual((painted.at(-1)!.models as Array<{ id: string }>).map((m) => m.id), ["stale"])
  await h.runPoll(h.scheduled[0]!)
  assert.equal(h.fetches(), 2)
  const after = h.dispatched.filter((a) => a.type === "chat/setModelDiscovery")
  assert.deepEqual((after.at(-1)!.models as Array<{ id: string }>).map((m) => m.id), ["live"])
  // Settled: no further poll.
  assert.equal(h.scheduled.length, 1)
})

test("polling is bounded when the host never settles", async () => {
  const h = harness([desktopResult(["stale"], true)])
  await h.discovery.loadCodevalancheChatModels()
  let guard = 0
  while (h.scheduled.length > 0 && !h.scheduled.at(-1)!.cancelled && guard < 200) {
    const last = h.scheduled.length
    await h.runPoll(h.scheduled.at(-1)!)
    guard += 1
    if (h.scheduled.length === last) break
  }
  assert.equal(h.scheduled.length, STUDIO_CHAT_MODEL_DISCOVERY_REVALIDATION_MAX_POLLS)
})

test("a real load or an invalidation cancels the pending poll", async () => {
  const h = harness([desktopResult(["stale"], true), desktopResult(["stale"], true)])
  await h.discovery.loadCodevalancheChatModels()
  assert.equal(h.scheduled.length, 1)
  h.discovery.invalidateModelAuthority()
  assert.equal(h.scheduled[0]!.cancelled, true)
  await h.discovery.loadCodevalancheChatModels()
  assert.equal(h.scheduled.length, 2)
  assert.equal(h.scheduled[1]!.cancelled, false)
})

test("a cancelled load does not poll", async () => {
  const h = harness([desktopResult(["stale"], true)])
  await h.discovery.loadCodevalancheChatModels({ isCancelled: () => true })
  assert.equal(h.scheduled.length, 0)
})

// Lot C — C8 (idle load, 25 Sep 2026): the model list was re-asked on EVERY
// raw window `focus`, and a resume that delivered focus + visibility asked
// twice; the host answers anything younger than its 30 s cache from memory, so
// those asks carried nothing new. A wake now asks only when it can learn
// something, and the host's own TTL is the bound.
test("a wake re-asks only when the list is older than the host's cache, and never over a pending load or poll", async () => {
  const { STUDIO_CHAT_MODEL_DISCOVERY_WAKE_MIN_AGE_MS } = await import("../../app/studio/_components/containers/studioChatModelDiscovery.ts")
  // The bound is written in the host: an answer this young comes from memory.
  const host = readFileSync(new URL("../../desktop/native/rust/codevalanche-ai-connections/src/models/cache.rs", import.meta.url), "utf8")
  const memoryMs = /\(0\.\.([\d_]+)\)\.contains\(&age\)/u.exec(host)?.[1]?.replaceAll("_", "")
  assert.equal(STUDIO_CHAT_MODEL_DISCOVERY_WAKE_MIN_AGE_MS, Number(memoryMs))

  let nowMs = 5_000_000
  let fetches = 0
  let nextRevalidating = false
  let release: (() => void) | null = null
  const scheduled: Array<{ run: () => void; cancelled: boolean }> = []
  const discovery = createStudioChatModelDiscovery({
    dispatch: () => {},
    readDesktopMode: () => ({ enabled: true }),
    fetchDesktopModels: async () => {
      fetches += 1
      if (release === null) return desktopResult(["codex"], nextRevalidating)
      await new Promise<void>((resolve) => { const done = release!; release = () => { done(); resolve() } })
      return desktopResult(["codex"], nextRevalidating)
    },
    fetchCodevalancheModels: async () => { throw new Error("web path must not run") },
    fetchDesktopRuntimeModels: async () => [],
    mergeModelsWithDesktopRuntimeModels: (base) => base,
    scheduleRevalidationPoll: (run) => {
      const entry = { run, cancelled: false }
      scheduled.push(entry)
      return () => { entry.cancelled = true }
    },
    now: () => nowMs,
  })

  // Nothing known yet: a wake asks.
  await discovery.loadCodevalancheChatModelsOnWake()
  assert.equal(fetches, 1)

  // Alt-tab back 10 s later: the host would answer from memory; nothing is asked.
  nowMs += 10_000
  await discovery.loadCodevalancheChatModelsOnWake()
  assert.equal(fetches, 1)

  // Past the host's cache: one ask.
  nowMs += STUDIO_CHAT_MODEL_DISCOVERY_WAKE_MIN_AGE_MS
  await discovery.loadCodevalancheChatModelsOnWake()
  assert.equal(fetches, 2)

  // A load still in flight: a wake joins nothing and starts nothing.
  nowMs += STUDIO_CHAT_MODEL_DISCOVERY_WAKE_MIN_AGE_MS
  release = () => {}
  const inFlight = discovery.loadCodevalancheChatModels()
  await discovery.loadCodevalancheChatModelsOnWake()
  assert.equal(fetches, 3)
  const finish = release as () => void
  release = null
  finish()
  await inFlight

  // A follow-up poll is already scheduled: it will ask; the wake does not.
  nextRevalidating = true
  nowMs += STUDIO_CHAT_MODEL_DISCOVERY_WAKE_MIN_AGE_MS
  await discovery.loadCodevalancheChatModels()
  assert.equal(scheduled.length, 1)
  nowMs += STUDIO_CHAT_MODEL_DISCOVERY_WAKE_MIN_AGE_MS
  await discovery.loadCodevalancheChatModelsOnWake()
  assert.equal(fetches, 4)

  // An invalidated authority is always asked about again on the next wake.
  discovery.invalidateModelAuthority()
  await discovery.loadCodevalancheChatModelsOnWake()
  assert.equal(fetches, 5)
})

test("the composer's model list follows the coalesced wake, not the raw focus event", async () => {
  const fs = await import("node:fs/promises")
  const source = await fs.readFile("app/studio/_components/containers/useAgentChatModelCatalog.ts", "utf8")
  assert.match(source, /subscribeToCodevalancheWake\(\s*\(\) => modelDiscovery\.loadCodevalancheChatModelsOnWake\(\),?\s*\)/u)
  assert.doesNotMatch(source, /addEventListener\("focus", refreshDesktopModelsOnFocus\)/u)
})

// A chat on an LM Studio (or vLLM) model whose server stopped: the host rests on the answer without that model, so
// nothing asked again and Send stayed refused ("no longer in the model list") after the server was started again.
test("the list is asked for again while the chat's own local server does not answer, until it is back", async () => {
  const answer = (models: string[], error: string | null): CodevalancheDesktopModelClientResult => {
    const result = desktopResult(models, false)
    return { ...result, response: { ...result.response, providerCatalogs: [
      { providerId: "lmstudio", state: error ? "stale" : "fresh", error, modelCount: 1 },
    ] } }
  }
  const down = answer(["anthropic-cli:claude"], "lmstudio_discovery_degraded")
  const up = answer(["anthropic-cli:claude", "lmstudio:qwen"], null)
  const start = (selected: string) => {
    const scheduled: Array<{ run: () => void; delayMs: number; cancelled: boolean }> = []
    const lists: string[][] = []
    const results = [down, down, up]
    const discovery = createStudioChatModelDiscovery({
      dispatch: (action) => { if (action.type === "chat/setModelDiscovery") lists.push(action.models.map((model) => model.id)) },
      readDesktopMode: () => ({ enabled: true }),
      readSelectedModelId: () => selected,
      fetchDesktopModels: async () => results.shift() ?? up,
      fetchCodevalancheModels: async () => { throw new Error("web path must not run") },
      fetchDesktopRuntimeModels: async () => [],
      mergeModelsWithDesktopRuntimeModels: (base) => base,
      scheduleRevalidationPoll: (run, delayMs) => {
        const entry = { run, delayMs, cancelled: false }
        scheduled.push(entry)
        return () => { entry.cancelled = true }
      },
    })
    return { discovery, scheduled, lists }
  }
  const chat = start("lmstudio:qwen")
  await chat.discovery.loadCodevalancheChatModels()
  assert.equal(chat.scheduled.length, 1, "the server of this chat is off: ask again")
  assert.equal(chat.scheduled[0]!.delayMs, STUDIO_CHAT_MODEL_DISCOVERY_REVALIDATION_POLL_MS)
  chat.scheduled[0]!.run()
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(chat.scheduled.length, 2, "still off: ask once more")
  chat.scheduled[1]!.run()
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(chat.lists.at(-1), ["anthropic-cli:claude", "lmstudio:qwen"])
  assert.equal(chat.scheduled.length, 2, "the server is back: nothing more to ask")

  const other = start("anthropic-cli:claude")
  await other.discovery.loadCodevalancheChatModels()
  assert.equal(other.scheduled.length, 0, "a chat on another AI does not ask for a server nobody started")
})
