import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import test, { type TestContext } from "node:test"
import { fileURLToPath } from "node:url"
import { runInNewContext } from "node:vm"
import { build } from "esbuild"
import { codevalancheTauriInternalsStub } from "../../desktop/src-tauri/tests/tauri_internals_stub.mjs"

import { createAgentChatSubmitFixture } from "../_helpers/agentChatSubmitFixture.mts"
const { createAgentChatDesktopProtocolDraftActions } = await import("../../app/studio/_components/containers/agentChatDesktopProtocolDraftActions.ts")
const { createInitialStudioState, studioReducer } = await import("../../app/studio/_state/studioReducer.ts")
const { createEmptyCodevalancheChatKernelState: createEmptyCodevalancheAgentRunState } = await import("../../lib/agent/codevalancheAgentRunStateHelpers.ts")
const { buildCodevalancheAgentRunEventsPage } = await import("../../lib/agent/codevalancheAgentRunEventsPage.ts")
const { isAbortError } = await import("../../lib/ai/abort.ts")
const { startCodevalancheAgentStudioExternalRun } = await import("../../lib/agent/codevalancheAgentStudioClient.ts")
const { buildCodevalancheVoiceTurnPrompt } = await import("../../lib/codevalanche/voice/codevalancheVoiceSpokenReply.ts")
const { notifyCodevalancheDesktopRunCompleted } = await import("../../app/studio/_components/containers/agentChatContainerHelpers.ts")
const { buildAgentChatSubmittedDraftRestoreDecision } = await import("../../app/studio/_components/containers/agentChatSubmittedDraftRestore.ts")
const { buildStudioChatComposerRunDraft, patchStudioChatComposerRunDraft } = await import("../../app/studio/_components/containers/studioComposerRunDraftModel.ts")

const runs = "/api/codevalanche-desktop/agent/runs"
const eventsPage = (afterSeq: 0 | 1) => `${runs}/run_fixture_1/events?afterSeq=${afterSeq}&pageVersion=1&pageSize=128`
const receiptPath = "/api/codevalanche-desktop/agent/admissions/receipt"
const prompt = "Inspect the sample and report its status."
const answer = "The sample is available. Rezultat: țară 🧭."
const permission = { contractId: "codex", value: ":read-only", native: { permissions: ":read-only" } } as const

test("F6 Studio Send client bundles for the browser with its real dependencies", async () => {
  const entry = fileURLToPath(new URL("../../lib/agent/codevalancheAgentStudioClient.ts", import.meta.url))
  const result = await build({ entryPoints: [entry], bundle: true, platform: "browser", format: "esm", write: false })
  assert.equal(result.outputFiles.length, 1)
})

