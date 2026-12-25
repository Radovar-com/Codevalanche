"use client"

import { useCallback, useSyncExternalStore } from "react"
import { useCodevalancheStudioAgentCopyConversation } from "./codevalancheStudioAgentCopyScope.ts"

/**
 * Text a person typed in the Changes pane and has not sent yet. It outlives the
 * tab, pane, chat or project it was typed in, but only in this window's memory.
 * It holds words and choices, never a reviewed file list or a status token:
 * those are read again before anything is sent.
 */
const KEPT_TEXTS = 64

// Insertion order = recency: the first key is the least recently typed.
const keptTexts = new Map<string, unknown>()
/** The fields and forms whose text is on its way, whichever panel sent it. */
const sendingTexts = new Set<string>()
const listeners = new Set<() => void>()

function announce(): void {
  for (const listener of [...listeners]) listener()
}

function write(key: string, value: unknown): void {
  keptTexts.delete(key)
  if (value !== undefined && value !== "") keptTexts.set(key, value)
  while (keptTexts.size > KEPT_TEXTS) keptTexts.delete(keptTexts.keys().next().value!)
  announce()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

/** What the person typed or chose in the pull request form; the staged files they reviewed are never part of it. */
export type KeptPullRequestForm = { readonly title?: string; readonly body?: string; readonly base?: string; readonly draft?: boolean }

/** Only what was sent goes: a field changed on its way stays for the next form. */
export function pullRequestFormLeft(current: KeptPullRequestForm | undefined, sent: KeptPullRequestForm | undefined): KeptPullRequestForm | undefined {
  const changed = Object.entries(current ?? {}).filter(([field, value]) => value !== sent?.[field as keyof KeptPullRequestForm])
  return changed.length > 0 ? Object.fromEntries(changed) : undefined
}

/** One field or form, by project, agent copy and `name`; another project or copy never reads it. */
export function useCodevalancheStudioKeptGitText<T>(workspaceId: string | null, name: string) {
  const copy = useCodevalancheStudioAgentCopyConversation(workspaceId ?? "")
  const key = JSON.stringify([workspaceId, copy, name])
  const text = useSyncExternalStore(subscribe, () => keptTexts.get(key) as T | undefined, () => undefined)
  const sending = useSyncExternalStore(subscribe, () => sendingTexts.has(key), () => false)
  const keep = useCallback((next: (current: T | undefined) => T | undefined) => {
    write(key, next(keptTexts.get(key) as T | undefined))
  }, [key])
  /** After sending `sent`: text changed while it was on its way stays. */
  const forget = useCallback((sent: T | undefined) => {
    if (JSON.stringify(keptTexts.get(key)) === JSON.stringify(sent)) write(key, undefined)
  }, [key])
  /** Holds `sending` until `request` settles, also for a panel opened meanwhile. */
  const track = useCallback(async <R,>(request: Promise<R>): Promise<R> => {
    sendingTexts.add(key)
    announce()
    try {
      return await request
    } finally {
      sendingTexts.delete(key)
      announce()
    }
  }, [key])
  return { text, keep, forget, sending, track }
}
