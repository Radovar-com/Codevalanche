import type { CodevalancheComposerExecutionContext } from '../../../lib/codevalanche/workspace/workspaceExecutionContext.ts'
import { isCodevalancheStudioModelHarnessExecutable, type CodevalancheChatModelOption } from './codevalancheStudioModelPickerCatalog.ts'
import { isCodevalancheDesktopRunnableLocalChatModel } from './containers/studioChatModelRouting.ts'
import type { CodevalancheStudioLocaleKey } from '../../../lib/localization/codevalancheStudioLocaleKeys.ts'
import { antigravityRestricted } from '../../../lib/ai/antigravityPolicy.ts'
import { readAgentHandoffMarker } from './agentHandoffMarker.ts'
import { CodevalancheStudioError } from './codevalancheStudioErrors.ts'

export type AgentHandoffEntry = { kind: string; body: string; changedPaths: readonly string[]; status: string }
export type AgentHandoffSource = { entries: AgentHandoffEntry[]; executionContext: CodevalancheComposerExecutionContext | null }
export type AgentHandoffPrepared = AgentHandoffSource & { target: CodevalancheChatModelOption }
export type AgentHandoffLaunch = { reviewedBody?: string; target: CodevalancheChatModelOption; summary: string; executionContext: CodevalancheComposerExecutionContext | null }

/**
 * f22 (21 Nov 2026): every agent that can run right now is a
 * handoff target, not only Codex and Claude Code. OpenCode, Antigravity,
 * Grok, Kimi, Pi and the rest receive the same reviewed summary as their
 * first message; whichever agent the conversation is on can hand off.
 * 23 Nov 2026 (Google's consumer terms, switch on): never TO Antigravity, since
 * the summary is context replayed from another model (`excludedConnectionIds`).
 */
export function listAgentHandoffTargets(options: readonly CodevalancheChatModelOption[], current: CodevalancheChatModelOption | null, excludedConnectionIds: ReadonlySet<string> = new Set()) {
  if (!current?.modelChoice?.harnessId) return []
  const group = (option: CodevalancheChatModelOption | null) => option?.isLocalOfflineCapable ? 'local' : option?.modelChoice?.harnessId
  return options.filter(option => group(option) !== group(current)
    && Boolean(option.modelChoice?.harnessId)
    && (!option.isLocalOfflineCapable || (option.isLocalCodingEnabled !== false && isCodevalancheDesktopRunnableLocalChatModel(option, option.id)))
    && option.providerStatus === 'ready' && !option.storedOnly && !option.isStaticPlaceholder
    && option.localLaunch !== 'not_admitted' && !option.harnessBindingUnavailable
    && isCodevalancheStudioModelHarnessExecutable(option)
    && !excludedConnectionIds.has(option.modelChoice?.connectionId ?? ''))
}

/** The connections a handoff may not go to: Antigravity's, while the consumer-terms switch is on. */
export function agentHandoffExcludedConnectionIds(entries: readonly { connectionId: string; externalAgent?: { agentId?: string | null } | null }[] | null | undefined): ReadonlySet<string> {
  return new Set((entries ?? []).filter(entry => antigravityRestricted(entry.externalAgent?.agentId)).map(entry => entry.connectionId))
}

// Keep the existing request allowance and the complete list of safe file paths.
// Under pressure preserve both ends, then short corrections before long excerpts.
const excerptLimit = 2400
const requestBudget = 5 * excerptLimit + 4 * 2

function excerpt(text: string, limit: number, keepTail = false) {
  if (text.length <= limit) return text
  const tail = keepTail ? Math.floor(limit / 2) : 0
  return text.slice(0, limit - tail - 1).replace(/[\uD800-\uDBFF]$/, '') + '…'
    + (tail ? text.slice(-tail).replace(/^[\uDC00-\uDFFF]/, '') : '')
}

