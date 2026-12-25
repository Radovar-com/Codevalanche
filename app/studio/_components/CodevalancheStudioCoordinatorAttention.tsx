"use client"
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react"
import { isDecisionTimeout } from "../../../lib/agent/codevalancheAgentApprovalInput.ts"
import { isApprovalId, isApprovalScope, operationContracts } from "../../../lib/generated/contracts/agent-actions/index.ts"
import { translateCodevalancheSettings } from "../../../lib/localization/codevalancheSettingsLocalization.ts"
import { Button } from "../../../components/ui/button"
import { useCodevalancheStudioLocalization } from "../../../lib/localization/codevalancheStudioLocalization.ts"
import type { ProjectsAttentionDiscovery } from "../../../lib/projects/codevalancheProjectsAttentionView.ts"
import { approveCodevalancheAgentRun, rejectCodevalancheAgentRunApproval, answerCodevalancheAgentUserQuestion } from "../../../lib/agent/codevalancheAgentProtocolClient.ts"
import { readCodevalancheRecommendedOption } from "../../../lib/agent/codevalancheRecommendedOption.ts"
import { readPendingStudioProjectsAttention as empty } from "./codevalancheStudioProjectsAttentionStore.ts"
import { useCodevalancheStudioCoordinator } from "./codevalancheStudioCoordinatorContext.tsx"
import type { CodevalancheProjectsThreadNavigation } from "./codevalancheStudioProjectsNavigation.tsx"
import { CodevalancheStudioProjectsAgentMention } from "./CodevalancheStudioProjectsAgentMention.tsx"
import { CodevalancheRecommendedOptionLabel } from "./CodevalancheRecommendedOptionLabel.tsx"
import { subscribeToCodevalancheSession } from "../../../lib/codevalanche/session/codevalancheSessionStore.ts"
import { notificationSessionScope } from "../../../lib/desktop/notifications/notificationStateRead.ts"
import { useCodevalancheStudioProjectsAttentionDiscovery, useCodevalancheStudioProjectsAttentionStore } from "./useCodevalancheStudioProjectsAttention.ts"

const noop = () => () => {}
const inlineCommand: { readonly value: number; readonly unit: "bytes" } = operationContracts["runs.approve"].policy.limits.attentionBenignCommandBytes
const utf8 = new TextEncoder()
export type CodevalancheStudioCoordinatorAttentionProps = {
  workspaceId: string; coordinatorConversationId: string; sourceConversationId: string; itemId?: string; cachedLabel: string
  active?: boolean; discovery?: ProjectsAttentionDiscovery | null; onLabelChange?(label: string, kind?: "approval" | "question"): void
  onOpenConversation(input: CodevalancheProjectsThreadNavigation): void
}

/** Cached cards are navigation only. Native answers require this exact fresh authorized occurrence. */
const SENT_SLOT = "\u0000"

export function CodevalancheStudioCoordinatorAttention(input: CodevalancheStudioCoordinatorAttentionProps) {
  const sessionScope = useSyncExternalStore(subscribeToCodevalancheSession, notificationSessionScope, () => null)
  return <CoordinatorAttentionInSession key={sessionScope} {...input} />
}

