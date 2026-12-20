import type { AgentTurnCustodyRef } from "./agentTurnJournalCustody.ts"
import { AsyncLocalStorage } from "node:async_hooks"
import type { CodevalancheAgentExternalAgentChildProcessLike } from "../agent/codevalancheAgentExternalAgentRun.ts"
import { traceCodevalancheRun } from "./codevalancheDesktopRunTrace.ts"

type AgentTurnJournalContext = { runId: string; workspaceRoot: string; env: Record<string, string | undefined>; session: AgentTurnJournalSession }
const CONTEXT = Symbol.for("codevalanche.desktop.agentTurnJournal.context.v1")
const contextCell = globalThis as typeof globalThis & { [CONTEXT]?: AsyncLocalStorage<AgentTurnJournalContext> }
const context = contextCell[CONTEXT] ??= new AsyncLocalStorage<AgentTurnJournalContext>()
const sessionContexts = new WeakMap<AgentTurnJournalSession, Omit<AgentTurnJournalContext, "session">>()
export function readAgentTurnJournalContext(): AgentTurnJournalContext | null { return context.getStore() ?? null }
export function withAgentTurnJournalSession<T>(input: AgentTurnJournalSession | AgentTurnJournalContext, body: () => T): T {
  if ("session" in input) return context.run(input, body)
  const identity = sessionContexts.get(input)
  return identity ? context.run({ ...identity, session: input }, body) : body()
}

type AgentTurnJournalCustodyRef = AgentTurnCustodyRef
type JournalBegin = { runId: string; workspaceRoot: string; env: Record<string, string | undefined>; recoveryRequiresContainment: boolean; custodyKind?: "native" | "guardian" }
export type AgentTurnJournalSession = {
  readonly finish: (options?: { processUnsettled?: boolean }) => Promise<void>
  readonly abandon?: () => Promise<void>
  readonly fork?: (runId: string, child?: CodevalancheAgentExternalAgentChildProcessLike) => Promise<AgentTurnJournalSession>
  readonly rekey?: (runId: string, child?: CodevalancheAgentExternalAgentChildProcessLike) => Promise<void>
  readonly runId?: () => string
  readonly handoff?: (previousRunId: string, child?: CodevalancheAgentExternalAgentChildProcessLike, options?: { snapshotUnavailable?: boolean }) => Promise<void>
  readonly bindChild?: (child: CodevalancheAgentExternalAgentChildProcessLike) => Promise<void>
  readonly park?: (child: CodevalancheAgentExternalAgentChildProcessLike) => void
  readonly activate?: (options?: { freshWriter?: boolean }) => Promise<void>
  readonly custody?: () => AgentTurnJournalCustodyRef | undefined
  readonly custodyRefs?: () => readonly AgentTurnJournalCustodyRef[]
  readonly bindCustody?: (binding: unknown) => Promise<void>
}
export type AgentTurnJournalPort = {
  readonly begin: (input: JournalBegin) => Promise<AgentTurnJournalSession>
  readonly handoff?: (input: JournalBegin & { previousRunId: string }) => Promise<AgentTurnJournalSession>
  readonly rekey?: (input: JournalBegin & { previousRunId: string }) => Promise<AgentTurnJournalSession>
}

type HeldJournal = { runId: string; readonly finishAfterClose: () => Promise<void>; readonly current: () => { session: AgentTurnJournalSession | undefined; custodyRefs: readonly AgentTurnJournalCustodyRef[] }; transferred: boolean; transfer?: Promise<void>; closeSettlement?: Promise<void> }
const HELD_JOURNALS = Symbol.for("codevalanche.desktop.agentTurnJournal.heldChildren.v1")
const CLOSED_CHILDREN = Symbol.for("codevalanche.desktop.agentTurnJournal.closedChildren.v1")
function closedChildren(): WeakSet<object> {
  const cell = globalThis as typeof globalThis & { [CLOSED_CHILDREN]?: WeakSet<object> }
  return cell[CLOSED_CHILDREN] ??= new WeakSet()
}
const TOO_LARGE_ROOTS = Symbol.for("codevalanche.desktop.agentTurnJournal.tooLargeRoots.v1")
const TOO_LARGE_RETRY_MS = 30 * 60_000
/** A folder the kernel refused as too large: later turns skip the snapshot instead of paying the same wait. */
function tooLargeRoots(): Map<string, number> {
  const cell = globalThis as typeof globalThis & { [TOO_LARGE_ROOTS]?: Map<string, number> }
  return cell[TOO_LARGE_ROOTS] ??= new Map()
}
export function agentTurnJournalChildIsClosed(child: object): boolean { return closedChildren().has(child) }
function heldJournals(): WeakMap<object, HeldJournal> {
  const cell = globalThis as typeof globalThis & { [HELD_JOURNALS]?: WeakMap<object, HeldJournal> }
  return cell[HELD_JOURNALS] ??= new WeakMap()
}