function studio(t: TestContext, options: { interrupted?: boolean; dropReceipt?: boolean; recoverReceipt?: boolean; actualNotification?: boolean; mismatchedTranscript?: boolean } = {}) {
  const trace: string[] = []
  const notificationStages: string[] = []
  const completedHistory: string[] = []
  const settledEffects: string[] = []
  const eventTarget = new EventTarget()
  eventTarget.addEventListener("codevalanche-conversations-changed", () => notificationStages.push("conversations-changed"))
  const window = Object.assign(eventTarget, codevalancheTauriInternalsStub({
    invoke: (command: string) => {
      trace.push(`IPC ${command}`)
      if (command === "notifications_publish") notificationStages.push(command)
      return Promise.resolve(undefined)
    },
    listen: (channel: string) => {
      trace.push(`IPC subscribe ${channel}`)
      return Promise.resolve(() => {})
    },
  }))
  const bridge = readFileSync(new URL("../../desktop/src-tauri/src/desktop-host-bridge.js", import.meta.url), "utf8")
  runInNewContext(bridge
    .replaceAll("__PLATFORM__", "windows")
    .replaceAll("__RENDERER_DRAWS_CONTROLS__", "true")
    .replaceAll("__MOBILE_BRIDGE_AVAILABLE__", "false")
    .replaceAll("__STRIP_HEIGHT__", "36"), { window })
  for (const [name, value] of [["window", window], ["codevalancheDesktop", Reflect.get(window, "codevalancheDesktop")]] as const) {
    const original = Object.getOwnPropertyDescriptor(globalThis, name)
    Object.defineProperty(globalThis, name, { configurable: true, value })
    t.after(() => {
      if (original) Object.defineProperty(globalThis, name, original)
      else Reflect.deleteProperty(globalThis, name)
    })
  }

  const requests: { method: string; path: string; body: unknown }[] = []
  const unexpected: string[] = []
  const receivedRunIds: string[] = []
  const errors: string[] = []
  let admissionNumber = 0
  const admitted = () => requests.find(request => request.method === "POST" && request.path === runs)?.body as {
    admissionKey: string; incidentId: string; workspace: { id: string; rootRef: string; conversationId: string }
  }
  t.mock.method(globalThis, "fetch", async (url: string | URL | Request, init?: RequestInit) => {
    const path = String(url instanceof Request ? url.url : url)
    const method = init?.method ?? (url instanceof Request ? url.method : "GET")
    trace.push(`${method} ${path}`)
    const raw = init?.body ?? (url instanceof Request && url.body ? await url.clone().text() : null)
    requests.push({ method, path, body: typeof raw === "string" ? JSON.parse(raw) : raw })
    if (path === runs) admissionNumber += 1
    const runId = path === runs ? `run_fixture_${options.dropReceipt ? 1 : admissionNumber}` : path.split("/")[5]
    const ok = (status: "running" | "finished") => ({
      ok: true, requestId: "fixture-response", runId, events: [],
      state: { ...createEmptyCodevalancheAgentRunState(), runId, status, nativePermission: permission },
    })
    if (method === "POST" && path === runs && new Headers(init?.headers).get("accept") === "text/event-stream") {
      const command = requests.at(-1)?.body as {
        admissionKey: string; incidentId: string; workspace: { id: string; rootRef: string; conversationId: string }
      }
      if (options.dropReceipt && admissionNumber === 1) throw new TypeError("synthetic transport loss")
      const receipt = {
        ...ok("running"), incidentId: command.incidentId,
        receipt: {
          received: true, runId, admissionKey: command.admissionKey,
          workspaceId: command.workspace.id, workspaceRoot: command.workspace.rootRef.slice("local:".length),
          conversationId: command.workspace.conversationId,
        },
      }
      const final = {
        ...ok("finished"), headSeq: 2, finalText: answer,
        assistantBodySha256: createHash("sha256").update(options.mismatchedTranscript ? "Different body" : answer, "utf16le").digest("hex"),
      }
      const start = {
        v: 1, runId, seq: 1, kind: "run.started", payloadV: 1, ts: "2026-11-19T09:00:00.000Z",
        payload: { actor: { id: "fixture", kind: "local_user" }, permissionSnapshot: [], workspace: command.workspace },
      }
      const finished = {
        v: 1, runId, seq: 2, kind: "run.finished", payloadV: 1, ts: "2026-11-19T09:00:01.000Z", payload: {},
      }
      return new Response([
        `event: send_receipt\ndata: ${JSON.stringify(receipt)}\n\n`,
        `event: agent_event\ndata: ${JSON.stringify(start)}\n\n`,
        ...(options.interrupted ? [] : [
          `event: agent_event\ndata: ${JSON.stringify(finished)}\n\n`,
          `event: final_response\ndata: ${JSON.stringify(final)}\n\n`,
        ]),
      ].join(""), { headers: { "content-type": "text/event-stream" } })
    }
    if ((method === "POST" && path === runs) || path.endsWith("/input")) {
      return Response.json(ok("running"))
    }
    if (method === "POST" && path === receiptPath && options.dropReceipt) {
      if (!options.recoverReceipt) return Response.json({ ok: true, status: "not_found", received: false })
      const sent = admitted()
      return Response.json({ ok: true, status: "accepted", received: true, runId: "run_fixture_1", admissionKey: sent.admissionKey,
        incidentId: sent.incidentId, workspaceId: sent.workspace.id, conversationId: sent.workspace.conversationId })
    }
    if (path.endsWith("/run/stream")) {
      return new Response(`event: final_response\ndata: ${JSON.stringify(ok("finished"))}\n\n`)
    }
    if (method === "GET" && [eventsPage(0), eventsPage(1)].includes(path)) {
      const result = ok("finished")
      const afterSeq = path === eventsPage(0) ? 0 : 1
      const page = buildCodevalancheAgentRunEventsPage({
        runId, afterSeq, pageSize: 128,
        events: [
          { v: 1, runId, seq: 1, kind: "run.started", payloadV: 1, ts: "2026-11-19T09:00:00.000Z",
            payload: { actor: { id: "fixture", kind: "local_user" }, permissionSnapshot: [], workspace: admitted().workspace } },
          { v: 1, runId, seq: 2, kind: "run.finished", payloadV: 1, ts: "2026-11-19T09:00:01.000Z", payload: {} },
        ],
      })
      assert.equal(page.ok, true)
      assert.deepEqual(page.page.events.map(event => event.seq), afterSeq === 0 ? [1, 2] : [2])
      return Response.json({
        ...result,
        events: undefined, // the engine sends a page or the events, never both
        page: page.page,
        state: {
          ...result.state,
          toolCalls: [{
            toolCallId: `external_${runId}`, capabilityId: "external_agent.run", providerId: "external-agent",
            status: "resolved", cancelPolicy: "boundary_only", input: {}, stdout: [], stderr: [],
            output: { assistantMessage: answer },
          }],
        },
      })
    }
    if (method === "GET" && path === "/api/codevalanche-desktop/settings") return Response.json({})
    if (method === "GET" && path === "/api/codevalanche-desktop/usage") return Response.json({})
    if (path.endsWith("/events") || path.endsWith("/run")) return Response.json(ok("finished"))
    unexpected.push(`${method} ${path}`)
    return Response.json({ ok: false, error: "unexpected_fixture_request" }, { status: 503 })
  })

  let state = createInitialStudioState({ previewSession: null })
  const chat = { ...createAgentChatSubmitFixture().entryPorts.chat, agentPrompt: prompt, composerReferences: [] }
  state = { ...state, chat }
  const composerDraftRef = { current: buildStudioChatComposerRunDraft({
    body: prompt, attachments: [], attachmentBatchId: "empty", workspaceRevision: "rev_fixture",
    modelId: "codex:synthetic", reasoningEffort: null, mode: "chat",
  }) }
  let done: Promise<void> | undefined
  const fixture = createAgentChatSubmitFixture({
    entry: { nativePermission: permission, chat, composerDraftRef },
    followUp: { getConversationChatState: () => state.chat },
    ports: {
      dispatchChatActionForConversation: (_key, action) => { state = studioReducer(state, action) },
      runCodevalancheDesktopAgentProtocolDraft: (...args) => {
        done = actions.runCodevalancheDesktopAgentProtocolDraft(...args)
        return done
      },
    },
  })
  const actions = createAgentChatDesktopProtocolDraftActions({
    ...fixture.ports,
    directRunServerRunIdsRef: { current: new Map() },
    captureComposerDraftHydrationState: () => ({ isContentCurrent: () => true }),
    clearDesktopAgentProjectionForNewRun() {},
    resolveRunnableActiveGoalForRun: () => null,
    notifyCodevalancheDesktopRunCompleted: options.actualNotification ? notifyCodevalancheDesktopRunCompleted : async () => {},
    notifyCodevalancheDesktopRunFailed: async () => {},
    setDesktopAgentProjectionForConversation() {},
    setLiveContextOccupancyForConversation() {},
    clearSubmittedComposerDraft() {},
    refreshDesktopAgentRunHistory: () => { settledEffects.push("history-read") },
    publishDesktopAgentRunHistoryItem: (item) => { completedHistory.push(item.runId) },
    abortAgentRunIfContextStale: () => false,
    throwIfAgentRunContextStale() {},
    isAgentRunContextCurrent: () => true,
    isAbortError,
    handleStreamEvent: () => null,
    clearSubmittedLocalChatAttachments() {},
    removeTransientLocalChatEntries: (key, entryIds) =>
      fixture.ports.dispatchChatActionForConversation(key, { type: "chat/removeLocalEntries", entryIds }),
    modelAuthorityIdentity: fixture.ports.latestModelAuthorityIdentityRef.current,
    persistLocalChatEntriesAndReplaceRegeneratedTurn: async () => { settledEffects.push("transcript-sync"); return true },
    requestSettledRunRefresh: () => { settledEffects.push("route-refresh") },
    restoreSubmittedDraftToComposer: (draft, context) => {
      const restored = buildAgentChatSubmittedDraftRestoreDecision({
        draft, runContext: context, activeConversationKey: context.conversationKey,
        renderedConversationId: context.conversationId,
      })
      composerDraftRef.current = patchStudioChatComposerRunDraft({ draft: composerDraftRef.current, patch: restored.composer.patch })
    },
    reportRunOutcome() {},
    markQueuedClaimStarted: async (_context, runId) => { receivedRunIds.push(runId) },
    postGoalActionForConversation: async () => {},
    refreshActiveGoalEvidence: async () => { settledEffects.push("goal-refresh") },
    createRunPresentationScope: () => ({
      setError: (error) => { if (error) errors.push(String(error)) },
      setToast() {},
    }),
  })
  return {
    requests, receivedRunIds, trace, notificationStages, settledEffects, completedHistory,
    get localEntries() { return state.chat.localEntries },
    async send(capturedAt?: string, expectError = false) {
      done = undefined
      const before = errors.length
      const accepted = await fixture.entryActions.handleRunAgentLoop({ preventDefault() {} } as never, null, { capturedAt })
      assert.ok(done, `Send must reach the real desktop draft action (submit outcome: ${accepted})`)
      await done
      await new Promise<void>((resolve) => setImmediate(resolve))
      assert.deepEqual(unexpected, [])
      assert.equal(errors.length - before, expectError ? 1 : 0, errors.join(", "))
    },
  }
}

