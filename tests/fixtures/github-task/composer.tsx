import React, { useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { CodevalancheGithubTaskCard } from '../../../app/studio/_components/CodevalancheGithubTaskCard'
import { useGithubTaskComposer } from '../../../app/studio/_components/useGithubTaskComposer'
import { Button } from '../../../components/ui/button'
import { Textarea } from '../../../components/ui/textarea'
import { useCodevalancheStudioLocalization, translateCodevalancheStudio as t } from '../../../lib/localization/codevalancheStudioLocalization'
import { installCodevalancheLocalizationSource, refreshCodevalancheLocalization } from '../../../lib/localization/codevalancheLocalizationRuntime'
import { buildGithubTaskSubmission } from '../../../app/studio/_components/githubTaskSubmission'
const harness = window as any
harness.locale = 'en'
installCodevalancheLocalizationSource(async () => ({ settings: { uiLocale: harness.locale, timeFormat: 'system' }, writable: false }))
function Composer() {
  useCodevalancheStudioLocalization()
  const [prompt, setPrompt] = useState('')
  const [scope, setScope] = useState('draft-new')
  const [restricted, restrict] = useState(false)
  harness.restrict = restrict
  const [run, setRun] = useState<any>(null)
  const input = useRef<HTMLTextAreaElement>(null)
  const task = useGithubTaskComposer({ restricted, subject: { tenantId: 'fixture-tenant', userId: 'fixture-user' }, workspaceId: 'workspace', conversationId: scope, prompt, currentPrompt: () => input.current?.value ?? prompt, onChange: setPrompt })
  harness.setScope = setScope
  harness.setRun = setRun
  harness.changeLocale = async (locale: string) => { harness.locale = locale; await refreshCodevalancheLocalization({ invalidate: true }) }
  return <main className="mx-auto mt-12 max-w-3xl rounded-xl border border-[var(--ui-border-subtle)] bg-[var(--ui-bg-surface)] p-5">
    <form onPasteCapture={task.onPaste} onKeyDownCapture={task.onKeyDown} onSubmit={e => {
      e.preventDefault()
      if (task.reading || task.existing || task.blocked() || task.importInput(input.current?.value ?? prompt)) return
      void task.send(async admitted => {
        if (harness.refuse) return 'refused'
        harness.submission = buildGithubTaskSubmission(prompt, task.task?.context)
        admitted?.('workspace:' + (scope === 'draft-new' ? 'conversation-a' : scope))
        setPrompt('')
        return 'accepted'
      }).then(outcome => task.submitted(task.task?.context, outcome))
    }}>
      <CodevalancheGithubTaskCard key={scope + (run?.id ?? '')} workspaceId="workspace" project="Demo" existing={task.existing} onRefresh={task.importInput} task={task.task} notice={task.notice} reading={task.reading} onRemove={task.remove} completedRun={run} />
      <Textarea ref={input} aria-label="Task" dir="auto" className="my-3" value={prompt} onChange={e => setPrompt(e.target.value)} />
      <Button type="submit">{t('studio.core.sendMessage')}</Button>
    </form>
  </main>
}
void refreshCodevalancheLocalization().then(() => createRoot(document.getElementById('root')!).render(<Composer />))
