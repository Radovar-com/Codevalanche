import { randomUUID } from "node:crypto"
import { readFile } from "node:fs/promises"

import {
  CODEVALANCHE_COMPUTER_USE_PROTOCOL_VERSION,
  CODEVALANCHE_COMPUTER_USE_UNAVAILABLE_CAPABILITIES,
  parseCodevalancheComputerUseResponse,
  type CodevalancheComputerUseApplication,
  type CodevalancheComputerUseApplicationRule,
  type CodevalancheComputerUseCapabilitySnapshot,
  type CodevalancheComputerUseError,
  type CodevalancheComputerUseObservation,
  type CodevalancheComputerUseRequestEnvelope,
  type CodevalancheComputerUseResponseEnvelope,
  type CodevalancheComputerUseSession,
} from "./codevalancheDesktopComputerUseProtocol.ts"
import type {
  CodevalancheDesktopComputerUseHostEvent,
  CodevalancheDesktopComputerUseHostPort,
} from "./codevalancheDesktopComputerUseAuthority.ts"
import { getOrCreateCodevalancheDesktopComputerUseHostClient } from
  "./codevalancheDesktopComputerUseHost.ts"
import { loadCodevalancheDesktopSettings } from "./codevalancheDesktopSettingsLoader.ts"
import {
  bindCodevalancheComputerUseRuntimeToRemoteKillSwitch,
  getCodevalancheDesktopRemoteKillSwitch,
} from "./codevalancheDesktopRemoteKillSwitch.ts"
import type { ComputerUseRiskyActionCategory } from "./computerUseRiskyActionClassifier.ts"
import { confirmComputerUseRiskyAction } from "./computerUseRiskyActionConfirmation.ts"
import type { ComputerUseAppliedState, ComputerUseAuthoritySnapshot, ComputerUseOwnerAdmission } from "./computerUseAuthorityContracts.ts"
import { matchesComputerUseStopAck, type ComputerUseControlRequest, type ComputerUseControlScope } from "./computerUseControlContracts.ts"
import {
  recordCodevalancheWorkspaceNativeComputerUseSession,
  settleCodevalancheWorkspaceComputerUseDecision,
} from
  "../codevalanche/workspace/workspaceComputerUseSessionRegistry.ts"
import { createComputerUseRunLog, type CodevalancheComputerUseLogSink } from "./codevalancheDesktopComputerUseRunLog.ts"
import {
  describeComputerUseRequest,
  describeComputerUseTransportFailure,
  isComputerUseRequestTimeout,
} from "./codevalancheDesktopComputerUseRequestDescription.ts"
import { createLazyCodevalancheDesktopComputerUseHostPort } from "./codevalancheDesktopComputerUseLazyHostPort.ts"
import { resolveCodevalancheDesktopComputerUseRuntimeConfig } from "./codevalancheDesktopComputerUseRuntimeConfig.ts"
import {
  projectComputerUseWorkspaceActivity,
  type PendingComputerUseAppApproval,
} from "./codevalancheDesktopComputerUseWorkspaceActivity.ts"

// Split out of this file to keep it reviewable; re-exported so callers keep one entry point.
export type { CodevalancheComputerUseLogSink } from "./codevalancheDesktopComputerUseRunLog.ts"
export {
  describeComputerUseRequest,
  describeComputerUseTransportFailure,
  isComputerUseRequestTimeout,
} from "./codevalancheDesktopComputerUseRequestDescription.ts"
export { createLazyCodevalancheDesktopComputerUseHostPort } from "./codevalancheDesktopComputerUseLazyHostPort.ts"
export {
  CODEVALANCHE_DESKTOP_COMPUTER_USE_HOST_ENV,
  resolveCodevalancheDesktopComputerUseRuntimeConfig,
  type CodevalancheDesktopComputerUseRuntimeConfig,
} from "./codevalancheDesktopComputerUseRuntimeConfig.ts"

export type CodevalancheDesktopComputerUseRuntimeSnapshot = Readonly<{
  activeSession: CodevalancheComputerUseSession | null
  latestObservation: CodevalancheComputerUseObservation | null
  authority: ComputerUseAuthoritySnapshot
}>

export type CodevalancheDesktopComputerUseStatus = Readonly<{
  ok: true
  /**
   * False when Computer Use is switched off. The host is then not asked
   * anything (and not started just to answer): capabilities read as
   * unavailable and the app lists are empty.
   */
  enabled: boolean
  capabilities: CodevalancheComputerUseCapabilitySnapshot
  activeSession: CodevalancheComputerUseSession | null
  rules: readonly CodevalancheComputerUseApplicationRule[]
  apps: readonly CodevalancheComputerUseApplication[]
  authority: ComputerUseAuthoritySnapshot
}>

/** What the person answered to "Let the agent use {application}?". */
export type CodevalancheComputerUseAppApprovalDecision = "allow_once" | "allow_always" | "deny"

/**
 * Asks the person, in the conversation the run belongs to, whether the agent
 * may use an application. Resolves with their answer; rejects when the run
 * ends before they answer.
 */
export type CodevalancheComputerUseAppApprover = (request: Readonly<{
  appDisplayName: string
  controlTier: CodevalancheComputerUseApplication["windows"][number]["controlTier"]
  /**
   * UPF 1.6: set when the question is one delete/send/pay ACTION rather than
   * access to the app. Any allow answers this one action only; nothing is kept.
   */
  riskyAction?: Readonly<{ category: ComputerUseRiskyActionCategory; target: string | null }>
}>) => Promise<CodevalancheComputerUseAppApprovalDecision>

const CODEVALANCHE_COMPUTER_USE_APPROVAL_TIMEOUT_MS = 5 * 60_000

