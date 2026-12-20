import type { CodevalancheAgentEvent } from "./codevalancheAgentPlatformKernel.ts"
import type { CodevalancheRunLeaseGrant } from "./codevalancheAgentRunLeaseGrantValidation.ts"

export type CodevalancheAgentEventStore = {
  /** Read-only preparation; only the subsequent control append may claim this lease. */
  prepareProjectControlLeaseTakeover?(streamId: string): CodevalancheRunLeaseGrant
  append(event: CodevalancheAgentEvent): void
  list(runId?: string): CodevalancheAgentEvent[]
  /**
   * Internal read: records must be deeply immutable; container is caller-owned.
   *
   * With no run id this is the WHOLE journal — the read `list()` answers by
   * deep-cloning every event in the store. A projection that only reads takes
   * the frozen records as they are; only a caller that intends to mutate what
   * it was handed needs `list()`.
   */
  listImmutable?(runId?: string): CodevalancheAgentEvent[]
  /**
   * ONE committed version of the journal, read only for the runs a caller
   * names (`CodevalancheAgentImmutableRunSnapshot`). Absent on a store with no index.
   */
  readImmutableRunSnapshot?(): CodevalancheAgentImmutableRunSnapshot | null
  listSince?(runId: string, afterSeq: number): CodevalancheAgentEvent[]
  /**
   * An output event (`tool.stdout` / `tool.stderr`, and the harness frames a
   * turn journals as `evidence.added`) whose durable write may finish after the
   * call returns, in call order; readers see it only once it is durable. Its
   * writer numbers the run with `listForWriter`.
   */
  appendStreamed?(event: CodevalancheAgentEvent): void
  /** The run as its WRITER sees it: committed events, then its own streamed chunks not yet durable. */
  listForWriter?(runId: string): CodevalancheAgentEvent[]
  /**
   * N24 (13 Oct 2026): resolves once every streamed chunk queued on this
   * journal BEFORE the call is durable or has failed; chunks queued later, by
   * any run, do not hold it. Never rejects. An async writer awaits it before a
   * synchronous append, so that append no longer writes the backlog on the loop.
   */
  settleQueuedStreamedAppends?(): Promise<void>
  /** RV-01: how many streamed chunks this journal still has queued or in flight, in this process. */
  queuedStreamedAppendCount?(): number
}

/** The run's writer view (`listForWriter`), or the committed run where a store has no streamed appends. */
export function readCodevalancheAgentEventsForWriter(
  store: CodevalancheAgentEventStore,
  runId: string,
): CodevalancheAgentEvent[] {
  return store.listForWriter?.(runId) ?? readCodevalancheAgentEventsForProjection(store, runId)
}

/**
 * The events a run's output stream writes, one or more per frame of the child's
 * stdout. 13 Oct 2026: `evidence.added` joined the output chunks. Every Claude
 * frame is journaled as evidence from inside the native pump's `write()`, and
 * as a synchronous append it took `events.append.lock` on the event loop: a
 * journal worker holding the lock froze the pump, the turn never closed its
 * input, and past the wait the throw ended the pump for good.
 */
export function isCodevalancheAgentStreamedOutputEventKind(kind: CodevalancheAgentEvent["kind"]): boolean {
  return kind === "tool.stdout" || kind === "tool.stderr" || kind === "evidence.added"
}

/**
 * A run owner's append: a run's output events stream where the store can;
 * everything else -- and an output event its caller must read back on return
 * (`synchronous`) -- is a synchronous append.
 */
export function appendCodevalancheAgentOwnerEvent(
  store: CodevalancheAgentEventStore,
  event: CodevalancheAgentEvent,
  delivery: { synchronous?: boolean } = {},
): void {
  if (store.appendStreamed && !delivery.synchronous && isCodevalancheAgentStreamedOutputEventKind(event.kind)) store.appendStreamed(event)
  else store.append(event)
}

/** The output chunks queued so far, made durable off the event loop (`settleQueuedStreamedAppends`); at once where a store streams nothing. */
export function settleCodevalancheAgentOwnerStreamedAppends(store: CodevalancheAgentEventStore): Promise<void> {
  return store.settleQueuedStreamedAppends?.() ?? Promise.resolve()
}

