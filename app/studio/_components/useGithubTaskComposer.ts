'use client'
import { CODEVALANCHE_ROUTE_NETWORK_READ_TIMEOUT_MS, requestCodevalancheRoute } from "../../../lib/client-runtime/codevalancheRouteRequest.ts"
import { useEffect, useRef, useState, type ClipboardEvent, type KeyboardEvent } from 'react'
import { translateCodevalancheStudio as t, useCodevalancheStudioLocalization } from '@/lib/localization/codevalancheStudioLocalization'
import { studioTaskIntakeCopy } from '@/lib/localization/codevalancheStudioTaskIntakeCopy'
import { taskIntakeDuplicateCopy } from '@/lib/localization/taskIntakeDuplicateCopy'
import { admitTaskSource, checkTaskBinding, matchesIssueRequest, taskSourceKey } from './taskIntake.ts'
import { parseGithubTaskInput } from '@/lib/codevalanche/workspace/git/githubTaskInput.ts'
import type { GithubTaskImport } from '@/lib/codevalanche/workspace/git/githubTask.ts'
import { isCodevalancheStudioIssueImportCommand } from './codevalancheStudioSlashCommands.ts'
import { resolveCodevalancheStudioGithubRecovery } from './codevalancheStudioGitPullRequestsModel.ts'
import { githubTaskDraftStorageKey, readGithubTaskDraft, writeGithubTaskDraft, type GithubTaskDraftSubject } from './githubTaskDraftStorage.ts'
import { githubTaskImportReplacesDraft } from './githubTaskComposerModel.ts'
import { isCodevalancheKeyboardCompositionActive } from '@/lib/ui/keyboard-surface-context.ts'
import { codevalancheRoutePath } from "../../../lib/generated/contracts/workspace-routes/index.ts"

