/**
 * Stable facade for Claude Code CLI external-agent helpers. NDJSON collection
 * lives in a leaf module; argv, spawn and child lifecycle remain here because
 * callers and security census pins depend on this public boundary.
 */

import { spawnCodevalancheBackgroundProcess } from "../../../../../lib/desktop/platform/codevalancheBackgroundProcess.ts"
import { spawnAgentTurnJournalChild } from "../../../../../lib/desktop/agentTurnDirectProcess.ts"
import { StringDecoder } from "node:string_decoder"
import { reportLegacyClaudeFailure } from "./legacyClaudeDiagnostics.ts"

import { classifyCodevalancheModelSelection } from "../../../../../lib/ai/codevalancheProviderContracts.ts"
import { readCodevalancheNativePermissionLaunchValue } from "../../../../../lib/ai/codevalancheNativePermission.ts"
import { resolveCodevalancheHarnessModelForLaunch } from "../../../../../lib/ai/codevalancheHarnessDefaultModel.ts"
import type { CodevalancheAgentExternalAgentChildProcessLike } from "../../../../../lib/agent/codevalancheAgentExternalAgentRun.ts"
import type { CodevalancheAgentReasoningEffort } from "../../../../../lib/agent/codevalancheAgentPlatformKernel.ts"
import type { CodevalancheDesktopClaudeCliReasoningEffort } from "../../../../../lib/desktop/codevalancheDesktopClaudeCliModels.ts"
import { assertClaudeCliModelId, normalizeClaudeCliReasoningEffort } from "../../../../../lib/desktop/claudeCliInvocationIdentity.ts"
import {
  terminateCodevalancheDesktopCodexCliAppServerTree,
} from "../../../../../lib/desktop/codevalancheDesktopCodexCliProcessTree.ts"
import {
  formatClaudeCliChildError,
} from "./claudeCliRunHelperUtils.ts"
import type { ClaudeCliStreamCollector } from "./claudeCliStreamCollector.ts"
import { buildCodevalancheWindowsCliLauncherInvocation } from "./windowsCliLauncherInvocation.ts"
import { guardClaudeCliUnixProcessGroup } from "./claudeCliUnixProcessGroupGuard.ts"

export {
  classifyClaudeCliErrorCode,
  CODEVALANCHE_CLAUDE_LOCAL_ENGINE_UNAVAILABLE_CODE,
  isClaudeCliMissingConversationSessionError,
  isClaudeCliSessionAlreadyInUseError,
} from "./claudeCliRunHelperUtils.ts"
export { createClaudeCliStreamCollector } from "./claudeCliStreamCollector.ts"
export type {
  ClaudeCliStreamCollector,
  ClaudeCliUsageTelemetry,
} from "./claudeCliStreamCollector.ts"

const CLAUDE_CLI_TERMINAL_EXIT_GRACE_MS = 2_000
/**
 * W2-A04: how long a run may wait for a background-task notification after the
 * MODEL has already ended its turn.
 *
 * Run `run_14_354ce1a2` (lot D19) ended its turn at 23:28:58.571Z and the
 * product held it "running" until 04:07:32 — 4 h 38 min 34 s — because a
 * `node server.mjs` the agent had started was still listed as a native
 * background task, and a live server never sends the `task_notification` that
 * would clear it. The wait was unbounded by construction.
 *
 * Two minutes is the window in which a genuinely finishing task (a test run, a
 * build) reports back and the turn continues exactly as it did before. Past it,
 * the run goes terminal carrying `harness_background_work state=released` and
 * NOTHING is killed: what happens to live background work is the user's call.
 *
 * BUGURI-LIVE-20261009 #8: the bound applies to SHELL work only. While a
 * subagent (`local_agent`) is pending the turn stays open, because a subagent
 * reports back on its own and native Claude Code keeps it alive across turns.
 */
const CLAUDE_CLI_BACKGROUND_HOLD_MS = 120_000
/**
 * W2-A04: how long a FOREGROUND command may hold the turn before the run says
 * so. Reproduced on claude.exe 2.1.268: a foreground `node server.mjs` blocks
 * the Bash tool for its whole 120 s timeout emitting only `tool_progress`, so
 * the notice has to land inside that window to be worth anything. One notice
 * per command; the user decides, and the product never kills the command.
 */
