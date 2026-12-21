import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ArrowLeft } from '@/components/ui/icons'
import { Button } from '../../components/ui/button'
import { CodevalancheStudioShellLayoutFrame } from '../../app/studio/_components/CodevalancheStudioShellLayoutFrame'
import { CodevalancheStudioConversationHeaderView } from '../../app/studio/_components/CodevalancheStudioConversationHeaderView'
import { CodevalancheStudioConversationRowView } from '../../app/studio/_components/CodevalancheStudioConversationRowView'
import { CodevalancheStudioChatMessageView, CodevalancheStudioTranscriptSurface } from '../../app/studio/_components/CodevalancheStudioChatMessageView'
import { CodevalancheStudioComposerEditorRow } from '../../app/studio/_components/CodevalancheStudioComposerEditorRowView'
import { CodevalancheStudioComposerForm, CodevalancheStudioComposerSurface } from '../../app/studio/_components/CodevalancheStudioComposerSurface'
import type { WebRemoteLocale, WebRemoteTranslator } from '../localization'
import { WebRemotePart } from './WebRemotePart'
import type { useWebRemoteRun } from './useWebRemoteRun'
import type { RemoteOptions } from './types'

export function WebRemoteConversationView({ activeRun, options, selectedId, select, draft, changeDraft, send, busy, uncertain, retry, t }: {
  activeRun?: ReturnType<typeof useWebRemoteRun>['activeRun']; options: RemoteOptions; selectedId: string | null; select(id: string | null): void; draft: string; changeDraft(value: string): void;
  send(): Promise<void>; busy: boolean; uncertain: boolean; retry(): Promise<void>; t: WebRemoteTranslator; locale: WebRemoteLocale;
}) {
  const editor = useRef<HTMLTextAreaElement | null>(null)
  const [mobile, setMobile] = useState(() => typeof matchMedia !== 'undefined' && matchMedia('(max-width: 640px)').matches)
  useEffect(() => {
    const media = matchMedia('(max-width: 640px)'), update = () => setMobile(media.matches)
    media.addEventListener('change', update)
    return () => media.removeEventListener('change', update)
  }, [])
  const groups = useMemo(() => {
    const byProject = new Map(options.workspaces.map(project => [project.id, { project, rows: [] as RemoteOptions['conversations'] }]))
    for (const row of options.conversations) byProject.get(row.workspaceId)?.rows.push(row)
    return [...byProject.values()].filter(group => group.rows.length > 0)
  }, [options])
  const conversation = options.conversations.find(row => row.id === selectedId)
  const transcript = useRef<HTMLDivElement>(null)
  const following = useRef(true)
  useLayoutEffect(() => {
    const node = transcript.current
    if (!node || !conversation?.id) return
    following.current = true
    const showLatest = () => {
      if (following.current) node.scrollTop = node.scrollHeight
    }
    showLatest()
    // Message heights can settle after render. The editor also resizes while typing.
    const sizes = new ResizeObserver(showLatest)
    sizes.observe(node)
    if (node.firstElementChild) sizes.observe(node.firstElementChild)
    return () => sizes.disconnect()
  }, [conversation?.id])
  const workspace = options.workspaces.find(row => row.id === conversation?.workspaceId)
  const modelId = conversation?.modelId ?? ''
  const savedMode = conversation?.permissionMode
  const canReply = !!workspace && (modelId.startsWith('codex:') && savedMode === ':read-only'
    || /^(claude|anthropic-cli|gemini):/.test(modelId) && savedMode === 'default')
  const collapsed = mobile && !!conversation
  // Back is the only way out of the selected conversation on a small screen.
  const back = collapsed ? <Button type="button" variant="ghost" size="icon" aria-label={t('webRemote.back')} onClick={() => select(null)}>
    <ArrowLeft aria-hidden className="rtl:rotate-180" />
  </Button> : undefined
  return <CodevalancheStudioShellLayoutFrame collapsed={collapsed} sidebarWidth={264} isResizing={false}>
    <aside aria-hidden={collapsed || undefined} inert={collapsed || undefined}
      className="flex h-full min-h-0 min-w-0 flex-col overflow-auto bg-[var(--cv-surface-raised)] p-2">
      <h2 className="px-2.5 py-2 text-platform-label font-semibold text-[var(--cv-fg-muted)]">{t('webRemote.conversations')}</h2>
      <WebRemotePart name="list" t={t} resetKey={selectedId}>{() => (
        <nav aria-label={t('webRemote.conversations')}>
          {groups.length ? groups.map(({ project, rows }) => <section key={project.id} className="mb-3">
            <h3 className="truncate px-2.5 py-1 text-platform-label font-semibold" dir="auto">{project.name || project.id}</h3>
            {rows.map(row => <CodevalancheStudioConversationRowView key={row.id} presentation={{
            conversation: row, href: `/?conversation=${encodeURIComponent(row.id)}`, tabIndex: 0, isActive: row.id === selectedId,
            onClick: event => { event.preventDefault(); select(row.id) },
            }} />)}
          </section>) : <p className="px-2.5 py-1 text-platform-label text-[var(--cv-fg-muted)]">{t('webRemote.noConversations')}</p>}
        </nav>
      )}</WebRemotePart>
    </aside>
    <section className="flex min-h-0 min-w-0 flex-col overflow-hidden bg-[var(--cv-surface)]">
      <WebRemotePart name="header" t={t} navigation={back} resetKey={selectedId}>
        <CodevalancheStudioConversationHeaderView title={conversation?.title || t('webRemote.conversations')}
          titleActions={back} />
      </WebRemotePart>
      <WebRemotePart name="messages" t={t} resetKey={selectedId}>{() => (
        <CodevalancheStudioTranscriptSurface scrollRef={transcript} onScroll={({ currentTarget: node }) => {
          following.current = node.scrollHeight - node.clientHeight - node.scrollTop < 24
        }}>
          {conversation?.messages.map((message, index) => <CodevalancheStudioChatMessageView key={message.id + ':' + index}
            messageId={message.id} role={message.role} literalText={message.body} />)}
          {conversation && <p className="text-platform-caption text-[var(--cv-fg-muted)]">{t('webRemote.pcApprovalHelp')}</p>}
        </CodevalancheStudioTranscriptSurface>
      )}</WebRemotePart>
      {conversation && activeRun && <div className="flex items-center justify-between gap-3 px-4 py-3">
        <p role="status" className="text-platform-label text-[var(--cv-fg-secondary)]">
          {t(activeRun.phase === 'stopping' ? 'webRemote.stopRequested' : activeRun.phase === 'unknown' ? 'webRemote.runUnknown' : 'webRemote.working')}
        </p>
        {activeRun.stop && <Button type="button" disabled={busy} variant="outline" onClick={activeRun.stop}>{t('webRemote.stop')}</Button>}
      </div>}
      {conversation && !activeRun && canReply && <WebRemotePart name="editor" t={t} resetKey={selectedId} editorRef={editor}>
        <CodevalancheStudioComposerForm isNewConversationDraft={false} aria-busy={busy}
          onSubmit={event => { event.preventDefault(); if (!busy && !uncertain && draft.trim()) void send() }}>
          <CodevalancheStudioComposerSurface isNewConversationDraft={false}>
            {busy ? <p role="status" className="px-0.5 pb-1 text-platform-caption text-[var(--cv-fg-secondary)]">{t('webRemote.working')}</p>
              : uncertain ? <Button type="button" variant="ghost" onClick={() => void retry()}>{t('webRemote.retry')}</Button>
                : <CodevalancheStudioComposerEditorRow omitUnavailableActions input={{
                  onChangeAgentPrompt: changeDraft, chatInputRef: editor, agentPrompt: draft,
                  selectedWorkspace: workspace || null, isSubmittingPrompt: false, isRunningAgent: false,
                }} activeSlashCommandDescendant={undefined} canQueuePrompt={false} canSubmitPrompt={!!draft.trim()}
                  composerReadOnlyReason={null} composerTextareaDisabled={false} followUpNotice={null} isNewConversationDraft={false}
                  handleComposerKeyDown={event => {
                    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && draft.trim()) { event.preventDefault(); void send() }
                  }} handlePasteAttachment={() => {}} setSlashCommandTriggerFromTextarea={() => {}}
                  slashCommandMenuOpen={false} slashMenuCommands={[]} syncAgentPromptFromTextarea={textarea => changeDraft(textarea.value)} />}
          </CodevalancheStudioComposerSurface>
        </CodevalancheStudioComposerForm>
      </WebRemotePart>}
    </section>
  </CodevalancheStudioShellLayoutFrame>
}
