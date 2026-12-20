import type { CodevalancheAgentExternalAgentRunOutput } from "../agent/codevalancheAgentExternalAgentRun.ts"
import type { createCodevalancheSteerPickupTracker } from "../agent/codevalancheAgentHarnessTelemetry.ts"
import type { CodevalancheAgentPlanActivity, CodevalancheAgentPlanStep } from "../agent/codevalancheAgentPlanEnvelope.ts"
import { rememberCodexFileChangePaths, readCodexPlanStepsFromItem, classifyCodexItemActivity, readCodexUsage, readContextWindow, isRecord } from "./codexCliRunNotificationProjection.ts"
import { readCodevalancheDesktopCodexRateLimitWindows } from "./limits/codevalancheDesktopCodexCliQuota.ts"
import { type CodevalancheDesktopProviderUsageWindow, readCodevalancheDesktopUsageSnapshot, buildCodevalancheDesktopUsageConnectionKey } from "./codevalancheDesktopUsageStore.ts"
import { writeCodevalancheDesktopCodexSubscriptionUsage, type CodevalancheCodexSubscriptionUsageScope } from "./codevalancheDesktopCodexSubscriptionUsage.ts"
import type { CodevalancheDesktopNativeAttachment } from "./chat/index.ts"
import { redactSecretLikeJsonLines } from "../agent/codevalancheSecretLikeRedaction.ts"
import { CODEVALANCHE_CODEX_SUBAGENT_THREAD_EVENT_METHOD } from "../agent/codevalancheAgentCodexSubagentThreadEvents.ts"
import { createCodexSubagentThreadForwarder } from "./codexCliSubagentThreadForwarder.ts"
import { isCodexContextWindowExceeded } from "./codexCliTransportErrorFrame.ts"
import { createHash } from "node:crypto"
import { readCodevalancheNativeHarnessWarning, readCodevalancheNativeHarnessWarningKey } from "../agent/codevalancheAgentRunStepModel.ts"
import type { CodexSteerAck, createCodexSteerAckLedger } from "./codexCliSteerDelivery.ts"

/**
 * F2 (owner, 14 Oct 2026): "Codex is ignoring 1 unrecognized configuration
 * setting…" twice after every answer. Every turn runs its own app-server, and
 * the bundled 0.156.1 says its startup notices when the process starts
 * (`configWarning`) and the same words again when the thread starts or resumes
 * (`warning`) -- recorded on the bundled binary in a throwaway CODEX_HOME. The
 * terminal says them once, when it starts. Here a startup notice is said once
 * per conversation, the first time its words are seen: the same words again
 * (this turn or a later one) are not journaled, so no history can replay
 * them, and different words are said. A warning during the turn is never held
 * back. Process memory, like the terminal's: after the app restarts, the next
 * turn says it once again. Kept on a global cell, because Next can load this
 * module twice. Only digests are kept, never the words.
 */
const CODEX_STARTUP_NOTICE_REGISTRY_KEY = Symbol.for("codevalanche.codex_cli.startup_notices.v1")
export const CODEX_STARTUP_NOTICE_LIMITS = Object.freeze({ conversations: 256, noticesPerConversation: 32 })
type CodexStartupNoticeRegistryGlobal = typeof globalThis & { [CODEX_STARTUP_NOTICE_REGISTRY_KEY]?: Map<string, Set<string>> }

export type CodexStartupNoticeFilter = {
  /** True when this notification says a startup notice this conversation already said. */
  readonly repeats: (method: string, params: Record<string, unknown>, turnStarted: boolean) => boolean
}

