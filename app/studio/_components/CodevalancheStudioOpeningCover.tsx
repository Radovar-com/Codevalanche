"use client"

import { useEffect, useState, type ReactNode } from "react"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization"

/**
 * Owner, 8 Nov 2026: during a project switch the previous mission and its Overview stayed on screen,
 * dimmed, for as long as the next project took to read. A quick switch still swaps in place (no flash);
 * a slower one covers the old conversation and its panes with the next project's name after a beat.
 */
export function useStudioOpeningCover(isOpeningWorkspace: boolean): boolean {
  const [cover, setCover] = useState<"waiting" | "due">("waiting")
  useEffect(() => {
    if (!isOpeningWorkspace) { setCover("waiting"); return }
    const timer = window.setTimeout(() => setCover("due"), 180)
    return () => window.clearTimeout(timer)
  }, [isOpeningWorkspace])
  return cover === "due"
}

/** What covers the previous conversation while the next one is read. */
export function CodevalancheStudioOpeningCover(input: { workspaceName: string | null; conversationTitle: ReactNode }) {
  const { t: studioT } = useCodevalancheStudioLocalization()
  return (
    <div
      aria-busy="true"
      aria-live="polite"
      className="absolute inset-0 z-30 flex min-h-0 flex-col bg-[var(--codevalanche-studio-panel-bg)]"
    >
      <div className="flex h-12 shrink-0 items-center gap-3 border-b border-[var(--cv-border-subtle)] px-6">
        {/* No spinner here: the centred "Loading chat history" below is
            the same statement, and two of them in one overlay is noise. */}
        <div className="min-w-0">
          <h1 className="truncate text-platform-label font-semibold text-[var(--cv-fg)]">
            {input.workspaceName ?? input.conversationTitle}
          </h1>
          <p className="text-platform-caption text-[var(--cv-fg-muted)]">
            {input.workspaceName !== null ? studioT("studio.core.openingProject") : studioT("studio.core.openingConversation2")}
          </p>
        </div>
      </div>
      <div className="flex min-h-0 flex-1 items-center justify-center px-6 text-platform-label text-[var(--cv-fg-muted)]">
        {input.workspaceName !== null ? studioT("studio.core.loadingProjectChats") : studioT("studio.core.loadingChatHistory")}
      </div>
    </div>
  )
}
