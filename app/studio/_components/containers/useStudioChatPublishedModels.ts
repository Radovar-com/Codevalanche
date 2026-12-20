"use client"
import { useEffect, useRef } from "react"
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