export function createCodexStartupNoticeFilter(input: {
  readonly workspaceId: string
  readonly conversationId: string
  /** Told each time a repeat is not journaled (the run trace counts them). */
  readonly onRepeated?: (method: string) => void
}): CodexStartupNoticeFilter {
  // A run that names no conversation still says each notice once in its turn.
  const conversationKey = input.workspaceId.trim() && input.conversationId.trim()
    ? `${input.workspaceId}\u0000${input.conversationId}`
    : null
  const runOnly = new Set<string>()
  const seenNotices = (): Set<string> => {
    if (!conversationKey) return runOnly
    const root = globalThis as CodexStartupNoticeRegistryGlobal
    const registry = root[CODEX_STARTUP_NOTICE_REGISTRY_KEY] ??= new Map()
    const seen = registry.get(conversationKey) ?? new Set<string>()
    // The conversation used last is the one kept longest.
    registry.delete(conversationKey)
    registry.set(conversationKey, seen)
    while (registry.size > CODEX_STARTUP_NOTICE_LIMITS.conversations) registry.delete(registry.keys().next().value!)
    return seen
  }
  return {
    repeats(method, params, turnStarted) {
      const startupNotice = method === "configWarning" || method === "deprecationNotice" || (method === "warning" && !turnStarted)
      if (!startupNotice) return false
      const text = readCodevalancheNativeHarnessWarning(method, params)
      if (!text) return false
      const digest = createHash("sha256").update(readCodevalancheNativeHarnessWarningKey(text)).digest("hex")
      const seen = seenNotices()
      if (seen.has(digest)) {
        input.onRepeated?.(method)
        return true
      }
      if (seen.size >= CODEX_STARTUP_NOTICE_LIMITS.noticesPerConversation) seen.delete(seen.values().next().value!)
      seen.add(digest)
      return false
    },
  }
}

export type CodexNotificationState = {
  threadId: string | null
  turnId: string | null
  /** The run's agents as they stand now: what a Stop or a direct message addresses. */
  subagents?: { isAgent(threadId: string): boolean; turns: Map<string, string> }
  planSteps: CodevalancheAgentPlanStep[]
  planCurrentStepId: string | null
  activePlanActivityItemId: string | null
  planActivity: CodevalancheAgentPlanActivity | null
  assistantMessage: string
  attachmentAcknowledged: boolean
  usage: ReturnType<typeof readCodexUsage>
  contextWindow: NonNullable<CodevalancheAgentExternalAgentRunOutput["codex"]>["contextWindow"]
  terminalSettled: boolean
}

