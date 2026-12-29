'use client'
import { useEffect, useId, useRef, useState } from 'react'
import { CodevalancheStudioError, isCodevalancheStudioError } from './codevalancheStudioErrors.ts'
import { ArrowRight, ArrowLeftRight } from '@/components/ui/icons'
import { Button } from '@/components/ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Textarea } from '@/components/ui/textarea'
import { useCodevalancheStudioLocalization } from '@/lib/localization/codevalancheStudioLocalization'
import type { CodevalancheStudioLocaleKey } from '@/lib/localization/codevalancheStudioLocaleKeys'
import { buildAgentHandoffSummary, createAgentHandoffController, listAgentHandoffTargets, type AgentHandoffLaunch, type AgentHandoffPrepared } from './agentHandoff'
import { AgentHandoffSources } from './AgentHandoffSources'
import { hasAgentHandoffDirtyEditors } from './agentHandoffDirtyEditors'
import type { CodevalancheChatModelOption } from './codevalancheStudioModelPickerCatalog'
import { mayLeaveStudioConversation } from './codevalancheStudioLeaveConversation.ts'
import { ProviderIcon } from './ProviderIcon'
import { requestCodevalancheRoute } from "@/lib/client-runtime/codevalancheRouteRequest"
import { handoffSuccessStatus, readArchiveHandoff } from "../../../lib/generated/contracts/workspace-routes/studio-archive.ts"
import { codevalancheRoutePath } from "@/lib/generated/contracts/workspace-routes/index.ts"

export type AgentHandoffMode = 'this-thread' | 'new-thread'

export type CodevalancheAgentHandoffProps = {
  workspaceId: string; conversationId: string; current: CodevalancheChatModelOption | null
  options: readonly CodevalancheChatModelOption[]; isCurrent: () => boolean; isBusy: () => boolean
  hasDraft: () => boolean; stop: () => Promise<unknown>; start: (launch: AgentHandoffLaunch, validate: () => Promise<void>) => Promise<boolean>
  preview: (target: CodevalancheChatModelOption, summary: string, newThread: boolean) => string
  /** Absent: the menu offers only "Continue in this thread". */
  startInNewThread?: (launch: AgentHandoffLaunch, validate: () => Promise<void>) => Promise<boolean>
  /** Connections that are never a target (Antigravity under Google's consumer terms). */
  excludedConnectionIds?: ReadonlySet<string>
}

const handoffRefusalKeys: readonly string[] = [
  'studio.handoff.changed', 'studio.handoff.unsaved', 'studio.handoff.stopUnconfirmed',
  'studio.handoff.historyFailed', 'studio.handoff.busy', 'studio.handoff.unavailable', 'studio.handoff.draft',
]

function handoffRefusalKey(cause: unknown): CodevalancheStudioLocaleKey | null {
  const key = isCodevalancheStudioError(cause) ? cause.code : cause instanceof Error ? cause.message : ''
  return handoffRefusalKeys.includes(key) ? key as CodevalancheStudioLocaleKey : null
}

