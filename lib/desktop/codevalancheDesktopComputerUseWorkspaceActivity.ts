import { randomUUID } from "node:crypto"
import type {
  CodevalancheComputerUseApplication,
  CodevalancheComputerUseRequestEnvelope,
  CodevalancheComputerUseResponseEnvelope,
  CodevalancheComputerUseSession,
} from "./codevalancheDesktopComputerUseProtocol.ts"
import { describeComputerUseRequest } from "./codevalancheDesktopComputerUseRequestDescription.ts"
import { recordCodevalancheWorkspaceNativeComputerUseSession } from
  "../codevalanche/workspace/workspaceComputerUseSessionRegistry.ts"

/** An app approval waiting for the person, keyed by workspace in the runtime. */
export type PendingComputerUseAppApproval = {
  appId: string
  identity: CodevalancheComputerUseApplication["identity"] | null
  policySequence: number
  grantId: string
  nonce: string
  deciding?: boolean
  runId: string
  controlTier: CodevalancheComputerUseApplication["windows"][number]["controlTier"]
  /** Asked in the run's conversation (no timer; the Activity card only mirrors it). */
  inConversation: boolean
  resume?: {
    envelope: CodevalancheComputerUseRequestEnvelope
    resolve: (response: CodevalancheComputerUseResponseEnvelope) => void
    reject: (error: Error) => void
    /** Null when the question is asked in the conversation: it waits as long as the person takes. */
    timeout: NodeJS.Timeout | null
    signal?: AbortSignal
  }
}

/** The runtime state the workspace Activity projection reads, at the moment of the call. */
export type ComputerUseWorkspaceActivityState = Readonly<{
  workspaceByRun: ReadonlyMap<string, string>
  applications: ReadonlyMap<string, CodevalancheComputerUseApplication>
  activeSession: CodevalancheComputerUseSession | null
  approversByRun: ReadonlyMap<string, unknown>
  pendingAppApprovals: Map<string, PendingComputerUseAppApproval>
}>

export function projectComputerUseWorkspaceActivity(
  state: ComputerUseWorkspaceActivityState,
  envelope: CodevalancheComputerUseRequestEnvelope,
  response: CodevalancheComputerUseResponseEnvelope["response"],
  sessionBefore: CodevalancheComputerUseSession | null,
  sequence: number,
) {
  // Settings errors belong to the management request, not whichever agent
  // session became active while it waited. Mutation receipts retire their
  // exact session projections separately in applyPolicySnapshot.
  if (envelope.runId === "codevalanche-settings" && envelope.request.type !== "stop_session") return
  const session = response.type === "session_started"
    ? response.session
    : sessionBefore ?? state.activeSession
  const runId = session?.runId ?? envelope.runId
  const workspaceId = state.workspaceByRun.get(runId)
  if (!workspaceId || runId === "codevalanche-settings") return
  const request = envelope.request
  const requestAppId = typeof request.appId === "string" ? request.appId : null
  const appId = session?.target.appId ?? requestAppId ?? "unknown-app"
  const app = state.applications.get(appId)
  const target = session?.target
    ?? app?.windows.find((candidate) => candidate.id === request.windowId)
    ?? null
  const base = {
    workspaceId,
    sessionId: session?.id ?? `pending-${runId}`,
    appId,
    appDisplayName: app?.displayName ?? target?.title ?? "Application approval",
    controlTier: target?.controlTier ?? "full" as const,
    targetId: target?.id ?? (typeof request.windowId === "string" ? request.windowId : null),
    targetTitle: target?.title ?? null,
    action: describeComputerUseRequest(request),
  }
  if (response.type === "session_started" || response.type === "observation") {
    recordCodevalancheWorkspaceNativeComputerUseSession({
      ...base,
      status: "observing",
      pendingDecision: null,
      failure: null,
    })
    return
  }
  if (response.type === "action_completed") {
    recordCodevalancheWorkspaceNativeComputerUseSession({
      ...base,
      status: "acting",
      pendingDecision: null,
      failure: null,
    })
    return
  }
  if (response.type === "session_stopped") {
    recordCodevalancheWorkspaceNativeComputerUseSession({
      ...base,
      status: "stopped",
      pendingDecision: null,
      failure: null,
    })
    return
  }
  if (response.type !== "error") return
  if (response.error.code === "app_approval_required"
    && typeof request.grantId === "string") {
    const inConversation = state.approversByRun.has(runId)
    const nonce = randomUUID()
    state.pendingAppApprovals.set(workspaceId, {
      appId,
      identity: app?.identity ?? null,
      policySequence: sequence,
      grantId: request.grantId,
      nonce,
      runId,
      controlTier: target?.controlTier ?? "full",
      inConversation,
      resume: state.pendingAppApprovals.get(workspaceId)?.resume,
    })
    recordCodevalancheWorkspaceNativeComputerUseSession({
      ...base,
      status: "waiting_app_approval",
      pendingDecision: {
        kind: "app_access",
        nonce,
        ...(inConversation ? { answerIn: "conversation" as const } : {}),
      },
      failure: null,
    })
    return
  }
  // There is no per-action confirmation (owner decision 23 Sep: after an app
  // is approved the agent works without a pause per action). The host never
  // raised `action_confirmation_required`; the card and route that answered
  // it were removed, and such an error, were one ever to arrive, is a failure.
  recordCodevalancheWorkspaceNativeComputerUseSession({
    ...base,
    status: "failed",
    pendingDecision: null,
    failure: response.error.code,
  })
}
