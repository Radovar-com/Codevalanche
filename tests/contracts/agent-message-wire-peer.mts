import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import {
  lookupCodevalancheAgentSendReceipt,
  runCodevalancheAgentNextActionsStreamed,
  startCodevalancheAgentProtocolRun,
} from "../../lib/agent/codevalancheAgentProtocolClient.ts"
import { observeCodevalancheAgentRunStream } from "../../lib/agent/codevalancheAgentProtocolStreamClient.ts"

const { runId, bytes, input, afterSeq = 0, observedSeq } = JSON.parse(readFileSync(0, "utf8"))
const mode = process.argv[2]
const stream = (data: Uint8Array) => async () => new Response(data, {
  headers: { "content-type": "text/event-stream" },
})
const fetchImpl = stream(Uint8Array.from(bytes ?? []))
function alterFinal(key: string, value: unknown) {
  let changed = false
  const frames = Buffer.from(bytes).toString().replace(/^data: ?(.*)$/gm, (line, raw) => {
    const data = JSON.parse(raw)
    if (!Object.hasOwn(data, key) || (key === "runId" && data.ok !== true)) return line
    changed = true
    data[key] = value
    return "data: " + JSON.stringify(data)
  })
  assert.ok(changed, key)
  return stream(Buffer.from(frames))
}
switch (mode) {
  case "restart": {
    const { recordCodevalancheRestartIntent, withdrawCodevalancheRestartIntent } =
      await import("../../app/studio/_components/codevalancheStudioRestartGateModel.ts")
    const [receipt, withdrawn] = input
    const calls: unknown[] = []
    const send: typeof fetch = async (url, init) => {
      calls.push([String(url), init?.method, init?.body && JSON.parse(String(init.body))])
      return Response.json(init?.method === "POST" ? receipt : withdrawn)
    }
    assert.equal(await recordCodevalancheRestartIntent({ reason: "update", fetchImpl: send }), true)
    await withdrawCodevalancheRestartIntent({ fetchImpl: send })
    const path = "/api/codevalanche-desktop/agent/restart-intent"
    assert.deepEqual(calls, [[path, "POST", { reason: "update" }], [path, "DELETE", undefined]])
    for (const bad of [{ runs: receipt.runs }, { ...receipt, ok: "true" }]) {
      assert.equal(await recordCodevalancheRestartIntent({
        reason: "update", fetchImpl: async () => Response.json(bad),
      }), false)
    }
    break
  }
  case "recovery": {
    const { readRecoveryStateAnswer } = await import("../../lib/agent/codevalancheRunRecoveryRead.ts")
    const { agentMessageRoutes } = await import("../../lib/generated/contracts/agent-message/index.ts")
    const route = agentMessageRoutes["runs.recoveryState"]
    assert.equal(route.method, "GET")
    assert.equal(route.path(runId), input.path)
    const { choices, ...legacy } = input.body
    assert.deepEqual(choices, [])
    assert.deepEqual(readRecoveryStateAnswer(input.body)?.choices, [])
    assert.equal(readRecoveryStateAnswer(input.body)?.outcomeUnknown, false)
    assert.equal(readRecoveryStateAnswer(legacy)?.choices, undefined)
    assert.equal(readRecoveryStateAnswer({ ...legacy, choices: "stop" }), null)
    assert.equal(readRecoveryStateAnswer({ ...input.body, ok: undefined }), null)
    break
  }
  case "attachment": {
    const { resolveRoute } = await import("../../desktop/bridge/policy.mjs")
    const { createBrowserRemoteFilesFetch } = await import("../../lib/browser-remote/browserRemoteFiles.ts")
    const { buildStoredChatAttachmentPreviewUrl } = await import("../../app/studio/_components/containers/studioChatAttachmentModel.ts")
    const { workspaceId, receipt, path, status, headers } = input
    const { readWorkspaceAttachment } = await import("../../lib/agent/codevalancheChatAttachments.ts")
    const { readStudioComposerPastedAttachmentText } = await import("../../app/studio/_components/codevalancheStudioComposerPasteModel.ts")
    const { agentMessageRoutes } = await import("../../lib/generated/contracts/agent-message/index.ts")
    const posted = agentMessageRoutes["chatAttachments.upload"]
    assert.equal(posted.path, path)
    assert.equal(posted.method, "POST")
    const upload = resolveRoute("POST", "/companion/attachments")
    assert.equal(upload.upstreamPath, path)
    assert.equal(input.uploadStatus, 201)
    assert.equal(receipt.ok, true)
    const { id, ...summary } = receipt.attachment
    assert.deepEqual(summary, { batchId: "batch", fileName: "x.txt", mimeType: "text/plain", sizeBytes: 5, kind: "document" })
    assert.equal(typeof id, "string")
    const stored = await readWorkspaceAttachment(Response.json(receipt, { status: input.uploadStatus }), "batch", summary)
    assert.deepEqual(stored, { ok: true, attachment: receipt.attachment })
    for (const [code, batch] of [[202, "batch"], [201, "different"]] as const) {
      assert.equal((await readWorkspaceAttachment(Response.json(receipt, { status: code }), batch, summary)).ok, false)
    }
    const preview = buildStoredChatAttachmentPreviewUrl(workspaceId, id)
    assert.ok(preview)
    for (const bad of [{}, { id: [id, id] }]) {
      assert.notEqual(buildStoredChatAttachmentPreviewUrl(workspaceId, Reflect.get(bad, "id")), preview)
    }
    const read = (body: unknown, sentHeaders: Record<string, string>) => createBrowserRemoteFilesFetch({
      origin: "https://studio.invalid",
      transport: { async request(message) {
        assert.equal(message.responseMode, "bytes")
        assert.equal(message.method, "GET")
        assert.equal(resolveRoute(message.method, message.path).upstreamPath,
          path + "?workspaceId=" + encodeURIComponent(workspaceId) + "&attachmentId=" + encodeURIComponent(id))
        return { body, headers: sentHeaders, status }
      } },
    })(preview)
    const asset = Uint8Array.from(input.bytes)
    const response = await read(asset, headers)
    assert.equal(response?.status, 200)
    assert.equal(response?.headers.get("Content-Type"), "text/plain")
    assert.equal(await response?.text(), "hello")
    const text = await readStudioComposerPastedAttachmentText({
      workspaceId, attachment: { id, largePaste: { charCount: 5, byteCount: 5, lineCount: 1 } },
      fetchImpl: async (target, init) => {
        assert.equal(target, preview)
        assert.equal(init?.method, agentMessageRoutes["chatAttachments.read"].method)
        const reply = await read(asset, headers)
        assert.ok(reply)
        return reply
      },
    })
    assert.equal(text, "hello")
    for (const bad of [undefined, "hello"]) assert.equal((await read(bad, headers))?.status, 502)
    assert.equal((await read(asset, {}))?.status, 502)
    assert.equal((await read(asset, { "Content-Type": "text/html" }))?.status, 502)
    break
  }
  case "close":
  case "subagent": {
    const original = globalThis.fetch
    const calls: unknown[] = []
    const reply = (status: number, body: unknown) => {
      globalThis.fetch = async (target, init) => {
        calls.push([String(target), init?.method, JSON.parse(String(init?.body))])
        return Response.json(body, { status })
      }
    }
    try {
      reply(input.status, input.body)
      if (mode === "close") {
        const { closeCodevalancheStudioProjectWorkspace } = await import("../../app/studio/_components/codevalancheStudioProjectTabClose.ts")
        const close = () => closeCodevalancheStudioProjectWorkspace(input.request.workspaceId)
        await close()
        assert.deepEqual(calls, [[input.path, "POST", input.request]])
        for (const bad of [{}, { ok: "true" }]) {
          reply(input.status, bad)
          await assert.rejects(close)
        }
      } else {
        const { sendSubagentControl } = await import("../../lib/agent/codevalancheSubagentControlClient.ts")
        const { childId, ...command } = input.request
        const send = () => sendSubagentControl(runId, childId, command)
        assert.equal(await send(), false)
        assert.deepEqual(calls, [["/api/codevalanche-desktop/agent/runs/" + encodeURIComponent(runId) + "/subagents", "POST", input.request]])
        // This screen consumes status only. The Rust probe pins the refusal body.
        reply(200, { ok: true })
        assert.equal(await send(), true)
      }
    } finally { globalThis.fetch = original }
    break
  }
  case "steer": {
    const { createSteerClientHttpReceiptPort, computeSteerClientBodyIdentity } = await import("../../lib/agent/codevalancheSteerClientReceipt.ts")
    const { tenantId, userId, workspaceId, body, status } = input
    const identity = { authorityKey: "fixture", tenantId, userId, workspaceId, conversationId: "default",
      intentId: "d1", runId, turnId: null, harnessId: "claude-code", driverId: "opaque", accountKey: "fixture", modelId: "opaque" }
    const bodyIdentity = await computeSteerClientBodyIdentity("words")
    const record = { version: 1, key: "key", namespace: "fixture", identity, draftRevision: "1", message: "words",
      materials: [], bodyIdentity, attachmentSnapshot: null, phase: "inflight", createdAt: body.createdAt,
      attemptId: null, receipt: null, reason: null } as const
    const port = createSteerClientHttpReceiptPort({ isCurrent: () => true, fetchImpl: async (target, init) => {
      assert.equal(target, "/api/codevalanche-desktop/agent/runs/" + encodeURIComponent(runId) + "/steer")
      assert.equal(init?.method, "POST")
      assert.deepEqual(JSON.parse(String(init.body)), { message: "words", messageId: "d1", materials: [], action: "deliver" })
      return Response.json(body, { status })
    } })
    assert.deepEqual(await port.inspect(await port.send(record), record), { kind: "refused", identity, bodyIdentity, reason: "stdin_closed" })
    const { refusal, ...missing } = body.receipt
    assert.equal(refusal, "stdin_closed")
    for (const receipt of [missing, { ...missing, refusal: [] }]) {
      assert.equal((await port.inspect({ ...body, receipt }, record)).kind, "unknown")
    }
    break
  }
  case "screen": {
    const { readAgentScreen } = await import("./agent-screen-client.mts")
    for (const sample of input) await readAgentScreen(runId, sample)
    break
  }
  case "receipt": {
    const { scope, before, after } = input
    const lookup = (payload: unknown) => lookupCodevalancheAgentSendReceipt(
      scope, async () => Response.json(payload), new AbortController().signal,
    )
    assert.deepEqual(await lookup(before), { runId, phase: "unclaimed" })
    assert.deepEqual(await lookup(after), { runId, phase: "terminal" })
    const { runId: id, ...withoutId } = after
    assert.equal(await lookup(withoutId), null)
    assert.equal(await lookup({ ...withoutId, runId: [id] }), null)
    break
  }
  case "running": {
    const { readCodevalancheRunsARestartWouldStop } = await import("../../app/studio/_components/codevalancheStudioRestartGateModel.ts")
    const read = (payload: unknown) => readCodevalancheRunsARestartWouldStop({
      fetchImpl: async () => Response.json(payload),
    })
    const [working, settled] = input
    assert.deepEqual(await read(working), { known: true, count: 1 })
    assert.deepEqual(await read(settled), { known: true, count: 0 })
    const { runs, ...missing } = working
    assert.ok(Array.isArray(runs))
    for (const bad of [missing, { ...missing, runs: 1 }]) assert.equal((await read(bad)).known, false)
    break
  }
  case "execute": {
    const response = await runCodevalancheAgentNextActionsStreamed(runId, { fetchImpl, onEvent: () => {} })
    assert.equal(response.ok, true)
    assert.equal(response.runId, runId)
    for (const wrong of [undefined, [runId]]) {
      const bad = await runCodevalancheAgentNextActionsStreamed(runId, {
        fetchImpl: alterFinal("runId", wrong), onEvent: () => {},
      })
      assert.ok(!bad.ok || bad.runId !== runId)
    }
    break
  }
  case "observe": {
    const seen: number[] = []
    const response = await observeCodevalancheAgentRunStream(runId, {
      fetchImpl, afterSeq, onEvent: event => seen.push(event.seq),
    })
    assert.deepEqual(response, { kind: "settled" })
    if (observedSeq !== undefined) assert.deepEqual(seen, observedSeq)
    for (const wrong of [undefined, ["settled"]]) {
      const bad = await observeCodevalancheAgentRunStream(runId, {
        fetchImpl: alterFinal("reason", wrong), afterSeq, onEvent: () => {},
      })
      // An end without a readable reason proves nothing: the screen reads the run again.
      assert.deepEqual(bad, { kind: "lagged" })
    }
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
