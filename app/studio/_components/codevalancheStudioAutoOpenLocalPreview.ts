"use client"

import { useEffect, useRef } from "react"
import { openCodevalancheStudioLocalLink } from "./codevalancheStudioLocalLinkOpen"
import { findCodevalancheStudioLocalPreviewUrl, waitForCodevalancheStudioLocalPreview } from "./codevalancheStudioLocalPreviewUrl.ts"

const opened = new Set<string>()

/** Opens the local address a finished answer names, once it answers; see `codevalancheStudioLocalPreviewUrl.ts`. */
export function useCodevalancheStudioAutoOpenLocalPreview(input: {
  /** The answer's run: saving an answer gives its message another id, and it must not open twice. */
  answerId: string
  text: string
  streaming: boolean
  workspaceId: string | null
  enabled: boolean
}) {
  const sawStreaming = useRef(false)
  useEffect(() => {
    if (input.streaming) { sawStreaming.current = true; return }
    if (!input.enabled || !sawStreaming.current || opened.has(input.answerId)) return
    const url = findCodevalancheStudioLocalPreviewUrl(input.text)
    if (!url) return
    opened.add(input.answerId)
    const workspaceId = input.workspaceId
    void waitForCodevalancheStudioLocalPreview(url).then(answers => {
      if (answers) void openCodevalancheStudioLocalLink({ url, workspaceId })
    })
  }, [input.streaming, input.enabled, input.answerId, input.text, input.workspaceId])
}
