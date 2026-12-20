import { randomUUID } from "node:crypto"
import { redactSecretLikeStructure } from "../../../../../lib/agent/codevalancheSecretLikeRedaction.ts"
import type {
  ClaudeCliHarnessTurnCommit, ClaudeCliNativeNoticePort, ClaudeCliHarnessTurnNotice,
  ClaudeCliNativeNotice, ClaudeCliNativeNoticeIngress,
} from "../../../../../lib/desktop/claudeCliHarnessTurns.ts"

type Context = Omit<ClaudeCliNativeNoticeIngress, "notices">
type Pending = { notice: ClaudeCliNativeNotice; context: Context; recorded: boolean; port: ClaudeCliNativeNoticePort | null }
type Recovery = { port: ClaudeCliNativeNoticePort; context: Context; ids: Set<string> }
const PENDING = Symbol.for("codevalanche.desktop.claudeCli.nativeNoticeIngress.v1")
const PENDING_NATIVE_NOTICES_MAX = 16

/** Captured request identity for revocation only. This never creates an execution caller or consults the ambient session. */
export function capturedParkPrincipal(value: unknown): { tenantId: string; userId: string } | null {
  const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value)
  if (!isRecord(value)) return null
  const context = isRecord(value.tenantContext) ? value.tenantContext : null
  const session = isRecord(value.session) ? value.session : null, claims = session && isRecord(session.claims) ? session.claims : null
  const tenantId = claims?.tenantId ?? context?.tenantId, userId = claims?.userId ?? context?.userId
  if (typeof tenantId !== "string" || !tenantId.trim() || typeof userId !== "string" || !userId.trim()
    || context && (context.tenantId !== tenantId || context.userId !== userId)) return null
  return { tenantId, userId }
}

function pending(): Map<string, Pending> {
  const cells = globalThis as typeof globalThis & { [PENDING]?: Map<string, Pending> }
  return cells[PENDING] ??= new Map()
}

/** Diagnostic fallback when no durable port was available. Never a source of cold execution authority. */
export function readClaudeCliPendingNativeNotices(): readonly ClaudeCliNativeNotice[] {
  return [...pending().values()].map((entry) => ({ ...entry.notice }))
}

