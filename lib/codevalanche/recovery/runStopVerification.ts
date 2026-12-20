/**
 * Stop is an observation, not a request.
 *
 * Sending a signal and returning is the bug this file exists to prevent: the
 * API call succeeds, the UI shows "Stopped", and the agent keeps writing files.
 * Nothing here reaches `stopped` without having looked at the process table and
 * seen that the process is gone.
 *
 * Identity matters as much as liveness. A pid alone is not an answer -- pids
 * are recycled, so "pid 4242 is alive" may be a completely unrelated program.
 * Each process is tracked by pid AND its OS start fingerprint, and a live pid
 * whose fingerprint no longer matches counts as gone.
 *
 * Every uncertainty resolves away from `stopped`:
 *
 *   probe throws                  -> unknown
 *   alive but unidentifiable      -> unknown
 *   recorded with no identity     -> unknown
 *   alive with matching identity  -> still running
 *
 * `unknown` is deliberately not a failure. "We could not tell" and "it is still
 * running" are different things to say to a user, and flattening them would
 * either cry wolf or hide a live agent.
 */
import { readCanonicalProcessStartFingerprint } from "../../runtime/processStartIdentity.ts"
import {
  normalizeCodevalancheRunStopOutcomeForInventory,
  type CodevalancheRunInventoryScope,
} from "./runStopInventoryScope.ts"

export type CodevalancheRunProcessRef = {
  readonly pid: number
  /** The OS start fingerprint captured when the process was adopted. */
  readonly startFingerprint: string | null
  readonly label?: string
}

export type CodevalancheRunStopProbes = {
  isProcessAlive?: (pid: number) => boolean
  readProcessStartFingerprint?: (pid: number) => string | null
}

export type CodevalancheRunStopVerification =
  | { readonly state: "stopped" }
  | { readonly state: "still_running"; readonly survivors: readonly CodevalancheRunProcessRef[] }
  | {
      readonly state: "unknown"
      readonly reason: string
      readonly undetermined: readonly CodevalancheRunProcessRef[]
    }

export function verifyCodevalancheRunProcessesStopped(input: {
  processes: readonly CodevalancheRunProcessRef[]
  probes?: CodevalancheRunStopProbes
}): CodevalancheRunStopVerification {
  if (input.processes.length === 0) {
    return { state: "unknown", reason: "process_inventory_empty", undetermined: [] }
  }
  const isAlive = input.probes?.isProcessAlive ?? defaultIsProcessAlive
  const readFingerprint = input.probes?.readProcessStartFingerprint ?? readCanonicalProcessStartFingerprint

  const survivors: CodevalancheRunProcessRef[] = []
  const undetermined: CodevalancheRunProcessRef[] = []
  const reasons = new Set<string>()

  for (const ref of input.processes) {
    let alive: boolean
    try {
      alive = isAlive(ref.pid)
    } catch {
      undetermined.push(ref)
      reasons.add("liveness_probe_failed")
      continue
    }
    if (!alive) continue

    if (!ref.startFingerprint) {
      // Alive, but we never recorded which generation of this pid was ours.
      // Claiming it is ours would be guessing; claiming it is gone would be a
      // lie. Say we do not know.
      undetermined.push(ref)
      reasons.add("process_identity_not_recorded")
      continue
    }

    let observed: string | null
    try {
      observed = readFingerprint(ref.pid)
    } catch {
      undetermined.push(ref)
      reasons.add("identity_probe_failed")
      continue
    }
    if (!observed) {
      undetermined.push(ref)
      reasons.add("process_identity_unreadable")
      continue
    }
    // A different generation on the same pid means the OS recycled the number:
    // our process really is gone.
    if (observed === ref.startFingerprint) survivors.push(ref)
  }

  // A confirmed survivor is the strongest and most actionable fact available,
  // so it is the headline even when other processes were undetermined.
  if (survivors.length > 0) return { state: "still_running", survivors }
  if (undetermined.length > 0) {
    return { state: "unknown", reason: [...reasons].sort().join(","), undetermined }
  }
  return { state: "stopped" }
}

export type CodevalancheRunStopPolicy = {
  /** How long to let the run settle after the durable cancel request. */
  readonly gracefulWaitMs: number
  /** How long to wait after SIGTERM before escalating. */
  readonly escalationWaitMs: number
  /** How long to wait after SIGKILL before giving up. */
  readonly finalWaitMs: number
  readonly pollIntervalMs: number
}