export function createCodevalancheDesktopComputerUseRuntime(input: {
  env: NodeJS.ProcessEnv
  host: CodevalancheDesktopComputerUseHostPort
  readSettingsEnabled?: () => Promise<boolean>
  /**
   * UPF 1.3: whether the remote kill switch (signed update feed) has Computer
   * Use off. Read before Settings on every admission; a read that throws is off.
   */
  readRemoteKillSwitch?: () => boolean
  now?: () => number
  newId?: () => string
  approvalTimeoutMs?: number
  log?: CodevalancheComputerUseLogSink
}) {
  const { logEvent, countRequest, flushRunStats, logRefusal, hasRunStats } = createComputerUseRunLog(input.log)
  /**
   * The conversation each run asks its approvals in (CU-2). A run with one is
   * asked THERE, like any other permission its harness raises, and waits as
   * long as the person takes; the Activity panel only mirrors the question.
   */
  const approversByRun = new Map<string, CodevalancheComputerUseAppApprover>()
  /**
   * Runs whose Computer Use the person stopped (Stop in Settings or Activity,
   * or Esc). Stop withdraws what the task was allowed (CU-4): the next
   * `begin_session` from such a run asks again, even for an app that is
   * always allowed, instead of silently taking the app back.
   */
  const stoppedRuns = new Set<string>()
  const rememberStoppedRun = (runId: string | null | undefined) => {
    if (!runId || runId === "codevalanche-settings") return
    stoppedRuns.delete(runId)
    stoppedRuns.add(runId)
    // A barrier belongs to the live run, not an LRU cache: evicting it could
    // silently authorize that run through Always. endRun owns its lifetime.
  }
  let activeSession: CodevalancheComputerUseSession | null = null
  let activeSessionAdmission: ComputerUseOwnerAdmission | undefined
  let latestObservation: CodevalancheComputerUseObservation | null = null
  let managementSequence = 0
  let nativeSequence = 0
  let activeSessionSequence = 0
  let latestObservationOwner: { sequence: number; sessionId: string | null } | null = null
  const inFlight = new Set<number>()
  /**
   * M5: every session this runtime has ENDED — by a revoked or denied grant, by
   * the Settings switch, by a stop, or with the run that owned it.
   *
   * Clearing `activeSession` only stopped the runtime from PUBLISHING a dead
   * session. A tool call still addressed to it was forwarded to the native host
   * unchanged, and the host is the one process that can still click and type.
   * The withdrawal is enforced HERE, before the transport, so nothing queued
   * behind a revoke reaches the window the user has taken back.
   *
   * Bounded: only the most recent ids are kept, which is all a live agent can
   * still be holding a handle to.
   */
  const endedSessionIds = new Set<string>()
  const rememberEndedSession = (sessionId: unknown) => {
    if (typeof sessionId !== "string" || !sessionId) return
    endedSessionIds.delete(sessionId)
    endedSessionIds.add(sessionId)
    while (endedSessionIds.size > 128) {
      const oldest = endedSessionIds.values().next().value
      if (typeof oldest !== "string") break
      endedSessionIds.delete(oldest)
    }
  }
  type ApprovalScope = { grantId?: string; identity?: CodevalancheComputerUseApplication["identity"] }
  const policySnapshots: Array<{ cut: number; active: Set<string> | null; invalidated: Set<string>; unknown: boolean; approvalScope?: ApprovalScope }> = []
  const workspaceByRun = new Map<string, string>()
  const registeredRuns = new Set<string>()
  const applications = new Map<string, CodevalancheComputerUseApplication>()
  type PendingAppApproval = PendingComputerUseAppApproval
  const clearApprovalTimer = (resume: PendingAppApproval["resume"] | undefined) => {
    if (resume?.timeout) clearTimeout(resume.timeout)
  }
  const pendingAppApprovals = new Map<string, PendingAppApproval>()
  /**
   * MANDATE 18.3: which GENERATION of each run a request belongs to.
   *
   * `endRun` can only clean up what it can see, and a `begin_session` still in
   * flight is invisible to it. The counter is bumped when a run is retired, so
   * a response that arrives afterwards can tell that its owner is gone — and
   * the session it carries can be handed back to the machine instead of
   * becoming the live one.
   */
  const runGenerations = new Map<string, number>()
  const authorityInstanceId = randomUUID() // A10 R2: a restarted sidecar's cursor is not "older".
  let authorityEpoch = 0
  let authoritySeq = 0
  let preferenceEnabled: boolean | null = null
  let appliedState: ComputerUseAppliedState = "stopped"
  let stopError: string | null = null
  let controlSequence = 0
  let ownedCleanupUnconfirmed = false
  const stopRequests = new Map<number, { request: ComputerUseControlRequest; live: CodevalancheComputerUseSession | null; affectsRuntime: boolean }>()
  const inFlightOwners = new Map<number, ComputerUseOwnerAdmission>()
  // Only confirmed terminal receipts/events mark existing requests. Admission
  // fences and endedSessionIds alone never prove owned-input cleanup.
  const inFlightCleanup = new Map<number, { sessionId: string; admission: ComputerUseOwnerAdmission; confirmed: boolean }>()
  const confirmSessionCleanup = (sessionId: string, owner: ComputerUseOwnerAdmission | undefined) => {
    if (!owner) return
    for (const pending of inFlightCleanup.values()) {
      if (pending.sessionId === sessionId && pending.admission.runId === owner.runId
        && pending.admission.workspaceId === owner.workspaceId && pending.admission.generation === owner.generation) pending.confirmed = true
    }
  }
  type AuthoritySubscription = { listener: (snapshot: ComputerUseAuthoritySnapshot) => void; cursor: number }
  const authorityListeners = new Set<AuthoritySubscription>()
  const authorityDeliveries: ComputerUseAuthoritySnapshot[] = []
  let deliveringAuthority = false
  const pendingAdmissions = new Map<symbol, ComputerUseOwnerAdmission>()
  const captureAdmission = (runId: string): ComputerUseOwnerAdmission | undefined => {
    const workspaceId = workspaceByRun.get(runId)
    return workspaceId && registeredRuns.has(runId) ? { runId, workspaceId, generation: readRunGeneration(runId) } : undefined
  }
  const admissionIsCurrent = (admission: ComputerUseOwnerAdmission | undefined): admission is ComputerUseOwnerAdmission =>
    Boolean(admission && registeredRuns.has(admission.runId) && workspaceByRun.get(admission.runId) === admission.workspaceId
      && readRunGeneration(admission.runId) === admission.generation)
  const readAuthority = (): ComputerUseAuthoritySnapshot => ({
    instanceId: authorityInstanceId, authorityEpoch, seq: authoritySeq, preferenceEnabled, appliedState,
    pendingAdmissions: pendingAdmissions.size, pendingApprovals: pendingAppApprovals.size,
    inFlightEffects: inFlight.size, stopError,
  })
  const publishAuthority = () => {
    authoritySeq += 1
    authorityDeliveries.push(readAuthority())
    if (deliveringAuthority) return
    deliveringAuthority = true
    try {
      while (authorityDeliveries.length) {
        const snapshot = authorityDeliveries.shift()!
        for (const subscription of [...authorityListeners]) {
          if (!authorityListeners.has(subscription) || snapshot.seq <= subscription.cursor) continue
          subscription.cursor = snapshot.seq
          try { subscription.listener(snapshot) } catch { /* A projection cannot interrupt withdrawal. */ }
        }
      }
    } finally {
      deliveringAuthority = false
    }
  }
  const readRunGeneration = (runId: string) => runGenerations.get(runId) ?? 0
  const retireRunGeneration = (runId: string) => {
    runGenerations.set(runId, readRunGeneration(runId) + 1)
    authorityEpoch += 1
  }
  const approvalTimeoutMs = Number.isFinite(input.approvalTimeoutMs)
    && Number(input.approvalTimeoutMs) > 0
    ? Number(input.approvalTimeoutMs)
    : CODEVALANCHE_COMPUTER_USE_APPROVAL_TIMEOUT_MS
  const now = input.now ?? Date.now
  const newId = input.newId ?? randomUUID

  function computerUseErrorEnvelope(
    requestId: string,
    error: CodevalancheComputerUseError,
  ): CodevalancheComputerUseResponseEnvelope {
    return {
      protocolVersion: CODEVALANCHE_COMPUTER_USE_PROTOCOL_VERSION,
      requestId,
      response: { type: "error", error },
    }
  }

  function releaseApproval(
    workspaceId: string,
    error: CodevalancheComputerUseError,
    status: "failed" | "stopped" = "failed",
  ): void {
    const pending = pendingAppApprovals.get(workspaceId)
    if (!pending) return
    pendingAppApprovals.delete(workspaceId)
    const resume = pending.resume
    clearApprovalTimer(resume)
    recordCodevalancheWorkspaceNativeComputerUseSession({
      workspaceId,
      sessionId: `pending-${pending.runId}`,
      status,
      appId: pending.appId,
      appDisplayName: applications.get(pending.appId)?.displayName ?? "Application approval",
      controlTier: pending.controlTier,
      targetId: null,
      targetTitle: null,
      action: describeComputerUseRequest(resume?.envelope.request ?? { type: "begin_session" }),
      pendingDecision: null,
      failure: status === "failed" ? error.code : null,
    })
    resume?.resolve(computerUseErrorEnvelope(resume.envelope.requestId, error))
  }
  const readLocalSettingsEnabled = input.readSettingsEnabled ?? (async () => {
    const loaded = await loadCodevalancheDesktopSettings({
      env: input.env,
      readText: (filePath) => readFile(/*turbopackIgnore: true*/ filePath, "utf8"),
    })
    return loaded.settings.computerUse?.enabled === true && (
      loaded.state === "file" || loaded.state === "missing_file"
    )
  })
  const readRemoteKillSwitch = input.readRemoteKillSwitch
    ?? (() => getCodevalancheDesktopRemoteKillSwitch(input.env).read().computerUseDisabled)
  /** UPF 1.3: the remote switch is read first and, unreadable, counts as off. */
  const remotelyDisabled = (): boolean => {
    try {
      return readRemoteKillSwitch() !== false
    } catch {
      return true
    }
  }
  const readSettingsEnabled = async (): Promise<boolean> => {
    if (remotelyDisabled()) return false
    return await readLocalSettingsEnabled()
  }

  /**
   * Computer Use is off in Settings, so nothing this runtime is holding may
   * survive it (M5).
   *
   * Refusing the NEXT request was not the same thing: the live session stayed
   * in the snapshot, the Picture-in-Picture route kept serving it, and the
   * native host kept the single machine lease open for a capability the user
   * had just switched off. The switch ends every session and releases every
   * approval that is still waiting for an answer.
   *
   * Best effort against the host, never against the local truth: a host that
   * cannot be reached does not get to keep the session listed here.
   */
  function fenceCurrentAdmissions(runIds: readonly string[], requireReapproval: boolean, disabled = false): void {
    for (const runId of runIds) {
      retireRunGeneration(runId)
      if (requireReapproval) rememberStoppedRun(runId)
    }
    for (const [workspaceId, pending] of [...pendingAppApprovals]) {
      if (runIds.includes(pending.runId)) releaseApproval(workspaceId, {
        code: disabled ? "unavailable" : "interrupted",
        message: disabled ? "Computer Use is disabled in Codevalanche Settings." : "Computer Use authority was withdrawn before approval completed.", retryable: false,
      }, "stopped")
    }
    latestObservation = null
    latestObservationOwner = null
    if (appliedState !== "unknown") appliedState = activeSession || inFlight.size ? "stopping" : "stopped"
    publishAuthority()
  }

  function applyIndependentStopAck(controlSeq: number, candidate: unknown): void {
    const pending = stopRequests.get(controlSeq)
    if (!pending || controlSeq !== controlSequence || pending.request.authorityEpoch !== authorityEpoch) return
    if (!matchesComputerUseStopAck(pending.request, candidate)) {
      if (!pending.affectsRuntime) return
      appliedState = "unknown"
      stopError = "computer_use_control_receipt_invalid"
      publishAuthority()
      return
    }
    if (candidate.appliedState !== "stopped" || candidate.ownedInputCleanup !== "complete") {
      if (!pending.affectsRuntime) return
      appliedState = "unknown"
      stopError = "computer_use_owned_input_cleanup_unconfirmed"
      publishAuthority()
      return
    }
    stopRequests.delete(controlSeq)
    if (!pending.affectsRuntime) return
    ownedCleanupUnconfirmed = false
    const live = pending.live
    if (live && activeSession?.id === live.id) {
      const envelope: CodevalancheComputerUseRequestEnvelope = { protocolVersion: CODEVALANCHE_COMPUTER_USE_PROTOCOL_VERSION,
        requestId: `computer-use-control-${controlSeq}`, runId: "codevalanche-settings", turnId: "codevalanche-settings",
        request: { type: "stop_session" as const, sessionId: live.id, reason: pending.request.reason } }
      observeResponse(envelope, { protocolVersion: envelope.protocolVersion, requestId: envelope.requestId,
        response: { type: "session_stopped", sessionId: live.id, reason: pending.request.reason } }, ++nativeSequence)
    }
    if (!activeSession) appliedState = inFlight.size ? "stopping" : "stopped"
    stopError = null
    publishAuthority()
  }

  async function stopKnownSession(reason: "user_requested" | "run_cancelled" | "owner_exited", scope: ComputerUseControlScope = { kind: "host" }) {
    const live = activeSession && (scope.kind === "host" || activeSession.runId === scope.runId) ? activeSession : null
    const affectsRuntime = scope.kind === "host" || Boolean(live) || !activeSession
    // This call must precede the local-null early return: a native admission
    // or capture can already be blocked before it is published as live.
    if (input.host.control && (live || inFlight.size || ownedCleanupUnconfirmed || input.host.isRunning?.())) {
      const request: ComputerUseControlRequest = { controlSeq: ++controlSequence, scope, authorityEpoch, reason, deadline: now() + 2_000 }
      stopRequests.clear()
      stopRequests.set(request.controlSeq, { request, live, affectsRuntime })
      if (affectsRuntime) ownedCleanupUnconfirmed = true
      if (live) rememberEndedSession(live.id)
      if (affectsRuntime) { appliedState = "stopping"; publishAuthority() }
      try { applyIndependentStopAck(request.controlSeq, await input.host.control(request)) }
      catch (error) {
        if (affectsRuntime && request.authorityEpoch === authorityEpoch) {
          appliedState = "unknown"
          stopError = error instanceof Error ? error.message : "computer_use_control_failed"
          publishAuthority()
        }
      }
      return
    }
    if (ownedCleanupUnconfirmed && input.host.isRunning?.() === false) {
      appliedState = "unknown"
      stopError ??= "computer_use_owned_input_cleanup_unconfirmed"
      publishAuthority()
      return
    }
    if (!live) return
    rememberEndedSession(live.id)
    appliedState = "stopping"
    publishAuthority()
    try {
      const response = await managementRequest({ type: "stop_session", sessionId: live.id, reason })
      if (response.response.type !== "session_stopped" || response.response.sessionId !== live.id) {
        throw new Error("computer_use_stop_failed")
      }
      stopError = null
      if (!activeSession) appliedState = inFlight.size ? "stopping" : "stopped"
    } catch (error) {
      appliedState = "unknown"
      stopError = error instanceof Error ? error.message : "computer_use_stop_failed"
      throw error
    } finally {
      publishAuthority()
    }
  }

  async function endEverySessionForDisabledSettings(): Promise<void> {
    preferenceEnabled = false
    fenceCurrentAdmissions([...workspaceByRun.keys()], true, true)
    try {
      await stopKnownSession("user_requested")
    } catch {
      // Off fences admission even when native withdrawal is unconfirmed.
      // Keep the unknown outcome until a matching native receipt arrives.
    }
  }

  function observeResponse(
    requestEnvelope: CodevalancheComputerUseRequestEnvelope,
    envelope: CodevalancheComputerUseResponseEnvelope,
    sequence: number,
    pendingToSettle?: PendingAppApproval,
  ) {
    const response = envelope.response
    const sessionBefore = activeSession
    const addressedSession = requestEnvelope.request.type !== "begin_session" && typeof requestEnvelope.request.sessionId === "string" ? requestEnvelope.request.sessionId : null
    if (addressedSession && activeSession
      && (addressedSession !== activeSession.id || sequence < activeSessionSequence)) return
    if (response.type === "apps") {
      for (const app of response.apps) applications.set(app.id, app)
    }
    if (response.type === "rule_updated" || response.type === "rule_revoked") {
      const approvalScope: ApprovalScope | undefined = response.type === "rule_revoked" ? { grantId: response.grantId }
        : response.rule.decision === "deny" && response.rule.revokedAtMs === null ? { identity: response.rule.identity } : undefined
      applyPolicySnapshot(sequence, response.activeSessionIds, response.invalidatedSessionIds, false, approvalScope)
      for (const [workspaceId, pending] of pendingAppApprovals) {
        if (pending === pendingToSettle || pending.policySequence > sequence) continue
        const identity = pending.identity ?? applications.get(pending.appId)?.identity
        const affected = response.type === "rule_revoked" ? pending.grantId === response.grantId
          : response.rule.decision === "deny" && response.rule.revokedAtMs === null
            && identity?.canonicalId === response.rule.identity.canonicalId && identity.digest === response.rule.identity.digest
        if (affected) releaseApproval(workspaceId, { code: "target_denied", message: "The user denied Computer Use access to this application.", retryable: false }, "stopped")
      }
    }
    if (response.type === "session_started") {
      stopRequests.clear()
      activeSession = response.session
      activeSessionAdmission = captureAdmission(response.session.runId)
      appliedState = "active"
      stopError = null
      activeSessionSequence = sequence
      latestObservation = null
      latestObservationOwner = null
      logEvent("computer_use.session_started", {
        runId: response.session.runId,
        app: applications.get(response.session.target.appId)?.displayName ?? null,
        tier: response.session.target.controlTier,
      })
    }
    if (response.type === "observation" || response.type === "action_completed") {
      latestObservation = response.observation
      latestObservationOwner = { sequence, sessionId: typeof requestEnvelope.request.sessionId === "string" ? requestEnvelope.request.sessionId : activeSession?.id ?? null }
    }
    if (response.type === "session_stopped") {
      if (sessionBefore?.id === response.sessionId) confirmSessionCleanup(response.sessionId, activeSessionAdmission)
      ownedCleanupUnconfirmed = false
      const stoppedRunId = sessionBefore?.id === response.sessionId ? sessionBefore.runId : requestEnvelope.runId
      if (stoppedRunId !== "codevalanche-settings") {
        flushRunStats(stoppedRunId, "computer_use.session_stopped", { reason: response.reason })
      } else {
        logEvent("computer_use.session_stopped", { reason: response.reason })
      }
      rememberEndedSession(response.sessionId)
      // Only the session that was actually stopped clears the live state. A
      // retired run's late session is released by id while another run may own
      // the machine, and clearing unconditionally would erase that owner's
      // session from the snapshot (18.3).
      if (!activeSession || activeSession.id === response.sessionId) {
        activeSession = null
        appliedState = inFlight.size > 1 ? "stopping" : "stopped"
        stopError = null
        latestObservation = null
        latestObservationOwner = null
      }
    }
    projectWorkspaceActivity(requestEnvelope, response, sessionBefore, sequence)
    publishAuthority()
  }

  function prunePolicySnapshots() {
    const oldest = inFlight.size ? Math.min(...inFlight) : Number.POSITIVE_INFINITY
    for (let index = policySnapshots.length - 1; index >= 0; index--) {
      if (policySnapshots[index].cut < oldest) policySnapshots.splice(index, 1)
    }
  }

  function applyPolicySnapshot(cut: number, activeIds: readonly string[] | null, invalidatedIds: readonly string[], unknown: boolean, approvalScope?: ApprovalScope) {
    const snapshot = { cut, active: activeIds ? new Set(activeIds) : null, invalidated: new Set(invalidatedIds), unknown, approvalScope }
    policySnapshots.push(snapshot)
    // The native host names the sessions its own mutation killed. They are
    // refused from here on even if this runtime never held them as the live one.
    for (const invalidatedId of snapshot.invalidated) rememberEndedSession(invalidatedId)
    const retired = (sequence: number, sessionId: string | null) => sequence <= cut
      && (snapshot.active === null || !sessionId || !snapshot.active.has(sessionId) || snapshot.invalidated.has(sessionId))
    const previous = activeSession
    if (previous && retired(activeSessionSequence, previous.id)) {
      rememberEndedSession(previous.id)
      projectWorkspaceActivity({ protocolVersion: CODEVALANCHE_COMPUTER_USE_PROTOCOL_VERSION, requestId: "policy-invalidation", runId: previous.runId, turnId: previous.turnId, request: { type: "stop_session", sessionId: previous.id } },
        unknown ? { type: "error", error: { code: "unavailable", message: "computer_use_policy_outcome_unknown", retryable: false } }
          : { type: "session_stopped", sessionId: previous.id, reason: "user_requested" }, previous, cut)
      activeSession = null
      latestObservation = null
      latestObservationOwner = null
    } else if (latestObservationOwner && retired(latestObservationOwner.sequence, latestObservationOwner.sessionId)) {
      latestObservation = null
      latestObservationOwner = null
    }
    if (unknown) {
      appliedState = "unknown"
      stopError = "computer_use_policy_outcome_unknown"
      for (const [workspaceId, pending] of [...pendingAppApprovals]) {
        if (pending.policySequence <= cut) releaseApproval(workspaceId, { code: "unavailable", message: "computer_use_policy_outcome_unknown", retryable: false })
      }
    }
    prunePolicySnapshots()
  }

  async function requestObservedNative(envelope: CodevalancheComputerUseRequestEnvelope, normalizeTransportError = true, admission = captureAdmission(envelope.runId), signal?: AbortSignal): Promise<CodevalancheComputerUseResponseEnvelope> {
    if (signal?.aborted || !admissionIsCurrent(admission)) return retiredAdmission(envelope.requestId)
    const addressedEndedSession = typeof envelope.request.sessionId === "string"
      && endedSessionIds.has(envelope.request.sessionId)
    if (addressedEndedSession) {
      // The approval behind this session was withdrawn. Refused BEFORE the
      // transport: the queue behind a revoke must not reach the window, and a
      // stale handle is never worth one more injected click.
      return computerUseErrorEnvelope(envelope.requestId, {
        code: "session_not_found",
        message:
          "This Computer Use session ended when its approval was withdrawn. Ask for access to the application again before acting.",
        retryable: false,
      })
    }
    const sequence = ++nativeSequence
    const generation = admission.generation
    const appId = typeof envelope.request.appId === "string" ? envelope.request.appId : null
    const applicationIdentity = appId ? applications.get(appId)?.identity : null
    const cleanupObservation = envelope.request.type !== "begin_session" && typeof envelope.request.sessionId === "string"
      ? { sessionId: envelope.request.sessionId, admission, confirmed: false } : undefined
    inFlight.add(sequence)
    if (["begin_session", "act", "observe", "launch_app", "open_app"].includes(envelope.request.type)) inFlightOwners.set(sequence, admission)
    if (cleanupObservation) inFlightCleanup.set(sequence, cleanupObservation)
    if (envelope.request.type === "begin_session" && !activeSession) appliedState = "starting"
    publishAuthority()
    try {
      // A synchronous projection may itself withdraw authority while the
      // dispatch transition is being delivered. Recheck at the effect boundary.
      if (signal?.aborted || !admissionIsCurrent(admission)) return retiredAdmission(envelope.requestId)
      if (ownedCleanupUnconfirmed && ["begin_session", "act", "launch_app", "open_app"].includes(envelope.request.type)) {
        return computerUseErrorEnvelope(envelope.requestId, { code: "unavailable", message: "computer_use_owned_input_cleanup_unconfirmed", retryable: false })
      }
      let response: CodevalancheComputerUseResponseEnvelope
      try {
        response = parseCodevalancheComputerUseResponse(await input.host.request(envelope, signal, admission))
      } catch (error) {
        if (!cleanupObservation?.confirmed) {
          if (["begin_session", "act", "launch_app", "open_app"].includes(envelope.request.type)) ownedCleanupUnconfirmed = true
          appliedState = "unknown"
          stopError = error instanceof Error ? error.message : "computer_use_host_outcome_unknown"
          publishAuthority()
        }
        if (!normalizeTransportError) throw error
        response = computerUseErrorEnvelope(envelope.requestId, describeComputerUseTransportFailure(error))
        const addressedSession = typeof envelope.request.sessionId === "string" ? envelope.request.sessionId : null
        if (isComputerUseRequestTimeout(error) && latestObservationOwner
          && latestObservationOwner.sequence <= sequence && latestObservationOwner.sessionId === addressedSession) {
          latestObservation = null
          latestObservationOwner = null
        }
      }
      // Discovery precedes the question, so the answer is bound to the app
      // the person actually saw, including a first request with no cached list.
      if (response.response.type === "error" && response.response.error.code === "app_approval_required"
        && appId && !applications.has(appId)) {
        await managementRequest({ type: "list_apps" })
        if (!applications.has(appId)) return computerUseErrorEnvelope(envelope.requestId, {
          code: "target_not_found", message: "The requested application is no longer available.", retryable: false,
        })
      }
      if (signal?.aborted || !admissionIsCurrent(admission) || readRunGeneration(envelope.runId) !== generation) return await releaseRetiredResponse(envelope, response)
      const sessionId = response.response.type === "session_started" ? response.response.session.id
        : typeof envelope.request.sessionId === "string" ? envelope.request.sessionId : null
      const liveResponse = response.response.type === "session_started" || response.response.type === "observation" || response.response.type === "action_completed"
      const approvalResponse = response.response.type === "error" && response.response.error.code === "app_approval_required"
      const sessionResponse = liveResponse || !approvalResponse && ["begin_session", "observe", "act", "stop_session"].includes(envelope.request.type)
      const identity = applicationIdentity ?? (appId ? applications.get(appId)?.identity : null)
      const invalidated = policySnapshots.find(snapshot => sequence <= snapshot.cut && (
        sessionResponse && (snapshot.active === null || !sessionId || !snapshot.active.has(sessionId) || snapshot.invalidated.has(sessionId))
        || approvalResponse && (snapshot.unknown
          || snapshot.approvalScope?.grantId !== undefined && snapshot.approvalScope.grantId === envelope.request.grantId
          || snapshot.approvalScope?.identity !== undefined && identity?.canonicalId === snapshot.approvalScope.identity.canonicalId && identity.digest === snapshot.approvalScope.identity.digest)
      ))
      if (invalidated) {
        // The native mutation already released these capabilities. This is a
        // stale projection, not another occasion to authorize or stop a session.
        return computerUseErrorEnvelope(envelope.requestId, invalidated.unknown
          ? { code: "unavailable", message: "computer_use_policy_outcome_unknown", retryable: false }
          : { code: "session_not_found", message: "The Computer Use session does not exist.", retryable: false })
      }
      // A later confirmed terminal event can be decoded in the same pipe chunk
      // before this older Promise resumes. Keep its action error, but do not
      // overwrite cleanup proof or a newer owner's state with the old outcome.
      if (!cleanupObservation?.confirmed && response.response.type === "error" && response.response.error.message.startsWith("computer_use_owned_input_cleanup_unconfirmed")) {
        ownedCleanupUnconfirmed = true
        appliedState = "unknown"
        stopError = response.response.error.message
        latestObservation = null
        latestObservationOwner = null
      }
      observeResponse(envelope, response, sequence)
      if (!activeSession && response.response.type === "error" && appliedState !== "unknown") {
        appliedState = response.response.error.code === "app_approval_required" ? "yielded" : "stopped"
      }
      return response
    } finally {
      inFlight.delete(sequence)
      inFlightOwners.delete(sequence)
      inFlightCleanup.delete(sequence)
      if (appliedState === "stopping" && !activeSession && !inFlight.size) appliedState = "stopped"
      if (appliedState === "starting" && !activeSession && !inFlight.size) appliedState = "stopped"
      publishAuthority()
      prunePolicySnapshots()
    }
  }

  /**
   * A response whose owning run was retired while it was in flight (18.3).
   *
   * It is never published as live state. A session that started anyway is
   * stopped by ID — the native host is single-session with a machine lease, so
   * leaving it open strands Computer Use for every later run — and the caller
   * is told the truth rather than handed a session it no longer owns.
   */
  async function releaseRetiredResponse(
    envelope: CodevalancheComputerUseRequestEnvelope,
    response: CodevalancheComputerUseResponseEnvelope,
  ): Promise<CodevalancheComputerUseResponseEnvelope> {
    if (response.response.type === "session_started") {
      const late = response.response.session
      rememberEndedSession(late.id)
      try {
        const stopped = await managementRequest({ type: "stop_session", sessionId: late.id, reason: "owner_exited" })
        if (stopped.response.type !== "session_stopped" || stopped.response.sessionId !== late.id) {
          throw new Error("computer_use_late_session_stop_unconfirmed")
        }
      } catch (error) {
        appliedState = "unknown"
        stopError = error instanceof Error ? error.message : "computer_use_stop_failed"
        // The cleanup is best-effort: the caller still must not be told it owns
        // a live session, and the refusal is not the caller's to act on.
      }
    }
    return retiredAdmission(envelope.requestId)
  }

  function retiredAdmission(requestId: string): CodevalancheComputerUseResponseEnvelope {
    return computerUseErrorEnvelope(requestId, {
      code: "interrupted",
      message:
        "The Computer Use run ended or its authority was withdrawn. A session already started is being released; its native outcome may be unknown. Ask for access again before acting.",
      retryable: false,
    })
  }

  function projectWorkspaceActivity(
    envelope: CodevalancheComputerUseRequestEnvelope,
    response: CodevalancheComputerUseResponseEnvelope["response"],
    sessionBefore: CodevalancheComputerUseSession | null,
    sequence: number,
  ) {
    projectComputerUseWorkspaceActivity({ workspaceByRun, applications, activeSession, approversByRun, pendingAppApprovals },
      envelope, response, sessionBefore, sequence)
  }

  const host: CodevalancheDesktopComputerUseHostPort = {
    async request(envelope, signal) {
      // The management port below owns this reserved principal. Agent tool
      // envelopes may never borrow it to stop another run's native session.
      if (envelope.runId === "codevalanche-settings" || envelope.turnId === "codevalanche-settings") {
        return computerUseErrorEnvelope(envelope.requestId, {
          code: "request_invalid",
          message: "Computer Use agent requests cannot use the Settings management identity.",
          retryable: false,
        })
      }
      const admission = captureAdmission(envelope.runId)
      if (signal?.aborted || !admissionIsCurrent(admission)) return retiredAdmission(envelope.requestId)
      const admissionId = Symbol(envelope.requestId)
      pendingAdmissions.set(admissionId, admission)
      publishAuthority()
      const cancelApproval = () => {
        const workspaceId = admission.workspaceId
        if (pendingAppApprovals.get(workspaceId)?.resume?.envelope === envelope) releaseApproval(workspaceId, {
          code: "interrupted", message: "Computer Use request was cancelled before approval completed.", retryable: false,
        }, "stopped")
      }
      signal?.addEventListener("abort", cancelApproval, { once: true })
      try {
      const enabled = await readSettingsEnabled()
      if (signal?.aborted || !admissionIsCurrent(admission)) return retiredAdmission(envelope.requestId)
      if (!enabled) {
        const remote = remotelyDisabled()
        await endEverySessionForDisabledSettings()
        return {
          protocolVersion: CODEVALANCHE_COMPUTER_USE_PROTOCOL_VERSION,
          requestId: envelope.requestId,
          response: {
            type: "error",
            error: {
              code: "unavailable",
              message: remote
                ? "Computer Use is switched off remotely by Codevalanche (safety switch in the update feed)."
                : "Computer Use is disabled in Codevalanche Settings.",
              retryable: false,
            },
          },
        }
      }
      preferenceEnabled = true
      if ((stoppedRuns.has(envelope.runId) && ["launch_app", "open_app", "act", "observe"].includes(envelope.request.type))
        || ((appliedState === "unknown" || appliedState === "stopping")
          && ["begin_session", "launch_app", "open_app", "act"].includes(envelope.request.type))) {
        return computerUseErrorEnvelope(envelope.requestId, {
          code: ["act", "observe"].includes(envelope.request.type) ? "session_not_found" : "interrupted",
          message: "Computer Use was stopped or its native stop is unconfirmed. Obtain fresh approval before controlling an application.", retryable: false,
        })
      }
      if (envelope.request.type === "act") {
        // UPF 1.6: delete / send / pay is confirmed per action, whatever the
        // app approval was. Nothing reaches the host before the answer.
        const confirmation = await confirmRiskyAction(envelope, signal)
        if (confirmation !== null && confirmation !== "confirmed") return confirmation
        if (confirmation === "confirmed") {
          // The person may have taken minutes: the run, the switch and the
          // remote kill switch are read again before the action is applied.
          if (signal?.aborted || !admissionIsCurrent(admission)) return retiredAdmission(envelope.requestId)
          if (!(await readSettingsEnabled())) {
            await endEverySessionForDisabledSettings()
            return computerUseErrorEnvelope(envelope.requestId, {
              code: "unavailable",
              message: "Computer Use was switched off while the confirmation was open. Nothing was clicked or typed.",
              retryable: false,
            })
          }
        }
      }
      countRequest(envelope.runId, envelope.request)
      const response = envelope.request.type === "begin_session" && stoppedRuns.has(envelope.runId)
        ? askAgainAfterStop(envelope)
        : await requestObservedNative(envelope, true, admission, signal)
      if (response.response.type === "error"
        && response.response.error.code === "app_approval_required") {
        const workspaceId = workspaceByRun.get(envelope.runId)
        const pending = workspaceId ? pendingAppApprovals.get(workspaceId) : null
        if (workspaceId && pending) {
          if (pending.resume) {
            const superseded = pending.resume
            clearApprovalTimer(superseded)
            superseded.resolve(computerUseErrorEnvelope(superseded.envelope.requestId, {
              code: "interrupted",
              message:
                "Codevalanche replaced this approval request with a newer one. Ask again once you have answered the request on screen.",
              retryable: true,
            }))
          }
          const approver = approversByRun.get(envelope.runId)
          logEvent("computer_use.approval_requested", {
            runId: envelope.runId,
            app: applications.get(pending.appId)?.displayName ?? null,
            tier: pending.controlTier,
            where: approver ? "conversation" : "activity",
          })
          const parked = new Promise<CodevalancheComputerUseResponseEnvelope>((resolve, reject) => {
            // Asked in the conversation: it waits as long as the person takes,
            // exactly like the harness's own permission prompts, and ends only
            // with the run. Asked only in Activity (a caller with no
            // conversation): released after the timeout, as before.
            const timeout = approver ? null : setTimeout(() => {
              releaseApproval(workspaceId, {
                code: "interrupted",
                message:
                  "Codevalanche stopped waiting for approval to control this application. Nothing was clicked or typed. Ask again when you are ready to answer.",
                retryable: true,
              })
            }, approvalTimeoutMs)
            timeout?.unref?.()
            pendingAppApprovals.set(workspaceId, {
              ...pending,
              resume: { envelope, resolve, reject, timeout, signal },
            })
          })
          if (approver) void askInConversation(workspaceId, pending.nonce, approver)
          const answered = await parked
          noteOutcome(envelope, answered)
          return answered
        }
      }
      noteOutcome(envelope, response)
      return response
      } finally {
        pendingAdmissions.delete(admissionId)
        signal?.removeEventListener("abort", cancelApproval)
        publishAuthority()
      }
    },
    stop: () => input.host.stop(),
    readEnabled: () => readSettingsEnabled().catch(() => false),
  }

  /**
   * The person stopped this task's Computer Use. The approval it held is gone
   * (the host withdrew it with the session), and an "Always allow" does not
   * bring it back silently: the next `begin_session` is put to the person
   * again. Nothing reaches the host until they answer.
   */
  function askAgainAfterStop(
    envelope: CodevalancheComputerUseRequestEnvelope,
  ): CodevalancheComputerUseResponseEnvelope {
    const response = computerUseErrorEnvelope(envelope.requestId, {
      code: "app_approval_required",
      message: "The user stopped Computer Use for this task. Ask again before using this application.",
      retryable: true,
    })
    observeResponse(envelope, response, ++nativeSequence)
    return response
  }

  /** UPF 1.6: delete/send/pay asked per action (computerUseRiskyActionConfirmation.ts). */
  function confirmRiskyAction(envelope: CodevalancheComputerUseRequestEnvelope, signal: AbortSignal | undefined) {
    const sessionId = typeof envelope.request.sessionId === "string" ? envelope.request.sessionId : null
    const session = activeSession && activeSession.id === sessionId ? activeSession : null
    return confirmComputerUseRiskyAction({
      envelope,
      session,
      observation: latestObservation && latestObservationOwner?.sessionId === sessionId ? latestObservation : null,
      appDisplayName: session ? applications.get(session.target.appId)?.displayName ?? null : null,
      approver: approversByRun.get(envelope.runId),
      signal,
      log: logEvent,
    })
  }

  /** Put the question in the run's conversation and apply the answer. */
  async function askInConversation(
    workspaceId: string,
    nonce: string,
    approver: CodevalancheComputerUseAppApprover,
  ): Promise<void> {
    const pending = pendingAppApprovals.get(workspaceId)
    if (!pending || pending.nonce !== nonce) return
    let decision: CodevalancheComputerUseAppApprovalDecision
    try {
      decision = await approver({
        appDisplayName: applications.get(pending.appId)?.displayName ?? "this application",
        controlTier: pending.controlTier,
      })
    } catch {
      // The run ended or the question was withdrawn; whatever ended it has
      // already released the waiting tool call.
      return
    }
    try {
      await decideAppAccess({ workspaceId, nonce, decision })
    } catch {
      const still = pendingAppApprovals.get(workspaceId)
      if (still && still.nonce === nonce) {
        releaseApproval(workspaceId, {
          code: "interrupted",
          message: "Codevalanche could not apply the answer to this request. Nothing was clicked or typed. Ask again.",
          retryable: true,
        })
      }
    }
  }

  /** Log what an agent request came to: refusals, bounded per run. */
  function noteOutcome(
    envelope: CodevalancheComputerUseRequestEnvelope,
    response: CodevalancheComputerUseResponseEnvelope,
  ): void {
    if (response.response.type !== "error") return
    const code = response.response.error.code
    if (code === "app_approval_required") return
    logRefusal(envelope.runId, envelope.request.type, code)
  }

  async function managementRequest(
    request: CodevalancheComputerUseRequestEnvelope["request"],
    pendingToSettle?: PendingAppApproval,
  ): Promise<CodevalancheComputerUseResponseEnvelope> {
    managementSequence += 1
    const sequence = ++nativeSequence
    const mutation = request.type === "upsert_rule" || request.type === "revoke_rule"
    let response: CodevalancheComputerUseResponseEnvelope
    try {
      response = parseCodevalancheComputerUseResponse(await input.host.request({
        protocolVersion: CODEVALANCHE_COMPUTER_USE_PROTOCOL_VERSION,
        requestId: `computer-use-settings-${managementSequence}-${newId()}`,
        runId: "codevalanche-settings",
        turnId: "codevalanche-settings",
        request,
      }))
    } catch (error) {
      if (mutation) applyPolicySnapshot(sequence, null, [], true)
      throw error
    }
    if (mutation && response.response.type === "error" && response.response.error.code === "unavailable") {
      applyPolicySnapshot(sequence, null, [], true)
    }
    // The caller validates the receipt and records unknown on a mismatch.
    // Do not publish a terminal projection before that exact-ID validation.
    if (request.type === "stop_session" && response.response.type === "session_stopped"
      && response.response.sessionId !== request.sessionId) return response
    observeResponse({
      protocolVersion: CODEVALANCHE_COMPUTER_USE_PROTOCOL_VERSION,
      requestId: response.requestId,
      runId: "codevalanche-settings",
      turnId: "codevalanche-settings",
      request,
    }, response, sequence, pendingToSettle)
    return response
  }

  /**
   * Apply the person's answer to a pending "Let the agent use {app}?".
   *
   * - Allow for this task: a rule scoped to this run, which Stop withdraws.
   * - Always allow: a rule for the application itself, used by every later
   *   task until it is removed in Settings.
   * - Deny: no rule is written; this request is refused and the agent is told.
   *   A lasting refusal is the Settings "Denied apps" list. (Deny used to
   *   write a one-time rule without a run, which the host rejected as invalid,
   *   so the Deny button failed.)
   */
  async function decideAppAccess(decisionInput: {
    workspaceId: string
    nonce: string
    decision: CodevalancheComputerUseAppApprovalDecision
  }) {
    const { workspaceId, nonce } = decisionInput
    const pending = pendingAppApprovals.get(workspaceId)
    if (!pending || pending.deciding || pending.nonce !== nonce || workspaceByRun.get(pending.runId) !== workspaceId) {
      throw new Error("computer_use_decision_stale")
    }
    pending.deciding = true
    try {
      const runGeneration = readRunGeneration(pending.runId)
      const isDecisionCurrent = () => pendingAppApprovals.get(workspaceId) === pending
        && pending.nonce === nonce
        && readRunGeneration(pending.runId) === runGeneration
        && workspaceByRun.get(pending.runId) === workspaceId
      if (decisionInput.decision !== "deny") {
        const listed = await managementRequest({ type: "list_apps" })
        const app = listed.response.type === "apps"
          ? listed.response.apps.find((candidate) => candidate.id === pending.appId)
          : undefined
        if (!app) throw new Error("computer_use_app_not_found")
        if (!pending.identity || pending.identity.canonicalId !== app.identity.canonicalId
          || pending.identity.digest !== app.identity.digest) throw new Error("computer_use_decision_stale")
        // App discovery can outlive Stop, revocation or the requesting run.
        // Fence the grant write itself; the later reply fence only protects UI
        // settlement and cannot undo an already dispatched native mutation.
        if (!isDecisionCurrent()) {
          throw new Error("computer_use_decision_stale")
        }
        const response = await managementRequest({
          type: "upsert_rule",
          rule: {
            grantId: pending.grantId,
            identity: app.identity,
            displayName: app.displayName,
            controlTier: pending.controlTier,
            decision: "allow",
            scope: decisionInput.decision === "allow_always" ? "always" : "once",
            sessionId: decisionInput.decision === "allow_always" ? null : pending.runId,
            approvedAtMs: now(),
            revokedAtMs: null,
          },
        }, pending)
        if (response.response.type !== "rule_updated") {
          throw new Error("computer_use_rule_update_failed")
        }
      }
      if (!isDecisionCurrent()) throw new Error("computer_use_decision_stale")
      const settled = settleCodevalancheWorkspaceComputerUseDecision({
        workspaceId,
        nonce,
        decision: decisionInput.decision,
        nowMs: now(),
      })
      if (!settled.ok) throw new Error(settled.error)
      pendingAppApprovals.delete(workspaceId)
      if (decisionInput.decision !== "deny") stoppedRuns.delete(pending.runId)
      logEvent("computer_use.approval_decided", {
        runId: pending.runId,
        app: applications.get(pending.appId)?.displayName ?? null,
        decision: decisionInput.decision,
      })
      if (pending.resume) {
        clearApprovalTimer(pending.resume)
        if (decisionInput.decision === "deny") {
          pending.resume.resolve({
            protocolVersion: CODEVALANCHE_COMPUTER_USE_PROTOCOL_VERSION,
            requestId: pending.resume.envelope.requestId,
            response: {
              type: "error",
              error: {
                code: "target_denied",
                message: "The user denied Computer Use access to this application.",
                retryable: false,
              },
            },
          })
        } else {
          try {
            // 18.3: re-check ownership before RESUMING a queued request too —
            // the approval may have been answered after the run that asked for
            // it ended.
            const resumeEnvelope = pending.resume.envelope
            const resumeAdmission = captureAdmission(pending.runId)
            const enabled = await readSettingsEnabled()
            if (!enabled) await endEverySessionForDisabledSettings()
            if (!enabled || pending.resume.signal?.aborted || !admissionIsCurrent(resumeAdmission)
              || resumeAdmission.generation !== runGeneration) {
              pending.resume.resolve(retiredAdmission(resumeEnvelope.requestId))
            } else {
              const resumed = await requestObservedNative(resumeEnvelope, false, resumeAdmission, pending.resume.signal)
              pending.resume.resolve(resumed)
            }
          } catch (error) {
            const failure = error instanceof Error ? error : new Error("computer_use_resume_failed")
            pending.resume.reject(failure)
            throw failure
          }
        }
      }
      return { ok: true as const, session: settled.session }
    } finally {
      pending.deciding = false
    }
  }

  /**
   * The host said, unasked, that a session ended (Esc) or that it went away
   * (CU-8). The desktop used to keep showing "Computer Use is active" until
   * the agent's next call failed.
   */
  function handleHostEvent(event: CodevalancheDesktopComputerUseHostEvent): void {
    const live = activeSession
    const currentStop = stopRequests.get(controlSequence)
    const alreadyFenced = currentStop?.affectsRuntime && currentStop.request.authorityEpoch === authorityEpoch
    if (event.type === "physical_escape") {
      if (!event.hostEpoch || !Number.isSafeInteger(event.nativeAuthorityEpoch) || event.nativeAuthorityEpoch <= 0) return
      ownedCleanupUnconfirmed = true
      if (!alreadyFenced) {
        fenceCurrentAdmissions([...workspaceByRun.keys()], true)
        // The independent client settles this even if the ordinary capture
        // never returns. The latch notification itself is not cleanup proof.
        void stopKnownSession("user_requested")
      }
      return
    }
    if (event.type === "host_stop_ack") {
      applyIndependentStopAck(event.ack.controlSeq, event.ack)
      return
    }
    if (event.type === "host_stop_unknown") {
      ownedCleanupUnconfirmed = true
      if (!alreadyFenced) fenceCurrentAdmissions([...workspaceByRun.keys()], false)
      appliedState = "unknown"
      stopError = event.reason
      publishAuthority()
      return
    }
    if (event.type === "session_stopped") {
      const alreadyEnded = endedSessionIds.has(event.sessionId)
      rememberEndedSession(event.sessionId)
      if (event.reason === "escape_pressed" && !alreadyEnded) fenceCurrentAdmissions([...workspaceByRun.keys()], true)
      if (!live || live.id !== event.sessionId) return
      confirmSessionCleanup(live.id, activeSessionAdmission)
      ownedCleanupUnconfirmed = false
      if (event.reason === "escape_pressed" || event.reason === "user_requested") rememberStoppedRun(live.runId)
      projectWorkspaceActivity({
        protocolVersion: CODEVALANCHE_COMPUTER_USE_PROTOCOL_VERSION,
        requestId: "computer-use-host-event",
        runId: live.runId,
        turnId: live.turnId,
        request: { type: "stop_session", sessionId: live.id },
      }, { type: "session_stopped", sessionId: live.id, reason: event.reason }, live, nativeSequence)
      flushRunStats(live.runId, "computer_use.session_stopped", { reason: event.reason })
      activeSession = null
      latestObservation = null
      latestObservationOwner = null
      appliedState = inFlight.size ? "stopping" : "stopped"
      stopError = null
      publishAuthority()
      return
    }
    logEvent("computer_use.host_exited", { hadSession: Boolean(live) })
    if (!alreadyFenced) fenceCurrentAdmissions([...workspaceByRun.keys()], false)
    if (ownedCleanupUnconfirmed || inFlightOwners.size) {
      ownedCleanupUnconfirmed = true
      appliedState = "unknown"
      stopError ??= "computer_use_owned_input_cleanup_unconfirmed"
      publishAuthority()
      return
    }
    if (!live) {
      appliedState = inFlight.size ? "stopping" : "stopped"
      stopError = null
      publishAuthority()
      return
    }
    rememberEndedSession(live.id)
    projectWorkspaceActivity({
      protocolVersion: CODEVALANCHE_COMPUTER_USE_PROTOCOL_VERSION,
      requestId: "computer-use-host-event",
      runId: live.runId,
      turnId: live.turnId,
      request: { type: "stop_session", sessionId: live.id },
    }, { type: "session_stopped", sessionId: live.id, reason: "owner_exited" }, live, nativeSequence)
    activeSession = null
    latestObservation = null
    latestObservationOwner = null
    appliedState = inFlight.size ? "stopping" : "stopped"
    stopError = null
    publishAuthority()
  }
  input.host.onEvent?.(handleHostEvent)

  return {
    host,
    bindRunWorkspace(runId: string, workspaceId: string) {
      const safeRunId = runId.trim()
      const safeWorkspaceId = workspaceId.trim()
      if (!safeRunId || !safeWorkspaceId) throw new Error("computer_use_run_binding_invalid")
      if (!registeredRuns.has(safeRunId) || workspaceByRun.get(safeRunId) !== safeWorkspaceId) retireRunGeneration(safeRunId)
      workspaceByRun.set(safeRunId, safeWorkspaceId)
      registeredRuns.add(safeRunId)
      publishAuthority()
    },
    releaseRunWorkspace(runId: string) {
      const safeRunId = runId.trim()
      workspaceByRun.delete(safeRunId)
      registeredRuns.delete(safeRunId)
      approversByRun.delete(safeRunId)
      retireRunGeneration(safeRunId)
      publishAuthority()
    },
    decideAppAccess,
    attachRunApprover(runId: string, approver: CodevalancheComputerUseAppApprover) {
      const safeRunId = runId.trim()
      if (!safeRunId) throw new Error("computer_use_run_binding_invalid")
      approversByRun.set(safeRunId, approver)
    },
    async endRun(runId: string, reason: "run_cancelled" | "owner_exited" = "owner_exited") {
      const safeRunId = runId.trim()
      const retiringAdmission = activeSession?.runId === safeRunId ? activeSessionAdmission : captureAdmission(safeRunId)
      const hadNativeWork = [...inFlightOwners.values()].some(owner => owner.runId === safeRunId)
      retireRunGeneration(safeRunId)
      const retiredGeneration = readRunGeneration(safeRunId)
      registeredRuns.delete(safeRunId)
      approversByRun.delete(safeRunId)
      publishAuthority()
      try {
        const pendingEntry = [...pendingAppApprovals.entries()]
          .find(([, pending]) => pending.runId === safeRunId)
        if (pendingEntry) {
          const [workspaceId, pending] = pendingEntry
          settleCodevalancheWorkspaceComputerUseDecision({
            workspaceId,
            nonce: pending.nonce,
            decision: "deny",
            nowMs: now(),
          })
          clearApprovalTimer(pending.resume)
          pending.resume?.resolve({
            protocolVersion: CODEVALANCHE_COMPUTER_USE_PROTOCOL_VERSION,
            requestId: pending.resume.envelope.requestId,
            response: {
              type: "error",
              error: {
                code: "interrupted",
                message: "The Computer Use run ended before app approval completed.",
                retryable: false,
              },
            },
          })
          pendingAppApprovals.delete(workspaceId)
        }
        if (activeSession?.runId === safeRunId || hadNativeWork && retiringAdmission) {
          const admission = retiringAdmission
          await stopKnownSession(reason, admission ? { kind: "run", ...admission,
            ...(activeSession?.runId === safeRunId ? { sessionId: activeSession.id } : {}) } : { kind: "host" })
        }
      } finally {
        if (readRunGeneration(safeRunId) === retiredGeneration) {
          workspaceByRun.delete(safeRunId)
          stoppedRuns.delete(safeRunId)
          if (hasRunStats(safeRunId)) flushRunStats(safeRunId, "computer_use.run_ended", { reason })
        }
      }
    },
    readSnapshot(): CodevalancheDesktopComputerUseRuntimeSnapshot {
      return { activeSession, latestObservation, authority: readAuthority() }
    },
    subscribeAuthority(listener: (snapshot: ComputerUseAuthoritySnapshot) => void, afterSeq = -1) {
      const subscription: AuthoritySubscription = { listener, cursor: afterSeq }
      authorityListeners.add(subscription)
      if (authoritySeq > afterSeq) {
        subscription.cursor = authoritySeq
        try { listener(readAuthority()) } catch { /* Initial projection is isolated too. */ }
      }
      return () => { authorityListeners.delete(subscription) }
    },
    async applySettingsEnabled(enabled: boolean) {
      if (!enabled) await endEverySessionForDisabledSettings()
      else { preferenceEnabled = true; publishAuthority() }
      return readAuthority()
    },
    async status(): Promise<CodevalancheDesktopComputerUseStatus> {
      // The Settings surface reads status; a switch that was turned off since
      // the last agent request ends the session HERE rather than waiting for a
      // run that may never come. Only a definitive `false` tears down — a
      // settings file that cannot be read is not a decision to revoke.
      if (await readSettingsEnabled().then((enabled) => !enabled, () => false)) {
        await endEverySessionForDisabledSettings()
        // Switched off: nothing to show, and no reason to start the host just
        // to answer (CU-14). It used to run from app start with the feature off.
        return {
          ok: true,
          enabled: false,
          capabilities: CODEVALANCHE_COMPUTER_USE_UNAVAILABLE_CAPABILITIES,
          activeSession,
          rules: [],
          apps: [],
          authority: readAuthority(),
        }
      }
      preferenceEnabled = true
      const hello = await managementRequest({ type: "hello" })
      const rules = await managementRequest({ type: "list_rules" })
      const apps = await managementRequest({ type: "list_apps" })
      if (hello.response.type !== "hello"
        || rules.response.type !== "rules"
        || apps.response.type !== "apps") {
        throw new Error("computer_use_status_response_invalid")
      }
      return {
        ok: true,
        enabled: true,
        capabilities: hello.response.capabilities,
        activeSession,
        rules: rules.response.rules,
        apps: apps.response.apps,
        authority: readAuthority(),
      }
    },
    async upsertDeniedRule(appId: string) {
      const apps = await managementRequest({ type: "list_apps" })
      const app = apps.response.type === "apps"
        ? apps.response.apps.find((candidate) => candidate.id === appId)
        : null
      if (!app) throw new Error("computer_use_app_not_found")
      const response = await managementRequest({
        type: "upsert_rule",
        rule: {
          grantId: `deny-${newId()}`,
          identity: app.identity,
          displayName: app.displayName,
          controlTier: "denied",
          decision: "deny",
          scope: "always",
          sessionId: null,
          approvedAtMs: now(),
          revokedAtMs: null,
        },
      })
      if (response.response.type !== "rule_updated") {
        throw new Error("computer_use_rule_update_failed")
      }
      return { ok: true as const, rule: response.response.rule }
    },
    async revokeRule(grantId: string) {
      const response = await managementRequest({
        type: "revoke_rule",
        grantId,
        revokedAtMs: now(),
      })
      if (response.response.type !== "rule_revoked") {
        throw new Error("computer_use_rule_revoke_failed")
      }
      return { ok: true as const }
    },
    async stopActiveSession() { // #199: answers with the session still live after the host's reply.
      fenceCurrentAdmissions([...workspaceByRun.keys()], true)
      // The person pressed Stop: this task asks again before it may take the
      // app back (the host withdraws the task's approval with the session).
      await stopKnownSession("user_requested")
      return { ok: appliedState !== "unknown" && appliedState !== "stopping", activeSessionId: this.readSnapshot().activeSession?.id ?? null }
    },
    async stopWorkspaceSession(workspaceId: string, sessionId: string) {
      const safeWorkspaceId = workspaceId.trim()
      const safeSessionId = sessionId.trim()
      const pending = pendingAppApprovals.get(safeWorkspaceId)
      if (pending && safeSessionId === `pending-${pending.runId}`) {
        for (const [runId, workspace] of workspaceByRun) {
          if (workspace === safeWorkspaceId) retireRunGeneration(runId)
        }
        rememberStoppedRun(pending.runId)
        const settled = settleCodevalancheWorkspaceComputerUseDecision({
          workspaceId: safeWorkspaceId,
          nonce: pending.nonce,
          decision: "deny",
          nowMs: now(),
        })
        if (!settled.ok) throw new Error(settled.error)
        clearApprovalTimer(pending.resume)
        pending.resume?.resolve({
          protocolVersion: CODEVALANCHE_COMPUTER_USE_PROTOCOL_VERSION,
          requestId: pending.resume.envelope.requestId,
          response: {
            type: "error",
            error: {
              code: "interrupted",
              message: "The user stopped this Computer Use request.",
              retryable: false,
            },
          },
        })
        pendingAppApprovals.delete(safeWorkspaceId)
        publishAuthority()
        return { ok: true as const }
      }
      if (!activeSession || activeSession.id !== safeSessionId) {
        throw new Error("computer_use_session_stale")
      }
      if (workspaceByRun.get(activeSession.runId) !== safeWorkspaceId) {
        throw new Error("computer_use_session_stale")
      }
      const admission = activeSessionAdmission
      fenceCurrentAdmissions([...workspaceByRun].filter(([, workspace]) => workspace === safeWorkspaceId).map(([runId]) => runId), true)
      await stopKnownSession("user_requested", admission ? { kind: "run", ...admission, sessionId: safeSessionId } : { kind: "host" })
      return { ok: true as const }
    },
  }
}

