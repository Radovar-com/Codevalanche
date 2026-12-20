"use client"

import { useEffect, useRef } from "react"
import { openCodevalancheStudioLocalLink } from "./codevalancheStudioLocalLinkOpen"
import { findCodevalancheStudioLocalPreviewUrl, waitForCodevalancheStudioLocalPreview } from "./codevalancheStudioLocalPreviewUrl.ts"

const opened = new Set<string>()

/** Opens the local address a finished answer names, once it answers; see `codevalancheStudioLocalPreviewUrl.ts`. */
export function useCodevalancheStudioAutoOpenLocalPreview(input: {
  messageId: string
  text: string
  streaming: boolean
  workspaceId: string | null
  enabled: boolean
}) {
  const sawStreaming = useRef(false)
  useEffect(() => {
    if (input.streaming) { sawStreaming.current = true; return }
    if (!input.enabled || !sawStreaming.current || opened.has(input.messageId)) return
    const url = findCodevalancheStudioLocalPreviewUrl(input.text)
    if (!url) return
    opened.add(input.messageId)
    const workspaceId = input.workspaceId
    void waitForCodevalancheStudioLocalPreview(url).then(answers => {
      if (answers) void openCodevalancheStudioLocalLink({ url, workspaceId })
    })
  }, [input.streaming, input.enabled, input.messageId, input.text, input.workspaceId])
}