function CoordinatorAttentionInSession(input: CodevalancheStudioCoordinatorAttentionProps) {
  const coordinator = useCodevalancheStudioCoordinator()
  const { t } = useCodevalancheStudioLocalization()
  const [hovered, setHovered] = useState(false), [focused, setFocused] = useState(false), [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<"unconfirmed" | "failed" | null>(null), wrapper = useRef<HTMLDivElement>(null)
  const [acknowledgement, setAcknowledgement] = useState<"sent" | "continued" | null>(null)
  const eligible = !!(input.workspaceId && input.coordinatorConversationId && input.sourceConversationId && input.itemId)
  const enabled = eligible && !!(input.active || hovered || focused || busy)
  const { discovery, unavailable, sessionScope } = useCodevalancheStudioProjectsAttentionDiscovery({
    workspaceId: input.workspaceId, conversationId: eligible ? input.coordinatorConversationId : null,
    provided: input.discovery, probeEnabled: enabled,
  })
  const store = useCodevalancheStudioProjectsAttentionStore(enabled ? discovery : null)
  const subscribe = useCallback((listener: () => void) => store ? store.subscribe(listener) : noop(), [store])
  const snapshot = useSyncExternalStore(subscribe, store?.getSnapshot ?? empty, empty)
  // No fallback to the first pending/global request when the cached occurrence has disappeared.
  const item = snapshot.view?.blocks.flatMap(block => block.items).find(row => row.itemId === input.itemId && row.conversationId === input.sourceConversationId)
  const unsupported = snapshot.phase === "ready" && item?.unsupported === true
  const request = !unsupported && snapshot.phase === "ready" && item?.status === "unresolved" ? item.request : undefined
  const label = request?.kind === "approval" ? request.command : request?.questions[0]?.prompt
  // n10 V5: an MCP server's form or link reads, to the line above it, as the agent asking (a question).
  const askKind = request?.kind === "elicitation" ? "question" : request?.kind
  useEffect(() => {
    if (label && sessionScope === notificationSessionScope()) input.onLabelChange?.(label, askKind)
  }, [label, askKind, input.onLabelChange, sessionScope])
  const occurrenceMatches = !!request && !!item && item.requestEventRef === "native-request:" + request.runId + ":" + item.requestRevision
    && !!label && label === input.cachedLabel
  const inlineApproval = occurrenceMatches && request?.kind === "approval" && isApprovalScope(request.scope) && isApprovalId(request.approvalId) && request.complete && request.risk === "benign"
    && !!request.command && utf8.encode(request.command).byteLength <= inlineCommand.value && !/[\r\n]/u.test(request.command)
  const question = request?.kind === "question" && occurrenceMatches && request.complete && request.questions.length === 1 ? request.questions[0] : undefined
  const choices = question && !question.multiSelect && question.options.length === 2 && question.prompt.length <= 160
    && question.options.every(option => readCodevalancheRecommendedOption(option.label).label.length <= 36) ? question.options : null
  const open = () => input.onOpenConversation({ workspaceId: input.workspaceId, conversationId: item?.conversationId ?? input.sourceConversationId,
    ...(item?.requestEventRef ? { requestEventRef: item.requestEventRef } : {}) })
  async function answer(decision: "allow" | "deny" | { questionId: string; optionId: string }) {
    const isCurrentSession = () => sessionScope !== null && sessionScope === notificationSessionScope()
    if (busy || !request || !item || !occurrenceMatches || !isCurrentSession()) return
    if (typeof decision === "string" ? !inlineApproval || (decision !== "allow" && decision !== "deny") : !choices) return
    const hadFocus = !!wrapper.current?.contains(document.activeElement)
    setBusy(true); setProblem(null); setAcknowledgement(null)
    const expected = { expectedRequestEventRef: item.requestEventRef, expectedRequestRevision: item.requestRevision }
    try {
      const approval = request.kind === "approval" && isApprovalScope(request.scope) && typeof decision === "string"
        ? await (decision === "deny" ? rejectCodevalancheAgentRunApproval : approveCodevalancheAgentRun)({
          runId: request.runId, approvalId: request.approvalId, scope: request.scope, ...expected })
        : null
      const response = approval ?? (request.kind === "question" && typeof decision === "object"
        ? await answerCodevalancheAgentUserQuestion({ runId: request.runId, requestId: request.requestId,
          answers: { [decision.questionId]: { selectedOptionIds: [decision.optionId] } }, ...expected }) : null)
      if (!isCurrentSession()) return
      if (!response?.ok) setProblem(isDecisionTimeout({ code: response?.error }) ? "unconfirmed" : "failed")
      else if (response.delivered === false) {
        if (response.resumed === true && response.nextRunId) setAcknowledgement("continued")
        else setProblem("failed")
      } else setAcknowledgement("sent")
    } catch (error) {
      if (isCurrentSession()) {
        setProblem(isDecisionTimeout(error) ? "unconfirmed" : "failed")
      }
    } finally {
      if (isCurrentSession()) await store?.refresh()
      if (isCurrentSession()) {
        setBusy(false)
        // The answered buttons go away: keep keyboard focus on this block instead of letting it fall to <body>.
        const active = document.activeElement
        if (hadFocus && (!active || active === document.body || wrapper.current?.contains(active))) wrapper.current?.focus()
      }
    }
  }
  const buttonClass = "h-auto min-h-8 whitespace-normal px-2 text-platform-caption"
  const done = acknowledgement !== null && !request && !unsupported
  const unconfirmed = problem === "unconfirmed"
  const hasFailure = problem === "failed" || unavailable
  // Answered here, it went to that agent (SPEC-SINCRONIZARE S4): "Sent to <agent>", its live pill; "Answered" when its name is unknown.
  const agentTitle = coordinator?.overview?.tasks?.find(task => task.conversationId === input.sourceConversationId)?.title
  const [sentBefore, ...sentRest] = t("studio.coordinator.sentTo", { agent: SENT_SLOT }).split(SENT_SLOT)
  const sentLabel = agentTitle ? <span data-testid="coordinator-attention-sent"><bdi>{sentBefore}</bdi>
    <CodevalancheStudioProjectsAgentMention conversationId={input.sourceConversationId}>{agentTitle}</CodevalancheStudioProjectsAgentMention>
    <bdi>{sentRest.join("")}</bdi></span> : t("studio.projects.attention.answered")
  const doneLabel = acknowledgement === "continued" ? t("studio.runFlow.continuedAfterAnswer") : sentLabel
  return <div ref={wrapper} tabIndex={-1} data-testid="coordinator-attention" aria-busy={busy} className="min-w-0 outline-none"
    onPointerEnter={() => setHovered(true)} onPointerLeave={() => setHovered(false)} onFocusCapture={() => setFocused(true)}
    onBlurCapture={event => { if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setFocused(false) }}
    onKeyDown={event => { if ((event.key === "Enter" || event.key === " ") && !event.ctrlKey && !event.metaKey && !event.altKey) event.stopPropagation() }}>
    <div className="flex min-w-0 flex-wrap justify-end gap-1">
      {unsupported ? <span role="status">{translateCodevalancheSettings("settings.voice.status.notSupported")}</span>
        : inlineApproval ? <>
        <Button type="button" size="sm" variant="ghost" className={buttonClass} disabled={busy}
          onClick={event => { event.stopPropagation(); void answer("deny") }}>{t("studio.coordinator.deny")}</Button>
        <Button type="button" size="sm" variant="outline" className={buttonClass} disabled={busy}
          onClick={event => { event.stopPropagation(); void answer("allow") }}>{t("studio.coordinator.allow")}</Button>
      </> : choices ? choices.map(option => <Button key={option.id} type="button" size="sm" variant="outline" className={buttonClass}
        disabled={busy} title={option.description ?? readCodevalancheRecommendedOption(option.label).label}
        onClick={event => { event.stopPropagation(); void answer({ questionId: question!.id, optionId: option.id }) }}><CodevalancheRecommendedOptionLabel label={option.label} /></Button>)
        : item && item.status !== "unresolved" && snapshot.phase === "ready" ? null
          : <Button type="button" size="sm" variant="outline" className={buttonClass}
            onClick={event => { event.stopPropagation(); open() }}>{t(request?.kind === "question" || request?.kind === "elicitation" ? "studio.coordinator.reply" : "studio.coordinator.review")}</Button>}
    </div>
    <p role="status" className={hasFailure || done || unconfirmed ? "mt-1 text-platform-caption text-[var(--cv-fg-muted)]" : undefined}>{unconfirmed ? t("studio.composer.steer.unconfirmed") : hasFailure ? t("studio.coordinator.unavailable") : done ? doneLabel : null}</p>
  </div>
}
