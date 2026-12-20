import { useEffect, useRef, useState } from 'react'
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
import type { RemoteOptions } from './types'

export function WebRemoteConversationView({ options, selectedId, select, draft, changeDraft, send, busy, uncertain, retry, t }: {
  options: RemoteOptions; selectedId: string | null; select(id: string | null): void; draft: string; changeDraft(value: string): void;
  send(): Promise<void>; busy: boolean; uncertain: boolean; retry(): Promise<void>; t: WebRemoteTranslator; locale: WebRemoteLocale;
}) {
  const editor = useRef<HTMLTextAreaElement | null>(null)
  const [mobile, setMobile] = useState(() => typeof matchMedia !== 'undefined' && matchMedia('(max-width: 640px)').matches)
  useEffect(() => {
    const media = matchMedia('(max-width: 640px)'), update = () => setMobile(media.matches)
    media.addEventListener('change', update)
    return () => media.removeEventListener('change', update)
  }, [])
  const conversation = options.conversations.find(row => row.id === selectedId)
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
          {options.conversations.length ? options.conversations.map(row => <CodevalancheStudioConversationRowView key={row.id} presentation={{
            conversation: row, href: `/?conversation=${encodeURIComponent(row.id)}`, tabIndex: 0, isActive: row.id === selectedId,
            onClick: event => { event.preventDefault(); select(row.id) },
          }} />) : <p className="px-2.5 py-1 text-platform-label text-[var(--cv-fg-muted)]">{t('webRemote.noConversations')}</p>}
        </nav>
      )}</WebRemotePart>
    </aside>
    <section className="flex min-h-0 min-w-0 flex-col overflow-hidden bg-[var(--cv-surface)]">
      <WebRemotePart name="header" t={t} navigation={back} resetKey={selectedId}>
        <CodevalancheStudioConversationHeaderView title={conversation?.title || t('webRemote.conversations')}
          titleActions={back} />
      </WebRemotePart>
      <WebRemotePart name="messages" t={t} resetKey={selectedId}>{() => (
        <CodevalancheStudioTranscriptSurface>
          {conversation?.messages.map((message, index) => <CodevalancheStudioChatMessageView key={message.id + ':' + index}
            messageId={message.id} role={message.role} literalText={message.body} />)}
          {conversation && <p className="text-platform-caption text-[var(--cv-fg-muted)]">{t('webRemote.pcApprovalHelp')}</p>}
        </CodevalancheStudioTranscriptSurface>
      )}</WebRemotePart>
      {conversation && canReply && <WebRemotePart name="editor" t={t} resetKey={selectedId} editorRef={editor}>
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