test("F6 Studio Send emits one effect command, including execution transports", async (t) => {
  const window = studio(t)
  await window.send()

  const { trace } = window
  t.diagnostic(trace.join(", "))
  const effects = trace.filter((entry) => !/^(GET|HEAD|OPTIONS) /.test(entry))
  assert.deepEqual(window.receivedRunIds, ["run_fixture_1"], "the real client adopted the response")
  assert.equal(effects.length, 1, `effect commands from a single Send: ${trace.join(", ")}`)
})

test("F6 uses the existing transcript reader when the final frame cannot confirm it", async (t) => {
  const window = studio(t, { mismatchedTranscript: true })
  await window.send()

  assert.deepEqual(window.trace, [`POST ${runs}`, "GET /api/codevalanche-desktop/usage"])
  assert.deepEqual(window.settledEffects, ["transcript-sync", "route-refresh"])
  assert.ok(window.localEntries.some((entry) => entry.role === "assistant" && entry.body === answer))
})

test("F6 counts the preserved completion notification separately from the Send HTTP request", async (t) => {
  const window = studio(t, { actualNotification: true })
  await window.send()

  assert.deepEqual(window.trace.filter((entry) => !entry.startsWith("GET ")), [`POST ${runs}`, "IPC notifications_publish"])
  assert.deepEqual(window.notificationStages, ["conversations-changed", "notifications_publish"])
  assert.deepEqual(window.completedHistory, ["run_fixture_1"])
  assert.deepEqual(window.settledEffects, [])
  assert.ok(window.localEntries.some((entry) => entry.role === "assistant" && entry.body === answer))
  t.diagnostic(window.trace.join(", "))
})

