// Input bodies are decoded JSON from the synthetic Rust receipts.
import assert from "node:assert/strict"

import { runState } from "../../../lib/agent/codevalanchePassiveReads.ts"
import { getCodevalancheAgentRunHistory } from "../../../lib/agent/codevalancheAgentProtocolClient.ts"
import { historyPolicy } from "../../../lib/agent/codevalancheProtocolReads.ts"
import { agentMessageRoutes } from "../../../lib/generated/contracts/agent-message/index.ts"

export async function consume(id, { status, body, index }) {
  const size = id === "runs.read" ? 7 : id === "runs.list" ? 4 : 0
  if (!Number.isInteger(index) || index < 0 || index >= size) {
    throw new RangeError("Unknown native sample " + id + "/" + index)
  }
  const response = body === undefined || [204, 205, 304].includes(status)
    ? new Response(null, { status })
    : Response.json(body, { status })

  if (id === "runs.read") {
    // The inspection consumer requires HTTP 200. runState returns only state or null.
    if (!response.ok || response.status !== 200) return "refusal"
    const state = runState(response.ok, await response.json().catch(() => null), "r")
    return state === null ? "refusal" : "ok"
  }

  const calls = []
  const result = await getCodevalancheAgentRunHistory(async (url, init) => {
    calls.push([url, init.method, init.cache])
    return response
  })
  assert.deepEqual(calls, [[agentMessageRoutes[id].path, "GET", "no-store"]])
  if (result.ok) return "ok"
  return result.error === historyPolicy.errors[1] ? "invalid" : "refusal"
}