export function createCodexNotificationHandler(input: {
  apiKey: string | null
  /** The run's per-operation secrets; defaults to the API key alone. */
  knownSecrets?: readonly string[]
  pendingFileChangePaths: Map<string, readonly string[]>
  readNestedId: (value: unknown) => string | null
  emitProtocolEvent: (method: string, params: unknown) => void
  observePluginMcpStartup: (params: unknown) => void
  startPrefillWaiting: () => void
  stopPrefillWaiting: () => void
  emitAgentPlan: () => void
  itemCounts: Record<string, number>
  emitSteerPickups: (turnId: string | null) => void
  attachments: readonly CodevalancheDesktopNativeAttachment[]
  hasExactAttachmentAcknowledgement: (item: Record<string, unknown>, attachments: readonly CodevalancheDesktopNativeAttachment[]) => boolean
  steerPickups: ReturnType<typeof createCodevalancheSteerPickupTracker>
  selectedModelId: string
  choice: Record<string, unknown> & { connectionId: string }
  readLocalEngineContextWindow: () => { effectiveWindowTokens: number | null; maxWindowTokens: number | null } | null
  credentialRoute: string
  usageEnv: Record<string, string | undefined>
  signInScope: CodevalancheCodexSubscriptionUsageScope | null
  observedRateLimitWindows: { current: readonly CodevalancheDesktopProviderUsageWindow[] }
  onTokenUsage: (value: Record<string, unknown>) => void
  onTransportError: (value: Record<string, unknown>) => void
  terminalResolve: (value: Record<string, unknown>) => void
  continueUnfinishedTurn?: (turn: Record<string, unknown>) => boolean
  /** #104: questions waiting in their turn, by the JSON-RPC id of the request. */
  liveUserQuestions?: Map<string, AbortController>
  /** F2: startup notices this conversation already said are not said again. */
  startupNotices?: CodexStartupNoticeFilter
  /** C1/C2: what Codex did with each steered message, by its client id. */
  steerAcks?: ReturnType<typeof createCodexSteerAckLedger>
  /** C2: a steered message was echoed by its client id (its precise pickup). */
  emitSteerEcho?: (ack: CodexSteerAck, echoTurnId: string | null) => void
}, state: CodexNotificationState) {
  const { apiKey, pendingFileChangePaths, readNestedId, emitProtocolEvent, observePluginMcpStartup, startPrefillWaiting, stopPrefillWaiting, emitAgentPlan, itemCounts, emitSteerPickups, attachments, hasExactAttachmentAcknowledgement, steerPickups, choice, credentialRoute, observedRateLimitWindows, terminalResolve } = input
  // Per-operation list (API key + a held Round lease token), read lazily.
  const knownSecrets = input.knownSecrets ?? (apiKey ? [apiKey] : [])
  const redactVisibleText = (text: string) => redactSecretLikeJsonLines(text, { knownSecrets })
  const subagentThreads = createCodexSubagentThreadForwarder({
    emit: (event) => emitProtocolEvent(CODEVALANCHE_CODEX_SUBAGENT_THREAD_EVENT_METHOD, event),
  })
  const subagentTurns = new Map<string, string>()
  state.subagents = { isAgent: subagentThreads.isAgent, turns: subagentTurns }
    return (method: string, params: unknown) => {
      // Native identities, numeric fields and file correlation are protocol,
      // not display text. The output producer owns its text projection; only
      // the human-readable state consumed below is redacted here.
      const value = isRecord(params) ? params : {}
      // Before the thread filter below: a subagent's file change is asked about
      // on this same connection, and its card must name the file too.
      rememberCodexFileChangePaths(method, value, pendingFileChangePaths)
      // #104 / N1-01: the app-server settled a question or an approval itself (a
      // subagent's included): its card is withdrawn; nothing is answered for it any more.
      if (method === "serverRequest/resolved" && (typeof value.requestId === "string" || typeof value.requestId === "number")) {
        input.liveUserQuestions?.get(String(value.requestId))?.abort()
      }
      const eventThreadId = (typeof value.threadId === "string" ? value.threadId.trim() : "")
        || readNestedId(value.thread)
      // One native app-server also emits its subagents' events. Only the root
      // thread may update this run's identity, answer, usage or terminal state.
      // Root collabAgentToolCall items still carry the native child summaries.
      // 11 Oct 2026: a subagent's own items, turns and size are kept for its
      // transcript, as their own event (never a root one), and nothing else.
      if (state.threadId && eventThreadId && eventThreadId !== state.threadId) {
        const childTurnId = method === "turn/started" ? readNestedId(value.turn) : null
        if (childTurnId) subagentTurns.set(eventThreadId, childTurnId)
        else if (method === "turn/completed") subagentTurns.delete(eventThreadId)
        subagentThreads.forward(method, value, eventThreadId)
        return
      }
      subagentThreads.observeRoot(method, value)
      // F2: a startup notice this conversation already said is not journaled again.
      if (!input.startupNotices?.repeats(method, value, state.turnId !== null)) emitProtocolEvent(method, params)
      if (method === "mcpServer/startupStatus/updated") observePluginMcpStartup(value)
      // 0.152.1 has been observed sending the ids FLAT ({threadId}) as well as
      // nested ({thread:{id}}); reading only one spelling silently broke
      // thread continuity and the context meter.
      if (method === "thread/started") {
        state.threadId = readNestedId(value.thread)
          || (typeof value.threadId === "string" && value.threadId.trim() ? value.threadId.trim() : null)
          || state.threadId
      }
      if (method === "turn/started") {
        state.turnId = readNestedId(value.turn)
          || (typeof value.turnId === "string" && value.turnId.trim() ? value.turnId.trim() : null)
          || state.turnId
        startPrefillWaiting()
      }
      // The echo of the user's input is emitted before inference starts.
      // It cannot end the prefill status; model output and terminal events can.
      const userMessageEcho = (method === "item/started" || method === "item/completed")
        && isRecord(value.item) && value.item.type === "userMessage"
      if (method !== "turn/started" && !userMessageEcho) stopPrefillWaiting()
      // Audit CT-04: the pinned 0.156.1 sends the checklist as
      // `turn/plan/updated` ({ plan: [{ step, status }] }); its `plan` thread item
      // carries only text. The item path below stays for builds that sent one.
      if (method === "turn/plan/updated") {
        const planFromUpdate = readCodexPlanStepsFromItem("plan", value, redactVisibleText)
        if (planFromUpdate) {
          state.planSteps = planFromUpdate
          state.planCurrentStepId = planFromUpdate.find((step) => step.state === "in_progress")?.id ?? null
          emitAgentPlan()
        }
      }
      if (method === "item/started" || method === "item/completed") {
        const item = isRecord(value.item) ? value.item : null
        const itemType = typeof item?.type === "string" ? item.type : "unknown"
        itemCounts[itemType] = (itemCounts[itemType] || 0) + 1
        if (item) {
          const itemId = typeof item.id === "string" && item.id.trim() ? item.id.trim() : null
          const planFromItem = readCodexPlanStepsFromItem(itemType, item, redactVisibleText)
          if (planFromItem) {
            state.planSteps = planFromItem
            state.planCurrentStepId = planFromItem.find((step) => step.state === "in_progress")?.id ?? null
            emitAgentPlan()
          }
          if (method === "item/started" && itemId) {
            const activity = classifyCodexItemActivity(itemType, item, redactVisibleText)
            if (activity) {
              state.activePlanActivityItemId = itemId
              state.planActivity = activity
              emitAgentPlan()
            }
          }
          if (method === "item/completed" && itemId && itemId === state.activePlanActivityItemId) {
            state.activePlanActivityItemId = null
            state.planActivity = null
            emitAgentPlan()
          }
        }
        const itemTurnId = typeof value.turnId === "string" && value.turnId.trim() ? value.turnId.trim() : state.turnId
        // C2: the steer's own echo, by the client id it was sent with, is the
        // pickup. Started and completed both carry it; the first one counts.
        if (itemType === "userMessage" && item) {
          const echoed = input.steerAcks?.observeUserMessage(item, itemTurnId) ?? null
          if (echoed) input.emitSteerEcho?.(echoed, itemTurnId)
        } else if (method === "item/started" && item) input.steerAcks?.observeModelOutput("item_started")
        if (method === "item/completed" && itemType === "agentMessage" && typeof item?.text === "string") {
          state.assistantMessage = redactVisibleText(item.text)
          input.steerAcks?.observeModelOutput("agent_message_completed")
          // F-12 (fallback): on a build that never echoes a client id, an agent
          // message on this turn is the earliest proof that a steer delivered
          // before it took part in an inference. With the echo this guess is
          // wrong (an answer finishing while the steer waits is not a pickup),
          // so it is not made. The turn id is read off the notification when it
          // carries one, so the same-turn claim rests on the app-server's own
          // identifier rather than on the provider's idea of which turn is active.
          if (!input.steerAcks?.echoSupported()) emitSteerPickups(itemTurnId)
        }
        // LATCHED. The turn's own input is echoed first and carries the
        // attachment paths; every message steered into the turn afterwards is
        // echoed as one more `userMessage`, text only. Re-deciding on each echo
        // let the third steer of a 26-minute run "take back" the file the turn
        // had already received (owner, 7 Oct 2026). A later echo can add proof,
        // never remove it.
        if (method === "item/completed" && itemType === "userMessage" && item) {
          state.attachmentAcknowledged = state.attachmentAcknowledged
            || attachments.length === 0 || hasExactAttachmentAcknowledgement(item, attachments)
        }
      }
      // A turn boundary: anything still owed a pickup was not taken by the turn
      // it was written into.
      if (method === "turn/completed" || method === "turn/failed") steerPickups.noteTurnEnded()
      // `item/agentMessage/delta` reaches the conversation through the output
      // batch above, as an assistant-delta envelope.
      if (method === "thread/tokenUsage/updated") {
        // RC-5: the loopback facade's measured generation numbers ride along on
        // the same usage document. Emitted as soon as they appear so the
        // working row can show a rate DURING the turn, not only after it.
        input.onTokenUsage(value)
        // Every completed run records its own turn, including local workers.
        state.usage = readCodexUsage(value.tokenUsage)
        // The notification names its own thread/turn (observed live on 0.152.1);
        // the session-tracked ids are only the fallback.
        state.contextWindow = input.selectedModelId ? readContextWindow({
          tokenUsage: value.tokenUsage,
          selectedModelId: input.selectedModelId,
          connectionId: String(choice.connectionId || ""),
          threadId: (typeof value.threadId === "string" && value.threadId) || state.threadId,
          turnId: (typeof value.turnId === "string" && value.turnId) || state.turnId,
          // W4-F2: null on every cloud route, where the CLI's own
          // `modelContextWindow` is the truth about the model it called.
          localEngine: input.readLocalEngineContextWindow(),
        }) : null
      }
      // W4-F3: the `codex` row describes a SUBSCRIPTION — whose credential ran
      // and what its rolling limit windows say. A run on the loopback facade
      // has no account and no quota, so it never writes there, whatever the
      // app-server chooses to report on this wire.
      if (/rateLimits\/updated$/u.test(method) && credentialRoute === "subscription") {
        // Codex reports its rolling windows on EVERY healthy turn; recording
        // them only at quota exhaustion left the limits surfaces permanently
        // empty for anyone who was not already out of quota.
        try {
          const observedWindows = readCodevalancheDesktopCodexRateLimitWindows(value, Date.now())
          const container = isRecord(value.rateLimits) ? value.rateLimits : null
          const limitId = typeof container?.limitId === "string" ? container.limitId : null
          // Run-local pause evidence belongs to the turn's reported bucket,
          // even when that bucket cannot update the compatibility account row.
          if (observedWindows.length > 0) observedRateLimitWindows.current = observedWindows
          // A non-default notification must not replace the compatibility view.
          const stored = readCodevalancheDesktopUsageSnapshot(input.usageEnv)
          const row = stored[buildCodevalancheDesktopUsageConnectionKey("codex", String(choice.connectionId || ""))] ?? stored.codex
          if (limitId !== null && limitId !== (row?.rateLimitBucketId ?? "codex")) return
          if (observedWindows.length > 0) {
            const planType = isRecord(value.rateLimits) && typeof value.rateLimits.planType === "string"
              && value.rateLimits.planType.trim()
              ? value.rateLimits.planType.trim()
              : null
            writeCodevalancheDesktopCodexSubscriptionUsage({
              scope: input.signInScope,
              clearLimitStatus: observedWindows.every((window) => window.usedPercent !== null && window.usedPercent < 100),
              connectionId: String(choice.connectionId || "") || null,
              env: input.usageEnv,
              patch: {
                rateLimitBucketId: limitId,
                rateLimitWindows: observedWindows,
                rateLimitObservedAt: Date.now(),
                ...(planType ? { planTier: planType } : {}),
              },
            })
          }
        } catch {
          // Telemetry only; a malformed notification must never fail the turn.
        }
      }
      if (method === "error") input.onTransportError(value)
      // 14 Oct 2026: on the local route a turn the facade ended because the
      // model filled its loaded window comes back as Codex's typed
      // `contextWindowExceeded`. Codex reports it on `error` first; a failed
      // turn that carries the type with no `error` before it ends the run the
      // same way, so the run fails as the window instead of as a bare status.
      if (method === "turn/completed" && !state.terminalSettled && credentialRoute === "local_engine") {
        const turn = isRecord(value.turn) ? value.turn : value
        if (turn.status === "failed" && isCodexContextWindowExceeded(turn)) input.onTransportError({ willRetry: false, error: turn.error })
      }
      if (method === "turn/completed" && !state.terminalSettled) {
        if (input.continueUnfinishedTurn?.(isRecord(value.turn) ? value.turn : value)) return
        state.terminalSettled = true
        terminalResolve(isRecord(value.turn) ? value.turn : value)
      }
    }

}