type CodevalancheDesktopComputerUseRuntime = ReturnType<
  typeof createCodevalancheDesktopComputerUseRuntime
>

type RuntimeGlobal = typeof globalThis & {
  __codevalancheDesktopComputerUseRuntime?: CodevalancheDesktopComputerUseRuntime
}

export function getCodevalancheDesktopComputerUseRuntimeFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): CodevalancheDesktopComputerUseRuntime | null {
  const runtimeGlobal = globalThis as RuntimeGlobal
  if (runtimeGlobal.__codevalancheDesktopComputerUseRuntime) {
    return runtimeGlobal.__codevalancheDesktopComputerUseRuntime
  }
  const config = resolveCodevalancheDesktopComputerUseRuntimeConfig({ env })
  if (!config) return null
  const runtime = createCodevalancheDesktopComputerUseRuntime({
    env,
    host: createLazyCodevalancheDesktopComputerUseHostPort(() =>
      getOrCreateCodevalancheDesktopComputerUseHostClient({ ...config, env })),
  })
  runtimeGlobal.__codevalancheDesktopComputerUseRuntime = runtime
  // UPF 1.3: a verified remote "off" ends every session at once.
  bindCodevalancheComputerUseRuntimeToRemoteKillSwitch(runtime, getCodevalancheDesktopRemoteKillSwitch(env))
  return runtime
}

function __resetCodevalancheDesktopComputerUseRuntimeForTests(): void {
  delete (globalThis as RuntimeGlobal).__codevalancheDesktopComputerUseRuntime
}
