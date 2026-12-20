/**
 * #183 (13 Oct 2026): A FORK CARRIES THE AGENT'S OWN MEMORY, NATIVELY.
 *
 * "Fork" copies the visible messages into a new conversation. The harness kept
 * its memory under the SOURCE conversation (Claude Code's session, Codex's
 * thread), so the fork's first turn started a session of its own and the agent
 * remembered nothing the person could see above it.
 *
 * What a fork's first native turn continues from is decided here, once, from
 * durable records only:
 *
 * - THE ANCHOR is the last copied answer whose run reached its harness. Its run
 *   is the turn the native memory must end at: Claude Code resumes the run's
 *   session up to the run's last chain entry (`--resume-session-at`), Codex
 *   forks the run's thread through the run's turn (`thread/fork` `lastTurnId`).
 *   Copied messages after it are not in that memory; the run says so.
 * - THE RUN MUST BELONG TO THE LINEAGE: same workspace, root and actor, and run
 *   by the very conversation the copied message names as its origin.
 * - A SOURCE THAT CANNOT BE CONTINUED (never answered, another harness, another
 *   account, a session the harness no longer has) starts a session of its own,
 *   exactly as before, and the run says so on its own record. Never pretended.
 *
 * Bound to the authorized request object only (like the conversation handoff):
 * JSON or client fields cannot carry an origin into a native adapter. The
 * lineage is read lazily, only by an adapter that holds no session of its own.
 */
import type { CodevalancheAgentProviderRequest } from "../../agent/codevalancheAgentPlatformKernel.ts"
import { normalizeCodevalancheConversationHandoffDelivery } from "../../agent/codevalancheConversationHandoffDelivery.ts"
import {
  CODEVALANCHE_NATIVE_SESSION_FINGERPRINT_FIELD,
  hashCodevalancheConversationHandoffSessionId,
  isCodevalancheConversationHandoffSessionKey,
} from "./codevalancheConversationHandoff.ts"
import { traceCodevalancheRun } from "../codevalancheDesktopRunTrace.ts"

export const CODEVALANCHE_NATIVE_FORK_FORMAT = "codevalanche.native_fork.v1" as const
const CLAUDE_HARNESS_ID = "claude-code"
const CODEX_HARNESS_ID = "codex"

export type CodevalancheNativeForkFreshReason =
  | "never_answered"
  | "lineage_unreadable"
  | "other_harness"
  | "source_session_unavailable"
  | "source_session_missing"
  | "fork_refused"

/**
 * A native fork attempt that ended before the new session existed, per harness:
 * N1-02's lost-session code, or (Claude Code) a child that exited before it
 * named any session. The next turn starts a session of its own instead of
 * failing the same way again.
 */
const FORK_ATTEMPT_FAILURES: Readonly<Record<string, Readonly<Record<string, CodevalancheNativeForkFreshReason>>>> = {
  [CLAUDE_HARNESS_ID]: { claude_cli_session_not_found: "source_session_missing", claude_cli_stream_identity_required: "fork_refused" },
  [CODEX_HARNESS_ID]: { codex_cli_thread_not_found: "source_session_missing" },
}

export type CodevalancheNativeForkDestination = {
  readonly harnessId: string
  readonly connectionId: string
  readonly driverId: string
}

export type CodevalancheNativeForkOrigin = {
  /** The conversation whose run holds the anchor turn (the fork's source, or an ancestor's). */
  readonly sourceConversationId: string
  readonly sourceRunId: string
  readonly destination: CodevalancheNativeForkDestination
  /** Claude Code: the run's session KEY (never the id) and its last main-chain entry. */
  readonly claude: { readonly sessionKey: string; readonly resumeAtEntryId: string } | null
  /** Codex: the run's thread and its last turn. */
  readonly codex: { readonly threadId: string; readonly lastTurnId: string } | null
  /** Copied messages after the anchor answer: shown, never part of its session. */
  readonly notInMemory: number
  /** An earlier native fork attempt in this conversation that could not start, per harness. */
  readonly failedAttempts: Readonly<Record<string, CodevalancheNativeForkFreshReason>>
}

