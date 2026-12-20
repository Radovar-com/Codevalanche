import { useCallback, useRef, useSyncExternalStore } from "react"

export type StudioConversationTransientState = "running" | "completed" | "awaiting_approval"

export function buildStudioConversationAuthorityProjectionKey(
  conversationKey: string,
  modelAuthorityIdentity: string,
) {
  return `${conversationKey}\u001f${modelAuthorityIdentity}`
}

export function selectStudioConversationOwnedValue<T>(
  values: Readonly<Record<string, T>>,
  conversationKey: string,
): T | null {
  return values[conversationKey] ?? null
}

export function updateStudioConversationOwnedValue<T>(
  values: Readonly<Record<string, T>>,
  conversationKey: string,
  value: T | null,
): Record<string, T> {
  if (value === null) {
    if (!(conversationKey in values)) return values as Record<string, T>
    const next = { ...values }
    delete next[conversationKey]
    return next
  }
  if (values[conversationKey] === value) return values as Record<string, T>
  return { ...values, [conversationKey]: value }
}

/**
 * Imperative readers and the rendered view use the same native projection.
 * React keeps the visible key subscribed until the next conversation commits.
 * Background frames update their own key without redrawing the transcript.
 */
export function useStudioConversationOwnedRecord<T>(readKey: string): {
  value: T | null
  write: (conversationKey: string, value: T | null) => void
  /** What is held for any key now, rendered or not. */
  read: (conversationKey: string) => T | null
  reset: () => void
} {
  const values = useRef(new Map<string, T>())
  const listeners = useRef(new Map<string, Set<() => void>>())
  const read = useCallback((conversationKey: string) => values.current.get(conversationKey) ?? null, [])
  const subscribe = useCallback((notify: () => void) => {
    const subscribers = listeners.current.get(readKey) ?? new Set<() => void>()
    subscribers.add(notify)
    listeners.current.set(readKey, subscribers)
    return () => {
      subscribers.delete(notify)
      if (subscribers.size === 0) listeners.current.delete(readKey)
    }
  }, [readKey])
  const getSnapshot = useCallback(() => read(readKey), [read, readKey])
  const value = useSyncExternalStore(subscribe, getSnapshot, () => null)

  const write = useCallback((conversationKey: string, next: T | null) => {
    if (Object.is(read(conversationKey), next)) return
    if (next === null) values.current.delete(conversationKey)
    else values.current.set(conversationKey, next)
    for (const notify of [...(listeners.current.get(conversationKey) ?? [])]) notify()
  }, [read])

  const reset = useCallback(() => {
    const subscribedValues = [...listeners.current].filter(([key]) => values.current.has(key))
    values.current.clear()
    for (const [, subscribers] of subscribedValues) {
      for (const notify of [...subscribers]) notify()
    }
  }, [])

  return { value, write, read, reset }
}

export function updateStudioConversationTransientState(
  values: Readonly<Record<string, StudioConversationTransientState>>,
  conversationId: string,
  state: StudioConversationTransientState | "idle",
) {
  return updateStudioConversationOwnedValue(
    values,
    conversationId,
    state === "idle" ? null : state,
  )
}

export function clearReadStudioConversationTransientState(
  values: Readonly<Record<string, StudioConversationTransientState>>,
  conversationId: string,
) {
  return values[conversationId] === "completed"
    ? updateStudioConversationOwnedValue(values, conversationId, null)
    : values as Record<string, StudioConversationTransientState>
}