/**
 * N24 (13 Oct 2026): a provider turn's outcome, handed on only once the output
 * it streamed is durable. The run owner's next append after a turn
 * (`tool.resolved` / `tool.failed`) is synchronous and wrote the turn's whole
 * backlog on the event loop: 142 queued chunks were 858 `fsyncSync` and ~2.9 s
 * of a stopped sidecar on C:. Waiting here, off the loop, leaves that append
 * only what arrived meanwhile. A failed turn waits too and is rethrown as it
 * was; with nothing queued the wait costs a microtask, no turn of the loop.
 */
export async function settleCodevalancheAgentOwnerStreamedAppendsAfter<T>(store: CodevalancheAgentEventStore, turn: Promise<T>): Promise<T> {
  try {
    return await turn
  } finally {
    await settleCodevalancheAgentOwnerStreamedAppends(store)
  }
}

/**
 * The read half of the store.
 *
 * A caller that only reads is typed for what it uses — and a narrowed local
 * store type then cannot silently DROP the immutable read, which is exactly how
 * the desktop attestation wrapper made the optimisation unreachable in every
 * shipped build while the tests that injected the raw store stayed green.
 */
export type CodevalancheAgentEventReader = {
  list(runId?: string): CodevalancheAgentEvent[]
  listImmutable?(runId?: string): CodevalancheAgentEvent[]
  readImmutableRunSnapshot?(): CodevalancheAgentImmutableRunSnapshot | null
}

/**
 * The journal at one committed version, for the runs a caller names.
 *
 * WHY (owner, 30 Oct 2026). Projects checks wanted "one immutable committed
 * snapshot" of a control stream and a few runs, and took it as the WHOLE
 * journal: 531 957 events, 326 MB, copied, sanitized and filtered on every
 * check, and re-read from disk whenever the collector had taken the weakly
 * held copy. With two agent runs active those checks ran on every poll, and
 * every route of the sidecar waited 5-40 s behind them.
 *
 * The snapshot keeps the property they relied on -- a run's events, and the
 * journal order between the named runs, as of one version -- without reading
 * any run nobody asked for. Records are the store's frozen ones, and a run read
 * twice from one snapshot returns the same objects, so identity comparisons
 * (`indexOf`, prefix custody) still hold.
 */
export type CodevalancheAgentImmutableRunSnapshot = {
  /** The run's committed events at the snapshot's version; the array is caller-owned. */
  list(runId: string): CodevalancheAgentEvent[]
  /** The named runs' events, merged in journal order. */
  ordered(runIds: readonly string[]): CodevalancheAgentEvent[]
  /** Runs whose `run.started` names this workspace and conversation, at the snapshot's version. */
  conversationRunIds(workspaceId: string, conversationId: string): string[]
}

/**
 * Marks `read` as the snapshot of exactly these reads. A view spread over a store
 * that replaces `listImmutable` (a filtered or substituted history) carries the
 * store's snapshot along without its mark, and is then read through its own
 * reads instead of past them.
 */
export function bindCodevalancheAgentImmutableRunSnapshot<Read extends () => CodevalancheAgentImmutableRunSnapshot | null>(
  read: Read, listImmutable: CodevalancheAgentEventReader["listImmutable"],
): Read {
  return Object.assign(read, { reads: listImmutable })
}

/**
 * The read a caller that only PROJECTS should take.
 *
 * `list` hands back a deep clone because its contract is a caller-owned copy,
 * and that copy is not free: on the owner's real journal the whole-journal
 * clone measured 608 ms and half a gigabyte of heap, per request, on routes
 * that are polled. Replay, the run-history projection, running work, the id
 * counters, the tenant filter and the API responses all only read, so they ask
 * for the frozen records instead. A store with no immutable read still answers
 * with `list`, so no caller loses its events.
 *
 * The records are deeply frozen: a caller that means to WRITE to what it was
 * handed must still take `list`.
 */
export function readCodevalancheAgentEventsForProjection(
  store: CodevalancheAgentEventReader,
  runId?: string,
): CodevalancheAgentEvent[] {
  return store.listImmutable?.(runId) ?? store.list(runId)
}