export type CodevalancheNativeForkResolution =
  | { readonly kind: "not_forked" }
  | { readonly kind: "fresh"; readonly reason: CodevalancheNativeForkFreshReason }
  | { readonly kind: "origin"; readonly origin: CodevalancheNativeForkOrigin }

type ForkRunEvidence = { readonly kind: string; readonly content: string }
type ForkRunToolCall = { readonly capabilityId: string; readonly output?: unknown; readonly error?: { readonly code?: string } | null }
export type CodevalancheNativeForkRunRecord = {
  readonly workspaceId: string
  readonly conversationId: string
  readonly workspaceRootRef: string
  readonly actorId: string
  readonly destination: CodevalancheNativeForkDestination | null
  readonly toolCalls: readonly ForkRunToolCall[]
  readonly evidence: readonly ForkRunEvidence[]
}
export type CodevalancheNativeForkIdentity = {
  readonly workspaceId: string
  readonly conversationId: string
  readonly workspaceRootRef: string
  readonly actorId: string
}
type CodevalancheNativeForkLineageReader = {
  readConversation(): Promise<{ readonly forkedFromConversationId?: string | null } | null>
  readMessages(): Promise<readonly { readonly role: string; readonly runId?: string | null; readonly originConversationId?: string | null }[]>
  /** A verified, clean run record, or null. */
  readRun(runId: string): Promise<CodevalancheNativeForkRunRecord | null>
}

type ForkBinding = { readonly resolve: () => Promise<CodevalancheNativeForkResolution>; pending?: Promise<CodevalancheNativeForkResolution> }
const bindings = new WeakMap<CodevalancheAgentProviderRequest, ForkBinding>()

/** Only the authorized server dispatch binds; the lineage is read on first ask. */
export function bindCodevalancheConversationNativeFork(request: CodevalancheAgentProviderRequest, resolve: () => Promise<CodevalancheNativeForkResolution>) {
  bindings.set(request, { resolve })
}

/** What a fork's first native turn continues from; `not_forked` when nothing was bound. */
export function resolveCodevalancheConversationNativeFork(request: CodevalancheAgentProviderRequest): Promise<CodevalancheNativeForkResolution> {
  const binding = bindings.get(request)
  if (!binding) return Promise.resolve({ kind: "not_forked" })
  binding.pending ??= binding.resolve().catch((): CodevalancheNativeForkResolution => ({ kind: "fresh", reason: "lineage_unreadable" }))
  return binding.pending
}

/** The lineage walk itself, over durable records the caller reads. */
export async function resolveCodevalancheConversationNativeForkLineage(input: {
  readonly identity: CodevalancheNativeForkIdentity
  readonly reader: CodevalancheNativeForkLineageReader
}): Promise<CodevalancheNativeForkResolution> {
  const { identity, reader } = input
  const conversation = await reader.readConversation()
  if (!conversation?.forkedFromConversationId) return { kind: "not_forked" }
  const messages = await reader.readMessages()
  // Copied rows name the conversation their bytes came from; the fork's own rows name none.
  const copied = messages.filter((row) => Boolean(row.originConversationId) && row.originConversationId !== identity.conversationId)
  let anchor: Omit<CodevalancheNativeForkOrigin, "failedAttempts"> | null = null
  for (let index = copied.length - 1; index >= 0 && !anchor; index -= 1) {
    const row = copied[index]!
    if (row.role !== "assistant" || !row.runId) continue
    const run = await reader.readRun(row.runId)
    if (!run || !sameScope(run, identity) || run.conversationId !== row.originConversationId || !run.destination) continue
    const claude = run.destination.harnessId === CLAUDE_HARNESS_ID ? readCodevalancheClaudeNativeForkAnchor(run) : null
    const codex = run.destination.harnessId === CODEX_HARNESS_ID ? readCodevalancheCodexNativeForkAnchor(run) : null
    // A failed turn that never reached its harness holds no memory: the answer before it is the anchor.
    if (!claude && !codex && (run.destination.harnessId === CLAUDE_HARNESS_ID || run.destination.harnessId === CODEX_HARNESS_ID)) continue
    anchor = { sourceConversationId: run.conversationId, sourceRunId: row.runId, destination: run.destination, claude, codex,
      notInMemory: copied.length - index - 1 }
  }
  if (!anchor) return { kind: "fresh", reason: "never_answered" }
  const failedAttempts: Record<string, CodevalancheNativeForkFreshReason> = {}
  for (const runId of new Set(messages.flatMap((row) => !row.originConversationId && row.runId ? [row.runId] : []))) {
    const own = await reader.readRun(runId)
    if (!own || !sameScope(own, identity) || own.conversationId !== identity.conversationId) continue
    Object.assign(failedAttempts, readFailedForkAttempts(own))
  }
  return { kind: "origin", origin: { ...anchor, failedAttempts } }
}

