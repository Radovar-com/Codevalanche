import type { CodevalancheAgentProviderExecutor } from "../agent/codevalancheAgentRunOwner.ts"
import type { CodevalancheAgentExternalAgentDiffArtifact, CodevalancheAgentExternalAgentRunOutput, CodevalancheAgentExternalAgentUndoPreimage } from "../agent/codevalancheAgentExternalAgentRun.ts"
import type { CodevalancheProviderDriverId } from "../ai/providerIdentity.ts"
import type { isCodevalancheDesktopSecretAuthorityCurrentAsync } from "../ai/codevalancheDesktopSecretAuthority.ts"
import type { CodevalancheCodexLocalEngineHomeFactory } from "./local-models/codexCliLocalEngineHome.ts"
import type { CodevalancheLocalEngineModelReadyWaitDependencies, waitForCodevalancheLocalEngineModelReady } from "./local-models/codevalancheDesktopLocalEngineModelReadyWait.ts"
import type { buildCodevalancheDesktopCodexCliAppServerArgs } from "./codevalancheDesktopCodexCliAppServerContract.ts"
import type { CodevalancheDesktopPluginLaunchReader } from "./plugins/codevalancheDesktopPluginLaunch.ts"
import type { CodevalancheDesktopWorkspaceWriteSafetyGuard } from "./codevalancheDesktopWorkspaceWriteSafety.ts"
import type { AgentTurnJournalPort } from "./agentTurnJournalLifecycle.ts"
import type { CodevalanchePreturnInventoryContext } from "./git/codevalancheDesktopPreturnGitStatus.ts"
import type { CodevalancheDesktopWorkspaceMutationSummarySnapshot } from "./codevalancheDesktopNativeWorkspaceObservation.ts"
import type { CodevalancheDesktopWorkspaceMutationObservationOptions } from "./codevalancheDesktopNativeWorkspaceObservation.ts"
import type { CodevalancheDesktopCodexCliNativeRefresh } from "./codevalancheDesktopCodexCliSubscriptionRefresh.ts"
import type { CodevalancheDesktopComputerUseHostPort } from "./codevalancheDesktopComputerUseAuthority.ts"
import type { CodevalancheDesktopBrowserHostResolver } from "./codevalancheDesktopBrowserTools.ts"
import type { CodevalancheDesktopPeerHostResolver } from "./codevalancheDesktopPeerTools.ts"
import type { CodevalancheDesktopPreviewHostResolver } from "./codevalancheDesktopPreviewTools.ts"
import type { CodevalancheDesktopWakeHostResolver } from "./codevalancheDesktopWakeTools.ts"
import type { CodevalancheComputerUseToolSelection } from "./codevalancheDesktopComputerUseTools.ts"
import type { CodevalancheComputerUseAppApprover } from "./codevalancheDesktopComputerUseRuntime.ts"
import type { CodevalancheDesktopCodexThreadIdentity } from "./chat/codevalancheDesktopCodexThreadStore.ts"
import type { CodevalancheDesktopCodexCliAppServerSpawn, CodevalancheDesktopCodexCliTerminateAppServerTree, CodevalancheOwnedCliProcessFactory } from "./codevalancheDesktopCodexCliAppServerProcess.ts"
import type { materializeCodevalancheDesktopNativeAttachments } from "./chat/codevalancheDesktopNativeAttachments.ts"
import type { CodexApplicationContextCheckpoint } from "./codexCliApplicationContextCheckpoint.ts"

export type CodevalancheCodexCliAbortControllerRegistrar = (
  runId: string,
  controller: AbortController,
  activeIdentity?: { workspaceId: string; conversationId: string },
) => void | (() => void)

type CodevalancheCodexCliThreadStore = {
  read(
    workspaceId: string,
    conversationId: string,
    identity: CodevalancheDesktopCodexThreadIdentity,
  ): Promise<{ readonly threadId: string; readonly applicationContext?: CodexApplicationContextCheckpoint } | null>
  upsert(
    workspaceId: string,
    conversationId: string,
    threadId: string,
    signal: AbortSignal,
    identity: CodevalancheDesktopCodexThreadIdentity,
  ): Promise<boolean>
  writeApplicationContext?(
    workspaceId: string, conversationId: string, threadId: string, signal: AbortSignal,
    identity: CodevalancheDesktopCodexThreadIdentity, applicationContext: CodexApplicationContextCheckpoint | null,
  ): Promise<boolean>
  /** Opaque CODEX_HOME digests already recorded for the conversation (separate history). */
  readHomeIds?(workspaceId: string, conversationId: string): Promise<ReadonlySet<string>>
}

