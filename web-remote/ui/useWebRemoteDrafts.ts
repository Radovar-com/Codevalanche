import { useCallback, useState } from 'react'
import { newWebActionId } from './useWebRemoteRun'
import type { RemoteOptions } from './types'

type Draft = { text: string; uncertain: boolean; commandId?: string }

// Kept only in this page, for the current grant. A reconnect keeps the
// unconfirmed command. A new pairing must never inherit another PC's text.
export function useWebRemoteDrafts(options: RemoteOptions | null, selectedId: string | null) {
  const [drafts, setDrafts] = useState(() => new Map<string, Draft>())
  const row = options?.conversations.find(item => item.id === selectedId)
  const project = options?.workspaces.find(item => item.id === row?.workspaceId)
  const key = row && project ? JSON.stringify([project.id, project.rootDir, row.id]) : null
  const draft = key ? drafts.get(key) : undefined
  const reset = useCallback(() => setDrafts(new Map()), [])

  function update(change: (old: Draft) => Draft | undefined) {
    if (!key) return
    setDrafts(all => {
      const current = all.get(key) ?? { text: '', uncertain: false }
      const result = change(current)
      if (current === result) return all
      const next = new Map(all)
      if (result?.text) next.set(key, result)
      else next.delete(key)
      return next
    })
  }
  function begin() {
    const id = draft?.commandId ?? newWebActionId()
    update(current => ({ ...current, commandId: id }))
    return id
  }
  return {
    text: draft?.text ?? '',
    uncertain: !!draft?.uncertain,
    edit: (text: string) => update(current => text === current.text ? current : { text, uncertain: false }),
    markUncertain: (uncertain: boolean) => update(current => ({ ...current, uncertain })),
    confirm: (id: string) => update(current => current.commandId === id ? undefined : current),
    begin, reset,
  }
}