/**
 * Claude Code's anchor: the run's session KEY and its last main-chain answer
 * entry. A subagent's frames (`parent_tool_use_id`) live in their own chain and
 * a `<synthetic>` notice is no model answer, so neither is an anchor.
 */
export function readCodevalancheClaudeNativeForkAnchor(run: Pick<CodevalancheNativeForkRunRecord, "toolCalls" | "evidence">) {
  let sessionKey: string | null = null
  let resumeAtEntryId: string | null = null
  for (const item of run.evidence) {
    if (item.kind === "artifact") {
      sessionKey ??= normalizeCodevalancheConversationHandoffDelivery(readJson(item.content))?.nativeSessionId ?? null
      continue
    }
    if (item.kind !== "stream_json") continue
    const frame = readJson(item.content)
    if (!frame || (frame.parent_tool_use_id !== null && frame.parent_tool_use_id !== undefined)) continue
    if (frame.type === "system" && frame.subtype === "init" && isCodevalancheConversationHandoffSessionKey(frame[CODEVALANCHE_NATIVE_SESSION_FINGERPRINT_FIELD])) {
      sessionKey = frame[CODEVALANCHE_NATIVE_SESSION_FINGERPRINT_FIELD] as string
    }
    const message = isRecord(frame.message) ? frame.message : null
    if (frame.type === "assistant" && message?.model !== "<synthetic>" && isChainEntryId(frame.uuid)) resumeAtEntryId = frame.uuid
  }
  for (const call of run.toolCalls) {
    sessionKey ??= normalizeCodevalancheConversationHandoffDelivery((call.output as { conversationHandoffDelivery?: unknown } | undefined)?.conversationHandoffDelivery)?.nativeSessionId ?? null
  }
  return sessionKey && resumeAtEntryId ? { sessionKey, resumeAtEntryId } : null
}

/** Codex's anchor: the run's own thread and the last turn it completed on it. */
export function readCodevalancheCodexNativeForkAnchor(run: Pick<CodevalancheNativeForkRunRecord, "toolCalls" | "evidence">) {
  const threadId = [...run.toolCalls].reverse().map((call) => {
    const codex = (call.output as { codex?: { threadId?: unknown } } | undefined)?.codex
    return call.capabilityId === "external_agent.run" && typeof codex?.threadId === "string" ? codex.threadId.trim() : ""
  }).find(Boolean)
  if (!threadId) return null
  let lastTurnId: string | null = null
  for (const item of run.evidence) {
    if (item.kind !== "stream_json") continue
    const event = readJson(item.content)
    const raw = event && isRecord(event.raw) ? event.raw : null
    if (event?.eventType !== "turn/completed" || !raw || !isRecord(raw.turn)) continue
    if (typeof raw.threadId === "string" && raw.threadId !== threadId) continue
    if (typeof raw.turn.id === "string" && raw.turn.id.trim()) lastTurnId = raw.turn.id.trim()
  }
  return lastTurnId ? { threadId, lastTurnId } : null
}

