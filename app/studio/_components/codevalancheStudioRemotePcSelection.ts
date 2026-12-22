/**
 * Which computer the sidebar shows (several PCs, part 4, 18 Dec 2026): this
 * PC (null) or another one, and which of its conversations is open. Shared by
 * the picker, the sidebar list and the read-only cover over the chat.
 *
 * The other PC's conversations live here, in memory, for as long as the page
 * does. They are never written anywhere.
 */
import type { CodevalancheRemotePcConversation, CodevalancheRemotePcWorkspace } from "@/lib/desktop/codevalancheRemotePcs"

export type CodevalancheStudioRemotePcSelection = {
  readonly pcId: string | null
  readonly conversationId: string | null
}

export type CodevalancheStudioRemotePcCatalog =
  | { readonly status: "loading" }
  | { readonly status: "unavailable" }
  | {
      readonly status: "ready"
      readonly workspaces: readonly CodevalancheRemotePcWorkspace[]
      readonly conversations: readonly CodevalancheRemotePcConversation[]
    }

const THIS_PC: CodevalancheStudioRemotePcSelection = Object.freeze({ pcId: null, conversationId: null })

let selection: CodevalancheStudioRemotePcSelection = THIS_PC
const catalogs = new Map<string, CodevalancheStudioRemotePcCatalog>()
const listeners = new Set<() => void>()

function emit() {
  for (const listener of listeners) listener()
}

export function subscribeCodevalancheStudioRemotePcSelection(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function readCodevalancheStudioRemotePcSelection(): CodevalancheStudioRemotePcSelection {
  return selection
}

export function readCodevalancheStudioRemotePcCatalog(pcId: string | null): CodevalancheStudioRemotePcCatalog | null {
  return pcId ? catalogs.get(pcId) ?? null : null
}

/** Show another PC's conversations, or this PC's again (null). */
export function selectCodevalancheStudioRemotePc(pcId: string | null): void {
  if (selection.pcId === pcId) return
  selection = pcId ? { pcId, conversationId: null } : THIS_PC
  emit()
}

export function openCodevalancheStudioRemoteConversation(conversationId: string | null): void {
  if (!selection.pcId || selection.conversationId === conversationId) return
  selection = { pcId: selection.pcId, conversationId }
  emit()
}

export function storeCodevalancheStudioRemotePcCatalog(pcId: string, catalog: CodevalancheStudioRemotePcCatalog): void {
  // A failed re-read keeps what was read before: the list does not vanish.
  if (catalog.status !== "ready" && catalogs.get(pcId)?.status === "ready") return
  catalogs.set(pcId, catalog)
  emit()
}

export function resetCodevalancheStudioRemotePcSelectionForTests(): void {
  selection = THIS_PC
  catalogs.clear()
  emit()
}
