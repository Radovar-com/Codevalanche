import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { observeCodevalancheAgentRunningWorkStream } from "../../lib/agent/codevalancheAgentProtocolStreamClient.ts"

const source = readFileSync(0, "utf8")
async function consume(bytes: string) {
  const events: unknown[] = []
  const result = await observeCodevalancheAgentRunningWorkStream({
    signal: new AbortController().signal,
    fetchImpl: async (url, init) => {
      assert.equal(url, "/api/codevalanche-desktop/agent/live/stream")
      assert.equal(init?.method, "GET")
      return new Response(bytes, { headers: { "content-type": "text/event-stream" } })
    },
    onFrame(frame) {
      events.push(frame.kind === "snapshot" ? [frame.seq, frame.rows[0]?.runId] : [frame.seq, frame.deleted])
      return "accepted"
    },
  })
  return { events, result }
}

assert.deepEqual(await consume(source), { events: [[4, "run_a"], [5, ["run_a"]]], result: { kind: "closed" } })
for (const key of ["rows", "deleted"]) {
  for (const wrong of [undefined, 1]) {
    const altered = source.replace(/^data: (.*)$/gm, (_, raw) => {
      const frame = JSON.parse(raw)
      if (Object.hasOwn(frame, key)) frame[key] = wrong
      return "data: " + JSON.stringify(frame)
    })
    assert.deepEqual((await consume(altered)).result, { kind: "lagged" }, key)
  }
}