function requestPreview(users: readonly number[], entries: readonly AgentHandoffEntry[], included: Map<number,string>, budget: number) {
  const size = users.reduce((total, i) => total + entries[i]!.body.length + 2, -2)
  if (size <= budget) {
    for (const i of users) included.set(i, entries[i]!.body)
    return false
  }
  let remaining = budget + 2
  const take = (i: number, limit: number, tail = false) => {
    const text = excerpt(entries[i]!.body, limit, tail)
    if (text.length + 2 > remaining) return
    included.set(i,text)
    remaining -= text.length + 2
  }
  take(users[0]!, excerptLimit, users.length === 1)
  if (users.length > 1) take(users.at(-1)!, excerptLimit, true)
  const middle = users.slice(1,-1).reverse()
  const share = Math.min(excerptLimit, Math.max(128, Math.floor(remaining / Math.max(1,middle.length)) - 2))
  for (const i of middle) if (entries[i]!.body.length <= share) take(i, share)
  for (const i of middle) if (!included.has(i)) take(i, share, true)
  return true
}

/** Only messages after the last reviewed boundary are new instructions. Keep
 * all source rows available to the reviewer, including earlier decisions. */
export function buildAgentHandoffSummary(entries: readonly AgentHandoffEntry[], t: (key: CodevalancheStudioLocaleKey) => string): string {
  const included = new Map<number,string>()
  let previous = -1, shortened = 0
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i]!
    const handoff = entry.kind === 'user' && readAgentHandoffMarker(entry.body)
    if (handoff && handoff.rest.trim()) {
      if (handoff.rest.length > excerptLimit) shortened++
      previous = i
      included.set(i, excerpt(handoff.rest, excerptLimit, true))
      break
    }
  }
  const users: number[] = [], agents: number[] = [], errors: number[] = []
  for (let i = previous + 1; i < entries.length; i++) {
    const entry = entries[i]!
    if (entry.kind === 'user') users.push(i)
    else if (entry.status === 'blocked') errors.push(i)
    else if (entry.kind === 'agent') agents.push(i)
  }
  const previousCost = previous < 0 ? 0 : included.get(previous)!.length + 2
  const partial = requestPreview(users, entries, included, requestBudget - previousCost)
  const latest = Math.max(agents.at(-1) ?? -1,errors.at(-1) ?? -1)
  const cite = (i: number) => {
    const entry = entries[i]!
    const body = excerpt(entry.body,excerptLimit,true)
    included.set(i,body)
    const status = entry.status === 'blocked' ? t('studio.core.goalStatusBlocked')
      : entry.status === 'warning' ? t('studio.steps.warning') : ''
    return [`#${i + 1}`, status, body].filter(Boolean).join(' · ')
  }
  const parts: string[] = []
  if (latest >= 0) parts.push(t('studio.handoff.evidence'),cite(latest))
  parts.push(t('studio.handoff.remaining'),t('studio.handoff.reviewRemaining'))
  if (previous >= 0) parts.push(t('studio.handoff.previous'),`#${previous + 1} · ${included.get(previous)}`)
  if (users.length) {
    parts.push(t('studio.handoff.requested'))
    if (partial) parts.push(t('studio.handoff.partialRequests'))
    parts.push(users.filter(i=>included.has(i)).map(i=>included.get(i)).join('\n\n'))
  }
  if (latest < 0) parts.push(t('studio.handoff.noUpdate'))
  const updates = agents.slice(-5).filter(i=>i !== latest)
  if (updates.length) parts.push(t('studio.handoff.completed'), ...updates.map(cite))
  const blocked = errors.slice(-3).filter(i=>i !== latest)
  if (blocked.length) parts.push(t('studio.handoff.errors'), ...blocked.map(cite))
  const paths = new Set<string>()
  let unsafe = 0
  for (const [i,entry] of entries.entries()) {
    if (included.has(i) && included.get(i) !== entry.body && i !== previous) shortened++
    for (const p of entry.changedPaths) {
      if (p && !/^(?:[\\/]|[A-Za-z]:)/u.test(p) && !p.split(/[\\/]/u).includes('..')) paths.add(p)
      else unsafe++
    }
  }
  parts.push(t('studio.handoff.files'),Array.from(paths).join('\n') || t('studio.handoff.noFiles'))
  const omitted = entries.length - included.size
  const notice: string[] = []
  if (omitted) notice.push(`${t('studio.handoff.omitted')} · ${omitted}`)
  if (shortened) notice.push(`${t('studio.handoff.shortened')} · ${shortened}`)
  if (unsafe) notice.push(`${t('studio.handoff.hiddenPaths')} · ${unsafe}`)
  if (notice.length) parts.unshift(notice.join('\n'))
  return parts.join('\n\n')
}

