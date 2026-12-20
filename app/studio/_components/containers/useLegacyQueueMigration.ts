import { useEffect, useRef, useState } from "react"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"
import { decideLegacyQueueMigration, fetchQueueSnapshot, type AgentChatQueueAuthority } from "./agentChatQueueAuthorityClient"
import { clearStoredQueuedPromptsState, getQueuedPromptsStorageKey, readStoredQueuedPromptsState } from "./studioComposerDraftStorage"

type Pending = {
  key: string
  source: string
  rows: ReturnType<typeof readStoredQueuedPromptsState>
  next: number
  busy: boolean
}

function stored(key: string) {
  try { return window.localStorage.getItem(key) } catch { return null }
}

/** Migration is separate from the live poller. Only a local batch needs a second read. */
export function useLegacyQueueMigration(
  workspaceId: string,
  conversationId: string,
  queue: Pick<AgentChatQueueAuthority, "importLegacy" | "enqueue">,
  notify: (notice: { kind: "success" | "error"; message: string }) => void,
) {
  const key = getQueuedPromptsStorageKey(workspaceId, conversationId)
  const pending = useRef<Pending | null>(null)
  const [conflict, setConflict] = useState<Pending | null>(null)

  useEffect(() => {
    pending.current = null
    setConflict(null)
    const rows = readStoredQueuedPromptsState(workspaceId, conversationId, "")
    if (!rows.length) return
    const source = stored(key)
    if (!source) return
    const batch: Pending = { key, source, rows, next: 0, busy: false }
    pending.current = batch
    const current = () => pending.current === batch && stored(key) === source
    void (async () => {
      const snapshot = await fetchQueueSnapshot({ workspaceId, conversationId }).catch(() => null)
      if (!current() || !snapshot || snapshot.workspaceId !== workspaceId || snapshot.conversationId !== conversationId) return
      const { action } = decideLegacyQueueMigration({
        serverRowCount: snapshot.rows.length, serverMigration: snapshot.migration, legacyPrompts: rows,
      })
      if (action === "conflict") return setConflict(batch)
      if (action === "import") {
        const confirmed = await queue.importLegacy(rows).catch(() => false)
        if (!current()) return
        if (!confirmed) return notify({ kind: "error", message: studioT("studio.queue.changeUnconfirmed") })
        notify({ kind: "success", message: studioT("studio.count.importedFollowUps", { count: rows.length }) })
      }
      if (action === "import" || action === "clear_legacy") clearStoredQueuedPromptsState(workspaceId, conversationId)
    })()
    return () => { pending.current = null }
  }, [workspaceId, conversationId, key])

  const resolveQueueMigrationConflict = async (choice: "keep_server" | "enqueue_legacy") => {
    if (!conflict || conflict.key !== key || conflict.busy || pending.current !== conflict) return
    conflict.busy = true
    try {
      // Retry the first unconfirmed row with the same draft id. Never post later rows ahead of it.
      while (choice === "enqueue_legacy" && conflict.next < conflict.rows.length && stored(key) === conflict.source) {
        const accepted = await queue.enqueue(conflict.rows[conflict.next], "back").catch(() => false)
        if (pending.current !== conflict) return
        if (!accepted) return notify({ kind: "error", message: studioT("studio.queue.changeUnconfirmed") })
        conflict.next++
      }
      if (stored(key) !== conflict.source) {
        notify({ kind: "error", message: studioT("studio.queue.changeUnconfirmed") })
      } else {
        clearStoredQueuedPromptsState(workspaceId, conversationId)
      }
      pending.current = null
      setConflict(null)
    } finally {
      conflict.busy = false
    }
  }
  return { queueMigrationConflict: conflict?.key === key, resolveQueueMigrationConflict }
}
