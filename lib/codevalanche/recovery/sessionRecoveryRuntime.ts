/**
 * The adapters between real machine state and the pure recovery core.
 *
 * Everything here is written to make one substitution impossible: turning a
 * failure into a benign-looking answer. A git command that failed is "we could
 * not read your changes", never "no files changed". A lease that would not
 * parse is "unknown", never "the worker is gone". Both of those swaps would
 * hand a false reassurance to a user deciding whether to let an agent continue.
 */
import path from "node:path"

import {
  isCodevalancheAgentRunWorkerLeaseHeldHere,
  readCodevalancheAgentRunWorkerLeaseLiveness,
} from "../../agent/codevalancheAgentRunWorkerLease.ts"
import {
  readCodevalancheGitStatus,
  type CodevalancheGitCommandRunner,
  type CodevalancheGitIndexStat,
} from "../workspace/git/gitStatusReader.ts"
import { CODEVALANCHE_RECOVERY_NOT_A_GIT_REPOSITORY } from "./interruptedRunReport.ts"
import type { CodevalancheGitStatusEntry } from "../workspace/git/gitStatusPorcelainV2.ts"
import type {
  CodevalancheRecoveryChangedFile,
  CodevalancheRecoveryChangedFilesReading,
  CodevalancheRecoveryRunLiveness,
} from "./interruptedRunReport.ts"

const RECOVERY_DIRECTORY = "session-recovery"
/** Matches the event-log root the shell sets (`CODEVALANCHE_AGENT_EVENT_LOG_ROOT`, desktop/src-tauri/src/sidecar.rs). */
const DEFAULT_EVENT_LOG_DIRECTORY = "agent-events-v2"

export type CodevalancheRecoveryPaths = {
  /** False when no absolute user-data root was configured; nothing is guessed. */
  readonly configured: boolean
  readonly recoveryRoot: string | null
  readonly eventLogRoot: string | null
}

/**
 * Typed as a loose environment bag so `process.env` itself can be passed. A
 * literal-only parameter type is rejected by TypeScript against ProcessEnv's
 * index signature, and widening at the call site would hide typos here.
 */
export type CodevalancheRecoveryEnv = Readonly<Record<string, string | undefined>> & {
  readonly CODEVALANCHE_DESKTOP_USER_DATA_DIR?: string
  readonly CODEVALANCHE_AGENT_EVENT_LOG_ROOT?: string
}

export function resolveCodevalancheRecoveryPaths(env: CodevalancheRecoveryEnv): CodevalancheRecoveryPaths {
  const userDataDir = env.CODEVALANCHE_DESKTOP_USER_DATA_DIR?.trim()
  // A relative user-data path would resolve against whatever cwd the process
  // happened to start in, which is a different directory per launch. Refusing
  // it is the only way the same session is found again next time.
  const configured = Boolean(userDataDir && path.isAbsolute(userDataDir))
  const explicitEventLogRoot = env.CODEVALANCHE_AGENT_EVENT_LOG_ROOT?.trim()
  return {
    configured,
    recoveryRoot: configured ? path.join(userDataDir as string, RECOVERY_DIRECTORY) : null,
    eventLogRoot: explicitEventLogRoot
      || (configured ? path.join(userDataDir as string, DEFAULT_EVENT_LOG_DIRECTORY) : null),
  }
}

export function probeCodevalancheRecoveryRunLiveness(input: {
  eventLogRoot: string | null
  runId: string | null
  nowMs?: number
  isProcessAlive?: (pid: number) => boolean
  readProcessStartFingerprint?: (pid: number) => string | null
}): CodevalancheRecoveryRunLiveness {
  // Without a log root or a run there is nothing to look at. That is not the
  // same as having looked and found nothing.
  if (!input.eventLogRoot || !input.runId) return "unknown"
  let liveness: ReturnType<typeof readCodevalancheAgentRunWorkerLeaseLiveness>
  let heldHere = false
  try {
    liveness = readCodevalancheAgentRunWorkerLeaseLiveness({
      rootDir: input.eventLogRoot,
      runId: input.runId,
      nowMs: input.nowMs,
      isProcessAlive: input.isProcessAlive,
      readProcessStartFingerprint: input.readProcessStartFingerprint,
    })
    heldHere = liveness === "live" && isCodevalancheAgentRunWorkerLeaseHeldHere({ rootDir: input.eventLogRoot, runId: input.runId })
  } catch {
    return "unknown"
  }
  if (heldHere) return "worker_in_this_app"
  if (liveness === "live") return "worker_live"
  // A live worker always holds a lease, so both "expired over a dead process"
  // and "no lease file" mean nothing is working under this run.
  if (liveness === "dead" || liveness === "missing") return "worker_dead"
  return "unknown"
}

export async function readCodevalancheRecoveryChangedFiles(input: {
  workspaceRoot: string | null
  runGit?: CodevalancheGitCommandRunner
  statIndex?: (repositoryPath: string) => Promise<CodevalancheGitIndexStat>
  timeoutMs?: number
}): Promise<CodevalancheRecoveryChangedFilesReading> {
  if (!input.workspaceRoot) return { state: "unavailable", reason: "workspace_root_unknown" }
  try {
    const capture = await readCodevalancheGitStatus({
      repositoryPath: input.workspaceRoot,
      runGit: input.runGit,
      statIndex: input.statIndex,
      timeoutMs: input.timeoutMs,
    })
    return {
      state: "available",
      files: capture.model.entries.flatMap((entry) => {
        const file = describeChangedFile(entry)
        return file ? [file] : []
      }),
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    return { state: "unavailable", reason: /not a git repository/i.test(reason) ? CODEVALANCHE_RECOVERY_NOT_A_GIT_REPOSITORY : reason }
  }
}

function describeChangedFile(entry: CodevalancheGitStatusEntry): CodevalancheRecoveryChangedFile | null {
  // Ignored paths are not the user's work and listing them as "changed by the
  // agent" would bury the handful of files that matter.
  if (entry.kind === "ignored") return null
  if (entry.kind === "untracked") return { path: entry.path, change: "added" }
  if (entry.kind === "renamed" || entry.kind === "copied") return { path: entry.path, change: "renamed" }
  if (entry.kind === "unmerged") return { path: entry.path, change: "modified" }

  const columns = `${entry.indexStatus}${entry.worktreeStatus}`
  if (columns.includes("D")) return { path: entry.path, change: "deleted" }
  if (columns.includes("A")) return { path: entry.path, change: "added" }
  if (columns.includes("M") || columns.includes("T")) return { path: entry.path, change: "modified" }
  return { path: entry.path, change: "unknown" }
}
