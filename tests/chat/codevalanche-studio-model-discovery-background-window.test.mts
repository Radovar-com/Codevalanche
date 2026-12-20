import assert from "node:assert/strict"
import test from "node:test"

import { createStudioChatModelDiscovery } from "../../app/studio/_components/containers/studioChatModelDiscovery.ts"
import type { CodevalancheDesktopModelClientResult } from "../../lib/desktop/codevalancheDesktopModelPickerClient.ts"

/**
 * Drumul zilei (28 Nov 2026): while the host recomputes the model list, the
 * composer asked /models every 5 s even with the window behind another one.
 * A poll that comes due in the background now waits; the wake that brings the
 * window back asks once, at once, whatever the host's cache age.
 */

function revalidating(models: string[]): CodevalancheDesktopModelClientResult {
  return {
    status: "live",
    error: null,
    response: {
      source: "live", degraded: false, fallbackReason: null, defaultModelId: models[0] ?? "",
      models: models.map((id) => ({ id, label: id, provider: "codex" } as never)),
      selectedModelChoice: null, connections: [], revalidating: true,
    },
  }
}

function harness() {
  const scheduled: Array<() => void> = []
  let fetches = 0
  let inFront = true
  const clock = { t: 1_000_000 }
  const discovery = createStudioChatModelDiscovery({
    dispatch: () => undefined,
    readDesktopMode: () => ({ enabled: true }),
    fetchDesktopModels: async () => { fetches += 1; return revalidating(["m"]) },
    fetchCodevalancheModels: async () => { throw new Error("web path must not run") },
    fetchDesktopRuntimeModels: async () => [],
    mergeModelsWithDesktopRuntimeModels: (base) => base,
    scheduleRevalidationPoll: (run) => { scheduled.push(run); return () => undefined },
    now: () => clock.t,
    readWindowInFront: () => inFront,
  })
  return { discovery, scheduled, fetches: () => fetches, setInFront: (v: boolean) => { inFront = v } }
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

test("a poll that comes due behind another window does not ask /models", async () => {
  const h = harness()
  await h.discovery.loadCodevalancheChatModels()
  assert.equal(h.fetches(), 1)
  h.setInFront(false)
  h.scheduled.at(-1)!()
  await tick()
  assert.equal(h.fetches(), 1, "no request while the window is in the background")
  assert.equal(h.scheduled.length, 1, "and no further poll is chained")
})

test("the wake that brings the window back asks once, even inside the host's cache age", async () => {
  const h = harness()
  await h.discovery.loadCodevalancheChatModels()
  h.setInFront(false)
  h.scheduled.at(-1)!()
  await tick()
  h.setInFront(true)
  await h.discovery.loadCodevalancheChatModelsOnWake()
  assert.equal(h.fetches(), 2, "the owed poll runs on the wake")
  assert.equal(h.scheduled.length, 2, "and polling resumes from there")
  await h.discovery.loadCodevalancheChatModelsOnWake()
  assert.equal(h.fetches(), 2, "a second wake inside the cache age asks nothing")
})

test("in front, the poll asks as before", async () => {
  const h = harness()
  await h.discovery.loadCodevalancheChatModels()
  h.scheduled.at(-1)!()
  await tick()
  assert.equal(h.fetches(), 2)
})
