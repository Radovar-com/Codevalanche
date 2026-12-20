/**
 * Keeps an unsettled run addressable across relaunches.
 *
 * Found by driving the packaged app: after a crash the window reopens, the
 * recovery panel renders the interrupted run -- and then autosave immediately
 * writes a fresh snapshot for the session that is now on screen. That snapshot
 * has no run pointer, because the local run id lives in the crashed window's
 * localStorage and the new window has none. One overwrite later the durable
 * record no longer names the interrupted run, so the NEXT relaunch shows a
 * clean session over a run that never finished. Recovery would have quietly
 * eaten the thing it exists to surface.
 *
 * So: a run pointer is only dropped once the run is settled. While the report
 * says otherwise, the pointer is carried forward even though nothing local
 * refers to it any more.
 *
 * "Settled" is taken from the report -- replayed from the durable log -- and
 * never from the snapshot's own `observedStatus`, which is the stale field the
 * crashed window left behind.
 */
import type { CodevalancheRecoveryDisposition } from "./interruptedRunReport.ts"
import type { CodevalancheSessionRunPointer } from "./sessionSnapshotContract.ts"

export function resolveCodevalancheSessionRunPointer(input: {
  /** The run this window currently knows about, if any. */
  localRun: CodevalancheSessionRunPointer | null
  /** The pointer that was in the durable record when this window started. */
  recoveredRun: CodevalancheSessionRunPointer | null
  /** Derived from replaying the durable log. `null` before the report arrives. */
  recoveryDisposition: CodevalancheRecoveryDisposition | null
}): CodevalancheSessionRunPointer | null {
  // A live local run always wins: it is what this window is actually doing.
  if (input.localRun) return input.localRun
  if (!input.recoveredRun) return null

  // Before the report exists we do not know whether the run settled, and
  // dropping the pointer on a guess is the failure this module prevents.
  if (input.recoveryDisposition === null) return input.recoveredRun

  // `clean` is the only disposition that means nothing is outstanding.
  return input.recoveryDisposition === "clean" ? null : input.recoveredRun
}
