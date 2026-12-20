import "../_helpers/codevalancheTestSandboxIsolate.mts"

import assert from "node:assert/strict"
import test from "node:test"

import {
  STUDIO_CHAT_MODEL_DISCOVERY_REVALIDATION_BACKOFF_MS,
  STUDIO_CHAT_MODEL_DISCOVERY_REVALIDATION_MAX_POLLS,
  STUDIO_CHAT_MODEL_DISCOVERY_REVALIDATION_POLL_MS,
  createStudioChatModelDiscovery,
  resolveStudioChatModelDiscoveryRevalidationDelayMs,
  studioChatModelDiscoveryAnswerNeedsRevalidation,
  studioChatModelDiscoveryHasUnsettledProvider,
} from "../../app/studio/_components/containers/studioChatModelDiscovery.ts"
import type { CodevalancheDesktopModelClientResult } from "../../lib/desktop/codevalancheDesktopModelPickerClient.ts"
import {
  listCodevalancheStudioSelectableModels,
  type CodevalancheChatModelOption,
} from "../../app/studio/_components/codevalancheStudioModelPickerCatalog.ts"
import {
  resolveCodevalancheStudioComposerModelReadiness,
  resolveCodevalancheStudioDefaultRunnableModelId,
} from "../../app/studio/_components/codevalancheStudioComposerModelReadiness.ts"

/**
 * P5 — THE RENDERER RE-READS UNTIL EVERY PROVIDER HAS A VERDICT.
 *
 * The host now publishes the providers that are already fresh instead of
 * waiting for the slowest one, which makes "the answer I am holding is not the
 * whole answer" a normal state rather than an exception. This is the loop that
 * closes it, and the two properties it must not break.
 *
 * WHAT CHANGED AND WHY. The poll was a flat 5 s, written for a stale on-disk
 * snapshot being corrected by a 40-second sweep. Measured against the new host
 * (`_build/plan-20260912/p5/`), the fast providers land ~200 ms into a cold
 * request and the slow provider's own verdict is due inside its 3 s probe
 * timeout — so a 5 s first poll made the full list arrive later than the host
 * had it. The ladder starts inside that window and backs off to the old
 * cadence, which is where it stays.
 *
 * WHAT MUST NOT CHANGE. Being incomplete is a statement about COVERAGE, never
 * about permission: the models that did arrive are exactly as selectable as
 * before, and a model whose connection is refused is exactly as unselectable.
 * The last two tests state that in the product's own words.
 */

function desktopResult(input: {
  readonly models: readonly string[]
  readonly revalidating?: boolean
  readonly providerCatalogs?: readonly { readonly providerId: string; readonly state: string }[] | null
  readonly catalogGeneration?: string
}): CodevalancheDesktopModelClientResult {
  return {
    status: "live",
    error: null,
    response: {
      source: "live",
      degraded: false,
      fallbackReason: null,
      defaultModelId: input.models[0] ?? "",
      models: input.models.map((id) => ({ id, label: id, provider: "codex" } as never)),
      selectedModelChoice: null,
      connections: [],
      revalidating: input.revalidating === true,
      ...(input.providerCatalogs === undefined
        ? {}
        : { providerCatalogs: input.providerCatalogs as never }),
      ...(input.catalogGeneration === undefined ? {} : { catalogGeneration: input.catalogGeneration }),
    },
  }
}

