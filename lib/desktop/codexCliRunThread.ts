import { assertActivePermissionProfile, describeCodexApprovalSettingsForTrace, readCodexConfigDeveloperInstructions, resolveRestatedCodexApprovalSettings, traceCodexApprovalSettingsMismatch, type CodexApprovalSettingsOverride } from "./codexCliApprovalConfig.ts"
import { CodevalancheDesktopCodexCliAppServerProcessError, type CodevalancheDesktopCodexCliAppServerSession } from "./codevalancheDesktopCodexCliAppServerProcess.ts"
import { traceCodevalancheRun } from "./codevalancheDesktopRunTrace.ts"
import { buildCodevalancheHarnessPermissionModeEnvelope, readCodexThreadPermissionModeReport, reportsCodevalancheHarnessPermissionMode } from "../agent/codevalancheHarnessPermissionModeReport.ts"
import { isRecord } from "./codexCliRunNotificationProjection.ts"
import { captureCodevalancheProjectsCodexInstalledOffer } from "./codevalancheDesktopProjectsInstalledOffer.ts"
import type { CodevalanchePeerMcpToolDefinition } from "./codevalancheDesktopPeerTools.ts"

export type CodexProjectsInstalledOffer = ReturnType<typeof captureCodevalancheProjectsCodexInstalledOffer>

/** #183: what became of a fork's `thread/fork`; a refusal names why for the run's notice. */
type CodexRunThreadForkOutcome =
  | { readonly kind: "forked" }
  | { readonly kind: "refused"; readonly reason: "source_session_missing" | "fork_refused" }