test("F6 an interrupted Send reattaches by cursor without issuing execution again", async (t) => {
  const window = studio(t, { interrupted: true })
  await window.send()

  assert.deepEqual(window.receivedRunIds, ["run_fixture_1"])
  assert.deepEqual(window.trace.filter((entry) => entry !== "GET /api/codevalanche-desktop/usage"), [`POST ${runs}`, `GET ${runs}/run_fixture_1/events?afterSeq=1&pageVersion=1&pageSize=128`])
  assert.ok(window.localEntries.some((entry) => entry.role === "assistant" && entry.body === answer))
})

test("F6 retry after a lost receipt carries the same command and original submission time", async (t) => {
  const window = studio(t, { dropReceipt: true })
  const firstAt = "2026-11-19T09:00:00.000Z"
  await window.send(firstAt, true)
  await window.send("2026-11-19T09:10:00.000Z")

  const commands = window.requests.filter(({ method, path }) => method === "POST" && path === runs).map(({ body }) => body as { send: { toolInput: { submittedAt: string } } })
  assert.deepEqual(window.trace.filter((entry) => entry !== "GET /api/codevalanche-desktop/usage"), [
    `POST ${runs}`, `POST ${receiptPath}`, "GET /api/codevalanche-desktop/settings", `POST ${runs}`,
  ])
  assert.deepEqual(window.receivedRunIds, ["run_fixture_1"])
  assert.equal(commands[0].send.toolInput.submittedAt, firstAt)
  assert.deepEqual(commands[1], commands[0])
})

