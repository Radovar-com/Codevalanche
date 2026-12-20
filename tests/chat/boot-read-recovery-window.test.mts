/**
 * 1.1.72.12 (21 Nov 2026): the first start after an install showed "The
 * project could not be loaded" until Try again. For its first ~25 s the
 * backend is opening its journal and taking the account online, and a project
 * read can take 7 s. The bootstrap read keeps asking for about 20 s instead of
 * giving up after five quick tries.
 */
import assert from "node:assert/strict"
import test, { mock } from "node:test"

import { recoverStudioRead, StudioReadFailure, STUDIO_BOOTSTRAP_RECOVERY, isRetryableStudioBootstrapFailure } from "../../app/studio/_components/boot/codevalancheStudioReadRecovery.ts"

/** A backend busy starting: refuses (503) until `readyAt` ms, and every read takes `readMs`. */
function startingBackend(readyAt: number, readMs: number) {
  let calls = 0
  const read = () => new Promise<string>((resolve, reject) => {
    calls++
    setTimeout(() => Date.now() >= readyAt ? resolve("project") : reject(new StudioReadFailure(503, "state_changed")), readMs)
  })
  return { read, calls: () => calls }
}

async function run(policy: { delays: readonly number[]; budgetMs: number }, readyAt: number, readMs: number) {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 })
  try {
    const backend = startingBackend(readyAt, readMs)
    let settled: { value?: string; error?: unknown } | null = null
    void recoverStudioRead(() => backend.read(), { ...policy, shouldRetry: isRetryableStudioBootstrapFailure })
      .then(value => { settled = { value } }, error => { settled = { error } })
    for (let elapsed = 0; settled === null && elapsed < 120_000; elapsed += 50) {
      mock.timers.tick(50)
      for (let i = 0; i < 5; i++) await Promise.resolve()
    }
    return { settled: settled as { value?: string; error?: unknown } | null, calls: backend.calls() }
  } finally {
    mock.timers.reset()
  }
}

test("a backend still starting for 20 s with slow reads ends with the project, not 'could not be loaded'", async () => {
  const { settled, calls } = await run(STUDIO_BOOTSTRAP_RECOVERY, 20_000, 2_000)
  assert.equal(settled?.value, "project", String(settled?.error))
  assert.ok(calls >= 5, `asked ${calls} times`)
})

test("the old window (four quick retries) gave up on the same start", async () => {
  const { settled } = await run({ delays: [250, 750, 1500, 3000], budgetMs: 30_000 }, 20_000, 2_000)
  assert.ok(settled?.error instanceof StudioReadFailure)
})

test("a refusal that will not pass (sign-in) is still shown at once", async () => {
  mock.timers.enable({ apis: ["setTimeout"] })
  try {
    let calls = 0
    const pending = recoverStudioRead(async () => { calls++; throw new StudioReadFailure(401, "signed_out") },
      { ...STUDIO_BOOTSTRAP_RECOVERY, shouldRetry: isRetryableStudioBootstrapFailure })
    await assert.rejects(pending, (error: unknown) => error instanceof StudioReadFailure && error.status === 401)
    assert.equal(calls, 1)
  } finally {
    mock.timers.reset()
  }
})

test("the whole wait stays within one minute", () => {
  const waited = STUDIO_BOOTSTRAP_RECOVERY.delays.reduce((sum, delay) => sum + delay, 0)
  assert.ok(waited >= 15_000 && waited <= 25_000, `${waited} ms`)
  assert.equal(STUDIO_BOOTSTRAP_RECOVERY.budgetMs, 60_000)
})

/**
 * 26 Nov 2026: the owner's slow starts all showed the project ~20 s in. The
 * backend stopped refusing somewhere after ~7 s, but the 5 s and 8 s waits
 * meant nothing asked again until ~11.5 s or ~19.5 s. Once the backend answers,
 * the project now follows within about a second.
 */
async function readyAt(policy: { delays: readonly number[]; budgetMs: number }, ready: number) {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 })
  try {
    let doneAt = -1
    void recoverStudioRead(async () => {
      if (Date.now() < ready) throw new StudioReadFailure(503, "native_route_unavailable")
      return "project"
    }, { ...policy, shouldRetry: isRetryableStudioBootstrapFailure }).then(() => { doneAt = Date.now() }, () => {})
    for (let elapsed = 0; doneAt < 0 && elapsed < 60_000; elapsed += 50) {
      mock.timers.tick(50)
      for (let i = 0; i < 5; i++) await Promise.resolve()
    }
    return doneAt
  } finally {
    mock.timers.reset()
  }
}

test("a backend that answers from 7 s on shows the project within ~1 s of it, not at the next 5 s/8 s step", async () => {
  for (const ready of [4_000, 7_000, 9_000, 12_000, 17_000]) {
    const now = await readyAt(STUDIO_BOOTSTRAP_RECOVERY, ready)
    assert.ok(now >= ready && now - ready <= 1_100, `ready at ${ready} ms, shown at ${now} ms`)
  }
  // The old schedule for the same 7 s backend: shown only at the next step, ~3.8 s later.
  const old = await readyAt({ delays: [250, 750, 1500, 3000, 5000, 8000], budgetMs: 60_000 }, 7_000)
  assert.ok(old - 7_000 > 3_000, `old schedule showed it at ${old} ms`)
})

test("each retry is kept for the boot receipt as code and route shape only", async () => {
  const { recordStudioBootstrapRetry, readStudioBootstrapRetryTrace, resetStudioBootstrapRetryTrace } =
    await import("../../app/studio/_components/boot/codevalancheStudioReadRecovery.ts")
  resetStudioBootstrapRetryTrace()
  recordStudioBootstrapRetry(new StudioReadFailure(503, "native_route_unavailable",
    { route: "c/workspaces/*/conversation", detail: "state_changed" }), 1072.4)
  recordStudioBootstrapRetry(new StudioReadFailure(0, "studio_read_transport_failed", { route: "c/workspaces" }), 1330)
  recordStudioBootstrapRetry(Object.assign(new Error("studio_bootstrap_selection_missing")), 2100)
  recordStudioBootstrapRetry(new StudioReadFailure(409, "a b<c>/../secret project name"), 2200)
  assert.equal(readStudioBootstrapRetryTrace(),
    "1072:503:native_route_unavailable/state_changed@c/workspaces/*/conversation,1330:0:studio_read_transport_failed@c/workspaces,2100:missing,2200:409:abc..secretprojectname")
  for (let i = 0; i < 60; i++) recordStudioBootstrapRetry(new StudioReadFailure(503, "native_route_unavailable", { route: "c/workspaces" }), 3000 + i)
  assert.ok(readStudioBootstrapRetryTrace().length <= 512)
  resetStudioBootstrapRetryTrace()
  assert.equal(readStudioBootstrapRetryTrace(), "")
})

test("a refused read names its route shape and the native reason", async () => {
  const { readStudioJson } = await import("../../app/studio/_components/boot/codevalancheStudioReadRecovery.ts")
  await assert.rejects(readStudioJson("/api/codevalanche/workspaces/cws_123/conversation?slice=1", { method: "GET" },
    async () => Response.json({ ok: false, error: "native_route_unavailable", reason: "state_changed" }, { status: 503 })),
  (error: unknown) => error instanceof StudioReadFailure && error.status === 503
    && error.route === "c/workspaces/*/conversation" && error.detail === "state_changed")
})
