'use client'
import { X } from '@/components/ui/icons'
import { useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'
import { studioTaskIntakeCopy } from '@/lib/localization/codevalancheStudioTaskIntakeCopy'
import { buildStudioConversationHref } from './codevalancheStudioConversationData.ts'
import { taskPreview } from './taskIntake.ts'
import { useCodevalancheStudioLocalization } from '@/lib/localization/codevalancheStudioLocalization'
import type { GithubTaskTarget } from '@/lib/codevalanche/workspace/git/githubTaskInput.ts'
import type { GithubTaskImport } from '@/lib/codevalanche/workspace/git/githubTask.ts'
import { githubTaskCompletedSource } from './githubTaskComposerModel.ts'
import { readGithubTaskPosted } from './githubTaskReplies.ts'
import { requestCodevalancheRoute } from "@/lib/client-runtime/codevalancheRouteRequest"
import { codevalancheRoutePath } from "../../../lib/generated/contracts/workspace-routes/index.ts"

type Props = {
  onRefresh?: (url: string) => void
  project?: string; existing?: string
  workspaceId: string | null; task: GithubTaskImport | null; reading: boolean; notice: string | null; onRemove: () => void
  completedRun: { id: string; status: string; prompt?: string; githubTaskSource?: GithubTaskTarget; summary: string } | null
}
export function CodevalancheGithubTaskCard({ workspaceId, task, reading, notice, onRemove, completedRun, project, existing, onRefresh }: Props) {
  const { t, translator } = useCodevalancheStudioLocalization()
  const copy = studioTaskIntakeCopy(translator.locale)
  const source = reading || notice ? null : githubTaskCompletedSource(completedRun)
  const [draft, setDraft] = useState<string | null>(null)
  const [status, setStatus] = useState<'idle' | 'posting' | 'posted' | 'unknown'>('idle')
  const posting = useRef(false)
  async function post() {
    if (task || existing || !workspaceId || !source || !draft?.trim() || posting.current) return
    posting.current = true; setStatus('posting')
    try {
      const response = await requestCodevalancheRoute(codevalancheRoutePath("/api/codevalanche/workspaces/:param/github-task", workspaceId), {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'comment', input: source.url, body: draft, confirmed: true }),
      })
      const posted = readGithubTaskPosted(await response.json()) && response.ok
      setStatus(posted ? 'posted' : 'unknown')
      if (posted) setDraft(null)
    } catch { setStatus('unknown') }
    finally { posting.current = false }
  }
  if (existing && workspaceId) return <div className="flex items-center gap-2 text-platform-caption">
    <a className="underline" href={buildStudioConversationHref(workspaceId, existing)}>{copy.existing}</a>
    <Button type="button" variant="ghost" size="sm" onClick={onRemove}>{t('studio.core.cancel')}</Button>
  </div>
  const shownSource = task?.target ?? source
  const remove = task?.target.kind === 'pr' ? t('studio.githubTask.remove') : copy.remove
  if (!reading && !notice && !shownSource) return null
  return <div className="space-y-1 text-platform-caption text-[var(--cv-fg-secondary)]" data-testid="github-task-card">
    {reading || notice ? <p role="status">{notice ?? t('studio.githubTask.reading')}</p> : null}
    {shownSource ? <div className="flex min-w-0 items-center gap-2 rounded-md border border-[var(--cv-border-subtle)] px-2 py-1" data-testid="github-task-source">
      <span className="shrink-0">{t('studio.githubTask.external')}</span>
      <a dir="auto" className="min-w-0 flex-1 truncate underline" href={shownSource.url} target="_blank" rel="noreferrer">{shownSource.kind === 'issue' ? `${shownSource.repository} #${shownSource.number}` : task?.title ?? `${shownSource.repository} #${shownSource.number}`}</a>
      {task ? <Button type="button" variant="ghost" size="icon-sm" aria-label={remove} title={remove} onClick={onRemove}><X aria-hidden="true" className="size-[var(--cv-icon)]" /></Button> : null}
    </div> : null}
    {task && task.target.kind !== 'pr' ? <>
      <div dir="auto" className="max-h-32 overflow-auto whitespace-pre-wrap break-words px-2">{taskPreview(task)}</div>
      <p><strong>{project}</strong> · {copy.review}</p>
    </> : null}
    {onRefresh && shownSource?.kind === 'issue' && !reading && draft === null ? <Button type="button" variant="ghost" size="sm"
      onClick={() => onRefresh(shownSource.url)}>{t('studio.core.refresh')}</Button> : null}
    {task?.truncated ? <p role="status">{t('studio.githubTask.truncated')}</p> : null}
    {task?.unavailableFiles.length ? <p role="status">{t('studio.githubTask.filesUnavailable')}</p> : null}
    {source && workspaceId && !task && status === 'idle' && draft === null ? <Button type="button" variant="ghost" size="sm" onClick={() => setDraft(completedRun!.summary.slice(0, 20_000))}>{t('studio.githubTask.comment')}</Button> : null}
    {source && !task && draft !== null && status !== 'posted' ? <div className="space-y-1">
      <p>{t('studio.githubTask.review')}</p>
      <Textarea data-github-comment="true" readOnly={status !== 'idle'} dir="auto" aria-label={t('studio.githubTask.review')} value={draft} maxLength={20_000} onChange={event => setDraft(event.target.value)} />
      {status === 'idle' ? <div className="flex gap-2">
        {draft.trim() ? <Button type="button" size="sm" onClick={() => void post()}>{t('studio.githubTask.confirm')}</Button> : null}
        <Button type="button" variant="ghost" size="sm" onClick={() => setDraft(null)}>{t('studio.core.cancel')}</Button>
      </div> : null}
    </div> : null}
    {source && !task && status !== 'idle' ? <p role="status">{t(`studio.githubTask.${status === 'unknown' ? 'commentFailed' : status}`)}</p> : null}
  </div>
}