test("F6 looks up a receipt lost before it arrived and shows the original run's answer", async t => {
  const window = studio(t, { dropReceipt: true, recoverReceipt: true })
  await window.send()

  assert.deepEqual(window.trace.filter((entry) => entry !== "GET /api/codevalanche-desktop/usage"), [
    `POST ${runs}`, `POST ${receiptPath}`, `GET ${runs}/run_fixture_1/events?afterSeq=0&pageVersion=1&pageSize=128`,
  ])
  assert.deepEqual(window.receivedRunIds, ["run_fixture_1"])
  assert.ok(window.localEntries.some(entry => entry.role === "assistant" && entry.body === answer))
})

test("F6 two Studio Sends with the same text use different command identities", async (t) => {
  const window = studio(t)
  await window.send()
  await window.send()

  const commands = window.requests
    .filter(({ method, path }) => method === "POST" && path === runs)
    .map(({ body }) => body as { admissionKey: string; acceptedPrompt: string; nativePermission: unknown })
  assert.deepEqual(commands.map(({ acceptedPrompt, nativePermission }) => ({ acceptedPrompt, nativePermission })), [
    { acceptedPrompt: prompt, nativePermission: permission },
    { acceptedPrompt: prompt, nativePermission: permission },
  ])
  assert.ok(commands.every(({ admissionKey }) => admissionKey), "each Send must have a retry key")
  assert.notEqual(commands[0]!.admissionKey, commands[1]!.admissionKey)
  t.diagnostic(JSON.stringify(commands.map(({ admissionKey }, index) => ({ admissionKey, runId: window.receivedRunIds[index] }))))
})