const CLAUDE_CLI_FOREGROUND_COMMAND_NOTICE_MS = 75_000
/**
 * F3 (live #14): how long a person's Stop waits for Claude Code to end its turn
 * after `interrupt` (measured: 5 ms on claude.exe 2.1.296) before it falls back
 * to ending the process tree, as Stop did before.
 */
const CLAUDE_CLI_INTERRUPT_GRACE_MS = 5_000
// No deadline by default. A turn runs for as long as the work takes - the
// owner's tasks can take hours or days - and it ends when the child exits or
// the user cancels. The idle window (formerly 120 s, then 10 and 60 minutes)
// only ever killed healthy long turns; a hung child is what Cancel is for.
// Tests may still inject a bounded deadline through `timeoutMs`.
const CLAUDE_CLI_IDLE_TIMEOUT_MS: number | null = null

export type CodevalancheClaudeCliSpawn = (
  command: string,
  args: string[],
  options: { cwd: string; env: Record<string, string>; stdin?: string; keepStdinOpen?: boolean },
) => CodevalancheAgentExternalAgentChildProcessLike

/**
 * Claude Code's spelling of the Windows launcher rule. The rule itself moved to
 * `windowsCliLauncherInvocation.ts` so a second harness cannot ship a second,
 * divergent copy of it (the Gemini CLI shipped without one and could not spawn
 * on Windows at all). This export stays because callers and the security census
 * pin THIS boundary.
 */
export function buildClaudeCliSpawnInvocation(input: {
  command: string
  args: string[]
  platform?: NodeJS.Platform
  comspec?: string | undefined
}): { command: string; args: string[] } {
  return buildCodevalancheWindowsCliLauncherInvocation(input)
}

type CodevalancheClaudeCliOptionalDetachableDataEmitter = {
  removeListener?(event: "data", handler: (chunk: unknown) => void): void
  resume?(): unknown
}

type CodevalancheClaudeCliOptionalDetachableChildEmitter = {
  removeListener?(event: "error", handler: (error: unknown) => void): void
  removeListener?(event: "exit", handler: (code: number | null) => void): void
}

export type CodevalancheClaudeCliProcessTreeTerminator = (input: {
  readonly env: Readonly<Record<string, string>>
  readonly pid: number
  readonly platform: NodeJS.Platform
}) => boolean | Promise<boolean>

