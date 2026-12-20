export type ToolExecutionLifecycleEvent = Readonly<{
  operationId: string
  sequence: number
  phase: "request" | "progress" | "terminal"
}>

type ToolExecutionLifecycleMode = "prefix" | "complete"

type ToolExecutionLifecycleDiagnosticCode =
  | "progress_without_request"
  | "terminal_without_request"
  | "duplicate_request"
  | "request_after_terminal"
  | "progress_after_terminal"
  | "second_terminal"
  | "missing_terminal"

export type ToolExecutionLifecycleFinding = Readonly<{
  code: ToolExecutionLifecycleDiagnosticCode
  operationId: string
  sequence: number
  inputIndex: number
  timing: "transition" | "end_of_stream"
}>

/** What the fold remembers about one operation. */
export type ToolExecutionLifecycleOperationState =
  | Readonly<{ phase: "open"; requestSequence: number; requestInputIndex: number }>
  | Readonly<{ phase: "terminal" }>

/**
 * Where the fold keeps its per-operation states, keyed by operation id in the
 * order each operation was first seen. The whole-list check below uses a
 * `Map`; a caller that keeps the fold between events (the run-log validator)
 * passes anything with the same `get`/`set`, so it can record its writes.
 */
export type ToolExecutionLifecycleOperationStates = {
  get(operationId: string): ToolExecutionLifecycleOperationState | undefined
  set(operationId: string, state: ToolExecutionLifecycleOperationState): unknown
}

export function validateToolExecutionLifecycle(
  events: readonly ToolExecutionLifecycleEvent[],
  mode: ToolExecutionLifecycleMode,
): string[] {
  return collectToolExecutionLifecycleFindings(events, mode).map(formatToolExecutionLifecycleFinding)
}

function collectToolExecutionLifecycleFindings(
  events: readonly ToolExecutionLifecycleEvent[],
  mode: ToolExecutionLifecycleMode,
): ToolExecutionLifecycleFinding[] {
  const findings: ToolExecutionLifecycleFinding[] = []
  const states = new Map<string, ToolExecutionLifecycleOperationState>()

  for (const [inputIndex, event] of events.entries()) {
    const finding = advanceToolExecutionLifecycle(states, event, inputIndex)
    if (finding) findings.push(finding)
  }

  if (mode === "complete") {
    for (const finding of collectToolExecutionLifecycleEndOfStreamFindings(states)) findings.push(finding)
  }

  return findings
}

/**
 * One event of the fold above: the transition finding it produces, if any.
 *
 * It reads and writes only the state of `event.operationId`, which is what
 * lets a caller take a step back by restoring that one entry.
 */
export function advanceToolExecutionLifecycle(
  states: ToolExecutionLifecycleOperationStates,
  event: ToolExecutionLifecycleEvent,
  inputIndex: number,
): ToolExecutionLifecycleFinding | null {
  const state = states.get(event.operationId)
  if (!state) {
    if (event.phase === "request") {
      states.set(event.operationId, {
        phase: "open",
        requestSequence: event.sequence,
        requestInputIndex: inputIndex,
      })
      return null
    }
    if (event.phase === "progress") return transitionFinding("progress_without_request", event, inputIndex)
    states.set(event.operationId, { phase: "terminal" })
    return transitionFinding("terminal_without_request", event, inputIndex)
  }

  if (state.phase === "open") {
    if (event.phase === "request") return transitionFinding("duplicate_request", event, inputIndex)
    if (event.phase === "terminal") states.set(event.operationId, { phase: "terminal" })
    return null
  }

  if (event.phase === "request") return transitionFinding("request_after_terminal", event, inputIndex)
  if (event.phase === "progress") return transitionFinding("progress_after_terminal", event, inputIndex)
  return transitionFinding("second_terminal", event, inputIndex)
}

/**
 * The `complete` mode's findings: every operation still open when the stream
 * ended, in the order the operations were first seen.
 */
export function collectToolExecutionLifecycleEndOfStreamFindings(
  states: Iterable<readonly [string, ToolExecutionLifecycleOperationState]>,
): ToolExecutionLifecycleFinding[] {
  const findings: ToolExecutionLifecycleFinding[] = []
  for (const [operationId, state] of states) {
    if (state.phase === "open") {
      findings.push({
        code: "missing_terminal",
        operationId,
        sequence: state.requestSequence,
        inputIndex: state.requestInputIndex,
        timing: "end_of_stream",
      })
    }
  }
  return findings
}

export function formatToolExecutionLifecycleFinding(finding: ToolExecutionLifecycleFinding): string {
  return `${finding.code}:${finding.operationId}:${finding.sequence}`
}

function transitionFinding(
  code: Exclude<ToolExecutionLifecycleDiagnosticCode, "missing_terminal">,
  event: ToolExecutionLifecycleEvent,
  inputIndex: number,
): ToolExecutionLifecycleFinding {
  return {
    code,
    operationId: event.operationId,
    sequence: event.sequence,
    inputIndex,
    timing: "transition",
  }
}