test("F6 preserves voice, native selection, workspace context, goal and ordered attachments in Send", async () => {
  const calls: { route: string; body: { acceptedPrompt: string; goal: unknown; engine: Record<string, unknown>; send: unknown } }[] = []
  const received: string[] = []
  const modelChoice = { kind: "agent_default", connectionId: "fixture-account", driverId: "codex", harnessId: "codex" } as const
  const nativeParameter = { name: "service_tier", value: "priority" } as const
  const goal = { id: "goal_fixture", objective: "Inspect the sample.", conversationId: "conv", statusAtStart: "active", evidencePolicyVersion: 1 } as const
  const executionContext = { additionalFolderPaths: ["C:/synthetic/extra"], environment: null }
  const createdAt = "2026-11-19T09:00:00.000Z"
  const result = await startCodevalancheAgentStudioExternalRun({
    workspaceRoot: "C:/synthetic/ws", workspaceId: "ws", conversationId: "conv",
    admissionKey: "draft_voice", incidentId: "draft_voice", prompt, displayPrompt: buildCodevalancheVoiceTurnPrompt(prompt),
    voiceTurn: true, promptCreatedAt: createdAt, nativePermission: permission, nativeParameter,
    modelChoice, reasoningEffort: "high", mode: "plan", goal, executionContext, attachmentBatchId: "batch",
    attachmentIds: ["attachment-b", "attachment-a"],
    fetchImpl: async (route, init) => {
      calls.push({ route, body: JSON.parse(init!.body!) })
      return Response.json({ requestId: "fixture-refusal", ok: false, error: "start_request_conflict" }, { status: 409 })
    },
    onRunStarted: (runId) => { received.push(runId) },
  })
  assert.equal(result.error, "start_request_conflict")
  assert.deepEqual(received, [])
  assert.deepEqual(calls.map(call => call.route), [runs])
  const body = calls[0].body
  assert.equal(body.acceptedPrompt, prompt)
  assert.deepEqual(body.goal, goal)
  assert.deepEqual(body.engine.modelChoice, modelChoice)
  assert.equal("selectedModelId" in body.engine, false)
  assert.deepEqual(body.send, {
    voiceTurn: true, capabilityId: "external_agent.run", providerId: "external-agent",
    toolInput: {
      workspaceRoot: "C:/synthetic/ws", prompt: buildCodevalancheVoiceTurnPrompt(prompt), displayPrompt: prompt,
      nativePermission: permission, nativeParameter, modelChoice, reasoningEffort: "high", mode: "plan",
      executionContext, submittedAt: createdAt, attachmentBatchId: "batch", attachmentIds: ["attachment-b", "attachment-a"],
    },
  })
})

test("F6 preserves the queue v2 binding and its explicit null permission", async () => {
  let command: {
    send: { voiceTurn: boolean; toolInput: { prompt: string; nativePermission: unknown } }
    workspace: { queueClaim: unknown; queueRequest: unknown }
  } | undefined
  const queueClaim = { rowId: "qr_fixture", claimantId: "ui", claimId: "claim_fixture", snapshotSha256: "a".repeat(64) }
  const createdAt = "2026-11-19T09:00:00.000Z"
  const body = buildCodevalancheVoiceTurnPrompt(prompt)
  await startCodevalancheAgentStudioExternalRun({
    workspaceRoot: "C:/synthetic/ws", workspaceId: "ws", conversationId: "conv",
    admissionKey: "draft_queue", incidentId: "draft_queue", prompt: body, displayPrompt: prompt,
    queuePayloadVersion: 2, queueClaim, nativePermission: null, promptCreatedAt: createdAt,
    promptWorkspaceRevision: "revision_fixture", mode: "evaluate",
    fetchImpl: async (_path, init) => {
      command = JSON.parse(init!.body!)
      return Response.json({ requestId: "fixture-refusal", ok: false, error: "fixture_refusal" }, { status: 409 })
    },
  })
  assert.ok(command)
  assert.equal(command.send.voiceTurn, false)
  assert.equal(command.send.toolInput.prompt, body)
  assert.equal(command.send.toolInput.nativePermission, null)
  assert.deepEqual(command.workspace.queueClaim, queueClaim)
  assert.deepEqual(command.workspace.queueRequest, {
    queuePayloadVersion: 2, nativePermission: null, prompt: body, displayPrompt: prompt, submittedAt: createdAt,
    mode: "evaluate", attachmentIds: [], workspaceRevision: "revision_fixture",
  })
})
