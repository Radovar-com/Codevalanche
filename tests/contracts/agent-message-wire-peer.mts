import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import {
  runCodevalancheAgentNextActionsStreamed,
  startCodevalancheAgentProtocolRun,
} from "../../lib/agent/codevalancheAgentProtocolClient.ts"
import { observeCodevalancheAgentRunStream } from "../../lib/agent/codevalancheAgentProtocolStreamClient.ts"

const { runId, bytes, input, afterSeq = 0, observedSeq } = JSON.parse(readFileSync(0, "utf8"))
const mode = process.argv[2]
const fetchImpl = async () => new Response(Uint8Array.from(bytes), {
  headers: { "content-type": "text/event-stream" },
})
switch (mode) {
  case "execute": {
    const response = await runCodevalancheAgentNextActionsStreamed(runId, { fetchImpl, onEvent: () => {} })
    assert.equal(response.ok, true)
    assert.equal(response.runId, runId)
    break
  }
  case "observe": {
    const seen: number[] = []
    const response = await observeCodevalancheAgentRunStream(runId, {
      fetchImpl, afterSeq, onEvent: event => seen.push(event.seq),
    })
    assert.deepEqual(response, { kind: "settled" })
    if (observedSeq !== undefined) assert.deepEqual(seen, observedSeq)
    break
  }
  case "start": {
    await startCodevalancheAgentProtocolRun(input, async (path, init) => {
      process.stdout.write(JSON.stringify({ path, method: init?.method, body: JSON.parse(init?.body ?? "") }))
      return Response.json({ ok: true, requestId: "fixture" })
    })
    break
  }
  default:
    throw new Error(`Unknown contract probe: ${mode}`)
}