/** Native personal instructions remain authoritative; an authorized fresh Projects offer adds its static role protocol. */
export async function prepareCodexRunThread(input: {
  readonly session: CodevalancheDesktopCodexCliAppServerSession
  readonly stored: { readonly threadId: string } | null
  /** #183: a fork's first turn, with no thread of its own: fork the source's thread through its turn. */
  readonly fork?: { readonly threadId: string; readonly lastTurnId: string } | null
  /** Owner log, 31 Oct: a stored thread Codex no longer has (another CODEX_HOME) starts a new one instead of failing the message. */
  readonly freshOnMissing?: boolean
  readonly parameters: Record<string, unknown>
  readonly dynamicTools: readonly unknown[]
  readonly permissionProfileId: string | null
  readonly askForApprovalSettings: CodexApprovalSettingsOverride | null
  readonly personalConfig: Record<string, unknown> | null
  readonly projectsOffer?: boolean
  readonly projectsInstructions?: string
  /** Private actual fresh-start transport; no public/model argument can install an offer. */
  readonly projectsInstallation?: {
    runId: string; workspaceRoot: string; tools: readonly CodevalanchePeerMcpToolDefinition[]; current(): boolean
  }
  readonly timeoutMs: number
  readonly traceRunId: string
  readonly emitStdout?: (line: string) => void
}) {
  const { stored, askForApprovalSettings, permissionProfileId, traceRunId } = input
  if ((input.projectsOffer || input.projectsInstructions?.trim() || input.projectsInstallation) && (stored || input.fork)) throw new Error("projects_native_resume_tool_offer_unqualified")
  if (input.projectsInstructions?.trim() && !input.personalConfig) throw new Error("projects_native_personal_instructions_unavailable")
  const developerInstructions = input.projectsInstructions?.trim()
    ? [readCodexConfigDeveloperInstructions(input.personalConfig!), input.projectsInstructions].filter(Boolean).join("\n\n") : undefined
  const startParameters = {
    ...input.parameters, ephemeral: false, ...(input.dynamicTools.length > 0 ? { dynamicTools: input.dynamicTools } : {}),
    ...(developerInstructions ? { developerInstructions } : {}),
  }
  const projectsInstalledOffer = input.projectsInstallation ? captureCodevalancheProjectsCodexInstalledOffer({
    ...input.projectsInstallation, session: input.session, instructions: input.projectsInstructions,
    dynamicTools: Array.isArray(startParameters.dynamicTools) ? startParameters.dynamicTools : [],
    developerInstructions: typeof startParameters.developerInstructions === "string" ? startParameters.developerInstructions : "",
    current: () => input.session.isTransportCurrent() && input.projectsInstallation!.current(),
  }) : undefined
  const startThread = () => input.session.request("thread/start", startParameters, input.timeoutMs, "session", "thread_start")
  try {
  // #183: Codex's own fork. The source thread is only read; the fork is a
  // persisted thread of its own, and like a resume it keeps the source's
  // persisted tool definitions. A fork Codex refuses starts a thread of its
  // own, said on the run by the caller (`fork: "refused"`), never pretended.
  const fork = stored ? null : input.fork ?? null
  let forkOutcome = null as CodexRunThreadForkOutcome | null
  let resumeMissing = false as boolean
  const response = stored ? await input.session.request("thread/resume", {
    threadId: stored.threadId, ...input.parameters, excludeTurns: true,
    // Pin156 resume cannot adopt recalculated dynamicTools. Persisted native
    // definitions remain the authority, irrespective of our current offer.
  }, input.timeoutMs, "session", "thread_resume").catch((error: unknown) => {
    if (!input.freshOnMissing || !(error instanceof CodevalancheDesktopCodexCliAppServerProcessError) || error.code !== "request_failed"
      || error.requestErrorKind !== "thread_not_found") throw error
    resumeMissing = true
    traceCodevalancheRun(traceRunId, "thread.resume_missing_fresh_start", { protocolErrorCode: error.protocolErrorCode })
    return startThread()
  }) : fork ? await input.session.request("thread/fork", {
    threadId: fork.threadId, lastTurnId: fork.lastTurnId, ...input.parameters, excludeTurns: true, ephemeral: false,
  }, input.timeoutMs, "session", "thread_fork").then((forked) => { forkOutcome = { kind: "forked" }; return forked }, (error: unknown) => {
    if (!(error instanceof CodevalancheDesktopCodexCliAppServerProcessError) || error.code !== "request_failed") throw error
    const reason = error.requestErrorKind === "thread_not_found" ? "source_session_missing" as const : "fork_refused" as const
    forkOutcome = { kind: "refused", reason }
    traceCodevalancheRun(traceRunId, "native_fork.thread_fork_refused", { reason, protocolErrorCode: error.protocolErrorCode })
    return startThread()
  }) : await startThread()
  const forked = forkOutcome?.kind === "forked", resumed = Boolean(stored) && !resumeMissing
  if (permissionProfileId) assertActivePermissionProfile(response, permissionProfileId)
  if (askForApprovalSettings) traceCodexApprovalSettingsMismatch(traceRunId, response, askForApprovalSettings)
  const thread = isRecord(response) && isRecord(response.thread) ? response.thread : null
  const threadId = typeof thread?.id === "string" && thread.id.trim() ? thread.id.trim() : null
  if (resumed && (!threadId || threadId !== stored!.threadId)) throw new Error("codex_cli_thread_resume_identity_mismatch")
  if (fork && threadId === fork.threadId) throw new Error("codex_cli_thread_fork_identity_mismatch")
  if (!threadId) throw new Error("codex_cli_thread_start_identity_missing")
  projectsInstalledOffer?.bindAcceptedThread(threadId)
  let turnApprovalSettings = askForApprovalSettings
  // #54 (owner, 11 Oct 2026): nothing picked (no profile at all) restates the
  // person's own config too, so a thread an earlier built-in row wrote into
  // does not keep that row's approval settings.
  if ((resumed || forked) && !askForApprovalSettings) {
    turnApprovalSettings = resolveRestatedCodexApprovalSettings({ resumed: response, config: input.personalConfig })
    if (turnApprovalSettings) traceCodevalancheRun(traceRunId, "approval_settings.restated", describeCodexApprovalSettingsForTrace(turnApprovalSettings))
  }
  // Owner, 11 Oct 2026: launched with no profile, the mode Codex names (profile,
  // approval policy, reviewer — as restated for this turn) is the person's own setting.
  const reported = reportsCodevalancheHarnessPermissionMode(permissionProfileId)
    ? readCodexThreadPermissionModeReport(isRecord(response) && turnApprovalSettings ? { ...response, ...turnApprovalSettings } : response)
    : null
  const reportLine = reported ? buildCodevalancheHarnessPermissionModeEnvelope(reported) : null
  if (reportLine) input.emitStdout?.(reportLine)
  return { threadId, turnApprovalSettings, fork: forkOutcome, resumeMissing, permissionReportLine: reportLine, ...(projectsInstalledOffer ? { projectsInstalledOffer } : {}) }
  } catch (error) { projectsInstalledOffer?.close(); throw error }
}
