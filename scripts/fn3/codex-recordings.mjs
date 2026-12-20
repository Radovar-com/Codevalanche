// Rust sends batches on stdin. Decode the full UTF-8 stream before parsing a
// recording: a pipe can split a code point between any two bytes.
import { json } from "node:stream/consumers"

export async function replayStartupNotices(stream) {
  const { createCodexStartupNoticeFilter } = await import("../../lib/desktop/codexCliRunNotificationOwner.ts")
  const recordings = await json(stream)
  return recordings.map(input => {
    const filter = createCodexStartupNoticeFilter(input)
    return input.events.map(event => filter.repeats(event.method, event.params, event.turnStarted))
  })
}

export async function replaySubagentThreads(stream) {
  const { createCodexSubagentThreadForwarder } = await import("../../lib/desktop/codexCliSubagentThreadForwarder.ts")
  const recordings = await json(stream)
  return recordings.map(recording => {
    const output = []
    const forwarder = createCodexSubagentThreadForwarder({ emit: event => output.push(event) })
    for (const event of recording) {
      if (event.root) forwarder.observeRoot(event.method, event.params)
      else forwarder.forward(event.method, event.params, event.threadId)
    }
    return output
  })
}

// The retired subscription adapter checked only terminal errors and failed turns.
// Preserve both representations of a refusal, in wire order, without logging the message.
export async function replaySignInRefusals(events) {
  const { isCodexCliSignInRefusal } = await import("../../lib/desktop/codexCliSignInRefusal.ts")
  const { readCodexCliErrorMessage } = await import("../../lib/desktop/codexCliTransportErrorFrame.ts")
  const results = []
  for (const { method, params } of events) {
    if (method === "error" && !params.willRetry) {
      results.push(isCodexCliSignInRefusal(params, readCodexCliErrorMessage(params) ?? ""))
    } else if (method === "turn/completed") {
      const turn = params.turn
      results.push(turn.status === "failed" && isCodexCliSignInRefusal(turn, readCodexCliErrorMessage(turn) ?? ""))
    }
  }
  return results
}

// Use only the recorded frames and probe outcomes. Expected verdicts come
// from the independent local-engine fixture read by the native tests.
export async function replayLocalEngineRetries({ messages, watch }) {
  const { buildCodevalancheLocalEngineDeathMessage, createCodevalancheLocalEngineDeathWatch } =
    await import("../../lib/desktop/local-models/codevalancheDesktopLocalEngineDeathWatch.ts")
  const results = []
  for (const { frames, probes } of watch) {
    const verdicts = []
    let index = 0
    const observer = createCodevalancheLocalEngineDeathWatch({
      async probeEngineReachable() {
        const result = probes[index++]
        if (result === "throw") throw new Error("recorded probe failure")
        return result
      },
      onEngineGone: verdict => verdicts.push(verdict),
    })
    for (const frame of frames) {
      observer.observeRetryFrame(frame)
      await observer.idle()
    }
    results.push({ verdicts, settled: observer.settled() })
  }
  return { messages: messages.map(buildCodevalancheLocalEngineDeathMessage), watch: results }
}

// Route approval questions only. Replies terminate at an in-memory session;
// no recorded tool, command, or file operation is ever dispatched.
export async function replayApproval({ id, method, params }, decision) {
  if (!["item/permissions/requestApproval", "item/fileChange/requestApproval", "item/commandExecution/requestApproval"].includes(method)
    || !["deny", "allow_once", "allow_session"].includes(decision)) throw new Error("unsupported approval replay")

  const { createCodexCliServerRequestRouter } = await import("../../lib/desktop/codexCliServerRequestRouter.ts")
  const { resolveCodevalancheDesktopNativeApproval } = await import("../../lib/desktop/codevalancheDesktopNativeApprovalBridge.ts")
  const controller = new AbortController()
  const runId = "replay-" + crypto.randomUUID()
  const response = Promise.withResolvers()
  let prompt
  const route = createCodexCliServerRequestRouter({
    runId, traceRunId: runId, workspaceRoot: process.cwd(), signal: controller.signal,
    getThreadId: () => params.threadId, getTurnId: () => params.turnId,
    pendingFileChangePaths: new Map(),
    emitProtocolEvent() {},
    emitApprovalRequested(value) { prompt = value },
    getSession: () => ({ respond(replyId, result, error) { response.resolve({ replyId, result, error }) } }),
  })
  try {
    route(id, method, params)
    if (!prompt || prompt.nativeRequest.method !== method) throw new Error("missing approval prompt")
    const { approvalId, scope } = prompt
    const accepted = resolveCodevalancheDesktopNativeApproval({ runId, approvalId, scope, decision })
    if (!accepted) throw new Error("missing approval waiter")
    const { replyId, result, error } = await response.promise
    if (replyId !== id || error) throw new Error("invalid approval response")
    return { scope, result }
  } finally {
    controller.abort()
  }
}
