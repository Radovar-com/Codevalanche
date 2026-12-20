import assert from "node:assert/strict"
import test from "node:test"

import { loadWholeModule } from "../_helpers/repair-r13/searchReplaceHookHarness.mts"

// The runtime install has no progress event channel, so its status is re-read on the shared
// quiet fallback timer (never a setInterval) every 5 s, and the read stops when the install settles.
test("the runtime install re-reads its status every 5 s on the quiet timer and stops when it settles", async () => {
  let finishInstall: (value: { ok: boolean }) => void = () => {}
  const install = new Promise<{ ok: boolean }>(resolve => { finishInstall = resolve })
  const actions = loadWholeModule("app/studio/settings/_components/codevalancheDesktopLocalAiSectionActions.ts", {
    "./codevalancheDesktopLocalAiSectionHelpers": { installCodevalancheDesktopLocalAiInferenceRuntime: () => install },
  })
  const scheduled: Array<{ run: () => void; delayMs: number; cancelled: boolean }> = []
  const scheduleStatusRead = (run: () => void, delayMs: number) => {
    const entry = { run, delayMs, cancelled: false }
    scheduled.push(entry)
    return () => { entry.cancelled = true }
  }
  const reads: unknown[] = []
  const installing: boolean[] = []
  const promiseRef = { current: null }
  const running = actions.installCodevalancheLocalAiInferenceRuntimeAndRetry({
    model: null,
    inferenceRuntimeInstallPromiseRef: promiseRef,
    setInstallingInferenceRuntime: (value: boolean) => installing.push(value),
    loadLocalAiStatus: async (options: unknown) => { reads.push(options) },
    runLocalAiAction: async () => ({ ok: true }),
    scheduleStatusRead,
  })

  assert.equal(scheduled.length, 1)
  assert.equal(scheduled[0].delayMs, 5_000)
  scheduled[0].run()
  assert.deepEqual(reads, [{ background: true }])
  assert.equal(scheduled.length, 2, "the next read is scheduled after each read")
  assert.equal(scheduled[1].delayMs, 5_000)

  finishInstall({ ok: true })
  const result = await running
  assert.equal(result.ok, true)
  assert.equal(scheduled[1].cancelled, true, "the pending read is cancelled when the install settles")
  assert.equal(scheduled.length, 2)
  assert.deepEqual(installing, [true, false])
  assert.equal(promiseRef.current, null)
})
