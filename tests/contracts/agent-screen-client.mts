import assert from "node:assert/strict"
import * as client from "../../lib/agent/codevalancheAgentProtocolClient.ts"
import { fetchCodevalancheAgentRunSteps } from "../../lib/agent/codevalancheAgentRunStepsClient.ts"
import { submitQueuedSteerIntent } from "../../app/studio/_components/containers/agentChatQueueAuthorityClient.ts"
import { sendAgentChatLiveEffort, sendAgentChatLiveNativePermission } from "../../app/studio/_components/containers/agentChatLiveNativePermission.ts"

type Sample = { method: string; path: string; status: number; body: Record<string, unknown> }

// A transport cast is no proof. Read the value returned to Studio, then challenge
// precisely that observation with a missing field and an incompatible JSON type.
async function observe(
  value: Sample["body"], key: string, wrong: unknown,
  read: (body: Sample["body"]) => Promise<unknown>, expected: unknown,
) {
  assert.notEqual(expected, undefined)
  assert.deepEqual(await read(value), expected, key)
  const { [key]: removed, ...missing } = value
  assert.notEqual(removed, undefined)
  for (const altered of [missing, { ...value, [key]: wrong }]) {
    assert.notDeepEqual(await read(altered), expected, "unchallenged field " + key)
  }
}

export async function readAgentScreen(runId: string, sample: Sample) {
  const { path, method, status, body } = sample
  const replies = (payload: Sample["body"]): typeof fetch => async (target, init) => {
    const url = new URL(String(target), "https://studio.invalid")
    assert.equal(url.pathname, path)
    assert.equal(init?.method ?? "GET", method)
    return Response.json(payload, { status })
  }
  const tail = path.split("/").at(-1)
  if (tail === "runs" && method === "GET") {
    const read = async (payload: Sample["body"]) =>
      (await client.getCodevalancheAgentRunHistory(replies(payload))).runs.find(item => item.runId === runId)?.nativeRunStatus
    await observe(body, "runs", {}, read, "running")
    return
  }
  if (tail === "steps") {
    await observe(body, "steps", [], async payload =>
      (await fetchCodevalancheAgentRunSteps(runId, replies(payload))).ok, true)
    return
  }
  if (tail === "queued-steer") {
    const snapshot = body.snapshot
    assert.ok(snapshot && typeof snapshot === "object" && "workspaceId" in snapshot && typeof snapshot.workspaceId === "string")
    const workspaceId = snapshot.workspaceId
    const submit = (payload: Sample["body"]) => submitQueuedSteerIntent({
      workspaceId, conversationId: "default", rowId: "pqr_fixture", runId, promptId: "prompt-1", deliveryId: "d1", fetchImpl: replies(payload),
    })
    await observe(body, "status", true, async payload => (await submit(payload)).result.status, "delivered")
    await observe(body, "messageId", [], async payload => (await submit(payload)).result.messageId, "desktop-run-steer:run_q:d1")
    assert.deepEqual((await submit(body)).snapshot?.rows, [])
    return
  }
  if (tail === "permission-mode" || tail === "effort") {
    const send = async (payload: Sample["body"]) => {
      const fetchImpl = replies(payload)
      const answer = tail === "effort"
        ? await sendAgentChatLiveEffort({ runId, effort: "high", modelChoice: { connectionId: "fixture", modelId: "gpt-5", harnessId: "codex" }, fetchImpl })
        : await sendAgentChatLiveNativePermission({ runId, permission: { contractId: "codex", value: ":read-only", native: { permissions: ":read-only" } }, fetchImpl })
      return (answer as { applied?: unknown })?.applied
    }
    await observe(body, "applied", [], send, "next_turn")
    return
  }
  if (tail === "cancel") {
    assert.equal(client.isAgentRunCancelReceiptConsistent(body, runId), true)
    const result = await client.requestCodevalancheAgentRunCancel({ runId }, replies(body))
    assert.equal(result.runId, runId)
    assert.equal(result.ok, true)
    const queue = body.queuePause as Record<string, unknown>
    const { attempted, ...rest } = queue
    assert.equal(typeof attempted, "boolean")
    for (const queuePause of [rest, { ...rest, attempted: 1 }]) {
      assert.equal(client.isAgentRunCancelReceiptConsistent({ ...body, queuePause }, runId), false)
    }
    return
  }
  if (tail === "detail") {
    const detail = body.detail as { ref: { runId: string; seq: number }; chunk: string }
    assert.equal(detail.ref.runId, runId)
    assert.equal(typeof detail.chunk, "string")
    assert.equal(JSON.parse(Buffer.from(detail.chunk, "base64").toString()).seq, detail.ref.seq)
    await observe(body, "detail", [], async payload =>
      (await client.getCodevalancheAgentRunEventDetail(detail.ref, 0, replies(payload))).detail?.chunk, detail.chunk)
    return
  }
  if (tail === "events") {
    await observe(body, "events", {}, async payload =>
      (await client.getCodevalancheAgentRunEvents(runId, replies(payload))).events?.[0]?.kind, "run.started")
    return
  }
  if (tail === "approve" || tail === "question") {
    const read = async (payload: Sample["body"]) => {
      return tail === "approve"
        ? await client.approveCodevalancheAgentRun({ runId, approvalId: "approval_1", scope: "terminal.exec" }, replies(payload))
        : await client.answerCodevalancheAgentUserQuestion({ runId, requestId: "native_codex_question_1", answers: {} }, replies(payload))
    }
    assert.equal(typeof body.nextRunId, "string")
    assert.notEqual(body.nextRunId, runId)
    const result = await read(body)
    assert.equal(result.ok, true)
    assert.equal(result.nextRunId, body.nextRunId)
    const { nextRunId, ...missing } = body
    assert.notEqual(nextRunId, undefined)
    assert.notDeepEqual((await read(missing)).nextRunId, nextRunId)
    const malformed = await read({ ...body, nextRunId: {} })
    assert.equal(malformed.ok, false)
    assert.equal(malformed.error, "invalid_agent_protocol_response")
    assert.equal(malformed.nextRunId, undefined)
    return
  }
  const invoke = async (payload: Sample["body"]) => {
    const send = replies(payload)
    switch (tail) {
      case "runs": return client.startCodevalancheAgentProtocolRun({ workspaceRoot: "/fixture", prompt: "Check" }, send)
      case "run": return client.runCodevalancheAgentNextActions(runId, send)
      case "input": return client.requestCodevalancheAgentTool({ runId, capabilityId: "external_agent.run", providerId: "external-agent", toolInput: { prompt: "Check" } }, send)
      case "recover": return client.requestCodevalancheAgentRunRecovery({ runId, decision: "stop" }, send)
      default: throw new Error("Unprobed native route " + path)
    }
  }
  await observe(body, "runId", [], async payload => (await invoke(payload)).runId, runId)
  assert.equal((await invoke(body)).ok, true)
  if (tail === "recover") assert.equal((await invoke(body)).state?.status, "cancelled")
}
