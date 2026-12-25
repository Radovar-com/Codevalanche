"use client"

import { Button } from "@/components/ui/button"
import { FolderOpen } from "@/components/ui/icons"
import { useCodevalancheSession } from "@/lib/codevalanche/session/useCodevalancheSession.ts"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization"
import { PLATFORM_FOCUS_RING_INSET_CLASS, PLATFORM_TRANSITION_COLORS_CLASS } from "@/lib/ui/interaction-styles"
import { cn } from "@/lib/utils"

/**
 * Under the projects of an account that used to open Guest's: after going back
 * to a version that made its own list, the account opens that one, and Guest's
 * projects must not leave the screen without a word. Two lists that were always
 * separate are only named in the account menu.
 */
export function CodevalancheStudioGuestProjectsRow({ onOpen }: { onOpen: () => void }) {
  const { session } = useCodevalancheSession()
  const { t: studioT } = useCodevalancheStudioLocalization()
  if (session?.guestProjects !== "wasOpen") return null
  return (
    <Button
      variant="native"
      size="unstyled"
      type="button"
      data-testid="codevalanche-sidebar-guest-projects"
      onClick={onOpen}
      className={cn(
        "mx-1 mb-1 flex h-8 min-w-0 shrink-0 items-center gap-2 rounded-cv-control px-2 text-start text-platform-label text-[var(--cv-fg-muted)] ui-hover-surface",
        PLATFORM_TRANSITION_COLORS_CLASS,
        PLATFORM_FOCUS_RING_INSET_CLASS,
      )}
    >
      <FolderOpen aria-hidden className="size-[var(--cv-icon)] shrink-0" />
      <span className="min-w-0 truncate">{studioT("studio.account.seeGuestProjects")}</span>
    </Button>
  )
}