type Input = { restricted?: boolean; subject?: GithubTaskDraftSubject; workspaceId: string | null; conversationId: string; prompt: string; currentPrompt: () => string; onChange: (value: string) => void }
export function useGithubTaskComposer(input: Input) {
  const { locale } = useCodevalancheStudioLocalization().translator
  const copy = studioTaskIntakeCopy(locale)
  const owner = JSON.stringify([input.subject?.tenantId, input.subject?.userId, input.workspaceId, input.conversationId])
  const latest = useRef(input); latest.current = input
  const ownerRef = useRef(owner); ownerRef.current = owner
  const request = useRef<AbortController | null>(null)
  const [state, setState] = useState<{ owner: string; existing?: string; replacing?: string; duplicateDraft?: string; task?: GithubTaskImport; notice?: string; reading?: boolean } | null>(null)
  const active = state?.owner === owner ? state : null
  const preview = useRef(active?.task); preview.current = active?.task
  const storageKey = githubTaskDraftStorageKey(input.subject, input.workspaceId, input.conversationId)
  useEffect(() => () => { request.current?.abort(); request.current = null }, [owner])
  useEffect(() => {
    if (!input.prompt.trim()) {
      setState(previous => previous?.owner === owner && !previous.reading && previous.task ? null : previous)
      return
    }
    if (active?.task) { writeGithubTaskDraft(storageKey, input.prompt, active.task); return }
    if (active?.reading || active?.existing || active?.notice) return
    const stored = readGithubTaskDraft(storageKey, input.currentPrompt())
    if (stored) setState({ owner, task: stored })
  }, [input.prompt, owner, storageKey, active?.task, active?.reading, active?.existing, active?.notice])
  function submitted(context: string | undefined, outcome: unknown) {
    if (outcome !== 'accepted' || !storageKey || !context) return
    if (ownerRef.current === owner && latest.current.currentPrompt().trim()) return
    try {
      const saved = JSON.parse(localStorage.getItem(storageKey) ?? 'null')
      if (saved?.task?.context === context) localStorage.removeItem(storageKey)
    } catch { /* Optional continuity. */ }
  }
  function remove() {
    request.current?.abort(); request.current = null
    if (active?.task && input.currentPrompt() === copy.instruction) input.onChange('')
    setState(null)
    try { if (storageKey) localStorage.removeItem(storageKey) } catch { /* Optional draft continuity. */ }
  }
  function blocked() {
    if (!active?.task || active.task.target.kind === 'pr' || !input.restricted) return false
    setState({ ...active, duplicateDraft: undefined, notice: copy.project })
    return true
  }
  async function send(run: (admitted?: (key: string) => void) => Promise<unknown>) {
    const task = active?.task
    if (!task || task.target.kind === 'pr') return run()
    const key = taskSourceKey(input.subject, input.workspaceId, task.target)
    const draft = input.currentPrompt()
    const prefix = input.workspaceId + ':'
    try {
      if (blocked()) return 'refused'
      if (!key || !navigator.locks) throw new Error()
      const report = { task, draft: draft.trim() === copy.instruction ? '' : draft, replacing: active.replacing }
      const result = await admitTaskSource(key, input.conversationId, report, bind => {
        if (ownerRef.current !== owner || preview.current !== task || latest.current.restricted
          || draft !== latest.current.currentPrompt()) return Promise.resolve('refused')
        return run(id => { if (id.startsWith(prefix)) bind(id.slice(prefix.length)) })
      })
      if (result.busy) throw new Error()
      if (result.duplicate || result.existing) {
        if (ownerRef.current === owner) setState(previous => previous?.task !== task ? previous : result.existing
          ? { owner, existing: result.existing } : { ...active, notice: undefined, duplicateDraft: draft })
        return 'refused'
      }
      return result.outcome
    } catch {
      if (ownerRef.current === owner && preview.current === task) {
        setState({ ...active, duplicateDraft: undefined, notice: t('studio.start.couldNotStartTask') })
      }
      return 'refused'
    }
  }
  function importInput(text: string, selection?: { start: number; end: number }): boolean {
    const github = parseGithubTaskInput(text)
    if (!github && !isCodevalancheStudioIssueImportCommand(text)) return false
    if (request.current) return true
    if (active?.existing) return true
    if (github?.kind !== 'pr' && (input.restricted || !input.workspaceId || !input.subject)) {
      setState({ owner, notice: copy.project })
      return true
    }
    if (!input.workspaceId) { setState({ owner, notice: t('studio.githubTask.noRepo') }); return true }
    const abort = new AbortController(); request.current = abort
    const captured = { owner, draft: input.currentPrompt() }
    const current = () => !abort.signal.aborted && githubTaskImportReplacesDraft({
      ...captured, currentOwner: ownerRef.current, currentDraft: latest.current.currentPrompt(),
    })
    async function lookup(target: GithubTaskImport['target']) {
      const key = taskSourceKey(input.subject, input.workspaceId, target)
      const binding = await checkTaskBinding(key, input.workspaceId!, input.conversationId, abort.signal)
      if (!current()) return
      if (latest.current.restricted) { setState({ owner, notice: copy.project }); return }
      if (binding.existing) { setState({ owner, existing: binding.existing }); return }
      return binding
    }
    setState({ owner, reading: true })
    void (async () => {
      try {
        const response = await requestCodevalancheRoute(codevalancheRoutePath("/api/codevalanche/workspaces/:param/github-task", input.workspaceId!), {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: abort.signal, timeoutMs: CODEVALANCHE_ROUTE_NETWORK_READ_TIMEOUT_MS,
          body: JSON.stringify({ action: 'read', input: text }),
        })
        const result = await response.json()
        if (!current()) return
        if (result.code === 'issue_project_mismatch') { setState({ owner, notice: copy.project }); return }
        if (!response.ok || !result.ok || !result.task) { setState({ owner, notice: t(`studio.githubTask.${resolveCodevalancheStudioGithubRecovery(String(result.code))}`) }); return }
        const task = result.task as GithubTaskImport
        let replacing: string | undefined
        if (github?.kind !== 'pr') {
          if (!matchesIssueRequest(text, task) || latest.current.restricted) { setState({ owner, notice: copy.project }); return }
          const binding = await lookup(task.target)
          if (!binding) return
          replacing = binding.replacing
        }
        const instruction = github?.kind === 'pr' ? t('studio.githubTask.draft') : copy.instruction
        const keepDraft = task.target.kind === 'issue' && captured.draft.trim()
          && !parseGithubTaskInput(captured.draft) && !isCodevalancheStudioIssueImportCommand(captured.draft)
        const draft = keepDraft ? captured.draft : selection && task.target.kind === 'pr'
          ? captured.draft.slice(0, selection.start) + instruction + captured.draft.slice(selection.end) : instruction
        setState({ owner, task, replacing })
        latest.current.onChange(draft)
        writeGithubTaskDraft(storageKey, draft, task)
      } catch {
        if (!abort.signal.aborted && ownerRef.current === owner) setState({ owner, notice: t('studio.githubTask.unavailable') })
      } finally {
        if (request.current === abort) {
          request.current = null
          setState(previous => previous?.owner === owner && previous.reading ? null : previous)
        }
      }
    })()
    return true
  }
  function onPaste(event: ClipboardEvent<HTMLFormElement>) {
    if (!(event.target instanceof HTMLTextAreaElement) || event.target.dataset.githubComment !== undefined || event.clipboardData.files.length) return
    const text = event.clipboardData.getData('text/plain')
    if (!parseGithubTaskInput(text)) return
    if (importInput(text, { start: event.target.selectionStart, end: event.target.selectionEnd })) event.preventDefault()
  }
  function onKeyDown(event: KeyboardEvent<HTMLFormElement>) {
    if (event.key !== 'Enter' || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey || isCodevalancheKeyboardCompositionActive(event)
      || !(event.target instanceof HTMLTextAreaElement) || event.target.dataset.githubComment !== undefined) return
    if (importInput(event.target.value)) { event.preventDefault(); event.stopPropagation() }
  }
  const notice = active?.duplicateDraft === input.prompt ? taskIntakeDuplicateCopy[locale] : active?.notice ?? null
  return { blocked, existing: active?.existing, send, task: active?.task ?? null,
    notice, reading: active?.reading === true, importInput, onPaste, onKeyDown, remove, submitted }
}
