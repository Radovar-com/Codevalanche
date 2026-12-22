"use client"

import { lazy, Suspense, useEffect, useSyncExternalStore, type ReactNode } from "react"
import { useCodevalancheRemotePcs } from "@/lib/desktop/useCodevalancheRemotePcs"
import {
  readCodevalancheStudioRemotePcCatalog,
  readCodevalancheStudioRemotePcSelection,
  selectCodevalancheStudioRemotePc,
  subscribeCodevalancheStudioRemotePcSelection,
} from "./codevalancheStudioRemotePcSelection"

// One chunk for the picker, list and conversation. A disabled or empty
// profile never loads the remote run, message or draft UI.
const views = () => import("./CodevalancheStudioRemotePcViews")
const Picker = lazy(() => views().then(m => ({ default: m.CodevalancheStudioRemotePcPicker })))
const List = lazy(() => views().then(m => ({ default: m.CodevalancheStudioRemotePcConversationList })))
const Cover = lazy(() => views().then(m => ({ default: m.CodevalancheStudioRemoteConversationCover })))

function useProfileSelection() {
  const { enabled, pcs } = useCodevalancheRemotePcs()
  const { pcId, conversationId } = useSyncExternalStore(
    subscribeCodevalancheStudioRemotePcSelection, readCodevalancheStudioRemotePcSelection, readCodevalancheStudioRemotePcSelection,
  )
  const selected = enabled && pcId ? pcs.find(pc => pc.id === pcId) : null
  return { enabled, pcs, pcId, conversationId, selected }
}

// Shown in every sidebar layout: with the project tab bar (the default) the
// sidebar is the rail's context panel, and hiding the picker there left the
// other computers' conversations unreachable.
export function CodevalancheStudioProfileLists({ children, onManage }: {
  children: ReactNode
  onManage: () => void
}) {
  const { enabled, pcs, pcId, conversationId, selected } = useProfileSelection()
  const gone = enabled !== null && pcId !== null && !selected
  useEffect(() => { if (gone) selectCodevalancheStudioRemotePc(null) }, [gone])
  return <>
    {enabled && pcs.length > 0 ? (
      <Suspense fallback={null}><Picker pcs={pcs} selectedId={pcId} onManage={onManage} /></Suspense>
    ) : null}
    {selected ? <Suspense fallback={null}><List pc={selected} conversationId={conversationId} /></Suspense> : children}
  </>
}

function visibleConversation() {
  const { pcId, conversationId } = readCodevalancheStudioRemotePcSelection()
  if (!pcId || !conversationId) return null
  const catalog = readCodevalancheStudioRemotePcCatalog(pcId)
  return catalog?.status === "ready" ? catalog.conversations.find(row => row.id === conversationId) ?? null : null
}

// Keep the draft mounted, but never leave a second composer reachable behind
// the selected profile. Losing the conversation restores local input.
export function CodevalancheStudioProfileChat({ children, opening, covered }: {
  children: ReactNode
  opening?: boolean
  covered?: boolean
}) {
  const { selected } = useProfileSelection()
  const conversation = useSyncExternalStore(subscribeCodevalancheStudioRemotePcSelection, visibleConversation, () => null)
  const hidden = covered || !!(selected && conversation) || undefined
  return <>
    <div className="contents" data-cv-opening={opening ? "" : undefined} inert={hidden} aria-hidden={hidden}>
      {children}
    </div>
    {selected && conversation ? <Suspense fallback={null}><Cover pc={selected} conversation={conversation} /></Suspense> : null}
  </>
}
