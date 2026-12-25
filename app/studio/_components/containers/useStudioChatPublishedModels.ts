"use client"
import { useEffect, useRef } from "react"
import type { StudioChatState } from "@/app/studio/_state/studioReducer"
import { readCodevalancheDesktopModelsAuthoritySnapshot, subscribeCodevalancheDesktopModelsAuthoritySnapshot,
  readCodevalancheDesktopModelsAuthorityProfileScope, type CodevalancheDesktopModelsAuthoritySnapshot } from "../../../../lib/desktop/codevalancheDesktopModelsAuthoritySnapshot.ts"

type PublishedModelsInput = { profileKey: string | null; authorityKey: string; isCurrent: () => boolean;
  adopt: (snapshot: CodevalancheDesktopModelsAuthoritySnapshot | null) => boolean }
/** A private observation boundary, never a catalog producer or run-authority transition. */
export function subscribeStudioChatPublishedModels(input: PublishedModelsInput): () => void {
  const { profileKey, isCurrent, adopt } = Object.freeze({ profileKey: input.profileKey, authorityKey: input.authorityKey, isCurrent: input.isCurrent, adopt: input.adopt })
  if (!profileKey || !isCurrent()) return () => undefined
  let observed = readCodevalancheDesktopModelsAuthoritySnapshot()?.readSeq ?? 0
  let stopped = false
  let unsubscribe: () => void = () => undefined
  const receive = () => {
    if (stopped) return
    if (!isCurrent() || readCodevalancheDesktopModelsAuthorityProfileScope() !== profileKey) { stopped = true; unsubscribe(); return }
    const snapshot = readCodevalancheDesktopModelsAuthoritySnapshot()
    if (!snapshot || snapshot.readSeq <= observed) return
    observed = snapshot.readSeq
    adopt(snapshot)
  }
  unsubscribe = subscribeCodevalancheDesktopModelsAuthoritySnapshot(receive)
  return () => { stopped = true; unsubscribe() }
}

export function useStudioChatPublishedModels(input: PublishedModelsInput & { enabled: boolean }) {
  const latest = useRef(input)
  latest.current = input
  useEffect(() => {
    if (!input.enabled) return
    const { profileKey, authorityKey, adopt } = input
    return subscribeStudioChatPublishedModels({ profileKey, authorityKey, adopt, isCurrent: () => latest.current.enabled
      && latest.current.profileKey === profileKey && latest.current.authorityKey === authorityKey && latest.current.isCurrent() })
  }, [input.enabled, input.profileKey, input.authorityKey, input.adopt])
}

/**
 * An answer another surface published paints the picker but chooses nothing,
 * and adopting it retires the composer's own read. A composer with no model yet
 * (an account just connected in Settings) would then stay on "Select model"
 * until the window was left and entered again, so it takes its own read.
 */
export function useStudioChatOpeningModelsRead(input: {
  readonly enabled: boolean
  readonly chat: Pick<StudioChatState, "selectedChatModelId" | "selectedChatRunChoice" | "chatModelsReadOnlyPresentation" | "chatModelsStatus" | "chatModelOptions" | "chatConfiguredConnectionInventory">
  readonly load: (options: { readonly isCancelled: () => boolean }) => Promise<void>
}) {
  const { chat, load } = input
  // What the composer's own last answer held. The main chat and the side chat adopt each other's reads: without
  // this, two composers with nothing to choose answered each other's read with another one, without end.
  const answered = useRef<string | null>(null)
  const held = JSON.stringify([
    chat.chatModelOptions.map(option => [option.id, option.providerStatus]),
    (chat.chatConfiguredConnectionInventory?.entries ?? []).map(entry => [entry.connectionId, entry.stateVector.auth.state,
      entry.stateVector.policy.state, entry.stateVector.credential.saved.state, entry.managedConfiguration?.enabledForNewRuns,
      entry.modelSelection?.availability]),
  ])
  if (chat.chatModelsReadOnlyPresentation !== true && chat.chatModelsStatus !== "loading") answered.current = held
  const owed = input.enabled && chat.chatModelsReadOnlyPresentation === true && !chat.selectedChatRunChoice && !chat.selectedChatModelId?.trim() && answered.current !== held
  useEffect(() => {
    if (!owed) return
    let cancelled = false
    void load({ isCancelled: () => cancelled })
    return () => { cancelled = true }
    // Each adopted answer is a new list and retires the read before it.
  }, [owed, load, chat.chatModelOptions, chat.chatConfiguredConnectionInventory])
}