/** One menu row: the provider's real mark, the model, nothing invented (owner, 8 Nov 2026). */
function HandoffTargetLabel({ option }: { option: CodevalancheChatModelOption }) {
  return <><ProviderIcon provider={option.modelChoice?.driverId} className="size-[var(--cv-icon)] shrink-0" /><span className="min-w-0 flex-1 truncate">{option.label}</span></>
}
export function CodevalancheAgentHandoff(props: CodevalancheAgentHandoffProps) {
  const {t} = useCodevalancheStudioLocalization()
  const summaryId = useId()
  const latest = useRef(props); latest.current = props
  const mounted = useRef(true)
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  const [open, setOpen] = useState(false)
  const [mode, setMode] = useState<AgentHandoffMode>('this-thread')
  const modeRef = useRef<AgentHandoffMode>('this-thread')
  const [busy, setBusy] = useState(false)
  const [prepared, setPrepared] = useState<AgentHandoffPrepared | null>(null)
  const [summary, setSummary] = useState('')
  const confirmedId = useId()
  const [confirmed, setConfirmed] = useState('')
  const [sources, setSources] = useState(false)
  const [preview, setPreview] = useState<string | null>(null)
  const reviewed = [confirmed.trim() && t('studio.handoff.confirmed'), confirmed.trim(), summary.trim()].filter(Boolean).join('\n\n')
  const [confirmationAvailable, setConfirmationAvailable] = useState(false)
  const [error, setError] = useState<CodevalancheStudioLocaleKey | null>(null)
  const controller = useRef<ReturnType<typeof createAgentHandoffController> | null>(null)
  const requireTarget = (target: CodevalancheChatModelOption) => {
    const current = latest.current
    const available = listAgentHandoffTargets(current.options, current.current, current.excludedConnectionIds)
      .some(option => option.id === target.id && JSON.stringify(option.modelChoice) === JSON.stringify(target.modelChoice))
    if (!available || (modeRef.current === 'new-thread' && !current.startInNewThread)) {
      throw new CodevalancheStudioError('studio.handoff.unavailable')
    }
  }
  if (!controller.current) controller.current = createAgentHandoffController({
    isCurrent: () => mounted.current && latest.current.isCurrent(),
    isBusy: () => latest.current.isBusy(),
    hasUnsaved: () => hasAgentHandoffDirtyEditors(latest.current.workspaceId, typeof window === 'undefined' ? undefined : window.localStorage, latest.current.conversationId),
    hasDraft: () => latest.current.hasDraft(),
    stop: () => latest.current.stop(),
    wait: () => new Promise(resolve => setTimeout(resolve, 250)),
    readSource: async () => {
      const p = latest.current
      try {
        const path = codevalancheRoutePath('/api/codevalanche/workspaces/:param/conversations/:param/handoff', p.workspaceId, p.conversationId)
        const response = await requestCodevalancheRoute(path, { method: 'GET', cache: 'no-store' })
        const answer = readArchiveHandoff(response.ok && (response.status === undefined || response.status === handoffSuccessStatus), await response.json())
        if (!answer.ok) throw new CodevalancheStudioError(answer.error ?? 'studio.handoff.historyFailed')
        return answer.source
      } catch (cause) {
        if (handoffRefusalKey(cause)) throw cause
        throw new CodevalancheStudioError('studio.handoff.historyFailed')
      }
    },
    start: (launch, validate) => {
      requireTarget(launch.target)
      const recheck = async () => { await validate(); requireTarget(launch.target) }
      return modeRef.current === 'new-thread'
        ? latest.current.startInNewThread!(launch, recheck) : latest.current.start(launch, recheck)
    },
  })
  const targets = listAgentHandoffTargets(props.options, props.current, props.excludedConnectionIds)
  const reportError = (cause: unknown) => setError(handoffRefusalKey(cause) ?? 'studio.handoff.startFailed')
  const choose = (target: CodevalancheChatModelOption, nextMode: AgentHandoffMode) => {
    // Asked before the review window opens: it would cover the question.
    if (busy || (nextMode === 'new-thread' && !mayLeaveStudioConversation())) return
    if (prepared && (prepared.target.id !== target.id || modeRef.current !== nextMode)) { controller.current!.discard(); setPrepared(null); setSummary('') }
    setSources(false);setPreview(null);setConfirmed('');setConfirmationAvailable(false)
    modeRef.current = nextMode; setMode(nextMode); setError(null); setOpen(true)
    void prepare(target)
  }
  const prepare = async (target: CodevalancheChatModelOption) => {
    if (busy) return
    setBusy(true);setError(null)
    try {
      if (latest.current.hasDraft()) throw new CodevalancheStudioError('studio.handoff.draft')
      const next = await controller.current!.prepare(target)
      if (!mounted.current) return
      setPrepared(next);setConfirmationAvailable(true)
      if (!prepared || JSON.stringify({entries:prepared.entries,executionContext:prepared.executionContext}) !== JSON.stringify({entries:next.entries,executionContext:next.executionContext})) setSummary(buildAgentHandoffSummary(next.entries,t))
    } catch (cause) { if (mounted.current) reportError(cause) }
    finally { if (mounted.current) setBusy(false) }
  }
  const confirm = async () => {
    if (!prepared || busy || !confirmationAvailable || !reviewed || preview === null) return
    setConfirmationAvailable(false)
    setBusy(true);setError(null)
    try {
      if (latest.current.hasDraft()) throw new CodevalancheStudioError('studio.handoff.draft')
      requireTarget(prepared.target)
      if (!await controller.current!.confirm(prepared,reviewed,preview)) throw new CodevalancheStudioError('studio.handoff.startFailed')
      if (mounted.current) {setOpen(false);setPrepared(null);setSummary('');setConfirmed('');setPreview(null)}
    } catch(cause) {if(mounted.current)reportError(cause)}
    finally {if(mounted.current)setBusy(false)}
  }
  const close = () => {
    if (busy) return
    controller.current!.discard();setOpen(false);setPrepared(null);setSummary('');setConfirmed('');setPreview(null);setError(null)
  }
  if (!targets.length && !open) return null
  const newThread = Boolean(props.startInNewThread)
  const context = prepared?.executionContext
  const environment = context?.environment
  const folders = [...(context?.additionalFolderPaths ?? []), ...(environment?.kind === 'existing-worktree'
    ? [environment.path] : environment ? [environment.startPoint + ' → ' + environment.branch] : [])]
  return <>
    {targets.length > 0 && <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="native" size="unstyled" type="button" aria-label={t('studio.handoff.action')} title={t('studio.handoff.action')}
          className="grid size-[var(--cv-control-md)] place-items-center rounded-md border border-transparent text-[var(--codevalanche-neutral-600)] transition-colors ui-hover-surface hover:text-[var(--codevalanche-neutral-950)] data-[state=open]:border-[var(--cv-border-subtle)] data-[state=open]:bg-[var(--cv-surface-hover)] data-[state=open]:text-[var(--codevalanche-neutral-950)]">
          <ArrowLeftRight aria-hidden className="size-[var(--cv-icon)]" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" side="bottom" collisionPadding={8} className="w-72 max-w-[calc(100vw-1rem)] p-1" data-testid="studio-handoff-menu">
        <DropdownMenuGroup>
          <DropdownMenuLabel className="text-platform-caption font-medium normal-case tracking-normal">{t('studio.handoff.thisThread')}</DropdownMenuLabel>
          {targets.map(target => <DropdownMenuItem key={`this:${target.id}`} onSelect={() => choose(target, 'this-thread')}><HandoffTargetLabel option={target} /></DropdownMenuItem>)}
        </DropdownMenuGroup>
        {newThread ? <>
          <DropdownMenuSeparator />
          <DropdownMenuGroup>
            <DropdownMenuLabel className="text-platform-caption font-medium normal-case tracking-normal">{t('studio.handoff.newThread')}</DropdownMenuLabel>
            {targets.map(target => <DropdownMenuItem key={`new:${target.id}`} onSelect={() => choose(target, 'new-thread')}><HandoffTargetLabel option={target} /></DropdownMenuItem>)}
          </DropdownMenuGroup>
        </> : null}
      </DropdownMenuContent>
    </DropdownMenu>}
    <Dialog open={open} onOpenChange={value=>{if(!value)close();else setOpen(true)}}>
      <DialogContent closeLabel={t('studio.handoff.cancel')} showCloseButton={!busy} className="max-h-[calc(100dvh-3rem)] grid-cols-[minmax(0,1fr)] gap-3 overflow-y-auto sm:max-w-2xl">
        <DialogHeader><DialogTitle>{t('studio.handoff.review')}</DialogTitle><DialogDescription>{t(mode === 'new-thread' ? 'studio.handoff.newThreadDetail' : 'studio.handoff.detail')}</DialogDescription></DialogHeader>
        {busy ? <p role="status">{t('studio.handoff.busy')}</p> : <>
          {prepared && <>
            <p className="flex min-w-0 items-center gap-2 text-sm font-medium" dir="auto">
              <ProviderIcon provider={props.current?.modelChoice?.driverId} className="size-[var(--cv-icon)] shrink-0" /><span className="truncate">{props.current?.label ?? ''}</span>
              <ArrowRight size="sm" className="text-[var(--cv-fg-muted)] rtl:-scale-x-100" />
              <ProviderIcon provider={prepared.target.modelChoice?.driverId} className="size-[var(--cv-icon)] shrink-0" /><span className="truncate">{prepared.target.label}</span>
            </p>
            {sources ? <AgentHandoffSources entries={prepared.entries} onConfirm={quote=>{
              setConfirmed(text=>[text.trim(),quote].filter(Boolean).join('\n'))
              setSources(false)
            }} /> : preview !== null ? <>
              <label className="text-sm font-medium" htmlFor={summaryId}>{t('studio.handoff.preview')}</label>
              <Textarea id={summaryId} key="preview" autoFocus readOnly dir="auto" className="h-[36dvh] resize-none" value={preview} />
              {mode === 'this-thread' && <p className="text-sm text-[var(--cv-fg-muted)]">{t('studio.handoff.threadHistory')}</p>}
              {folders.length > 0 && <div className="text-sm">
                <p className="font-medium">{t('studio.handoff.folders')}</p>
                <p dir="auto" className="max-h-24 overflow-auto whitespace-pre-wrap [overflow-wrap:anywhere]">{folders.join('\n')}</p>
              </div>}
            </> : <>
              <div className="flex flex-wrap items-center justify-between gap-1">
                <label className="text-sm font-medium" htmlFor={confirmedId}>{t('studio.handoff.confirmed')}</label>
                {prepared.entries.length > 0 && <Button variant="outline" size="sm" onClick={()=>setSources(true)}>{t('studio.activity.sources')}</Button>}
              </div>
              <Textarea id={confirmedId} dir="auto" className="h-16 resize-y" value={confirmed} onChange={event=>setConfirmed(event.target.value)} />
              <label className="text-sm font-medium" htmlFor={summaryId}>{t('studio.handoff.summary')}</label>
              <Textarea id={summaryId} dir="auto" className="h-[30dvh] resize-y" value={summary} onChange={event=>setSummary(event.target.value)} />
            </>}
          </>}
          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="ghost" onClick={close}>{t('studio.handoff.cancel')}</Button>
            {(sources || preview !== null) && <Button variant="outline" onClick={()=>{setSources(false);setPreview(null)}}>{t('studio.remaining.edit')}</Button>}
            {prepared && !sources && confirmationAvailable && targets.some(target=>target.id===prepared.target.id) && reviewed &&
              (preview === null
                ? <Button key="review" className="h-auto min-h-8 max-w-full whitespace-normal" onClick={()=>setPreview(props.preview(prepared.target,reviewed,mode === 'new-thread'))}>{t('studio.handoff.preview')}</Button>
                : <Button key="confirm" className="h-auto min-h-8 max-w-full whitespace-normal" onClick={()=>void confirm()}>{t(mode === 'new-thread' ? 'studio.handoff.openNewThread' : 'studio.handoff.start')}</Button>)}
          </div>
        </>}
        {error && <p role="alert" className="text-sm text-[var(--cv-danger)]">{t(error)}</p>}
      </DialogContent>
    </Dialog>
  </>
}
