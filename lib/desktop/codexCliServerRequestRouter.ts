import { isSupabaseTool, readCodevalancheSupabaseToolRunner } from "./supabase/codevalancheSupabaseToolCatalog.ts"
import path from "node:path"

import type { CodevalancheAgentRunOwnerStreamEmitter } from "../agent/codevalancheAgentRunOwner.ts"
import { CODEVALANCHE_PREVIEW_START_APPROVAL_REASON } from "../agent/codevalancheAgentPreviewStartApproval.ts"
import {
  executeCodevalanchePeerTool,
  isCodevalanchePeerToolName,
  listCodevalanchePeerMcpTools,
  projectCodevalanchePeerCodexResult,
  type CodevalancheDesktopPeerHostResolver,
} from "./codevalancheDesktopPeerTools.ts"
import {
  executeCodevalanchePreviewTool,
  isCodevalanchePreviewToolName,
  listCodevalanchePreviewMcpTools,
  projectCodevalanchePreviewCodexResult,
  type CodevalancheDesktopPreviewHostResolver,
  type CodevalanchePreviewStartAuthorization,
} from "./codevalancheDesktopPreviewTools.ts"
import {
  executeCodevalancheWakeTool,
  isCodevalancheWakeToolName,
  listCodevalancheWakeMcpTools,
  projectCodevalancheWakeCodexResult,
  type CodevalancheDesktopWakeHostResolver,
} from "./codevalancheDesktopWakeTools.ts"
import {
  executeCodevalancheBrowserTool,
  isCodevalancheBrowserToolName,
  listCodevalancheBrowserMcpTools,
  projectCodevalancheBrowserCodexResult,
  type CodevalancheDesktopBrowserHostResolver,
} from "./codevalancheDesktopBrowserTools.ts"
import {
  executeCodevalancheComputerUseTool,
  isCodevalancheComputerUseToolName,
  listCodevalancheComputerUseMcpTools,
  projectCodevalancheComputerUseCodexResult,
} from "./codevalancheDesktopComputerUseTools.ts"
import type { CodevalancheDesktopComputerUseHostPort } from "./codevalancheDesktopComputerUseAuthority.ts"
import { spillCodevalancheToolOutput } from "./codevalancheDesktopToolOutputSpill.ts"
import { CODEVALANCHE_TOOL_GUIDE_NAME, projectCodevalancheToolGuideCodexResult, readCodevalancheToolGuide } from "./codevalancheDesktopProgressiveToolDisclosure.ts"
import { waitForCodevalancheDesktopNativeApproval } from "./codevalancheDesktopNativeApprovalBridge.ts"
import {
  buildCodexPermissionsApprovalResponse,
  CODEX_PERMISSIONS_APPROVAL_METHOD,
  codexPermissionsRequestAsksForNetwork,
  describeCodexPermissionsRequest,
} from "./codexCliPermissionsApproval.ts"
import { buildCodexCliUserQuestionResponse, readCodexCliUserQuestion, type CodexCliRelayedUserQuestion } from "./codexCliUserQuestion.ts"
import type { CodevalancheDesktopCodexCliAppServerSession } from "./codevalancheDesktopCodexCliAppServerProcess.ts"
import { traceCodevalancheRun } from "./codevalancheDesktopRunTrace.ts"
import type { CodexProjectsInstalledOffer } from "./codexCliRunThread.ts"
import { isRecord } from "../isRecord.ts"

type CodexServerSession = Pick<CodevalancheDesktopCodexCliAppServerSession, "respond" | "request">