/** Single-flight preparation and one-shot confirmation, fenced to the owning conversation. */
export function createAgentHandoffController(ports: {
  isCurrent: () => boolean; isBusy: () => boolean; hasUnsaved: () => boolean; hasDraft?: () => boolean
  stop: () => Promise<unknown>; wait: () => Promise<void>; stopAttempts?: number
  readSource: () => Promise<AgentHandoffSource>; start: (launch: AgentHandoffLaunch, validate: () => Promise<void>) => Promise<boolean>
}) {
  let preparing = false
  let prepared: AgentHandoffPrepared | null = null
  const guard = () => {
    if (!ports.isCurrent()) throw new CodevalancheStudioError('studio.handoff.changed')
    if (ports.hasUnsaved()) throw new CodevalancheStudioError('studio.handoff.unsaved')
    if (ports.hasDraft?.()) throw new CodevalancheStudioError('studio.handoff.draft')
  }
  return {
    discard() { prepared = null },
    async prepare(target: CodevalancheChatModelOption) {
      if (preparing) throw new CodevalancheStudioError('studio.handoff.busy')
      guard(); preparing = true; prepared = null
      try {
        if (ports.isBusy()) await ports.stop()
        for (let i = 0; ports.isBusy() && i < (ports.stopAttempts ?? 120); i++) {
          guard(); await ports.wait()
        }
        guard()
        if (ports.isBusy()) throw new CodevalancheStudioError('studio.handoff.stopUnconfirmed')
        const source = await ports.readSource()
        guard()
        if (ports.isBusy()) throw new CodevalancheStudioError('studio.handoff.changed')
        prepared = { ...source, target }
        return prepared
      } finally { preparing = false }
    },
    async confirm(value: AgentHandoffPrepared, summary: string, reviewedBody?: string) {
      if (prepared !== value || preparing) return false
      guard()
      if (ports.isBusy()) throw new CodevalancheStudioError('studio.handoff.changed')
      if (!summary.trim()) return false
      prepared = null
      const validate = async () => {
        guard()
        const current = await ports.readSource()
        guard()
        if (ports.isBusy() || JSON.stringify({entries:value.entries,executionContext:value.executionContext}) !== JSON.stringify(current)) throw new CodevalancheStudioError('studio.handoff.changed')
      }
      await validate()
      return ports.start({ target: value.target, summary: summary.trim(), reviewedBody, executionContext: value.executionContext }, validate)
    },
  }
}

// A textarea displays CRLF and CR as LF. Keep its exact reviewed text in both destinations.
export function buildAgentHandoffBody(marker: string, summary: string) {
  return (marker + '\n\n' + summary.trim()).replace(/\r\n?/g, '\n')
}

export function buildAgentHandoffDraft(input: AgentHandoffLaunch & { id: string; conversationId: string; createdAt: string; marker: string; nativePermission: import('../../../lib/ai/codevalancheNativePermission.ts').CodevalancheNativePermission }): import('../_state/studioReducer.ts').StudioChatPromptDraft {
  const body = buildAgentHandoffBody(input.marker, input.summary)
  return {id:input.id,conversationId:input.conversationId,createdAt:input.createdAt,body,displayBody:body,
    modelId:input.target.id,modelChoice:input.target.modelChoice,nativePermission:input.nativePermission,reasoningEffort:null,mode:'write',attachments:[],
    ...(input.executionContext ? {executionContext:input.executionContext} : {})}
}
