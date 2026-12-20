"use client"

import { useCallback, useEffect, useState } from "react"

export function useCodevalancheConversationTitleSaveQueue(input: {
  profileKey: string | null
  isSaving: boolean
  onSave: (value: string) => unknown
}) {
  const [pending, setPending] = useState<{ profileKey: string | null; value: string } | null>(null)
  useEffect(() => {
    if (!pending) return
    if (pending.profileKey !== input.profileKey) { setPending(null); return }
    if (input.isSaving) return
    setPending(null)
    void input.onSave(pending.value)
  }, [pending, input.profileKey, input.isSaving, input.onSave])
  return useCallback((value: string) => setPending({ profileKey: input.profileKey, value }), [input.profileKey])
}