/** A process incarnation owns identities even when the child parks for several runs. */
export function createClaudeCliNativeNoticeIngress() {
  const incarnationId = randomUUID()
  const seen = new Set<string>()
  const owned = new Map<string, Pending>()
  const recoveries: Recovery[] = []
  let queued: Promise<void> = Promise.resolve()
  let exited = false
  const entries = () => [...owned.values()]
  const count = () => new Set([...owned.keys(), ...recoveries.flatMap(value => [...value.ids])]).size
  const removeRecovery = (value: Recovery) => {
    const index = recoveries.indexOf(value)
    if (index !== -1) recoveries.splice(index, 1)
  }
  const record = async (port: ClaudeCliNativeNoticePort | null, selected = entries()) => {
    for (const entry of selected) {
      if (entry.recorded) continue
      const captured = entry.port ?? port
      if (!captured?.recordNotices) throw new Error("native_notice_durable_port_unavailable")
      const readback = await captured.recordNotices({ ...entry.context, notices: [entry.notice] })
      const committed = readback.find((notice) => notice.noticeId === entry.notice.noticeId
        && notice.incarnationId === incarnationId && notice.origin?.sessionId === entry.context.sessionId
        && notice.origin.previousRunId === entry.context.previousRunId && notice.origin.workspaceId === entry.context.workspaceId
        && notice.origin.conversationId === entry.context.conversationId)
      if (!committed) throw new Error("native_notice_commit_unreadable")
      entry.notice = committed
      entry.recorded = true
      entry.port = captured
    }
  }
  const forget = (entry: Pending) => {
    if (pending().get(entry.notice.noticeId) === entry) pending().delete(entry.notice.noticeId)
    if (owned.get(entry.notice.noticeId) === entry) owned.delete(entry.notice.noticeId)
    for (const value of [...recoveries]) {
      value.ids.delete(entry.notice.noticeId)
      if (!value.ids.size) removeRecovery(value)
    }
  }
  const restore = async () => {
    for (const value of [...recoveries]) {
      const { port } = value
      if (!port.readPendingNotices) throw new Error("native_notice_commit_unreadable")
      const notices = (await port.readPendingNotices(value.context)).filter(notice => value.ids.has(notice.noticeId)
        && notice.incarnationId === incarnationId && notice.origin.sessionId === value.context.sessionId
        && notice.origin.previousRunId === value.context.previousRunId && notice.origin.workspaceId === value.context.workspaceId
        && notice.origin.conversationId === value.context.conversationId)
      value.ids = new Set(notices.map(notice => notice.noticeId))
      if (!value.ids.size) removeRecovery(value)
      for (const notice of notices) if (!owned.has(notice.noticeId)) {
        const entry = { notice, context: value.context, recorded: true, port }
        owned.set(notice.noticeId, entry)
        if (!exited) pending().set(notice.noticeId, entry)
      }
    }
  }
  const acknowledgement = (port: ClaudeCliNativeNoticePort, notices: readonly ClaudeCliNativeNotice[]) => {
    // A claimed child releases its RAM queue. Only this in-flight committed batch remains until its host settles.
    const selected = notices.map(notice => owned.get(notice.noticeId)).filter((entry): entry is Pending => Boolean(entry?.recorded))
    return async (commit: ClaudeCliHarnessTurnCommit) => {
      await queued.catch(() => {})
      for (const entry of selected) {
        const captured = entry.port ?? port
        try { await captured.acknowledgeNotices({ ...entry.context, notices: [entry.notice], ...commit }) }
        catch (error) {
          const acked = await captured.readAcknowledgedNotices?.({ ...entry.context, notices: [entry.notice] })
          if (!acked?.includes(entry.notice.noticeId)) throw error
        }
        forget(entry)
      }
    }
  }
  return {
    incarnationId,
    observe(input: Context & { notice: ClaudeCliHarnessTurnNotice; sourceUuid?: unknown }, port: ClaudeCliNativeNoticePort | null, onFailure: () => void = () => {}): void {
      const sourceUuid = typeof input.sourceUuid === "string" && /^[a-f0-9-]{36}$/iu.test(input.sourceUuid) ? input.sourceUuid : null
      if (sourceUuid && seen.has(sourceUuid)) return
      if (count() >= PENDING_NATIVE_NOTICES_MAX) { onFailure(); return }
      if (sourceUuid) seen.add(sourceUuid)
      const noticeId = randomUUID()
      const context: Context = { sessionId: input.sessionId, previousRunId: input.previousRunId,
        workspaceId: input.workspaceId, conversationId: input.conversationId, caller: input.caller }
      const masked = redactSecretLikeStructure(input.notice)
      const origin = { sessionId: context.sessionId, previousRunId: context.previousRunId, workspaceId: context.workspaceId, conversationId: context.conversationId }
      const entry = { notice: { ...masked, noticeId, incarnationId, sourceUuid, origin }, context, recorded: false, port }
      owned.set(noticeId, entry)
      if (!exited) pending().set(noticeId, entry)
      // A captured persistence port remains usable when the admission host is temporarily absent.
      queued = queued.catch(() => {}).then(async () => {
        await record(port, [entry])
        if (exited) forget(entry)
      })
      void queued.catch(onFailure)
    },
    count,
    async persist(port: ClaudeCliNativeNoticePort | null): Promise<readonly ClaudeCliNativeNotice[]> {
      await queued.catch(() => {})
      await restore()
      await record(port)
      for (const entry of entries()) {
        const acked = await (entry.port ?? port)?.readAcknowledgedNotices?.({ ...entry.context, notices: [entry.notice] })
        if (acked?.includes(entry.notice.noticeId)) forget(entry)
      }
      return entries().filter((entry) => entry.recorded).map((entry) => entry.notice)
    },
    captureAcknowledgement: acknowledgement,
    async acknowledge(port: ClaudeCliNativeNoticePort, notices: readonly ClaudeCliNativeNotice[], commit: ClaudeCliHarnessTurnCommit): Promise<void> {
      await acknowledgement(port, notices)(commit)
    },
    async release(reason: "claimed" | "exited"): Promise<void> {
      if (reason === "exited") exited = true
      const selected = entries()
      for (const entry of selected) {
        if (pending().get(entry.notice.noticeId) === entry) pending().delete(entry.notice.noticeId)
        owned.delete(entry.notice.noticeId)
      }
      if (reason === "exited") seen.clear()
      // Queued writes captured each accepted occurrence before RAM was released.
      queued = queued.catch(() => {}).then(async () => {
        try { await record(null, selected) }
        catch (error) {
          // Releasing the process is not a durable write. A notice that never
          // reached storage stays owned, so the next persist retries it.
          for (const entry of selected) if (!entry.recorded && !owned.has(entry.notice.noticeId)) {
            owned.set(entry.notice.noticeId, entry)
            if (!exited) pending().set(entry.notice.noticeId, entry)
          }
          throw error
        }
        if (reason === "exited") { recoveries.length = 0; return }
        for (const entry of selected) if (entry.port) {
          const value = recoveries.find(value => value.port === entry.port && value.context.sessionId === entry.context.sessionId
            && value.context.previousRunId === entry.context.previousRunId && value.context.workspaceId === entry.context.workspaceId
            && value.context.conversationId === entry.context.conversationId && value.context.caller === entry.context.caller)
            ?? { port: entry.port, context: entry.context, ids: new Set<string>() }
          value.ids.add(entry.notice.noticeId)
          if (!recoveries.includes(value)) recoveries.push(value)
        }
      })
      await queued
    },
  }
}