/** The fork-attempt receipt a run carries, as written by `planCodevalancheNativeFork`. */
function buildCodevalancheNativeForkReceipt(input: {
  readonly harnessId: string
  readonly outcome: "forked" | "fresh"
  readonly reason?: CodevalancheNativeForkFreshReason | null
  readonly sourceRunId?: string | null
}) {
  return JSON.stringify({ format: CODEVALANCHE_NATIVE_FORK_FORMAT, harnessId: input.harnessId, outcome: input.outcome,
    reason: input.reason ?? null, sourceRunId: input.sourceRunId ?? null })
}

type ForkEmitter = { evidence(item: { kind: "summary" | "artifact"; content: string }): void }
export type CodevalancheNativeForkPlan<TLaunch> = {
  /** What the first native turn continues from, or null for a session of its own. */
  readonly launch: TLaunch | null
  /** Records on the run what the fork carried; `refused` when the harness turned the launch down in-turn. */
  announce(emit: ForkEmitter, outcome?: { readonly refused: "source_session_missing" | "fork_refused" }): void
}
const INERT_PLAN: CodevalancheNativeForkPlan<never> = { launch: null, announce: () => undefined }

/**
 * The adapter-side decision: only a turn with no session of its own asks.
 * `readSource` returns the launch only when THIS route's own continuity record
 * holds the anchor's session (same account, the session the anchor ran in);
 * anything else starts fresh, said aloud on the run.
 */
export async function planCodevalancheNativeFork<TLaunch>(input: {
  readonly request: CodevalancheAgentProviderRequest
  readonly runId: string
  readonly harnessId: typeof CLAUDE_HARNESS_ID | typeof CODEX_HARNESS_ID
  readonly hasNativeSession: boolean
  readonly readSource: (origin: CodevalancheNativeForkOrigin) => Promise<TLaunch | null>
}): Promise<CodevalancheNativeForkPlan<TLaunch>> {
  if (input.hasNativeSession) return INERT_PLAN
  const resolution = await resolveCodevalancheConversationNativeFork(input.request)
  if (resolution.kind === "not_forked") return INERT_PLAN
  const origin = resolution.kind === "origin" ? resolution.origin : null
  let reason: CodevalancheNativeForkFreshReason | null = resolution.kind === "fresh" ? resolution.reason : null
  let launch: TLaunch | null = null
  if (origin && origin.destination.harnessId !== input.harnessId) reason = "other_harness"
  else if (origin?.failedAttempts[input.harnessId]) reason = origin.failedAttempts[input.harnessId]!
  else if (origin) {
    launch = await input.readSource(origin).catch(() => null)
    if (!launch) reason = "source_session_unavailable"
  }
  traceCodevalancheRun(input.runId, "native_fork.plan", { harnessId: input.harnessId, outcome: launch ? "forked" : "fresh", reason })
  const label = describeHarness(input.harnessId)
  return {
    launch,
    announce(emit, outcome) {
      const fresh = outcome?.refused ?? (launch ? null : reason)
      emit.evidence({ kind: "artifact", content: buildCodevalancheNativeForkReceipt({ harnessId: input.harnessId,
        outcome: fresh ? "fresh" : "forked", reason: fresh, sourceRunId: origin?.sourceRunId }) })
      if (outcome?.refused) traceCodevalancheRun(input.runId, "native_fork.refused", { harnessId: input.harnessId, reason: outcome.refused })
      if (fresh) {
        emit.evidence({ kind: "summary", content: `This fork started a new ${label} session: ${describeFreshReason(fresh, label, origin)} `
          + "The messages copied from the original conversation are shown, but the agent does not remember them." })
      } else if (origin && origin.notInMemory > 0) {
        const one = origin.notInMemory === 1
        emit.evidence({ kind: "summary", content: `${label} continues the original conversation's session up to its last answer. `
          + `${one ? "The 1 copied message" : `The ${origin.notInMemory} copied messages`} after that answer ${one ? "is" : "are"} shown, but not in its memory.` })
      }
    },
  }
}

/**
 * Claude Code: `--resume <source> --fork-session --resume-session-at <entry>`.
 * The source conversation's own record on THIS account must name the session
 * the anchor ran in; the fork gets a session id of its own and the source's
 * session is only read.
 */
