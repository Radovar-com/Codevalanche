"use client"
import { useCallback, useRef, useState } from "react"
import { CODEVALANCHE_STUDIO_PTY_UNAVAILABLE_NOTICE, type CodevalancheStudioPtyNotice } from "./codevalancheStudioPtyNotices"

/**
 * The panel's red line, as a sentence key plus the code for Details (Q82):
 * the host's raw code is never the sentence. It is kept with the conversation
 * it happened in: another one's working shell is not shown under it.
 */
export function useCodevalancheStudioPtyFailure(conversationKey: string | null, handoffFrom: string | null) {
  const conversationKeyRef = useRef(conversationKey)
  conversationKeyRef.current = conversationKey
  const [failure, setFailure] = useState<{ readonly notice: CodevalancheStudioPtyNotice; readonly conversationKey: string | null } | null>(null)
  const setError = useCallback((notice: CodevalancheStudioPtyNotice | null, failedIn: string | null = conversationKeyRef.current) => {
    setFailure(notice ? { notice, conversationKey: failedIn } : null)
  }, [])
  const here = failure && (failure.conversationKey === conversationKey || failure.notice === CODEVALANCHE_STUDIO_PTY_UNAVAILABLE_NOTICE
    || (handoffFrom !== null && failure.conversationKey === handoffFrom))
  return { error: here ? failure.notice : null, setError }
}
