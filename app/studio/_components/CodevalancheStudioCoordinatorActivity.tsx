"use client"
import { useId, useState } from "react"
import { ChatCard } from "../../../components/ui/chat-card"
import { GrowIn, ShowMore } from "../../../components/ui/show-more"
import { CHAT_META_CLASS } from "../../../lib/ui/conversation-styles"
import { Button } from "../../../components/ui/button"
import { useCodevalancheStudioLocalization } from "../../../lib/localization/codevalancheStudioLocalization.ts"
import { useCodevalancheStudioCoordinator } from "./codevalancheStudioCoordinatorContext.tsx"
import { CodevalancheStudioCoordinatorAttention } from "./CodevalancheStudioCoordinatorAttention.tsx"
import { displayCodevalancheStudioConversationTitle } from "./codevalancheStudioConversationTitleDisplay.ts"

/** Only supplied/read sources are displayed as facts, and the Coordinator's own question. No result box (Maintainer, 8 Dec 2026). */
export function CodevalancheStudioCoordinatorActivity() {
  const surface = useCodevalancheStudioCoordinator(), { t } = useCodevalancheStudioLocalization()
  const [sourcesOpen, setSourcesOpen] = useState(false)
  const sourcesId = useId()
  if (!surface?.overview || !surface.summary?.goal) return null
  const view = surface.overview, sources = view.sources ?? []
  // An untitled history is named in the interface language, not by the server.
  const sourceLabel = (label: string) => label ? displayCodevalancheStudioConversationTitle(label) : t("studio.coordinator.conversationHistory")
  const ownQuestion = surface.summary.oldestAttention?.conversationId === surface.conversationId ? surface.summary.oldestAttention : null
  // 16 Nov 2026: the conversation's own "show more" and card; this was a browser <details> triangle and a one-off tinted box.
  return <div className={`min-w-0 space-y-[var(--cv-chat-gap-block)] empty:hidden ${CHAT_META_CLASS}`}>
    {sources.length ? <div><ShowMore open={sourcesOpen} aria-controls={sourcesId} onClick={() => setSourcesOpen(value => !value)}>{t("studio.coordinator.consultedSources", { count: sources.length })}</ShowMore>
      <GrowIn id={sourcesId} open={sourcesOpen}><ul className="grid gap-[var(--cv-chat-gap-row)] pt-[var(--cv-chat-gap-row)]">{sources.map(source => <li key={source.id}>{source.conversationId || source.path
        ? <Button variant="ghost" size="xs" className="-mx-2 h-auto min-h-6 max-w-full whitespace-normal text-start" onClick={() => {
          if (source.conversationId) surface.openThread(source.conversationId); else if (source.path) surface.onOpenFile(source.path)
        }}>{sourceLabel(source.label)}</Button> : <bdi>{sourceLabel(source.label)}</bdi>}</li>)}</ul></GrowIn></div> : null}
    {/* The agents it started are cards inline in the chat (CodevalancheStudioProjectsActionCard), not a list above it. */}
    {ownQuestion ? <ChatCard tone="attention" density="compact"><p className="whitespace-pre-wrap break-words">{ownQuestion.label}</p>
      <CodevalancheStudioCoordinatorAttention workspaceId={surface.workspaceId} coordinatorConversationId={surface.conversationId}
        sourceConversationId={surface.conversationId} itemId={ownQuestion.itemId} cachedLabel={ownQuestion.label} active discovery={surface.discovery}
        onOpenConversation={({ conversationId }) => surface.openThread(conversationId)} /></ChatCard> : null}
  </div>
}