export function buildClaudeCliArgs(input: {
  repositorySettingsTrusted?: boolean
  mcpConfigPath?: string | null
  mcpConfigMode?: "strict" | "additive"
  model: string | undefined
  reasoningEffort?: CodevalancheAgentReasoningEffort | CodevalancheDesktopClaudeCliReasoningEffort | null
  skipReasoningValidation?: boolean
  sessionId: string | undefined
  resume: boolean
  /**
   * #183: a forked conversation's first turn. Claude Code's own fork: the
   * source session is resumed into a NEW session (`--fork-session`) named by
   * `sessionId`, holding only the chain up to and including `resumeAtEntryId`
   * (`--resume-session-at`, Claude Code 2.1.296's print-mode truncating
   * resume). The source session's transcript is only read.
   */
  forkFrom?: { readonly sessionId: string; readonly resumeAtEntryId: string } | null
  /** Opaque mode advertised by the exact installed Claude CLI. */
  permissionMode?: string
  /** #56: `stdio` — Claude Code asks on its own stdin/stdout (`can_use_tool`), as it asks the Agent SDK. */
  permissionPromptTool?: "stdio" | null
  /**
   * Tools allowed without Claude Code's own prompt. Only the Computer Use
   * tools use it: once the person has approved an application, the agent
   * works in it without a pause per action.
   */
  preAllowedTools?: readonly string[]
  /**
   * Session-scoped runtime arguments produced by a Codevalanche seam, currently only
   * the portable-skills `--plugin-dir` pair. Absent by default so a run without
   * a skill selection keeps the exact argv it had before.
   */
  extraArgs?: readonly string[]
  /**
   * Read user messages from stdin as stream-json lines instead of one raw
   * prompt. This is what lets a message typed while the turn is running reach
   * the same session as its next turn (see claudeCliLiveInputRegistry.ts).
   */
  streamInput?: boolean
  replayUserMessages?: boolean
  /**
   * Text added after Claude Code's system prompt (`--append-system-prompt`),
   * never replacing it. Only the trusted voice dialogue passes it: an agent
   * run carries no instruction of Codevalanche's (owner, 9 Oct 2026, live
   * register #31), so its argv has no such flag at all.
   */
  appendSystemPrompt?: string
  /** Trusted server-resolved dialogue mode; never derived from request input. */
  restrictedVoiceDialogue?: boolean
  /**
   * F1 (security audit, 22 Oct 2026): the person said, for this exact folder,
   * that its own Claude settings may load (`codevalancheDesktopClaudeProjectSettingsTrust.ts`).
   * Anything but `true` starts Claude Code with `--setting-sources user`: the
   * folder's `.claude/settings*.json` (hooks, allow rules, mode, env) and its
   * `.mcp.json` servers are not read, as a terminal reads none of them before
   * "Do you trust the files in this folder?". `true` keeps Claude Code's own
   * default (every source), the argv it had before. The tool-less voice
   * dialogue never reads a folder's settings.
   */
  projectSettingsTrusted?: boolean
}): string[] {
  // Every route, including those without Claude reasoning controls, uses the
  // same model syntax guard before an opaque id can become an argv value.
  assertClaudeCliModelId(input.model)
  const args = [
    "-p",
    "--output-format", "stream-json",
    "--verbose",
    "--include-partial-messages",
    ...(input.streamInput ?["--input-format", "stream-json"] : []),
    ...(input.streamInput && input.replayUserMessages ? ["--replay-user-messages"] : []),
    ...(input.restrictedVoiceDialogue ? [] : input.extraArgs || []),
  ]
  // Astra 11 (trust asked in the run) and F1 (the project menu's persisted
  // per-folder trust) are two ways of the same explicit yes; either one lets
  // the folder's own settings load. Anything else reads only the user's.
  const repositorySettingsTrusted = (input.repositorySettingsTrusted === true || input.projectSettingsTrusted === true)
    && !input.restrictedVoiceDialogue
  args.push("--setting-sources", repositorySettingsTrusted ? "user,project,local" : "user")
  if (!repositorySettingsTrusted) args.push("--settings", '{"disableAllHooks":true}')
  if (input.restrictedVoiceDialogue) {
    args.push("--tools", "", "--disallowedTools", "*", "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}', "--safe-mode")
  } else if (input.mcpConfigPath) {
    if (!repositorySettingsTrusted || input.mcpConfigMode === "strict") args.push("--strict-mcp-config")
    args.push("--mcp-config", input.mcpConfigPath)
  } else if (!repositorySettingsTrusted) {
    args.push("--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}')
  }
  // #120 (owner, 11 Oct 2026): "Default (from the harness settings)" adds no flag; settings.json's `model` applies.
  const launchModel = resolveCodevalancheHarnessModelForLaunch(input.model)
  if (launchModel) args.push("--model", launchModel)
  if (input.appendSystemPrompt?.trim()) args.push("--append-system-prompt", input.appendSystemPrompt.trim())
  // #54 (owner, 11 Oct 2026): "Harness default" adds no flag; Claude Code's own `defaultMode` applies.
  const permissionMode = readCodevalancheNativePermissionLaunchValue(input.permissionMode)
  if (!input.restrictedVoiceDialogue && permissionMode) args.push("--permission-mode", permissionMode)
  if (!input.restrictedVoiceDialogue && input.permissionPromptTool) {
    if (input.preAllowedTools?.length) args.push("--allowedTools", ...input.preAllowedTools)
    args.push("--permission-prompt-tool", input.permissionPromptTool)
  }
  const reasoningEffort = input.skipReasoningValidation
    ? null
    : normalizeClaudeCliReasoningEffort(input.model, input.reasoningEffort)
  if (reasoningEffort) args.push("--effort", reasoningEffort)
  if (input.sessionId && input.resume) args.push("--resume", input.sessionId)
  else if (input.sessionId && input.forkFrom) {
    // Opaque ids from durable records become argv a Windows shell may parse: UUIDs only.
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu
    if (![input.sessionId, input.forkFrom.sessionId, input.forkFrom.resumeAtEntryId].every((id) => uuid.test(id))) throw new Error("claude_cli_fork_identity_invalid")
    args.push("--resume", input.forkFrom.sessionId, "--fork-session", "--resume-session-at", input.forkFrom.resumeAtEntryId, "--session-id", input.sessionId)
  } else if (input.sessionId) args.push("--session-id", input.sessionId)
  return args
}

export function normalizeClaudeCliModelId(
  value: string | undefined,
  expectedDriverId: "anthropic-cli" | "anthropic" = "anthropic-cli",
): string | undefined {
  // Any spelling of the anthropic-cli driver (claude: or anthropic-cli:) is
  // denamespaced through the shared classifier before the capability lookup;
  // the catalog itself stays keyed on the claude: spelling and the bare CLI
  // alias, which the lookup already accepts.
  assertClaudeCliModelId(value)
  const rawText = value
  const selection = rawText === undefined ? null : classifyCodevalancheModelSelection(rawText)
  const text = selection?.kind === "qualified"
    ? selection.driverId === expectedDriverId ? selection.modelId : undefined
    : rawText
  if (!text || text.toLowerCase() === "auto") return undefined
  if (expectedDriverId === "anthropic") return text
  // The installed harness owns model access and custom model ids. Catalog
  // metadata must never silently remove an explicit --model selection.
  return text
}

export function createDefaultClaudeCliSpawn(): CodevalancheClaudeCliSpawn {
  // SECURITY: pass ONLY the caller-provided safe env (the runtime's
  // Claude-specific execution allowlist: OS keys plus two non-secret locators.
  // Never spread process.env, which would leak provider secrets into Claude.
  return (command, args, options) => {
    const invocation = buildClaudeCliSpawnInvocation({
      command,
      args,
      comspec: options.env.ComSpec || options.env.COMSPEC,
    })
    const guarded = spawnAgentTurnJournalChild(invocation.command,invocation.args,{cwd:options.cwd,env:options.env})
    const child = guarded ?? spawnCodevalancheBackgroundProcess(invocation.command, invocation.args, {
      cwd: options.cwd,
      detached: process.platform !== "win32",
      // Caller-provided safe env ONLY (no process.env spread).
      env: options.env as NodeJS.ProcessEnv,
      stdio: ["pipe", "pipe", "pipe"],
    })
    if(!guarded) guardClaudeCliUnixProcessGroup(child) // #73: the detached Unix group dies with the sidecar
    if (options.keepStdinOpen) child.stdin?.write(options.stdin ?? "")
    else child.stdin?.end(options.stdin ?? "")
    return child as unknown as CodevalancheAgentExternalAgentChildProcessLike
  }
}

/** Lot G — G2 (REL-04): bytes go through the stream's own decoder; a string is already text. */
function decodeClaudeCliOutputChunk(decoder: StringDecoder, chunk: unknown): string {
  return chunk instanceof Uint8Array ? decoder.write(chunk as Buffer) : String(chunk)
}

function hasValidClaudeCliChildPid(pid: number | undefined): pid is number {
  return typeof pid === "number" && Number.isSafeInteger(pid) && pid > 0
}

/**
 * The one way a Claude child's process tree is ended: the owned-process host's
 * own stop when the child came from it, otherwise the trusted process tree
 * terminator for that exact pid, with a direct-child kill as the fallback.
 * Never by image name. Answers whether the TREE is confirmed gone. Shared by
 * Stop and by retiring a released child before its session is resumed again
 * (BUGURI-LIVE-20261009 #8).
 */
export async function terminateClaudeCliChildProcessTree(
  child: CodevalancheAgentExternalAgentChildProcessLike,
  input: { platform?: NodeJS.Platform; terminateProcessTree?: CodevalancheClaudeCliProcessTreeTerminator } = {},
): Promise<boolean> {
  const platform = input.platform || process.platform
  const terminateProcessTree = input.terminateProcessTree || terminateCodevalancheDesktopCodexCliAppServerTree
  let treeTerminated = false
  const pid = child.pid
  if (child.stopOwned) {
    try { treeTerminated = await child.stopOwned() && await child.waitOwnedClosed?.() === true } catch { treeTerminated = false }
  } else if (hasValidClaudeCliChildPid(pid)) {
    try {
      treeTerminated = await terminateProcessTree({ env: {}, pid, platform })
    } catch {
      treeTerminated = false
    }
  }
  if (!treeTerminated) {
    try {
      child.kill?.(platform === "win32" ? "SIGKILL" : "SIGTERM")
    } catch {
      // best-effort direct-child fallback
      reportLegacyClaudeFailure("direct-child-kill")
    }
  }
  return treeTerminated
}

/** #53: lifted to the shared answered-at-Stop module so every harness reads one rule. */
export { followAbortsExceptStop } from "../agent/codevalancheAgentAnsweredStop.ts"

/**
 * How the child's part of a turn ended. `stoppedAfterAnswer`: a Stop ended the
 * process tree after the model had already answered (#53) -- the turn is
 * answered, and nothing of the child was left running or released.
 */
export type ClaudeCliChildSettlement =
  | { ok: true; exitCode: number; stoppedAfterAnswer?: true }
  | { ok: false; error: string }

export function runClaudeCliChild(
  child: CodevalancheAgentExternalAgentChildProcessLike,
  collector: ClaudeCliStreamCollector,
  input: {
    controller: AbortController
    platform?: NodeJS.Platform
    terminateProcessTree?: CodevalancheClaudeCliProcessTreeTerminator
    /**
     * The IDLE deadline: how long the child may stay silent before it is
     * terminated. It was a fixed cap on the whole turn (120s), so any turn
     * that read code for two minutes - the owner's first real investigation
     * on 2026-09-02 - was killed as "cancelled or timed out" while the CLI
     * was working normally. Every stdout/stderr chunk now re-arms it; a turn
     * that keeps streaming is never cut, a child that goes silent still is.
     */
    timeoutMs?: number | null
    /** Absolute cap for a short trusted dialogue turn; ordinary runs omit it. */
    maxDurationMs?: number
    /**
     * W2-A04: the bounded wait for a background-task notification once the
     * model has ended its turn. `null` restores the old unbounded hold and is
     * only ever passed by a test that wants to prove the hold exists.
     */
    backgroundHoldMs?: number | null
    /** W2-A04: how long a foreground command may hold the turn unannounced. */
    foregroundCommandNoticeMs?: number | null
    /**
     * W2-A04: fired ONCE per foreground command that outlives its window. The
     * caller reports it; it never terminates anything.
     */
    onForegroundCommandNotice?: (watch: { taskId: string; description: string | null }) => void
    /**
     * BUGURI-LIVE-20261009 #2: fired once when a command that WAS announced
     * stops holding the turn — moved to the background, stopped or finished —
     * so the row that named it can go. Without it the row stayed on screen
     * for minutes after the command was gone.
     */
    onForegroundCommandEnded?: (ended: { taskId: string }) => void
    /**
     * W2-A04: fired when the bounded hold ARMS — the model ended its turn and
     * the run is now waiting on live background work. The row shows it while
     * the window is open, so Stop is a decision rather than a guess.
     */
    onBackgroundHoldStarted?: (held: {
      taskCount: number
      tasks: readonly { id: string; description: string | null }[]
    }) => void
    /**
     * W2-A04: fired when the bounded hold expired and the run went terminal
     * with background work still live. The caller reports the outstanding work
     * and closes its own input; the child's process tree is NOT killed.
     */
    onBackgroundHoldReleased?: (release: {
      taskCount: number
      tasks: readonly { id: string; description: string | null }[]
    }) => void
    /**
     * F3 (live #14): true while the child carries live background work that
     * outlives this turn. The turn then settles at its result without the exit
     * grace and without a kill; the caller keeps the process for the next one.
     */
    keepChildAlive?: () => boolean
    /**
     * F3: a person's Stop is Esc, not a kill, while the child keeps background
     * work. Answers true when the child is kept: the caller sent `interrupt`
     * (or, `idle`, there was no turn left to interrupt).
     */
    interruptOnStop?: (idle: boolean) => boolean
    /**
     * F3 follow-up: what an adopted child already wrote of a turn it started
     * by itself, before this run listened. Read first, as if just written.
     */
    takeReplayStdout?: () => string | Uint8Array | null
    takeReplayStderr?: () => string | Uint8Array | null
  },
): Promise<ClaudeCliChildSettlement> {
  return new Promise((resolve) => {
    const stdout = child.stdout as (typeof child.stdout & CodevalancheClaudeCliOptionalDetachableDataEmitter)
    const stderr = child.stderr as (typeof child.stderr & CodevalancheClaudeCliOptionalDetachableDataEmitter)
    const detachableChild = child as CodevalancheAgentExternalAgentChildProcessLike & CodevalancheClaudeCliOptionalDetachableChildEmitter
    let settled = false
    let forcedSettlementStarted = false
    const timeoutMs = input.timeoutMs === undefined ? CLAUDE_CLI_IDLE_TIMEOUT_MS : input.timeoutMs
    let deadline: ReturnType<typeof setTimeout> | null = null
    let maxDurationDeadline: ReturnType<typeof setTimeout> | null = null
    let terminalGrace: ReturnType<typeof setTimeout> | null = null
    // W2-A04: the two bounded watches. Both are pure observers of the
    // collector's state: neither terminates anything.
    const backgroundHoldMs = input.backgroundHoldMs === undefined
      ? CLAUDE_CLI_BACKGROUND_HOLD_MS
      : input.backgroundHoldMs
    const foregroundCommandNoticeMs = input.foregroundCommandNoticeMs === undefined
      ? CLAUDE_CLI_FOREGROUND_COMMAND_NOTICE_MS
      : input.foregroundCommandNoticeMs
    let backgroundHold: ReturnType<typeof setTimeout> | null = null
    let backgroundHoldAnnounced = false
    let interrupted = false
    let interruptGrace: ReturnType<typeof setTimeout> | null = null
    const turnEnded = () => interrupted ? { ok: false as const, error: "claude_cli_aborted" } : { ok: true as const, exitCode: 0 }
    let foregroundNotice: ReturnType<typeof setTimeout> | null = null
    let armedForegroundTaskId: string | null = null
    let noticedForegroundTaskId: string | null = null
    const clearBackgroundHold = () => {
      if (backgroundHold === null) return
      clearTimeout(backgroundHold)
      backgroundHold = null
    }
    const clearForegroundNotice = () => {
      if (foregroundNotice === null) return
      clearTimeout(foregroundNotice)
      foregroundNotice = null
      armedForegroundTaskId = null
    }
    const armBackgroundHoldDeadline = () => {
      if (settled || forcedSettlementStarted || backgroundHoldMs === null) return
      if (!collector.isBackgroundHoldPending()) {
        clearBackgroundHold()
        backgroundHoldAnnounced = false
        return
      }
      if (!backgroundHoldAnnounced) {
        backgroundHoldAnnounced = true
        const tasks = collector.getPendingBackgroundTasks()
        input.onBackgroundHoldStarted?.({ taskCount: tasks.length, tasks })
      }
      // BUGURI-LIVE-20261009 #8: a pending SUBAGENT is finite work that sends
      // its own notification, and native Claude Code keeps it alive across
      // turns. Releasing at the bound left claude.exe working unseen while the
      // next message started a second copy of the same session. The turn stays
      // open; the bound only ever applies to shell work (a preview server).
      if (collector.hasPendingSubagentTasks()) {
        clearBackgroundHold()
        return
      }
      if (backgroundHold !== null) return
      backgroundHold = setTimeout(() => {
        backgroundHold = null
        const release = collector.releaseBackgroundHold()
        if (!release) return
        input.onBackgroundHoldReleased?.(release)
        // NOT `terminateThenSettle`: the process tree carries the user's live
        // background work — a preview server, a watcher — and killing it is
        // never the product's own decision. The run is terminal; the caller
        // closes its stdin and the CLI winds itself down. The process may well
        // still be ALIVE here, so the caller records it as released, not
        // exited, and retires it before its session is ever resumed again.
        settle({ ok: true, exitCode: 0 })
      }, backgroundHoldMs)
    }
    const armForegroundCommandNotice = () => {
      if (settled || forcedSettlementStarted || foregroundCommandNoticeMs === null) return
      const watch = collector.getForegroundCommandWatch()
      if (noticedForegroundTaskId !== null && noticedForegroundTaskId !== watch?.taskId) {
        // The announced command no longer holds the turn: say so, once.
        const ended = noticedForegroundTaskId
        noticedForegroundTaskId = null
        input.onForegroundCommandEnded?.({ taskId: ended })
      }
      if (!watch) {
        clearForegroundNotice()
        return
      }
      if (foregroundNotice !== null && armedForegroundTaskId !== watch.taskId) clearForegroundNotice()
      if (foregroundNotice !== null || noticedForegroundTaskId === watch.taskId) return
      armedForegroundTaskId = watch.taskId
      foregroundNotice = setTimeout(() => {
        foregroundNotice = null
        armedForegroundTaskId = null
        const current = collector.getForegroundCommandWatch()
        if (!current || current.taskId !== watch.taskId) return
        noticedForegroundTaskId = current.taskId
        input.onForegroundCommandNotice?.(current)
      }, foregroundCommandNoticeMs)
    }
    const armIdleDeadline = () => {
      if (timeoutMs === null || settled || forcedSettlementStarted || terminalGrace !== null) return
      if (deadline !== null) clearTimeout(deadline)
      deadline = setTimeout(() => {
        terminateThenSettle({ ok: false, error: `claude_cli_timeout_after_${timeoutMs}ms` })
      }, timeoutMs)
    }
    // Lot G — G2 (REL-04): one decoder per stream. The owned-process host hands
    // stdout over in arbitrary byte slices; decoding each slice alone turned a
    // character cut by a slice boundary into "�" in the live view and in
    // the saved answer. A decoder keeps the partial bytes for the next chunk.
    const stdoutDecoder = new StringDecoder("utf8")
    const stderrDecoder = new StringDecoder("utf8")
    // 13 Oct 2026: a chunk the turn cannot take in -- the parser threw, or the
    // journal refused a frame -- fails the turn HERE, and the child is ended
    // as a timed-out one is: nothing it does next could be recorded. Thrown out
    // of the `data` listener it escaped the native pump's `write()`, ended the
    // pump for good and left the turn waiting on a child nobody read any more.
    let ingestionFailed = false
    const ingesting = (take: () => void) => {
      if (ingestionFailed) return
      try {
        take()
      } catch (error) {
        ingestionFailed = true
        terminateThenSettle({ ok: false, error: `claude_cli_output_ingestion_failed: ${formatClaudeCliChildError(error)}` })
      }
    }
    const onStdout = (chunk: unknown) => ingesting(() => {
      const text = decodeClaudeCliOutputChunk(stdoutDecoder, chunk)
      if (text) collector.ingestStdout(text)
      armIdleDeadline()
      settleAfterTerminalResult()
      armBackgroundHoldDeadline()
      armForegroundCommandNotice()
    })
    const onStderr = (chunk: unknown) => ingesting(() => {
      const text = decodeClaudeCliOutputChunk(stderrDecoder, chunk)
      if (text) collector.ingestStderr(text)
      armIdleDeadline()
    })
    const onError = (error: unknown) => settleFromChild({ ok: false, error: formatClaudeCliChildError(error) })
    const onExit = (code: number | null) => {
      settleFromChild(interrupted ? turnEnded() : { ok: true, exitCode: typeof code === "number" ? code : 1 })
    }
    const detachIngress = () => {
      input.controller.signal.removeEventListener("abort", onAbort)
      stdout?.removeListener?.("data", onStdout)
      stderr?.removeListener?.("data", onStderr)
      // A pipe nobody reads any more must still flow, or its writer waits on `drain` forever.
      stdout?.resume?.()
      stderr?.resume?.()
    }
    const detachChildLifecycle = () => {
      detachableChild.removeListener?.("error", onError)
      detachableChild.removeListener?.("exit", onExit)
    }
    const settle = (result: ClaudeCliChildSettlement) => {
      if (settled) return
      settled = true
      if (maxDurationDeadline !== null) clearTimeout(maxDurationDeadline)
      if (deadline !== null) {
        clearTimeout(deadline)
        deadline = null
      }
      if (terminalGrace !== null) {
        clearTimeout(terminalGrace)
        terminalGrace = null
      }
      if (interruptGrace !== null) clearTimeout(interruptGrace)
      clearBackgroundHold()
      clearForegroundNotice()
      detachIngress()
      detachChildLifecycle()
      resolve(result)
    }
    const settleFromChild = (
      result: ClaudeCliChildSettlement,
    ) => {
      if (forcedSettlementStarted) return
      settle(result)
    }
    const terminateThenSettle = (
      result: ClaudeCliChildSettlement,
    ) => {
      if (settled || forcedSettlementStarted) return
      forcedSettlementStarted = true
      if (maxDurationDeadline !== null) clearTimeout(maxDurationDeadline)
      if (deadline !== null) {
        clearTimeout(deadline)
        deadline = null
      }
      if (terminalGrace !== null) {
        clearTimeout(terminalGrace)
        terminalGrace = null
      }
      if (interruptGrace !== null) clearTimeout(interruptGrace)
      clearBackgroundHold()
      clearForegroundNotice()
      if (!child.stopOwned) detachIngress()
      void (async () => {
        const platform = input.platform || process.platform
        const hasValidPid = hasValidClaudeCliChildPid(child.pid)
        const treeTerminated = await terminateClaudeCliChildProcessTree(child, {
          platform,
          terminateProcessTree: input.terminateProcessTree,
        })
        settle(platform === "win32" && hasValidPid && !treeTerminated
          ? { ok: false, error: "claude_cli_process_tree_termination_failed" }
          : result)
      })()
    }
    const onAbort = () => {
      // #53: the model already answered (its successful `result` is in; the
      // run only waits on background work or on the CLI's exit). In the
      // terminal that answer is on screen: Stop ends what is left, never the
      // answer. A kept child keeps its work for the next message; any other
      // child is ended, tree and background work with it, as before.
      // Releasing a pending hold is what commits the held successful result.
      const release = collector.isBackgroundHoldPending() ? collector.releaseBackgroundHold() : null
      if (collector.hasTerminalResult()) {
        if (input.interruptOnStop?.(true)) {
          if (release) input.onBackgroundHoldReleased?.(release)
          settle({ ok: true, exitCode: 0 })
        } else {
          terminateThenSettle({ ok: true, exitCode: 0, stoppedAfterAnswer: true })
        }
        return
      }
      // F3 (live #14): with background work alive, Stop ends the TURN, as Esc
      // does in the terminal; the preview server or watcher stays. Every other
      // abort, and a Stop with nothing in the background, ends the tree.
      const idle = collector.isBackgroundHoldPending() || collector.hasTerminalOutcome()
      if (!input.interruptOnStop?.(idle)) {
        terminateThenSettle({ ok: false, error: "claude_cli_aborted" })
        return
      }
      interrupted = true
      if (idle) {
        settle(turnEnded())
        return
      }
      interruptGrace = setTimeout(() => terminateThenSettle(turnEnded()), CLAUDE_CLI_INTERRUPT_GRACE_MS)
    }
    const settleAfterTerminalResult = () => {
      // F-6: ANY terminal result arms the grace, not only a successful one.
      // Gating this on success meant an error result left no timer, no closed
      // stdin and no exit: the promise never settled, the POST never returned
      // and the run sat at `running_external_agent` forever.
      if (settled || forcedSettlementStarted || terminalGrace !== null || !collector.hasTerminalOutcome()) return
      // F3: the child keeps live background work for the next turn: no exit to wait for, nothing to kill.
      if (input.keepChildAlive?.()) {
        settle(turnEnded())
        return
      }
      if (deadline !== null) {
        clearTimeout(deadline)
        deadline = null
      }
      terminalGrace = setTimeout(() => {
        terminateThenSettle(turnEnded())
      }, CLAUDE_CLI_TERMINAL_EXIT_GRACE_MS)
    }
    stdout?.on("data", onStdout)
    stderr?.on("data", onStderr)
    child.on("error", onError)
    child.on("exit", onExit)
    const replayed = input.takeReplayStdout?.()
    if (replayed) onStdout(replayed)
    const replayedStderr = input.takeReplayStderr?.()
    if (replayedStderr) onStderr(replayedStderr)
    if (settled) return
    // Listening first: a Stop that interrupts a turn waits for that turn's result.
    if (input.controller.signal.aborted) {
      onAbort()
      return
    }
    input.controller.signal.addEventListener("abort", onAbort, { once: true })
    armIdleDeadline()
    if (input.maxDurationMs !== undefined) {
      maxDurationDeadline = setTimeout(() => {
        terminateThenSettle({ ok: false, error: `claude_cli_timeout_after_${input.maxDurationMs}ms` })
      }, input.maxDurationMs)
    }
  })
}