export function planCodevalancheClaudeNativeFork(input: {
  readonly request: CodevalancheAgentProviderRequest
  readonly runId: string
  readonly stored: object | null
  readonly readRecord: (conversationId: string) => Promise<{ readonly sessionId: string } | null>
}) {
  return planCodevalancheNativeFork({ request: input.request, runId: input.runId, harnessId: CLAUDE_HARNESS_ID, hasNativeSession: input.stored !== null,
    readSource: async (origin) => {
      const record = origin.claude ? await input.readRecord(origin.sourceConversationId) : null
      return record && origin.claude && hashCodevalancheConversationHandoffSessionId(record.sessionId) === origin.claude.sessionKey
        ? { sessionId: record.sessionId, resumeAtEntryId: origin.claude.resumeAtEntryId } : null
    } })
}

/** Codex: `thread/fork` through the anchor's turn, when the source conversation's own record on this account names that thread. */
export function planCodevalancheCodexNativeFork(input: {
  readonly request: CodevalancheAgentProviderRequest
  readonly runId: string
  readonly stored: object | null
  readonly readRecord: (conversationId: string) => Promise<{ readonly threadId: string } | null>
}) {
  return planCodevalancheNativeFork({ request: input.request, runId: input.runId, harnessId: CODEX_HARNESS_ID, hasNativeSession: input.stored !== null,
    readSource: async (origin) => {
      const record = origin.codex ? await input.readRecord(origin.sourceConversationId) : null
      return record && origin.codex && record.threadId === origin.codex.threadId ? { threadId: record.threadId, lastTurnId: origin.codex.lastTurnId } : null
    } })
}

function describeFreshReason(reason: CodevalancheNativeForkFreshReason, label: string, origin: CodevalancheNativeForkOrigin | null) {
  switch (reason) {
    case "never_answered": return "nothing copied into it was answered by an AI app, so there is no session to continue."
    case "lineage_unreadable": return "the original conversation could not be read."
    case "other_harness": return `its last answer came from ${describeHarness(origin?.destination.harnessId ?? "")}, and ${label} cannot continue another app's session.`
    case "source_session_unavailable": return `${label} on this account does not hold the original conversation's session.`
    case "source_session_missing": return `${label} no longer has the original conversation's session.`
    case "fork_refused": return `${label} could not continue the original conversation's session.`
  }
}

function describeHarness(harnessId: string) {
  if (harnessId === CLAUDE_HARNESS_ID) return "Claude Code"
  if (harnessId === CODEX_HARNESS_ID) return "Codex"
  return harnessId === "gemini-cli" ? "Gemini CLI" : "another AI app"
}

/** Fork attempts on this run that fell back, or that forked and then ended before the new session existed. */
function readFailedForkAttempts(run: CodevalancheNativeForkRunRecord) {
  const failed: Record<string, CodevalancheNativeForkFreshReason> = {}
  for (const item of run.evidence) {
    if (item.kind !== "artifact") continue
    const receipt = readJson(item.content)
    if (receipt?.format !== CODEVALANCHE_NATIVE_FORK_FORMAT || typeof receipt.harnessId !== "string") continue
    if (receipt.outcome === "fresh" && (receipt.reason === "source_session_missing" || receipt.reason === "fork_refused")) {
      failed[receipt.harnessId] = receipt.reason
      continue
    }
    if (receipt.outcome !== "forked") continue
    const codes = FORK_ATTEMPT_FAILURES[receipt.harnessId] ?? {}
    const code = run.toolCalls.find((call) => call.capabilityId === "external_agent.run" && call.error?.code && codes[call.error.code])?.error?.code
    if (code) failed[receipt.harnessId] = codes[code]!
  }
  return failed
}

function sameScope(run: CodevalancheNativeForkRunRecord, identity: CodevalancheNativeForkIdentity) {
  return run.workspaceId === identity.workspaceId && run.workspaceRootRef === identity.workspaceRootRef && run.actorId === identity.actorId
}

function isChainEntryId(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(value)
}

function readJson(text: string): Record<string, unknown> | null {
  try {
    const value = JSON.parse(text) as unknown
    return isRecord(value) ? value : null
  } catch {
    return null
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
}
