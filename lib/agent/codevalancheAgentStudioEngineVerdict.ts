import { hasCodevalancheAgentRunStatusCapability, readCodevalancheAgentStudioLifecycleStatus } from "./codevalancheAgentRunStatusTable.ts"
import type { CodevalancheAgentStudioProjection } from "./codevalancheAgentStudioProjectionTypes.ts"

/**
 * P09 (execuția 36): what the Studio holds for a run is the engine's durable verdict.
 *
 * Several readers write the same run's projection: the Send stream, the follow,
 * a reconnecting read, a Stop's receipt. They answer at different times, and a
 * late answer describes an earlier moment. Before this rule the last writer won,
 * so a Stop whose receipt arrived after the follow had read `cancelled` put the
 * window back on `cancel_requested` -- forever, since a terminal run sends
 * nothing more -- while a second window that reconnected showed `cancelled`.
 *
 * The engine never leaves a terminal status (`codevalancheAgentRunTransitions.ts`:
 * the list of allowed next statuses of a terminal one is empty), and its
 * snapshots are ordered by `nativeSnapshotSeq`. So, for the SAME run:
 *  - a terminal verdict is never replaced by a non-terminal reading, except a
 *    client-derived presentation (no `nativeRunStatus`) yielding to the engine's own;
 *  - an engine reading older than the one held is never applied.
 * Another run, or clearing the projection, is always taken.
 */
export function holdCodevalancheAgentStudioEngineVerdict(
  current: CodevalancheAgentStudioProjection | null | undefined,
  next: CodevalancheAgentStudioProjection | null,
): CodevalancheAgentStudioProjection | null {
  if (!next || !current?.runId || current.runId !== next.runId) return next
  const heldTerminal = hasCodevalancheAgentRunStatusCapability(readCodevalancheAgentStudioLifecycleStatus(current), "terminal")
  const nextTerminal = hasCodevalancheAgentRunStatusCapability(readCodevalancheAgentStudioLifecycleStatus(next), "terminal")
  const engineOverridesClientGuess = Boolean(next.nativeRunStatus) && !current.nativeRunStatus
  if (heldTerminal && !nextTerminal && !engineOverridesClientGuess) return current
  if (current.nativeSnapshotSeq !== undefined && next.nativeSnapshotSeq !== undefined
    && next.nativeSnapshotSeq < current.nativeSnapshotSeq) return current
  return next
}