export type CodevalancheRunStopOutcome =
  | { readonly state: "stopped"; readonly escalatedToKill: boolean }
  | {
      readonly state: "stop_failed"
      readonly reason: string
      readonly survivors: readonly CodevalancheRunProcessRef[]
    }
  | {
      readonly state: "stop_unverified"
      readonly reason: string
      readonly undetermined: readonly CodevalancheRunProcessRef[]
    }

const CODEVALANCHE_RUN_STOP_DEFAULT_POLICY: CodevalancheRunStopPolicy = {
  gracefulWaitMs: 3_000,
  escalationWaitMs: 3_000,
  finalWaitMs: 5_000,
  pollIntervalMs: 100,
}

/**
 * Requests a durable cancel, then escalates until the processes are observably
 * gone. `escalatedToKill` reports what it actually took, so "stopped cleanly"
 * and "had to be killed" stay distinguishable in a log or a support thread.
 */
export async function endCodevalancheRunProcesses(input: {
  requestCancel: () => Promise<void>
  listProcesses: () => Promise<readonly CodevalancheRunProcessRef[]>
  inventoryScope?: CodevalancheRunInventoryScope
  terminate: (ref: CodevalancheRunProcessRef, signal: NodeJS.Signals) => void
  probes?: CodevalancheRunStopProbes
  policy?: Partial<CodevalancheRunStopPolicy>
  sleep?: (ms: number) => Promise<void>
}): Promise<CodevalancheRunStopOutcome> {
  const policy = { ...CODEVALANCHE_RUN_STOP_DEFAULT_POLICY, ...input.policy }
  const sleep = input.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))

  // The durable cancel first. If the run's own record of "the user asked me to
  // stop" cannot be written, killing processes would leave the log claiming the
  // run is still going -- so the stop fails here rather than half-happening.
  try {
    await input.requestCancel()
  } catch (error) {
    return {
      state: "stop_failed",
      reason: `cancel_request_failed:${describe(error)}`,
      survivors: [],
    }
  }

  let escalatedToKill = false

  const settle = async (waitMs: number): Promise<CodevalancheRunStopVerification> => {
    const deadline = Date.now() + waitMs
    let verdict = verifyCodevalancheRunProcessesStopped({
      processes: await input.listProcesses(),
      probes: input.probes,
    })
    while (verdict.state !== "stopped" && Date.now() < deadline) {
      await sleep(policy.pollIntervalMs)
      verdict = verifyCodevalancheRunProcessesStopped({
        processes: await input.listProcesses(),
        probes: input.probes,
      })
    }
    return verdict
  }

  const signalSurvivors = async (signal: NodeJS.Signals): Promise<void> => {
    const verdict = verifyCodevalancheRunProcessesStopped({
      processes: await input.listProcesses(),
      probes: input.probes,
    })
    if (verdict.state !== "still_running") return
    for (const ref of verdict.survivors) {
      try {
        input.terminate(ref, signal)
      } catch {
        // A process that vanished between listing and signalling is exactly the
        // outcome we wanted; the next verification confirms it.
      }
    }
  }

  try {
    let verdict = await settle(policy.gracefulWaitMs)
    if (verdict.state !== "stopped") {
      await signalSurvivors("SIGTERM")
      verdict = await settle(policy.escalationWaitMs)
    }
    if (verdict.state !== "stopped") {
      escalatedToKill = true
      await signalSurvivors("SIGKILL")
      verdict = await settle(policy.finalWaitMs)
    }

    if (verdict.state === "stopped") {
      return normalizeCodevalancheRunStopOutcomeForInventory(
        { state: "stopped", escalatedToKill },
        input.inventoryScope ?? "worker_and_descendants",
      )
    }
    if (verdict.state === "still_running") {
      return {
        state: "stop_failed",
        reason: "still_running_after_kill",
        survivors: verdict.survivors,
      }
    }
    const unverified: CodevalancheRunStopOutcome = {
      state: "stop_unverified",
      reason: verdict.reason,
      undetermined: verdict.undetermined,
    }
    if (input.inventoryScope && input.inventoryScope !== "worker_and_descendants") {
      return {
        state: "stop_unverified",
        reason: `inventory_scope_${input.inventoryScope}`,
        undetermined: verdict.undetermined,
      }
    }
    return unverified
  } catch (error) {
    // Cancellation is already requested. Missing exclusive process evidence
    // cannot authorize a signal or turn the request into a confirmed stop.
    return {
      state: "stop_unverified",
      reason: `process_inventory_unavailable:${describe(error)}`,
      undetermined: [],
    }
  }
}

function defaultIsProcessAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    // EPERM means it exists and belongs to someone else -- alive, not gone.
    if (code === "EPERM") return true
    if (code === "ESRCH") return false
    throw error
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