export type CodevalancheCodexCliProviderInput = {
  turnJournal?: AgentTurnJournalPort
  id: string
  transport: CodevalancheAgentProviderExecutor["transport"]
  env: Record<string, string>
  /**
   * The one driver this executor serves. A BYOK vendor gateway driver
   * (`grok`, `meta`, `gemini`, …) is admitted only together with
   * `credentialRoute: "vendor_api_gateway"`, and its row in
   * `codevalancheApiKeyHarnessGateways.ts` supplies the endpoint, the wire
   * dialect and the credential env key.
   */
  expectedDriverId: CodevalancheProviderDriverId
  /**
   * `subscription` (default) is the native account route: the exact CODEX_HOME
   * account must match the selected connection.
   *
   * `local_engine` executes a Codevalanche-SERVED local model over the loopback
   * OpenAI Responses facade. Its credential is a per-run engine grant, so it
   * requires no subscription identity — and it therefore may never be used for
   * a cloud driver: `expectedDriverId` must be the local driver.
   */
  credentialRoute?: "subscription" | "openai_api_key" | "local_engine" | "local_server" | "vendor_api_gateway"
  resolveLocalServerLaunch?: (modelId: string, signal?: AbortSignal) => Promise<
    { ok: true; baseUrl: string; token: string; capacity?: import("./local-models/codevalancheDesktopLocalServerCapacity.ts").CodevalancheLocalServerCapacity } | { ok: false; code: string; message: string }
  >
  /**
   * local_engine only. Resolves the loopback launch at run time (base URL +
   * engine token). Injected so this provider imports no engine-lifecycle
   * module; absence REFUSES the run, it never falls back to a cloud credential.
   */
  resolveLocalEngineLaunch?: () => Promise<
    { ok: true; baseUrl: string; token: string } | { ok: false; code: string; message: string }
  >
  /** local_engine only: builds the isolated per-run CODEX_HOME. Injectable for tests. */
  createLocalEngineHome?: CodevalancheCodexLocalEngineHomeFactory
  /**
   * Windows only: "does the Codex in this CODEX_HOME use its elevated sandbox,
   * and is that set up?" (`codexCliWindowsElevatedSandbox.ts`). Injectable for
   * tests; a synthetic transport without one never asks.
   */
  probeWindowsElevatedSandbox?: (home: string) => Promise<boolean>
  /**
   * local_engine only (W4-F2): the engine's own context window for the selected
   * model — the SAME resolver the models route already publishes before the
   * first run, and the same one the Claude local route takes its window from
   * (W3-F4). Injected so this provider stays free of the load-plan reader in a
   * test, and so the meter after a local turn cannot contradict the meter
   * before it.
   */
  resolveLocalEngineContextWindow?: (selectedModelId: string) => {
    readonly maxTokens: number | null
    readonly effectiveTokens: number | null
  } | null
  /**
   * local_engine only (W4-F1): "does the engine this run is bound to still
   * answer?". Consulted only when the CLI reports a retryable transport error,
   * so a healthy run never probes at all. Injectable so a test can prove both
   * verdicts without a socket; the default is the product's own endpoint-trust
   * probe.
   */
  probeLocalEngineReachable?: () => Promise<boolean>
  /**
   * local_engine only (worker5, 20260903 — "Run failed 0s", the Codex-path
   * half of the same defect the Claude local route had). Waits for the
   * SELECTED model to finish loading before the app-server is spawned:
   * `resolveLocalEngineLaunch` only proves the control plane is reachable,
   * which is instant once the process exists, not that this model's weights
   * are loaded. Injectable so a test can prove both the wait and its timeout
   * without a real model.
   */
  waitForLocalEngineModelReady?: typeof waitForCodevalancheLocalEngineModelReady
  localEngineModelReadyWaitDeps?: CodevalancheLocalEngineModelReadyWaitDependencies
  managedLocalRoundLeaseTransport?: import("./local-models/managedLocalRoundLease.ts").ManagedLocalRoundLeaseTransport
  platform?: NodeJS.Platform
  arch?: NodeJS.Architecture
  executablePath?: string
  appServerArgsBuilder?: typeof buildCodevalancheDesktopCodexCliAppServerArgs
  /**
   * Plugins settings seam: enabled MCP servers projected to `-c mcp_servers.*`
   * overrides appended to the app-server argv. Absent adds nothing.
   */
  readPluginLaunchArgs?: CodevalancheDesktopPluginLaunchReader
  /**
   * The workspace diff reader. `beginRun`, when the reader offers it, opens a
   * per-turn baseline before the app-server is spawned so the diff read after
   * the turn holds only what this turn changed; a plain reader is read whole.
   */
  readDiff?: ((workspaceRoot: string) => Promise<string>) & {
    /** `preturn`: WP-WORKSCAN -- the turn's observation signal and its ONE shared git status. */
    beginRun?: (workspaceRoot: string, observation?: CodevalancheDesktopWorkspaceMutationObservationOptions, preturn?: CodevalanchePreturnInventoryContext) => Promise<{
      read: () => Promise<string>
      readUndoPreimage?: () => Promise<CodevalancheAgentExternalAgentUndoPreimage | null>
      readDiffMetadata?: () => { omittedCreatedPaths?: string[]; createdFilesUnfiltered?: boolean }
      readWorkspaceMutationAudit?: (diffArtifact: CodevalancheAgentExternalAgentDiffArtifact) => Promise<NonNullable<CodevalancheAgentExternalAgentRunOutput["workspaceMutationAudit"]> | null>
    }>
  }
  /** Verified durable run summaries; absence/unavailable index keeps attribution conservative. */
  readNativeWorkspaceMutationSummarySnapshot?: () => CodevalancheDesktopWorkspaceMutationSummarySnapshot | null
  /** Cross-request native worker liveness for a durable run id. */
  isNativeRunWorkerActive?: (runId: string) => boolean | null
  /**
   * The write-safety guard for a turn that writes the workspace directly. It
   * opens before the app-server is spawned and closes before the diff is read,
   * so an emptied file is put back before the user is asked to review the diff.
   * Absent on a caller that wires none; the run then reports nothing observed.
   */
  workspaceWriteSafety?: CodevalancheDesktopWorkspaceWriteSafetyGuard
  /**
   * WP-WORKSCAN (CVX-008): the total budget of the pre-turn workspace
   * observation (both baselines, enumeration and hashing included). Absent =
   * the shared default; the same rule applies on every credential route.
   */
  preturnObservationBudgetMs?: number
  registerAbortController?: CodevalancheCodexCliAbortControllerRegistrar
  /** Whether the person's Stop is recorded for the run (the answered-at-Stop rule, `codevalancheAgentAnsweredStop.ts`). */
  isRunStopRequested?: (runId: string) => boolean
  threadStore?: CodevalancheCodexCliThreadStore
  materializeNativeAttachments?: typeof materializeCodevalancheDesktopNativeAttachments
  spawnImpl?: CodevalancheDesktopCodexCliAppServerSpawn
  createOwnedProcess?: CodevalancheOwnedCliProcessFactory
  terminateProcessTree?: CodevalancheDesktopCodexCliTerminateAppServerTree
  /**
   * subscription only (mandate 13.2/13.4, lot D14): asks the NATIVE owner of the
   * selected CODEX_HOME to read its account with refresh enabled, so an expired
   * access token whose refresh credential is intact is renewed by the component
   * that owns it instead of being refused on our own reading of one `exp`.
   * Consulted only after the local derivation says `reconnect_required`, so a
   * healthy credential never reaches it. Injectable for tests; the default runs
   * the official metadata-only `account/read` app-server session.
   */
  refreshNativeSubscriptionAuth?: CodevalancheDesktopCodexCliNativeRefresh
  /** Grace for the native turn/interrupt acknowledgement before tree kill. */
  turnInterruptTimeoutMs?: number
  /** Bound for the local app-server `turn/steer` control acknowledgement. */
  turnSteerTimeoutMs?: number
  /**
   * Per-phase deadline for spawn -> initialize -> discovery -> thread
   * negotiation. Never reaches the turn, the approval wait or `turn/start`.
   */
  startupPhaseTimeoutMs?: number
  computerUseHost?: CodevalancheDesktopComputerUseHostPort
  resolveBrowserHost?: CodevalancheDesktopBrowserHostResolver
  resolvePeerHost?: CodevalancheDesktopPeerHostResolver
  /** W2-A04: the product's preview, so a long-lived server is not this run's child. */
  resolvePreviewHost?: CodevalancheDesktopPreviewHostResolver
  /** W6 items 16-17: the agent's own wake-ups. Absent = no wake tools, as before. */
  resolveWakeHost?: CodevalancheDesktopWakeHostResolver
  readApiAuthorityAsync?: typeof isCodevalancheDesktopSecretAuthorityCurrentAsync
  reportedNativeToolNames?: readonly string[]
  onComputerUseToolSelection?: (selection: CodevalancheComputerUseToolSelection) => void
  computerUseRunLifecycle?: Readonly<{
    begin: (binding: { runId: string; workspaceId: string }) => void
    /** Where this run asks "Let the agent use {app}?": its own conversation (CU-2). */
    attachApprover?: (binding: { runId: string; approver: CodevalancheComputerUseAppApprover }) => void
    end: (binding: {
      runId: string
      reason: "run_cancelled" | "owner_exited"
    }) => void | Promise<void>
  }>
}