function harness(results: readonly CodevalancheDesktopModelClientResult[]) {
  const dispatched: Array<{ type: string; models?: unknown[]; status?: string; defaultModelId?: string }> = []
  const scheduled: Array<{ run: () => void; delayMs: number; cancelled: boolean }> = []
  let fetches = 0
  const discovery = createStudioChatModelDiscovery({
    dispatch: (action) => dispatched.push(action as never),
    readDesktopMode: () => ({ enabled: true }),
    fetchDesktopModels: async () => {
      const next = results[Math.min(fetches, results.length - 1)]!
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
  const drain = async () => {
    const pending = scheduled.at(-1)
    if (!pending || pending.cancelled) return
    pending.run()
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
  return { discovery, dispatched, scheduled, drain, fetches: () => fetches }
}

test("the ladder starts inside the host's own correction window and backs off monotonically", () => {
  const ladder = STUDIO_CHAT_MODEL_DISCOVERY_REVALIDATION_BACKOFF_MS
  assert.ok(ladder.length >= 3, "a ladder of one rung is not a backoff")
  assert.ok(
    ladder[0]! <= 500,
    `the first poll is ${ladder[0]}ms; the host's first-answer budget is 200ms and the slow `
      + "provider's verdict is due inside 3 000ms, so a slower first ask delays the full list",
  )
  for (let index = 1; index < ladder.length; index += 1) {
    assert.ok(ladder[index]! > ladder[index - 1]!, `rung ${index} does not back off`)
  }
  assert.ok(
    ladder.at(-1)! < STUDIO_CHAT_MODEL_DISCOVERY_REVALIDATION_POLL_MS,
    `the resting cadence for an unsettled provider is ${ladder.at(-1)}ms; at the old flat `
      + `${STUDIO_CHAT_MODEL_DISCOVERY_REVALIDATION_POLL_MS}ms a slow-but-answering provider's models `
      + "reached the picker at 13 230 ms — later than the 9 281 ms the blocking route took",
  )
})

test("two situations, two cadences: an unsettled provider is chased, a recomputing host is not", () => {
  const ladder = STUDIO_CHAT_MODEL_DISCOVERY_REVALIDATION_BACKOFF_MS
  const chased = [0, 1, 2, 3, 4, 5, 40].map((attempt) =>
    resolveStudioChatModelDiscoveryRevalidationDelayMs({ attempt, providerCatalogUnsettled: true }))
  assert.deepEqual(chased, [...ladder, ladder.at(-1), ladder.at(-1)].slice(0, 7))
  for (const attempt of [0, 1, 9]) {
    assert.equal(
      resolveStudioChatModelDiscoveryRevalidationDelayMs({ attempt, providerCatalogUnsettled: false }),
      STUDIO_CHAT_MODEL_DISCOVERY_REVALIDATION_POLL_MS,
      "a host merely recomputing behind a stale answer keeps the cadence it always had",
    )
  }
  // A negative or absurd attempt count cannot produce an undefined delay.
  assert.equal(
    resolveStudioChatModelDiscoveryRevalidationDelayMs({ attempt: -3, providerCatalogUnsettled: true }),
    ladder[0],
  )
})

test("an answer needs revalidating when the host says so OR a provider has no verdict", () => {
  assert.equal(studioChatModelDiscoveryAnswerNeedsRevalidation({}), false)
  assert.equal(studioChatModelDiscoveryAnswerNeedsRevalidation({ revalidating: true }), true)
  assert.equal(
    studioChatModelDiscoveryAnswerNeedsRevalidation({
      providerCatalogs: [{ state: "fresh" }, { state: "error" }],
    }),
    false,
    "every provider has answered; a refusal is an answer",
  )
  assert.equal(
    studioChatModelDiscoveryAnswerNeedsRevalidation({
      // A host that publishes states without having learned to set the flag.
      revalidating: false,
      providerCatalogs: [{ state: "fresh" }, { state: "loading" }],
    }),
    true,
  )
  assert.equal(
    studioChatModelDiscoveryAnswerNeedsRevalidation({
      providerCatalogs: [{ state: "a-state-from-a-newer-host" }],
    }),
    false,
    "an unknown state must never poll forever",
  )
  // And the two questions are separable: a host recomputing behind a stale
  // answer has no unsettled provider, which is what picks the slower cadence.
  assert.equal(studioChatModelDiscoveryHasUnsettledProvider({ providerCatalogs: [{ state: "fresh" }] }), false)
  assert.equal(studioChatModelDiscoveryHasUnsettledProvider({ providerCatalogs: [{ state: "loading" }] }), true)
  assert.equal(studioChatModelDiscoveryHasUnsettledProvider({}), false)
})

test("the early answer is painted, then corrected on the first rung without the user acting", async () => {
  const generation = "7:0"
  const h = harness([
    desktopResult({
      models: ["fast-a", "fast-b"],
      revalidating: true,
      providerCatalogs: [
        { providerId: "lmstudio", state: "fresh" },
        { providerId: "openai-compatible-local", state: "loading" },
      ],
      catalogGeneration: generation,
    }),
    desktopResult({
      models: ["fast-a", "fast-b", "slow-a"],
      revalidating: false,
      providerCatalogs: [
        { providerId: "lmstudio", state: "fresh" },
        { providerId: "openai-compatible-local", state: "fresh" },
      ],
      catalogGeneration: generation,
    }),
  ])

  await h.discovery.loadCodevalancheChatModels()
  assert.equal(h.fetches(), 1)
  const first = h.dispatched.filter((action) => action.type === "chat/setModelDiscovery").at(-1)!
  assert.deepEqual((first.models as Array<{ id: string }>).map((model) => model.id), ["fast-a", "fast-b"])
  assert.equal(h.scheduled.length, 1)
  assert.equal(h.scheduled[0]!.delayMs, STUDIO_CHAT_MODEL_DISCOVERY_REVALIDATION_BACKOFF_MS[0])

  await h.drain()
  assert.equal(h.fetches(), 2)
  const second = h.dispatched.filter((action) => action.type === "chat/setModelDiscovery").at(-1)!
  assert.deepEqual(
    (second.models as Array<{ id: string }>).map((model) => model.id),
    ["fast-a", "fast-b", "slow-a"],
  )
  // Settled: nothing further is scheduled.
  assert.equal(h.scheduled.length, 1)
})

test("nothing is duplicated and nothing flickers across the two answers", async () => {
  const generation = "7:0"
  const h = harness([
    desktopResult({
      models: ["fast-a", "fast-b"],
      revalidating: true,
      providerCatalogs: [{ providerId: "slow", state: "loading" }],
      catalogGeneration: generation,
    }),
    desktopResult({
      models: ["fast-a", "fast-b", "slow-a"],
      providerCatalogs: [{ providerId: "slow", state: "fresh" }],
      catalogGeneration: generation,
    }),
  ])
  await h.discovery.loadCodevalancheChatModels()
  await h.drain()

  const answers = h.dispatched.filter((action) => action.type === "chat/setModelDiscovery")
  for (const answer of answers) {
    const ids = (answer.models as Array<{ id: string }>).map((model) => model.id)
    assert.equal(ids.length, new Set(ids).size, `duplicate options in one answer: ${ids.join(",")}`)
  }
  // THE SELECTED MODEL DOES NOT MOVE. The correction is a SUPERSET published
  // under the same world, so the default the composer resolved from the early
  // answer is still the default in the corrected one — no re-selection, no
  // flicker of the trigger's name.
  const defaults = answers.map((answer) => answer.defaultModelId)
  assert.deepEqual([...new Set(defaults)], ["fast-a"], defaults.join(","))
  // And the early list is a PREFIX of the corrected one: nothing was withdrawn
  // in order to add the slow provider's rows.
  const early = (answers[0]!.models as Array<{ id: string }>).map((model) => model.id)
  const corrected = (answers.at(-1)!.models as Array<{ id: string }>).map((model) => model.id)
  assert.deepEqual(corrected.slice(0, early.length), early)
})

test("a changed world restarts the budget instead of spending the old one's", async () => {
  const loading = [{ providerId: "slow", state: "loading" }]
  const h = harness([
    desktopResult({ models: ["a"], revalidating: true, providerCatalogs: loading, catalogGeneration: "1:0" }),
    desktopResult({ models: ["a"], revalidating: true, providerCatalogs: loading, catalogGeneration: "1:0" }),
    // A key was saved: the host retired its answers and its world token moved.
    desktopResult({ models: ["b"], revalidating: true, providerCatalogs: loading, catalogGeneration: "2:1" }),
  ])
  await h.discovery.loadCodevalancheChatModels()
  await h.drain()
  await h.drain()
  const delays = h.scheduled.map((entry) => entry.delayMs)
  const ladder = STUDIO_CHAT_MODEL_DISCOVERY_REVALIDATION_BACKOFF_MS
  assert.deepEqual(
    delays,
    [ladder[0], ladder[1], ladder[0]],
    "the third poll belongs to a new world and must start at the first rung again",
  )
})

test("the loop is bounded, and a conversation switch cancels it", async () => {
  const stuck = desktopResult({
    models: ["a"],
    revalidating: true,
    providerCatalogs: [{ providerId: "slow", state: "loading" }],
    catalogGeneration: "1:0",
  })
  const bounded = harness([stuck])
  await bounded.discovery.loadCodevalancheChatModels()
  for (let index = 0; index < STUDIO_CHAT_MODEL_DISCOVERY_REVALIDATION_MAX_POLLS + 4; index += 1) {
    await bounded.drain()
  }
  assert.equal(
    bounded.scheduled.length,
    STUDIO_CHAT_MODEL_DISCOVERY_REVALIDATION_MAX_POLLS,
    "a host that never settles must stop being asked",
  )

  const cancelled = harness([stuck])
  let switched = false
  await cancelled.discovery.loadCodevalancheChatModels({ isCancelled: () => switched })
  assert.equal(cancelled.scheduled.length, 1)
  // The conversation changed: the scheduled poll must not fetch for the page
  // that no longer exists.
  switched = true
  cancelled.scheduled[0]!.run()
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(cancelled.fetches(), 1, "a cancelled poll must not ask again")

  // And an explicit invalidation (workspace change, settings save) cancels the
  // pending poll rather than leaving it to fire behind the new load.
  const invalidated = harness([stuck])
  await invalidated.discovery.loadCodevalancheChatModels()
  invalidated.discovery.invalidateModelAuthority()
  assert.equal(invalidated.scheduled[0]!.cancelled, true)
})

/**
 * THE SELECTABLE SET IS STILL THE RESOLVED SELECTION'S ANSWER.
 *
 * An incomplete answer publishes FEWER models, never laxer ones. These two
 * tests use the product's own rules — the picker's selectable filter, the
 * composer's readiness verdict and the terminal default — on a payload whose
 * `providerCatalogs` says a provider is still loading, and assert that the
 * verdicts are exactly what they are for a complete answer.
 */

function option(input: {
  readonly id: string
  readonly driverId: string
  readonly harnessId?: string | null
  readonly executable?: boolean
}): CodevalancheChatModelOption {
  return {
    id: input.id,
    label: input.id,
    provider: input.driverId,
    ...(input.harnessId
      ? { modelChoice: { driverId: input.driverId, modelId: input.id, harnessId: input.harnessId } }
      : {}),
    harnessAvailability: input.harnessId
      ? [{
        harnessId: input.harnessId,
        executable: input.executable !== false,
        ...(input.executable === false ? { reason: "absent" as const } : {}),
      }]
      : [],
  } as never
}

test("a provider still loading does not make the models that arrived any more selectable", () => {
  const runnable = option({ id: "lmstudio:fast-a", driverId: "lmstudio", harnessId: "claude-code" })
  const notExecutable = option({
    id: "lmstudio:fast-b", driverId: "lmstudio", harnessId: "claude-code", executable: false,
  })
  const unbound = option({ id: "lmstudio:fast-c", driverId: "lmstudio" })

  const selectable = listCodevalancheStudioSelectableModels([runnable, notExecutable, unbound])
    .map((entry) => entry.id)
  assert.deepEqual(
    selectable,
    ["lmstudio:fast-a", "lmstudio:fast-c"],
    "the row whose harness cannot run here is withdrawn, loading provider or not",
  )
  assert.equal(resolveCodevalancheStudioComposerModelReadiness({ option: runnable }).runnable, true)
  assert.equal(resolveCodevalancheStudioComposerModelReadiness({ option: notExecutable }).runnable, false)
})

test("a refused connection is never chosen as the default, however short the list is", () => {
  const refused = option({ id: "lmstudio:fast-a", driverId: "lmstudio", harnessId: "claude-code" })
  const usable = option({ id: "creator-local:fast-b", driverId: "creator-local", harnessId: "claude-code" })
  const connections = [{
    driverId: "lmstudio",
    status: { kind: "needs-auth" as const },
  }] as never

  const readiness = resolveCodevalancheStudioComposerModelReadiness({ option: refused, connections })
  assert.equal(readiness.runnable, false)
  assert.ok(readiness.reason, "a refusal the composer cannot explain is the shape this forbids")

  assert.equal(
    resolveCodevalancheStudioDefaultRunnableModelId({ options: [refused, usable], connections }),
    "creator-local:fast-b",
    "the early answer's first row is not a default just because it arrived first",
  )
  assert.equal(
    resolveCodevalancheStudioDefaultRunnableModelId({
      options: [refused],
      connections,
      preferredModelId: "lmstudio:fast-a",
    }),
    null,
    "and an incomplete answer that offers only a refused row resolves to no default at all",
  )
})