export function waitForClosedAgentTurnJournal(child: object): Promise<void> {
  return heldJournals().get(child)?.closeSettlement ?? Promise.resolve()
}

/** Captures before a writer starts; a parked writer retains its active image
 * until the next prompt's atomic handoff or its contained final close. */
export async function beginAgentTurnJournalSession(input: {
  runId?: string
  workspaceRoot: string
  env: Record<string, string | undefined>
  journal?: AgentTurnJournalPort
  recoveryRequiresContainment?: boolean
  custodyKind?: "native" | "guardian"
  deferBegin?: boolean
}): Promise<AgentTurnJournalSession> {
  let runId = input.runId?.trim()
  if (!runId) return { finish: async () => {} }
  const identity: JournalBegin = { runId, workspaceRoot: input.workspaceRoot, env: input.env,
    recoveryRequiresContainment: input.recoveryRequiresContainment === true, custodyKind: input.custodyKind }
  const unavailable = (phase: "begin" | "finish" | "abandon" | "handoff" | "bind" | "rekey") => {
    traceCodevalancheRun(identity.runId, "turn_snapshot.unavailable", { phase }, input.env as NodeJS.ProcessEnv)
  }
  const nativeSession = (): AgentTurnJournalSession => ({
    finish: async () => {
      const { requestAgentTurnJournal } = await import("./agentTurnJournal.ts")
      await requestAgentTurnJournal({ ...identity, id: runId, action: "finish" })
    },
    abandon: async () => {
      const { requestAgentTurnJournal } = await import("./agentTurnJournal.ts")
      await requestAgentTurnJournal({ ...identity, id: runId, action: "abandon" })
    },
  })
  let session: AgentTurnJournalSession | undefined
  let custodyRefs: readonly AgentTurnJournalCustodyRef[] = []
  let activating: Promise<void> | undefined
  const activate = (options?: { freshWriter?: boolean }): Promise<void> => {
    if (options?.freshWriter) return (async () => {
      await heldState.closeSettlement
      session = undefined; finished = undefined; held = false; activating = undefined
      await activate()
    })()
    return activating ??= (async () => {
    if (session) return
    try {
      if (input.journal) session = await input.journal.begin(identity)
      else {
        if ((tooLargeRoots().get(input.workspaceRoot) ?? 0) > Date.now()) return unavailable("begin")
        const { requestAgentTurnJournal } = await import("./agentTurnJournal.ts")
        const result = await requestAgentTurnJournal({ ...identity, id: runId, action: "begin", acquireCustody: identity.recoveryRequiresContainment })
        custodyRefs = (result.turn as { custodyRefs?: readonly AgentTurnJournalCustodyRef[] } | undefined)?.custodyRefs ?? []
        session = nativeSession()
      }
    } catch (error) {
      if ((error as { code?: string } | null)?.code === "limit_exceeded") tooLargeRoots().set(input.workspaceRoot, Date.now() + TOO_LARGE_RETRY_MS)
      unavailable("begin")
    }
    })()
  }
  if (!input.deferBegin) await activate()
  let held = false
  let finished: Promise<void> | undefined
  const heldState: HeldJournal = { runId, transferred: false, current: () => ({ session, custodyRefs }), finishAfterClose: async () => {
    if (heldState.transferred) return
    held = false
    await withAgentTurnJournalSession(result, () => finish())
  } }
  const abandon = async () => {
    try { await session?.abandon?.() } catch { /* Keep the finite unavailable trace when storage fails. */ }
  }
  const finish = (options?: { processUnsettled?: boolean }): Promise<void> => {
    if (heldState.transferred || (held && options?.processUnsettled)) return Promise.resolve()
    return finished ??= (async () => {
      if (!session) return
      if (options?.processUnsettled) {
        await abandon(); unavailable("abandon"); return
      }
      try { await session.finish() } catch { await abandon(); unavailable("finish") }
    })()
  }
  const result: AgentTurnJournalSession = {
    finish,
    abandon,
    activate,
    runId: () => runId!,
    async fork(nextId, child) {
      const next = await beginAgentTurnJournalSession({ ...input, runId: nextId, deferBegin: true })
      await next.handoff?.(runId!, child)
      if (child) next.park?.(child)
      return next
    },
    async rekey(nextId, child) {
      if (!nextId || nextId === runId) return
      let release: (() => void) | undefined
      heldState.transfer = new Promise(resolve => { release = resolve })
      try {
        if (input.journal) {
          if (!input.journal.rekey) throw new Error("turn_rekey_unavailable")
          session = await input.journal.rekey({ ...identity, previousRunId: runId!, runId: nextId })
        } else {
          const { requestAgentTurnJournal } = await import("./agentTurnJournal.ts")
          const rekeyed = await requestAgentTurnJournal({ ...identity, id: nextId, previousId: runId!, action: "rekey" })
          custodyRefs = rekeyed.turn?.custodyRefs ?? custodyRefs
          session = nativeSession()
        }
        runId = nextId; identity.runId = nextId; heldState.runId = nextId
        sessionContexts.set(result, { runId: nextId, workspaceRoot: input.workspaceRoot, env: input.env })
        if (child) heldJournals().set(child, heldState)
      } catch { unavailable("rekey") } finally { release?.() }
    },
    custody: () => custodyRefs.at(-1),
    custodyRefs: () => custodyRefs,
    async bindChild(child) {
      try {
        if (input.journal) {
          const binding = (child as { nativeBinding?: unknown }).nativeBinding
          if (binding !== undefined) await session?.bindCustody?.(binding)
        } else if (session) {
          const { bindAgentTurnJournalChild } = await import("./agentTurnJournal.ts")
          const result = await bindAgentTurnJournalChild({ workspaceRoot: input.workspaceRoot, id: identity.runId, child, env: input.env })
          custodyRefs = result.turn?.custodyRefs ?? custodyRefs
        }
      } catch { unavailable("bind") }
    },
    async handoff(previousRunId, child, options) {
      const previous = child ? heldJournals().get(child) : undefined
      let releaseTransfer: (() => void) | undefined
      if (previous && previous !== heldState) previous.transfer = new Promise(resolve => { releaseTransfer = resolve })
      try {
        if (options?.snapshotUnavailable) throw new Error("turn_snapshot_boundary_unavailable")
        if (previous && previous.runId === runId && previous !== heldState) {
          const adopted = previous.current()
          session = adopted.session; custodyRefs = adopted.custodyRefs
        } else if (previousRunId === runId) {
          await activate()
        } else if (input.journal) {
          if (!input.journal.handoff) throw new Error("turn_handoff_unavailable")
          session = await input.journal.handoff({ ...identity, previousRunId })
        } else {
          const { requestAgentTurnJournal } = await import("./agentTurnJournal.ts")
          const result = await requestAgentTurnJournal({ ...identity, id: runId, previousId: previousRunId, action: "handoff", acquireCustody: false })
          custodyRefs = (result.turn as { custodyRefs?: readonly AgentTurnJournalCustodyRef[] } | undefined)?.custodyRefs ?? []
          session = nativeSession()
        }
        if (previous && previous !== heldState && (previous.runId === previousRunId || previous.runId === runId)) previous.transferred = true
        if (child) heldJournals().set(child, heldState)
      } catch {
        // Disarm attribution before another prompt reaches the same writer.
        // A lost receipt can also follow a committed native handoff, so retire
        // either active manifest that exists without claiming writer closure.
        const discard = async (id: string, previousSession?: AgentTurnJournalSession, missingAllowed = false) => {
          try {
            if (previousSession?.abandon) await previousSession.abandon()
            else if (!input.journal) {
              const { requestAgentTurnJournal } = await import("./agentTurnJournal.ts")
              await requestAgentTurnJournal({ ...identity, id, action: "abandon" })
            }
          } catch (error) {
            if (!(missingAllowed && (error as { code?: string } | null)?.code === "not_found")) unavailable("abandon")
          }
        }
        await discard(previousRunId, previous?.current().session)
        if (!input.journal && runId !== previousRunId) await discard(runId!, undefined, true)
        if (previous && previous !== heldState) previous.transferred = true
        session = undefined
        unavailable("handoff")
      } finally { releaseTransfer?.() }
    },
    park(child) {
      held = true
      const registry = heldJournals()
      const existing = registry.get(child)
      registry.set(child, heldState)
      if (existing) return
      // NativeProcessChild emits close only after owned emptiness and pipe EOF;
      // a root exit can arrive earlier and must never complete the snapshot.
      child.on("close", () => {
        closedChildren().add(child)
        const owner = registry.get(child)
        if (!owner) return
        let settlement!: Promise<void>
        settlement = (async () => {
          await owner.transfer
          const current = registry.get(child)
          if (current) {
            current.closeSettlement = settlement
            await current.finishAfterClose()
          }
        })()
        owner.closeSettlement = settlement
      })
    },
  }
  sessionContexts.set(result, { runId: identity.runId, workspaceRoot: input.workspaceRoot, env: input.env })
  return result
}
