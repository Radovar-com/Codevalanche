import assert from "node:assert/strict"
import test from "node:test"
import * as pip from "../../app/studio/computer-use-pip/computerUsePipPolling.ts"

function authority(seq = 1, epoch = 1, appliedState = "active") {
  return { seq, authorityEpoch: epoch, appliedState, preferenceEnabled: true,
    pendingAdmissions: 0, pendingApprovals: 0, inFlightEffects: 0, stopError: null }
}
function active(seq = 1, epoch = 1) {
  return { ok: true, authority: authority(seq, epoch),
    session: { id: "session-A", target: { id: "window-A", title: "Receiver" } },
    observation: { id: "obs-A", targetId: "window-A", capturedAtMs: 1_000,
      screenshot: { mimeType: "image/png", dataBase64: "cG5n" } } }
}
function stopped(seq = 2, epoch = 1) {
  return { ok: true, authority: authority(seq, epoch, "stopped"), session: null, observation: null }
}
function answer(body: unknown): Response { return new Response(JSON.stringify(body), { status: 200 }) }

test("canonical terminal proof ends PiP; image absence alone never does", async () => {
  const terminal = await pip.readComputerUsePipPreview({ fetchImpl: (async () => answer(stopped())) as typeof fetch })
  assert.equal(terminal.outcome, "ended")
  const starting = await pip.readComputerUsePipPreview({ fetchImpl: (async () => answer({ ...stopped(), authority: authority(3, 1, "starting") })) as typeof fetch })
  assert.equal(starting.outcome, "unavailable")
  assert.equal(starting.authority?.appliedState, "starting")
  for (const field of ["pendingAdmissions", "pendingApprovals", "inFlightEffects"] as const) {
    const input = stopped(); input.authority[field] = 1
    assert.notEqual((await pip.readComputerUsePipPreview({ fetchImpl: (async () => answer(input)) as typeof fetch })).outcome, "ended")
  }
})

test("valid capture keeps its timestamp and target for truthful age", async () => {
  const result = await pip.readComputerUsePipPreview({ fetchImpl: (async () => answer(active())) as typeof fetch })
  assert.equal(result.outcome, "active")
  if (result.outcome !== "active") return
  assert.equal(result.preview.capturedAtMs, 1_000)
  assert.equal(result.preview.targetId, "window-A")
})

test("late active answer cannot resurrect a later terminal read", async () => {
  const replies: Array<(response: Response) => void> = []
  const reader = pip.createComputerUsePipReader({ fetchImpl: (() => new Promise<Response>(resolve => replies.push(resolve))) as typeof fetch })
  const old = reader.read(); const current = reader.read()
  replies[1](answer(stopped(20)))
  assert.equal((await current).outcome, "ended")
  replies[0](answer(active(1)))
  assert.equal((await old).outcome, "unavailable")
  reader.dispose()
})

test("authority epoch and seq reject old snapshots and legacy downgrade", async () => {
  const responses = [active(3, 2), active(999, 1), { ...active(3, 2), observation: { ...active().observation, id: "wrong-duplicate" } }, { ...active(), authority: undefined }]
  const reader = pip.createComputerUsePipReader({ fetchImpl: (async () => answer(responses.shift())) as typeof fetch })
  assert.equal((await reader.read()).outcome, "active")
  assert.equal((await reader.read()).outcome, "unavailable")
  const duplicate = await reader.read()
  assert.equal(duplicate.outcome, "active")
  if (duplicate.outcome === "active") assert.equal(duplicate.preview.observationId, "obs-A")
  assert.equal((await reader.read()).outcome, "unavailable")
  reader.dispose()
})

test("A10 R2: cursors order within one runtime instance; a new instance is followed, an unnamed one is a downgrade", async () => {
  const named = (instanceId: string, seq: number, epoch: number) => {
    const value = active(seq, epoch)
    return { ...value, authority: { ...value.authority, instanceId } }
  }
  const responses = [named("boot-1", 9, 4), named("boot-1", 2, 1), active(1, 1), named("boot-2", 1, 1), named("boot-2", 0, 1)]
  const reader = pip.createComputerUsePipReader({ fetchImpl: (async () => answer(responses.shift())) as typeof fetch })
  assert.equal((await reader.read()).outcome, "active")
  assert.equal((await reader.read()).outcome, "unavailable", "same instance, older cursor")
  assert.equal((await reader.read()).outcome, "unavailable", "named instance downgraded to an unnamed authority")
  const restarted = await reader.read()
  assert.equal(restarted.outcome, "active", "a restarted runtime counts from 0 again")
  assert.equal(restarted.authority?.instanceId, "boot-2")
  assert.equal((await reader.read()).outcome, "unavailable", "the new instance's own order still holds")
  reader.dispose()
})

test("disposed reader aborts its request and refuses later fetches", async () => {
  let finish!: (response: Response) => void
  let signal: AbortSignal | undefined
  let calls = 0
  const reader = pip.createComputerUsePipReader({ fetchImpl: ((_url, init) => {
    calls++; signal = init?.signal as AbortSignal
    return new Promise<Response>(resolve => { finish = resolve })
  }) as typeof fetch })
  const pending = reader.read(); reader.dispose()
  assert.equal(signal?.aborted, true)
  finish(answer(active()))
  assert.equal((await pending).outcome, "unavailable")
  assert.equal((await reader.read()).outcome, "unavailable")
  assert.equal(calls, 1)
})

test("age formatter shows elapsed capture time, including hours and future clock skew", () => {
  assert.equal(pip.formatComputerUsePipCaptureAge(1_000, 31_000), "00:30")
  assert.equal(pip.formatComputerUsePipCaptureAge(1_000, 3_601_000), "01:00:00")
  assert.equal(pip.formatComputerUsePipCaptureAge(5_000, 1_000), "00:00")
  assert.equal(pip.formatComputerUsePipCaptureAge(undefined, 1_000), null)
})

test("canonical preview rejects missing session identity and unrenderable capture time", async () => {
  const missingId = { ...active(), session: { target: active().session.target } }
  const invalidTime = { ...active(), observation: { ...active().observation, capturedAtMs: Number.MAX_VALUE } }
  for (const value of [missingId, invalidTime]) {
    const reading = await pip.readComputerUsePipPreview({ fetchImpl: (async () => answer(value)) as typeof fetch })
    assert.equal(reading.outcome, "unavailable")
  }
})