/** Route one app-server request, leaving native process ownership with the provider. */
export function createCodexCliServerRequestRouter(input: {
  runId: string | undefined
  traceRunId: string
  workspaceRoot: string
  signal: AbortSignal
  getSession: () => CodexServerSession | null
  getTurnId: () => string | null
  getThreadId: () => string | null
  emitProtocolEvent: (method: string, params: unknown) => void
  emitApprovalRequested: CodevalancheAgentRunOwnerStreamEmitter["approvalRequested"]
  /** N1-01: an approval the app-server settled itself (`serverRequest/resolved`) leaves the run. */
  emitApprovalWithdrawn?: (approvalId: string) => void
  computerUseOffered: boolean
  computerUseHost?: CodevalancheDesktopComputerUseHostPort
  previewHost?: Awaited<ReturnType<CodevalancheDesktopPreviewHostResolver>>
  wakeHost?: Awaited<ReturnType<CodevalancheDesktopWakeHostResolver>>
  peerHost?: Awaited<ReturnType<CodevalancheDesktopPeerHostResolver>>
  /** Private actual fresh-thread installation. Missing/refused proof never falls back to the current Projects offer. */
  getProjectsInstalledOffer?: () => CodexProjectsInstalledOffer | null
  browserHost?: Awaited<ReturnType<CodevalancheDesktopBrowserHostResolver>>
  pendingFileChangePaths: Map<string, readonly string[]>
  pendingUserQuestion: { current: CodexCliRelayedUserQuestion | null }
  canRelayQuestion: () => boolean
  /** #104: the live question card, when this run can hold a question open in its turn. */
  askUserQuestion?: CodevalancheAgentRunOwnerStreamEmitter["askUserQuestion"]
  /** #104 / N1-01: questions and approvals waiting in their turn, by JSON-RPC id; `serverRequest/resolved` aborts one. */
  liveUserQuestions?: Map<string, AbortController>
  setInteractiveLimitation: (method: string) => void
  turnSteerTimeoutMs: number | undefined
  defaultTurnSteerTimeoutMs: number
}): (id: string | number, method: string, params: unknown) => void {
  /** SEC-01: the person's "for this session" answer to `preview_start`, for this run only. */
  let previewStartApprovedForSession = false
  const respond: CodexServerSession["respond"] = (id, result, error) => {
    try {
      input.getSession()?.respond(id, result, error)
    } catch {
      // A native session may close while an approval or tool promise settles.
      // Nothing can be delivered to that transport; the run owns its outcome.
      traceCodevalancheRun(input.traceRunId, "server_request.response_unavailable", {})
    }
  }
  /**
   * N1-01: the person's answer to a native approval, unless the app-server
   * settles the request itself first (`serverRequest/resolved`): its card then
   * leaves the run and nothing is answered for it, as for a question (#104).
   */
  const answerApproval = (id: string | number, approvalId: string, method: string, scope: Parameters<typeof waitForCodevalancheDesktopNativeApproval>[0]["scope"], answer: (decision: Awaited<ReturnType<typeof waitForCodevalancheDesktopNativeApproval>>) => unknown) => {
    const withdrawn = new AbortController()
    const key = String(id)
    input.liveUserQuestions?.set(key, withdrawn)
    withdrawn.signal.addEventListener("abort", () => input.emitApprovalWithdrawn?.(approvalId), { once: true })
    void waitForCodevalancheDesktopNativeApproval({
      runId: input.runId || "",
      approvalId,
      harnessId: "codex",
      method,
      scope,
      signal: AbortSignal.any([input.signal, withdrawn.signal]),
    }).then((decision) => {
      respond(id, answer(decision))
    }).catch((error) => {
      if (!withdrawn.signal.aborted) respond(id, undefined, { code: -32002, message: error instanceof Error ? error.message : "native_approval_bridge_failed" })
    }).finally(() => {
      if (input.liveUserQuestions?.get(key) === withdrawn) input.liveUserQuestions.delete(key)
    })
  }
  return (id, method, params) => {
    input.emitProtocolEvent(method, params)
    // Client services carry no policy: answering them preserves the native
    // app-server's transport behavior.
    if (method === "currentTime/read") {
      respond(id, { currentTimeAt: Math.floor(Date.now() / 1000) })
      return
    }
    const runSupabaseTool = readCodevalancheSupabaseToolRunner()
    if (method === "item/tool/call" && input.runId && runSupabaseTool && isRecord(params) && isSupabaseTool(params.tool)) {
      void runSupabaseTool({runId:input.runId,harnessId:"codex",signal:input.signal,emit:{approvalRequested:input.emitApprovalRequested}},input.workspaceRoot,params.tool,isRecord(params.arguments)?params.arguments:{})
        .then(result=>respond(id,{success:!result.isError,contentItems:result.content.map(part=>({type:"inputText",text:part.text}))}))
      return
    }
    // W6 item 7: the full description of one of our tools, read from our own
    // definitions. Answered whatever the switch says now: a resumed thread
    // keeps the tools it was started with.
    if (method === "item/tool/call" && isRecord(params) && params.tool === CODEVALANCHE_TOOL_GUIDE_NAME) {
      respond(id, projectCodevalancheToolGuideCodexResult(input.peerHost?.projects || input.peerHost?.legacyEnabled === false
        ? readCodevalancheToolGuide(params.arguments, [
          ...(input.peerHost ? listCodevalanchePeerMcpTools(input.peerHost) : []),
          ...(input.computerUseOffered ? listCodevalancheComputerUseMcpTools() : []),
          ...(input.browserHost ? listCodevalancheBrowserMcpTools(input.browserHost.screenshotSupported) : []),
          ...(input.previewHost ? listCodevalanchePreviewMcpTools(input.previewHost.androidOffered === true) : []),
          ...(input.wakeHost ? listCodevalancheWakeMcpTools(input.wakeHost.monitorsOffered) : []),
        ])
        : readCodevalancheToolGuide(params.arguments)))
      return
    }
    if (method === "item/tool/call" && input.previewHost && isRecord(params) && isCodevalanchePreviewToolName(params.tool)) {
      const previewHost = input.previewHost
      const previewTool = params.tool
      const previewArguments = isRecord(params.arguments) ? params.arguments : {}
      const runPreview = (startAuthorization?: CodevalanchePreviewStartAuthorization) =>
        executeCodevalanchePreviewTool({ host: previewHost, runId: input.runId!, workspaceRoot: input.workspaceRoot, tool: previewTool, arguments: previewArguments, signal: input.signal, ...(startAuthorization ? { startAuthorization } : {}) })
          .then((result) => spillCodevalancheToolOutput(projectCodevalanchePreviewCodexResult(result), { family: "preview", tool: previewTool, runId: input.runId! }))
          .then((projected) => respond(id, projected))
          .catch((error) => respond(id, projectCodevalanchePreviewCodexResult({ ok: false, error: error instanceof Error ? error.message : "preview_tool_failed" })))
      if (previewTool !== "preview_start") {
        void runPreview()
        return
      }
      // SEC-01 (22 Oct 2026): a dynamic tool call never meets Codex's own
      // approval policy, yet `preview_start` runs the project's code outside
      // Codex's sandbox. The person answers it the way they answer a native
      // command: an approval card for this run, "for this session" included.
      if (previewStartApprovedForSession) {
        void runPreview({ kind: "native_approval", decision: "allow_session" })
        return
      }
      const approvalId = `native_codex_${input.runId || "run"}_${randomApprovalIdentity(id)}`
      input.emitApprovalRequested({
        approvalId,
        scope: "terminal.exec",
        reason: CODEVALANCHE_PREVIEW_START_APPROVAL_REASON,
        nativeRequest: {
          harnessId: "codex",
          method,
          title: "Start preview server",
          commandPreview: "preview_start",
          cwd: input.workspaceRoot,
          allowAlways: { scope: "session" },
        },
      })
      const withdrawn = new AbortController()
      const key = String(id)
      input.liveUserQuestions?.set(key, withdrawn)
      withdrawn.signal.addEventListener("abort", () => input.emitApprovalWithdrawn?.(approvalId), { once: true })
      void waitForCodevalancheDesktopNativeApproval({
        runId: input.runId || "",
        approvalId,
        harnessId: "codex",
        method,
        scope: "terminal.exec",
        signal: AbortSignal.any([input.signal, withdrawn.signal]),
      }).then((decision) => {
        if (decision === "deny") {
          respond(id, projectCodevalanchePreviewCodexResult({ ok: false, error: "preview_start_declined: The user declined to start the preview server." }))
          return
        }
        if (decision === "allow_session") previewStartApprovedForSession = true
        return runPreview({ kind: "native_approval", decision })
      }).catch((error) => {
        if (!withdrawn.signal.aborted) respond(id, projectCodevalanchePreviewCodexResult({ ok: false, error: error instanceof Error ? error.message : "native_approval_bridge_failed" }))
      }).finally(() => {
        if (input.liveUserQuestions?.get(key) === withdrawn) input.liveUserQuestions.delete(key)
      })
      return
    }
    if (method === "item/tool/call" && input.wakeHost && isRecord(params) && isCodevalancheWakeToolName(params.tool)) {
      void executeCodevalancheWakeTool({ host: input.wakeHost, runId: input.runId!, workspaceRoot: input.workspaceRoot, tool: params.tool, arguments: isRecord(params.arguments) ? params.arguments : {}, signal: input.signal })
        .then((result) => respond(id, projectCodevalancheWakeCodexResult(result)))
        .catch((error) => respond(id, projectCodevalancheWakeCodexResult({ ok: false, error: error instanceof Error ? error.message : "wake_tool_failed" })))
      return
    }
    if (method === "item/tool/call" && input.peerHost && isRecord(params) && typeof params.tool === "string") {
      const peerTool = params.tool
      const session = input.getSession(), nativeThread = params.threadId
      const privateContext = input.peerHost.projects && session && typeof nativeThread === "string" && nativeThread === input.getThreadId()
        ? input.getProjectsInstalledOffer?.()?.observe({ session, threadId: nativeThread, runId: input.runId!, workspaceRoot: input.workspaceRoot,
          callId: String(id), tool: peerTool }) : undefined
      if (privateContext || isCodevalanchePeerToolName(peerTool, input.peerHost)) {
        if (input.peerHost.projects && !privateContext) {
          respond(id, projectCodevalanchePeerCodexResult({ ok: false, error: "peer_tool_installation_unavailable" }, peerTool))
          return
        }
        void executeCodevalanchePeerTool({ host: input.peerHost, runId: input.runId!, workspaceRoot: input.workspaceRoot, callId: String(id), tool: peerTool, arguments: isRecord(params.arguments) ? params.arguments : {}, signal: input.signal, privateContext })
          .then((result) => respond(id, projectCodevalanchePeerCodexResult(result, peerTool)))
          .catch((error) => respond(id, projectCodevalanchePeerCodexResult({ ok: false, error: error instanceof Error ? error.message : "peer_tool_failed" }, peerTool)))
        return
      }
    }
    if (method === "item/tool/call" && input.browserHost && isRecord(params) && isCodevalancheBrowserToolName(params.tool)) {
      const toolName = params.tool
      void executeCodevalancheBrowserTool({ host: input.browserHost, runId: input.runId!, workspaceRoot: input.workspaceRoot, tool: toolName, arguments: isRecord(params.arguments) ? params.arguments : {}, signal: input.signal })
        .then(result => spillCodevalancheToolOutput(projectCodevalancheBrowserCodexResult(result), { family: "browser", tool: toolName, runId: input.runId! }))
        .then(projected => respond(id, projected))
        .catch(error => respond(id, projectCodevalancheBrowserCodexResult({ ok: false, error: error instanceof Error ? error.message : "embedded_browser_tool_failed" })))
      return
    }
    if (method === "item/tool/call" && input.computerUseHost) {
      const value = isRecord(params) ? params : {}
      const toolName = value.tool
      const toolArguments = isRecord(value.arguments) ? value.arguments : {}
      const nativeTurnId = typeof value.turnId === "string" && value.turnId.trim()
        ? value.turnId
        : input.getTurnId()
      if (!isCodevalancheComputerUseToolName(toolName) || !input.runId?.trim() || !nativeTurnId) {
        respond(id, undefined, { code: -32602, message: "Invalid Codevalanche Computer Use tool call." })
        return
      }
      if (!input.computerUseOffered) {
        respond(id, undefined, { code: -32602, message: "Computer Use is not available in this run." })
        return
      }
      void executeCodevalancheComputerUseTool({
        host: input.computerUseHost,
        signal: input.signal,
        runId: input.runId,
        turnId: nativeTurnId,
        tool: toolName,
        arguments: toolArguments,
      }).then((result) => spillCodevalancheToolOutput(projectCodevalancheComputerUseCodexResult(result), { family: "computer_use", tool: toolName, runId: input.runId! })).then((projected) => {
        respond(id, projected)
      }).catch((error) => {
        respond(id, undefined, { code: -32003, message: error instanceof Error ? error.message : "computer_use_tool_failed" })
      })
      return
    }
    // Access expansion returns { permissions, scope }, not a command approval
    // decision. The native approval bridge owns the person's answer.
    if (method === CODEX_PERMISSIONS_APPROVAL_METHOD) {
      const value = isRecord(params) ? params : {}
      const approvalId = `native_codex_${input.runId || "run"}_${randomApprovalIdentity(id)}`
      const scope = codexPermissionsRequestAsksForNetwork(value.permissions) ? "network" : "fs.write"
      const accessPreview = describeCodexPermissionsRequest(value.permissions)
      const cwd = typeof value.cwd === "string" ? value.cwd : input.workspaceRoot
      input.emitApprovalRequested({
        approvalId,
        scope,
        reason: typeof value.reason === "string" ? value.reason : undefined,
        nativeRequest: {
          harnessId: "codex",
          method,
          title: "Allow more access",
          ...(accessPreview ? { commandPreview: accessPreview } : {}),
          ...(cwd ? { cwd } : {}),
          // #56 (owner, 11 Oct 2026): Codex's own "for this session" grant (`scope: "session"`).
          allowAlways: { scope: "session" },
        },
      })
      answerApproval(id, approvalId, method, scope, (decision) => buildCodexPermissionsApprovalResponse(value.permissions, decision))
      return
    }
    if (method === "item/commandExecution/requestApproval" || method === "item/fileChange/requestApproval") {
      const value = isRecord(params) ? params : {}
      const approvalId = `native_codex_${input.runId || "run"}_${randomApprovalIdentity(id)}`
      const scope = method === "item/fileChange/requestApproval" ? "fs.write" : "terminal.exec"
      const fileChangePaths = method === "item/fileChange/requestApproval" && typeof value.itemId === "string"
        ? input.pendingFileChangePaths.get(value.itemId.trim()) ?? null
        : null
      const commandPreview = typeof value.command === "string"
        ? value.command
        : typeof value.grantRoot === "string"
          ? value.grantRoot
          : fileChangePaths ? describeCodexFileChangeApprovalPreview(fileChangePaths, input.workspaceRoot) : undefined
      const cwd = typeof value.cwd === "string" ? value.cwd : input.workspaceRoot
      const sessionOffered = codexOffersAcceptForSession(value.availableDecisions)
      input.emitApprovalRequested({
        approvalId,
        scope,
        reason: typeof value.reason === "string" ? value.reason : undefined,
        nativeRequest: {
          harnessId: "codex",
          method,
          title: scope === "fs.write" ? "Write project files" : "Run command",
          ...(commandPreview ? { commandPreview } : {}),
          ...(cwd ? { cwd } : {}),
          // #56 (owner, 11 Oct 2026): Codex's own session-wide answer, when this request allows it.
          ...(sessionOffered ? { allowAlways: { scope: "session" as const } } : {}),
        },
      })
      answerApproval(id, approvalId, method, scope, (decision) => ({ decision: decision === "deny" ? "decline" : decision === "allow_session" && sessionOffered ? "acceptForSession" : "accept" }))
      return
    }
    // Unknown native requests cannot be answered on the person's behalf.
    const refuseUnrelayed = () => {
      input.setInteractiveLimitation(method)
      respond(id, undefined, {
        code: -32001,
        message: `Codevalanche cannot relay the native Codex CLI request ${method} to the user yet; the harness owns this decision. Set an approval policy in your own Codex config to run unattended.`,
      })
    }
    // #104 (owner, 11 Oct 2026): a run that can hold a question open answers it
    // inside the turn that asked, as Codex's own TUI does, and the turn goes on.
    const liveQuestion = method === "item/tool/requestUserInput" && input.askUserQuestion ? readCodexCliUserQuestion(params) : null
    if (liveQuestion && input.askUserQuestion) {
      const withdrawn = new AbortController()
      const key = String(id)
      input.liveUserQuestions?.set(key, withdrawn)
      traceCodevalancheRun(input.traceRunId, "user_question.asked_in_turn", { questions: liveQuestion.questions.length })
      void input.askUserQuestion({ requestId: liveQuestion.requestId, questions: liveQuestion.questions, signal: AbortSignal.any([input.signal, withdrawn.signal]) })
        .then((answers) => respond(id, buildCodexCliUserQuestionResponse(params, liveQuestion, answers)))
        // Withdrawn (a Stop, or the app-server settled it itself): nothing to
        // answer. A card that could not be shown is refused as before.
        .catch(() => { if (!withdrawn.signal.aborted && !input.signal.aborted) refuseUnrelayed() })
        .finally(() => { if (input.liveUserQuestions?.get(key) === withdrawn) input.liveUserQuestions.delete(key) })
      return
    }
    // Otherwise a model question becomes a question card only when the run can
    // persist the exact native thread for the answer's next turn.
    const askedThreadId = isRecord(params) && typeof params.threadId === "string" ? params.threadId : input.getThreadId()
    const askedTurnId = isRecord(params) && typeof params.turnId === "string" ? params.turnId : input.getTurnId()
    const session = input.getSession()
    const relayedQuestion = method === "item/tool/requestUserInput"
      && !input.pendingUserQuestion.current && input.canRelayQuestion() && session && askedThreadId && askedTurnId
      ? readCodexCliUserQuestion(params)
      : null
    if (relayedQuestion && session && askedThreadId && askedTurnId) {
      input.pendingUserQuestion.current = relayedQuestion
      traceCodevalancheRun(input.traceRunId, "user_question.relayed", { questions: relayedQuestion.questions.length })
      const requestedTimeout = input.turnSteerTimeoutMs ?? input.defaultTurnSteerTimeoutMs
      void session.request("turn/interrupt", { threadId: askedThreadId, turnId: askedTurnId },
        Number.isSafeInteger(requestedTimeout) && requestedTimeout > 0 ? requestedTimeout : input.defaultTurnSteerTimeoutMs,
      ).catch(() => {
        traceCodevalancheRun(input.traceRunId, "user_question.interrupt_failed", {})
        input.pendingUserQuestion.current = null
        refuseUnrelayed()
      })
      return
    }
    refuseUnrelayed()
  }
}

