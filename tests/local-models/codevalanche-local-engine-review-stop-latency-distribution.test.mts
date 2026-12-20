// REV-R15 reviewer measurement: H-L10A-01 bridge latency distribution with the PRODUCTION heartbeat (no override).
// Same apparatus as tests/local-models/codevalanche-local-engine-stop-prefill.test.mts (instrumented engine records when its
// generation connection closes), but N repetitions per door and the client Stop placed at varied phase offsets
// relative to the disconnect probe, reporting every sample. Criterion in the spec: <= 2 s.
import assert from "node:assert/strict"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import { binariesPresent, catalogEntry, readEvents, sleep, startControl, waitFor, writeBackingShim } from "../_helpers/localEngineRepair/engineControlHarness.mts"

const REPS = Number(process.env.REV_REPS ?? 20)
const DOORS = [
  { name: "chat", path: "/v1/chat/completions", body: (p: string) => ({ model: "rev-lat:1b", messages: [{ role: "user", content: p }], stream: true, max_tokens: 8 }) },
  { name: "responses", path: "/v1/responses", body: (p: string) => ({ model: "rev-lat:1b", input: p, stream: true }) },
  { name: "messages", path: "/v1/messages", body: (p: string) => ({ model: "rev-lat:1b", messages: [{ role: "user", content: p }], stream: true, max_tokens: 8 }) },
]

test("REV-R15 H01 latency distribution (default heartbeat)", { timeout: 600_000 }, async (t) => {
  if (binariesPresent()) return t.skip("missing binaries")
  const entry = catalogEntry({ tag: "rev-lat:1b" })
  const eventsFile = path.join(process.env.TEMP ?? os.tmpdir(), `rev-lat-${process.pid}-${Date.now()}.jsonl`)
  const control = await startControl({ label: "rev-lat", catalog: [entry], backingExe: writeBackingShim(path.dirname(eventsFile), eventsFile) })
  const samples: Record<string, number[]> = {}
  try {
    const started = await control.request("POST", "/api/runtime/start", { model: entry.tag }, { timeoutMs: 40_000 })
    assert.equal(started.status, 200, started.text)
    for (let k = 0; k < REPS; k++) {
      for (const door of DOORS) {
        const mark = readEvents(eventsFile).length
        const run = await control.open("POST", door.path, door.body(`lat PREFILL_MS_8000 TOKENS_2`))
        run.res.on("data", () => {}); run.res.on("error", () => {})
        const seen = await waitFor(() => readEvents(eventsFile).slice(mark).find((e) => e.event === "request"), 5_000)
        assert.ok(seen, "engine never saw the request")
        await sleep(1_000 + Math.round((k * 1000) / REPS)) // spread the Stop across the heartbeat phase
        const stopAt = Date.now()
        run.req.destroy()
        const closed = await waitFor(() => readEvents(eventsFile).slice(mark).find((e) => e.event === "connection-closed" && e.id === seen!.id), 9_000)
        ;(samples[door.name] ??= []).push(closed ? closed.t - stopAt : -1)
        await sleep(300)
      }
    }
  } finally {
    await control.stop()
    const summary = Object.fromEntries(Object.entries(samples).map(([k, v]) => {
      const s = [...v].sort((a, b) => a - b)
      return [k, { samples: v, median: s[Math.floor(s.length / 2)], max: s[s.length - 1] }]
    }))
    console.log("STOP->engine-close ms", JSON.stringify(summary))
  }
  for (const [door, values] of Object.entries(samples)) {
    assert.equal(values.length, REPS)
    assert.ok(values.every((ms) => ms >= 0 && ms <= 2000), `${door}: Stop exceeded the production two-second budget: ${values}`)
  }
})
