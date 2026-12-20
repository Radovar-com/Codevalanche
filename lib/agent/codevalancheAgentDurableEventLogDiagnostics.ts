/**
 * What the durable journal reports about its DERIVED state (#93).
 *
 * The checkpoint and its sealed index segments are caches: losing one costs a
 * verified walk, never a verdict. That is why every failure on them used to be a
 * silent `return null` / `return false` -- and why the 16 MiB refusal went
 * unnoticed: the checkpoint stopped being written, every start re-walked the
 * whole chain, and nothing said so. A refusal is still not an error here (the
 * journal operation that triggered it must not fail), but it is now SAID: once
 * per process per code and reason, with the size and the reason, through the
 * product logger.
 *
 * WHY A SINK AND NOT A STATIC LOGGER. The journal verifier child process
 * (`codevalancheDesktopJournalWorker.ts`) answers its parent with one JSON line
 * on stdout, and the logger writes to stdout outside the packaged sidecar. A
 * log line there would corrupt the verdict. That process installs its own sink
 * and hands the issues to its parent, which logs them; everyone else gets the
 * logger, loaded lazily so the journal's own import graph does not grow.
 */

export type CodevalancheAgentDurableEventLogIssue = {
  /** What failed: `checkpoint_read_refused`, `checkpoint_write_refused`, `sealed_index_unavailable`. */
  code: string
  /** Why, as a stable token (`oversized`, `mac_mismatch`, `ENOSPC`, ...). */
  reason: string
  /** The size involved, when there is one (the refused file or payload). */
  bytes?: number
  /** Where the journal lives. A path, never contents, never a key. */
  rootDir?: string
  /** What happened instead: the reader walked, the writer kept the previous checkpoint. */
  fallback?: string
}

export type CodevalancheAgentDurableEventLogIssueSink = (issue: CodevalancheAgentDurableEventLogIssue) => void

const STATE = Symbol.for("codevalanche.agent.durableEventLog.issues.v1")
const RECENT_LIMIT = 32

type IssueState = {
  seen: Set<string>
  recent: CodevalancheAgentDurableEventLogIssue[]
  sink: CodevalancheAgentDurableEventLogIssueSink | null
}

function readState(): IssueState {
  // One registry per process, not per module copy: the bundler may evaluate
  // this module more than once, and "once per process" has to mean that.
  const scope = globalThis as typeof globalThis & { [STATE]?: IssueState }
  scope[STATE] ??= { seen: new Set(), recent: [], sink: null }
  return scope[STATE]
}

/** Reports a derived-state failure once per process per code and reason. Never throws. */
export function reportCodevalancheAgentDurableEventLogIssue(issue: CodevalancheAgentDurableEventLogIssue): void {
  try {
    const state = readState()
    const key = `${issue.code}\u0000${issue.reason}`
    if (state.seen.has(key)) return
    state.seen.add(key)
    const recorded = Object.freeze({ ...issue, reason: issue.reason.slice(0, 200) })
    state.recent.push(recorded)
    if (state.recent.length > RECENT_LIMIT) state.recent.shift()
    if (state.sink) {
      state.sink(recorded)
      return
    }
    // Eager: the journal verifier is bundled to ONE file (`agent-journal-worker.cjs`);
    // a split chunk would be a second payload file nobody stages. The module is
    // still evaluated only here, on the first report.
    void import(/* webpackMode: "eager" */ "../observability/logger.ts").then(({ createLogger }) => {
      createLogger("codevalanche.agent.durable-event-log").warn(
        { ...recorded },
        "Durable event log derived state refused; the journal itself is unaffected.",
      )
    }).catch(() => { /* reporting must never change a journal verdict */ })
  } catch {
    // Reporting must never change a journal verdict.
  }
}

/**
 * Routes reports to `sink` instead of the logger (null restores the logger).
 * Returns the previous sink so a caller can restore it.
 */
export function installCodevalancheAgentDurableEventLogIssueSink(
  sink: CodevalancheAgentDurableEventLogIssueSink | null,
): CodevalancheAgentDurableEventLogIssueSink | null {
  const state = readState()
  const previous = state.sink
  state.sink = sink
  return previous
}