function describeCodexFileChangeApprovalPreview(paths: readonly string[], workspaceRoot: string): string {
  const shown = paths.slice(0, 3).map((changePath) => {
    if (!path.isAbsolute(changePath)) return changePath
    const relative = path.relative(workspaceRoot, changePath)
    return relative && !relative.startsWith("..") && !path.isAbsolute(relative) ? relative : changePath
  })
  return paths.length > shown.length ? `${shown.join(", ")}, …` : shown.join(", ")
}

/**
 * #56: whether Codex lets this request be answered for the whole session.
 * A request that lists its `availableDecisions` says so itself (a decision is
 * a word, or a one-key object for the amendment variants); one that lists none
 * (older builds, recorded fixtures) has always accepted `acceptForSession`.
 * The list's shape is read from the pinned 0.156.1 protocol's field names, not
 * from a recorded fixture.
 */
export function codexOffersAcceptForSession(availableDecisions: unknown): boolean {
  if (availableDecisions === undefined || availableDecisions === null) return true
  if (!Array.isArray(availableDecisions)) return false
  return availableDecisions.some((decision) => decision === "acceptForSession"
    || (isRecord(decision) && Object.keys(decision).length === 1 && "acceptForSession" in decision))
}

function randomApprovalIdentity(id: string | number): string {
  return String(id).replace(/[^A-Za-z0-9_-]/gu, "_").slice(0, 120) || "request"
}

